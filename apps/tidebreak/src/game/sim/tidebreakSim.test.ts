import { describe, expect, it } from 'vitest';
import { runDeterminismCheck } from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE, digestsEqual } from '@terribleturtles/ironstep/sim';
import {
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  MATCH_ACTIVE,
  MATCH_DEFEAT,
  MATCH_VICTORY,
  MAX_UNIT_CAP,
  STRUCT_HIVE,
  STRUCT_STRIDE_I32,
  TIDEBREAK_DIGEST_LABELS,
  createDefaultTidebreakConfig,
} from './config.ts';
import type { TidebreakCommand, TidebreakConfig } from './config.ts';
import { createTidebreakSim } from './tidebreakSim.ts';

function makeCommands(tick: number, gridSize: number): readonly TidebreakCommand[] {
  const cx = gridSize >> 1;
  const cy = gridSize >> 1;
  if (tick === 2) {
    return [
      { tick, seq: 0, playerId: 1, kind: CMD_PAINT_WALL, argA: cx + 6, argB: cy, argC: 2 },
      { tick, seq: 1, playerId: 1, kind: CMD_SET_BEACON, argA: cx + 10, argB: cy - 8, argC: 0 },
    ];
  }
  if (tick === 4) {
    return [
      { tick, seq: 0, playerId: 1, kind: CMD_PLACE_SPAWNER, argA: cx - 5, argB: cy, argC: 0 },
      { tick, seq: 1, playerId: 1, kind: CMD_PLACE_TURRET, argA: cx + 5, argB: cy + 5, argC: 0 },
    ];
  }
  if (tick === 8) {
    return [{ tick, seq: 0, playerId: 1, kind: CMD_ERASE_WALL, argA: cx + 6, argB: cy, argC: 1 }];
  }
  return [];
}

describe('TidebreakSim pure-TS deterministic core', () => {
  it('spawns 50,000 live units on 512x512 with >= 2 MB deterministic snapshots and pushes to 100,000 units', () => {
    const sim = createTidebreakSim();
    sim.init(0x5eed1234, createDefaultTidebreakConfig(DEFAULT_UNIT_CAP, DEFAULT_GRID_SIZE));
    const snap = sim.serialize();
    expect(snap.byteLength).toBeGreaterThanOrEqual(2_000_000);
    expect(snap.byteLength).toBe(sim.getMaxSnapshotByteLength());

    const fullDigest = sim.hash();
    const renderBuf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const fullFrame = sim.packRenderFrame(renderBuf, -1, -1);
    expect(fullFrame.hud?.totalUnits).toBe(DEFAULT_UNIT_CAP);
    expect(fullFrame.activeUnits).toBe(DEFAULT_UNIT_CAP);

    sim.query({
      type: 'setViewport',
      viewport: { minX: 220 * Q10_SCALE, minY: 220 * Q10_SCALE, maxX: 290 * Q10_SCALE, maxY: 290 * Q10_SCALE },
    });
    const culled = sim.packRenderFrame(renderBuf, fullFrame.worldVersion, fullFrame.terrainVersion);
    expect(culled.activeUnits).toBeGreaterThan(0);
    expect(culled.activeUnits).toBeLessThan(DEFAULT_UNIT_CAP);
    expect(digestsEqual(sim.hash(), fullDigest)).toBe(true);

    sim.init(0x9999, createDefaultTidebreakConfig(MAX_UNIT_CAP, DEFAULT_GRID_SIZE));
    expect(sim.getMaxSnapshotByteLength()).toBeGreaterThan(4 * 1024 * 1024);
  });

  it('passes runDeterminismCheck across wall painting, erasing, rally beacons, spawners, and turrets', () => {
    const cfg: TidebreakConfig = { tickHz: 20, gridSize: 64, maxUnits: 400, initialUnits: 400 };
    const res = runDeterminismCheck({
      createSim: createTidebreakSim,
      seed: 0x424242,
      config: cfg,
      totalTicks: 60,
      commands: (t) => makeCommands(t, 64),
      snapshotTicks: [10, 30, 60],
      digestSlotLabels: TIDEBREAK_DIGEST_LABELS,
    });
    expect(res.ok).toBe(true);
  });

  it('supports wall painting, structure placement, hive siege, and core damage', () => {
    const sim = createTidebreakSim();
    sim.init(0x777, { tickHz: 20, gridSize: 48, maxUnits: 600, initialUnits: 600 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const initialWalls = sim.packRenderFrame(buf, -1, -1).hud?.wallCount ?? 0;

    sim.step(1, [
      { tick: 1, seq: 0, playerId: 1, kind: CMD_PAINT_WALL, argA: 24, argB: 20, argC: 2 },
      { tick: 1, seq: 1, playerId: 1, kind: CMD_PLACE_TURRET, argA: 26, argB: 26, argC: 0 },
      { tick: 1, seq: 2, playerId: 1, kind: CMD_PLACE_SPAWNER, argA: 22, argB: 26, argC: 0 },
    ]);
    const after = sim.packRenderFrame(buf, -1, -1);
    expect(after.hud?.wallCount).toBeGreaterThan(initialWalls);
    expect(after.hud?.turretCount).toBe(5);
    expect(after.hud?.spawnerCount).toBe(5);
    expect(after.hud?.rebuiltFlowThisTick).toBe(true);

    // Find a live hive and steer friendly swarm toward it
    let targetX = 10;
    let targetY = 10;
    const wd = after.worldDelta;
    if (wd !== null) {
      for (let i = 0; i < wd.structureCount; i += 1) {
        const b = i * STRUCT_STRIDE_I32;
        if (((wd.structures[b] ?? 0) & 0xff) === STRUCT_HIVE && (wd.structures[b + 3] ?? 0) > 0) {
          targetX = wd.structures[b + 1] ?? 10;
          targetY = wd.structures[b + 2] ?? 10;
          break;
        }
      }
    }
    sim.step(2, [{ tick: 2, seq: 0, playerId: 1, kind: CMD_SET_BEACON, argA: targetX, argB: targetY, argC: 0 }]);
    for (let t = 3; t <= 160; t += 1) sim.step(t, []);
    const endHud = sim.packRenderFrame(buf, -1, -1).hud;
    expect(endHud?.kills).toBeGreaterThan(20);
    expect([MATCH_ACTIVE, MATCH_VICTORY, MATCH_DEFEAT]).toContain(endHud?.matchStatus);
  });
});
