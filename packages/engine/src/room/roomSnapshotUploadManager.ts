import {
  NET_TUNING,
  lz4DecompressBlock,
  materializeSingleFrameSnapshotUpload,
} from '../protocol/index.ts';
import type {
  ClientSnapshotUploadPayload,
  PeekedClientSnapshotUpload,
  SnapshotCompression,
} from '../protocol/index.ts';

export interface RateTokenBucketState {
  tokens: number;
  lastMs: number;
  lastTick: number;
}

export function consumeDualClockTokenBucket(
  existing: RateTokenBucketState | undefined,
  nowMs: number,
  currentTick: number,
  capacity: number,
  refillPerMs: number,
  refillPerTick: number,
): { readonly bucket: RateTokenBucketState; readonly allowed: boolean } {
  if (existing === undefined) {
    return {
      bucket: {
        tokens: capacity - 1,
        lastMs: nowMs,
        lastTick: currentTick,
      },
      allowed: true,
    };
  }
  const elapsedMs = Math.max(0, nowMs - existing.lastMs);
  const elapsedTicks = Math.max(0, currentTick - existing.lastTick);
  if (elapsedMs > 0 || elapsedTicks > 0) {
    const refill = Math.max(
      elapsedMs * refillPerMs,
      elapsedTicks * refillPerTick,
    );
    existing.tokens = Math.min(capacity, existing.tokens + refill);
    existing.lastMs = nowMs;
    existing.lastTick = currentTick;
  }
  if (existing.tokens < 1) {
    return { bucket: existing, allowed: false };
  }
  existing.tokens -= 1;
  return { bucket: existing, allowed: true };
}

const SNAPSHOT_UPLOAD_BUCKET_CAPACITY = 4 as const;
const SNAPSHOT_UPLOAD_REFILL_PER_MS = 1 / 1000;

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

export interface SnapshotUploadGateContext {
  readonly uploaderSlot: number;
  readonly designatedUploaderSlot: number;
  readonly roomBranchId: number;
  readonly currentTick: number;
  readonly hasActiveDesync: boolean;
  readonly nowMs: number;
  readonly tickHz: number;
}

export type SnapshotUploadStageResult =
  | {
      readonly kind: 'ready';
      readonly uploaderSlot: number;
      readonly branchId: number;
      readonly tick: number;
      readonly rootHash: number;
      readonly stateBlob: Uint8Array;
    }
  | {
      readonly kind: 'chunk_buffered';
    }
  | {
      readonly kind: 'rejected';
      readonly reason: string;
    }
  | {
      readonly kind: 'bad_wire_frame';
      readonly message: string;
    };

/**
 * Pure zero-SQL, zero-callback snapshot upload staging & quota manager.
 *
 * Owns the dual-clock snapshot upload token bucket and in-flight multi-chunk
 * reassembly buffer, validating uploader eligibility, room `maxSnapshotBytes`,
 * and rate limits once before materializing or decompressing snapshot payloads.
 */
export class RoomSnapshotUploadManager {
  private readonly maxSnapshotBytes: number;
  private snapshotUploadBucket: RateTokenBucketState | null = null;
  private pendingChunkUpload: PendingChunkedSnapshotUpload | null = null;

  public constructor(maxSnapshotBytes: number) {
    if (
      !Number.isInteger(maxSnapshotBytes) ||
      maxSnapshotBytes < 1024 ||
      maxSnapshotBytes > NET_TUNING.maxChunkedSnapshotBytes
    ) {
      throw new RangeError(
        `Invalid maxSnapshotBytes: ${maxSnapshotBytes} (expected integer in 1024..${NET_TUNING.maxChunkedSnapshotBytes})`,
      );
    }
    this.maxSnapshotBytes = maxSnapshotBytes;
  }

  public hasPendingChunkUpload(): boolean {
    return this.pendingChunkUpload !== null;
  }

  public clearPendingForSlot(forSlot?: number): void {
    if (
      forSlot === undefined ||
      this.pendingChunkUpload?.uploaderSlot === forSlot
    ) {
      this.pendingChunkUpload = null;
    }
  }

  public reset(): void {
    this.snapshotUploadBucket = null;
    this.pendingChunkUpload = null;
  }

  public consumeQuota(
    nowMs: number,
    currentTick: number,
    tickHz: number,
  ): boolean {
    const tickRefillRate = 1 / Math.max(1, tickHz);
    const { bucket, allowed } = consumeDualClockTokenBucket(
      this.snapshotUploadBucket ?? undefined,
      nowMs,
      currentTick,
      SNAPSHOT_UPLOAD_BUCKET_CAPACITY,
      SNAPSHOT_UPLOAD_REFILL_PER_MS,
      tickRefillRate,
    );
    this.snapshotUploadBucket = bucket;
    return allowed;
  }

