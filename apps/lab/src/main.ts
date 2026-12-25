import type { BaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import {
  DEFAULT_RTC_STUN_SERVERS,
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
  defaultCreateRtcPeerConnection,
  defaultOpenBrowserSocket,
  summarizeNetTransport,
} from '@terribleturtles/ironstep/net';
import type {
  ClientDiagnosticBugBundle,
  CreateRtcPeerConnectionFn,
  LockstepSyncMode,
  OpenRoomSocketFn,
  RtcIceServerConfig,
  RtcPeerConnectionLike,
} from '@terribleturtles/ironstep/net';
import {
  DirectSimHost,
  replayBugBundle,
} from '@terribleturtles/ironstep/runtime';
import type { ReplayBugBundleResult } from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE, RepeatLastCommandPredictor } from '@terribleturtles/ironstep/sim';
import type {
  DevBudgetWarning,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
import { FifoDelayQueue } from './game/net/fifoDelayQueue.ts';
import { LAB_DIGEST_SLOTS, LAB_PROTOCOL } from './game/net/protocol.ts';
import type { LabDigestSlot } from './game/net/protocol.ts';
import { VirtualLabRelay } from './game/net/virtualRelay.ts';
import type { VirtualNetProfile } from './game/net/virtualRelay.ts';
import {
  DEFAULT_LAB_CONFIG,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  LAB_CMD_CODEC,
  LAB_REPLAY_CODEC,
  LAB_SIM_VERSION,
  LAB_TICK_HZ,
  LabSim,
  createLabInputCmd,
  decodeLabConfig,
} from './game/sim/labSim.ts';
import type { LabCommand, LabConfig, LabHud } from './game/sim/labSim.ts';
import { ArenaRenderer } from './ui/arenaRenderer.ts';
import type { PointerTargetView } from './ui/arenaRenderer.ts';
import { SparklineChart } from './ui/sparkline.ts';
import { initToggletips } from './ui/toggletips.ts';

type TopologyMode = 'sandbox' | 'live';
type IceTestMode = 'stun' | 'turn' | 'reject' | 'blackhole';
type DemoPresetId = 'wifi' | 'ocean-rollback' | 'ocean-lockstep' | 'desync' | 'overload' | 'custom';

/** Optional non-sim wrapper allowing 1-click Dev Budget Advisor & durable rollback-safe drift demos while keeping LabSim pure. */
class BudgetLabSimProxy implements SimModule<LabConfig, LabCommand, null, LabHud> {
  public readonly simVersion = LAB_SIM_VERSION;
  public readonly inner: LabSim;
  public extraStepWorkMs = 0;
  public extraSnapshotBytes = 0;
  public extraSnapshotCallsRemaining = 0;
  public pendingDrift = false;
  public pendingDriftTick: number | null = null;

  public constructor(inner: LabSim) {
    this.inner = inner;
  }

  public init(seed: number, config: LabConfig): void {
    this.inner.init(seed, config);
  }

  public step(tick: number, commands: readonly LabCommand[]): void {
    this.inner.step(tick, commands);
    if (this.pendingDrift && this.pendingDriftTick === null) {
      this.pendingDriftTick = tick >>> 0;
      this.pendingDrift = false;
    }
    if (this.pendingDriftTick !== null && (tick >>> 0) === this.pendingDriftTick) {
      this.inner.injectLocalDrift();
    }
    if (this.extraStepWorkMs > 0) {
      const target = performance.now() + this.extraStepWorkMs;
      while (performance.now() < target) {
        // intentional busy-wait for Dev Budget Advisor demonstration
      }
      this.extraStepWorkMs = 0;
    }
  }

  public hash(): StateDigest {
    return this.inner.hash();
  }

  public serializeInto(dest: Uint8Array): number {
    const baseLen = this.inner.serializeInto(dest);
    if (this.extraSnapshotBytes <= 0 || this.extraSnapshotCallsRemaining <= 0) {
      return baseLen;
    }
    const total = baseLen + this.extraSnapshotBytes;
    if (dest.byteLength < total) {
      throw new RangeError(`Buffer too small for spiked snapshot (${dest.byteLength} < ${total})`);
    }
    dest.fill(0, baseLen, total);
    this.extraSnapshotCallsRemaining -= 1;
    if (this.extraSnapshotCallsRemaining <= 0) {
      this.extraSnapshotBytes = 0;
    }
    return total;
  }

  public serialize(): Uint8Array {
    const base = this.inner.serialize();
    if (this.extraSnapshotBytes <= 0 || this.extraSnapshotCallsRemaining <= 0) return base;
    const padded = new Uint8Array(base.byteLength + this.extraSnapshotBytes);
    padded.set(base);
    this.extraSnapshotCallsRemaining -= 1;
    if (this.extraSnapshotCallsRemaining <= 0) {
      this.extraSnapshotBytes = 0;
    }
    return padded;
  }

  public deserializeInPlace(bytes: Uint8Array): void {
    this.inner.deserializeInPlace(bytes);
  }

  public deserialize(bytes: Uint8Array): void {
    this.inner.deserialize(bytes);
  }

  public getMaxSnapshotByteLength(): number {
    return this.inner.getMaxSnapshotByteLength() + this.extraSnapshotBytes;
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public setBranchId(branchId: number): void {
    this.inner.setBranchId(branchId);
  }

  public getTick(): number {
    return this.inner.getTick();
  }

  public packRenderFrame(): PackedFrameMeta<null, LabHud> {
    return this.inner.packRenderFrame();
  }
}

interface LabPeerRig {
  readonly sim: LabSim;
  readonly proxy: BudgetLabSimProxy;
  readonly host: DirectSimHost<LabConfig, LabCommand, null, LabHud>;
  readonly client: LockstepClient<
    LabConfig,
    LabCommand,
    BaseJoinRoomRequest,
    LabDigestSlot,
    number
  >;
  readonly errors: string[];
  lastMask: number;
}

interface LabDiagnosticApi {
  getSnapshot(): {
    readonly topology: TopologyMode;
    readonly syncMode: LockstepSyncMode;
    readonly phase: string;
    readonly slot: number;
    readonly tick: number;
    readonly confirmedTick: number;
    readonly rollbackCount: number;
    readonly inputDelayTicks: number;
    readonly transport: string;
    readonly rootHash: number;
    readonly resolvedIceUrls: readonly string[];
    readonly budgetWarnings: readonly DevBudgetWarning[];
    readonly errors: readonly string[];
    readonly desyncVerdict: ReplayBugBundleResult<LabConfig, LabDigestSlot> | null;
  };
  injectDesync(): Promise<ReplayBugBundleResult<LabConfig, LabDigestSlot> | null>;
  triggerBudgetSpike(): void;
  setImpairment(rttMs: number, jitterMs: number, lossPct: number): void;
  setSyncMode(mode: LockstepSyncMode): Promise<void>;
  setAutoInputDelay(enabled: boolean): Promise<void>;
}

declare global {
  interface Window {
    __IRONSTEP_LAB__?: LabDiagnosticApi;
  }
}

function byId<T extends HTMLElement>(id: string, ctor: new () => T): T {
  const el = document.getElementById(id);
  if (!(el instanceof ctor)) {
    throw new Error(`Missing expected element #${id}`);
  }
  return el;
}

function generateFreshRoomId(): string {
  const suffix = Math.floor(Math.random() * 0x10000)
    .toString(36)
    .padStart(4, '0');
  return `lab-${suffix}`;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

const elCanvas = byId('arena-canvas', HTMLCanvasElement);
const elPillMode = byId('pill-mode', HTMLSpanElement);
const elPillTransport = byId('pill-transport', HTMLSpanElement);
const elPillSync = byId('pill-sync', HTMLSpanElement);
const elPillTick = byId('pill-tick', HTMLSpanElement);
const elStoryBanner = byId('story-banner', HTMLDivElement);
const elBtnViewSplit = byId('btn-view-split', HTMLButtonElement);
const elBtnViewSingle = byId('btn-view-single', HTMLButtonElement);
const elBtnXrayOn = byId('btn-xray-on', HTMLButtonElement);
const elBtnXrayOff = byId('btn-xray-off', HTMLButtonElement);
const elLossHint = byId('loss-hint', HTMLParagraphElement);
const elValRtt = byId('val-rtt', HTMLElement);
const elValRb = byId('val-rb', HTMLElement);
const elValLead = byId('val-lead', HTMLElement);
const elValSim = byId('val-sim', HTMLElement);
const elKpiConfirmed = byId('kpi-confirmed', HTMLElement);
const elKpiDelay = byId('kpi-delay', HTMLElement);
const elKpiRollbacks = byId('kpi-rollbacks', HTMLElement);
const elKpiMispreds = byId('kpi-mispreds', HTMLElement);
const elKpiDilation = byId('kpi-dilation', HTMLElement);
const elKpiScore = byId('kpi-score', HTMLElement);
const elVerdict = byId('desync-verdict', HTMLDivElement);
const elDetails = byId('desync-details', HTMLDetailsElement);
const elJson = byId('desync-json', HTMLPreElement);
const elAdvisorCount = byId('advisor-count', HTMLSpanElement);
const elAdvisorList = byId('advisor-list', HTMLUListElement);
const elSelSession = byId('sel-session', HTMLSelectElement);
const elLiveRow = byId('live-room-row', HTMLDivElement);
const elInpRoom = byId('inp-room', HTMLInputElement);
const elBtnNewRoom = byId('btn-new-room', HTMLButtonElement);
const elLinkTab2 = byId('link-tab2', HTMLAnchorElement);
const elSelSync = byId('sel-sync', HTMLSelectElement);
const elChkAutoDelay = byId('chk-autodelay', HTMLInputElement);
const elChkP2p = byId('chk-p2p', HTMLInputElement);
const elChkAutopilot = byId('chk-autopilot', HTMLInputElement);
const elRngRtt = byId('rng-rtt', HTMLInputElement);
const elRngJitter = byId('rng-jitter', HTMLInputElement);
const elRngLoss = byId('rng-loss', HTMLInputElement);
const elLblRtt = byId('lbl-rtt', HTMLSpanElement);
const elLblJitter = byId('lbl-jitter', HTMLSpanElement);
const elLblLoss = byId('lbl-loss', HTMLSpanElement);
const elBtnConnect = byId('btn-connect', HTMLButtonElement);
const elBtnDesync = byId('btn-desync', HTMLButtonElement);
const elBtnBudget = byId('btn-budget', HTMLButtonElement);
const elBtnReset = byId('btn-reset', HTMLButtonElement);

const presetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-preset]'));
const toggletips = initToggletips(document);
const arenaRenderer = new ArenaRenderer(elCanvas);

const sparkRtt = new SparklineChart(byId('spark-rtt', HTMLCanvasElement), {
  color: '#38bdf8',
  maxCap: 220,
});
const sparkRb = new SparklineChart(byId('spark-rb', HTMLCanvasElement), {
  color: '#fb7185',
  maxCap: 12,
});
const sparkLead = new SparklineChart(byId('spark-lead', HTMLCanvasElement), {
  color: '#a78bfa',
  maxCap: 12,
});
const sparkSim = new SparklineChart(byId('spark-sim', HTMLCanvasElement), {
  color: '#34d399',
  maxCap: 33.3,
  refLine: (1000 / LAB_TICK_HZ) * 0.6,
  refColor: '#f59e0b',
});

const query = new URLSearchParams(window.location.search);
let topology: TopologyMode = query.get('mode') === 'live' ? 'live' : 'sandbox';
let syncMode: LockstepSyncMode = query.get('sync') === 'lockstep' ? 'lockstep' : 'rollback';
let autoInputDelay = query.get('autoDelay') !== '0';
let p2pEnabled = query.get('p2p') === '1' || query.get('p2p') === 'true';
let autopilot = query.get('autopilot') !== '0';
let splitView = topology === 'sandbox';
let xrayEnabled = true;
const hasExplicitQueryRoom = query.has('room') && (query.get('room')?.trim() ?? '') !== '';
let userCustomizedRoom = hasExplicitQueryRoom;
const hasCustomQueryPreset =
  query.has('mode') ||
  query.has('sync') ||
  query.has('rtt') ||
  query.has('jitter') ||
  query.has('loss') ||
  query.has('autoDelay') ||
  query.has('p2p');
let activePreset: DemoPresetId = hasCustomQueryPreset ? 'custom' : 'wifi';

const iceModeParam = query.get('iceMode');
const iceTestMode: IceTestMode =
  iceModeParam === 'turn' || iceModeParam === 'reject' || iceModeParam === 'blackhole'
    ? iceModeParam
    : 'stun';
const connectTimeoutMsParam = Number(query.get('connectTimeoutMs') ?? '');
const customConnectTimeoutMs =
  Number.isFinite(connectTimeoutMsParam) && connectTimeoutMsParam >= 500
    ? Math.trunc(connectTimeoutMsParam)
    : undefined;
const tamperGossipOnce = query.get('tamperGossip') === '1';

function parseClampedQueryInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

const profile: VirtualNetProfile = {
  rttMs: parseClampedQueryInt(query.get('rtt'), topology === 'live' ? 0 : 25, 0, 300),
  jitterMs: parseClampedQueryInt(query.get('jitter'), topology === 'live' ? 0 : 5, 0, 100),
  lossPct: parseClampedQueryInt(query.get('loss'), 0, 0, 25),
};

elSelSession.value = topology;
elSelSync.value = syncMode;
elChkAutoDelay.checked = autoInputDelay;
elChkP2p.checked = p2pEnabled;
elChkAutopilot.checked = autopilot;
elInpRoom.value = hasExplicitQueryRoom
  ? (query.get('room') ?? 'lab-room')
  : generateFreshRoomId();
elRngRtt.value = String(profile.rttMs);
elRngJitter.value = String(profile.jitterMs);
elRngLoss.value = String(profile.lossPct);

let virtualRelay: VirtualLabRelay | null = null;
let primaryPeer: LabPeerRig | null = null;
let botPeer: LabPeerRig | null = null;
let lastConfirmedHud: LabHud | null = null;
const p1HudByTick = new Map<number, LabHud>();
let lastDesyncVerdict: ReplayBugBundleResult<LabConfig, LabDigestSlot> | null = null;
let lastConnectError: string | null = null;
const budgetWarnings: DevBudgetWarning[] = [];
const resolvedIceUrls: string[] = [];
const pressedKeys = new Set<string>();
let pointerTarget: PointerTargetView | null = null;
let pointerDown = false;
let botIntervalId: number | null = null;
let sessionSeq = 0;
let presetSeq = 0;
let lastSeenRollbackCount = 0;
let budgetFlashUntilMs = 0;

function setStoryBanner(tone: 'info' | 'warn' | 'danger', headline: string, body: string): void {
  elStoryBanner.className = tone === 'info' ? 'story-banner' : `story-banner ${tone}`;
  elStoryBanner.replaceChildren();
  const strong = document.createElement('strong');
  strong.textContent = `${headline} `;
  elStoryBanner.appendChild(strong);
  elStoryBanner.appendChild(document.createTextNode(body));
}

function syncPresetButtons(): void {
  for (let i = 0; i < presetButtons.length; i += 1) {
    const btn = presetButtons[i];
    if (btn === undefined) continue;
    const isCurrent = btn.dataset['preset'] === activePreset;
    btn.classList.toggle('active', isCurrent);
    btn.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
  }
}

function syncViewButtons(): void {
  const splitAvailable = topology === 'sandbox';
  elBtnViewSplit.disabled = !splitAvailable;
  const effectiveSplit = splitView && splitAvailable;
  elBtnViewSplit.classList.toggle('active', effectiveSplit);
  elBtnViewSplit.setAttribute('aria-pressed', effectiveSplit ? 'true' : 'false');
  elBtnViewSingle.classList.toggle('active', !effectiveSplit);
  elBtnViewSingle.setAttribute('aria-pressed', !effectiveSplit ? 'true' : 'false');

  elBtnXrayOn.classList.toggle('active', xrayEnabled);
  elBtnXrayOn.setAttribute('aria-pressed', xrayEnabled ? 'true' : 'false');
  elBtnXrayOff.classList.toggle('active', !xrayEnabled);
  elBtnXrayOff.setAttribute('aria-pressed', !xrayEnabled ? 'true' : 'false');
}

function updateStoryFromCurrentSettings(): void {
  if (lastConnectError !== null) {
    const isFull = lastConnectError.includes('409') || lastConnectError.toLowerCase().includes('full');
    setStoryBanner(
      'danger',
      isFull ? 'That room is already full!' : 'Connection failed:',
      isFull
        ? 'Click "New" next to Room ID to generate a fresh empty room, or switch back to In-Page 2P Sandbox.'
        : lastConnectError,
    );
    return;
  }
  if (lastDesyncVerdict?.hasDrift === true) {
    setStoryBanner(
      'danger',
      'Sync bug caught!',
      `Ironstep froze the match history, replayed it from tick 0, and proved Peer 1 drifted inside "${lastDesyncVerdict.driftedSubsystem ?? 'state'}".`,
    );
    return;
  }
  if (performance.now() < budgetFlashUntilMs) {
    setStoryBanner(
      'warn',
      'Performance Watchdog triggered!',
      'We intentionally slowed down a frame and inflated a snapshot—the advisor caught both spikes in the right sidebar.',
    );
    return;
  }
  if (topology === 'live') {
    setStoryBanner(
      'info',
      'Live 2-Tab Mode:',
      'Open "Tab 2 ↗" on the right to play across two real browser tabs connected through your local Node server.',
    );
    return;
  }
  if (syncMode === 'lockstep' && profile.rttMs >= 140) {
    setStoryBanner(
      'warn',
      activePreset === 'ocean-lockstep' ? 'Ocean Lag · Lockstep:' : 'Custom Lag · Lockstep:',
      `At ${profile.rttMs} ms ping, Lockstep waits for the server before moving. Click anywhere on the arena to feel the delay—then switch to Rollback to compare!`,
    );
    return;
  }
  if (syncMode === 'rollback' && profile.rttMs >= 140) {
    setStoryBanner(
      'info',
      activePreset === 'ocean-rollback' ? 'Ocean Lag · Rollback:' : 'Custom Lag · Rollback:',
      `At ${profile.rttMs} ms ping, P1 still responds instantly! Click anywhere on Pane 1 to steer and watch the dashed SERVER ring and flying packets catch up.`,
    );
    return;
  }
  setStoryBanner(
    'info',
    activePreset === 'wifi' ? 'Smooth Wi-Fi:' : 'Custom Network:',
    'Both screens run the exact same game math—watch the tiny cyan/amber input packets fly across the center wire. Click the arena or press WASD anytime to steer P1.',
  );
}

function updateLabels(): void {
  elLblRtt.textContent = `${profile.rttMs} ms`;
  elLblJitter.textContent = `${profile.jitterMs} ms`;
  elLblLoss.textContent = `${profile.lossPct}%`;
  elLossHint.hidden = p2pEnabled || profile.lossPct <= 0;
  elLiveRow.hidden = topology !== 'live';
  const room = encodeURIComponent(elInpRoom.value.trim() || 'lab-room');
  elLinkTab2.href = `?mode=live&room=${room}&sync=${syncMode}&p2p=${p2pEnabled ? '1' : '0'}&autoDelay=${autoInputDelay ? '1' : '0'}`;
  elPillMode.textContent = topology === 'live' ? `LIVE · ${elInpRoom.value.trim()}` : 'SANDBOX 2P';
  elPillSync.textContent = syncMode.toUpperCase();
  syncViewButtons();
  syncPresetButtons();
  updateStoryFromCurrentSettings();
}

function formatBudgetWarningPlain(w: DevBudgetWarning): string {
  if (w.code === 'step_budget_exceeded') {
    return `Slow frame math: ${w.message} [${w.code}]`;
  }
  if (w.code === 'snapshot_oversized') {
    return `Oversized save state: ${w.message} [${w.code}]`;
  }
  return `[${w.code}] ${w.message}`;
}

function pushBudgetWarning(warning: DevBudgetWarning): void {
  budgetWarnings.unshift(warning);
  if (budgetWarnings.length > 20) budgetWarnings.pop();
  budgetFlashUntilMs = performance.now() + 1400;
  elAdvisorCount.textContent = `${budgetWarnings.length} warn${budgetWarnings.length === 1 ? '' : 's'}`;
  elAdvisorCount.className = budgetWarnings.length > 0 ? 'pill warn mono' : 'pill mono';
  elAdvisorList.replaceChildren();
  for (let i = 0; i < budgetWarnings.length; i += 1) {
    const w = budgetWarnings[i];
    if (w === undefined) continue;
    const li = document.createElement('li');
    li.textContent = formatBudgetWarningPlain(w);
    elAdvisorList.appendChild(li);
  }
  updateStoryFromCurrentSettings();
}

function clearBudgetWarnings(): void {
  budgetWarnings.length = 0;
  budgetFlashUntilMs = 0;
  elAdvisorCount.textContent = '0 warns';
  elAdvisorCount.className = 'pill mono';
  elAdvisorList.replaceChildren();
  const li = document.createElement('li');
  li.className = 'muted';
  li.textContent = 'Nominal — zero budget warnings.';
  elAdvisorList.appendChild(li);
}

function formatPlainDesyncVerdict(
  result: ReplayBugBundleResult<LabConfig, LabDigestSlot>,
): string {
  if (!result.hasDrift) {
    return `All clear — canonical replay matched both players cleanly. [${result.verdict}]`;
  }
  const sub = result.driftedSubsystem ?? 'state';
  const slots = result.driftedSlots.map((s) => `Player ${s}`).join(' & ');
  const who = slots !== '' ? slots : 'A player';
  return `Caught! ${who} drifted out of sync in "${sub}" at tick ${result.replayedTick}. (${result.summary}) [${result.verdict}]`;
}

function renderDesyncResult(
  result: ReplayBugBundleResult<LabConfig, LabDigestSlot>,
  rawBundle: ClientDiagnosticBugBundle<LabDigestSlot>,
): void {
  lastDesyncVerdict = result;
  elVerdict.className = result.hasDrift ? 'verdict drift mono' : 'verdict clean mono';
  elVerdict.textContent = formatPlainDesyncVerdict(result);
  elDetails.hidden = false;
  elJson.textContent = JSON.stringify(
    {
      verdict: result.verdict,
      driftedSlots: result.driftedSlots,
      driftedSubsystem: result.driftedSubsystem,
      replayedTick: result.replayedTick,
      finalRootHex: `0x${(result.finalHashes.root >>> 0).toString(16).padStart(8, '0')}`,
      desyncComparison: result.desyncComparison,
      clientComparison: result.clientComparison,
      serverBundleTick: rawBundle.serverBundle.currentTick,
    },
    null,
    2,
  );
  const p1 = primaryPeer?.host.getFrontFrame()?.meta.hud?.players[0];
  if (p1 !== undefined && result.hasDrift) {
    arenaRenderer.triggerDesyncBurst(p1.xQ10, p1.yQ10, performance.now());
  }
  updateStoryFromCurrentSettings();
}

function inspectFrozenBundle(
  bundle: ClientDiagnosticBugBundle<LabDigestSlot>,
): ReplayBugBundleResult<LabConfig, LabDigestSlot> | null {
  try {
    const result = replayBugBundle<LabConfig, LabCommand, null, LabHud, LabDigestSlot>({
      bundle,
      createSim: () => new LabSim(),
      decodeConfig: decodeLabConfig,
      decodeReplayCommandStream: LAB_CMD_CODEC.decodeReplayCommandStream,
      digestSlotLabels: LAB_DIGEST_SLOTS,
    });
    renderDesyncResult(result, bundle);
    return result;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    elVerdict.className = 'verdict drift mono';
    elVerdict.textContent = `replayBugBundle() error: ${msg}`;
    return null;
  }
}

function createThrottledBrowserSocket(): OpenRoomSocketFn {
  return async (url, protocols, handlers) => {
    let closed = false;
    const upQueue = new FifoDelayQueue();
    const downQueue = new FifoDelayQueue();

    const sampleOneWay = (): number => {
      const baseOneWay = Math.max(0, profile.rttMs / 2);
      const jitter = Math.max(0, profile.jitterMs);
      return Math.max(
        0,
        Math.round(baseOneWay + (jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0)),
      );
    };

    const inner = await defaultOpenBrowserSocket(url, protocols, {
      onOpen: () => handlers.onOpen(),
      onClose: (code, reason) => {
        closed = true;
        upQueue.dispose();
        downQueue.dispose();
        handlers.onClose(code, reason);
      },
      onError: (msg) => handlers.onError(msg),
      onMessage: (data) => {
        downQueue.enqueue(sampleOneWay(), () => {
          if (!closed) handlers.onMessage(data);
        });
      },
    });
    return {
      send: (payload) => {
        if (closed) return;
        if (typeof payload === 'string') {
          inner.send(payload);
          return;
        }
        const copy = new Uint8Array(payload.byteLength);
        copy.set(payload);
        upQueue.enqueue(sampleOneWay(), () => {
          if (!closed) inner.send(copy);
        });
      },
      close: (code, reason) => {
        closed = true;
        upQueue.dispose();
        downQueue.dispose();
        inner.close(code, reason);
      },
    };
  };
}

function createLiveRtcPeerConnectionFactory(): CreateRtcPeerConnectionFn {
  let tampered = false;
  return (iceServers: readonly RtcIceServerConfig[]): RtcPeerConnectionLike | null => {
    for (let i = 0; i < iceServers.length; i += 1) {
      const srv = iceServers[i];
      if (srv === undefined) continue;
      const urls = typeof srv.urls === 'string' ? [srv.urls] : srv.urls;
      for (const u of urls) {
        if (!resolvedIceUrls.includes(u)) resolvedIceUrls.push(u);
      }
    }
    const base = defaultCreateRtcPeerConnection(iceServers);
    if (base === null) return null;
    if (iceTestMode === 'blackhole') {
      return {
        get connectionState() { return base.connectionState ?? 'new'; },
        get iceConnectionState() { return base.iceConnectionState ?? 'new'; },
        get onicecandidate() { return base.onicecandidate; },
        set onicecandidate(_fn) { base.onicecandidate = null; },
        get ondatachannel() { return base.ondatachannel; },
        set ondatachannel(fn) { base.ondatachannel = fn; },
        get onconnectionstatechange() { return base.onconnectionstatechange; },
        set onconnectionstatechange(fn) { base.onconnectionstatechange = fn; },
        get oniceconnectionstatechange() { return base.oniceconnectionstatechange; },
        set oniceconnectionstatechange(fn) { base.oniceconnectionstatechange = fn; },
        createDataChannel: (label, init) => base.createDataChannel(label, init),
        createOffer: () => base.createOffer(),
        createAnswer: () => base.createAnswer(),
        setLocalDescription: (desc) => base.setLocalDescription(desc),
        setRemoteDescription: (desc) => base.setRemoteDescription(desc),
        addIceCandidate: async () => {},
        close: () => base.close(),
      };
    }
    if (!tamperGossipOnce) return base;
    const origCreateDc = base.createDataChannel.bind(base);
    base.createDataChannel = (label, init) => {
      const dc = origCreateDc(label, init);
      const origSend = dc.send.bind(dc);
      dc.send = (data: Uint8Array) => {
        if (!tampered && data[0] === 0xd2) {
          try {
            const decoded = LAB_PROTOCOL.decodeRtcPeerFrame(data, DEFAULT_LAB_CONFIG);
            if (decoded.type === 'tickBundle' && decoded.entries.length > 0) {
              tampered = true;
              const forged = decoded.entries.map((entry, idx) =>
                idx === decoded.entries.length - 1
                  ? {
                      tick: entry.tick,
                      commands: [createLabInputCmd(1, INPUT_RIGHT | INPUT_DOWN, entry.tick)],
                    }
                  : { tick: entry.tick, commands: entry.commands },
              );
              origSend(
                LAB_PROTOCOL.encodeRtcTickBundleFrame(
                  {
                    branchId: decoded.branchId,
                    senderSlot: decoded.senderSlot,
                    entries: forged,
                  },
                  DEFAULT_LAB_CONFIG,
                ),
              );
              return;
            }
          } catch {
            // Fall through to unmodified frame
          }
        }
        origSend(data);
      };
      return dc;
    };
    return base;
  };
}

function buildIceResolver(): (() => Promise<readonly RtcIceServerConfig[]>) | undefined {
  if (iceTestMode === 'turn') {
    return async () => [
      ...DEFAULT_RTC_STUN_SERVERS,
      {
        urls: 'turn:turn.ironstep.invalid:3478?transport=udp',
        username: 'lab-turn',
        credential: 'ephemeral-token',
      },
    ];
  }
  if (iceTestMode === 'reject') {
    return async () => {
      throw new Error('Simulated TURN credential endpoint failure');
    };
  }
  return undefined;
}

function createPeerRig(
  isPrimary: boolean,
  relay: VirtualLabRelay | null,
): LabPeerRig {
  const sim = new LabSim();
  const proxy = new BudgetLabSimProxy(sim);
  const bridge = createLockstepHostBridge<LabHud>();
  const errors: string[] = [];

  const host = new DirectSimHost<LabConfig, LabCommand, null, LabHud>(proxy, {
    tickHz: LAB_TICK_HZ,
    inputPredictor: new RepeatLastCommandPredictor<LabCommand>(),
    ...(isPrimary
      ? {
          onBudgetWarning: pushBudgetWarning,
          budgetAdvisor: {
            stepBudgetRatio: 0.6,
            maxSnapshotBytes: 16_384,
            stepWarningCooldownTicks: 15,
          },
        }
      : {}),
    onFrame: (frame, tel) => {
      bridge.onFrame(frame, tel);
      if (isPrimary && frame.meta.hud !== undefined) {
        if (tel.clockMode === 'rollback') {
          const tick = frame.meta.tick >>> 0;
          p1HudByTick.set(tick, frame.meta.hud);
          if (p1HudByTick.size > 48) {
            const oldest = p1HudByTick.keys().next().value;
            if (oldest !== undefined) p1HudByTick.delete(oldest);
          }
        } else {
          lastConfirmedHud = frame.meta.hud;
        }
      }
    },
    onConfirmedTick: (ev, tel) => {
      bridge.onConfirmedTick(ev, tel);
      if (isPrimary && tel.clockMode === 'rollback') {
        const confirmedTick = ev.tick >>> 0;
        const matched = p1HudByTick.get(confirmedTick);
        if (matched !== undefined) {
          lastConfirmedHud = matched;
        } else {
          let bestTick = -1;
          let bestHud: LabHud | null = null;
          for (const [t, hud] of p1HudByTick) {
            if (t <= confirmedTick && t > bestTick) {
              bestTick = t;
              bestHud = hud;
            }
          }
          if (bestHud !== null) {
            lastConfirmedHud = bestHud;
          }
        }
        for (const t of p1HudByTick.keys()) {
          if (t + 32 < confirmedTick) {
            p1HudByTick.delete(t);
          }
        }
      }
    },
  });

  const adapter = createLockstepClientAdapter({
    protocol: LAB_PROTOCOL,
    replayCodec: LAB_REPLAY_CODEC,
    simVersion: LAB_SIM_VERSION,
    createDefaultConfig: () => DEFAULT_LAB_CONFIG,
  });

  const resolveIce = relay === null ? buildIceResolver() : undefined;
  const client = new LockstepClient<
    LabConfig,
    LabCommand,
    BaseJoinRoomRequest,
    LabDigestSlot,
    number
  >(host, adapter, {
    baseOrigin: relay !== null ? 'http://virtual.lab' : window.location.origin,
    ...(relay !== null
      ? { fetchFn: relay.fetchFn, openSocketFn: relay.openSocketFn }
      : { openSocketFn: createThrottledBrowserSocket() }),
    syncMode,
    rollback: { maxRollbackFrames: 24, inputDelayTicks: 0 },
    autoInputDelay,
    heartbeatIntervalTicks: 15,
    tabProbeTimeoutMs: 20,
    ...(isPrimary ? { onBudgetWarning: pushBudgetWarning } : {}),
    p2p: {
      enabled: p2pEnabled,
      enableTickGossip: true,
      createPeerConnection:
        relay !== null
          ? relay.createPeerConnectionFactory(isPrimary ? 1 : 2)
          : createLiveRtcPeerConnectionFactory(),
      ...(resolveIce !== undefined ? { resolveIceServers: resolveIce } : {}),
      ...(customConnectTimeoutMs !== undefined
        ? { connectTimeoutMs: customConnectTimeoutMs }
        : {}),
    },
    onDesyncBundleFrozen: isPrimary
      ? (bundle) => {
          inspectFrozenBundle(bundle);
        }
      : undefined,
    onError: (msg) => {
      errors.push(msg);
    },
  });
  bridge.attach(client);
  return { sim, proxy, host, client, errors, lastMask: 0 };
}

function teardownSession(): void {
  if (botIntervalId !== null) {
    window.clearInterval(botIntervalId);
    botIntervalId = null;
  }
  primaryPeer?.client.dispose();
  primaryPeer?.host.dispose();
  botPeer?.client.dispose();
  botPeer?.host.dispose();
  virtualRelay?.dispose();
  primaryPeer = null;
  botPeer = null;
  virtualRelay = null;
  lastConfirmedHud = null;
  p1HudByTick.clear();
  lastSeenRollbackCount = 0;
  pointerTarget = null;
  pointerDown = false;
}

async function startSession(): Promise<boolean> {
  const mySeq = ++sessionSeq;
  teardownSession();
  clearBudgetWarnings();
  arenaRenderer.clear();
  resolvedIceUrls.length = 0;
  lastDesyncVerdict = null;
  lastConnectError = null;
  elVerdict.className = 'verdict mono';
  elVerdict.textContent =
    'Clean — no desync detected. Click "Inject Desync" to trigger heartbeat alert and run replayBugBundle().';
  elDetails.hidden = true;
  sparkRtt.clear();
  sparkRb.clear();
  sparkLead.clear();
  sparkSim.clear();
  updateLabels();

  const roomId = elInpRoom.value.trim() || 'lab-room';
  try {
    if (topology === 'sandbox') {
      const relay = new VirtualLabRelay(
        roomId,
        1337,
        profile,
        DEFAULT_LAB_CONFIG,
        (ev) => arenaRenderer.pushPacket(ev, performance.now()),
      );
      virtualRelay = relay;
      const p1 = createPeerRig(true, relay);
      const p2 = createPeerRig(false, relay);
      primaryPeer = p1;
      botPeer = p2;
      await p1.client.connect(roomId, { seed: 1337, playerCount: 2, displayName: 'Peer-1' });
      if (mySeq !== sessionSeq) return false;
      await p2.client.connect(roomId, { displayName: 'Peer-2-Bot' });
    } else {
      const p1 = createPeerRig(true, null);
      primaryPeer = p1;
      await p1.client.connect(roomId, { seed: 1337, playerCount: 2, displayName: 'Lab-Tab' });
    }
  } catch (err: unknown) {
    if (mySeq !== sessionSeq) return false;
    const msg = err instanceof Error ? err.message : String(err);
    lastConnectError = msg;
    elVerdict.className = 'verdict drift mono';
    elVerdict.textContent = `Session connect failed: ${msg}`;
    updateStoryFromCurrentSettings();
    return false;
  }
  if (mySeq !== sessionSeq) return false;
  updateStoryFromCurrentSettings();

  let tickCounter = 0;
  botIntervalId = window.setInterval(() => {
    tickCounter += 1;
    if (primaryPeer !== null && primaryPeer.client.getState().phase === 'connected') {
      const slot = primaryPeer.client.getState().slot || 1;
      const p1Hud = primaryPeer.host.getFrontFrame()?.meta.hud;
      if (autopilot) {
        if (tickCounter % 3 === 0) {
          const mask = computeSmartBotMask(p1Hud, slot, tickCounter);
          if (mask !== primaryPeer.lastMask) {
            primaryPeer.lastMask = mask;
            primaryPeer.client.sendCommands([createLabInputCmd(slot, mask)]);
          }
        }
      } else {
        flushLocalManualInput();
      }
    }
    if (tickCounter % 3 === 0 && botPeer !== null && botPeer.client.getState().phase === 'connected') {
      const p2Hud = botPeer.host.getFrontFrame()?.meta.hud;
      const mask2 = computeSmartBotMask(p2Hud, 2, tickCounter + 17);
      if (mask2 !== botPeer.lastMask) {
        botPeer.lastMask = mask2;
        botPeer.client.sendCommands([createLabInputCmd(2, mask2)]);
      }
    }
  }, 33);
  return true;
}

function flushLocalManualInput(): void {
  if (autopilot || primaryPeer === null || primaryPeer.client.getState().phase !== 'connected') {
    return;
  }
  const slot = primaryPeer.client.getState().slot || 1;
  const p1Hud = primaryPeer.host.getFrontFrame()?.meta.hud;
  const mask = readManualMask(p1Hud, slot);
  if (mask !== primaryPeer.lastMask) {
    primaryPeer.lastMask = mask;
    primaryPeer.client.sendCommands([createLabInputCmd(slot, mask)]);
  }
}

function readKeyboardMask(): number {
  let mask = 0;
  if (pressedKeys.has('KeyW') || pressedKeys.has('ArrowUp')) mask |= INPUT_UP;
  if (pressedKeys.has('KeyS') || pressedKeys.has('ArrowDown')) mask |= INPUT_DOWN;
  if (pressedKeys.has('KeyA') || pressedKeys.has('ArrowLeft')) mask |= INPUT_LEFT;
  if (pressedKeys.has('KeyD') || pressedKeys.has('ArrowRight')) mask |= INPUT_RIGHT;
  return mask;
}

/**
 * Smooth 8-sector cone steering toward pointer target (outside LabSim).
 * Eliminates independent X/Y deadzone zig-zagging while snapping cleanly to P1's 8-way input.
 */
function readManualMask(hud: LabHud | undefined, slot: number): number {
  const keyMask = readKeyboardMask();
  if (keyMask !== 0) {
    return keyMask;
  }
  if (pointerTarget === null || !pointerTarget.active || hud === undefined) {
    return 0;
  }
  const me = hud.players[slot - 1];
  if (me === undefined) return 0;
  const dx = pointerTarget.xTile - me.xQ10 / Q10_SCALE;
  const dy = pointerTarget.yTile - me.yQ10 / Q10_SCALE;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.65) {
    if (!pointerDown) {
      pointerTarget = { ...pointerTarget, active: false };
    }
    return 0;
  }
  // Divide 360° into 8 clean 45° cones centered on E, SE, S, SW, W, NW, N, NE
  const sector = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
  const normalized = ((sector % 8) + 8) % 8;
  switch (normalized) {
    case 0: return INPUT_RIGHT;
    case 1: return INPUT_RIGHT | INPUT_DOWN;
    case 2: return INPUT_DOWN;
    case 3: return INPUT_LEFT | INPUT_DOWN;
    case 4: return INPUT_LEFT;
    case 5: return INPUT_LEFT | INPUT_UP;
    case 6: return INPUT_UP;
    case 7: return INPUT_RIGHT | INPUT_UP;
    default: return 0;
  }
}

/**
 * Coordinated orb-chasing steering (pure UI bot outside LabSim so simulation determinism is untouched).
 * Assigns Player 1 and Player 2 to *distinct* orbs whenever multiple orbs exist and gently routes
 * Player 2 around Player 1 when close so they stay visually clean and rarely stack on top of each other.
 */
function computeSmartBotMask(
  hud: LabHud | undefined,
  slot: number,
  step: number,
): number {
  const me = hud?.players[slot - 1];
  if (hud === undefined || me === undefined || hud.orbs.length === 0) {
    const dirs = [INPUT_RIGHT, INPUT_DOWN, INPUT_LEFT, INPUT_UP];
    return dirs[(Math.floor(step / 6) + slot) % dirs.length] ?? INPUT_RIGHT;
  }

  const p1 = hud.players[0];
  let p1TargetIdx = -1;
  if (p1 !== undefined) {
    let bestP1Dist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < hud.orbs.length; i += 1) {
      const orb = hud.orbs[i];
      if (orb === undefined) continue;
      const d = Math.hypot(orb.xQ10 - p1.xQ10, orb.yQ10 - p1.yQ10);
      if (d < bestP1Dist) {
        bestP1Dist = d;
        p1TargetIdx = i;
      }
    }
  }

  let bestOrb = hud.orbs[0];
  if (slot === 1 && p1TargetIdx >= 0) {
    bestOrb = hud.orbs[p1TargetIdx];
  } else {
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < hud.orbs.length; i += 1) {
      if (hud.orbs.length > 1 && i === p1TargetIdx) continue;
      const orb = hud.orbs[i];
      if (orb === undefined) continue;
      const d = Math.hypot(orb.xQ10 - me.xQ10, orb.yQ10 - me.yQ10);
      if (d < bestDist) {
        bestDist = d;
        bestOrb = orb;
      }
    }
  }
  if (bestOrb === undefined) return INPUT_RIGHT;

  let dx = bestOrb.xQ10 - me.xQ10;
  let dy = bestOrb.yQ10 - me.yQ10;

  // Gentle separation when P2 passes very close to P1 so circles stay cleanly readable
  if (slot === 2 && p1 !== undefined) {
    const sepX = me.xQ10 - p1.xQ10;
    const sepY = me.yQ10 - p1.yQ10;
    const sepDist = Math.hypot(sepX, sepY);
    if (sepDist > 0 && sepDist < Q10_SCALE * 3.5) {
      const push = (Q10_SCALE * 3.5 - sepDist) * 1.4;
      dx += (sepX / sepDist) * push;
      dy += (sepY / sepDist) * push;
    }
  }

  const deadzone = Q10_SCALE * 0.45;
  let mask = 0;
  if (dx > deadzone) mask |= INPUT_RIGHT;
  else if (dx < -deadzone) mask |= INPUT_LEFT;
  if (dy > deadzone) mask |= INPUT_DOWN;
  else if (dy < -deadzone) mask |= INPUT_UP;
  return mask === 0 ? INPUT_RIGHT : mask;
}

