import { describe, expect, it } from 'vitest';
import {
  byteArraysEqual,
  bytesToHex,
  concatUint8Arrays,
  hexToBytes,
} from './bytes.ts';

describe('sim/bytes shared byte and hex helpers', () => {
  it('roundtrips bytesToHex and hexToBytes and rejects malformed hex', () => {
    expect(bytesToHex(new Uint8Array(0))).toBe('');
    expect(bytesToHex(new Uint8Array([0x00, 0x0a, 0x7f, 0xff]))).toBe('000a7fff');
    expect(hexToBytes('')).toEqual(new Uint8Array(0));
    expect(hexToBytes('000A7fFF')).toEqual(new Uint8Array([0x00, 0x0a, 0x7f, 0xff]));

    expect(() => hexToBytes('abc')).toThrow(/Invalid hex string/);
    expect(() => hexToBytes('zz', 'configHex')).toThrow(
      'Invalid hex string for configHex',
    );
    expect(() => hexToBytes(' 00')).toThrow(RangeError);
  });

  it('concatenates byte chunks without extra copies for 0-1 chunks', () => {
    expect(concatUint8Arrays([])).toEqual(new Uint8Array(0));
    const single = new Uint8Array([1, 2, 3]);
    expect(concatUint8Arrays([single])).toBe(single);
    expect(
      concatUint8Arrays([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]),
    ).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    expect(
      concatUint8Arrays([new Uint8Array([9]), new Uint8Array([8])], 2),
    ).toEqual(new Uint8Array([9, 8]));
  });

  it('compares byte arrays accurately', () => {
    expect(byteArraysEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(
      true,
    );
    expect(byteArraysEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(
      false,
    );
    expect(byteArraysEqual(new Uint8Array([1, 2]), new Uint8Array([1]))).toBe(
      false,
    );
  });
});
