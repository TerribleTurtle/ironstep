import { describe, expect, it } from 'vitest';
import { Q10_SCALE } from './types.ts';
import { distSq } from './fixed.ts';
import { Prng } from './prng.ts';
import { SpatialGrid } from './spatialGrid.ts';

function bruteQueryRadius(
  centerX: number,
  centerY: number,
  radiusQ10: number,
  posX: Int32Array,
  posY: Int32Array,
  activeCount: number,
  excludeUnitId = -1,
): number[] {
  const rSq = radiusQ10 * radiusQ10;
  const result: number[] = [];
  for (let i = 0; i < activeCount; i++) {
    if (i === excludeUnitId) continue;
    const dx = (posX[i] ?? 0) - centerX;
    const dy = (posY[i] ?? 0) - centerY;
    if (distSq(dx, dy) <= rSq) {
      result.push(i);
    }
  }
  return result;
}

function bruteFindNearest(
  centerX: number,
  centerY: number,
  maxRadiusQ10: number,
  posX: Int32Array,
  posY: Int32Array,
  activeCount: number,
  excludeUnitId = -1,
): number {
  const rSq = maxRadiusQ10 * maxRadiusQ10;
  let bestId = -1;
  let bestDistSq = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < activeCount; i++) {
    if (i === excludeUnitId) continue;
    const dx = (posX[i] ?? 0) - centerX;
    const dy = (posY[i] ?? 0) - centerY;
    const dSq = distSq(dx, dy);
    if (dSq <= rSq && (dSq < bestDistSq || (dSq === bestDistSq && (bestId === -1 || i < bestId)))) {
      bestDistSq = dSq;
      bestId = i;
    }
  }
  return bestId;
}