function renderArenaAndTelemetry(): void {
  const nowMs = performance.now();
  const p1Frame = primaryPeer?.host.getFrontFrame() ?? null;
  const p2Frame = botPeer?.host.getFrontFrame() ?? null;
  const p1Hud = p1Frame?.meta.hud;
  const p2Hud = p2Frame?.meta.hud;

  let rttMs = topology === 'sandbox' ? profile.rttMs : 0;
  let lead = 0;

  if (primaryPeer !== null) {
    const state = primaryPeer.client.getState();
    const tel = primaryPeer.host.getTelemetry();
    const metrics = primaryPeer.client.getRollbackNetMetrics();
    const links = primaryPeer.client.getPeerLinkStates();
    const transport = summarizeNetTransport(state, links, { p2pEnabled });

    elPillTransport.textContent = transport.label;
    elPillTransport.className = transport.mode === 'p2p' ? 'pill accent' : 'pill';
    elPillTick.textContent = `t=${tel?.tick ?? state.appliedTick}`;

    rttMs = metrics?.rttMs ?? rttMs;
    const rbDepth = metrics?.lastRollbackDepth ?? 0;
    const rbCount = metrics?.rollbackCount ?? 0;
    lead = metrics?.predictionFrames ?? 0;
    const simMs = tel?.simEmaMs ?? 0;

    if (rbCount > lastSeenRollbackCount) {
      lastSeenRollbackCount = rbCount;
      const p2InP1 = p1Hud?.players[1] ?? p1Hud?.players[0];
      if (p2InP1 !== undefined && rbDepth > 0) {
        arenaRenderer.triggerRollbackPulse(p2InP1.xQ10, p2InP1.yQ10, rbDepth, nowMs);
      }
    }

    elValRtt.textContent = `${Math.round(rttMs)} ms`;
    elValRb.textContent = `${rbDepth} f`;
    elValLead.textContent = `${lead} f`;
    elValSim.textContent = `${simMs.toFixed(2)} ms`;
    elKpiConfirmed.textContent = String(metrics?.confirmedTick ?? state.appliedTick);
    elKpiDelay.textContent = `${metrics?.inputDelayTicks ?? 0} f`;
    elKpiRollbacks.textContent = String(rbCount);
    elKpiMispreds.textContent = String(metrics?.mispredictionCount ?? 0);
    elKpiDilation.textContent = `${(metrics?.clockDilationPct ?? 0).toFixed(1)}%`;
    if (p1Hud !== undefined) {
      elKpiScore.textContent = String(p1Hud.score);
    }

    sparkRtt.push(rttMs);
    sparkRb.push(rbDepth);
    sparkLead.push(lead);
    sparkSim.push(simMs);
    sparkRtt.draw();
    sparkRb.draw();
    sparkLead.draw();
    sparkSim.draw();
  }

  arenaRenderer.draw({
    nowMs,
    syncMode,
    splitView: splitView && topology === 'sandbox',
    xrayEnabled,
    p1Hud,
    p1ConfirmedHud: lastConfirmedHud,
    p2Hud,
    pointerTarget,
    predictionLead: lead,
    rttMs,
    hasDrift: lastDesyncVerdict?.hasDrift === true,
    driftArmed:
      primaryPeer !== null &&
      (primaryPeer.proxy.pendingDrift || primaryPeer.proxy.pendingDriftTick !== null),
    budgetFlashUntilMs,
  });
}

