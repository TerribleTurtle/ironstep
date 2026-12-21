import { inflateSync } from 'node:zlib';

// --- Minimal zero-dependency PNG decoder (8-bit RGB / RGBA) ---

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(buffer) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buffer[i] !== sig[i]) {
      throw new Error('Invalid PNG signature');
    }
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buffer.length) break;

    if (type === 'IHDR') {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const rgba = new Uint8Array(width * height * 4);
  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[inPos++];
    for (let x = 0; x < stride; x++) {
      const byte = raw[inPos++];
      const a = x >= bpp ? currRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`Unsupported PNG filter: ${filter}`);
      currRow[x] = val;
    }

    const rowOut = y * width * 4;
    for (let px = 0; px < width; px++) {
      const src = px * bpp;
      const dst = rowOut + px * 4;
      rgba[dst] = currRow[src];
      rgba[dst + 1] = currRow[src + 1];
      rgba[dst + 2] = currRow[src + 2];
      rgba[dst + 3] = bpp === 4 ? currRow[src + 3] : 255;
    }
    prevRow.set(currRow);
  }

  return { width, height, rgba };
}

export function samplePixel(png, px, py) {
  const cx = Math.max(0, Math.min(png.width - 1, Math.round(px)));
  const cy = Math.max(0, Math.min(png.height - 1, Math.round(py)));
  const idx = (cy * png.width + cx) * 4;
  return {
    r: png.rgba[idx],
    g: png.rgba[idx + 1],
    b: png.rgba[idx + 2],
    a: png.rgba[idx + 3],
  };
}

export function countPixelsNearCss(png, cssX, cssY, cssW, cssH, radiusCssPx, predicate) {
  const scaleX = png.width / cssW;
  const scaleY = png.height / cssH;
  const centerX = Math.round(cssX * scaleX);
  const centerY = Math.round(cssY * scaleY);
  const rx = Math.max(1, Math.round(radiusCssPx * scaleX));
  const ry = Math.max(1, Math.round(radiusCssPx * scaleY));

  let matches = 0;
  let total = 0;
  for (let y = Math.max(0, centerY - ry); y <= Math.min(png.height - 1, centerY + ry); y++) {
    for (let x = Math.max(0, centerX - rx); x <= Math.min(png.width - 1, centerX + rx); x++) {
      total++;
      if (predicate(samplePixel(png, x, y))) {
        matches++;
      }
    }
  }
  return { matches, total, centerRgb: samplePixel(png, centerX, centerY) };
}

export function countPixelsInBoxCss(png, x0, y0, x1, y1, cssW, cssH, predicate) {
  const scaleX = png.width / cssW;
  const scaleY = png.height / cssH;
  const px0 = Math.max(0, Math.floor(x0 * scaleX));
  const py0 = Math.max(0, Math.floor(y0 * scaleY));
  const px1 = Math.min(png.width - 1, Math.ceil(x1 * scaleX));
  const py1 = Math.min(png.height - 1, Math.ceil(y1 * scaleY));

  let matches = 0;
  for (let y = py0; y <= py1; y++) {
    for (let x = px0; x <= px1; x++) {
      if (predicate(samplePixel(png, x, y))) {
        matches++;
      }
    }
  }
  return matches;
}

export function findMatchingPoint(
  png,
  cssW,
  cssH,
  candidates,
  predicate,
  { radiusCssPx = 8, minMatchRatio = 0.92 } = {},
) {
  for (const pt of candidates) {
    const res = countPixelsNearCss(png, pt.x, pt.y, cssW, cssH, radiusCssPx, predicate);
    if (res.total > 0 && res.matches / res.total >= minMatchRatio) {
      return pt;
    }
  }
  return null;
}
