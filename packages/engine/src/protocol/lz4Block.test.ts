import { describe, expect, it } from 'vitest';
import { Prng } from '../sim/prng.ts';
import {
  lz4CompressBlock,
  lz4DecompressBlock,
  lz4MaxCompressedSize,
} from './lz4Block.ts';

function fillPrngBytes(rng: Prng, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = rng.nextU32() & 0xff;
  }
  return out;
}

function makePeriodicBytes(period: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = ((i % period) * 37 + 13) & 0xff;
  }
  return out;
}

function makeSparseGridMask(rng: Prng, length: number, densityPct: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = rng.nextRange(0, 100) < densityPct ? 1 : 0;
  }
  return out;
}

describe('LZ4 raw block codec (pure-TS deterministic)', () => {
  it('roundtrips boundary lengths, RLE runs, periodic patterns, and non-zero subarray views', () => {
    const rng = new Prng(0x1234abcd);
    const boundaryLengths = [
      0, 1, 2, 3, 4, 5, 11, 12, 13, 14, 15, 16, 17, 63, 64, 255, 256, 270, 271,
      512, 4096, 65534, 65535, 65536, 65537,
    ];

    for (const len of boundaryLengths) {
      // 1. All zeros (overlapping RLE offset=1 + multi-byte match length varints)
      const zeros = new Uint8Array(len);
      const compZeros = lz4CompressBlock(zeros);
      expect(compZeros.byteLength).toBeLessThanOrEqual(lz4MaxCompressedSize(len));
      expect(lz4DecompressBlock(compZeros, len)).toEqual(zeros);

      // 2. High-entropy incompressible bytes (multi-byte literal length varints)
      const random = fillPrngBytes(rng, len);
      const compRandom = lz4CompressBlock(random);
      expect(compRandom.byteLength).toBeLessThanOrEqual(lz4MaxCompressedSize(len));
      expect(lz4DecompressBlock(compRandom, len)).toEqual(random);
    }

    // 3. Periodic patterns covering overlapping (offset < matchLen) and max-distance copies
    for (const period of [1, 2, 3, 4, 7, 16, 255, 1024, 65535]) {
      const len = Math.max(period * 2 + 64, 2048);
      const periodic = makePeriodicBytes(period, len);
      const compressed = lz4CompressBlock(periodic);
      expect(compressed.byteLength).toBeLessThanOrEqual(lz4MaxCompressedSize(len));
      expect(lz4DecompressBlock(compressed, len)).toEqual(periodic);
      if (len >= 2048 && period <= 1024) {
        expect(compressed.byteLength).toBeLessThan(len);
      }
    }

    // 4. Non-zero byteOffset views on both compress and decompress inputs
    const backing = new Uint8Array(8192);
    backing.fill(0xee);
    const payload = makeSparseGridMask(rng, 4096, 12);
    backing.set(payload, 37);
    const slicedIn = backing.subarray(37, 37 + payload.byteLength);
    const compDirect = lz4CompressBlock(payload);
    const compSliced = lz4CompressBlock(slicedIn);
    expect(compSliced).toEqual(compDirect);

    const compBacking = new Uint8Array(compSliced.byteLength + 64);
    compBacking.fill(0xaa);
    compBacking.set(compSliced, 19);
    const slicedComp = compBacking.subarray(19, 19 + compSliced.byteLength);
    expect(lz4DecompressBlock(slicedComp, payload.byteLength)).toEqual(payload);
  });

  it('satisfies determinism, compression effectiveness, and exact LZ4 block format oracle vectors', () => {
    const rng = new Prng(0x778899aa);
    // Determinism across repeated calls
    const gridMask = makeSparseGridMask(rng, 65_536, 12);
    const c1 = lz4CompressBlock(gridMask);
    const c2 = lz4CompressBlock(gridMask);
    expect(c1).toEqual(c2);
    expect(lz4DecompressBlock(c1, gridMask.byteLength)).toEqual(gridMask);
    // 12% obstacle grid mask should compress substantially below raw
    expect(c1.byteLength).toBeLessThan(gridMask.byteLength * 0.65);

    // All-zero 64 KB buffer compresses to < 1%
    const zeros64k = new Uint8Array(65_536);
    const compZeros64k = lz4CompressBlock(zeros64k);
    expect(compZeros64k.byteLength).toBeLessThan(512);
    expect(lz4DecompressBlock(compZeros64k, zeros64k.byteLength)).toEqual(zeros64k);

    // Canonical LZ4 block format oracle vectors:
    // Vector A: 4 literal bytes "ABCD" -> token 0x40 + "ABCD"
    const vecA = new Uint8Array([0x40, 0x41, 0x42, 0x43, 0x44]);
    expect(lz4DecompressBlock(vecA, 4)).toEqual(new Uint8Array([0x41, 0x42, 0x43, 0x44]));

    // Vector B: overlapping RLE match: literal 'A', offset=1, matchLen=10 (token low=6), then 5 trailing literals "BCDEF"
    // Output: "AAAAAAAAAAA" (11 'A's) + "BCDEF" = 16 bytes
    const vecB = new Uint8Array([
      0x16, // litLen=1, matchLen=6+4=10
      0x41, // 'A'
      0x01,
      0x00, // offset=1 (LE)
      0x50, // litLen=5, last sequence
      0x42,
      0x43,
      0x44,
      0x45,
      0x46, // "BCDEF"
    ]);
    const expectedB = new Uint8Array([
      0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x42,
      0x43, 0x44, 0x45, 0x46,
    ]);
    expect(lz4DecompressBlock(vecB, expectedB.byteLength)).toEqual(expectedB);

    // Vector C: 2-byte overlapping cycle "XYXYXYXYXY" (lit "XY", offset=2, matchLen=8 -> token 0x24)
    const vecC = new Uint8Array([0x24, 0x58, 0x59, 0x02, 0x00]);
    const expectedC = new Uint8Array([
      0x58, 0x59, 0x58, 0x59, 0x58, 0x59, 0x58, 0x59, 0x58, 0x59,
    ]);
    expect(lz4DecompressBlock(vecC, expectedC.byteLength)).toEqual(expectedC);
  });

  it('passes seeded property-based roundtrip tests over 150 heterogeneous structured/random payloads', () => {
    const rng = new Prng(0xc0ffee01);
    for (let trial = 0; trial < 150; trial += 1) {
      const len = rng.nextRange(0, 12_000);
      const mode = trial % 5;
      let payload: Uint8Array;
      if (mode === 0) {
        payload = fillPrngBytes(rng, len);
      } else if (mode === 1) {
        payload = makeSparseGridMask(rng, len, rng.nextRange(0, 35));
      } else if (mode === 2) {
        // Mixed runs of zeros, repeated 4-byte patterns, and random patches
        payload = new Uint8Array(len);
        let pos = 0;
        while (pos < len) {
          const chunkLen = Math.min(len - pos, rng.nextRange(1, 256));
          const kind = rng.nextRange(0, 3);
          if (kind === 0) {
            payload.fill(rng.nextU32() & 0xff, pos, pos + chunkLen);
          } else if (kind === 1) {
            const b0 = rng.nextU32() & 0xff;
            const b1 = rng.nextU32() & 0xff;
            for (let k = 0; k < chunkLen; k += 1) {
              payload[pos + k] = (k & 1) === 0 ? b0 : b1;
            }
          } else {
            for (let k = 0; k < chunkLen; k += 1) {
              payload[pos + k] = rng.nextU32() & 0xff;
            }
          }
          pos += chunkLen;
        }
      } else if (mode === 3) {
        // Q10-like Int32 AoS entity records (small velocities + bounded coords)
        const alignedLen = len - (len % 16);
        payload = new Uint8Array(alignedLen);
        const dv = new DataView(payload.buffer);
        for (let off = 0; off < alignedLen; off += 16) {
          dv.setInt32(off, rng.nextRange(0, 512 * 1024), true);
          dv.setInt32(off + 4, rng.nextRange(0, 512 * 1024), true);
          dv.setInt32(off + 8, rng.nextRange(-64, 65), true);
          dv.setInt32(off + 12, rng.nextRange(-64, 65), true);
        }
      } else {
        payload = makePeriodicBytes(rng.nextRange(1, 512), len);
      }

      const compressed = lz4CompressBlock(payload);
      expect(compressed.byteLength).toBeLessThanOrEqual(
        lz4MaxCompressedSize(payload.byteLength),
      );
      const restored = lz4DecompressBlock(compressed, payload.byteLength);
      expect(restored).toEqual(payload);
    }
  });

  it('fails loudly on malformed, truncated, out-of-bounds, and zip-bomb inputs', () => {
    // Invalid expectedUncompressedLength / zip-bomb cap
    expect(() => lz4DecompressBlock(new Uint8Array(0), -1)).toThrow(RangeError);
    expect(() => lz4DecompressBlock(new Uint8Array(0), 1.5)).toThrow(RangeError);
    expect(() => lz4DecompressBlock(new Uint8Array(0), Number.NaN)).toThrow(RangeError);
    expect(() => lz4DecompressBlock(new Uint8Array([0x10, 0x41]), 1025, 1024)).toThrow(
      RangeError,
    );

    // Empty vs non-empty mismatch
    expect(() => lz4DecompressBlock(new Uint8Array([0x00]), 0)).toThrow(RangeError);
    expect(() => lz4DecompressBlock(new Uint8Array(0), 1)).toThrow(RangeError);

    // Truncated literal-length varint (0xff with no terminator)
    expect(() => lz4DecompressBlock(new Uint8Array([0xf0, 0xff, 0xff]), 1000)).toThrow(
      RangeError,
    );

    // Truncated literal bytes
    expect(() => lz4DecompressBlock(new Uint8Array([0x50, 1, 2, 3]), 5)).toThrow(
      RangeError,
    );

    // Literal overrun beyond expectedUncompressedLength
    expect(() =>
      lz4DecompressBlock(new Uint8Array([0x50, 1, 2, 3, 4, 5]), 4),
    ).toThrow(RangeError);

    // Truncated 2-byte offset (only 1 byte remains after literals)
    expect(() => lz4DecompressBlock(new Uint8Array([0x20, 1, 2, 0x01]), 10)).toThrow(
      RangeError,
    );

    // Zero offset (invalid in LZ4)
    expect(() =>
      lz4DecompressBlock(new Uint8Array([0x20, 1, 2, 0x00, 0x00]), 6),
    ).toThrow(RangeError);

    // Offset larger than current outPos (backward OOB)
    expect(() =>
      lz4DecompressBlock(new Uint8Array([0x20, 1, 2, 0x03, 0x00]), 6),
    ).toThrow(RangeError);

    // Truncated match-length varint
    expect(() =>
      lz4DecompressBlock(new Uint8Array([0x1f, 0x41, 0x01, 0x00, 0xff]), 1000),
    ).toThrow(RangeError);

    // Match length overrun (zip-bomb varint claiming > expectedUncompressedLength)
    expect(() =>
      lz4DecompressBlock(
        new Uint8Array([0x1f, 0x41, 0x01, 0x00, 0xff, 0xff, 0xff, 0x00]),
        64,
      ),
    ).toThrow(RangeError);

    // Output shorter than expectedUncompressedLength
    expect(() => lz4DecompressBlock(new Uint8Array([0x20, 1, 2]), 3)).toThrow(
      RangeError,
    );

    // Trailing garbage bytes after exact output length reached
    expect(() =>
      lz4DecompressBlock(new Uint8Array([0x20, 1, 2, 0x01, 0x00]), 2),
    ).toThrow(RangeError);

    // Deterministic mutation + random garbage fuzz (500 cases)
    const rng = new Prng(0xbadf00d);
    const validSrc = makeSparseGridMask(rng, 2048, 12);
    const validComp = lz4CompressBlock(validSrc);

    for (let i = 0; i < 300; i += 1) {
      const mutated = validComp.slice();
      const idx = rng.nextRange(0, mutated.byteLength);
      mutated[idx] = ((mutated[idx] ?? 0) ^ (1 + rng.nextRange(0, 255))) & 0xff;
      try {
        const out = lz4DecompressBlock(mutated, validSrc.byteLength);
        expect(out.byteLength).toBe(validSrc.byteLength);
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(RangeError);
      }
    }

    // Truncated prefixes of valid compressed block must always throw RangeError
    for (let cut = 0; cut < validComp.byteLength; cut += Math.max(1, Math.floor(validComp.byteLength / 40))) {
      expect(() =>
        lz4DecompressBlock(validComp.subarray(0, cut), validSrc.byteLength),
      ).toThrow(RangeError);
    }

    // Random garbage byte arrays must never hang or throw non-RangeError
    for (let i = 0; i < 200; i += 1) {
      const garbage = fillPrngBytes(rng, rng.nextRange(1, 128));
      const claimedOut = rng.nextRange(1, 512);
      try {
        const out = lz4DecompressBlock(garbage, claimedOut);
        expect(out.byteLength).toBe(claimedOut);
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(RangeError);
      }
    }
  });
});
