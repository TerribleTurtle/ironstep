import { sha256Bytes } from '../protocol/index.ts';
import type {
  DefaultDigestSlotLabel,
  RoomBugBundle,
  ServerDesyncAlertPayload,
} from '../protocol/index.ts';
import { cloneStateDigest } from '../sim/hash.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  ClockMode,
  StateDigest,
} from '../sim/types.ts';
import type { RoomFetchFn, RoomSocketConnection } from './browserSocket.ts';
import { captureFrozenDesyncBugBundle } from './clientDiagnostics.ts';
import { MAX_UNVERIFIED_GOSSIP_TICKS } from './clientP2pController.ts';
import type {
  ClientDiagnosticBugBundle,
  LockstepSimHost,
  VerifiedHashSample,
} from './types.ts';

const CONFIRMED_HASH_RING_SIZE = 64 as const;

interface PendingUnverifiedSimFrame<TMatchStatus extends number> {
  readonly branchId: number;
  readonly tick: number;
  readonly hashes: StateDigest;
  readonly matchStatus: TMatchStatus;
}

export interface ClientCheckpointCoordinatorDeps<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> {
  readonly host: LockstepSimHost<TConfig, TCmd>;
  readonly baseOrigin: string;
  readonly fetchFn: RoomFetchFn;
  readonly activeMatchStatus: TMatchStatus;
  readonly autoUploadSnapshots: boolean;
  readonly autoFreezeDesyncBundle: boolean;
  readonly onDesyncBundleFrozen:
    | ((bundle: ClientDiagnosticBugBundle<TSlotLabel>) => void)
    | undefined;
  readonly isDisposed: () => boolean;
  readonly getRoomId: () => string | null;
  readonly getSlot: () => number;
  readonly isSpectator: () => boolean;
  readonly getUploaderSlot: () => number;
  readonly getBranchId: () => number;
  readonly getAppliedTick: () => number;
  readonly getMatchStatus: () => TMatchStatus;
  readonly getRawSocket: () => RoomSocketConnection | null;
  readonly getActivePlayerSocket: () => RoomSocketConnection | null;
  readonly resolveHostClockMode: () => ClockMode;
  readonly getHeartbeatIntervalTicks: () => number;
  readonly getSnapshotUploadIntervalTicks: () => number;
  readonly isAwaitingMismatchRehydration: () => boolean;
  readonly isTickUnverifiedByGossip: (
    tick: number,
    treatZeroAsUnverified?: boolean,
  ) => boolean;
  readonly getHighestWsVerifiedTick: () => number;
  readonly encodeClientHeartbeatFrame: (input: {
    readonly branchId: number;
    readonly tick: number;
    readonly matchStatus: TMatchStatus;
    readonly hashes: StateDigest;
    readonly snapshotSha256?: Uint8Array;
  }) => Uint8Array;
  readonly encodeClientSnapshotUploadFrame: (input: {
    readonly branchId: number;
    readonly tick: number;
    readonly rootHash: number;
    readonly stateBlob: Uint8Array;
  }) => Uint8Array;
  readonly parseRoomBugBundle: (raw: unknown) => RoomBugBundle<TSlotLabel>;
  readonly onConfirmedAppliedTick: (
    verifiedTick: number,
    resolvedStatus: TMatchStatus,
  ) => void;
  readonly onMatchStatusUpdate: (resolvedStatus: TMatchStatus) => void;
}

/**
 * Internal checkpoint coordinator extracted from `LockstepClient`.
 * Owns the confirmed-hash ring, periodic & transition heartbeats, snapshot uploads
 * and corroboration heartbeats, pending unverified gossip-gated frames, and
 * background `desyncAlert` bug-bundle freezing.
 */