async function runInjectDesync(): Promise<ReplayBugBundleResult<LabConfig, LabDigestSlot> | null> {
  const rig = primaryPeer;
  if (rig === null) return null;
  const mySeq = sessionSeq;
  lastDesyncVerdict = null;
  elDetails.hidden = true;
  rig.proxy.pendingDriftTick = null;
  rig.proxy.pendingDrift = true;
  elVerdict.className = 'verdict mono';
  elVerdict.textContent = 'Drift armed for next sim tick — waiting for heartbeat desync alert...';
  setStoryBanner(
    'warn',
    'Injecting sync bug...',
    'Corrupting Peer 1 position on the next tick to see if the engine catches it automatically.',
  );

  const deadline = performance.now() + 4000;
  while (lastDesyncVerdict === null && mySeq === sessionSeq && performance.now() < deadline) {
    await new Promise<void>((r) => window.setTimeout(r, 40));
  }
  if (mySeq !== sessionSeq) {
    return null;
  }
  if (lastDesyncVerdict !== null) {
    return lastDesyncVerdict;
  }
  try {
    const manualBundle = await rig.client.exportDesyncBugBundle();
    if (mySeq !== sessionSeq) return null;
    return inspectFrozenBundle(manualBundle);
  } catch (err: unknown) {
    if (mySeq !== sessionSeq) return null;
    const msg = err instanceof Error ? err.message : String(err);
    elVerdict.className = 'verdict drift mono';
    elVerdict.textContent = `Desync inspection failed: ${msg}`;
    return null;
  }
}

