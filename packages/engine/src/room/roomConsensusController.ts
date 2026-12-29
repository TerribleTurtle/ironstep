import { countMaskBits, sha256Bytes } from '../protocol/index.ts';
import type {
  DefaultDigestSlotLabel,
  DigestSubsystemName,
  RoomDesyncRecord,
} from '../protocol/index.ts';
import type { BaseSimConfig, StateDigest } from '../sim/types.ts';
import type { LockstepSnapshotHeaderView } from './hostPort.ts';
import {
  computePeerConsensusTarget,
  createSyntheticRootHashes,
  timingSafeEqualBytes,
} from './roomHelpers.ts';
import type { RoomPeerView, RoomStateView } from './roomPeerRegistry.ts';
import type {
  SnapshotVerificationRecord,
  UpsertSnapshotInput,
} from './roomSchema.ts';
import { consumeDualClockTokenBucket } from './roomSnapshotUploadManager.ts';
import type { RateTokenBucketState } from './roomSnapshotUploadManager.ts';

interface PeerHeartbeatReport<TMatchStatus extends number> {
  readonly hashes: StateDigest;
  readonly matchStatus: TMatchStatus;
  snapshotSha256?: Uint8Array | undefined;
}

const MAX_TRACKED_HEARTBEAT_TICKS = 64 as const;
const MAX_TRACKED_HEARTBEAT_TICKS_PER_SLOT = 12 as const;
const HEARTBEAT_BUCKET_CAPACITY = 8 as const;
const HEARTBEAT_REFILL_PER_MS = 3 / 1000;
const HEARTBEAT_REFILL_PER_TICK = 0.05;

export type RoomConsensusPeerView<TPeer = unknown> = Pick<
  RoomPeerView<TPeer>,
  'getConnectedPlayerCount' | 'findOpenPeerBySlot'
>;

export interface RoomConsensusAdapterView<
  TConfig extends BaseSimConfig,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> {
  readonly activeMatchStatus: TMatchStatus;
  readonly protocol: {
    findFirstDivergingSubsystem(
      a: StateDigest,
      b: StateDigest,
    ): {
      readonly name: DigestSubsystemName<TSlotLabel>;
      readonly hashA: number;
      readonly hashB: number;
    } | null;
  };
  getPlayerCount(config: TConfig): number;
  inspectSnapshotHeader(
    stateBlob: Uint8Array,
    simVersion: string,
  ): LockstepSnapshotHeaderView<TConfig>;
  configsEqual(a: TConfig, b: TConfig): boolean;
}

export interface RoomConsensusStoreView {
  readSnapshotVerification(
    branchId: number,
    tick: number,
  ): SnapshotVerificationRecord | null;
}

export interface RoomConsensusControllerDeps<
  TConfig extends BaseSimConfig,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TPeer extends object = object,
> {
  readonly state: RoomStateView<TConfig>;
  readonly peers: RoomConsensusPeerView<TPeer>;
  readonly adapter: RoomConsensusAdapterView<TConfig, TSlotLabel, TMatchStatus>;
  readonly store: RoomConsensusStoreView;
}

export type ConsensusOutcome<
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> =
  | {
      readonly kind: 'desync';
      readonly desyncRecord: RoomDesyncRecord<TSlotLabel>;
      readonly hashA: number;
      readonly hashB: number;
      readonly rejectReason?: string;
    }
  | {
      readonly kind: 'reject_unverified_snapshot';
      readonly tick: number;
      readonly uploaderSlot: number;
      readonly rejectedBySlot: number;
    }
  | {
      readonly kind: 'snapshot_verification_updated';
      readonly tick: number;
      readonly voterMask: number;
      readonly verified: number;
      readonly matchEnded?: {
        readonly actorSlot: number;
        readonly reportedStatus: TMatchStatus;
      };
    }
  | {
      readonly kind: 'match_ended';
      readonly actorSlot: number;
      readonly reportedStatus: TMatchStatus;
    }
  | {
      readonly kind: 'snapshot_accepted';
      readonly upsert: UpsertSnapshotInput;
      readonly requestHashCheck: boolean;
    }
  | {
      readonly kind: 'snapshot_rejected';
      readonly reason: string;
      readonly deleteUnverifiedAtTick?: number;
    };

