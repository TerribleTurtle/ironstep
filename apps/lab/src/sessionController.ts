import {
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
  summarizeNetTransport,
} from '@terribleturtles/ironstep/net';
import type {
  ClientDiagnosticBugBundle,
  LockstepHostBridge,
  LockstepSyncMode,
} from '@terribleturtles/ironstep/net';
import {
  DirectSimHost,
  replayBugBundle,
} from '@terribleturtles/ironstep/runtime';
import type { ReplayBugBundleResult } from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import type { DevBudgetWarning } from '@terribleturtles/ironstep/sim';
import { BudgetLabSimProxy } from './budgetProxy.ts';
import {
  buildIceResolver,
  createLiveRtcPeerConnectionFactory,
  createThrottledBrowserSocket,
} from './impairmentTransport.ts';
import type { IceTestMode } from './impairmentTransport.ts';
import { LAB_DIGEST_SLOTS, LAB_PROTOCOL } from './game/net/protocol.ts';
import type { LabDigestSlot, LabJoinRoomRequest } from './game/net/protocol.ts';
import { VirtualLabRelay } from './game/net/virtualRelay.ts';
import type {
  VirtualNetProfile,
  VirtualPacketEvent,
} from './game/net/virtualRelay.ts';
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
import type { LabCommand, LabConfig, LabHud, LabTickHz } from './game/sim/labSim.ts';
import type { PointerTargetView } from './ui/arenaRenderer.ts';

export type TopologyMode = 'sandbox' | 'live';
export type DemoPresetId =
  | 'wifi'
  | 'ocean-rollback'
  | 'ocean-lockstep'
  | 'desync'
  | 'overload'
  | 'custom';

export interface LabControlSettings {
  readonly topology: TopologyMode;
  readonly syncMode: LockstepSyncMode;
  readonly tickHz: LabTickHz;
  readonly autoInputDelay: boolean;
  readonly p2pEnabled: boolean;
  readonly autopilot: boolean;
  readonly profile: VirtualNetProfile;
}

/**
 * Compute updated Lab control settings for a one-click demo preset.
 * Always resets `p2pEnabled` to `false` when resetting into a sandbox preset so
 * prior Live/P2P toggles never leak across demo presets.
 */
export function applyDemoPresetSettings(
  current: LabControlSettings,
  preset: Exclude<DemoPresetId, 'custom'>,
  needsResetForDemo = false,
): LabControlSettings {
  if (preset === 'wifi') {
    return {
      topology: 'sandbox',
      syncMode: 'rollback',
      tickHz: current.tickHz,
      autoInputDelay: true,
      p2pEnabled: false,
      autopilot: true,
      profile: { rttMs: 25, jitterMs: 5, lossPct: 0 },
    };
  }
  if (preset === 'ocean-rollback') {
    return {
      ...current,
      topology: 'sandbox',
      syncMode: 'rollback',
      autoInputDelay: false,
      p2pEnabled: false,
      profile: { rttMs: 220, jitterMs: 35, lossPct: 0 },
    };
  }
  if (preset === 'ocean-lockstep') {
    return {
      ...current,
      topology: 'sandbox',
      syncMode: 'lockstep',
      autoInputDelay: false,
      p2pEnabled: false,
      profile: { rttMs: 220, jitterMs: 35, lossPct: 0 },
    };
  }
  if (preset === 'desync') {
    if (current.topology !== 'sandbox' || needsResetForDemo) {
      return {
        ...current,
        topology: 'sandbox',
        syncMode: 'rollback',
        p2pEnabled: false,
        profile: { rttMs: 40, jitterMs: 10, lossPct: 0 },
      };
    }
    return current;
  }
  if (needsResetForDemo && current.topology !== 'sandbox') {
    return {
      ...current,
      topology: 'sandbox',
      p2pEnabled: false,
    };
  }
  return current;
}

/**
 * Compute updated Lab settings when switching between Sandbox and Live mode.
 * Clears all synthetic RTT/jitter/loss impairment cleanly when entering Live mode.
 */
export function applyTopologyChangeSettings(
  current: LabControlSettings,
  nextTopology: TopologyMode,
): LabControlSettings {
  if (nextTopology === 'live') {
    return {
      ...current,
      topology: 'live',
      profile: { rttMs: 0, jitterMs: 0, lossPct: 0 },
    };
  }
  return {
    ...current,
    topology: 'sandbox',
  };
}

