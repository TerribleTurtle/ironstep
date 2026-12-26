import { describe, expect, it } from 'vitest';
import { DIR8_DX, DIR8_DY, DIR8_STEP_COST, DIR_NONE } from '../sim/fixed.ts';
import {
  CORNER_BLOCK_COST,
  COST_OBSTACLE,
  COST_IMPASSABLE,
  COST_OPEN,
  COST_ROUGH,
  COST_WALL,
  FlowField,
  INTEGRATION_UNREACHABLE,
} from './flowField.ts';
import { Prng } from '../sim/prng.ts';

const PBT_FLOW_CORPUS = [
  { seed: 101, width: 6, height: 6, goals: 1 },
  { seed: 202, width: 9, height: 7, goals: 2 },
  { seed: 303, width: 12, height: 10, goals: 3 },
  { seed: 404, width: 15, height: 15, goals: 4 },
  { seed: 505, width: 1, height: 12, goals: 1 },
  { seed: 606, width: 12, height: 1, goals: 2 },
] as const;

const PBT_COST_PALETTE = [
  0,
  COST_OPEN,
  COST_OPEN,
  COST_ROUGH,
  COST_OBSTACLE,
  COST_WALL,
  COST_IMPASSABLE,
] as const;

function traceToGoal(
  field: FlowField,
  startX: number,
  startY: number,
  maxSteps = 200,
): { readonly reached: boolean; readonly path: readonly [number, number][] } {
  const path: [number, number][] = [[startX, startY]];
  let x = startX;
  let y = startY;

  for (let step = 0; step < maxSteps; step++) {
    if (field.getIntegration(x, y) === 0) {
      return { reached: true, path };
    }
    const dir = field.getDirection(x, y);
    if (dir === DIR_NONE) {
      return { reached: false, path };
    }
    x += DIR8_DX[dir] ?? 0;
    y += DIR8_DY[dir] ?? 0;
    path.push([x, y]);
  }
  return { reached: false, path };
}