/**
 * Pure value-return consensus evaluator for peer heartbeats, `sha256(stateBlob)`
 * snapshot corroboration, match-end quorum, and desync detection.
 *
 * Performs zero SQLite mutations and zero network sends (`null` on normal
 * agreeing heartbeats for `0` hot-path allocations), leaving `LockstepRoomCore`
 * as the sole SQLite, room-state, and broadcast mutator.
 */
export class RoomConsensusController<
  TConfig extends BaseSimConfig,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TPeer extends object = object,
> {
  private readonly deps: RoomConsensusControllerDeps<
    TConfig,
    TSlotLabel,
    TMatchStatus,
    TPeer
  >;
  private readonly heartbeatBucketsBySlot = new Map<
    number,
    RateTokenBucketState
  >();
  private readonly heartbeatTicksBySlot = new Map<number, number[]>();
  private readonly tickHeartbeats = new Map<
    number,
    Map<number, PeerHeartbeatReport<TMatchStatus>>
  >();
  private activeDesync: RoomDesyncRecord<TSlotLabel> | null = null;

  public constructor(
    deps: RoomConsensusControllerDeps<TConfig, TSlotLabel, TMatchStatus, TPeer>,
  ) {
    this.deps = deps;
  }

  public getActiveDesync(): RoomDesyncRecord<TSlotLabel> | null {
    return this.activeDesync;
  }

  public setActiveDesync(desync: RoomDesyncRecord<TSlotLabel> | null): void {
    this.activeDesync = desync;
  }

  public clearOnConfigUpdate(): void {
    this.tickHeartbeats.clear();
    this.heartbeatTicksBySlot.clear();
    this.heartbeatBucketsBySlot.clear();
  }

  public resetForNewBranch(): void {
    this.activeDesync = null;
    this.clearOnConfigUpdate();
  }

  public consumeHeartbeatQuota(slot: number): boolean {
    const existing = this.heartbeatBucketsBySlot.get(slot);
    const { bucket, allowed } = consumeDualClockTokenBucket(
      existing,
      this.deps.state.nowMs(),
      this.deps.state.currentTick,
      HEARTBEAT_BUCKET_CAPACITY,
      HEARTBEAT_REFILL_PER_MS,
      HEARTBEAT_REFILL_PER_TICK,
    );
    if (existing === undefined) {
      this.heartbeatBucketsBySlot.set(slot, bucket);
    }
    return allowed;
  }

  public evaluatePeerHeartbeat(
    slot: number,
    tick: number,
    hashes: StateDigest,
    reportedStatus: TMatchStatus,
    snapshotSha256?: Uint8Array,
  ): ConsensusOutcome<TSlotLabel, TMatchStatus> | null {
    const { state, peers, adapter, store } = this.deps;
    const branchId = state.branchId;
    let slotTicks = this.heartbeatTicksBySlot.get(slot);
    if (slotTicks === undefined) {
      slotTicks = [];
      this.heartbeatTicksBySlot.set(slot, slotTicks);
    }

    let reportsAtTick = this.tickHeartbeats.get(tick);
    const snapRow = store.readSnapshotVerification(branchId, tick);
    let canPersistSlotReport = slotTicks.includes(tick);

    if (!canPersistSlotReport) {
      if (slotTicks.length < MAX_TRACKED_HEARTBEAT_TICKS_PER_SLOT) {
        canPersistSlotReport = true;
      } else {
        let lowestIdx = 0;
        for (let i = 1; i < slotTicks.length; i++) {
          if (
            (slotTicks[i] ?? 0xffffffff) <
            (slotTicks[lowestIdx] ?? 0xffffffff)
          ) {
            lowestIdx = i;
          }
        }
        const lowestSlotTick = slotTicks[lowestIdx] ?? 0xffffffff;
        if (tick > lowestSlotTick) {
          slotTicks.splice(lowestIdx, 1);
          const oldMap = this.tickHeartbeats.get(lowestSlotTick);
          if (oldMap !== undefined) {
            oldMap.delete(slot);
            if (oldMap.size === 0) {
              this.tickHeartbeats.delete(lowestSlotTick);
            }
          }
          canPersistSlotReport = true;
        } else if (reportsAtTick === undefined && snapRow === null) {
          return null;
        }
      }
    }

    if (reportsAtTick === undefined && canPersistSlotReport) {
      if (this.tickHeartbeats.size >= MAX_TRACKED_HEARTBEAT_TICKS) {
        let lowestTick = 0xffffffff;
        for (const existingTick of this.tickHeartbeats.keys()) {
          if (existingTick < lowestTick) {
            lowestTick = existingTick;
          }
        }
        if (tick <= lowestTick) {
          if (snapRow === null) {
            return null;
          }
          canPersistSlotReport = false;
        } else {
          const evictedMap = this.tickHeartbeats.get(lowestTick);
          if (evictedMap !== undefined) {
            for (const evictedSlot of evictedMap.keys()) {
              const list = this.heartbeatTicksBySlot.get(evictedSlot);
              if (list !== undefined) {
                const idx = list.indexOf(lowestTick);
                if (idx !== -1) list.splice(idx, 1);
              }
            }
          }
          this.tickHeartbeats.delete(lowestTick);
        }
      }
      if (canPersistSlotReport) {
        reportsAtTick = new Map<number, PeerHeartbeatReport<TMatchStatus>>();
        this.tickHeartbeats.set(tick, reportsAtTick);
      }
    }
    if (canPersistSlotReport && !slotTicks.includes(tick)) {
      slotTicks.push(tick);
    }

    const existingForSlot = reportsAtTick?.get(slot);
    if (existingForSlot !== undefined) {
      if (
        adapter.protocol.findFirstDivergingSubsystem(
          existingForSlot.hashes,
          hashes,
        ) !== null
      ) {
        return null;
      }
      if (
        existingForSlot.snapshotSha256 !== undefined &&
        snapshotSha256 !== undefined &&
        !timingSafeEqualBytes(existingForSlot.snapshotSha256, snapshotSha256)
      ) {
        return null;
      }
    }

    if (reportsAtTick !== undefined) {
      for (const [otherSlot, otherReport] of reportsAtTick.entries()) {
        if (otherSlot === slot) continue;
        const diff = adapter.protocol.findFirstDivergingSubsystem(
          otherReport.hashes,
          hashes,
        );
        if (diff !== null) {
          return this.latchDesync(
            tick,
            otherSlot,
            slot,
            diff.name,
            otherReport.hashes,
            hashes,
            diff.hashA,
            diff.hashB,
          );
        }
        if (
          snapshotSha256 !== undefined &&
          otherReport.snapshotSha256 !== undefined &&
          !timingSafeEqualBytes(otherReport.snapshotSha256, snapshotSha256)
        ) {
          return this.latchDesync(
            tick,
            otherSlot,
            slot,
            'root',
            otherReport.hashes,
            hashes,
            otherReport.hashes.root >>> 0,
            hashes.root >>> 0,
          );
        }
      }
    }

    const resolvedSnapSha = snapshotSha256 ?? existingForSlot?.snapshotSha256;
    let verificationUpdate: {
      readonly voterMask: number;
      readonly verified: number;
    } | null = null;

    if (snapRow !== null) {
      const snapRoot = snapRow.rootHash;
      const peerRoot = hashes.root >>> 0;
      if (snapRoot !== peerRoot) {
        const uploaderRep = reportsAtTick?.get(snapRow.uploaderSlot);
        if (uploaderRep !== undefined) {
          const diff = adapter.protocol.findFirstDivergingSubsystem(
            uploaderRep.hashes,
            hashes,
          );
          if (diff !== null) {
            return this.latchDesync(
              tick,
              snapRow.uploaderSlot,
              slot,
              diff.name,
              uploaderRep.hashes,
              hashes,
              diff.hashA,
              diff.hashB,
            );
          }
        }
        return this.latchDesync(
          tick,
          snapRow.uploaderSlot,
          slot,
          'root',
          createSyntheticRootHashes(snapRoot),
          hashes,
          snapRoot,
          peerRoot,
        );
      }

      if (resolvedSnapSha !== undefined) {
        if (!timingSafeEqualBytes(snapRow.blobSha256, resolvedSnapSha)) {
          if (canPersistSlotReport && reportsAtTick !== undefined) {
            reportsAtTick.set(slot, {
              hashes,
              matchStatus: reportedStatus,
              snapshotSha256: resolvedSnapSha,
            });
          }
          if (snapRow.verified === 0) {
            return {
              kind: 'reject_unverified_snapshot',
              tick,
              uploaderSlot: snapRow.uploaderSlot,
              rejectedBySlot: slot,
            };
          }
          return null;
        }

        const nextMask = snapRow.voterMask | (1 << (slot - 1));
        const neededVotes = this.getSnapshotConsensusTarget();
        const nextVerified =
          snapRow.verified !== 0 || countMaskBits(nextMask) >= neededVotes
            ? 1
            : 0;
        if (nextMask !== snapRow.voterMask || nextVerified !== snapRow.verified) {
          verificationUpdate = { voterMask: nextMask, verified: nextVerified };
        }
      }
    }

    if (reportsAtTick === undefined) {
      if (verificationUpdate !== null) {
        return {
          kind: 'snapshot_verification_updated',
          tick,
          voterMask: verificationUpdate.voterMask,
          verified: verificationUpdate.verified,
        };
      }
      return null;
    }

    if (canPersistSlotReport) {
      reportsAtTick.set(slot, {
        hashes,
        matchStatus: reportedStatus,
        ...(resolvedSnapSha !== undefined
          ? { snapshotSha256: resolvedSnapSha }
          : {}),
      });
    }

    let matchEndedConsensus = false;
    if (
      reportedStatus !== adapter.activeMatchStatus &&
      !state.endedMatchContinueEnabled &&
      this.activeDesync === null
    ) {
      const needed = computePeerConsensusTarget(peers.getConnectedPlayerCount());
      let agreeing = 0;
      for (const [, rep] of reportsAtTick.entries()) {
        if (
          rep.matchStatus === reportedStatus &&
          (rep.hashes.root >>> 0) === (hashes.root >>> 0)
        ) {
          agreeing++;
        }
      }
      if (agreeing >= needed) {
        matchEndedConsensus = true;
      }
    }

    if (verificationUpdate !== null) {
      return {
        kind: 'snapshot_verification_updated',
        tick,
        voterMask: verificationUpdate.voterMask,
        verified: verificationUpdate.verified,
        ...(matchEndedConsensus
          ? { matchEnded: { actorSlot: slot, reportedStatus } }
          : {}),
      };
    }

    if (matchEndedConsensus) {
      return {
        kind: 'match_ended',
        actorSlot: slot,
        reportedStatus,
      };
    }

    return null;
  }

  public evaluateSnapshotUpload(
    uploaderSlot: number,
    branchId: number,
    tick: number,
    rootHash: number,
    stateBlob: Uint8Array,
  ): ConsensusOutcome<TSlotLabel, TMatchStatus> {
    const { state, peers, adapter, store } = this.deps;
    const roomBranchId = state.branchId;
    if ((branchId >>> 0) !== roomBranchId) {
      return { kind: 'snapshot_rejected', reason: 'stale_branch' };
    }
    const targetTick = tick >>> 0;

    let header: LockstepSnapshotHeaderView<TConfig>;
    try {
      header = adapter.inspectSnapshotHeader(stateBlob, state.simVersion);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        kind: 'snapshot_rejected',
        reason: `Snapshot header rejected: ${msg}`,
      };
    }

    const roomSeed = state.seed;
    if ((header.seed >>> 0) !== roomSeed) {
      return {
        kind: 'snapshot_rejected',
        reason: `Snapshot seed (${header.seed}) does not match room seed (${roomSeed})`,
      };
    }
    if ((header.tick >>> 0) !== targetTick) {
      return {
        kind: 'snapshot_rejected',
        reason: `Snapshot header tick (${header.tick}) does not match upload tick (${targetTick})`,
      };
    }
    if (!adapter.configsEqual(header.config, state.roomConfig)) {
      return {
        kind: 'snapshot_rejected',
        reason: 'Snapshot config does not match room_meta config_blob',
      };
    }

    const existingSnap = store.readSnapshotVerification(
      roomBranchId,
      targetTick,
    );
    if (existingSnap !== null) {
      if (existingSnap.verified !== 0) {
        return {
          kind: 'snapshot_rejected',
          reason: `Snapshot at tick ${targetTick} is already verified`,
        };
      }
      if (
        existingSnap.uploaderSlot === uploaderSlot ||
        peers.findOpenPeerBySlot(existingSnap.uploaderSlot) !== null
      ) {
        return {
          kind: 'snapshot_rejected',
          reason: `Snapshot at tick ${targetTick} is already pending verification`,
        };
      }
    }

    const blobSha256 = sha256Bytes(stateBlob);
    let voterMask = 1 << (uploaderSlot - 1);
    const reportsAtTick = this.tickHeartbeats.get(targetTick);
    if (reportsAtTick !== undefined) {
      for (const [peerSlot, rep] of reportsAtTick.entries()) {
        if ((rep.hashes.root >>> 0) !== (rootHash >>> 0)) {
          const conflictReason = `Snapshot rootHash 0x${(rootHash >>> 0).toString(16)} conflicts with peer slot ${peerSlot} heartbeat`;
          if (peerSlot !== uploaderSlot) {
            return this.latchDesync(
              targetTick,
              peerSlot,
              uploaderSlot,
              'root',
              rep.hashes,
              createSyntheticRootHashes(rootHash),
              rep.hashes.root >>> 0,
              rootHash >>> 0,
              conflictReason,
            );
          }
          return {
            kind: 'snapshot_rejected',
            reason: conflictReason,
          };
        }
        if (rep.snapshotSha256 !== undefined) {
          if (!timingSafeEqualBytes(rep.snapshotSha256, blobSha256)) {
            return {
              kind: 'snapshot_rejected',
              reason: `Snapshot stateBlob SHA-256 conflicts with peer slot ${peerSlot} heartbeat`,
              deleteUnverifiedAtTick: targetTick,
            };
          }
          voterMask |= 1 << (peerSlot - 1);
        }
      }
      const uploaderRep = reportsAtTick.get(uploaderSlot);
      if (uploaderRep !== undefined && uploaderRep.snapshotSha256 === undefined) {
        uploaderRep.snapshotSha256 = blobSha256;
      }
    }

    const neededVotes = this.getSnapshotConsensusTarget();
    const verified = countMaskBits(voterMask) >= neededVotes ? 1 : 0;

    return {
      kind: 'snapshot_accepted',
      upsert: {
        tick: targetTick,
        branchId: roomBranchId,
        uploaderSlot,
        voterMask,
        verified,
        rootHash: rootHash >>> 0,
        blobSha256,
        stateBlob,
      },
      requestHashCheck: verified === 0,
    };
  }

  private getSnapshotConsensusTarget(): number {
    return this.deps.adapter.getPlayerCount(this.deps.state.roomConfig) <= 1
      ? 1
      : 2;
  }

  private latchDesync(
    tick: number,
    slotA: number,
    slotB: number,
    subsystem: DigestSubsystemName<TSlotLabel>,
    hashesA: StateDigest,
    hashesB: StateDigest,
    hashA: number,
    hashB: number,
    rejectReason?: string,
  ): ConsensusOutcome<TSlotLabel, TMatchStatus> {
    const desyncRecord: RoomDesyncRecord<TSlotLabel> = {
      branchId: this.deps.state.branchId,
      tick,
      slotA,
      slotB,
      subsystem,
      hashesA,
      hashesB,
    };
    this.activeDesync = desyncRecord;
    return {
      kind: 'desync',
      desyncRecord,
      hashA,
      hashB,
      ...(rejectReason !== undefined ? { rejectReason } : {}),
    };
  }
}
