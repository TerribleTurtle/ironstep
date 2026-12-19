import { describe, expect, it } from 'vitest';
import { DIR8_DX, DIR8_DY, DIR_NONE } from './fixed.ts';
import {
  COST_BUILDING,
  COST_IMPASSABLE,
  COST_OPEN,
  COST_ROUGH,
  COST_WALL,
  FlowField,
  INTEGRATION_UNREACHABLE,
} from './flowField.ts';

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
    bld.setCost(1, 0, COST_BUILDING);
    bld.compute([bld.cellIndex(0, 0)]);
    expect(bld.getIntegration(1, 1)).toBe(20);

    const rough = new FlowField(3, 3);
    rough.setCost(1, 0, COST_ROUGH);
    rough.compute([rough.cellIndex(0, 0)]);
    expect(rough.getIntegration(1, 1)).toBe(14);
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
    a.setCost(4, 9, COST_BUILDING);
    b.setCost(4, 9, COST_BUILDING);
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
});