  public stageDirectUpload(
    ctx: SnapshotUploadGateContext,
    upload: ClientSnapshotUploadPayload,
  ): SnapshotUploadStageResult {
    const targetTick = upload.tick >>> 0;
    const eligibilityReason = this.validateEligibility(
      ctx,
      upload.branchId,
      targetTick,
    );
    if (eligibilityReason !== null) {
      return { kind: 'rejected', reason: eligibilityReason };
    }
    if (upload.stateBlob.byteLength > this.maxSnapshotBytes) {
      return {
        kind: 'rejected',
        reason: `Snapshot stateBlob byteLength (${upload.stateBlob.byteLength}) exceeds maxSnapshotBytes (${this.maxSnapshotBytes})`,
      };
    }
    if (!this.consumeQuota(ctx.nowMs, ctx.currentTick, ctx.tickHz)) {
      return {
        kind: 'rejected',
        reason: 'Snapshot upload rate limit exceeded',
      };
    }
    return {
      kind: 'ready',
      uploaderSlot: ctx.uploaderSlot,
      branchId: ctx.roomBranchId,
      tick: targetTick,
      rootHash: upload.rootHash >>> 0,
      stateBlob: upload.stateBlob,
    };
  }

  public stagePeekedUpload(
    ctx: SnapshotUploadGateContext,
    peeked: PeekedClientSnapshotUpload,
  ): SnapshotUploadStageResult {
    const targetTick = peeked.tick >>> 0;
    const eligibilityReason = this.validateEligibility(
      ctx,
      peeked.branchId,
      targetTick,
    );
    if (eligibilityReason !== null) {
      if (peeked.kind === 'chunk' && ctx.hasActiveDesync) {
        this.pendingChunkUpload = null;
      }
      return { kind: 'rejected', reason: eligibilityReason };
    }

    if (peeked.kind === 'single') {
      if (peeked.uncompressedByteLength > this.maxSnapshotBytes) {
        return {
          kind: 'rejected',
          reason: `Snapshot stateBlob byteLength (${peeked.uncompressedByteLength}) exceeds maxSnapshotBytes (${this.maxSnapshotBytes})`,
        };
      }
      if (!this.consumeQuota(ctx.nowMs, ctx.currentTick, ctx.tickHz)) {
        return {
          kind: 'rejected',
          reason: 'Snapshot upload rate limit exceeded',
        };
      }
      let materialized: ClientSnapshotUploadPayload;
      try {
        materialized = materializeSingleFrameSnapshotUpload(
          peeked,
          this.maxSnapshotBytes,
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { kind: 'bad_wire_frame', message: msg };
      }
      return {
        kind: 'ready',
        uploaderSlot: ctx.uploaderSlot,
        branchId: ctx.roomBranchId,
        tick: materialized.tick >>> 0,
        rootHash: materialized.rootHash >>> 0,
        stateBlob: materialized.stateBlob,
      };
    }

    if (
      peeked.totalRawBytes === 0 ||
      peeked.totalRawBytes > this.maxSnapshotBytes
    ) {
      this.pendingChunkUpload = null;
      return {
        kind: 'rejected',
        reason: `Chunked snapshot totalRawBytes (${peeked.totalRawBytes}) exceeds maxSnapshotBytes (${this.maxSnapshotBytes})`,
      };
    }
    if (
      peeked.totalWireBytes === 0 ||
      peeked.totalWireBytes > this.maxSnapshotBytes
    ) {
      this.pendingChunkUpload = null;
      return {
        kind: 'rejected',
        reason: `Chunked snapshot totalWireBytes (${peeked.totalWireBytes}) exceeds maxSnapshotBytes (${this.maxSnapshotBytes})`,
      };
    }
    if (
      peeked.chunkCount === 0 ||
      peeked.chunkCount > NET_TUNING.maxSnapshotUploadChunks ||
      peeked.chunkIndex >= peeked.chunkCount
    ) {
      this.pendingChunkUpload = null;
      return {
        kind: 'rejected',
        reason: `Invalid chunked snapshot index/count (${peeked.chunkIndex}/${peeked.chunkCount})`,
      };
    }

    let pending: PendingChunkedSnapshotUpload;
    if (peeked.chunkIndex === 0) {
      if (!this.consumeQuota(ctx.nowMs, ctx.currentTick, ctx.tickHz)) {
        return {
          kind: 'rejected',
          reason: 'Snapshot upload rate limit exceeded',
        };
      }
      if (peeked.chunkData.byteLength > peeked.totalWireBytes) {
        this.pendingChunkUpload = null;
        return {
          kind: 'rejected',
          reason: 'Chunk payload exceeds declared totalWireBytes',
        };
      }
      const wireBuffer = new Uint8Array(peeked.totalWireBytes);
      wireBuffer.set(peeked.chunkData, 0);
      pending = {
        uploaderSlot: ctx.uploaderSlot,
        branchId: ctx.roomBranchId,
        tick: targetTick,
        rootHash: peeked.rootHash >>> 0,
        compression: peeked.compression,
        totalRawBytes: peeked.totalRawBytes,
        totalWireBytes: peeked.totalWireBytes,
        chunkCount: peeked.chunkCount,
        nextChunkIndex: 1,
        receivedBytes: peeked.chunkData.byteLength,
        wireBuffer,
      };
      this.pendingChunkUpload = pending;
    } else {
      const active = this.pendingChunkUpload;
      if (
        !this.matchesPendingChunkUpload(
          active,
          ctx.uploaderSlot,
          ctx.roomBranchId,
          targetTick,
          peeked.totalRawBytes,
          peeked.totalWireBytes,
          peeked.chunkCount,
          peeked.chunkIndex,
          peeked.rootHash >>> 0,
          peeked.compression,
        )
      ) {
        this.pendingChunkUpload = null;
        return {
          kind: 'rejected',
          reason: `Unexpected snapshot upload chunk #${peeked.chunkIndex} for tick ${targetTick}`,
        };
      }
      if (
        active.receivedBytes + peeked.chunkData.byteLength >
        active.totalWireBytes
      ) {
        this.pendingChunkUpload = null;
        return {
          kind: 'rejected',
          reason: 'Assembled snapshot chunks exceed declared totalWireBytes',
        };
      }
      active.wireBuffer.set(peeked.chunkData, active.receivedBytes);
      active.receivedBytes += peeked.chunkData.byteLength;
      active.nextChunkIndex += 1;
      pending = active;
    }

    if (pending.nextChunkIndex < pending.chunkCount) {
      return { kind: 'chunk_buffered' };
    }

    this.pendingChunkUpload = null;
    if (pending.receivedBytes !== pending.totalWireBytes) {
      return {
        kind: 'rejected',
        reason: `Assembled snapshot wire bytes (${pending.receivedBytes}) != declared totalWireBytes (${pending.totalWireBytes})`,
      };
    }

    let rawStateBlob: Uint8Array;
    if (pending.compression === 'lz4') {
      try {
        rawStateBlob = lz4DecompressBlock(
          pending.wireBuffer,
          pending.totalRawBytes,
          this.maxSnapshotBytes,
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          kind: 'rejected',
          reason: `Failed to decompress chunked LZ4 snapshot: ${msg}`,
        };
      }
    } else {
      rawStateBlob = pending.wireBuffer;
    }

    return {
      kind: 'ready',
      uploaderSlot: ctx.uploaderSlot,
      branchId: pending.branchId,
      tick: pending.tick,
      rootHash: pending.rootHash,
      stateBlob: rawStateBlob,
    };
  }

  private validateEligibility(
    ctx: SnapshotUploadGateContext,
    branchId: number,
    targetTick: number,
  ): string | null {
    if ((branchId >>> 0) !== ctx.roomBranchId) {
      return 'stale_branch';
    }
    if (ctx.hasActiveDesync) {
      return 'Room is halted due to active desync';
    }
    if (
      ctx.designatedUploaderSlot !== 0 &&
      ctx.uploaderSlot !== ctx.designatedUploaderSlot
    ) {
      return `Only designated uploader slot #${ctx.designatedUploaderSlot} may upload snapshots (got slot #${ctx.uploaderSlot})`;
    }
    if (targetTick > ctx.currentTick) {
      return `Snapshot tick (${targetTick}) exceeds room currentTick (${ctx.currentTick})`;
    }
    return null;
  }

  private matchesPendingChunkUpload(
    pending: PendingChunkedSnapshotUpload | null,
    uploaderSlot: number,
    branchId: number,
    tick: number,
    totalRawBytes: number,
    totalWireBytes: number,
    chunkCount: number,
    chunkIndex: number,
    expectedRootHash: number,
    expectedCompression: SnapshotCompression,
  ): pending is PendingChunkedSnapshotUpload {
    return (
      pending !== null &&
      pending.uploaderSlot === uploaderSlot &&
      pending.branchId === branchId &&
      pending.tick === tick &&
      pending.rootHash === expectedRootHash &&
      pending.compression === expectedCompression &&
      pending.totalRawBytes === totalRawBytes &&
      pending.totalWireBytes === totalWireBytes &&
      pending.chunkCount === chunkCount &&
      pending.nextChunkIndex === chunkIndex
    );
  }
}