function triggerBudgetSpike(): void {
  if (primaryPeer === null) return;
  // Exceed 60% of 33.3 ms even across a 2-tick batch, and hold snapshot inflation across multi-tick rollback resimulation
  primaryPeer.proxy.extraStepWorkMs = 45;
  primaryPeer.proxy.extraSnapshotBytes = 20_000;
  primaryPeer.proxy.extraSnapshotCallsRemaining = 16;
}

function applySlidersToDom(): void {
  elRngRtt.value = String(profile.rttMs);
  elRngJitter.value = String(profile.jitterMs);
  elRngLoss.value = String(profile.lossPct);
  elSelSession.value = topology;
  elSelSync.value = syncMode;
  elChkAutoDelay.checked = autoInputDelay;
  elChkAutopilot.checked = autopilot;
}

function needsSessionResetForDemo(): boolean {
  return (
    primaryPeer === null ||
    primaryPeer.client.getState().phase !== 'connected' ||
    lastConnectError !== null ||
    lastDesyncVerdict?.hasDrift === true ||
    primaryPeer.proxy.pendingDrift ||
    primaryPeer.proxy.pendingDriftTick !== null
  );
}

async function applyDemoPreset(preset: Exclude<DemoPresetId, 'custom'>): Promise<void> {
  const myPresetSeq = ++presetSeq;
  activePreset = preset;
  if (preset === 'wifi') {
    topology = 'sandbox';
    syncMode = 'rollback';
    autoInputDelay = true;
    autopilot = true;
    profile.rttMs = 25;
    profile.jitterMs = 5;
    profile.lossPct = 0;
    applySlidersToDom();
    await startSession();
    return;
  }
  if (preset === 'ocean-rollback') {
    topology = 'sandbox';
    syncMode = 'rollback';
    autoInputDelay = false;
    profile.rttMs = 220;
    profile.jitterMs = 35;
    profile.lossPct = 0;
    applySlidersToDom();
    await startSession();
    return;
  }
  if (preset === 'ocean-lockstep') {
    topology = 'sandbox';
    syncMode = 'lockstep';
    autoInputDelay = false;
    profile.rttMs = 220;
    profile.jitterMs = 35;
    profile.lossPct = 0;
    applySlidersToDom();
    await startSession();
    return;
  }
  if (preset === 'desync') {
    if (topology !== 'sandbox' || needsSessionResetForDemo()) {
      topology = 'sandbox';
      syncMode = 'rollback';
      profile.rttMs = 40;
      profile.jitterMs = 10;
      profile.lossPct = 0;
      applySlidersToDom();
      const ok = await startSession();
      if (!ok || myPresetSeq !== presetSeq) return;
    }
    syncPresetButtons();
    await runInjectDesync();
    return;
  }
  if (preset === 'overload') {
    if (needsSessionResetForDemo()) {
      if (topology !== 'sandbox') {
        topology = 'sandbox';
        applySlidersToDom();
      }
      const ok = await startSession();
      if (!ok || myPresetSeq !== presetSeq) return;
    }
    syncPresetButtons();
    triggerBudgetSpike();
  }
}