/** Build the query string for the Live "Tab 2" link, forwarding active impairment, tick rate, and ICE mode. */
export function buildTab2LinkHref(options: {
  readonly roomId: string;
  readonly syncMode: LockstepSyncMode;
  readonly tickHz: LabTickHz;
  readonly p2pEnabled: boolean;
  readonly autoInputDelay: boolean;
  readonly profile: VirtualNetProfile;
  readonly iceTestMode: IceTestMode;
}): string {
  const params = new URLSearchParams({
    mode: 'live',
    room: options.roomId.trim() || 'lab-room',
    sync: options.syncMode,
    hz: String(options.tickHz),
    p2p: options.p2pEnabled ? '1' : '0',
    autoDelay: options.autoInputDelay ? '1' : '0',
    rtt: String(options.profile.rttMs),
    jitter: String(options.profile.jitterMs),
    loss: String(options.profile.lossPct),
    iceMode: options.iceTestMode,
  });
  return `?${params.toString()}`;
}

export interface LabPeerRig {
  readonly sim: LabSim;
  readonly proxy: BudgetLabSimProxy;
  readonly host: DirectSimHost<LabConfig, LabCommand, null, LabHud>;
  readonly bridge: LockstepHostBridge<number, LabHud>;
  readonly client: LockstepClient<
    LabConfig,
    LabCommand,
    LabJoinRoomRequest,
    LabDigestSlot,
    number
  >;
  readonly errors: string[];
  lastMask: number;
}

export interface LabDiagnosticSnapshot {
  readonly topology: TopologyMode;
  readonly syncMode: LockstepSyncMode;
  readonly tickHz: LabTickHz;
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
}

export interface LabSessionConfig {
  readonly topology: TopologyMode;
  readonly syncMode: LockstepSyncMode;
  readonly tickHz: LabTickHz;
  readonly autoInputDelay: boolean;
  readonly p2pEnabled: boolean;
  readonly roomId: string;
  readonly profile: VirtualNetProfile;
  readonly iceTestMode: IceTestMode;
  readonly customConnectTimeoutMs: number | undefined;
  readonly tamperGossipOnce: boolean;
}

export interface LabSessionCallbacks {
  readonly isAutopilot: () => boolean;
  readonly onPacketEvent: (ev: VirtualPacketEvent) => void;
  readonly onBudgetWarning: (warning: DevBudgetWarning) => void;
  readonly onDesyncResult: (
    result: ReplayBugBundleResult<LabConfig, LabDigestSlot>,
    bundle: ClientDiagnosticBugBundle<LabDigestSlot>,
  ) => void;
  readonly onDesyncError: (message: string) => void;
  readonly onSessionReset: () => void;
  readonly onConnectError: (message: string) => void;
  readonly onSessionConnected: () => void;
  readonly onDesyncArmed: () => void;
  readonly onSessionTickHz?: (tickHz: LabTickHz) => void;
}

function angleTo8WayMask(dx: number, dy: number): number {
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

  const dx = (bestOrb.xQ10 - me.xQ10) / Q10_SCALE;
  const dy = (bestOrb.yQ10 - me.yQ10) / Q10_SCALE;
  if (Math.hypot(dx, dy) < 0.3) return INPUT_RIGHT;
  return angleTo8WayMask(dx, dy);
}

/**
 * Coordinates the 2P Sandbox / Live 2-Tab Ironstep peer rigs, steering inputs,
 * rollback depth tracking, Dev Budget Advisor spikes, and in-page desync inspection.
 */
export class LabSessionController {
  private readonly callbacks: LabSessionCallbacks;
  private virtualRelay: VirtualLabRelay | null = null;
  private primaryPeer: LabPeerRig | null = null;
  private botPeer: LabPeerRig | null = null;
  private lastConfirmedHud: LabHud | null = null;
  private lastDesyncVerdict: ReplayBugBundleResult<LabConfig, LabDigestSlot> | null = null;
  private lastConnectError: string | null = null;
  private lastObservedRollbackCount = 0;
  private pendingMaxRollbackDepth = 0;
  private readonly budgetWarnings: DevBudgetWarning[] = [];
  private readonly resolvedIceUrls: string[] = [];
  private readonly pressedKeys = new Set<string>();
  private pointerTarget: PointerTargetView | null = null;
  private pointerDown = false;
  private botIntervalId: number | null = null;
  private sessionSeq = 0;
  private activeTickHz: LabTickHz = LAB_TICK_HZ;

  public constructor(callbacks: LabSessionCallbacks) {
    this.callbacks = callbacks;
  }

