import {
  DEFAULT_RTC_REDUNDANCY_K,
  hasSlotInMask,
} from '../protocol/index.ts';
import type {
  RtcFrameCodecs,
  RtcInputBundleEntry,
  RtcSignalKind,
  RtcTickBundleEntry,
  ServerRtcSignalPayload,
} from '../protocol/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  DevBudgetAdvisorCallback,
  RollbackConfig,
} from '../sim/types.ts';
import { DEFAULT_RTC_MAX_PLAYERS, RtcPeerMesh } from './rtcPeerMesh.ts';
import type { RtcPeerMetrics } from './rtcPeerMesh.ts';
import type { LockstepP2pOptions, RollbackSimHost } from './types.ts';

export const MAX_UNVERIFIED_GOSSIP_TICKS = 16 as const;
const MAX_TRACKED_PEER_HINTS_PER_SLOT = 128 as const;
const DEFAULT_MAX_PEER_HINT_LEAD_TICKS = 32 as const;
const MAX_PEER_HINT_REVISIONS_PER_TICK = 2 as const;
const P2P_INPUT_BUCKET_CAPACITY = 48 as const;
const P2P_INPUT_BUCKET_REFILL_PER_MS = 0.18 as const;
const EMPTY_TICK_COMMANDS_BLOB = new Uint8Array([0]);

interface TrackedPeerHintRevision {
  readonly blob: Uint8Array;
  revisions: number;
}

interface PeerInputTokenBucket {
  tokens: number;
  lastRefillMs: number;
}

export function byteArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface ClientP2pControllerDeps<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  readonly p2pOption: boolean | LockstepP2pOptions | undefined;
  readonly protocol: RtcFrameCodecs<TConfig, TCmd> & {
    readonly maxPlayers: number;
    encodeTickCommands(commands: readonly TCmd[], config: TConfig): Uint8Array;
  };
  readonly rollbackConfig: RollbackConfig | undefined;
  readonly rollbackHost: RollbackSimHost<TConfig, TCmd> | null;
  readonly nowFn: () => number;
  readonly scheduleIntervalFn: (cb: () => void, intervalMs: number) => () => void;
  readonly scheduleTimeoutFn:
    | ((cb: () => void, delayMs: number) => () => void)
    | undefined;
  readonly isDisposed: () => boolean;
  readonly isConnected: () => boolean;
  readonly isHydrating: () => boolean;
  readonly isInLobby: () => boolean;
  readonly isPaused: () => boolean;
  readonly hasActiveSocket: () => boolean;
  readonly getRoomId: () => string | null;
  readonly getSlot: () => number;
  readonly isSpectator: () => boolean;
  readonly getSpectatorCount: () => number;
  readonly getBranchId: () => number;
  readonly getAppliedTick: () => number;
  readonly getConnectedMask: () => number;
  readonly getEffectivePlayerCount: () => number;
  readonly getConfig: () => TConfig;
  readonly resolveHostClockMode: () => ClockMode;
  readonly sendRtcSignal: (
    toSlot: number,
    signalKind: RtcSignalKind,
    payload: Uint8Array,
  ) => void;
  readonly dispatchAuthoritativeTick: (
    tick: number,
    commands: readonly TCmd[],
  ) => void;
  readonly confirmAlreadyDrainedLockstepTick: (
    tick: number,
    commands: readonly TCmd[],
  ) => void;
  readonly onFlushVerifiedPendingFrames: () => void;
  readonly onMismatchRehydrationReset: () => void;
  readonly onTriggerCanonicalRehydration: () => void;
  readonly onRefreshPeerLinkStates: () => void;
  readonly onReportError: (message: string) => void;
  readonly onPeerInputHint:
    | ((senderSlot: number, tick: number, commands: readonly TCmd[]) => void)
    | undefined;
  readonly onPeerDemoted: ((senderSlot: number) => void) | undefined;
  readonly onCustomPeerFrame:
    | ((senderSlot: number, customOpcode: number, payload: Uint8Array) => void)
    | undefined;
  readonly onBudgetWarning: DevBudgetAdvisorCallback | undefined;
}

/**
 * Internal WebRTC P2P controller extracted from `LockstepClient`.
 * Owns `RtcPeerMesh` lifecycle, peer hint deduplication & token-bucket anti-abuse,
 * WS-anchored tick-gossip verification, peer demotion, and unified gossip-lead checks.
 */