export class ClientCheckpointCoordinator<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> {
  private readonly deps: ClientCheckpointCoordinatorDeps<
    TConfig,
    TCmd,
    TSlotLabel,
    TMatchStatus
  >;
  private lastHeartbeatTick = -1;
  private lastReportedMatchStatus: TMatchStatus;
  private lastUploadedSnapshotTick = -1;
  private uploadInFlight = false;
  private deferredSnapshotUploadRequested = false;
  private latestHashes: VerifiedHashSample | null = null;
  private lastConfirmedProcessedTick = -1;
  private lastConfirmedProcessedBranch = -1;
  private readonly confirmedHashRing: (VerifiedHashSample | null)[] = new Array<
    VerifiedHashSample | null
  >(CONFIRMED_HASH_RING_SIZE).fill(null);
  private readonly corroboratingTicks = new Set<number>();
  private readonly pendingUnverifiedFrames = new Map<
    number,
    PendingUnverifiedSimFrame<TMatchStatus>
  >();
  private hasTriggeredDesyncAutoFreeze = false;
  private desyncAutoFreezeEpoch = 0;
  private frozenDesyncBundle: ClientDiagnosticBugBundle<TSlotLabel> | null = null;
  private frozenDesyncBundlePromise: Promise<
    ClientDiagnosticBugBundle<TSlotLabel> | null
  > | null = null;

  public constructor(
    deps: ClientCheckpointCoordinatorDeps<
      TConfig,
      TCmd,
      TSlotLabel,
      TMatchStatus
    >,
  ) {
    this.deps = deps;
    this.lastReportedMatchStatus = deps.activeMatchStatus;
  }

  public getLatestHashes(): VerifiedHashSample | null {
    return this.latestHashes;
  }

  public clearLatestHashes(): void {
    this.latestHashes = null;
  }

  public clearConfirmedHashes(): void {
    this.latestHashes = null;
    this.lastConfirmedProcessedTick = -1;
    this.lastConfirmedProcessedBranch = -1;
    this.confirmedHashRing.fill(null);
    this.corroboratingTicks.clear();
  }

  public clearPendingUnverified(): void {
    this.pendingUnverifiedFrames.clear();
    this.deferredSnapshotUploadRequested = false;
  }

  public resetForTimeline(matchStatus: TMatchStatus): void {
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
    this.lastReportedMatchStatus = matchStatus;
    this.clearConfirmedHashes();
    this.clearPendingUnverified();
  }

  public resetForSessionClear(): void {
    this.clearConfirmedHashes();
    this.clearPendingUnverified();
    this.lastHeartbeatTick = -1;
    this.lastUploadedSnapshotTick = -1;
  }

  public findConfirmedHash(
    branchId: number,
    tick: number,
  ): VerifiedHashSample | null {
    const uBranch = branchId >>> 0;
    const uTick = tick >>> 0;
    const ringSample = this.confirmedHashRing[uTick % CONFIRMED_HASH_RING_SIZE];
    if (
      ringSample !== undefined &&
      ringSample !== null &&
      ringSample.branchId === uBranch &&
      ringSample.tick === uTick
    ) {
      return ringSample;
    }
    const latest = this.latestHashes;
    if (latest !== null && latest.branchId === uBranch && latest.tick === uTick) {
      return latest;
    }
    return null;
  }