describe('spatialGrid.ts 0-GC counting-sort uniform spatial grid', () => {
  it('matches brute-force radius queries and nearest-neighbor selection across random scenes', () => {
    const width = 32;
    const height = 32;
    const activeCount = 400;
    const grid = new SpatialGrid(width, height, 512);
    const rng = new Prng(4242);

    const posX = new Int32Array(512);
    const posY = new Int32Array(512);
    for (let i = 0; i < activeCount; i++) {
      // Include edge/out-of-bounds clamped coordinates too
      posX[i] = rng.nextRange(-512, width * Q10_SCALE + 512);
      posY[i] = rng.nextRange(-512, height * Q10_SCALE + 512);
    }

    grid.rebuild(posX, posY, activeCount);

    const out = new Int32Array(512);
    const radii = [256, 1024, 2560, 5120];
    for (let q = 0; q < 60; q++) {
      const cx = rng.nextRange(0, width * Q10_SCALE);
      const cy = rng.nextRange(0, height * Q10_SCALE);
      const radius = radii[q % radii.length] ?? 1024;
      const exclude = q % 5 === 0 ? rng.nextInt(activeCount) : -1;

      const count = grid.queryRadius(cx, cy, radius, posX, posY, out, out.length, exclude);
      const actual = Array.from(out.subarray(0, count)).sort((a, b) => a - b);
      const expected = bruteQueryRadius(cx, cy, radius, posX, posY, activeCount, exclude);
      expect(actual).toEqual(expected);

      const nearest = grid.findNearest(cx, cy, radius, posX, posY, exclude);
      const expectedNearest = bruteFindNearest(cx, cy, radius, posX, posY, activeCount, exclude);
      expect(nearest).toBe(expectedNearest);
    }
  });

  it('breaks equidistant nearest-neighbor ties strictly by lowest unit index', () => {
    const grid = new SpatialGrid(16, 16, 16);
    const posX = new Int32Array(16);
    const posY = new Int32Array(16);

    const center = 8 * Q10_SCALE;
    // Four units at exact same distance (1 tile) in 4 different cells
    posX[0] = center;
    posY[0] = center + Q10_SCALE; // South (higher cell index)
    posX[1] = center;
    posY[1] = center - Q10_SCALE; // North (lower cell index)
    posX[2] = center + Q10_SCALE;
    posY[2] = center;
    posX[3] = center - Q10_SCALE;
    posY[3] = center;

    grid.rebuild(posX, posY, 4);
    // Unit 0 must win over Unit 1 even though Unit 1 is in an earlier row-major cell!
    expect(grid.findNearest(center, center, 2 * Q10_SCALE, posX, posY)).toBe(0);
    // Excluding 0 -> Unit 1 must win
    expect(grid.findNearest(center, center, 2 * Q10_SCALE, posX, posY, 0)).toBe(1);
  });

  it('applies anti-symmetric deterministic separation on zero-distance stacked units', () => {
    const grid = new SpatialGrid(16, 16, 16);
    const posX = new Int32Array(16);
    const posY = new Int32Array(16);

    // Test multiple unit-ID pairs covering cardinal and diagonal tie-break directions
    for (const [a, b] of [[0, 1], [1, 2], [2, 5], [3, 7]] as const) {
      const count = b + 1;
      for (let i = 0; i < count; i++) {
        // Park other units far away so only (a, b) interact
        posX[i] = 15 * Q10_SCALE;
        posY[i] = 15 * Q10_SCALE;
      }
      posX[a] = 5 * Q10_SCALE + 512;
      posY[a] = 5 * Q10_SCALE + 512;
      posX[b] = 5 * Q10_SCALE + 512;
      posY[b] = 5 * Q10_SCALE + 512;

      grid.rebuild(posX, posY, count);

      const fa = new Int32Array(2);
      const fb = new Int32Array(2);
      const na = grid.computeSeparationQ10(a, posX, posY, 768, 8, fa, 0);
      const nb = grid.computeSeparationQ10(b, posX, posY, 768, 8, fb, 0);

      expect(na).toBe(1);
      expect(nb).toBe(1);
      // Non-zero push so units separate instead of collapsing into a singularity
      expect((fa[0] ?? 0) !== 0 || (fa[1] ?? 0) !== 0).toBe(true);
      // Exact anti-symmetry: fa + fb === (0, 0)
      expect((fa[0] ?? 0) + (fb[0] ?? 0)).toBe(0);
      expect((fa[1] ?? 0) + (fb[1] ?? 0)).toBe(0);
    }

    // Non-zero distance separation pushes units directly apart with anti-symmetric falloff
    posX[0] = 4 * Q10_SCALE;
    posY[0] = 4 * Q10_SCALE;
    posX[1] = 4 * Q10_SCALE + 384;
    posY[1] = 4 * Q10_SCALE;
    grid.rebuild(posX, posY, 2);
    const f0 = new Int32Array(2);
    const f1 = new Int32Array(2);
    expect(grid.computeSeparationQ10(0, posX, posY, 768, 8, f0, 0)).toBe(1);
    expect(grid.computeSeparationQ10(1, posX, posY, 768, 8, f1, 0)).toBe(1);
    expect(f0[0]).toBe(-512); // half radius away => weight 512, pushing west
    expect(f0[1]).toBe(0);
    expect(f1[0]).toBe(512); // pushing east
    expect(f1[1]).toBe(0);
  });

  it('respects neighbor cap and cleanly clears previous counts across rebuilds', () => {
    const grid = new SpatialGrid(8, 8, 32);
    const posX = new Int32Array(32);
    const posY = new Int32Array(32);

    // Pack 20 units into the same cell
    for (let i = 0; i < 20; i++) {
      posX[i] = 4 * Q10_SCALE + i * 10;
      posY[i] = 4 * Q10_SCALE + i * 5;
    }

    grid.rebuild(posX, posY, 20);
    const force = new Int32Array(2);
    const count = grid.computeSeparationQ10(0, posX, posY, Q10_SCALE, 6, force, 0);
    expect(count).toBe(6);

    // Rebuild with 0 active units -> empty queries
    grid.rebuild(posX, posY, 0);
    const out = new Int32Array(16);
    expect(grid.queryRadius(4 * Q10_SCALE, 4 * Q10_SCALE, 2 * Q10_SCALE, posX, posY, out)).toBe(0);
    expect(grid.findNearest(4 * Q10_SCALE, 4 * Q10_SCALE, 2 * Q10_SCALE, posX, posY)).toBe(-1);
  });
});
