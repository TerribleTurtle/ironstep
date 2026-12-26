import { NET_TUNING } from './types.ts';

const MINMATCH = 4 as const;
const LASTLITERALS = 5 as const;
const MFLIMIT = 12 as const;
const MAX_DISTANCE = 65535 as const;
const HASH_LOG = 14 as const;
const HASH_TABLE_SIZE = 1 << HASH_LOG;
const HASH_SHIFT = 32 - HASH_LOG;
const HASH_PRIME = 2654435761 as const;
const SKIP_TRIGGER = 6 as const;
const MAX_LZ4_INPUT_BYTES = 0x7e000000 as const;

function hash4(src: Uint8Array, pos: number): number {
  const v =
    (src[pos] ?? 0) |
    ((src[pos + 1] ?? 0) << 8) |
    ((src[pos + 2] ?? 0) << 16) |
    ((src[pos + 3] ?? 0) << 24);
  return Math.imul(v, HASH_PRIME) >>> HASH_SHIFT;
}

/**
 * Return the maximum worst-case compressed byte length for an LZ4 raw block
 * of `uncompressedLength` bytes (`LZ4_COMPRESSBOUND`).
 */
export function lz4MaxCompressedSize(uncompressedLength: number): number {
  if (
    !Number.isInteger(uncompressedLength) ||
    uncompressedLength < 0 ||
    uncompressedLength > MAX_LZ4_INPUT_BYTES
  ) {
    throw new RangeError(
      `Invalid LZ4 uncompressedLength: ${String(uncompressedLength)}`,
    );
  }
  if (uncompressedLength === 0) {
    return 0;
  }
  return uncompressedLength + Math.floor(uncompressedLength / 255) + 16;
}

/**
 * Deterministic, zero-dependency pure-TS LZ4 raw block compressor.
 * Produces standard LZ4 block bytes (no frame header/checksum); callers frame
 * the uncompressed byte length separately.
 */
export function lz4CompressBlock(src: Uint8Array): Uint8Array {
  const srcLen = src.byteLength;
  if (srcLen === 0) {
    return new Uint8Array(0);
  }
  if (srcLen > MAX_LZ4_INPUT_BYTES) {
    throw new RangeError(`LZ4 input exceeds maximum block size (${srcLen} B)`);
  }

  const out = new Uint8Array(lz4MaxCompressedSize(srcLen));
  let outPos = 0;
  let anchor = 0;

  if (srcLen >= MFLIMIT) {
    const hashTable = new Int32Array(HASH_TABLE_SIZE);
    hashTable.fill(-1);

    const mflimit = srcLen - MFLIMIT;
    const matchLimit = srcLen - LASTLITERALS;

    hashTable[hash4(src, 0)] = 0;
    let ip = 1;

    while (ip <= mflimit) {
      let ref = -1;
      let findMatchAttempts = 1 << SKIP_TRIGGER;
      let nextIp = ip;

      while (true) {
        ip = nextIp;
        if (ip > mflimit) {
          break;
        }
        const step = findMatchAttempts >>> SKIP_TRIGGER;
        findMatchAttempts += 1;
        nextIp = ip + step;

        const h = hash4(src, ip);
        ref = hashTable[h] ?? -1;
        hashTable[h] = ip;

        if (
          ref >= 0 &&
          ip - ref <= MAX_DISTANCE &&
          src[ref] === src[ip] &&
          src[ref + 1] === src[ip + 1] &&
          src[ref + 2] === src[ip + 2] &&
          src[ref + 3] === src[ip + 3]
        ) {
          break;
        }
      }

      if (ip > mflimit) {
        break;
      }

      while (ip > anchor && ref > 0 && src[ip - 1] === src[ref - 1]) {
        ip -= 1;
        ref -= 1;
      }

      const litLen = ip - anchor;
      const offset = ip - ref;
      const tokenPos = outPos++;

      if (litLen >= 15) {
        out[tokenPos] = 0xf0;
        let rem = litLen - 15;
        while (rem >= 255) {
          out[outPos++] = 255;
          rem -= 255;
        }
        out[outPos++] = rem;
      } else {
        out[tokenPos] = litLen << 4;
      }

      if (litLen > 0) {
        out.set(src.subarray(anchor, ip), outPos);
        outPos += litLen;
      }

      out[outPos++] = offset & 0xff;
      out[outPos++] = (offset >>> 8) & 0xff;

      ip += MINMATCH;
      ref += MINMATCH;
      const matchStart = ip;
      while (ip < matchLimit && src[ip] === src[ref]) {
        ip += 1;
        ref += 1;
      }

      const matchExtra = ip - matchStart;
      if (matchExtra >= 15) {
        out[tokenPos] = (out[tokenPos] ?? 0) | 0x0f;
        let rem = matchExtra - 15;
        while (rem >= 255) {
          out[outPos++] = 255;
          rem -= 255;
        }
        out[outPos++] = rem;
      } else {
        out[tokenPos] = (out[tokenPos] ?? 0) | matchExtra;
      }

      anchor = ip;
      if (ip <= mflimit) {
        hashTable[hash4(src, ip - 2)] = ip - 2;
      }
    }
  }

  const lastLitLen = srcLen - anchor;
  if (lastLitLen >= 15) {
    out[outPos++] = 0xf0;
    let rem = lastLitLen - 15;
    while (rem >= 255) {
      out[outPos++] = 255;
      rem -= 255;
    }
    out[outPos++] = rem;
  } else {
    out[outPos++] = lastLitLen << 4;
  }
  if (lastLitLen > 0) {
    out.set(src.subarray(anchor, srcLen), outPos);
    outPos += lastLitLen;
  }

  return out.slice(0, outPos);
}