  public applyConfirmedFrame(
    tick: number,
    branchId: number,
    hashes: StateDigest,
    matchStatus: TMatchStatus,
  ): void {
    const verifiedBranchId = branchId >>> 0;
    if (verifiedBranchId !== this.deps.getBranchId()) {
      return;
    }

    const verifiedTick = tick >>> 0;
    if (this.deps.isAwaitingMismatchRehydration()) {
      return;
    }
    if (this.deps.isTickUnverifiedByGossip(verifiedTick)) {
      if (this.pendingUnverifiedFrames.size >= MAX_UNVERIFIED_GOSSIP_TICKS * 2) {
        const oldestTick = this.pendingUnverifiedFrames.keys().next().value;
        if (oldestTick !== undefined) {
          this.pendingUnverifiedFrames.delete(oldestTick);
        }
      }
      this.pendingUnverifiedFrames.set(verifiedTick, {
        branchId: verifiedBranchId,
        tick: verifiedTick,
        hashes,
        matchStatus,
      });
      return;
    }

    const deferred = this.pendingUnverifiedFrames.get(verifiedTick);
    this.pendingUnverifiedFrames.delete(verifiedTick);
    const activeStatus = this.deps.activeMatchStatus;
    const resolvedStatus =
      deferred !== undefined &&
      matchStatus === activeStatus &&
      deferred.matchStatus !== activeStatus
        ? deferred.matchStatus
        : matchStatus;

    if (
      verifiedBranchId === this.lastConfirmedProcessedBranch &&
      verifiedTick <= this.lastConfirmedProcessedTick
    ) {
      if (
        verifiedTick === this.lastConfirmedProcessedTick &&
        resolvedStatus !== this.deps.getMatchStatus() &&
        resolvedStatus !== activeStatus
      ) {
        this.deps.onMatchStatusUpdate(resolvedStatus);
        const rawSock = this.deps.getRawSocket();
        if (
          rawSock !== null &&
          this.deps.getSlot() >= 1 &&
          !this.deps.isSpectator() &&
          resolvedStatus !== this.lastReportedMatchStatus
        ) {
          const appliedTick = this.deps.getAppliedTick();
          this.lastHeartbeatTick = appliedTick;
          this.lastReportedMatchStatus = resolvedStatus;
          rawSock.send(
            this.deps.encodeClientHeartbeatFrame({
              branchId: this.deps.getBranchId(),
              tick: appliedTick,
              matchStatus: resolvedStatus,
              hashes,
            }),
          );
        }
      }
      return;
    }
    this.lastConfirmedProcessedBranch = verifiedBranchId;
    this.lastConfirmedProcessedTick = verifiedTick;

    this.latestHashes = {
      branchId: verifiedBranchId,
      tick: verifiedTick,
      hashes,
    };
    this.recordConfirmedHash(verifiedBranchId, verifiedTick, hashes);
    this.deps.onConfirmedAppliedTick(verifiedTick, resolvedStatus);

    const rawSock = this.deps.getRawSocket();
    if (rawSock === null || this.deps.getSlot() < 1 || this.deps.isSpectator()) {
      return;
    }

    const appliedTick = this.deps.getAppliedTick();
    const heartbeatInterval = this.deps.getHeartbeatIntervalTicks();
    const snapshotUploadInterval = this.deps.getSnapshotUploadIntervalTicks();

    const statusTransitioned =
      resolvedStatus !== this.lastReportedMatchStatus &&
      resolvedStatus !== activeStatus;
    const dueForPeriodicHeartbeat =
      appliedTick > 0 &&
      appliedTick !== this.lastHeartbeatTick &&
      (appliedTick % heartbeatInterval === 0 ||
        appliedTick % snapshotUploadInterval === 0);

    if (statusTransitioned || dueForPeriodicHeartbeat) {
      this.lastHeartbeatTick = appliedTick;
      this.lastReportedMatchStatus = resolvedStatus;
      rawSock.send(
        this.deps.encodeClientHeartbeatFrame({
          branchId: this.deps.getBranchId(),
          tick: appliedTick,
          matchStatus: resolvedStatus,
          hashes,
        }),
      );
    } else if (resolvedStatus === activeStatus) {
      this.lastReportedMatchStatus = activeStatus;
    }

    const slot = this.deps.getSlot();
    const uploaderSlot = this.deps.getUploaderSlot();
    const dueForPeriodicSnapshot =
      this.deps.autoUploadSnapshots &&
      slot === uploaderSlot &&
      appliedTick > 0 &&
      appliedTick !== this.lastUploadedSnapshotTick &&
      appliedTick % snapshotUploadInterval === 0;

    if (
      !dueForPeriodicSnapshot &&
      slot !== uploaderSlot &&
      appliedTick > 0 &&
      appliedTick % snapshotUploadInterval === 0
    ) {
      void this.sendSnapshotCorroborationHeartbeat(
        this.deps.getBranchId(),
        appliedTick,
      );
    }

    const isEligibleUploader =
      this.deps.autoUploadSnapshots && slot === uploaderSlot;
    if (!isEligibleUploader) {
      this.deferredSnapshotUploadRequested = false;
    } else if (dueForPeriodicSnapshot || this.deferredSnapshotUploadRequested) {
      if (this.uploadInFlight) {
        this.deferredSnapshotUploadRequested = true;
      } else {
        this.deferredSnapshotUploadRequested = false;
        void this.executeSnapshotUpload(true);
      }
    }
  }

