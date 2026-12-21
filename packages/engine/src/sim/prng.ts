import { FNV1A_OFFSET_BASIS, fnv1aU16, fnv1aU32, fnv1aU8 } from './hash.ts';

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

function splitMix32Step(state: number): number {
  let t = state >>> 0;
  t = Math.imul(t ^ (t >>> 16), 0x85ebca6b) >>> 0;
  t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35) >>> 0;
  return (t ^ (t >>> 16)) >>> 0;
}

/**
 * Derive an isolated, deterministic unsigned 32-bit substream seed from a master seed,
 * domain tag (numeric constant or string label), and up to two integer indices.
 * Keeps subsystem RNG streams (e.g. loot, drafts, waves) independent of combat consumption.
 */
export function deriveSeed(
  masterSeed: number,
  domainTag: number | string,
  indexA = 0,
  indexB = 0,
): number {
  let h: number = FNV1A_OFFSET_BASIS;
  h = fnv1aU32(h, masterSeed >>> 0);
  if (typeof domainTag === 'string') {
    h = fnv1aU8(h, 1);
    h = fnv1aU32(h, domainTag.length >>> 0);
    for (let i = 0; i < domainTag.length; i++) {
      h = fnv1aU16(h, domainTag.charCodeAt(i));
    }
  } else {
    h = fnv1aU8(h, 0);
    h = fnv1aU32(h, domainTag >>> 0);
  }
  h = fnv1aU32(h, indexA >>> 0);
  h = fnv1aU32(h, indexB >>> 0);
  return splitMix32Step((h + 0x9e3779b9) >>> 0);
}

/**
 * Deterministic 32-bit xoshiro128** PRNG seeded with SplitMix32.
 * All state lives in 4 unsigned 32-bit integers for exact binary serialization.
 */
export class Prng {
  private s0 = 0;
  private s1 = 0;
  private s2 = 0;
  private s3 = 0;

  public constructor(seed: number) {
    this.reseed(seed);
  }

  /** Reinitialize internal 128-bit state from any 32-bit seed via SplitMix32. */
  public reseed(seed: number): void {
    let z = seed >>> 0;
    z = (z + 0x9e3779b9) >>> 0;
    this.s0 = splitMix32Step(z);
    z = (z + 0x9e3779b9) >>> 0;
    this.s1 = splitMix32Step(z);
    z = (z + 0x9e3779b9) >>> 0;
    this.s2 = splitMix32Step(z);
    z = (z + 0x9e3779b9) >>> 0;
    this.s3 = splitMix32Step(z);

    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) {
      this.s0 = 0x9e3779b9;
    }
  }

  /** Generate next uniform unsigned 32-bit integer in [0, 0xffffffff]. */
  public nextU32(): number {
    const result = Math.imul(rotl32(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;

    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;

    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl32(this.s3, 11);

    return result;
  }

  /** Unbiased uniform integer in [0, bound - 1] via rejection sampling. */
  public nextInt(bound: number): number {
    if (!Number.isInteger(bound) || bound <= 0 || bound > 0x100000000) {
      throw new RangeError(`Prng.nextInt bound out of range: ${bound}`);
    }
    if (bound === 1) {
      return 0;
    }
    const threshold = (0x100000000 - bound) % bound;
    for (;;) {
      const r = this.nextU32();
      if (r >= threshold) {
        return r % bound;
      }
    }
  }

  /** Unbiased uniform integer in [minInclusive, maxInclusive]. */
  public nextRange(minInclusive: number, maxInclusive: number): number {
    const min = minInclusive | 0;
    const max = maxInclusive | 0;
    if (max < min) {
      throw new RangeError(`Prng.nextRange invalid bounds: [${min}, ${max}]`);
    }
    const span = max - min + 1;
    return (min + this.nextInt(span)) | 0;
  }

  /** Uniform integer in [0, 1023] (top 10 bits). */
  public nextQ10(): number {
    return this.nextU32() >>> 22;
  }

  /** Uniform signed integer in [-1024, 1023] (top 11 bits). */
  public nextSignedQ10(): number {
    return ((this.nextU32() >>> 21) - 1024) | 0;
  }

  /** Deterministic rational probability test: true with probability numerator / denominator. */
  public chance(numerator: number, denominator: number): boolean {
    if (!Number.isInteger(denominator) || denominator <= 0) {
      throw new RangeError(`Prng.chance invalid denominator: ${denominator}`);
    }
    if (numerator <= 0) return false;
    if (numerator >= denominator) return true;
    return this.nextInt(denominator) < numerator;
  }

  /** Return the 4 internal uint32 state words. */
  public getState(): readonly [number, number, number, number] {
    return [this.s0, this.s1, this.s2, this.s3];
  }

  /** Restore internal state words. Rejects all-zero state. */
  public setState(s0: number, s1: number, s2: number, s3: number): void {
    const a = s0 >>> 0;
    const b = s1 >>> 0;
    const c = s2 >>> 0;
    const d = s3 >>> 0;
    if ((a | b | c | d) === 0) {
      throw new RangeError('Prng.setState: all-zero state is invalid for xoshiro128**');
    }
    this.s0 = a;
    this.s1 = b;
    this.s2 = c;
    this.s3 = d;
  }

  /** Write 4 uint32 state words into a target Uint32Array at `offset`. */
  public writeTo(target: Uint32Array, offset = 0): void {
    if (offset < 0 || offset + 4 > target.length) {
      throw new RangeError('Prng.writeTo: target buffer too small');
    }
    target[offset] = this.s0;
    target[offset + 1] = this.s1;
    target[offset + 2] = this.s2;
    target[offset + 3] = this.s3;
  }

  /** Read 4 uint32 state words from a source Uint32Array at `offset`. */
  public readFrom(source: Uint32Array, offset = 0): void {
    if (offset < 0 || offset + 4 > source.length) {
      throw new RangeError('Prng.readFrom: source buffer too small');
    }
    this.setState(
      source[offset] ?? 0,
      source[offset + 1] ?? 0,
      source[offset + 2] ?? 0,
      source[offset + 3] ?? 0,
    );
  }

  /** Create an exact independent clone at the current generator state. */
  public clone(): Prng {
    const copy = new Prng(1);
    copy.setState(this.s0, this.s1, this.s2, this.s3);
    return copy;
  }

  /** Return FNV-1a 32-bit hash of the current PRNG state. */
  public hash(): number {
    let h: number = FNV1A_OFFSET_BASIS;
    h = fnv1aU32(h, this.s0);
    h = fnv1aU32(h, this.s1);
    h = fnv1aU32(h, this.s2);
    h = fnv1aU32(h, this.s3);
    return h;
  }
}