/**
 * Deterministic, bounds-checked pure-TS LZ4 raw block decompressor.
 * Throws `RangeError` on any truncated sequence, out-of-bounds offset, trailing
 * garbage, length mismatch, or output length exceeding `maxOutputBytes`.
 */
export function lz4DecompressBlock(
  src: Uint8Array,
  expectedUncompressedLength: number,
  maxOutputBytes: number = NET_TUNING.maxSnapshotBytes,
): Uint8Array {
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new RangeError(
      `Invalid LZ4 maxOutputBytes: ${String(maxOutputBytes)}`,
    );
  }
  if (
    !Number.isInteger(expectedUncompressedLength) ||
    expectedUncompressedLength < 0 ||
    expectedUncompressedLength > maxOutputBytes
  ) {
    throw new RangeError(
      `Invalid LZ4 expectedUncompressedLength: ${String(expectedUncompressedLength)} (max ${maxOutputBytes})`,
    );
  }

  const srcLen = src.byteLength;
  if (expectedUncompressedLength === 0) {
    if (srcLen !== 0) {
      throw new RangeError(
        `Unexpected ${srcLen} compressed byte(s) for empty LZ4 output`,
      );
    }
    return new Uint8Array(0);
  }
  if (srcLen === 0) {
    throw new RangeError(
      `Empty LZ4 block cannot produce ${expectedUncompressedLength} byte(s)`,
    );
  }

  const out = new Uint8Array(expectedUncompressedLength);
  let inPos = 0;
  let outPos = 0;

  while (inPos < srcLen) {
    const token = src[inPos++] ?? 0;
    let litLen = token >>> 4;

    if (litLen === 15) {
      while (true) {
        if (inPos >= srcLen) {
          throw new RangeError('Truncated LZ4 literal length varint');
        }
        const extra = src[inPos++] ?? 0;
        litLen += extra;
        if (outPos + litLen > expectedUncompressedLength) {
          throw new RangeError(
            'LZ4 literal length exceeds expected uncompressed output length',
          );
        }
        if (extra < 255) {
          break;
        }
      }
    }

    if (litLen > 0) {
      if (inPos + litLen > srcLen) {
        throw new RangeError('Truncated LZ4 literal payload');
      }
      if (outPos + litLen > expectedUncompressedLength) {
        throw new RangeError(
          'LZ4 literal payload exceeds expected uncompressed output length',
        );
      }
      out.set(src.subarray(inPos, inPos + litLen), outPos);
      inPos += litLen;
      outPos += litLen;
    }

    if (inPos === srcLen) {
      if ((token & 0x0f) !== 0) {
        throw new RangeError('Truncated LZ4 match sequence after trailing literals');
      }
      break;
    }

    if (inPos + 2 > srcLen) {
      throw new RangeError('Truncated LZ4 match offset');
    }
    const offset = (src[inPos] ?? 0) | ((src[inPos + 1] ?? 0) << 8);
    inPos += 2;
    if (offset === 0 || offset > outPos) {
      throw new RangeError(`Invalid LZ4 match offset: ${offset}`);
    }

    const lowNibble = token & 0x0f;
    let matchLen = lowNibble + MINMATCH;
    if (lowNibble === 15) {
      while (true) {
        if (inPos >= srcLen) {
          throw new RangeError('Truncated LZ4 match length varint');
        }
        const extra = src[inPos++] ?? 0;
        matchLen += extra;
        if (outPos + matchLen > expectedUncompressedLength) {
          throw new RangeError(
            'LZ4 match length exceeds expected uncompressed output length',
          );
        }
        if (extra < 255) {
          break;
        }
      }
    }

    if (outPos + matchLen > expectedUncompressedLength) {
      throw new RangeError(
        'LZ4 match copy exceeds expected uncompressed output length',
      );
    }

    const matchStart = outPos - offset;
    if (offset >= matchLen) {
      out.copyWithin(outPos, matchStart, matchStart + matchLen);
      outPos += matchLen;
    } else {
      for (let i = 0; i < matchLen; i += 1) {
        out[outPos] = out[matchStart + i] ?? 0;
        outPos += 1;
      }
    }
  }

  if (outPos !== expectedUncompressedLength) {
    throw new RangeError(
      `LZ4 decoded length mismatch: expected ${expectedUncompressedLength}, got ${outPos}`,
    );
  }

  return out;
}
