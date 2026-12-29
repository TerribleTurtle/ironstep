import { describe, expect, it } from 'vitest';
import {
  WS_SNAPSHOT_UPLOAD_LZ4_HEADER_BYTES,
  peekClientSnapshotUpload,
} from '../protocol/index.ts';
import {
  encodeClientSnapshotUploadChunkFrames,
  encodeClientSnapshotUploadFrame,
} from '../protocol/wsFrames.ts';
import { RoomSnapshotUploadManager } from './roomSnapshotUploadManager.ts';

describe('RoomSnapshotUploadManager (pure zero-SQL upload staging & quota)', () => {
  it('validates eligibility, room maxSnapshotBytes, and dual-clock quota before materializing single-frame uploads', () => {
    const manager = new RoomSnapshotUploadManager(2048);
    const rawBlob = new Uint8Array(512);
    for (let i = 0; i < rawBlob.byteLength; i += 1) {
      rawBlob[i] = (i & 7) === 0 ? 0xaa : 0x33;
    }

    const lz4Frame = encodeClientSnapshotUploadFrame(
      {
        branchId: 2,
        tick: 40,
        rootHash: 0x11223344,
        stateBlob: rawBlob,
      },
      { compression: 'lz4' },
    );
    const peeked = peekClientSnapshotUpload(lz4Frame);
    if (peeked === null) {
      throw new Error('Expected peeked LZ4 snapshot upload');
    }

    // 1. Stale branch rejected without consuming quota
    expect(
      manager.stagePeekedUpload(
        {
          uploaderSlot: 1,
          designatedUploaderSlot: 1,
          roomBranchId: 3,
          currentTick: 50,
          hasActiveDesync: false,
          nowMs: 1_000,
          tickHz: 20,
        },
        peeked,
      ),
    ).toEqual({ kind: 'rejected', reason: 'stale_branch' });

    // 2. Non-designated uploader rejected without consuming quota
    expect(
      manager.stagePeekedUpload(
        {
          uploaderSlot: 2,
          designatedUploaderSlot: 1,
          roomBranchId: 2,
          currentTick: 50,
          hasActiveDesync: false,
          nowMs: 1_000,
          tickHz: 20,
        },
        peeked,
      ),
    ).toEqual({
      kind: 'rejected',
      reason: 'Only designated uploader slot #1 may upload snapshots (got slot #2)',
    });

    // 3. Room-level maxSnapshotBytes rejected before decompression even with corrupted LZ4 bytes
    const bigBlob = new Uint8Array(3072).fill(0x42);
    const bigLz4 = encodeClientSnapshotUploadFrame(
      {
        branchId: 2,
        tick: 40,
        rootHash: 0x55,
        stateBlob: bigBlob,
      },
      { compression: 'lz4' },
    );
    bigLz4.fill(0xff, WS_SNAPSHOT_UPLOAD_LZ4_HEADER_BYTES);
    const peekedBig = peekClientSnapshotUpload(bigLz4);
    if (peekedBig === null) {
      throw new Error('Expected peeked oversized LZ4 frame');
    }
    expect(
      manager.stagePeekedUpload(
        {
          uploaderSlot: 1,
          designatedUploaderSlot: 1,
          roomBranchId: 2,
          currentTick: 50,
          hasActiveDesync: false,
          nowMs: 1_000,
          tickHz: 20,
        },
        peekedBig,
      ),
    ).toEqual({
      kind: 'rejected',
      reason: 'Snapshot stateBlob byteLength (3072) exceeds maxSnapshotBytes (2048)',
    });

    // 4. All 4 initial burst tokens remain available and materialize raw stateBlob cleanly
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const res = manager.stagePeekedUpload(
        {
          uploaderSlot: 1,
          designatedUploaderSlot: 1,
          roomBranchId: 2,
          currentTick: 50,
          hasActiveDesync: false,
          nowMs: 1_000,
          tickHz: 20,
        },
        peeked,
      );
      expect(res).toEqual({
        kind: 'ready',
        uploaderSlot: 1,
        branchId: 2,
        tick: 40,
        rootHash: 0x11223344,
        stateBlob: rawBlob,
      });
    }

    // 5th upload at the same instant & tick hits rate limit BEFORE decompression
    const corruptSmall = lz4Frame.slice();
    corruptSmall.fill(0xff, WS_SNAPSHOT_UPLOAD_LZ4_HEADER_BYTES);
    const peekedCorruptSmall = peekClientSnapshotUpload(corruptSmall)!;
    expect(
      manager.stagePeekedUpload(
        {
          uploaderSlot: 1,
          designatedUploaderSlot: 1,
          roomBranchId: 2,
          currentTick: 50,
          hasActiveDesync: false,
          nowMs: 1_000,
          tickHz: 20,
        },
        peekedCorruptSmall,
      ),
    ).toEqual({
      kind: 'rejected',
      reason: 'Snapshot upload rate limit exceeded',
    });

    // Advancing 20 ticks (1s at 20Hz) refills 1 token; corrupt LZ4 body now surfaces bad_wire_frame
    expect(
      manager.stagePeekedUpload(
        {
          uploaderSlot: 1,
          designatedUploaderSlot: 1,
          roomBranchId: 2,
          currentTick: 70,
          hasActiveDesync: false,
          nowMs: 1_000,
          tickHz: 20,
        },
        peekedCorruptSmall,
      ).kind,
    ).toBe('bad_wire_frame');
  });

  it('assembles multi-chunk LZ4 uploads with single quota charge on chunk 0 and clears pending state on slot disconnect or reset', () => {
    const manager = new RoomSnapshotUploadManager(8192);
    const rawBlob = new Uint8Array(4096);
    for (let i = 0; i < rawBlob.byteLength; i += 1) {
      rawBlob[i] = ((i * 73) ^ (i >>> 3)) & 0xff;
    }

    const chunks = encodeClientSnapshotUploadChunkFrames(
      {
        branchId: 1,
        tick: 25,
        rootHash: 0xabcdef12,
        stateBlob: rawBlob,
      },
      { chunkBytes: 1024, compression: 'lz4' },
    );
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    const ctx = {
      uploaderSlot: 1,
      designatedUploaderSlot: 1,
      roomBranchId: 1,
      currentTick: 30,
      hasActiveDesync: false,
      nowMs: 5_000,
      tickHz: 20,
    };

    // Out-of-order chunk #1 before chunk #0 is rejected
    const peeked1 = peekClientSnapshotUpload(chunks[1]!)!;
    expect(manager.stagePeekedUpload(ctx, peeked1)).toEqual({
      kind: 'rejected',
      reason: 'Unexpected snapshot upload chunk #1 for tick 25',
    });

    // Start chunk #0, verify pending state, then clear for unrelated slot #2 vs owning slot #1
    const peeked0 = peekClientSnapshotUpload(chunks[0]!)!;
    expect(manager.stagePeekedUpload(ctx, peeked0)).toEqual({
      kind: 'chunk_buffered',
    });
    expect(manager.hasPendingChunkUpload()).toBe(true);
    manager.clearPendingForSlot(2);
    expect(manager.hasPendingChunkUpload()).toBe(true);
    manager.clearPendingForSlot(1);
    expect(manager.hasPendingChunkUpload()).toBe(false);

    // Full multi-chunk reassembly succeeds and decompresses to exact rawBlob
    for (let i = 0; i < chunks.length - 1; i += 1) {
      const res = manager.stagePeekedUpload(
        ctx,
        peekClientSnapshotUpload(chunks[i]!)!,
      );
      expect(res).toEqual({ kind: 'chunk_buffered' });
    }
    const finalRes = manager.stagePeekedUpload(
      ctx,
      peekClientSnapshotUpload(chunks[chunks.length - 1]!)!,
    );
    expect(finalRes).toEqual({
      kind: 'ready',
      uploaderSlot: 1,
      branchId: 1,
      tick: 25,
      rootHash: 0xabcdef12,
      stateBlob: rawBlob,
    });
    expect(manager.hasPendingChunkUpload()).toBe(false);

    // reset() clears pending buffer and restores full quota burst
    manager.stagePeekedUpload(ctx, peeked0);
    expect(manager.hasPendingChunkUpload()).toBe(true);
    manager.reset();
    expect(manager.hasPendingChunkUpload()).toBe(false);
  });
});