const uiListeners = new AbortController();
const { signal } = uiListeners;

for (let i = 0; i < presetButtons.length; i += 1) {
  const btn = presetButtons[i];
  if (btn === undefined) continue;
  btn.addEventListener(
    'click',
    () => {
      const id = btn.dataset['preset'];
      if (
        id === 'wifi' ||
        id === 'ocean-rollback' ||
        id === 'ocean-lockstep' ||
        id === 'desync' ||
        id === 'overload'
      ) {
        void applyDemoPreset(id);
      }
    },
    { signal },
  );
}

elBtnXrayOn.addEventListener(
  'click',
  () => {
    xrayEnabled = true;
    syncViewButtons();
    renderArenaAndTelemetry();
  },
  { signal },
);

elBtnXrayOff.addEventListener(
  'click',
  () => {
    xrayEnabled = false;
    syncViewButtons();
    renderArenaAndTelemetry();
  },
  { signal },
);

elBtnViewSplit.addEventListener(
  'click',
  () => {
    splitView = true;
    syncViewButtons();
    renderArenaAndTelemetry();
  },
  { signal },
);

elBtnViewSingle.addEventListener(
  'click',
  () => {
    splitView = false;
    syncViewButtons();
    renderArenaAndTelemetry();
  },
  { signal },
);

