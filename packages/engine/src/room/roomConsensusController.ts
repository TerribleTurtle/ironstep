import {
  NET_TUNING,
  WS_ERR_INVALID_SNAPSHOT,
  countMaskBits,
  lz4DecompressBlock,
  sha256Bytes,
} from '../protocol/index.ts';
import type {
  ClientSnapshotUploadChunkPayload,
  DefaultDigestSlotLabel,
  DigestSubsystemName,
  RoomDesyncRecord,
  SnapshotCompression,
} from '../protocol/index.ts';
import type { BaseSimConfig, StateDigest } from '../sim/types.ts';
import type {
  LockstepSnapshotHeaderView,
  UploadSnapshotRpcResult,
} from './hostPort.ts';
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

interface PeerHeartbeatReport<TMatchStatus extends number> {
  readonly hashes: StateDigest;
  readonly matchStatus: TMatchStatus;
  snapshotSha256?: Uint8Array | undefined;
}

interface RateTokenBucketState {
  tokens: number;
  lastMs: number;
  lastTick: number;
}

interface PendingChunkedSnapshotUpload {
  readonly uploaderSlot: number;
  readonly branchId: number;
  readonly tick: number;
  readonly rootHash: number;
  readonly compression: SnapshotCompression;
  readonly totalRawBytes: number;
  readonly totalWireBytes: number;
  readonly chunkCount: number;
  nextChunkIndex: number;
  receivedBytes: number;
  readonly wireBuffer: Uint8Array;
}

export interface SnapshotChunkAcceptResult extends UploadSnapshotRpcResult {
  readonly completed: boolean;
}

const MAX_TRACKED_HEARTBEAT_TICKS = 64 as const;
const MAX_TRACKED_HEARTBEAT_TICKS_PER_SLOT = 12 as const;
const HEARTBEAT_BUCKET_CAPACITY = 8 as const;
const HEARTBEAT_REFILL_PER_MS = 3 / 1000;
const HEARTBEAT_REFILL_PER_TICK = 0.05;
const SNAPSHOT_UPLOAD_BUCKET_CAPACITY = 4 as const;
const SNAPSHOT_UPLOAD_REFILL_PER_MS = 1 / 1000;

export interface RoomConsensusAdapterView<
  TConfig extends BaseSimConfig,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