describe('flowField.ts breachable octile Dijkstra flow field', () => {
  it('computes exact octile integration distances on an open grid', () => {
    const field = new FlowField(5, 5);
    field.compute([field.cellIndex(2, 2)]);

    expect(field.getIntegration(2, 2)).toBe(0);
    expect(field.getDirection(2, 2)).toBe(DIR_NONE);

    // Orthogonal distance = 10, diagonal distance = 14
    expect(field.getIntegration(2, 1)).toBe(10);
    expect(field.getIntegration(3, 2)).toBe(10);
    expect(field.getIntegration(3, 3)).toBe(14);
    expect(field.getIntegration(0, 0)).toBe(28); // 2 diagonal steps

    const trace = traceToGoal(field, 0, 0);
    expect(trace.reached).toBe(true);
    expect(trace.path.length).toBe(3); // (0,0) -> (1,1) -> (2,2)

    const vec = new Int32Array(2);
    expect(field.sampleVectorQ10(0, 0, vec, 0)).toBe(true);
    expect(vec[0]).toBe(724);
    expect(vec[1]).toBe(724);
    expect(field.sampleVectorQ10(2, 2, vec, 0)).toBe(false);
    expect(vec[0]).toBe(0);
    expect(vec[1]).toBe(0);
    expect(field.sampleVectorQ10(-1, 0, vec, 0)).toBe(false);
  });

  it('enforces the corner-cutting guard around walls, buildings, and cliffs', () => {
    // Diagonal checkerboard wall barrier separating (0,0) from goal (1,1):
    //   (0,0) open   (1,0) WALL
    //   (0,1) WALL   (1,1) goal
    const field = new FlowField(4, 4);
    field.setCost(1, 0, COST_IMPASSABLE);
    field.setCost(0, 1, COST_IMPASSABLE);
    field.compute([field.cellIndex(1, 1)]);

    // (0,0) must NOT cut diagonally through the two impassable flanks
    expect(field.getIntegration(0, 0)).toBe(INTEGRATION_UNREACHABLE);
    expect(field.getDirection(0, 0)).toBe(DIR_NONE);

    // Single wall corner: goal (0,0), wall at (1,0), open at (0,1), (1,1), (2,0), (2,1)
    const corner = new FlowField(4, 4);
    corner.setCost(1, 0, COST_WALL);
    corner.compute([corner.cellIndex(0, 0)]);

    // (1,1) must NOT cut diagonally to (0,0) past the wall at (1,0);
    // it must go via (0,1) -> (0,0), costing 10 + 10 = 20 instead of 14.
    expect(corner.getIntegration(1, 1)).toBe(20);
    expect(corner.getDirection(1, 1)).toBe(3); // West -> (0,1)

    // (2,0) must go South to (2,1) rather than SW diagonally past wall (1,0)
    expect(corner.getDirection(2, 0)).toBe(2); // South -> (2,1)
    expect(corner.getIntegration(2, 0)).toBe(40);

    // Building (cost 12) also blocks corner cutting, while rough terrain (cost 2) allows diagonal
    const bld = new FlowField(3, 3);
    bld.setCost(1, 0, COST_OBSTACLE);
    bld.compute([bld.cellIndex(0, 0)]);
    expect(bld.getIntegration(1, 1)).toBe(20);

    const rough = new FlowField(3, 3);
    rough.setCost(1, 0, COST_ROUGH);
    rough.compute([rough.cellIndex(0, 0)]);
    expect(rough.getIntegration(1, 1)).toBe(14);
  });

  it('respects custom cornerBlockCost thresholds and validates out-of-range thresholds', () => {
    // Raising cornerBlockCost to COST_WALL allows diagonal cornering past COST_OBSTACLE while blocking COST_WALL
    const wallOnly = new FlowField(3, 3, COST_WALL);
    expect(wallOnly.cornerBlockCost).toBe(COST_WALL);
    wallOnly.setCost(1, 0, COST_OBSTACLE);
    wallOnly.compute([wallOnly.cellIndex(0, 0)]);
    expect(wallOnly.getIntegration(1, 1)).toBe(14);
    expect(wallOnly.getDirection(1, 1)).toBe(7); // NW diagonal directly to (0,0)

    wallOnly.setCost(1, 0, COST_WALL);
    wallOnly.compute([wallOnly.cellIndex(0, 0)]);
    expect(wallOnly.getIntegration(1, 1)).toBe(20);
    expect(wallOnly.getDirection(1, 1)).toBe(3); // West around wall flank

    // Lowering cornerBlockCost to COST_ROUGH blocks diagonal cornering past rough tiles
    const strictRough = new FlowField(3, 3, COST_ROUGH);
    expect(strictRough.cornerBlockCost).toBe(COST_ROUGH);
    strictRough.setCost(1, 0, COST_ROUGH);
    strictRough.compute([strictRough.cellIndex(0, 0)]);
    expect(strictRough.getIntegration(1, 1)).toBe(20);
    expect(strictRough.getDirection(1, 1)).toBe(3);

    expect(() => new FlowField(3, 3, 0)).toThrow(RangeError);
    expect(() => new FlowField(3, 3, COST_IMPASSABLE + 1)).toThrow(RangeError);
    expect(() => new FlowField(3, 3, 2.5)).toThrow(RangeError);
  });

  it('funnels around open chokes and breaches through completely sealed walls', () => {
    // 7x5 grid, goal at (1, 2). Vertical wall at x = 3.
    const field = new FlowField(7, 5);
    for (let y = 0; y < 5; y++) {
      field.setCost(3, y, COST_WALL);
    }
    // Leave an open choke at (3, 0)
    field.setCost(3, 0, COST_OPEN);
    field.compute([field.cellIndex(1, 2)]);

    // Unit at (5, 2) should route north through the open choke (3, 0) instead of paying wall cost 300
    const chokeTrace = traceToGoal(field, 5, 2);
    expect(chokeTrace.reached).toBe(true);
    expect(chokeTrace.path.some(([x, y]) => x === 3 && y === 0)).toBe(true);
    expect(chokeTrace.path.some(([x, y]) => x === 3 && y === 2)).toBe(false);

    // Now SEAL the choke at (3, 0) with a breachable wall
    field.setCost(3, 0, COST_WALL);
    field.compute([field.cellIndex(1, 2)]);

    // Exterior tiles must STILL have finite integration and route straight through shortest wall cell (3, 2)
    expect(field.getIntegration(5, 2)).toBeLessThan(INTEGRATION_UNREACHABLE);
    const breachTrace = traceToGoal(field, 5, 2);
    expect(breachTrace.reached).toBe(true);
    expect(breachTrace.path.some(([x, y]) => x === 3 && y === 2)).toBe(true);

    // Replacing the sealed wall with truly impassable cliffs leaves exterior unreachable
    for (let y = 0; y < 5; y++) {
      field.setCost(3, y, COST_IMPASSABLE);
    }
    field.compute([field.cellIndex(1, 2)]);
    expect(field.getIntegration(5, 2)).toBe(INTEGRATION_UNREACHABLE);
    expect(field.getDirection(5, 2)).toBe(DIR_NONE);
  });

  it('produces bit-identical multi-goal fields regardless of goal input ordering', () => {
    const a = new FlowField(16, 16);
    const b = new FlowField(16, 16);

    // Add identical mixed obstacles (walls, buildings, cliffs, rough)
    for (let y = 3; y < 12; y++) {
      a.setCost(7, y, COST_WALL);
      b.setCost(7, y, COST_WALL);
    }
    a.setCost(7, 7, COST_IMPASSABLE);
    b.setCost(7, 7, COST_IMPASSABLE);
    a.setCost(4, 9, COST_OBSTACLE);
    b.setCost(4, 9, COST_OBSTACLE);
    a.setCost(11, 5, COST_ROUGH);
    b.setCost(11, 5, COST_ROUGH);

    const g1 = a.cellIndex(2, 2);
    const g2 = a.cellIndex(13, 13);
    const g3 = a.cellIndex(13, 2);

    a.compute([g1, g2, g3]);
    b.compute(new Int32Array([g3, g1, g2, g1])); // permuted + duplicate

    expect(a.integrationField).toEqual(b.integrationField);
    expect(a.flowDir).toEqual(b.flowDir);
    expect(a.hash()).toBe(b.hash());

    // Cells near g1 route to g1; cells near g2 route to g2
    const traceNear1 = traceToGoal(a, 1, 4);
    expect(traceNear1.reached).toBe(true);
    expect(traceNear1.path[traceNear1.path.length - 1]).toEqual([2, 2]);

    const traceNear2 = traceToGoal(a, 14, 11);
    expect(traceNear2.reached).toBe(true);
    expect(traceNear2.path[traceNear2.path.length - 1]).toEqual([13, 13]);
  });

  it('handles thick multi-layer walls without Uint16 wraparound', () => {
    // 25x3 corridor filled with 22 consecutive walls (cost = 30 * 10 = 300 each -> 6,600+ easily;
    // even 250 walls = 75,000 > Uint16 max 65,535!)
    const width = 260;
    const field = new FlowField(width, 1);
    for (let x = 1; x < width; x++) {
      field.setCost(x, 0, COST_WALL);
    }
    field.compute([0]);

    // 259 walls * 30 * 10 = 77,700 (> 65,535!)
    expect(field.getIntegration(259, 0)).toBe(259 * COST_WALL * 10);
    expect(field.getDirection(259, 0)).toBe(3); // West
  });

  it('clamps zero tile costs to COST_OPEN in setCost, fillCost, and compute', () => {
    const field = new FlowField(5, 3);
    field.fillCost(0);
    expect(field.getCost(0, 0)).toBe(COST_OPEN);

    field.setCost(2, 1, 0);
    expect(field.getCost(2, 1)).toBe(COST_OPEN);

    // Direct typed-array zero mutation must still produce strictly monotonic integration and valid flowDir
    field.costField[field.cellIndex(3, 1)] = 0;
    field.costField[field.cellIndex(4, 1)] = 0;
    field.compute([field.cellIndex(0, 1)]);

    expect(field.getIntegration(3, 1)).toBe(30);
    expect(field.getIntegration(4, 1)).toBe(40);
    expect(field.getDirection(3, 1)).toBe(3); // West
    expect(field.getDirection(4, 1)).toBe(3); // West
    expect(traceToGoal(field, 4, 1).reached).toBe(true);
  });

  it('satisfies algebraic optimality, strict descent, corner-guard, and goal-permutation properties across a deterministic PBT corpus', () => {
    for (const trial of PBT_FLOW_CORPUS) {
      const rng = new Prng(trial.seed);
      const a = new FlowField(trial.width, trial.height);
      const b = new FlowField(trial.width, trial.height);

      for (let i = 0; i < a.size; i++) {
        const rawCost = PBT_COST_PALETTE[rng.nextInt(PBT_COST_PALETTE.length)] ?? COST_OPEN;
        // Write directly to also exercise raw 0-cost defense inside compute()
        a.costField[i] = rawCost;
        b.costField[i] = rawCost;
      }

      const goals: number[] = [];
      for (let g = 0; g < trial.goals; g++) {
        const cell = rng.nextInt(a.size);
        a.costField[cell] = COST_OPEN;
        b.costField[cell] = COST_OPEN;
        goals.push(cell);
      }

      // Permuted + duplicated goal order must produce identical integration, flowDir, and hash
      const reversedWithDup = [...goals].reverse();
      const firstGoal = goals[0];
      if (firstGoal !== undefined) {
        reversedWithDup.push(firstGoal);
      }
      a.compute(goals);
      b.compute(reversedWithDup);
      expect(a.integrationField).toEqual(b.integrationField);
      expect(a.flowDir).toEqual(b.flowDir);
      expect(a.hash()).toBe(b.hash());

      // Check every cell for Bellman relaxation optimality, strict descent, corner-cutting, and cycle-freedom
      for (let y = 0; y < a.height; y++) {
        for (let x = 0; x < a.width; x++) {
          const cell = y * a.width + x;
          const cost = a.costField[cell] ?? COST_IMPASSABLE;
          const curInt = a.integrationField[cell] ?? INTEGRATION_UNREACHABLE;
          const dir = a.flowDir[cell] ?? DIR_NONE;

          if (cost === COST_IMPASSABLE) {
            expect(curInt).toBe(INTEGRATION_UNREACHABLE);
            expect(dir).toBe(DIR_NONE);
            continue;
          }

          if (curInt === 0) {
            expect(dir).toBe(DIR_NONE);
          } else if (curInt < INTEGRATION_UNREACHABLE) {
            // Reachable non-goal cell must have a valid direction to a strictly lower neighbor
            expect(dir).toBeGreaterThanOrEqual(0);
            expect(dir).toBeLessThanOrEqual(7);
            const nx = x + (DIR8_DX[dir] ?? 0);
            const ny = y + (DIR8_DY[dir] ?? 0);
            expect(a.inBounds(nx, ny)).toBe(true);
            expect(a.getIntegration(nx, ny)).toBeLessThan(curInt);

            if (dir >= 4) {
              expect(a.costField[y * a.width + nx] ?? COST_IMPASSABLE).toBeLessThan(
                CORNER_BLOCK_COST,
              );
              expect(a.costField[ny * a.width + x] ?? COST_IMPASSABLE).toBeLessThan(
                CORNER_BLOCK_COST,
              );
            }

            // Tracing flowDir must terminate at a goal within a.size steps (cycle-free)
            expect(traceToGoal(a, x, y, a.size + 1).reached).toBe(true);
          } else {
            expect(dir).toBe(DIR_NONE);
          }

          // Bellman optimality: no valid outgoing edge from a reachable cell can relax a neighbor
          if (curInt < INTEGRATION_UNREACHABLE) {
            for (let d = 0; d < 8; d++) {
              const nx = x + (DIR8_DX[d] ?? 0);
              const ny = y + (DIR8_DY[d] ?? 0);
              if (!a.inBounds(nx, ny)) continue;
              const nCell = ny * a.width + nx;
              const rawNCost = a.costField[nCell] ?? COST_IMPASSABLE;
              if (rawNCost === COST_IMPASSABLE) continue;
              if (d >= 4) {
                const fx = a.costField[y * a.width + nx] ?? COST_IMPASSABLE;
                const fy = a.costField[ny * a.width + x] ?? COST_IMPASSABLE;
                if (fx >= CORNER_BLOCK_COST || fy >= CORNER_BLOCK_COST) continue;
              }
              const effCost = rawNCost === 0 ? COST_OPEN : rawNCost;
              const expectedMax = curInt + effCost * (DIR8_STEP_COST[d] ?? 10);
              expect(a.integrationField[nCell]).toBeLessThanOrEqual(expectedMax);
            }
          }
        }
      }
    }
  });

  it('produces bit-exact integrationField, flowDir, and hash on coalesced updateDirty() across randomized wall/breach/impassable/goal mutations', () => {
    const scenarios = [
      { seed: 7001, width: 12, height: 12, goals: 1, rounds: 40 },
      { seed: 7002, width: 16, height: 11, goals: 3, rounds: 40 },
      { seed: 7003, width: 24, height: 24, goals: 2, rounds: 35 },
      { seed: 7004, width: 1, height: 14, goals: 2, rounds: 20 },
    ] as const;

    for (const sc of scenarios) {
      const rng = new Prng(sc.seed);
      const inc = new FlowField(sc.width, sc.height);
      const ref = new FlowField(sc.width, sc.height);

      for (let i = 0; i < inc.size; i++) {
        const c = PBT_COST_PALETTE[rng.nextInt(PBT_COST_PALETTE.length)] ?? COST_OPEN;
        const norm = c === 0 ? COST_OPEN : c;
        inc.costField[i] = norm;
        ref.costField[i] = norm;
      }

      const goals: number[] = [];
      for (let g = 0; g < sc.goals; g++) {
        goals.push(rng.nextInt(inc.size));
      }

      inc.compute(goals);
      ref.compute(goals);
      expect(inc.hash()).toBe(ref.hash());

      // No-op updateDirty should touch 0 cells
      expect(inc.updateDirty(goals)).toBe(0);
      expect(inc.hash()).toBe(ref.hash());

      for (let r = 0; r < sc.rounds; r++) {
        // Coalesce 1..8 mutations (including brush rectangles, goal tiles, impassable toggles, and raw costField + markDirtyCell)
        const edits = 1 + rng.nextInt(8);
        for (let e = 0; e < edits; e++) {
          const x = rng.nextInt(sc.width);
          const y = rng.nextInt(sc.height);
          const rawC = PBT_COST_PALETTE[rng.nextInt(PBT_COST_PALETTE.length)] ?? COST_OPEN;
          if (e === 0 && r % 7 === 0) {
            // Exercise direct costField write + markDirtyCell (including raw 0 cost)
            const idx = y * sc.width + x;
            inc.costField[idx] = rawC;
            ref.costField[idx] = rawC;
            inc.markDirtyCell(idx);
          } else {
            inc.setCost(x, y, rawC);
            ref.setCost(x, y, rawC);
          }
        }

        // Occasionally mutate a goal tile directly (impassable <-> passable)
        if (r % 5 === 0) {
          const gCell = goals[r % goals.length] ?? 0;
          const gx = gCell % sc.width;
          const gy = Math.trunc(gCell / sc.width);
          const nextCost = (r & 1) === 0 ? COST_IMPASSABLE : COST_OPEN;
          inc.setCost(gx, gy, nextCost);
          ref.setCost(gx, gy, nextCost);
        }

        // Occasionally permute goals or switch goals to verify automatic fallback
        const passGoals =
          r % 13 === 0
            ? [rng.nextInt(inc.size)]
            : r % 4 === 0
              ? [...goals].reverse()
              : goals;
        if (r % 13 === 0) {
          goals.length = 0;
          goals.push(passGoals[0] ?? 0);
        }

        inc.updateDirty(passGoals);
        ref.compute(passGoals);

        expect(inc.integrationField).toEqual(ref.integrationField);
        expect(inc.flowDir).toEqual(ref.flowDir);
        expect(inc.hash()).toBe(ref.hash());
        expect(inc.getDirtyCellCount()).toBe(0);
      }
    }
  });

  it('repairs a localized wall brush on 128x128 while touching far fewer cells than a full rebuild', () => {
    const inc = new FlowField(128, 128);
    const ref = new FlowField(128, 128);
    const goal = 64 * 128 + 64;
    inc.compute([goal]);
    ref.compute([goal]);

    // Paint a small wall patch far from the center so its shadow cone is small
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        inc.setCost(110 + dx, 64 + dy, COST_WALL);
        ref.setCost(110 + dx, 64 + dy, COST_WALL);
      }
    }
    expect(inc.getDirtyCellCount()).toBe(25);
    const updated = inc.updateDirty([goal]);
    ref.compute([goal]);

    expect(updated).toBeGreaterThan(25);
    expect(updated).toBeLessThan(inc.size / 4);
    expect(inc.integrationField).toEqual(ref.integrationField);
    expect(inc.flowDir).toEqual(ref.flowDir);
    expect(inc.hash()).toBe(ref.hash());
  });
});