  public flushVerifiedPendingFrames(): void {
    const highestVerified = this.deps.getHighestWsVerifiedTick();
    if (this.pendingUnverifiedFrames.size > 0) {
      const dueTicks: number[] = [];
      for (const tick of this.pendingUnverifiedFrames.keys()) {
        if (tick <= highestVerified) {
          dueTicks.push(tick);
        }
      }
      dueTicks.sort((a, b) => a - b);
      for (let i = 0; i < dueTicks.length; i += 1) {
        const t = dueTicks[i];
        if (t === undefined) continue;
        const entry = this.pendingUnverifiedFrames.get(t);
        if (entry !== undefined) {
          this.pendingUnverifiedFrames.delete(t);
          this.applyConfirmedFrame(
            entry.tick,
            entry.branchId,
            entry.hashes,
            entry.matchStatus,
          );
        }
      }
    }
    if (this.deferredSnapshotUploadRequested) {
      const isEligibleUploader =
        this.deps.autoUploadSnapshots &&
        this.deps.getSlot() === this.deps.getUploaderSlot();
      if (!isEligibleUploader) {
        this.deferredSnapshotUploadRequested = false;
      } else if (
        highestVerified > 0 &&
        highestVerified > this.lastUploadedSnapshotTick &&
        !this.uploadInFlight
      ) {
        this.deferredSnapshotUploadRequested = false;
        void this.executeSnapshotUpload(true);
      }
    }
  }

  public handleHashCheck(branchId: number, tick: number): void {
    const socket = this.deps.getActivePlayerSocket();
    if (
      socket === null ||
      this.deps.isAwaitingMismatchRehydration() ||
      branchId !== this.deps.getBranchId() ||
      this.deps.isTickUnverifiedByGossip(tick)
    ) {
      return;
    }
    const sample = this.findConfirmedHash(branchId, tick);
    if (sample === null) {
      return;
    }
    if (
      this.deps.resolveHostClockMode() !== 'rollback' &&
      this.deps.getAppliedTick() < tick
    ) {
      return;
    }
    const matchStatus = this.deps.getMatchStatus();
    this.lastHeartbeatTick = sample.tick;
    this.lastReportedMatchStatus = matchStatus;
    socket.send(
      this.deps.encodeClientHeartbeatFrame({
        branchId: sample.branchId,
        tick: sample.tick,
        matchStatus,
        hashes: sample.hashes,
        ...(sample.snapshotSha256 !== undefined
          ? { snapshotSha256: sample.snapshotSha256 }
          : {}),
      }),
    );
    if (sample.snapshotSha256 === undefined) {
      void this.sendSnapshotCorroborationHeartbeat(sample.branchId, sample.tick);
    }
  }