elSelSession.addEventListener(
  'change',
  () => {
    activePreset = 'custom';
    topology = elSelSession.value === 'live' ? 'live' : 'sandbox';
    if (topology === 'live') {
      if (!userCustomizedRoom) {
        elInpRoom.value = generateFreshRoomId();
      }
      if (profile.rttMs === 25) {
        profile.rttMs = 0;
        profile.jitterMs = 0;
        elRngRtt.value = '0';
        elRngJitter.value = '0';
      }
    }
    void startSession();
  },
  { signal },
);

elSelSync.addEventListener(
  'change',
  () => {
    activePreset = 'custom';
    syncMode = elSelSync.value === 'lockstep' ? 'lockstep' : 'rollback';
    void startSession();
  },
  { signal },
);

elChkAutoDelay.addEventListener(
  'change',
  () => {
    activePreset = 'custom';
    autoInputDelay = elChkAutoDelay.checked;
    void startSession();
  },
  { signal },
);

elChkP2p.addEventListener(
  'change',
  () => {
    activePreset = 'custom';
    p2pEnabled = elChkP2p.checked;
    void startSession();
  },
  { signal },
);

elChkAutopilot.addEventListener(
  'change',
  () => {
    autopilot = elChkAutopilot.checked;
    if (autopilot) {
      pointerTarget = null;
    }
  },
  { signal },
);