> {
  readonly activeMatchStatus: TMatchStatus;
  readonly protocol: {
    encodeServerErrorFrame(errorCode: number, message: string): Uint8Array;
    encodeServerHashCheckFrame(branchId: number, tick: number): Uint8Array;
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
  deleteSnapshotAtTick(tick: number): void;
  updateSnapshotVerification(
    tick: number,
    voterMask: number,
    verified: number,
  ): void;
}

export interface RoomConsensusControllerDeps<
  TConfig extends BaseSimConfig,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TPeer extends object = object,
> {
  readonly state: RoomStateView<TConfig>;
  readonly peers: RoomPeerView<TPeer>;
  readonly adapter: RoomConsensusAdapterView<TConfig, TSlotLabel, TMatchStatus>;
  readonly store: RoomConsensusStoreView;
  readonly maxSnapshotBytes: number;
  readonly resolveRoomTickHz: () => number;
  readonly commitSnapshotUpsert: (input: UpsertSnapshotInput) => void;
  readonly commitDesyncHalt: (
    desyncRecord: RoomDesyncRecord<TSlotLabel>,
    hashA: number,
    hashB: number,
  ) => void;
  readonly commitMatchEndedConsensus: (
    actorSlot: number,
    reportedStatus: TMatchStatus,
  ) => void;
}

/**
 * Internal consensus coordinator extracted from `LockstepRoomCore`.
 * Keeps peer heartbeat digests, `sha256(stateBlob)` snapshot verification,
 * rate-limit buckets, match-end consensus, and desync halt coupled together
 * while delegating atomic `transactionSync()` writes back to `LockstepRoomCore`.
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
  private snapshotUploadBucket: RateTokenBucketState | null = null;
  private readonly tickHeartbeats = new Map<
    number,
    Map<number, PeerHeartbeatReport<TMatchStatus>>
  >();
  private activeDesync: RoomDesyncRecord<TSlotLabel> | null = null;
  private pendingChunkUpload: PendingChunkedSnapshotUpload | null = null;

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

  public clearPendingChunkUpload(forSlot?: number): void {
    if (
      forSlot === undefined ||
      this.pendingChunkUpload?.uploaderSlot === forSlot
    ) {
      this.pendingChunkUpload = null;
    }
  }

  public clearOnConfigUpdate(): void {
    this.tickHeartbeats.clear();
    this.heartbeatTicksBySlot.clear();
    this.heartbeatBucketsBySlot.clear();
    this.snapshotUploadBucket = null;
    this.pendingChunkUpload = null;
  }

  public resetForNewBranch(): void {
    this.activeDesync = null;
    this.tickHeartbeats.clear();
    this.heartbeatTicksBySlot.clear();
    this.heartbeatBucketsBySlot.clear();
    this.snapshotUploadBucket = null;
    this.pendingChunkUpload = null;
  }

  public consumeHeartbeatQuota(slot: number): boolean {
    const now = this.deps.state.nowMs();
    const tick = this.deps.state.currentTick;
    let bucket = this.heartbeatBucketsBySlot.get(slot);
    if (bucket === undefined) {
      bucket = {
        tokens: HEARTBEAT_BUCKET_CAPACITY - 1,
        lastMs: now,
        lastTick: tick,
      };
      this.heartbeatBucketsBySlot.set(slot, bucket);
      return true;
    }
    const elapsedMs = Math.max(0, now - bucket.lastMs);
    const elapsedTicks = Math.max(0, tick - bucket.lastTick);
    if (elapsedMs > 0 || elapsedTicks > 0) {
      const refill = Math.max(
        elapsedMs * HEARTBEAT_REFILL_PER_MS,
        elapsedTicks * HEARTBEAT_REFILL_PER_TICK,
      );
      bucket.tokens = Math.min(HEARTBEAT_BUCKET_CAPACITY, bucket.tokens + refill);
      bucket.lastMs = now;
      bucket.lastTick = tick;
    }
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  public consumeSnapshotUploadQuota(): boolean {
    const now = this.deps.state.nowMs();
    const tick = this.deps.state.currentTick;
    const tickRefillRate = 1 / Math.max(1, this.deps.resolveRoomTickHz());
    const bucket = this.snapshotUploadBucket;
    if (bucket === null) {
      this.snapshotUploadBucket = {
        tokens: SNAPSHOT_UPLOAD_BUCKET_CAPACITY - 1,
        lastMs: now,
        lastTick: tick,
      };
      return true;
    }
    const elapsedMs = Math.max(0, now - bucket.lastMs);
    const elapsedTicks = Math.max(0, tick - bucket.lastTick);
    if (elapsedMs > 0 || elapsedTicks > 0) {
      const refill = Math.max(
        elapsedMs * SNAPSHOT_UPLOAD_REFILL_PER_MS,
        elapsedTicks * tickRefillRate,
      );
      bucket.tokens = Math.min(
        SNAPSHOT_UPLOAD_BUCKET_CAPACITY,
        bucket.tokens + refill,
      );
      bucket.lastMs = now;
      bucket.lastTick = tick;
    }
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  public handlePeerHeartbeatSync(
    slot: number,
    tick: number,
    hashes: StateDigest,
    reportedStatus: TMatchStatus,
    snapshotSha256?: Uint8Array,
  ): void {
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
          // Older solo heartbeat beyond this slot's 12-tick window with no teammate digest or snapshot to cross-check
          return;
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
            return;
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
        return;
      }
      if (
        existingForSlot.snapshotSha256 !== undefined &&
        snapshotSha256 !== undefined &&
        !timingSafeEqualBytes(existingForSlot.snapshotSha256, snapshotSha256)
      ) {
        return;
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
          this.recordDesyncAndHaltSync(
            tick,
            otherSlot,
            slot,
            diff.name,
            otherReport.hashes,
            hashes,
            diff.hashA,
            diff.hashB,
          );
          return;
        }
        if (
          snapshotSha256 !== undefined &&
          otherReport.snapshotSha256 !== undefined &&
          !timingSafeEqualBytes(otherReport.snapshotSha256, snapshotSha256)
        ) {
          this.recordDesyncAndHaltSync(
            tick,
            otherSlot,
            slot,
            'root',
            otherReport.hashes,
            hashes,
            otherReport.hashes.root >>> 0,
            hashes.root >>> 0,
          );
          return;
        }
      }
    }

    const resolvedSnapSha = snapshotSha256 ?? existingForSlot?.snapshotSha256;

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
            this.recordDesyncAndHaltSync(
              tick,
              snapRow.uploaderSlot,
              slot,
              diff.name,
              uploaderRep.hashes,
              hashes,
              diff.hashA,
              diff.hashB,
            );
            return;
          }
        }
        this.recordDesyncAndHaltSync(
          tick,
          snapRow.uploaderSlot,
          slot,
          'root',
          createSyntheticRootHashes(snapRoot),
          hashes,
          snapRoot,
          peerRoot,
        );
        return;
      }

      if (resolvedSnapSha !== undefined) {
        if (!timingSafeEqualBytes(snapRow.blobSha256, resolvedSnapSha)) {
          if (snapRow.verified === 0) {
            store.deleteSnapshotAtTick(tick);
            const uploaderPeer = peers.findOpenPeerBySlot(snapRow.uploaderSlot);
            if (uploaderPeer !== null) {
              peers.sendBinary(
                uploaderPeer,
                adapter.protocol.encodeServerErrorFrame(
                  WS_ERR_INVALID_SNAPSHOT,
                  `Snapshot stateBlob SHA-256 rejected by peer slot ${slot}`,
                ),
                'reliable',
              );
            }
          }
          if (canPersistSlotReport && reportsAtTick !== undefined) {
            reportsAtTick.set(slot, {
              hashes,
              matchStatus: reportedStatus,
              snapshotSha256: resolvedSnapSha,
            });
          }
          return;
        }

        const nextMask = snapRow.voterMask | (1 << (slot - 1));
        const neededVotes = this.getSnapshotConsensusTarget();
        const nextVerified =
          snapRow.verified !== 0 || countMaskBits(nextMask) >= neededVotes
            ? 1
            : 0;
        if (nextMask !== snapRow.voterMask || nextVerified !== snapRow.verified) {
          store.updateSnapshotVerification(tick, nextMask, nextVerified);
        }
      }
    }

    if (reportsAtTick === undefined) {
      return;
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
        this.deps.commitMatchEndedConsensus(slot, reportedStatus);
      }
    }
  }

  public preflightSnapshotUploadHeader(
    uploaderSlot: number,
    branchId: number,
    tick: number,
  ): UploadSnapshotRpcResult {
    const { state, peers } = this.deps;
    if ((branchId >>> 0) !== state.branchId) {
      return { accepted: false, reason: 'stale_branch' };
    }
    if (this.activeDesync !== null) {
      return { accepted: false, reason: 'Room is halted due to active desync' };
    }
    const designated = peers.getDesignatedUploaderSlot();
    if (designated !== 0 && uploaderSlot !== designated) {
      return {
        accepted: false,
        reason: `Only designated uploader slot #${designated} may upload snapshots (got slot #${uploaderSlot})`,
      };
    }
    const targetTick = tick >>> 0;
    const currentTick = state.currentTick;
    if (targetTick > currentTick) {
      return {
        accepted: false,
        reason: `Snapshot tick (${targetTick}) exceeds room currentTick (${currentTick})`,
      };
    }
    if (!this.consumeSnapshotUploadQuota()) {
      return {
        accepted: false,
        reason: 'Snapshot upload rate limit exceeded',
      };
    }
    return { accepted: true };
  }

  public preflightSnapshotUploadChunkHeader(
    uploaderSlot: number,
    branchId: number,
    tick: number,
    totalRawBytes: number,
    totalWireBytes: number,
    chunkIndex: number,
    chunkCount: number,
  ): UploadSnapshotRpcResult {
    const { state, peers, maxSnapshotBytes } = this.deps;
    const roomBranchId = state.branchId;
    if ((branchId >>> 0) !== roomBranchId) {
      return { accepted: false, reason: 'stale_branch' };
    }
    if (this.activeDesync !== null) {
      return { accepted: false, reason: 'Room is halted due to active desync' };
    }
    const designated = peers.getDesignatedUploaderSlot();
    if (designated !== 0 && uploaderSlot !== designated) {
      return {
        accepted: false,
        reason: `Only designated uploader slot #${designated} may upload snapshots (got slot #${uploaderSlot})`,
      };
    }
    const targetTick = tick >>> 0;
    const currentTick = state.currentTick;
    if (targetTick > currentTick) {
      return {
        accepted: false,
        reason: `Snapshot tick (${targetTick}) exceeds room currentTick (${currentTick})`,
      };
    }
    if (totalRawBytes === 0 || totalRawBytes > maxSnapshotBytes) {
      return {
        accepted: false,
        reason: `Chunked snapshot totalRawBytes (${totalRawBytes}) exceeds maxSnapshotBytes (${maxSnapshotBytes})`,
      };
    }
    if (totalWireBytes === 0 || totalWireBytes > maxSnapshotBytes) {
      return {
        accepted: false,
        reason: `Chunked snapshot totalWireBytes (${totalWireBytes}) exceeds maxSnapshotBytes (${maxSnapshotBytes})`,
      };
    }
    if (
      chunkCount === 0 ||
      chunkCount > NET_TUNING.maxSnapshotUploadChunks ||
      chunkIndex >= chunkCount
    ) {
      return {
        accepted: false,
        reason: `Invalid chunked snapshot index/count (${chunkIndex}/${chunkCount})`,
      };
    }
    if (chunkIndex === 0) {
      if (!this.consumeSnapshotUploadQuota()) {
        return {
          accepted: false,
          reason: 'Snapshot upload rate limit exceeded',
        };
      }
      return { accepted: true };
    }
    const pending = this.pendingChunkUpload;
    if (
      pending === null ||
      pending.uploaderSlot !== uploaderSlot ||
      pending.branchId !== roomBranchId ||
      pending.tick !== targetTick ||
      pending.totalRawBytes !== totalRawBytes ||
      pending.totalWireBytes !== totalWireBytes ||
      pending.chunkCount !== chunkCount ||
      pending.nextChunkIndex !== chunkIndex
    ) {
      return {
        accepted: false,
        reason: `Unexpected snapshot upload chunk #${chunkIndex} for tick ${targetTick}`,
      };
    }
    return { accepted: true };
  }

  public acceptPeerSnapshotChunkSync(
    uploaderSlot: number,
    chunk: ClientSnapshotUploadChunkPayload,
    quotaAlreadyConsumed = false,
  ): SnapshotChunkAcceptResult {
    const { state, peers, maxSnapshotBytes } = this.deps;
    const roomBranchId = state.branchId;
    const targetBranch = chunk.branchId >>> 0;
    const targetTick = chunk.tick >>> 0;
    if (targetBranch !== roomBranchId) {
      return { accepted: false, completed: false, reason: 'stale_branch' };
    }
    if (this.activeDesync !== null) {
      this.pendingChunkUpload = null;
      return {
        accepted: false,
        completed: false,
        reason: 'Room is halted due to active desync',
      };
    }
    const designated = peers.getDesignatedUploaderSlot();
    if (designated !== 0 && uploaderSlot !== designated) {
      return {
        accepted: false,
        completed: false,
        reason: `Only designated uploader slot #${designated} may upload snapshots (got slot #${uploaderSlot})`,
      };
    }
    if (targetTick > state.currentTick) {
      return {
        accepted: false,
        completed: false,
        reason: `Snapshot tick (${targetTick}) exceeds room currentTick (${state.currentTick})`,
      };
    }
    if (
      chunk.totalRawBytes === 0 ||
      chunk.totalRawBytes > maxSnapshotBytes ||
      chunk.totalWireBytes === 0 ||
      chunk.totalWireBytes > maxSnapshotBytes
    ) {
      this.pendingChunkUpload = null;
      return {
        accepted: false,
        completed: false,
        reason: `Chunked snapshot byteLength (${chunk.totalRawBytes}) exceeds maxSnapshotBytes (${maxSnapshotBytes})`,
      };
    }

    let pending: PendingChunkedSnapshotUpload;
    if (chunk.chunkIndex === 0) {
      if (!quotaAlreadyConsumed && !this.consumeSnapshotUploadQuota()) {
        return {
          accepted: false,
          completed: false,
          reason: 'Snapshot upload rate limit exceeded',
        };
      }
      if (chunk.chunkData.byteLength > chunk.totalWireBytes) {
        this.pendingChunkUpload = null;
        return {
          accepted: false,
          completed: false,
          reason: 'Chunk payload exceeds declared totalWireBytes',
        };
      }
      const wireBuffer = new Uint8Array(chunk.totalWireBytes);
      wireBuffer.set(chunk.chunkData, 0);
      pending = {
        uploaderSlot,
        branchId: targetBranch,
        tick: targetTick,
        rootHash: chunk.rootHash >>> 0,
        compression: chunk.compression,
        totalRawBytes: chunk.totalRawBytes,
        totalWireBytes: chunk.totalWireBytes,
        chunkCount: chunk.chunkCount,
        nextChunkIndex: 1,
        receivedBytes: chunk.chunkData.byteLength,
        wireBuffer,
      };
      this.pendingChunkUpload = pending;
    } else {
      const active = this.pendingChunkUpload;
      if (
        active === null ||
        active.uploaderSlot !== uploaderSlot ||
        active.branchId !== targetBranch ||
        active.tick !== targetTick ||
        active.rootHash !== (chunk.rootHash >>> 0) ||
        active.compression !== chunk.compression ||
        active.totalRawBytes !== chunk.totalRawBytes ||
        active.totalWireBytes !== chunk.totalWireBytes ||
        active.chunkCount !== chunk.chunkCount ||
        active.nextChunkIndex !== chunk.chunkIndex
      ) {
        this.pendingChunkUpload = null;
        return {
          accepted: false,
          completed: false,
          reason: `Out-of-order or mismatched snapshot chunk #${chunk.chunkIndex}`,
        };
      }
      if (
        active.receivedBytes + chunk.chunkData.byteLength >
        active.totalWireBytes
      ) {
        this.pendingChunkUpload = null;
        return {
          accepted: false,
          completed: false,
          reason: 'Assembled snapshot chunks exceed declared totalWireBytes',
        };
      }
      active.wireBuffer.set(chunk.chunkData, active.receivedBytes);
      active.receivedBytes += chunk.chunkData.byteLength;
      active.nextChunkIndex += 1;
      pending = active;
    }

    if (pending.nextChunkIndex < pending.chunkCount) {
      return { accepted: true, completed: false };
    }

    this.pendingChunkUpload = null;
    if (pending.receivedBytes !== pending.totalWireBytes) {
      return {
        accepted: false,
        completed: false,
        reason: `Assembled snapshot wire bytes (${pending.receivedBytes}) != declared totalWireBytes (${pending.totalWireBytes})`,
      };
    }

    let rawStateBlob: Uint8Array;
    if (pending.compression === 'lz4') {
      try {
        rawStateBlob = lz4DecompressBlock(
          pending.wireBuffer,
          pending.totalRawBytes,
          maxSnapshotBytes,
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          accepted: false,
          completed: false,
          reason: `Failed to decompress chunked LZ4 snapshot: ${msg}`,
        };
      }
    } else {
      rawStateBlob = pending.wireBuffer;
    }

    const res = this.acceptPeerSnapshotSync(
      uploaderSlot,
      pending.branchId,
      pending.tick,
      pending.rootHash,
      rawStateBlob,
      true,
    );
    return { ...res, completed: res.accepted };
  }

  public acceptPeerSnapshotSync(
    uploaderSlot: number,
    branchId: number,
    tick: number,
    rootHash: number,
    stateBlob: Uint8Array,
    quotaAlreadyConsumed = false,
  ): UploadSnapshotRpcResult {
    const { state, peers, adapter, store } = this.deps;
    const roomBranchId = state.branchId;
    if ((branchId >>> 0) !== roomBranchId) {
      return { accepted: false, reason: 'stale_branch' };
    }
    if (this.activeDesync !== null) {
      return { accepted: false, reason: 'Room is halted due to active desync' };
    }
    const designated = peers.getDesignatedUploaderSlot();
    if (designated !== 0 && uploaderSlot !== designated) {
      return {
        accepted: false,
        reason: `Only designated uploader slot #${designated} may upload snapshots (got slot #${uploaderSlot})`,
      };
    }
    const targetTick = tick >>> 0;
    const currentTick = state.currentTick;
    if (targetTick > currentTick) {
      return {
        accepted: false,
        reason: `Snapshot tick (${targetTick}) exceeds room currentTick (${currentTick})`,
      };
    }
    if (stateBlob.byteLength > this.deps.maxSnapshotBytes) {
      return {
        accepted: false,
        reason: `Snapshot stateBlob byteLength (${stateBlob.byteLength}) exceeds maxSnapshotBytes (${this.deps.maxSnapshotBytes})`,
      };
    }

    if (!quotaAlreadyConsumed && !this.consumeSnapshotUploadQuota()) {
      return {
        accepted: false,
        reason: 'Snapshot upload rate limit exceeded',
      };
    }

    let header: LockstepSnapshotHeaderView<TConfig>;
    try {
      header = adapter.inspectSnapshotHeader(stateBlob, state.simVersion);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { accepted: false, reason: `Snapshot header rejected: ${msg}` };
    }

    const roomSeed = state.seed;
    if ((header.seed >>> 0) !== roomSeed) {
      return {
        accepted: false,
        reason: `Snapshot seed (${header.seed}) does not match room seed (${roomSeed})`,
      };
    }
    if ((header.tick >>> 0) !== targetTick) {
      return {
        accepted: false,
        reason: `Snapshot header tick (${header.tick}) does not match upload tick (${targetTick})`,
      };
    }
    if (!adapter.configsEqual(header.config, state.roomConfig)) {
      return {
        accepted: false,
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
          accepted: false,
          reason: `Snapshot at tick ${targetTick} is already verified`,
        };
      }
      if (
        existingSnap.uploaderSlot === uploaderSlot ||
        peers.findOpenPeerBySlot(existingSnap.uploaderSlot) !== null
      ) {
        return {
          accepted: false,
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
          if (peerSlot !== uploaderSlot) {
            this.recordDesyncAndHaltSync(
              targetTick,
              peerSlot,
              uploaderSlot,
              'root',
              rep.hashes,
              createSyntheticRootHashes(rootHash),
              rep.hashes.root >>> 0,
              rootHash >>> 0,
            );
          }
          return {
            accepted: false,
            reason: `Snapshot rootHash 0x${(rootHash >>> 0).toString(16)} conflicts with peer slot ${peerSlot} heartbeat`,
          };
        }
        if (rep.snapshotSha256 !== undefined) {
          if (!timingSafeEqualBytes(rep.snapshotSha256, blobSha256)) {
            store.deleteSnapshotAtTick(targetTick);
            return {
              accepted: false,
              reason: `Snapshot stateBlob SHA-256 conflicts with peer slot ${peerSlot} heartbeat`,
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

    this.deps.commitSnapshotUpsert({
      tick: targetTick,
      branchId: roomBranchId,
      uploaderSlot,
      voterMask,
      verified,
      rootHash: rootHash >>> 0,
      blobSha256,
      stateBlob,
    });

    if (verified === 0) {
      peers.broadcastBinary(
        adapter.protocol.encodeServerHashCheckFrame(roomBranchId, targetTick),
      );
    }
    return { accepted: true };
  }

  private getSnapshotConsensusTarget(): number {
    return this.deps.adapter.getPlayerCount(this.deps.state.roomConfig) <= 1
      ? 1
      : 2;
  }

  private recordDesyncAndHaltSync(
    tick: number,
    slotA: number,
    slotB: number,
    subsystem: DigestSubsystemName<TSlotLabel>,
    hashesA: StateDigest,
    hashesB: StateDigest,
    hashA: number,
    hashB: number,
  ): void {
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
    this.deps.commitDesyncHalt(desyncRecord, hashA, hashB);
  }
}
