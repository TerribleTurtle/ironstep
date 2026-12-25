import { summarizeNetTransport } from '@terribleturtles/ironstep/net';
import type {
  ClientDiagnosticBugBundle,
  LockstepSyncMode,
} from '@terribleturtles/ironstep/net';
import type { ReplayBugBundleResult } from '@terribleturtles/ironstep/runtime';
import type { DevBudgetWarning } from '@terribleturtles/ironstep/sim';
import type { IceTestMode } from './impairmentTransport.ts';
import type { LabDigestSlot } from './game/net/protocol.ts';
import type { VirtualNetProfile } from './game/net/virtualRelay.ts';
import { LAB_TICK_HZ, isSupportedLabTickHz } from './game/sim/labSim.ts';
import type { LabConfig, LabTickHz } from './game/sim/labSim.ts';
import {
  LabSessionController,
  applyDemoPresetSettings,
  applyTopologyChangeSettings,
  buildTab2LinkHref,
} from './sessionController.ts';
import type {
  DemoPresetId,
  LabControlSettings,
  LabDiagnosticSnapshot,
  TopologyMode,
} from './sessionController.ts';
import { ArenaRenderer } from './ui/arenaRenderer.ts';
import { SparklineChart } from './ui/sparkline.ts';
import { initToggletips } from './ui/toggletips.ts';