  public getActiveTickHz(): LabTickHz {
    return this.activeTickHz;
  }

  public getPrimaryPeer(): LabPeerRig | null {
    return this.primaryPeer;
  }

  public getBotPeer(): LabPeerRig | null {
    return this.botPeer;
  }

  public getLastConfirmedHud(): LabHud | null {
    return this.lastConfirmedHud;
  }

  public getLastDesyncVerdict(): ReplayBugBundleResult<LabConfig, LabDigestSlot> | null {
    return this.lastDesyncVerdict;
  }

  public getLastConnectError(): string | null {
    return this.lastConnectError;
  }

  public getPointerTarget(): PointerTargetView | null {
    return this.pointerTarget;
  }

  public clearPointerTarget(): void {
    this.pointerTarget = null;
  }

  public setPointerTarget(target: PointerTargetView | null): void {
    this.pointerTarget = target;
  }

  public setPointerDown(down: boolean): void {
    this.pointerDown = down;
  }

  public isPointerDown(): boolean {
    return this.pointerDown;
  }

  public isDriftArmed(): boolean {
    return this.primaryPeer !== null && this.primaryPeer.proxy.isDriftArmed();
  }

  public needsResetForDemo(): boolean {
    return (
      this.primaryPeer === null ||
      this.primaryPeer.client.getState().phase !== 'connected' ||
      this.lastConnectError !== null ||
      this.lastDesyncVerdict?.hasDrift === true ||
      this.primaryPeer.proxy.isDriftArmed()
    );
  }

  public consumePendingRollbackDepth(): number {
    const metrics = this.primaryPeer?.client.getRollbackNetMetrics();
    const curRbCount = metrics?.rollbackCount ?? 0;
    if (curRbCount > this.lastObservedRollbackCount) {
      this.lastObservedRollbackCount = curRbCount;
      const depth = metrics?.lastRollbackDepth ?? 0;
      if (depth > this.pendingMaxRollbackDepth) {
        this.pendingMaxRollbackDepth = depth;
      }
    }
    const result = this.pendingMaxRollbackDepth;
    this.pendingMaxRollbackDepth = 0;
    return result;
  }

  public addPressedKey(code: string): void {
    this.pressedKeys.add(code);
    this.pointerTarget = null;
  }

  public removePressedKey(code: string): boolean {
    return this.pressedKeys.delete(code);
  }

  public handleWindowBlur(): void {
    if (this.pressedKeys.size > 0 || this.pointerDown) {
      this.pressedKeys.clear();
      this.pointerDown = false;
      this.flushLocalManualInput();
    }
  }

  public flushLocalManualInput(): void {
    if (
      this.callbacks.isAutopilot() ||
      this.primaryPeer === null ||
      this.primaryPeer.client.getState().phase !== 'connected'
    ) {
      return;
    }
    const slot = this.primaryPeer.client.getState().slot || 1;
    const p1Hud = this.primaryPeer.host.getFrontFrame()?.meta.hud;
    const mask = this.readManualMask(p1Hud, slot);
    if (mask !== this.primaryPeer.lastMask) {
      this.primaryPeer.lastMask = mask;
      this.primaryPeer.client.sendCommands([createLabInputCmd(slot, mask)]);
    }
  }

  public teardown(): void {
    this.sessionSeq += 1;
    if (this.botIntervalId !== null) {
      window.clearInterval(this.botIntervalId);
      this.botIntervalId = null;
    }
    this.primaryPeer?.bridge.detach();
    this.botPeer?.bridge.detach();
    this.primaryPeer?.client.dispose();
    this.primaryPeer?.host.dispose();
    this.botPeer?.client.dispose();
    this.botPeer?.host.dispose();
    this.virtualRelay?.dispose();
    this.primaryPeer = null;
    this.botPeer = null;
    this.virtualRelay = null;
    this.lastConfirmedHud = null;
    this.lastObservedRollbackCount = 0;
    this.pendingMaxRollbackDepth = 0;
    this.pointerTarget = null;
    this.pointerDown = false;
  }

