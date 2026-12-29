const EVEN_HEX_RE = /^(?:[0-9a-f]{2})*$/;

/** Encode a byte array as lowercase hexadecimal. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

/** Decode an even-length hexadecimal string into bytes, throwing `RangeError` on invalid input. */
export function hexToBytes(hex: string, label?: string): Uint8Array {
  const normalized = hex.toLowerCase();
  if (!EVEN_HEX_RE.test(normalized)) {
    throw new RangeError(
      label !== undefined ? `Invalid hex string for ${label}` : 'Invalid hex string',
    );
  }
  const out = new Uint8Array(normalized.length >>> 1);
  for (let i = 0; i < out.byteLength; i += 1) {
    out[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Concatenate byte chunks into a single `Uint8Array` (avoiding copies on 0–1 chunks). */
export function concatUint8Arrays(
  chunks: readonly Uint8Array[],
  totalLength?: number,
): Uint8Array {
  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1 && chunks[0] !== undefined) {
    return chunks[0];
  }
  let total = totalLength;
  if (total === undefined) {
    total = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      total += chunks[i]?.byteLength ?? 0;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (chunk !== undefined) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  return merged;
}

/** Exact byte-for-byte equality check for non-secret buffers (for secret comparison use `timingSafeEqualBytes`). */
export function byteArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}