elRngRtt.addEventListener(
  'input',
  () => {
    activePreset = 'custom';
    profile.rttMs = Number(elRngRtt.value);
    updateLabels();
  },
  { signal },
);

elRngJitter.addEventListener(
  'input',
  () => {
    activePreset = 'custom';
    profile.jitterMs = Number(elRngJitter.value);
    updateLabels();
  },
  { signal },
);

elRngLoss.addEventListener(
  'input',
  () => {
    activePreset = 'custom';
    profile.lossPct = Number(elRngLoss.value);
    updateLabels();
  },
  { signal },
);

elInpRoom.addEventListener(
  'input',
  () => {
    userCustomizedRoom = true;
    updateLabels();
  },
  { signal },
);
elBtnNewRoom.addEventListener(
  'click',
  () => {
    userCustomizedRoom = true;
    elInpRoom.value = generateFreshRoomId();
    updateLabels();
    if (topology === 'live') {
      void startSession();
    }
  },
  { signal },
);
elBtnConnect.addEventListener(
  'click',
  () => {
    void startSession();
  },
  { signal },
);
elBtnDesync.addEventListener(
  'click',
  () => {
    activePreset = 'desync';
    syncPresetButtons();
    void runInjectDesync();
  },
  { signal },
);
elBtnBudget.addEventListener(
  'click',
  () => {
    void applyDemoPreset('overload');
  },
  { signal },
);
elBtnReset.addEventListener(
  'click',
  () => {
    if (activePreset === 'desync' || activePreset === 'overload') {
      activePreset = 'custom';
    }
    void startSession();
  },
  { signal },
);