  public async start(cfg: LabSessionConfig): Promise<boolean> {
    this.teardown();
    const mySeq = this.sessionSeq;
    this.activeTickHz = cfg.tickHz;
    this.budgetWarnings.length = 0;
    this.resolvedIceUrls.length = 0;
    this.lastDesyncVerdict = null;
    this.lastConnectError = null;
    this.callbacks.onSessionReset();

    const roomId = cfg.roomId.trim() || 'lab-room';
    const sessionSimConfig: LabConfig = {
      tickHz: cfg.tickHz,
      playerCount: DEFAULT_LAB_CONFIG.playerCount,
    };
    try {
      if (cfg.topology === 'sandbox') {
        const relay = new VirtualLabRelay(
          roomId,
          1337,
          cfg.profile,
          sessionSimConfig,
          { onPacketEvent: (ev) => this.callbacks.onPacketEvent(ev) },
        );
        this.virtualRelay = relay;
        const p1 = this.createPeerRig(true, relay, cfg);
        const p2 = this.createPeerRig(false, relay, cfg);
        this.primaryPeer = p1;
        this.botPeer = p2;
        await p1.client.connect(roomId, {
          seed: 1337,
          playerCount: 2,
          tickHz: cfg.tickHz,
          displayName: 'Peer-1',
        });
        if (mySeq !== this.sessionSeq) return false;
        await p2.client.connect(roomId, { displayName: 'Peer-2-Bot' });
      } else {
        const p1 = this.createPeerRig(true, null, cfg);
        this.primaryPeer = p1;
        await p1.client.connect(roomId, {
          seed: 1337,
          playerCount: 2,
          tickHz: cfg.tickHz,
          displayName: 'Lab-Tab',
        });
      }
    } catch (err: unknown) {
      if (mySeq !== this.sessionSeq) return false;
      const msg = err instanceof Error ? err.message : String(err);
      this.lastConnectError = msg;
      this.callbacks.onConnectError(msg);
      return false;
    }
    if (mySeq !== this.sessionSeq) return false;
    this.callbacks.onSessionConnected();

    let tickCounter = 0;
    this.botIntervalId = window.setInterval(() => {
      tickCounter += 1;
      if (
        this.primaryPeer !== null &&
        this.primaryPeer.client.getState().phase === 'connected'
      ) {
        const slot = this.primaryPeer.client.getState().slot || 1;
        const p1Hud = this.primaryPeer.host.getFrontFrame()?.meta.hud;
        if (this.callbacks.isAutopilot()) {
          // Deliberate human-paced steering cadence (~230 ms) so bots glide cleanly
          if (tickCounter % 7 === 0) {
            const mask = computeSmartBotMask(p1Hud, slot, tickCounter);
            if (mask !== this.primaryPeer.lastMask) {
              this.primaryPeer.lastMask = mask;
              this.primaryPeer.client.sendCommands([createLabInputCmd(slot, mask)]);
            }
          }
        } else {
          this.flushLocalManualInput();
        }
      }
      if (
        tickCounter % 7 === 0 &&
        this.botPeer !== null &&
        this.botPeer.client.getState().phase === 'connected'
      ) {
        const p2Hud = this.botPeer.host.getFrontFrame()?.meta.hud;
        const mask2 = computeSmartBotMask(p2Hud, 2, tickCounter + 17);
        if (mask2 !== this.botPeer.lastMask) {
          this.botPeer.lastMask = mask2;
          this.botPeer.client.sendCommands([createLabInputCmd(2, mask2)]);
        }
      }
    }, Math.round(1000 / this.activeTickHz));
    return true;
  }

  public async injectDesync(): Promise<ReplayBugBundleResult<LabConfig, LabDigestSlot> | null> {
    const rig = this.primaryPeer;
    if (rig === null) return null;
    const mySeq = this.sessionSeq;
    this.lastDesyncVerdict = null;
    rig.proxy.armDrift(rig.client.getState().slot || 1);
    this.callbacks.onDesyncArmed();

    const deadline = performance.now() + 4000;
    while (
      this.lastDesyncVerdict === null &&
      mySeq === this.sessionSeq &&
      performance.now() < deadline
    ) {
      await new Promise<void>((r) => window.setTimeout(r, 40));
    }
    if (mySeq !== this.sessionSeq) {
      return null;
    }
    if (this.lastDesyncVerdict !== null) {
      return this.lastDesyncVerdict;
    }
    try {
      const manualBundle = await rig.client.exportDesyncBugBundle();
      if (mySeq !== this.sessionSeq) return null;
      return this.inspectFrozenBundle(manualBundle);
    } catch (err: unknown) {
      if (mySeq !== this.sessionSeq) return null;
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onDesyncError(`Desync inspection failed: ${msg}`);
      return null;
    }
  }