  public async executeSnapshotUpload(
    fromPeriodicSchedule: boolean,
  ): Promise<boolean> {
    if (
      this.deps.getActivePlayerSocket() === null ||
      this.uploadInFlight ||
      this.deps.isAwaitingMismatchRehydration()
    ) {
      return false;
    }

    const verifiedAtStart = this.deps.getHighestWsVerifiedTick();
    let deferredByUnverifiedExport = false;
    let failed = false;
    this.uploadInFlight = true;
    try {
      const exported = await this.deps.host.exportState();
      const socket = this.deps.getActivePlayerSocket();
      if (
        socket === null ||
        this.deps.isAwaitingMismatchRehydration() ||
        (exported.branchId >>> 0) !== this.deps.getBranchId()
      ) {
        return false;
      }
      const exportedTick = exported.tick >>> 0;
      if (this.deps.isTickUnverifiedByGossip(exportedTick, true)) {
        if (fromPeriodicSchedule) {
          this.deferredSnapshotUploadRequested = true;
          deferredByUnverifiedExport = true;
        }
        return false;
      }

      const snapshotSha256 = sha256Bytes(exported.snapshot);
      const cachedSample = this.findConfirmedHash(
        exported.branchId,
        exported.tick,
      );
      if (cachedSample !== null) {
        cachedSample.snapshotSha256 = snapshotSha256;
      }

      socket.send(
        this.deps.encodeClientHeartbeatFrame({
          branchId: exported.branchId,
          tick: exported.tick,
          matchStatus: this.deps.getMatchStatus(),
          hashes: exported.hashes,
          snapshotSha256,
        }),
      );

      socket.send(
        this.deps.encodeClientSnapshotUploadFrame({
          branchId: exported.branchId,
          tick: exported.tick,
          rootHash: exported.hashes.root,
          stateBlob: exported.snapshot,
        }),
      );
      this.lastUploadedSnapshotTick = exported.tick;
      return true;
    } catch (err: unknown) {
      failed = true;
      if (fromPeriodicSchedule) {
        return false;
      }
      throw err;
    } finally {
      this.uploadInFlight = false;
      const isEligibleUploader =
        this.deps.autoUploadSnapshots &&
        this.deps.getSlot() === this.deps.getUploaderSlot();
      if (!isEligibleUploader) {
        this.deferredSnapshotUploadRequested = false;
      }
      const highestVerified = this.deps.getHighestWsVerifiedTick();
      const canAdvanceBeyondDefer =
        !deferredByUnverifiedExport || highestVerified > verifiedAtStart;
      if (
        !failed &&
        isEligibleUploader &&
        canAdvanceBeyondDefer &&
        this.deferredSnapshotUploadRequested &&
        highestVerified > 0 &&
        highestVerified > this.lastUploadedSnapshotTick &&
        !this.deps.isAwaitingMismatchRehydration() &&
        this.deps.getActivePlayerSocket() !== null
      ) {
        this.deferredSnapshotUploadRequested = false;
        void this.executeSnapshotUpload(true);
      }
    }
  }

  public async sendSnapshotCorroborationHeartbeat(
    targetBranchId: number,
    targetTick: number,
  ): Promise<void> {
    if (
      this.deps.getActivePlayerSocket() === null ||
      this.deps.isAwaitingMismatchRehydration() ||
      (targetBranchId >>> 0) !== this.deps.getBranchId()
    ) {
      return;
    }
    const uTick = targetTick >>> 0;
    if (this.corroboratingTicks.has(uTick)) {
      return;
    }
    const existingSample = this.findConfirmedHash(this.deps.getBranchId(), uTick);
    if (existingSample?.snapshotSha256 !== undefined) {
      return;
    }
    this.corroboratingTicks.add(uTick);
    try {
      const exported = await this.deps.host.exportState({ targetTick: uTick });
      const socket = this.deps.getActivePlayerSocket();
      const currentBranchId = this.deps.getBranchId();
      if (
        socket === null ||
        this.deps.isAwaitingMismatchRehydration() ||
        (exported.branchId >>> 0) !== currentBranchId ||
        currentBranchId !== (targetBranchId >>> 0) ||
        (exported.tick >>> 0) !== uTick
      ) {
        return;
      }
      if (this.deps.isTickUnverifiedByGossip(uTick)) {
        return;
      }
      const snapshotSha256 = sha256Bytes(exported.snapshot);
      const sample = this.findConfirmedHash(currentBranchId, uTick);
      if (sample !== null) {
        sample.snapshotSha256 = snapshotSha256;
      }
      socket.send(
        this.deps.encodeClientHeartbeatFrame({
          branchId: currentBranchId,
          tick: uTick,
          matchStatus: this.deps.getMatchStatus(),
          hashes: exported.hashes,
          snapshotSha256,
        }),
      );
    } catch {
      // Ignore if session was superseded or disposed while historical export was in flight
    } finally {
      this.corroboratingTicks.delete(uTick);
    }
  }

