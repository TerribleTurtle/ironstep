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
  LockstepHostBridge,
  LockstepSyncMode,
  OpenRoomSocketFn,
  RtcDataChannelLike,
  RtcIceServerConfig,
  RtcPeerConnectionLike,
} from '@terribleturtles/ironstep/net';
import {
  DirectSimHost,
  replayBugBundle,
} from '@terribleturtles/ironstep/runtime';
import type { ReplayBugBundleResult } from '@terribleturtles/ironstep/runtime';
import {
  Q10_SCALE,
  RepeatLastCommandPredictor,
} from '@terribleturtles/ironstep/sim';
import type {
  DevBudgetWarning,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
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
  LAB_ARENA_H,
  LAB_ARENA_W,
  LAB_CMD_CODEC,
  LAB_REPLAY_CODEC,
  LAB_SIM_VERSION,
  LAB_TICK_HZ,
  LabSim,
  createLabInputCmd,
  decodeLabConfig,
} from './game/sim/labSim.ts';
import type { LabCommand, LabConfig, LabHud } from './game/sim/labSim.ts';
import { SparklineChart } from './ui/sparkline.ts';

type TopologyMode = 'sandbox' | 'live';
type IceTestMode = 'stun' | 'turn' | 'reject' | 'blackhole';

/** Optional non-sim wrapper allowing 1-click Dev Budget Advisor & durable rollback-safe drift demos while keeping LabSim pure. */
class BudgetLabSimProxy implements SimModule<LabConfig, LabCommand, null, LabHud> {
  public readonly simVersion = LAB_SIM_VERSION;
  public readonly inner: LabSim;
  public extraStepWorkMs = 0;
  public extraSnapshotBytes = 0;
  public pendingDrift = false;
  public pendingDriftTick: number | null = null;
  public driftSlot = 1;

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
      this.inner.injectLocalDrift(this.driftSlot);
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
    if (this.extraSnapshotBytes <= 0) {
      return baseLen;
    }
    const total = baseLen + this.extraSnapshotBytes;
    if (dest.byteLength < total) {
      throw new RangeError(`Buffer too small for spiked snapshot (${dest.byteLength} < ${total})`);
    }
    dest.fill(0, baseLen, total);
    this.extraSnapshotBytes = 0;
    return total;
  }

  public serialize(): Uint8Array {
    const base = this.inner.serialize();
    if (this.extraSnapshotBytes <= 0) return base;
    const padded = new Uint8Array(base.byteLength + this.extraSnapshotBytes);
    padded.set(base);
    this.extraSnapshotBytes = 0;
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
  readonly bridge: LockstepHostBridge<number, LabHud>;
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

const elCanvas = byId('arena-canvas', HTMLCanvasElement);
const elPillMode = byId('pill-mode', HTMLSpanElement);
const elPillTransport = byId('pill-transport', HTMLSpanElement);
const elPillSync = byId('pill-sync', HTMLSpanElement);
const elPillTick = byId('pill-tick', HTMLSpanElement);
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

const sparkRtt = new SparklineChart(byId('spark-rtt', HTMLCanvasElement), {
  color: '#38bdf8',
  maxCap: 200,
});
const sparkRb = new SparklineChart(byId('spark-rb', HTMLCanvasElement), {
  color: '#f87171',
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
  rttMs: parseClampedQueryInt(query.get('rtt'), topology === 'live' ? 0 : 60, 0, 300),
  jitterMs: parseClampedQueryInt(query.get('jitter'), topology === 'live' ? 0 : 15, 0, 100),
  lossPct: parseClampedQueryInt(query.get('loss'), 0, 0, 25),
};

elSelSession.value = topology;
elSelSync.value = syncMode;
elChkAutoDelay.checked = autoInputDelay;
elChkP2p.checked = p2pEnabled;
elChkAutopilot.checked = autopilot;
elInpRoom.value = query.get('room') ?? 'lab-room';
elRngRtt.value = String(profile.rttMs);
elRngJitter.value = String(profile.jitterMs);
elRngLoss.value = String(profile.lossPct);

let virtualRelay: VirtualLabRelay | null = null;
let primaryPeer: LabPeerRig | null = null;
let botPeer: LabPeerRig | null = null;
let lastConfirmedHud: LabHud | null = null;
let lastDesyncVerdict: ReplayBugBundleResult<LabConfig, LabDigestSlot> | null = null;
let lastObservedRollbackCount = 0;
let pendingMaxRollbackDepth = 0;
const budgetWarnings: DevBudgetWarning[] = [];
const resolvedIceUrls: string[] = [];
const pressedKeys = new Set<string>();
let botIntervalId: number | null = null;
let sessionSeq = 0;

function updateLabels(): void {
  elLblRtt.textContent = `${profile.rttMs} ms`;
  elLblJitter.textContent = `${profile.jitterMs} ms`;
  elLblLoss.textContent = `${profile.lossPct}%`;
  elLiveRow.hidden = topology !== 'live';
  const room = encodeURIComponent(elInpRoom.value.trim() || 'lab-room');
  elLinkTab2.href = `?mode=live&room=${room}&sync=${syncMode}&p2p=${p2pEnabled ? '1' : '0'}&autoDelay=${autoInputDelay ? '1' : '0'}`;
  elPillMode.textContent = topology === 'live' ? `LIVE · ${elInpRoom.value.trim()}` : 'SANDBOX 2P';
  elPillSync.textContent = syncMode.toUpperCase();
}

function pushBudgetWarning(warning: DevBudgetWarning): void {
  budgetWarnings.unshift(warning);
  if (budgetWarnings.length > 20) budgetWarnings.pop();
  elAdvisorCount.textContent = `${budgetWarnings.length} warn${budgetWarnings.length === 1 ? '' : 's'}`;
  elAdvisorCount.className = budgetWarnings.length > 0 ? 'pill warn mono' : 'pill mono';
  elAdvisorList.replaceChildren();
  for (let i = 0; i < budgetWarnings.length; i += 1) {
    const w = budgetWarnings[i];
    if (w === undefined) continue;
    const li = document.createElement('li');
    li.textContent = `[${w.code}] ${w.message}`;
    elAdvisorList.appendChild(li);
  }
}

function clearBudgetWarnings(): void {
  budgetWarnings.length = 0;
  elAdvisorCount.textContent = '0 warns';
  elAdvisorCount.className = 'pill mono';
  elAdvisorList.replaceChildren();
  const li = document.createElement('li');
  li.className = 'muted';
  li.textContent = 'Nominal — zero budget warnings.';
  elAdvisorList.appendChild(li);
}

function renderDesyncResult(
  result: ReplayBugBundleResult<LabConfig, LabDigestSlot>,
  rawBundle: ClientDiagnosticBugBundle<LabDigestSlot>,
): void {
  lastDesyncVerdict = result;
  elVerdict.className = result.hasDrift ? 'verdict drift mono' : 'verdict clean mono';
  elVerdict.textContent = `[${result.verdict}] ${result.summary}`;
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
    let lastUpDeliverAt = 0;
    let lastDownDeliverAt = 0;
    const timers = new Set<number>();

    const clearTimers = (): void => {
      for (const id of timers) {
        window.clearTimeout(id);
      }
      timers.clear();
    };

    const scheduleFifo = (direction: 'up' | 'down', fn: () => void): void => {
      if (closed) return;
      const baseOneWay = Math.max(0, profile.rttMs / 2);
      const jitter = Math.max(0, profile.jitterMs);
      const sampled = Math.max(
        0,
        Math.round(baseOneWay + (jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0)),
      );
      const now = performance.now();
      const prev = direction === 'up' ? lastUpDeliverAt : lastDownDeliverAt;
      const deliverAt = now + sampled >= prev ? now + sampled : prev;
      if (direction === 'up') {
        lastUpDeliverAt = deliverAt;
      } else {
        lastDownDeliverAt = deliverAt;
      }
      const delay = Math.max(0, Math.ceil(deliverAt - now));
      if (delay <= 0) {
        fn();
        return;
      }
      const id = window.setTimeout(() => {
        timers.delete(id);
        if (!closed) fn();
      }, delay);
      timers.add(id);
    };

    const inner = await defaultOpenBrowserSocket(url, protocols, {
      onOpen: () => handlers.onOpen(),
      onClose: (code, reason) => {
        closed = true;
        clearTimers();
        handlers.onClose(code, reason);
      },
      onError: (msg) => handlers.onError(msg),
      onMessage: (data) => scheduleFifo('down', () => handlers.onMessage(data)),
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
        scheduleFifo('up', () => {
          if (!closed) inner.send(copy);
        });
      },
      close: (code, reason) => {
        closed = true;
        clearTimers();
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
      // Suppress ICE trickle & reject remote ICE to deterministically exercise the 8 s NAT fallback in real Chrome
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

    const channelCleanups: (() => void)[] = [];
    const wrapDataChannel = (dc: RtcDataChannelLike): RtcDataChannelLike => {
      const origSend = dc.send.bind(dc);
      const origClose = dc.close.bind(dc);
      const timers = new Set<number>();
      let closed = false;

      const clearTimers = (): void => {
        for (const id of timers) {
          window.clearTimeout(id);
        }
        timers.clear();
      };
      channelCleanups.push(() => {
        closed = true;
        clearTimers();
      });

      const sampleP2pDelayMs = (): number => {
        const baseOneWay = Math.max(0, (profile.rttMs * 0.6) / 2);
        const jitter = Math.max(0, profile.jitterMs * 0.6);
        const offset = jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0;
        return Math.max(0, Math.round(baseOneWay + offset));
      };

      const shouldDropP2p = (): boolean =>
        profile.lossPct > 0 && Math.random() * 100 < profile.lossPct;

      dc.send = (data: Uint8Array) => {
        if (closed) return;
        let outbound = data;
        if (tamperGossipOnce && !tampered && data[0] === 0xd2) {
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
              outbound = LAB_PROTOCOL.encodeRtcTickBundleFrame(
                {
                  branchId: decoded.branchId,
                  senderSlot: decoded.senderSlot,
                  entries: forged,
                },
                DEFAULT_LAB_CONFIG,
              );
            }
          } catch {
            // Fall through to unmodified frame
          }
        }
        if (shouldDropP2p()) {
          return;
        }
        const delayMs = sampleP2pDelayMs();
        if (delayMs <= 0) {
          origSend(outbound);
          return;
        }
        const copy = new Uint8Array(outbound.byteLength);
        copy.set(outbound);
        const id = window.setTimeout(() => {
          timers.delete(id);
          if (!closed && dc.readyState === 'open') {
            origSend(copy);
          }
        }, delayMs);
        timers.add(id);
      };

      dc.close = () => {
        closed = true;
        clearTimers();
        origClose();
      };

      return dc;
    };

    let userOnDataChannel: ((event: { readonly channel: RtcDataChannelLike }) => void) | null = null;
    return {
      get connectionState() { return base.connectionState ?? 'new'; },
      get iceConnectionState() { return base.iceConnectionState ?? 'new'; },
      get onicecandidate() { return base.onicecandidate; },
      set onicecandidate(fn) { base.onicecandidate = fn; },
      get ondatachannel() { return userOnDataChannel; },
      set ondatachannel(fn) {
        userOnDataChannel = fn;
        base.ondatachannel =
          fn === null
            ? null
            : (evt) => {
                fn({ channel: wrapDataChannel(evt.channel) });
              };
      },
      get onconnectionstatechange() { return base.onconnectionstatechange; },
      set onconnectionstatechange(fn) { base.onconnectionstatechange = fn; },
      get oniceconnectionstatechange() { return base.oniceconnectionstatechange; },
      set oniceconnectionstatechange(fn) { base.oniceconnectionstatechange = fn; },
      createDataChannel: (label, init) => wrapDataChannel(base.createDataChannel(label, init)),
      createOffer: () => base.createOffer(),
      createAnswer: () => base.createAnswer(),
      setLocalDescription: (desc) => base.setLocalDescription(desc),
      setRemoteDescription: (desc) => base.setRemoteDescription(desc),
      addIceCandidate: (cand) => base.addIceCandidate(cand),
      close: () => {
        for (const cleanup of channelCleanups) {
          cleanup();
        }
        channelCleanups.length = 0;
        base.close();
      },
    };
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

  const recordRollbackDepth = (rollbackCount: number, lastDepth: number): void => {
    if (rollbackCount > lastObservedRollbackCount) {
      lastObservedRollbackCount = rollbackCount;
      if (lastDepth > pendingMaxRollbackDepth) {
        pendingMaxRollbackDepth = lastDepth;
      }
    }
  };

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
      if (isPrimary) {
        if (tel.rollback !== undefined) {
          recordRollbackDepth(tel.rollback.rollbackCount, tel.rollback.lastRollbackDepth);
        }
        if (
          frame.meta.hud !== undefined &&
          (tel.clockMode !== 'rollback' || frame.meta.tick <= (tel.confirmedTick ?? 0))
        ) {
          lastConfirmedHud = frame.meta.hud;
        }
      }
    },
    onConfirmedTick: (ev, tel) => {
      bridge.onConfirmedTick(ev, tel);
      if (isPrimary) {
        if (tel.rollback !== undefined) {
          recordRollbackDepth(tel.rollback.rollbackCount, tel.rollback.lastRollbackDepth);
        }
        if (ev.hud !== undefined) {
          lastConfirmedHud = ev.hud;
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
          ? relay.createPeerConnectionFactory()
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
  return { sim, proxy, host, bridge, client, errors, lastMask: 0 };
}

function teardownSession(): void {
  if (botIntervalId !== null) {
    window.clearInterval(botIntervalId);
    botIntervalId = null;
  }
  primaryPeer?.bridge.detach();
  botPeer?.bridge.detach();
  primaryPeer?.client.dispose();
  primaryPeer?.host.dispose();
  botPeer?.client.dispose();
  botPeer?.host.dispose();
  virtualRelay?.dispose();
  primaryPeer = null;
  botPeer = null;
  virtualRelay = null;
  lastConfirmedHud = null;
  lastObservedRollbackCount = 0;
  pendingMaxRollbackDepth = 0;
}

async function startSession(): Promise<void> {
  const mySeq = ++sessionSeq;
  teardownSession();
  clearBudgetWarnings();
  resolvedIceUrls.length = 0;
  lastDesyncVerdict = null;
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
      const relay = new VirtualLabRelay(roomId, 1337, profile, DEFAULT_LAB_CONFIG);
      virtualRelay = relay;
      const p1 = createPeerRig(true, relay);
      const p2 = createPeerRig(false, relay);
      primaryPeer = p1;
      botPeer = p2;
      await p1.client.connect(roomId, { seed: 1337, playerCount: 2, displayName: 'Peer-1' });
      if (mySeq !== sessionSeq) return;
      await p2.client.connect(roomId, { displayName: 'Peer-2-Bot' });
    } else {
      const p1 = createPeerRig(true, null);
      primaryPeer = p1;
      await p1.client.connect(roomId, { seed: 1337, playerCount: 2, displayName: 'Lab-Tab' });
    }
  } catch (err: unknown) {
    if (mySeq !== sessionSeq) return;
    const msg = err instanceof Error ? err.message : String(err);
    elVerdict.className = 'verdict drift mono';
    elVerdict.textContent = `Session connect failed: ${msg}`;
    return;
  }
  if (mySeq !== sessionSeq) return;

  let phaseCounter = 0;
  botIntervalId = window.setInterval(() => {
    phaseCounter += 1;
    if (primaryPeer !== null && primaryPeer.client.getState().phase === 'connected') {
      const slot = primaryPeer.client.getState().slot || 1;
      const mask = autopilot ? computeBotMask(phaseCounter, slot) : readKeyboardMask();
      if (mask !== primaryPeer.lastMask) {
        primaryPeer.lastMask = mask;
        primaryPeer.client.sendCommands([createLabInputCmd(slot, mask)]);
      }
    }
    if (botPeer !== null && botPeer.client.getState().phase === 'connected') {
      const mask2 = computeBotMask(phaseCounter + 17, 2);
      if (mask2 !== botPeer.lastMask) {
        botPeer.lastMask = mask2;
        botPeer.client.sendCommands([createLabInputCmd(2, mask2)]);
      }
    }
  }, 140);
}

function readKeyboardMask(): number {
  let mask = 0;
  if (pressedKeys.has('KeyW') || pressedKeys.has('ArrowUp')) mask |= INPUT_UP;
  if (pressedKeys.has('KeyS') || pressedKeys.has('ArrowDown')) mask |= INPUT_DOWN;
  if (pressedKeys.has('KeyA') || pressedKeys.has('ArrowLeft')) mask |= INPUT_LEFT;
  if (pressedKeys.has('KeyD') || pressedKeys.has('ArrowRight')) mask |= INPUT_RIGHT;
  return mask;
}

function computeBotMask(step: number, slot: number): number {
  const dirs = [INPUT_RIGHT, INPUT_DOWN, INPUT_LEFT, INPUT_UP];
  const idx = (Math.floor(step / 6) + slot) % dirs.length;
  return dirs[idx] ?? INPUT_RIGHT;
}

function renderArenaAndTelemetry(): void {
  const ctx = elCanvas.getContext('2d');
  if (ctx !== null) {
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = elCanvas.clientWidth || 640;
    const h = elCanvas.clientHeight || 400;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (elCanvas.width !== pw || elCanvas.height !== ph) {
      elCanvas.width = pw;
      elCanvas.height = ph;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#090d12';
    ctx.fillRect(0, 0, w, h);

    // Subtle coordinate grid
    ctx.strokeStyle = 'rgba(139, 155, 180, 0.1)';
    ctx.lineWidth = 1;
    const cellW = w / LAB_ARENA_W;
    const cellH = h / LAB_ARENA_H;
    ctx.beginPath();
    for (let gx = 1; gx < LAB_ARENA_W; gx += 4) {
      ctx.moveTo(gx * cellW, 0);
      ctx.lineTo(gx * cellW, h);
    }
    for (let gy = 1; gy < LAB_ARENA_H; gy += 4) {
      ctx.moveTo(0, gy * cellH);
      ctx.lineTo(w, gy * cellH);
    }
    ctx.stroke();

    const frame = primaryPeer?.host.getFrontFrame() ?? null;
    const hud = frame?.meta.hud;
    if (hud !== undefined) {
      // Orbs
      for (let i = 0; i < hud.orbs.length; i += 1) {
        const orb = hud.orbs[i];
        if (orb === undefined) continue;
        const ox = (orb.xQ10 / Q10_SCALE) * cellW;
        const oy = (orb.yQ10 / Q10_SCALE) * cellH;
        ctx.fillStyle = '#34d399';
        ctx.beginPath();
        ctx.arc(ox, oy, 6, 0, Math.PI * 2);
        ctx.fill();
      }

      const colors = ['#38bdf8', '#f59e0b', '#c084fc', '#fb7185'];
      const ghostColors = [
        'rgba(56, 189, 248, 0.55)',
        'rgba(245, 158, 11, 0.55)',
        'rgba(192, 132, 252, 0.55)',
        'rgba(251, 113, 133, 0.55)',
      ];
      const localSlot = primaryPeer?.client.getState().slot ?? 1;
      const localIndex =
        localSlot >= 1 && localSlot <= hud.players.length ? localSlot - 1 : 0;
      const remoteIndex =
        hud.players.length > 1 ? (localIndex === 0 ? 1 : 0) : -1;

      // Confirmed ghost rings for local & remote peers when rollback prediction is ahead
      if (lastConfirmedHud !== null && syncMode === 'rollback') {
        const ghostIndices =
          remoteIndex >= 0 ? [localIndex, remoteIndex] : [localIndex];
        for (let g = 0; g < ghostIndices.length; g += 1) {
          const pIdx = ghostIndices[g];
          if (pIdx === undefined) continue;
          const cp = lastConfirmedHud.players[pIdx];
          const pp = hud.players[pIdx];
          if (cp === undefined) continue;
          if (
            pIdx !== localIndex &&
            pp !== undefined &&
            cp.xQ10 === pp.xQ10 &&
            cp.yQ10 === pp.yQ10
          ) {
            continue;
          }
          const cx = (cp.xQ10 / Q10_SCALE) * cellW;
          const cy = (cp.yQ10 / Q10_SCALE) * cellH;
          ctx.strokeStyle = ghostColors[pIdx] ?? 'rgba(56, 189, 248, 0.55)';
          ctx.lineWidth = pIdx === localIndex ? 2 : 1.5;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.arc(cx, cy, 13, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      for (let i = 0; i < hud.players.length; i += 1) {
        const p = hud.players[i];
        if (p === undefined) continue;
        const px = (p.xQ10 / Q10_SCALE) * cellW;
        const py = (p.yQ10 / Q10_SCALE) * cellH;
        ctx.fillStyle = colors[i] ?? '#e6edf7';
        ctx.beginPath();
        ctx.arc(px, py, 11, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#090d12';
        ctx.font = 'bold 10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`P${p.slot}`, px, py);
      }
      elKpiScore.textContent = String(hud.score);
    }
    ctx.restore();
  }

  if (primaryPeer !== null) {
    const state = primaryPeer.client.getState();
    const tel = primaryPeer.host.getTelemetry();
    const metrics = primaryPeer.client.getRollbackNetMetrics();
    const links = primaryPeer.client.getPeerLinkStates();
    const transport = summarizeNetTransport(state, links, { p2pEnabled });

    elPillTransport.textContent = transport.label;
    elPillTransport.className = transport.mode === 'p2p' ? 'pill accent' : 'pill';
    elPillTick.textContent = `t=${tel?.tick ?? state.appliedTick}`;

    const rttMs = metrics?.rttMs ?? (topology === 'sandbox' ? profile.rttMs : 0);
    const curRbCount = metrics?.rollbackCount ?? 0;
    if (curRbCount > lastObservedRollbackCount) {
      lastObservedRollbackCount = curRbCount;
      const depth = metrics?.lastRollbackDepth ?? 0;
      if (depth > pendingMaxRollbackDepth) {
        pendingMaxRollbackDepth = depth;
      }
    }
    const rbDepth = pendingMaxRollbackDepth;
    pendingMaxRollbackDepth = 0;
    const lead = metrics?.predictionFrames ?? 0;
    const simMs = tel?.simEmaMs ?? 0;

    elValRtt.textContent = `${Math.round(rttMs)} ms`;
    elValRb.textContent = `${rbDepth} f`;
    elValLead.textContent = `${lead} f`;
    elValSim.textContent = `${simMs.toFixed(2)} ms`;
    elKpiConfirmed.textContent = String(metrics?.confirmedTick ?? state.appliedTick);
    elKpiDelay.textContent = `${metrics?.inputDelayTicks ?? 0} f`;
    elKpiRollbacks.textContent = String(metrics?.rollbackCount ?? 0);
    elKpiMispreds.textContent = String(metrics?.mispredictionCount ?? 0);
    elKpiDilation.textContent = `${(metrics?.clockDilationPct ?? 0).toFixed(1)}%`;

    sparkRtt.push(rttMs);
    sparkRb.push(rbDepth);
    sparkLead.push(lead);
    sparkSim.push(simMs);
    sparkRtt.draw();
    sparkRb.draw();
    sparkLead.draw();
    sparkSim.draw();
  }
}

async function runInjectDesync(): Promise<ReplayBugBundleResult<LabConfig, LabDigestSlot> | null> {
  const rig = primaryPeer;
  if (rig === null) return null;
  const mySeq = sessionSeq;
  lastDesyncVerdict = null;
  elDetails.hidden = true;
  // Latch durable drift onto the very next executed step() tick so neither
  // prediction lead (skipping confirmedTick + 2) nor rollback resimulation can bypass it.
  rig.proxy.driftSlot = rig.client.getState().slot || 1;
  rig.proxy.pendingDriftTick = null;
  rig.proxy.pendingDrift = true;
  elVerdict.className = 'verdict mono';
  elVerdict.textContent = 'Drift armed for next sim tick — waiting for heartbeat desync alert...';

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
  primaryPeer.proxy.extraStepWorkMs = 26; // > 60% of 33.3 ms @ 30 Hz
  primaryPeer.proxy.extraSnapshotBytes = 20_000; // > 16 KiB lab advisor threshold
}

elSelSession.addEventListener('change', () => {
  topology = elSelSession.value === 'live' ? 'live' : 'sandbox';
  if (topology === 'live' && profile.rttMs === 60) {
    profile.rttMs = 0;
    profile.jitterMs = 0;
    elRngRtt.value = '0';
    elRngJitter.value = '0';
  }
  void startSession();
});

elSelSync.addEventListener('change', () => {
  syncMode = elSelSync.value === 'lockstep' ? 'lockstep' : 'rollback';
  void startSession();
});

elChkAutoDelay.addEventListener('change', () => {
  autoInputDelay = elChkAutoDelay.checked;
  void startSession();
});

elChkP2p.addEventListener('change', () => {
  p2pEnabled = elChkP2p.checked;
  void startSession();
});

elChkAutopilot.addEventListener('change', () => {
  autopilot = elChkAutopilot.checked;
});

elRngRtt.addEventListener('input', () => {
  profile.rttMs = Number(elRngRtt.value);
  updateLabels();
});

elRngJitter.addEventListener('input', () => {
  profile.jitterMs = Number(elRngJitter.value);
  updateLabels();
});

elRngLoss.addEventListener('input', () => {
  profile.lossPct = Number(elRngLoss.value);
  updateLabels();
});

elInpRoom.addEventListener('input', updateLabels);
elBtnConnect.addEventListener('click', () => {
  void startSession();
});
elBtnDesync.addEventListener('click', () => {
  void runInjectDesync();
});
elBtnBudget.addEventListener('click', triggerBudgetSpike);
elBtnReset.addEventListener('click', () => {
  void startSession();
});

const onKeyDown = (ev: KeyboardEvent): void => {
  if (
    ev.code === 'KeyW' || ev.code === 'KeyA' || ev.code === 'KeyS' || ev.code === 'KeyD' ||
    ev.code === 'ArrowUp' || ev.code === 'ArrowDown' || ev.code === 'ArrowLeft' || ev.code === 'ArrowRight'
  ) {
    pressedKeys.add(ev.code);
    if (autopilot) {
      autopilot = false;
      elChkAutopilot.checked = false;
    }
  }
};

const onKeyUp = (ev: KeyboardEvent): void => {
  pressedKeys.delete(ev.code);
};

window.addEventListener('keydown', onKeyDown);
window.addEventListener('keyup', onKeyUp);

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
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('keyup', onKeyUp);
  teardownSession();
});