export class ClientP2pController<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
> {
  private readonly deps: ClientP2pControllerDeps<TConfig, TCmd>;
  private readonly p2pOptions: LockstepP2pOptions;
  private readonly p2pMaxPlayers: number;
  private readonly p2pEnableTickGossip: boolean;

  private p2pEnabled: boolean;
  private lastWarnedP2pRoomKey: string | null = null;
  private p2pMesh: RtcPeerMesh<TConfig, TCmd> | null = null;
  private highestDispatchedTick = 0;
  private highestWsVerifiedTick = 0;
  private lastDrainedRemoteTick = 0;
  private readonly p2pGossipPendingBlobs = new Map<
    number,
    { readonly blob: Uint8Array; readonly senderSlot: number }
  >();
  private awaitingMismatchRehydration = false;
  private readonly seenPeerHints = new Map<
    number,
    Map<number, TrackedPeerHintRevision>
  >();
  private readonly p2pInputBuckets = new Map<number, PeerInputTokenBucket>();
  private readonly p2pDemotedPeers = new Set<number>();

  public constructor(deps: ClientP2pControllerDeps<TConfig, TCmd>) {
    this.deps = deps;
    if (typeof deps.p2pOption === 'object' && deps.p2pOption !== null) {
      this.p2pOptions = deps.p2pOption;
      this.p2pEnabled = deps.p2pOption.enabled !== false;
    } else {
      this.p2pOptions = {};
      this.p2pEnabled = deps.p2pOption === true;
    }

    const rawMaxP2p = this.p2pOptions.maxPlayers ?? DEFAULT_RTC_MAX_PLAYERS;
    if (
      deps.onBudgetWarning !== undefined &&
      this.p2pEnabled &&
      Number.isFinite(rawMaxP2p) &&
      Math.trunc(rawMaxP2p) > DEFAULT_RTC_MAX_PLAYERS
    ) {
      const requested = Math.trunc(rawMaxP2p);
      deps.onBudgetWarning({
        code: 'p2p_full_mesh_limit',
        severity: 'warn',
        message: `Requested full-mesh P2P maxPlayers=${requested} exceeds ${DEFAULT_RTC_MAX_PLAYERS}; clamping to ${DEFAULT_RTC_MAX_PLAYERS}P and falling back to WS relay above ${DEFAULT_RTC_MAX_PLAYERS} players.`,
        measured: requested,
        threshold: DEFAULT_RTC_MAX_PLAYERS,
      });
    }
    this.p2pMaxPlayers = Math.max(
      2,
      Math.min(
        DEFAULT_RTC_MAX_PLAYERS,
        Number.isFinite(rawMaxP2p) ? Math.trunc(rawMaxP2p) : DEFAULT_RTC_MAX_PLAYERS,
      ),
    );
    this.p2pEnableTickGossip = this.p2pOptions.enableTickGossip !== false;
  }

  public isEnabled(): boolean {
    return this.p2pEnabled;
  }

  public setEnabled(enabled: boolean): boolean {
    const next = enabled === true;
    if (this.p2pEnabled === next) {
      return false;
    }
    this.p2pEnabled = next;
    this.syncMeshState();
    this.deps.onRefreshPeerLinkStates();
    return true;
  }

  public isAwaitingMismatchRehydration(): boolean {
    return this.awaitingMismatchRehydration;
  }

  public getHighestWsVerifiedTick(): number {
    return this.highestWsVerifiedTick;
  }

  public getLastDrainedRemoteTick(): number {
    return this.lastDrainedRemoteTick;
  }

  public recordDrainedRemoteTick(tick: number): void {
    if (tick > this.lastDrainedRemoteTick) {
      this.lastDrainedRemoteTick = tick;
    }
  }

  /**
   * Unified check replacing 4 duplicate gossip-lead guards across confirmed-frame
   * processing, snapshot upload, snapshot corroboration, and hash-check responses.
   */
  public hasUnverifiedGossipLead(): boolean {
    return (
      this.p2pGossipPendingBlobs.size > 0 ||
      this.highestDispatchedTick > this.highestWsVerifiedTick
    );
  }

  public isTickUnverifiedByGossip(
    tick: number,
    treatZeroAsUnverified = false,
  ): boolean {
    if (!this.hasUnverifiedGossipLead()) {
      return false;
    }
    const uTick = tick >>> 0;
    return (
      (treatZeroAsUnverified && uTick === 0) ||
      uTick > this.highestWsVerifiedTick
    );
  }

  public hasAnyOpenPeer(): boolean {
    return this.p2pMesh?.hasAnyOpenPeer() === true;
  }

  public getPeerMetrics(slot: number): RtcPeerMetrics | null {
    return this.p2pMesh?.getPeerMetrics(slot) ?? null;
  }

  public hasFullCoverage(): boolean {
    if (
      this.deps.isDisposed() ||
      !this.p2pEnabled ||
      !this.deps.isConnected() ||
      this.deps.isHydrating() ||
      this.deps.getSlot() < 1 ||
      this.deps.isSpectator() ||
      this.deps.getSpectatorCount() > 0 ||
      this.p2pMesh === null
    ) {
      return false;
    }
    if (this.deps.getEffectivePlayerCount() > this.p2pMaxPlayers) {
      return false;
    }
    const localSlot = this.deps.getSlot();
    const connectedMask = this.deps.getConnectedMask();
    const remoteSlots: number[] = [];
    for (let s = 1; s <= this.deps.protocol.maxPlayers; s += 1) {
      if (s !== localSlot && hasSlotInMask(connectedMask, s)) {
        remoteSlots.push(s);
      }
    }
    return this.p2pMesh.hasFullCoverage(remoteSlots);
  }

  public sendCustomPeerFrame(
    customOpcode: number,
    payload: Uint8Array,
    targetSlot?: number,
  ): boolean {
    if (
      this.deps.isDisposed() ||
      !this.deps.isConnected() ||
      this.deps.getSlot() < 1 ||
      this.deps.isSpectator() ||
      this.p2pMesh === null
    ) {
      return false;
    }
    return this.p2pMesh.sendCustomFrame(customOpcode, payload, targetSlot) > 0;
  }

  public broadcastLocalInput(tick: number, commands: readonly TCmd[]): void {
    if (this.p2pMesh !== null && !this.deps.isPaused()) {
      this.p2pMesh.recordAndBroadcastLocalInput(tick, commands);
    }
  }

  public flushWindows(nextBranchId: number): void {
    this.p2pMesh?.flushWindows(nextBranchId);
  }

  public setHydratedWatermark(appliedTick: number): void {
    const clean = appliedTick >>> 0;
    this.highestDispatchedTick = clean;
    this.highestWsVerifiedTick = clean;
    this.lastDrainedRemoteTick = clean;
  }

  public clearWarnedRoomKey(): void {
    this.lastWarnedP2pRoomKey = null;
  }

  public resetVerificationAndHintState(
    verifiedTick: number,
    resetDemotedPeers: boolean,
  ): void {
    const cleanTick = verifiedTick >>> 0;
    this.highestWsVerifiedTick = cleanTick;
    this.highestDispatchedTick = cleanTick;
    this.lastDrainedRemoteTick = cleanTick;
    this.p2pGossipPendingBlobs.clear();
    this.awaitingMismatchRehydration = false;
    this.seenPeerHints.clear();
    this.p2pInputBuckets.clear();
    if (resetDemotedPeers) {
      this.p2pDemotedPeers.clear();
    }
  }

  public teardownMesh(sendBye: boolean): void {
    if (this.p2pMesh !== null) {
      const mesh = this.p2pMesh;
      this.p2pMesh = null;
      mesh.dispose(sendBye);
    }
  }

  public handleRtcSignal(frame: ServerRtcSignalPayload): void {
    if (this.p2pDemotedPeers.has(frame.fromSlot)) {
      return;
    }
    this.p2pMesh?.handleSignal(frame);
  }

  public pruneSeenPeerHintsThrough(tickInclusive: number): void {
    if (this.seenPeerHints.size === 0) return;
    for (const slotMap of this.seenPeerHints.values()) {
      for (const tick of slotMap.keys()) {
        if (tick <= tickInclusive) {
          slotMap.delete(tick);
        }
      }
    }
  }

  /**
   * Reconcile an authoritative WS `tick` frame against any speculatively gossiped
   * P2P tick bytes, dispatching canonical ticks and gossiping verified tails.
   */
  public reconcileAuthoritativeWsTick(
    tick: number,
    commands: readonly TCmd[],
  ): void {
    const pendingGossip = this.p2pGossipPendingBlobs.get(tick);
    if (pendingGossip !== undefined) {
      this.p2pGossipPendingBlobs.delete(tick);
      const canonicalBlob = this.encodeTickCommandsBlob(commands);
      if (!byteArraysEqual(canonicalBlob, pendingGossip.blob)) {
        if (this.deps.resolveHostClockMode() === 'rollback') {
          const badSender = pendingGossip.senderSlot;
          for (const [gTick, gEntry] of this.p2pGossipPendingBlobs.entries()) {
            if (gEntry.senderSlot === badSender) {
              this.p2pGossipPendingBlobs.delete(gTick);
            }
          }
          this.demoteAbusiveP2pPeerToRelay(badSender);
          this.deps.onReportError(
            `P2P tick gossip mismatch at tick ${tick} from slot ${badSender}; demoting peer to relay`,
          );
        } else {
          this.p2pEnabled = false;
          this.teardownMesh(true);
          this.p2pGossipPendingBlobs.clear();
          this.awaitingMismatchRehydration = true;
          this.seenPeerHints.clear();
          this.p2pInputBuckets.clear();
          this.deps.onMismatchRehydrationReset();
          this.deps.onRefreshPeerLinkStates();
          this.deps.onReportError(
            `P2P tick gossip mismatch at tick ${tick}; re-hydrating canonical state`,
          );
          this.deps.onTriggerCanonicalRehydration();
          return;
        }
      } else {
        if (tick > this.highestWsVerifiedTick) {
          this.highestWsVerifiedTick = tick;
        }
        if (this.deps.resolveHostClockMode() === 'rollback') {
          if (tick > this.highestDispatchedTick) {
            this.highestDispatchedTick = tick;
            this.deps.dispatchAuthoritativeTick(tick, commands);
          }
          this.deps.onFlushVerifiedPendingFrames();
        } else {
          if (tick <= this.lastDrainedRemoteTick) {
            this.deps.confirmAlreadyDrainedLockstepTick(tick, commands);
          }
          this.deps.onFlushVerifiedPendingFrames();
        }
        if (this.p2pMesh !== null && this.p2pEnableTickGossip) {
          this.p2pMesh.recordAndGossipAuthoritativeTick(tick, commands);
        }
        return;
      }
    }

    if (tick > this.highestWsVerifiedTick) {
      this.highestWsVerifiedTick = tick;
    }
    if (tick <= this.highestDispatchedTick) {
      this.deps.onFlushVerifiedPendingFrames();
      return;
    }
    this.highestDispatchedTick = tick;
    this.deps.dispatchAuthoritativeTick(tick, commands);
    this.deps.onFlushVerifiedPendingFrames();
    if (this.p2pMesh !== null && this.p2pEnableTickGossip) {
      this.p2pMesh.recordAndGossipAuthoritativeTick(tick, commands);
    }
  }

  public syncMeshState(): void {
    const effectivePlayers = this.deps.getEffectivePlayerCount();
    const eligible =
      !this.deps.isDisposed() &&
      this.p2pEnabled &&
      this.deps.isConnected() &&
      !this.deps.isHydrating() &&
      this.deps.hasActiveSocket() &&
      this.deps.getSlot() >= 1 &&
      !this.deps.isSpectator() &&
      effectivePlayers <= this.p2pMaxPlayers;

    if (effectivePlayers <= this.p2pMaxPlayers) {
      this.lastWarnedP2pRoomKey = null;
    } else if (
      this.deps.onBudgetWarning !== undefined &&
      !this.deps.isDisposed() &&
      this.p2pEnabled &&
      this.deps.isConnected() &&
      !this.deps.isHydrating() &&
      !this.deps.isSpectator()
    ) {
      const warnKey = `${this.deps.getRoomId() ?? ''}:${effectivePlayers}`;
      if (this.lastWarnedP2pRoomKey !== warnKey) {
        this.lastWarnedP2pRoomKey = warnKey;
        this.deps.onBudgetWarning({
          code: 'p2p_full_mesh_limit',
          severity: 'warn',
          message: `Room has ${effectivePlayers} players (> ${this.p2pMaxPlayers} full-mesh P2P limit); auto-clamping to WS relay.`,
          measured: effectivePlayers,
          threshold: this.p2pMaxPlayers,
          tick: this.deps.getAppliedTick(),
        });
      }
    }

    if (!eligible) {
      if (this.p2pMesh !== null) {
        this.teardownMesh(this.deps.hasActiveSocket());
        this.deps.onRefreshPeerLinkStates();
      }
      return;
    }

    if (this.p2pMesh === null) {
      this.p2pMesh = new RtcPeerMesh<TConfig, TCmd>({
        localSlot: this.deps.getSlot(),
        branchId: this.deps.getBranchId(),
        maxPlayers: this.p2pMaxPlayers,
        ...(this.p2pOptions.redundancyK !== undefined
          ? { redundancyK: this.p2pOptions.redundancyK }
          : {}),
        ...(this.p2pOptions.iceServers !== undefined
          ? { iceServers: this.p2pOptions.iceServers }
          : {}),
        ...(this.p2pOptions.resolveIceServers !== undefined
          ? { resolveIceServers: this.p2pOptions.resolveIceServers }
          : {}),
        ...(this.p2pOptions.connectTimeoutMs !== undefined
          ? { connectTimeoutMs: this.p2pOptions.connectTimeoutMs }
          : {}),
        ...(this.p2pOptions.pingIntervalMs !== undefined
          ? { pingIntervalMs: this.p2pOptions.pingIntervalMs }
          : {}),
        ...(this.p2pOptions.dataChannelLabel !== undefined
          ? { dataChannelLabel: this.p2pOptions.dataChannelLabel }
          : {}),
        ...(this.p2pOptions.createPeerConnection !== undefined
          ? { createPeerConnection: this.p2pOptions.createPeerConnection }
          : {}),
        ...((this.p2pOptions.scheduleTimeout ?? this.deps.scheduleTimeoutFn) !==
        undefined
          ? {
              scheduleTimeout:
                this.p2pOptions.scheduleTimeout ?? this.deps.scheduleTimeoutFn,
            }
          : {}),
        protocol: this.deps.protocol,
        getConfig: () => this.deps.getConfig(),
        sendSignal: (toSlot, signalKind, payload) => {
          this.deps.sendRtcSignal(toSlot, signalKind, payload);
        },
        now: this.deps.nowFn,
        scheduleInterval: this.deps.scheduleIntervalFn,
        onPeerTransportChange: () => {
          this.deps.onRefreshPeerLinkStates();
        },
        onPeerMetricsUpdated: () => {
          this.deps.onRefreshPeerLinkStates();
        },
        onInputBundle: (senderSlot, entries) => {
          this.handleP2pInputBundle(senderSlot, entries);
        },
        onTickBundle: (senderSlot, entries) => {
          this.handleP2pTickBundle(senderSlot, entries);
        },
        onCustomFrame: (senderSlot, customOpcode, payload) => {
          if (!this.deps.isDisposed()) {
            this.deps.onCustomPeerFrame?.(senderSlot, customOpcode, payload);
          }
        },
      });
    }

    this.p2pMesh.syncPeers(this.getEligibleConnectedMask());
  }

  private getEligibleConnectedMask(): number {
    const connectedMask = this.deps.getConnectedMask();
    if (this.p2pDemotedPeers.size === 0) {
      return connectedMask;
    }
    let mask = connectedMask;
    for (const slot of this.p2pDemotedPeers) {
      if (slot >= 1 && slot <= 31) {
        mask &= ~(1 << (slot - 1));
      }
    }
    return mask;
  }

  private encodeTickCommandsBlob(commands: readonly TCmd[]): Uint8Array {
    if (commands.length === 0) {
      return EMPTY_TICK_COMMANDS_BLOB;
    }
    return this.deps.protocol.encodeTickCommands(commands, this.deps.getConfig());
  }

  private resolveMaxPeerHintLeadTicks(): number {
    if (this.deps.resolveHostClockMode() === 'rollback') {
      const configuredWindow = this.deps.rollbackConfig?.maxRollbackFrames ?? 16;
      const cleanWindow = Number.isFinite(configuredWindow)
        ? Math.max(1, Math.trunc(configuredWindow))
        : 16;
      return Math.min(
        MAX_TRACKED_PEER_HINTS_PER_SLOT,
        Math.max(DEFAULT_MAX_PEER_HINT_LEAD_TICKS, cleanWindow + 16),
      );
    }
    return DEFAULT_MAX_PEER_HINT_LEAD_TICKS;
  }

  private computePeerBundleTokenCost(
    entries: readonly { readonly commands: readonly TCmd[] }[],
  ): number {
    let totalCommands = 0;
    for (let i = 0; i < entries.length; i += 1) {
      totalCommands += entries[i]?.commands.length ?? 0;
    }
    return (
      Math.max(1, Math.ceil(entries.length / DEFAULT_RTC_REDUNDANCY_K)) +
      Math.floor(totalCommands / 16)
    );
  }

  private consumePeerInputToken(senderSlot: number, cost = 1): boolean {
    const cleanCost = Math.max(1, cost);
    const nowMs = this.deps.nowFn();
    let bucket = this.p2pInputBuckets.get(senderSlot);
    if (bucket === undefined) {
      if (cleanCost > P2P_INPUT_BUCKET_CAPACITY) {
        return false;
      }
      bucket = {
        tokens: P2P_INPUT_BUCKET_CAPACITY - cleanCost,
        lastRefillMs: nowMs,
      };
      this.p2pInputBuckets.set(senderSlot, bucket);
      return true;
    }
    const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs);
    if (elapsedMs > 0) {
      bucket.tokens = Math.min(
        P2P_INPUT_BUCKET_CAPACITY,
        bucket.tokens + elapsedMs * P2P_INPUT_BUCKET_REFILL_PER_MS,
      );
      bucket.lastRefillMs = nowMs;
    }
    if (bucket.tokens < cleanCost) {
      return false;
    }
    bucket.tokens -= cleanCost;
    return true;
  }

  private demoteAbusiveP2pPeerToRelay(senderSlot: number): void {
    this.p2pDemotedPeers.add(senderSlot);
    this.seenPeerHints.delete(senderSlot);
    this.p2pInputBuckets.delete(senderSlot);
    if (
      this.deps.resolveHostClockMode() === 'rollback' &&
      this.deps.rollbackHost !== null
    ) {
      this.deps.rollbackHost.clearPeerInputHints?.(
        this.deps.getBranchId(),
        senderSlot,
      );
    }
    this.deps.onPeerDemoted?.(senderSlot);
    this.deps.sendRtcSignal(
      senderSlot,
      'bye',
      EMPTY_TICK_COMMANDS_BLOB.subarray(0, 0),
    );
    this.syncMeshState();
    this.deps.onRefreshPeerLinkStates();
  }

  private handleP2pInputBundle(
    senderSlot: number,
    entries: readonly RtcInputBundleEntry<TCmd>[],
  ): void {
    if (
      this.deps.isDisposed() ||
      !this.deps.isConnected() ||
      this.deps.isHydrating() ||
      senderSlot < 1 ||
      senderSlot === this.deps.getSlot() ||
      this.p2pDemotedPeers.has(senderSlot) ||
      entries.length === 0
    ) {
      return;
    }

    if (
      !this.consumePeerInputToken(
        senderSlot,
        this.computePeerBundleTokenCost(entries),
      )
    ) {
      this.demoteAbusiveP2pPeerToRelay(senderSlot);
      return;
    }

    if (this.deps.isInLobby() || this.deps.isPaused()) {
      return;
    }

    let slotMap = this.seenPeerHints.get(senderSlot);
    if (slotMap === undefined) {
      slotMap = new Map<number, TrackedPeerHintRevision>();
      this.seenPeerHints.set(senderSlot, slotMap);
    }

    const appliedTick = this.deps.getAppliedTick();
    const maxHintLeadTicks = this.resolveMaxPeerHintLeadTicks();
    const freshEntries: RtcInputBundleEntry<TCmd>[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      const uTick = entry.tick >>> 0;
      if (uTick <= appliedTick || uTick - appliedTick > maxHintLeadTicks) {
        continue;
      }

      const filtered = entry.commands.filter(
        (cmd) => (cmd.playerId >>> 0) === senderSlot,
      );
      const entryBlob = this.encodeTickCommandsBlob(filtered);
      const tracked = slotMap.get(uTick);
      if (tracked !== undefined) {
        if (byteArraysEqual(tracked.blob, entryBlob)) {
          continue;
        }
        if (tracked.revisions >= MAX_PEER_HINT_REVISIONS_PER_TICK) {
          continue;
        }
        slotMap.set(uTick, {
          blob: entryBlob,
          revisions: tracked.revisions + 1,
        });
      } else {
        if (slotMap.size >= MAX_TRACKED_PEER_HINTS_PER_SLOT) {
          const oldestKey = slotMap.keys().next().value;
          if (oldestKey !== undefined) {
            slotMap.delete(oldestKey);
          }
        }
        slotMap.set(uTick, {
          blob: entryBlob,
          revisions: 1,
        });
      }
      freshEntries.push({ tick: uTick, commands: filtered });
      this.deps.onPeerInputHint?.(senderSlot, uTick, filtered);
    }

    if (
      freshEntries.length > 0 &&
      this.deps.resolveHostClockMode() === 'rollback' &&
      this.deps.rollbackHost !== null
    ) {
      this.deps.rollbackHost.pushPeerInputHints?.(
        this.deps.getBranchId(),
        senderSlot,
        freshEntries,
      );
    }
  }

  private getHighestPendingGossipTick(): number {
    let highest = 0;
    for (const tick of this.p2pGossipPendingBlobs.keys()) {
      if (tick > highest) {
        highest = tick;
      }
    }
    return highest;
  }

  private handleP2pTickBundle(
    senderSlot: number,
    entries: readonly RtcTickBundleEntry<TCmd>[],
  ): void {
    if (
      this.deps.isDisposed() ||
      !this.p2pEnableTickGossip ||
      !this.deps.isConnected() ||
      this.deps.isHydrating() ||
      this.deps.isInLobby() ||
      this.deps.isPaused() ||
      senderSlot < 1 ||
      senderSlot === this.deps.getSlot() ||
      this.p2pDemotedPeers.has(senderSlot) ||
      entries.length === 0
    ) {
      return;
    }

    if (
      !this.consumePeerInputToken(
        senderSlot,
        this.computePeerBundleTokenCost(entries),
      )
    ) {
      this.demoteAbusiveP2pPeerToRelay(senderSlot);
      return;
    }

    const isRollback = this.deps.resolveHostClockMode() === 'rollback';
    let gossipFrontier = isRollback
      ? Math.max(this.highestWsVerifiedTick, this.getHighestPendingGossipTick())
      : this.highestDispatchedTick;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      const uTick = entry.tick >>> 0;
      if (uTick <= gossipFrontier) {
        continue;
      }
      // Never skip over unreceived intermediate ticks on speculative P2P gossip.
      if (uTick !== ((gossipFrontier + 1) >>> 0)) {
        break;
      }
      // Never evict unverified ticks: cap P2P tick-tail lead so every gossip-tracked tick
      // remains retained until canonical WS verifies its exact encoded commandsBlob bytes.
      if (this.p2pGossipPendingBlobs.size >= MAX_UNVERIFIED_GOSSIP_TICKS) {
        break;
      }
      const encodedBlob = this.encodeTickCommandsBlob(entry.commands);
      this.p2pGossipPendingBlobs.set(uTick, {
        blob: encodedBlob,
        senderSlot,
      });
      gossipFrontier = uTick;

      if (isRollback) {
        if (
          this.deps.rollbackHost?.pushPeerInputHints !== undefined &&
          hasSlotInMask(this.deps.getConnectedMask(), senderSlot)
        ) {
          const senderCmds = entry.commands.filter(
            (cmd) => (cmd.playerId >>> 0) === senderSlot,
          );
          if (senderCmds.length > 0) {
            this.deps.rollbackHost.pushPeerInputHints(
              this.deps.getBranchId(),
              senderSlot,
              [{ tick: uTick, commands: senderCmds }],
            );
          }
        }
      } else {
        this.highestDispatchedTick = uTick;
        this.deps.dispatchAuthoritativeTick(uTick, entry.commands);
      }
    }
  }
}