  public getFrozenDesyncBugBundle(): ClientDiagnosticBugBundle<TSlotLabel> | null {
    return this.frozenDesyncBundle;
  }

  public async waitForFrozenDesyncBugBundle(): Promise<
    ClientDiagnosticBugBundle<TSlotLabel> | null
  > {
    if (this.frozenDesyncBundle !== null) {
      return this.frozenDesyncBundle;
    }
    if (this.frozenDesyncBundlePromise !== null) {
      return await this.frozenDesyncBundlePromise;
    }
    return null;
  }

  public clearFrozenDesyncBugBundle(): void {
    this.desyncAutoFreezeEpoch += 1;
    this.hasTriggeredDesyncAutoFreeze = false;
    this.frozenDesyncBundle = null;
    this.frozenDesyncBundlePromise = null;
  }

  public triggerDesyncAutoFreeze(
    alert: ServerDesyncAlertPayload<TSlotLabel>,
  ): void {
    const roomId = this.deps.getRoomId();
    if (
      !this.deps.autoFreezeDesyncBundle ||
      this.hasTriggeredDesyncAutoFreeze ||
      roomId === null
    ) {
      return;
    }
    this.hasTriggeredDesyncAutoFreeze = true;
    const captureEpoch = ++this.desyncAutoFreezeEpoch;

    const capturedSlot = this.deps.getSlot();
    const currentBranchId = this.deps.getBranchId();
    const matchedSample =
      this.findConfirmedHash(alert.branchId, alert.tick) ??
      (this.latestHashes !== null && this.latestHashes.branchId === currentBranchId
        ? this.latestHashes
        : null);
    const capturedBranchId =
      matchedSample !== null ? matchedSample.branchId : currentBranchId;
    const capturedTick =
      matchedSample !== null ? matchedSample.tick : this.deps.getAppliedTick();
    const capturedHashes =
      matchedSample !== null ? cloneStateDigest(matchedSample.hashes) : null;

    const capturePromise = captureFrozenDesyncBugBundle({
      roomId,
      baseOrigin: this.deps.baseOrigin,
      fetchFn: this.deps.fetchFn,
      parseRoomBugBundle: (raw) => this.deps.parseRoomBugBundle(raw),
      capturedSlot,
      capturedTick,
      capturedBranchId,
      capturedHashes,
      desyncAlert: alert,
    })
      .then((bundle) => {
        if (
          captureEpoch === this.desyncAutoFreezeEpoch &&
          this.hasTriggeredDesyncAutoFreeze &&
          this.frozenDesyncBundle === null
        ) {
          this.frozenDesyncBundle = bundle;
          if (!this.deps.isDisposed()) {
            this.deps.onDesyncBundleFrozen?.(bundle);
          }
          return bundle;
        }
        return null;
      })
      .catch(() => null);

    this.frozenDesyncBundlePromise = capturePromise;
  }

  private recordConfirmedHash(
    branchId: number,
    tick: number,
    hashes: StateDigest,
  ): void {
    const idx = (tick >>> 0) % CONFIRMED_HASH_RING_SIZE;
    this.confirmedHashRing[idx] = {
      branchId: branchId >>> 0,
      tick: tick >>> 0,
      hashes,
    };
  }
}