  public triggerBudgetSpike(): void {
    if (this.primaryPeer === null) return;
    // Exceed 60% of the active tick budget (33.3 ms @ 30 Hz, 50 ms @ 20 Hz) even across a 2-tick batch,
    // and hold snapshot inflation across multi-tick rollback resimulation.
    const spinMs = Math.ceil((1000 / this.activeTickHz) * 1.35);
    this.primaryPeer.proxy.armBudgetSpike(spinMs, 20_000, 16);
  }

  public getDiagnosticSnapshot(
    topology: TopologyMode,
    syncMode: LockstepSyncMode,
    p2pEnabled: boolean,
  ): LabDiagnosticSnapshot {
    const state = this.primaryPeer?.client.getState();
    const tel = this.primaryPeer?.host.getTelemetry();
    const metrics = this.primaryPeer?.client.getRollbackNetMetrics();
    const links = this.primaryPeer?.client.getPeerLinkStates() ?? [];
    const transport = summarizeNetTransport(state, links, { p2pEnabled });
    return {
      topology,
      syncMode,
      tickHz: this.activeTickHz,
      phase: state?.phase ?? 'disconnected',
      slot: state?.slot ?? 0,
      tick: tel?.tick ?? state?.appliedTick ?? 0,
      confirmedTick: metrics?.confirmedTick ?? state?.appliedTick ?? 0,
      rollbackCount: metrics?.rollbackCount ?? 0,
      inputDelayTicks: metrics?.inputDelayTicks ?? 0,
      transport: transport.label,
      rootHash: this.primaryPeer !== null ? this.primaryPeer.sim.hash().root >>> 0 : 0,
      resolvedIceUrls: this.resolvedIceUrls.slice(),
      budgetWarnings: this.budgetWarnings.slice(),
      errors: this.primaryPeer?.errors.slice() ?? [],
      desyncVerdict: this.lastDesyncVerdict,
    };
  }

  private readKeyboardMask(): number {
    let mask = 0;
    if (this.pressedKeys.has('KeyW') || this.pressedKeys.has('ArrowUp')) mask |= INPUT_UP;
    if (this.pressedKeys.has('KeyS') || this.pressedKeys.has('ArrowDown')) mask |= INPUT_DOWN;
    if (this.pressedKeys.has('KeyA') || this.pressedKeys.has('ArrowLeft')) mask |= INPUT_LEFT;
    if (this.pressedKeys.has('KeyD') || this.pressedKeys.has('ArrowRight')) mask |= INPUT_RIGHT;
    return mask;
  }

