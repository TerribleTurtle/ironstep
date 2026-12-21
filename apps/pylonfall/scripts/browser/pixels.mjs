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

// Color predicates matching PixiSwarmRenderer theme.ts palette
export const isCoreCyan = ({ r, g, b }) => b >= 180 && g >= 130 && r <= 200 && b - r >= 25;
// Full-HP wall fill (#4d7aa6) & bevel (#7eb2e0); excludes bright sky-blue hover outline (#38bdf8, b>=220)
export const isWallBlue = ({ r, g, b }) =>
  b >= 115 && b <= 235 && g >= 85 && g <= 190 && r >= 55 && r <= 145 && b - r >= 22;
// Powered Relay Pylon indigo/cyan beacon (#6366f1 / #67e8f9)
export const isPylonIndigo = ({ r, g, b }) => b >= 195 && r >= 75 && r <= 235 && b - g >= 20;
// Powered Pulse Turret emerald (#10b981 / #6ee7b7) & pulse bolt FX (#34d399)
export const isPulseEmerald = ({ r, g, b }) => g >= 145 && r <= 130 && b >= 90 && g - r >= 45;
// Enemy archetypes sharing the single procedural atlas:
// Swarmer (#f97316 orange), Armored Breaker (#dc2626 crimson), Runner (#d946ef magenta)
export const isUnitEmber = ({ r, g, b }) => r >= 185 && g >= 70 && g <= 195 && b <= 75;
export const isUnitBreaker = ({ r, g, b }) => r >= 165 && g <= 65 && b <= 75 && r - g >= 105;
export const isUnitRunner = ({ r, g, b }) =>
  r >= 155 && b >= 165 && g <= 140 && r - g >= 45 && b - g >= 55;
export const isOpenTerrain = ({ r, g, b }) => r <= 36 && g <= 46 && b <= 58;
export const isRoughTerrain = ({ r, g, b }) =>
  r >= 20 && r <= 82 && g >= 35 && g <= 112 && b >= 25 && b <= 92 && g > b && g > r;
export const isBuildableFloor = (px) => isOpenTerrain(px) || isRoughTerrain(px);
// Spawn Portal pad & idle pulsing ultraviolet/indigo beacon (#4c1d95 / #7c3aed / #8b5cf6 / #a78bfa)
export const isPortalViolet = ({ r, g, b }) =>
  b >= 130 && r >= 70 && b - g >= 45 && r - g >= 18;
// Starter Ore Vein amber crystals (#d98a16 / #f5b731)
export const isStarterOreAmber = ({ r, g, b }) =>
  r >= 170 && g >= 110 && g <= 220 && b <= 95 && r - b >= 95;
// Live cyan dashed power-link preview (#34d2f7 / #38bdf8) between Core/Pylon and hovered building
export const isPowerPreviewCyan = ({ r, g, b }) =>
  b >= 150 && g >= 115 && r <= 135 && b - r >= 45;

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

export function findOpenTerrainPoint(png, cssW, cssH, candidates, predicate = isOpenTerrain) {
  for (const pt of candidates) {
    const res = countPixelsNearCss(png, pt.x, pt.y, cssW, cssH, 8, predicate);
    if (res.total > 0 && res.matches / res.total >= 0.92) {
      return pt;
    }
  }
  return null;
}