interface LabDiagnosticApi {
  getSnapshot(): LabDiagnosticSnapshot;
  injectDesync(): Promise<ReplayBugBundleResult<LabConfig, LabDigestSlot> | null>;
  triggerBudgetSpike(): void;
  setImpairment(rttMs: number, jitterMs: number, lossPct: number): void;
  setSyncMode(mode: LockstepSyncMode): Promise<void>;
  setTickHz(hz: LabTickHz): Promise<void>;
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
const elSelHz = byId('sel-hz', HTMLSelectElement);
const elLegendTickHz = byId('legend-tick-hz', HTMLSpanElement);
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
const parsedQueryHz = Number(query.get('hz') ?? '');
let tickHz: LabTickHz = isSupportedLabTickHz(parsedQueryHz) ? parsedQueryHz : LAB_TICK_HZ;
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
  query.has('hz') ||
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

const profile: VirtualNetProfile = {
  rttMs: parseClampedQueryInt(query.get('rtt'), topology === 'live' ? 0 : 25, 0, 300),
  jitterMs: parseClampedQueryInt(query.get('jitter'), topology === 'live' ? 0 : 5, 0, 100),
  lossPct: parseClampedQueryInt(query.get('loss'), 0, 0, 25),
};

elSelSession.value = topology;
elSelSync.value = syncMode;
elSelHz.value = String(tickHz);
elChkAutoDelay.checked = autoInputDelay;
elChkP2p.checked = p2pEnabled;
elChkAutopilot.checked = autopilot;
elInpRoom.value = hasExplicitQueryRoom
  ? (query.get('room') ?? 'lab-room')
  : generateFreshRoomId();
elRngRtt.value = String(profile.rttMs);
elRngJitter.value = String(profile.jitterMs);
elRngLoss.value = String(profile.lossPct);

let presetSeq = 0;
let lastSeenRollbackPulseCount = 0;
let budgetFlashUntilMs = 0;
const renderedWarnings: DevBudgetWarning[] = [];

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
  const connectError = session.getLastConnectError();
  if (connectError !== null) {
    const isFull = connectError.includes('409') || connectError.toLowerCase().includes('full');
    setStoryBanner(
      'danger',
      isFull ? 'That room is already full!' : 'Connection failed:',
      isFull
        ? 'Click "New" next to Room ID to generate a fresh empty room, or switch back to In-Page 2P Sandbox.'
        : connectError,
    );
    return;
  }
  const verdict = session.getLastDesyncVerdict();
  if (verdict?.hasDrift === true) {
    const driftedWho =
      verdict.driftedSlots.length > 0
        ? verdict.driftedSlots.map((s) => `Peer ${s}`).join(' & ')
        : 'a peer';
    setStoryBanner(
      'danger',
      'Sync bug caught!',
      `Ironstep froze the match history, replayed it from tick 0, and proved ${driftedWho} drifted inside "${verdict.driftedSubsystem ?? 'state'}".`,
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
  elLinkTab2.href = buildTab2LinkHref({
    roomId: elInpRoom.value,
    syncMode,
    tickHz,
    p2pEnabled,
    autoInputDelay,
    profile,
    iceTestMode,
  });
  elPillMode.textContent = topology === 'live' ? `LIVE · ${elInpRoom.value.trim()}` : 'SANDBOX 2P';
  elPillSync.textContent = `${syncMode.toUpperCase()} · ${tickHz} Hz`;
  elLegendTickHz.textContent = `${tickHz} Hz`;
  const tickMs = 1000 / tickHz;
  sparkSim.setScale(tickMs, tickMs * 0.6);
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

function clearBudgetWarningsUi(): void {
  renderedWarnings.length = 0;
  budgetFlashUntilMs = 0;
  elAdvisorCount.textContent = '0 warns';
  elAdvisorCount.className = 'pill mono';
  elAdvisorList.replaceChildren();
  const li = document.createElement('li');
  li.className = 'muted';
  li.textContent = 'Nominal — zero budget warnings.';
  elAdvisorList.appendChild(li);
}

function renderBudgetWarning(warning: DevBudgetWarning): void {
  renderedWarnings.unshift(warning);
  if (renderedWarnings.length > 20) renderedWarnings.pop();
  budgetFlashUntilMs = performance.now() + 1400;
  elAdvisorCount.textContent = `${renderedWarnings.length} warn${renderedWarnings.length === 1 ? '' : 's'}`;
  elAdvisorCount.className = renderedWarnings.length > 0 ? 'pill warn mono' : 'pill mono';
  elAdvisorList.replaceChildren();
  for (let i = 0; i < renderedWarnings.length; i += 1) {
    const w = renderedWarnings[i];
    if (w === undefined) continue;
    const li = document.createElement('li');
    li.textContent = formatBudgetWarningPlain(w);
    elAdvisorList.appendChild(li);
  }
  updateStoryFromCurrentSettings();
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
  const players = session.getPrimaryPeer()?.host.getFrontFrame()?.meta.hud?.players;
  if (players !== undefined && result.hasDrift) {
    const driftedSlot =
      result.driftedSlots[0] ?? (session.getPrimaryPeer()?.client.getState().slot || 1);
    const driftedPlayer = players[driftedSlot - 1] ?? players[0];
    if (driftedPlayer !== undefined) {
      arenaRenderer.triggerDesyncBurst(
        driftedPlayer.xQ10,
        driftedPlayer.yQ10,
        performance.now(),
      );
    }
  }
  updateStoryFromCurrentSettings();
}

const session = new LabSessionController({
  isAutopilot: () => autopilot,
  onPacketEvent: (ev) => arenaRenderer.pushPacket(ev, performance.now()),
  onBudgetWarning: renderBudgetWarning,
  onDesyncResult: renderDesyncResult,
  onDesyncError: (message) => {
    elVerdict.className = 'verdict drift mono';
    elVerdict.textContent = message;
  },
  onSessionReset: () => {
    clearBudgetWarningsUi();
    arenaRenderer.clear();
    lastSeenRollbackPulseCount = 0;
    elVerdict.className = 'verdict mono';
    elVerdict.textContent =
      'Clean — no desync detected. Click "Inject Desync" to trigger heartbeat alert and run replayBugBundle().';
    elDetails.hidden = true;
    sparkRtt.clear();
    sparkRb.clear();
    sparkLead.clear();
    sparkSim.clear();
    updateLabels();
  },
  onConnectError: (msg) => {
    elVerdict.className = 'verdict drift mono';
    elVerdict.textContent = `Session connect failed: ${msg}`;
    updateStoryFromCurrentSettings();
  },
  onSessionConnected: () => {
    updateStoryFromCurrentSettings();
  },
  onDesyncArmed: () => {
    const armedSlot = session.getPrimaryPeer()?.client.getState().slot || 1;
    elDetails.hidden = true;
    elVerdict.className = 'verdict mono';
    elVerdict.textContent = 'Drift armed for next sim tick — waiting for heartbeat desync alert...';
    setStoryBanner(
      'warn',
      'Injecting sync bug...',
      `Corrupting Peer ${armedSlot} position on the next tick to see if the engine catches it automatically.`,
    );
  },
  onSessionTickHz: (nextHz) => {
    tickHz = nextHz;
    elSelHz.value = String(nextHz);
    updateLabels();
  },
});

function startCurrentSession(): Promise<boolean> {
  return session.start({
    topology,
    syncMode,
    tickHz,
    autoInputDelay,
    p2pEnabled,
    roomId: elInpRoom.value,
    profile,
    iceTestMode,
    customConnectTimeoutMs,
    tamperGossipOnce,
  });
}

function renderArenaAndTelemetry(): void {
  const nowMs = performance.now();
  const primaryPeer = session.getPrimaryPeer();
  const botPeer = session.getBotPeer();
  const p1Frame = primaryPeer?.host.getFrontFrame() ?? null;
  const p2Frame = botPeer?.host.getFrontFrame() ?? null;
  const p1Hud = p1Frame?.meta.hud;
  const p2Hud = p2Frame?.meta.hud;

  let rttMs = topology === 'sandbox' ? profile.rttMs : 0;
  let lead = 0;
  let p1RollbackCount = 0;
  let p1LocalSlot = 1;
  const p2RollbackCount = botPeer?.client.getRollbackNetMetrics()?.rollbackCount ?? 0;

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
    const rbDepth = session.consumePendingRollbackDepth();
    p1RollbackCount = metrics?.rollbackCount ?? 0;
    p1LocalSlot = state.slot || 1;
    lead = metrics?.predictionFrames ?? 0;
    const simMs = tel?.simEmaMs ?? 0;

    if (p1RollbackCount > lastSeenRollbackPulseCount) {
      lastSeenRollbackPulseCount = p1RollbackCount;
      const localIdx =
        p1Hud !== undefined && p1LocalSlot >= 1 && p1LocalSlot <= p1Hud.players.length
          ? p1LocalSlot - 1
          : 0;
      const remoteIdx =
        p1Hud !== undefined && p1Hud.players.length > 1
          ? localIdx === 0
            ? 1
            : 0
          : localIdx;
      const remotePlayer = p1Hud?.players[remoteIdx] ?? p1Hud?.players[0];
      if (remotePlayer !== undefined && rbDepth > 0) {
        arenaRenderer.triggerRollbackPulse(
          remotePlayer.xQ10,
          remotePlayer.yQ10,
          rbDepth,
          nowMs,
        );
      }
    }

    elValRtt.textContent = `${Math.round(rttMs)} ms`;
    elValRb.textContent = `${rbDepth} f`;
    elValLead.textContent = `${lead} f`;
    elValSim.textContent = `${simMs.toFixed(2)} ms`;
    elKpiConfirmed.textContent = String(metrics?.confirmedTick ?? state.appliedTick);
    elKpiDelay.textContent = `${metrics?.inputDelayTicks ?? 0} f`;
    elKpiRollbacks.textContent = String(p1RollbackCount);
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
    tickHz: session.getActiveTickHz(),
    splitView: splitView && topology === 'sandbox',
    xrayEnabled,
    p1Hud,
    p1Tick: p1Frame?.meta.tick ?? 0,
    p1RollbackCount,
    p1LocalSlot,
    p1ConfirmedHud: session.getLastConfirmedHud(),
    p2Hud,
    p2Tick: p2Frame?.meta.tick ?? 0,
    p2RollbackCount,
    pointerTarget: session.getPointerTarget(),
    predictionLead: lead,
    rttMs,
    hasDrift: session.getLastDesyncVerdict()?.hasDrift === true,
    driftedSlots: session.getLastDesyncVerdict()?.driftedSlots ?? [],
    driftArmed: session.isDriftArmed(),
    budgetFlashUntilMs,
  });
}

function readControlSettings(): LabControlSettings {
  return {
    topology,
    syncMode,
    tickHz,
    autoInputDelay,
    p2pEnabled,
    autopilot,
    profile: { ...profile },
  };
}

function writeControlSettings(next: LabControlSettings): void {
  topology = next.topology;
  syncMode = next.syncMode;
  tickHz = next.tickHz;
  autoInputDelay = next.autoInputDelay;
  p2pEnabled = next.p2pEnabled;
  autopilot = next.autopilot;
  profile.rttMs = next.profile.rttMs;
  profile.jitterMs = next.profile.jitterMs;
  profile.lossPct = next.profile.lossPct;
}

function applySlidersToDom(): void {
  elRngRtt.value = String(profile.rttMs);
  elRngJitter.value = String(profile.jitterMs);
  elRngLoss.value = String(profile.lossPct);
  elSelSession.value = topology;
  elSelSync.value = syncMode;
  elSelHz.value = String(tickHz);
  elChkAutoDelay.checked = autoInputDelay;
  elChkP2p.checked = p2pEnabled;
  elChkAutopilot.checked = autopilot;
}

async function applyDemoPreset(preset: Exclude<DemoPresetId, 'custom'>): Promise<void> {
  const myPresetSeq = ++presetSeq;
  activePreset = preset;
  const needsReset = session.needsResetForDemo();
  const next = applyDemoPresetSettings(readControlSettings(), preset, needsReset);

  if (preset === 'wifi' || preset === 'ocean-rollback' || preset === 'ocean-lockstep') {
    writeControlSettings(next);
    applySlidersToDom();
    await startCurrentSession();
    return;
  }
  if (preset === 'desync') {
    if (topology !== 'sandbox' || needsReset) {
      writeControlSettings(next);
      applySlidersToDom();
      const ok = await startCurrentSession();
      if (!ok || myPresetSeq !== presetSeq) return;
    }
    syncPresetButtons();
    await session.injectDesync();
    return;
  }
  if (preset === 'overload') {
    if (needsReset) {
      writeControlSettings(next);
      applySlidersToDom();
      const ok = await startCurrentSession();
      if (!ok || myPresetSeq !== presetSeq) return;
    }
    syncPresetButtons();
    session.triggerBudgetSpike();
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

elBtnXrayOn.addEventListener('click', () => {
  xrayEnabled = true;
  syncViewButtons();
  renderArenaAndTelemetry();
}, { signal });

elBtnXrayOff.addEventListener('click', () => {
  xrayEnabled = false;
  syncViewButtons();
  renderArenaAndTelemetry();
}, { signal });

elBtnViewSplit.addEventListener('click', () => {
  splitView = true;
  syncViewButtons();
  renderArenaAndTelemetry();
}, { signal });

elBtnViewSingle.addEventListener('click', () => {
  splitView = false;
  syncViewButtons();
  renderArenaAndTelemetry();
}, { signal });

elSelSession.addEventListener('change', () => {
  activePreset = 'custom';
  const nextTopology: TopologyMode = elSelSession.value === 'live' ? 'live' : 'sandbox';
  writeControlSettings(applyTopologyChangeSettings(readControlSettings(), nextTopology));
  if (topology === 'live') {
    if (!userCustomizedRoom) {
      elInpRoom.value = generateFreshRoomId();
    }
    applySlidersToDom();
  }
  void startCurrentSession();
}, { signal });

elSelSync.addEventListener('change', () => {
  activePreset = 'custom';
  syncMode = elSelSync.value === 'lockstep' ? 'lockstep' : 'rollback';
  void startCurrentSession();
}, { signal });

elSelHz.addEventListener('change', () => {
  activePreset = 'custom';
  const parsed = Number(elSelHz.value);
  tickHz = isSupportedLabTickHz(parsed) ? parsed : LAB_TICK_HZ;
  void startCurrentSession();
}, { signal });

elChkAutoDelay.addEventListener('change', () => {
  activePreset = 'custom';
  autoInputDelay = elChkAutoDelay.checked;
  void startCurrentSession();
}, { signal });

elChkP2p.addEventListener('change', () => {
  activePreset = 'custom';
  p2pEnabled = elChkP2p.checked;
  void startCurrentSession();
}, { signal });

elChkAutopilot.addEventListener('change', () => {
  autopilot = elChkAutopilot.checked;
  if (autopilot) {
    session.clearPointerTarget();
  }
}, { signal });

elRngRtt.addEventListener('input', () => {
  activePreset = 'custom';
  profile.rttMs = Number(elRngRtt.value);
  updateLabels();
}, { signal });

elRngJitter.addEventListener('input', () => {
  activePreset = 'custom';
  profile.jitterMs = Number(elRngJitter.value);
  updateLabels();
}, { signal });

elRngLoss.addEventListener('input', () => {
  activePreset = 'custom';
  profile.lossPct = Number(elRngLoss.value);
  updateLabels();
}, { signal });

elInpRoom.addEventListener('input', () => {
  userCustomizedRoom = true;
  updateLabels();
}, { signal });

elBtnNewRoom.addEventListener('click', () => {
  userCustomizedRoom = true;
  elInpRoom.value = generateFreshRoomId();
  updateLabels();
  if (topology === 'live') {
    void startCurrentSession();
  }
}, { signal });

elBtnConnect.addEventListener('click', () => {
  void startCurrentSession();
}, { signal });

elBtnDesync.addEventListener('click', () => {
  activePreset = 'desync';
  syncPresetButtons();
  void session.injectDesync();
}, { signal });

elBtnBudget.addEventListener('click', () => {
  void applyDemoPreset('overload');
}, { signal });

elBtnReset.addEventListener('click', () => {
  if (activePreset === 'desync' || activePreset === 'overload') {
    activePreset = 'custom';
  }
  void startCurrentSession();
}, { signal });

// Interactive Click / Drag Steering on Arena Canvas
const steerToPointer = (ev: PointerEvent, isNewClick: boolean): void => {
  const tile = arenaRenderer.clientPointToP1Tile(ev.clientX, ev.clientY, isNewClick);
  if (tile === null) return;
  if (autopilot) {
    autopilot = false;
    elChkAutopilot.checked = false;
  }
  const existing = session.getPointerTarget();
  session.setPointerTarget({
    xTile: tile.xTile,
    yTile: tile.yTile,
    active: true,
    clickedAtMs: isNewClick ? performance.now() : (existing?.clickedAtMs ?? performance.now()),
  });
  session.flushLocalManualInput();
};

elCanvas.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;
  if (arenaRenderer.clientPointToP1Tile(ev.clientX, ev.clientY, true) === null) {
    return;
  }
  session.setPointerDown(true);
  try {
    elCanvas.setPointerCapture(ev.pointerId);
  } catch {
    // Ignore synthetic events without an active pointer ID
  }
  steerToPointer(ev, true);
}, { signal });

elCanvas.addEventListener('pointermove', (ev) => {
  if (!session.isPointerDown()) return;
  steerToPointer(ev, false);
}, { signal });

const onPointerEnd = (): void => {
  session.setPointerDown(false);
};
elCanvas.addEventListener('pointerup', onPointerEnd, { signal });
elCanvas.addEventListener('pointercancel', onPointerEnd, { signal });
elCanvas.addEventListener('lostpointercapture', onPointerEnd, { signal });

window.addEventListener('keydown', (ev: KeyboardEvent) => {
  if (isEditableEventTarget(ev.target)) {
    return;
  }
  if (
    ev.code === 'KeyW' || ev.code === 'KeyA' || ev.code === 'KeyS' || ev.code === 'KeyD' ||
    ev.code === 'ArrowUp' || ev.code === 'ArrowDown' || ev.code === 'ArrowLeft' || ev.code === 'ArrowRight'
  ) {
    session.addPressedKey(ev.code);
    if (autopilot) {
      autopilot = false;
      elChkAutopilot.checked = false;
    }
    session.flushLocalManualInput();
  }
}, { signal });

window.addEventListener('keyup', (ev: KeyboardEvent) => {
  if (session.removePressedKey(ev.code)) {
    session.flushLocalManualInput();
  }
}, { signal });

window.addEventListener('blur', () => {
  session.handleWindowBlur();
}, { signal });

window.__IRONSTEP_LAB__ = {
  getSnapshot: () => session.getDiagnosticSnapshot(topology, syncMode, p2pEnabled),
  injectDesync: () => session.injectDesync(),
  triggerBudgetSpike: () => session.triggerBudgetSpike(),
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
    await startCurrentSession();
  },
  async setTickHz(hz: LabTickHz) {
    if (!isSupportedLabTickHz(hz)) {
      throw new RangeError(`Unsupported Lab tickHz: ${String(hz)}`);
    }
    tickHz = hz;
    elSelHz.value = String(hz);
    await startCurrentSession();
  },
  async setAutoInputDelay(enabled: boolean) {
    autoInputDelay = enabled;
    elChkAutoDelay.checked = enabled;
    await startCurrentSession();
  },
};

let rafId = 0;
function rafLoop(): void {
  renderArenaAndTelemetry();
  rafId = window.requestAnimationFrame(rafLoop);
}

void startCurrentSession();
rafId = window.requestAnimationFrame(rafLoop);

import.meta.hot?.dispose(() => {
  window.cancelAnimationFrame(rafId);
  uiListeners.abort();
  toggletips.dispose();
  session.teardown();
});