// Interactive Click / Drag Steering on Arena Canvas
const steerToPointer = (ev: PointerEvent, isNewClick: boolean): void => {
  const tile = arenaRenderer.clientPointToP1Tile(ev.clientX, ev.clientY, isNewClick);
  if (tile === null) return;
  if (autopilot) {
    autopilot = false;
    elChkAutopilot.checked = false;
  }
  pointerTarget = {
    xTile: tile.xTile,
    yTile: tile.yTile,
    active: true,
    clickedAtMs: isNewClick ? performance.now() : (pointerTarget?.clickedAtMs ?? performance.now()),
  };
  flushLocalManualInput();
};

elCanvas.addEventListener(
  'pointerdown',
  (ev) => {
    if (ev.button !== 0) return;
    if (arenaRenderer.clientPointToP1Tile(ev.clientX, ev.clientY, true) === null) {
      return;
    }
    pointerDown = true;
    try {
      elCanvas.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer ID
    }
    steerToPointer(ev, true);
  },
  { signal },
);

elCanvas.addEventListener(
  'pointermove',
  (ev) => {
    if (!pointerDown) return;
    steerToPointer(ev, false);
  },
  { signal },
);

const onPointerEnd = (): void => {
  pointerDown = false;
};
elCanvas.addEventListener('pointerup', onPointerEnd, { signal });
elCanvas.addEventListener('pointercancel', onPointerEnd, { signal });
elCanvas.addEventListener('lostpointercapture', onPointerEnd, { signal });

const onKeyDown = (ev: KeyboardEvent): void => {
  if (isEditableEventTarget(ev.target)) {
    return;
  }
  if (
    ev.code === 'KeyW' || ev.code === 'KeyA' || ev.code === 'KeyS' || ev.code === 'KeyD' ||
    ev.code === 'ArrowUp' || ev.code === 'ArrowDown' || ev.code === 'ArrowLeft' || ev.code === 'ArrowRight'
  ) {
    pressedKeys.add(ev.code);
    pointerTarget = null;
    if (autopilot) {
      autopilot = false;
      elChkAutopilot.checked = false;
    }
    flushLocalManualInput();
  }
};

const onKeyUp = (ev: KeyboardEvent): void => {
  if (pressedKeys.delete(ev.code)) {
    flushLocalManualInput();
  }
};

const onWindowBlur = (): void => {
  if (pressedKeys.size > 0 || pointerDown) {
    pressedKeys.clear();
    pointerDown = false;
    flushLocalManualInput();
  }
};

window.addEventListener('keydown', onKeyDown, { signal });
window.addEventListener('keyup', onKeyUp, { signal });
window.addEventListener('blur', onWindowBlur, { signal });

window.__IRONSTEP_LAB__ = {
  getSnapshot() {
    const state = primaryPeer?.client.getState();
    const tel = primaryPeer?.host.getTelemetry();
    const metrics = primaryPeer?.client.getRollbackNetMetrics();
    const links = primaryPeer?.client.getPeerLinkStates() ?? [];
    const transport = summarizeNetTransport(state, links, { p2pEnabled });
    return {
      topology,
      syncMode,
      phase: state?.phase ?? 'disconnected',
      slot: state?.slot ?? 0,
      tick: tel?.tick ?? state?.appliedTick ?? 0,
      confirmedTick: metrics?.confirmedTick ?? state?.appliedTick ?? 0,
      rollbackCount: metrics?.rollbackCount ?? 0,
      inputDelayTicks: metrics?.inputDelayTicks ?? 0,
      transport: transport.label,
      rootHash: primaryPeer !== null ? primaryPeer.sim.hash().root >>> 0 : 0,
      resolvedIceUrls: resolvedIceUrls.slice(),
      budgetWarnings: budgetWarnings.slice(),
      errors: primaryPeer?.errors.slice() ?? [],
      desyncVerdict: lastDesyncVerdict,
    };
  },
  injectDesync: runInjectDesync,
  triggerBudgetSpike,
  setImpairment(rttMs: number, jitterMs: number, lossPct: number) {
    profile.rttMs = rttMs;
    profile.jitterMs = jitterMs;
    profile.lossPct = lossPct;
    elRngRtt.value = String(rttMs);
    elRngJitter.value = String(jitterMs);
    elRngLoss.value = String(lossPct);
    updateLabels();
  },
  async setSyncMode(mode: LockstepSyncMode) {
    syncMode = mode;
    elSelSync.value = mode;
    await startSession();
  },
  async setAutoInputDelay(enabled: boolean) {
    autoInputDelay = enabled;
    elChkAutoDelay.checked = enabled;
    await startSession();
  },
};

let rafId = 0;
function rafLoop(): void {
  renderArenaAndTelemetry();
  rafId = window.requestAnimationFrame(rafLoop);
}

void startSession();
rafId = window.requestAnimationFrame(rafLoop);

import.meta.hot?.dispose(() => {
  window.cancelAnimationFrame(rafId);
  uiListeners.abort();
  toggletips.dispose();
  teardownSession();
});