  private readManualMask(hud: LabHud | undefined, slot: number): number {
    const keyMask = this.readKeyboardMask();
    if (keyMask !== 0) {
      return keyMask;
    }
    if (this.pointerTarget === null || !this.pointerTarget.active || hud === undefined) {
      return 0;
    }
    const me = hud.players[slot - 1];
    if (me === undefined) return 0;
    const dx = this.pointerTarget.xTile - me.xQ10 / Q10_SCALE;
    const dy = this.pointerTarget.yTile - me.yQ10 / Q10_SCALE;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.65) {
      if (!this.pointerDown) {
        this.pointerTarget = { ...this.pointerTarget, active: false };
      }
      return 0;
    }
    return angleTo8WayMask(dx, dy);
  }

  private recordRollbackDepth(rollbackCount: number, lastDepth: number): void {
    if (rollbackCount > this.lastObservedRollbackCount) {
      this.lastObservedRollbackCount = rollbackCount;
      if (lastDepth > this.pendingMaxRollbackDepth) {
        this.pendingMaxRollbackDepth = lastDepth;
      }
    }
  }

  private handleBudgetWarning(warning: DevBudgetWarning): void {
    this.budgetWarnings.unshift(warning);
    if (this.budgetWarnings.length > 20) this.budgetWarnings.pop();
    this.callbacks.onBudgetWarning(warning);
  }

  private inspectFrozenBundle(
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
      this.lastDesyncVerdict = result;
      this.callbacks.onDesyncResult(result, bundle);
      return result;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onDesyncError(`replayBugBundle() error: ${msg}`);
      return null;
    }
  }

  private createPeerRig(
    isPrimary: boolean,
    relay: VirtualLabRelay | null,
    cfg: LabSessionConfig,
  ): LabPeerRig {
    const sim = new LabSim();
    const proxy = new BudgetLabSimProxy(sim);
    const bridge = createLockstepHostBridge<LabHud>();
    const errors: string[] = [];

    const defaultSessionConfig: LabConfig = {
      tickHz: cfg.tickHz,
      playerCount: DEFAULT_LAB_CONFIG.playerCount,
    };

    const host = new DirectSimHost<LabConfig, LabCommand, null, LabHud>(proxy, {
      tickHz: cfg.tickHz,
      // LabSim uses sticky change-only held inputs, so the default EmptyInputPredictor
      // naturally predicts "peer keeps holding current direction" with zero false rollbacks.
      ...(isPrimary
        ? {
            onBudgetWarning: (w) => this.handleBudgetWarning(w),
            budgetAdvisor: {
              stepBudgetRatio: 0.6,
              maxSnapshotBytes: 16_384,
              stepWarningCooldownTicks: 15,
            },
          }
        : {}),
      onFrame: (frame, tel) => {
        bridge.onFrame(frame, tel);
        if (!isPrimary) return;
        if (tel.rollback !== undefined) {
          this.recordRollbackDepth(
            tel.rollback.rollbackCount,
            tel.rollback.lastRollbackDepth,
          );
        }
        if (
          frame.meta.hud !== undefined &&
          (tel.clockMode !== 'rollback' || frame.meta.tick <= (tel.confirmedTick ?? 0))
        ) {
          this.lastConfirmedHud = frame.meta.hud;
        }
      },
      onConfirmedTick: (ev, tel) => {
        bridge.onConfirmedTick(ev, tel);
        if (!isPrimary) return;
        if (tel.rollback !== undefined) {
          this.recordRollbackDepth(
            tel.rollback.rollbackCount,
            tel.rollback.lastRollbackDepth,
          );
        }
        if (ev.hud !== undefined) {
          this.lastConfirmedHud = ev.hud;
        }
      },
    });

    const adapter = createLockstepClientAdapter({
      protocol: LAB_PROTOCOL,
      replayCodec: LAB_REPLAY_CODEC,
      simVersion: LAB_SIM_VERSION,
      createDefaultConfig: () => defaultSessionConfig,
    });

    const resolveIce = relay === null ? buildIceResolver(cfg.iceTestMode) : undefined;
    let activeSessionConfig: LabConfig = defaultSessionConfig;
    const client = new LockstepClient<
      LabConfig,
      LabCommand,
      LabJoinRoomRequest,
      LabDigestSlot,
      number
    >(host, adapter, {
      baseOrigin: relay !== null ? 'http://virtual.lab' : window.location.origin,
      ...(relay !== null
        ? { fetchFn: relay.fetchFn, openSocketFn: relay.openSocketFn }
        : { openSocketFn: createThrottledBrowserSocket(cfg.profile) }),
      syncMode: cfg.syncMode,
      rollback: { maxRollbackFrames: 24, inputDelayTicks: 0 },
      autoInputDelay: cfg.autoInputDelay,
      heartbeatIntervalTicks: 15,
      tabProbeTimeoutMs: 20,
      onSessionConfig: (_seed, sessionConfig) => {
        activeSessionConfig = sessionConfig;
        if (isPrimary && this.activeTickHz !== sessionConfig.tickHz) {
          this.activeTickHz = sessionConfig.tickHz;
          this.callbacks.onSessionTickHz?.(sessionConfig.tickHz);
        }
      },
      ...(isPrimary ? { onBudgetWarning: (w) => this.handleBudgetWarning(w) } : {}),
      p2p: {
        enabled: cfg.p2pEnabled,
        enableTickGossip: true,
        createPeerConnection:
          relay !== null
            ? relay.createPeerConnectionFactory(isPrimary ? 1 : 2)
            : createLiveRtcPeerConnectionFactory({
                profile: cfg.profile,
                iceTestMode: cfg.iceTestMode,
                tamperGossipOnce: cfg.tamperGossipOnce,
                getSessionConfig: () => activeSessionConfig,
                onResolvedIceUrl: (url) => {
                  if (!this.resolvedIceUrls.includes(url)) {
                    this.resolvedIceUrls.push(url);
                  }
                },
              }),
        ...(resolveIce !== undefined ? { resolveIceServers: resolveIce } : {}),
        ...(cfg.customConnectTimeoutMs !== undefined
          ? { connectTimeoutMs: cfg.customConnectTimeoutMs }
          : {}),
      },
      onDesyncBundleFrozen: isPrimary
        ? (bundle) => {
            this.inspectFrozenBundle(bundle);
          }
        : undefined,
      onError: (msg) => {
        errors.push(msg);
      },
    });
    bridge.attach(client);
    return { sim, proxy, host, bridge, client, errors, lastMask: 0 };
  }
}
