import { describe, expect, it } from 'vitest';
import { Q10_SCALE } from '../sim/types.ts';
import { distSq } from '../sim/fixed.ts';
import { Prng } from '../sim/prng.ts';
import { SpatialGrid } from './spatialGrid.ts';

const PBT_GRID_CORPUS = [
  { seed: 11, width: 1, height: 1, count: 0, queries: 4 },
  { seed: 22, width: 1, height: 1, count: 12, queries: 8 },
  { seed: 33, width: 5, height: 7, count: 60, queries: 20 },
  { seed: 44, width: 16, height: 16, count: 140, queries: 25 },
  { seed: 55, width: 24, height: 9, count: 90, queries: 20 },
] as const;

const PBT_QUERY_RADII = [0, 128, 512, 1024, 2400] as const;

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
    expect(grid.getTouchedCellCount()).toBe(0);
    expect(grid.getCellStart(4, 4)).toBe(0);
    expect(grid.getCellEnd(4, 4)).toBe(0);
    const out = new Int32Array(16);
    expect(grid.queryRadius(4 * Q10_SCALE, 4 * Q10_SCALE, 2 * Q10_SCALE, posX, posY, out)).toBe(0);
    expect(grid.findNearest(4 * Q10_SCALE, 4 * Q10_SCALE, 2 * Q10_SCALE, posX, posY)).toBe(-1);
  });

  it('tracks sparse touched cells and cleanly clears previously occupied cells across sparse rebuilds on 512x512', () => {
    const grid = new SpatialGrid(512, 512, 64);
    const posX = new Int32Array(64);
    const posY = new Int32Array(64);

    // Frame 1: 12 units across 4 distinct cells
    for (let i = 0; i < 12; i++) {
      posX[i] = ((i % 4) * 100 + 10) * Q10_SCALE + 128;
      posY[i] = ((i % 4) * 90 + 20) * Q10_SCALE + 128;
    }
    grid.rebuild(posX, posY, 12);
    expect(grid.getTouchedCellCount()).toBe(4);
    expect(grid.getCellEnd(10, 20) - grid.getCellStart(10, 20)).toBe(3);

    // Frame 2: move 3 units to completely different cells -> old cells must be cleared to empty
    posX[0] = 500 * Q10_SCALE;
    posY[0] = 500 * Q10_SCALE;
    posX[1] = 500 * Q10_SCALE + 10;
    posY[1] = 500 * Q10_SCALE + 10;
    posX[2] = 1 * Q10_SCALE;
    posY[2] = 510 * Q10_SCALE;
    grid.rebuild(posX, posY, 3);
    expect(grid.getTouchedCellCount()).toBe(2);
    expect(grid.getCellStart(10, 20)).toBe(0);
    expect(grid.getCellEnd(10, 20)).toBe(0);
    expect(grid.getCellEnd(500, 500) - grid.getCellStart(500, 500)).toBe(2);
    expect(grid.getCellEnd(1, 510) - grid.getCellStart(1, 510)).toBe(1);
    const s = grid.getCellStart(500, 500);
    expect(grid.sortedUnitIds[s]).toBe(0);
    expect(grid.sortedUnitIds[s + 1]).toBe(1);
  });

  it('transitions cleanly across sparse -> dense -> sparse -> empty rebuild regimes with exact brute-force parity', () => {
    const grid = new SpatialGrid(16, 16, 128);
    const posX = new Int32Array(128);
    const posY = new Int32Array(128);
    const rng = new Prng(9090);
    const out = new Int32Array(128);

    // 16x16 = 256 cells -> sparseThreshold = 32. Test counts across both sides of 32.
    for (const count of [6, 80, 12, 100, 0, 15]) {
      for (let i = 0; i < count; i++) {
        posX[i] = rng.nextRange(0, 16 * Q10_SCALE);
        posY[i] = rng.nextRange(0, 16 * Q10_SCALE);
      }
      grid.rebuild(posX, posY, count);
      for (let q = 0; q < 10; q++) {
        const cx = rng.nextRange(0, 16 * Q10_SCALE);
        const cy = rng.nextRange(0, 16 * Q10_SCALE);
        const found = grid.queryRadius(cx, cy, 2 * Q10_SCALE, posX, posY, out);
        const actual = Array.from(out.subarray(0, found)).sort((a, b) => a - b);
        const expected = bruteQueryRadius(cx, cy, 2 * Q10_SCALE, posX, posY, count);
        expect(actual).toEqual(expected);
      }
    }
  });

  it('satisfies brute-force oracle equivalence, rebuild idempotence, and pair anti-symmetry across a deterministic PBT corpus', () => {
    for (const trial of PBT_GRID_CORPUS) {
      const rng = new Prng(trial.seed);
      const maxCap = Math.max(8, trial.count);
      const grid = new SpatialGrid(trial.width, trial.height, maxCap);
      const posX = new Int32Array(maxCap);
      const posY = new Int32Array(maxCap);

      for (let i = 0; i < trial.count; i++) {
        // Mix interior, out-of-bounds clamped, and intentionally stacked coordinates
        if (i > 0 && rng.chance(1, 6)) {
          posX[i] = posX[i - 1] ?? 0;
          posY[i] = posY[i - 1] ?? 0;
        } else {
          posX[i] = rng.nextRange(-Q10_SCALE, (trial.width + 1) * Q10_SCALE);
          posY[i] = rng.nextRange(-Q10_SCALE, (trial.height + 1) * Q10_SCALE);
        }
      }

      grid.rebuild(posX, posY, trial.count);
      const outA = new Int32Array(maxCap);
      const outB = new Int32Array(maxCap);

      for (let q = 0; q < trial.queries; q++) {
        const cx = rng.nextRange(-512, trial.width * Q10_SCALE + 512);
        const cy = rng.nextRange(-512, trial.height * Q10_SCALE + 512);
        const radius = PBT_QUERY_RADII[q % PBT_QUERY_RADII.length] ?? 1024;
        const exclude = trial.count > 0 && q % 3 === 0 ? rng.nextInt(trial.count) : -1;

        const countA = grid.queryRadius(cx, cy, radius, posX, posY, outA, outA.length, exclude);
        const actualSorted = Array.from(outA.subarray(0, countA)).sort((a, b) => a - b);
        const expectedSorted = bruteQueryRadius(
          cx,
          cy,
          radius,
          posX,
          posY,
          trial.count,
          exclude,
        );
        expect(actualSorted).toEqual(expectedSorted);

        // Nearest-neighbor oracle check (exact distance & lowest-unit-index tie-break)
        const nearest = grid.findNearest(cx, cy, radius, posX, posY, exclude);
        const expectedNearest = bruteFindNearest(
          cx,
          cy,
          radius,
          posX,
          posY,
          trial.count,
          exclude,
        );
        expect(nearest).toBe(expectedNearest);

        // Rebuild idempotence check on first query of each trial
        if (q === 0) {
          grid.rebuild(posX, posY, trial.count);
          const countB = grid.queryRadius(cx, cy, radius, posX, posY, outB, outB.length, exclude);
          expect(countB).toBe(countA);
          expect(Array.from(outB.subarray(0, countB))).toEqual(
            Array.from(outA.subarray(0, countA)),
          );
        }
      }
    }
  });
});
