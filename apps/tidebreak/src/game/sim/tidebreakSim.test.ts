import { describe, expect, it } from 'vitest';
import { runDeterminismCheck } from '@terribleturtles/ironstep/runtime';
import {
  FX_STRIDE_I32,
  Q10_HALF,
  Q10_SCALE,
  Q10_SHIFT,
  UNIT_STRIDE_I32,
  clampInt,
  digestsEqual,
} from '@terribleturtles/ironstep/sim';
import {
  CMD_DROP_BOMB,
  CMD_DROP_LURE,
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  FX_BOMB_BLAST,
  FX_LURE_DROP,
  FX_SPAWN_PULSE,
  FX_TURRET_PULSE,
  MATCH_ACTIVE,
  MATCH_DEFEAT,
  MATCH_VICTORY,
  MAX_UNIT_CAP,
  STRUCT_HIVE,
  STRUCT_LURE,
  STRUCT_STRIDE_I32,
  STRUCT_TURRET,
  TEAM_FRIENDLY,
  TIDEBREAK_DIGEST_LABELS,
  TIDEBREAK_TUNING,
  TILE_CORE,
  TILE_EMPTY,
  TILE_WALL_MAX_HP,
  createDefaultTidebreakConfig,
} from './config.ts';
import type { TidebreakCommand, TidebreakConfig, TidebreakWorldDelta } from './config.ts';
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

interface ParsedStructure {
  readonly index: number;
  readonly kind: number;
  readonly team: number;
  readonly x: number;
  readonly y: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly cd: number;
}

function parseStructures(worldDelta: TidebreakWorldDelta | null): readonly ParsedStructure[] {
  if (worldDelta === null) return [];
  const list: ParsedStructure[] = [];
  for (let i = 0; i < worldDelta.structureCount; i += 1) {
    const b = i * STRUCT_STRIDE_I32;
    const kindTeam = worldDelta.structures[b] ?? 0;
    list.push({
      index: i,
      kind: kindTeam & 0xff,
      team: (kindTeam >>> 8) & 0xff,
      x: worldDelta.structures[b + 1] ?? 0,
      y: worldDelta.structures[b + 2] ?? 0,
      hp: worldDelta.structures[b + 3] ?? 0,
      maxHp: worldDelta.structures[b + 4] ?? 0,
      cd: worldDelta.structures[b + 5] ?? 0,
    });
  }
  return list;
}

interface ParsedFx {
  readonly kind: number;
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
}

function parseFxEvents(fxEvents: Int32Array | null | undefined): readonly ParsedFx[] {
  if (fxEvents === null || fxEvents === undefined) return [];
  const out: ParsedFx[] = [];
  for (let off = 0; off + FX_STRIDE_I32 <= fxEvents.length; off += FX_STRIDE_I32) {
    out.push({
      kind: fxEvents[off] ?? 0,
      a: fxEvents[off + 1] ?? 0,
      b: fxEvents[off + 2] ?? 0,
      c: fxEvents[off + 3] ?? 0,
      d: fxEvents[off + 4] ?? 0,
      e: fxEvents[off + 5] ?? 0,
    });
  }
  return out;
}

interface ParsedUnit {
  readonly prevX: number;
  readonly prevY: number;
  readonly x: number;
  readonly y: number;
  readonly team: number;
  readonly kind: number;
  readonly flash: boolean;
  readonly hp: number;
}

function parsePackedUnits(buf: ArrayBuffer, activeUnits: number): readonly ParsedUnit[] {
  const arr = new Int32Array(buf);
  const out: ParsedUnit[] = [];
  for (let i = 0; i < activeUnits; i += 1) {
    const b = i * UNIT_STRIDE_I32;
    const metaWord = arr[b + 4] ?? 0;
    out.push({
      prevX: arr[b] ?? 0,
      prevY: arr[b + 1] ?? 0,
      x: arr[b + 2] ?? 0,
      y: arr[b + 3] ?? 0,
      team: metaWord & 0x3,
      kind: (metaWord >>> 2) & 0xf,
      flash: ((metaWord >>> 6) & 1) === 1,
      hp: arr[b + 5] ?? 0,
    });
  }
  return out;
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
    expect(endHud?.matchStatus).toBe(MATCH_ACTIVE);
  });

  it('enforces wall painting/erasing exact disk geometry, border clamping, tile protection, and flux refund', () => {
    const sim = createTidebreakSim();
    sim.init(0x101, { tickHz: 20, gridSize: 32, maxUnits: 100, initialUnits: 0 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const initFrame = sim.packRenderFrame(buf, -1, -1);
    const initWalls = initFrame.hud?.wallCount ?? 0;
    const initTerrainVer = initFrame.terrainVersion ?? 0;
    expect(initWalls).toBe(20);
    expect(initFrame.hud?.resources).toBe(TIDEBREAK_TUNING.startingResources);

    // Paint radius-1 disk in open space at (5, 5): exact 5 cells ((0,0), (+-1,0), (0,+-1))
    sim.step(1, [{ tick: 1, seq: 0, playerId: 1, kind: CMD_PAINT_WALL, argA: 5, argB: 5, argC: 1 }]);
    const afterPaint = sim.packRenderFrame(buf, -1, -1);
    expect(afterPaint.hud?.wallCount).toBe(initWalls + 5);
    expect(afterPaint.hud?.resources).toBe(
      TIDEBREAK_TUNING.startingResources - 5 * TIDEBREAK_TUNING.wallCostPerTile,
    );
    expect(afterPaint.terrainVersion).toBe(initTerrainVer + 1);
    expect(afterPaint.hud?.rebuiltFlowThisTick).toBe(true);
    expect(afterPaint.worldDelta?.grid?.[5 * 32 + 5]).toBe(TILE_WALL_MAX_HP);

    // Re-painting the exact same spot charges 0 flux and leaves wallCount/terrainVersion unchanged
    sim.step(2, [{ tick: 2, seq: 0, playerId: 1, kind: CMD_PAINT_WALL, argA: 5, argB: 5, argC: 1 }]);
    const afterRepaint = sim.packRenderFrame(buf, -1, -1);
    expect(afterRepaint.hud?.wallCount).toBe(initWalls + 5);
    expect(afterRepaint.hud?.resources).toBe(
      TIDEBREAK_TUNING.startingResources - 5 * TIDEBREAK_TUNING.wallCostPerTile,
    );
    expect(afterRepaint.terrainVersion).toBe(initTerrainVer + 1);
    expect(afterRepaint.hud?.rebuiltFlowThisTick).toBe(false);

    // Painting at border (0, 0) clamps center to (1, 1) and never paints outer border (row 0 / col 0)
    // Cells in radius-1 disk around (1, 1) strictly inside [1..30]: (1,1), (2,1), (1,2) = 3 tiles
    sim.step(3, [{ tick: 3, seq: 0, playerId: 1, kind: CMD_PAINT_WALL, argA: 0, argB: 0, argC: 1 }]);
    const afterBorder = sim.packRenderFrame(buf, -1, -1);
    expect(afterBorder.hud?.wallCount).toBe(initWalls + 8);
    expect(afterBorder.worldDelta?.grid?.[0]).toBe(TILE_EMPTY);
    expect(afterBorder.worldDelta?.grid?.[1]).toBe(TILE_EMPTY);
    expect(afterBorder.worldDelta?.grid?.[32]).toBe(TILE_EMPTY);
    expect(afterBorder.worldDelta?.grid?.[32 + 1]).toBe(TILE_WALL_MAX_HP);

    // Painting directly over Core center (16, 16) with radius 1 touches only TILE_CORE cells -> 0 walls added
    const wallsBeforeCore = afterBorder.hud?.wallCount ?? 0;
    const resBeforeCore = afterBorder.hud?.resources ?? 0;
    sim.step(4, [{ tick: 4, seq: 0, playerId: 1, kind: CMD_PAINT_WALL, argA: 16, argB: 16, argC: 1 }]);
    const afterCore = sim.packRenderFrame(buf, -1, -1);
    expect(afterCore.hud?.wallCount).toBe(wallsBeforeCore);
    expect(afterCore.hud?.resources).toBe(resBeforeCore);
    expect(afterCore.worldDelta?.grid?.[16 * 32 + 16]).toBe(TILE_CORE);

    // Erasing the radius-1 disk at (5, 5) removes 5 walls and refunds 5 * wallRefundPerTile
    sim.step(5, [{ tick: 5, seq: 0, playerId: 1, kind: CMD_ERASE_WALL, argA: 5, argB: 5, argC: 1 }]);
    const afterErase = sim.packRenderFrame(buf, -1, -1);
    expect(afterErase.hud?.wallCount).toBe(wallsBeforeCore - 5);
    expect(afterErase.hud?.resources).toBe(resBeforeCore + 5 * TIDEBREAK_TUNING.wallRefundPerTile);
    expect(afterErase.worldDelta?.grid?.[5 * 32 + 5]).toBe(TILE_EMPTY);
  });

  it('enforces flux economy: passive income, spending, and insufficient-flux command rejection', () => {
    const sim = createTidebreakSim();
    // Use gridSize=128 so hives (r=48) are strictly outside starting turret range (24) during ticks 1..13
    sim.init(0x202, { tickHz: 20, gridSize: 128, maxUnits: 100, initialUnits: 0 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());

    // Passive flux triggers strictly on ticks divisible by passiveFluxIntervalTicks (10)
    for (let t = 1; t <= 9; t += 1) sim.step(t, []);
    expect(sim.packRenderFrame(buf, -1, -1).hud?.resources).toBe(TIDEBREAK_TUNING.startingResources);

    sim.step(10, []);
    expect(sim.packRenderFrame(buf, -1, -1).hud?.resources).toBe(
      TIDEBREAK_TUNING.startingResources + TIDEBREAK_TUNING.passiveFluxAmount,
    );

    // Spend down from 2,008 flux using turrets (9 * 220 = 1,980) -> leaves exactly 28 flux
    // Choose empty tiles along row 2 (well clear of core, walls, and hives)
    const buyCmds: TidebreakCommand[] = [];
    for (let i = 0; i < 9; i += 1) {
      buyCmds.push({
        tick: 11,
        seq: i,
        playerId: 1,
        kind: CMD_PLACE_TURRET,
        argA: 2 + i * 2,
        argB: 2,
        argC: 0,
      });
    }
    sim.step(11, buyCmds);
    const afterSpend = sim.packRenderFrame(buf, -1, -1);
    expect(afterSpend.hud?.turretCount).toBe(4 + 9);
    expect(afterSpend.hud?.resources).toBe(28);

    // With 28 flux (< 40 lure, < 60 bomb, < 150 spawner, < 220 turret), all 4 expensive commands must be rejected
    sim.step(12, [
      { tick: 12, seq: 0, playerId: 1, kind: CMD_PLACE_TURRET, argA: 22, argB: 2, argC: 0 },
      { tick: 12, seq: 1, playerId: 1, kind: CMD_PLACE_SPAWNER, argA: 24, argB: 2, argC: 0 },
      { tick: 12, seq: 2, playerId: 1, kind: CMD_DROP_BOMB, argA: 64, argB: 64, argC: 0 },
      { tick: 12, seq: 3, playerId: 1, kind: CMD_DROP_LURE, argA: 26, argB: 2, argC: 0 },
    ]);
    const afterRejected = sim.packRenderFrame(buf, -1, -1);
    expect(afterRejected.hud?.resources).toBe(28);
    expect(afterRejected.hud?.turretCount).toBe(13);
    expect(afterRejected.hud?.spawnerCount).toBe(4);
    expect(parseFxEvents(afterRejected.fxEvents)).toEqual([]);

    // Painting a large radius-6 disk (max 113 tiles) stops cleanly when flux reaches 0 (exactly 28 tiles painted)
    const wallsBefore = afterRejected.hud?.wallCount ?? 0;
    sim.step(13, [{ tick: 13, seq: 0, playerId: 1, kind: CMD_PAINT_WALL, argA: 20, argB: 20, argC: 6 }]);
    const afterZero = sim.packRenderFrame(buf, -1, -1);
    expect(afterZero.hud?.resources).toBe(0);
    expect(afterZero.hud?.wallCount).toBe(wallsBefore + 28);
  });

  it('detonates bombs with exact flux cost, kill-radius enemy damage, friendly immunity, and FX event', () => {
    const sim = createTidebreakSim();
    // Large grid (128) with units so some enemies are near a hive and others are far outside bombPushRadiusTiles (30)
    sim.init(0x303, { tickHz: 20, gridSize: 128, maxUnits: 400, initialUnits: 400 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const initFrame = sim.packRenderFrame(buf, -1, -1);
    const structs = parseStructures(initFrame.worldDelta);
    const hive0 = structs.find((s) => s.kind === STRUCT_HIVE);
    expect(hive0).toBeDefined();
    if (hive0 === undefined) return;

    const unitsBefore = parsePackedUnits(buf, initFrame.activeUnits);
    const bxQ = (hive0.x << Q10_SHIFT) + Q10_HALF;
    const byQ = (hive0.y << Q10_SHIFT) + Q10_HALF;
    const killR2 = (TIDEBREAK_TUNING.bombKillRadiusTiles * 64) ** 2;

    let enemiesInKillRadius = 0;
    let friendliesBefore = 0;
    for (const u of unitsBefore) {
      if (u.team === TEAM_FRIENDLY) {
        friendliesBefore += 1;
        continue;
      }
      const dxS = (u.x - bxQ) >> 4;
      const dyS = (u.y - byQ) >> 4;
      if (dxS * dxS + dyS * dyS <= killR2) {
        enemiesInKillRadius += 1;
      }
    }
    expect(enemiesInKillRadius).toBeGreaterThanOrEqual(20);

    // Drop bomb directly on hive0 on tick 1
    sim.step(1, [{ tick: 1, seq: 0, playerId: 1, kind: CMD_DROP_BOMB, argA: hive0.x, argB: hive0.y, argC: 0 }]);
    const afterBomb = sim.packRenderFrame(buf, -1, -1);
    const bombFx = parseFxEvents(afterBomb.fxEvents).filter((f) => f.kind === FX_BOMB_BLAST);
    expect(bombFx).toHaveLength(1);
    expect(bombFx[0]?.a).toBe(bxQ);
    expect(bombFx[0]?.b).toBe(byQ);
    expect(bombFx[0]?.c).toBe(TIDEBREAK_TUNING.bombPushRadiusTiles * Q10_SCALE);
    expect(bombFx[0]?.d).toBe(enemiesInKillRadius);

    // Every blasted enemy (max HP 88 < bombDamage 160) dies on tick 1 and yields enemyKillReward flux
    const kills = afterBomb.hud?.kills ?? 0;
    expect(kills).toBeGreaterThanOrEqual(enemiesInKillRadius);
    expect(afterBomb.hud?.resources).toBe(
      TIDEBREAK_TUNING.startingResources -
        TIDEBREAK_TUNING.bombCost +
        kills * TIDEBREAK_TUNING.enemyKillReward,
    );

    // Bomb dropped directly on the friendly core (cx=64, cy=64) must NOT kill friendly units
    const friendlyStart = afterBomb.hud?.friendlyUnits ?? 0;
    expect(friendlyStart).toBe(friendliesBefore);
    sim.step(2, [{ tick: 2, seq: 0, playerId: 1, kind: CMD_DROP_BOMB, argA: 64, argB: 64, argC: 0 }]);
    const afterFriendlyBomb = sim.packRenderFrame(buf, -1, -1);
    expect(afterFriendlyBomb.hud?.friendlyUnits).toBe(friendlyStart);
  });

  it('places lures, pulls nearby enemies, drains lure HP as enemies feed, and reuses dead lure slots', () => {
    const sim = createTidebreakSim();
    sim.init(0x404, { tickHz: 20, gridSize: 64, maxUnits: 400, initialUnits: 400 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const initFrame = sim.packRenderFrame(buf, -1, -1);
    const structs0 = parseStructures(initFrame.worldDelta);
    const hive0 = structs0.find((s) => s.kind === STRUCT_HIVE);
    expect(hive0).toBeDefined();
    if (hive0 === undefined) return;

    // Pick an empty tile 4 tiles away from hive0 (well within lureRangeTiles=56 and close to enemies)
    const lx = clampInt(hive0.x + 4, 2, 61);
    const ly = clampInt(hive0.y, 2, 61);
    expect(initFrame.worldDelta?.grid?.[ly * 64 + lx]).toBe(TILE_EMPTY);

    // Dropping a lure on a non-empty tile (the hive itself) is rejected
    sim.step(1, [{ tick: 1, seq: 0, playerId: 1, kind: CMD_DROP_LURE, argA: hive0.x, argB: hive0.y, argC: 0 }]);
    const afterInvalid = sim.packRenderFrame(buf, -1, -1);
    expect(parseStructures(afterInvalid.worldDelta).filter((s) => s.kind === STRUCT_LURE)).toHaveLength(0);

    // Drop valid lure on empty tile (lx, ly)
    const resBefore = afterInvalid.hud?.resources ?? 0;
    const killsBefore = afterInvalid.hud?.kills ?? 0;
    sim.step(2, [{ tick: 2, seq: 0, playerId: 1, kind: CMD_DROP_LURE, argA: lx, argB: ly, argC: 0 }]);
    const afterDrop = sim.packRenderFrame(buf, -1, -1);
    const lureFx = parseFxEvents(afterDrop.fxEvents).filter((f) => f.kind === FX_LURE_DROP);
    expect(lureFx).toHaveLength(1);
    expect(lureFx[0]?.a).toBe((lx << Q10_SHIFT) + Q10_HALF);
    expect(lureFx[0]?.b).toBe((ly << Q10_SHIFT) + Q10_HALF);
    expect(lureFx[0]?.c).toBe(TIDEBREAK_TUNING.lureRangeTiles * Q10_SCALE);

    const killsDelta = (afterDrop.hud?.kills ?? 0) - killsBefore;
    expect(afterDrop.hud?.resources).toBe(
      resBefore - TIDEBREAK_TUNING.lureCost + killsDelta * TIDEBREAK_TUNING.enemyKillReward,
    );

    const luresAfterDrop = parseStructures(afterDrop.worldDelta).filter((s) => s.kind === STRUCT_LURE);
    expect(luresAfterDrop).toHaveLength(1);
    const lureSlotCount = afterDrop.worldDelta?.structureCount ?? 0;
    expect(luresAfterDrop[0]?.maxHp).toBe(TIDEBREAK_TUNING.lureMaxHp);

    // Step until enemies pull to the lure and drain its HP down to 0
    let drained = false;
    let tick = 3;
    let sawLureDamage = false;
    for (; tick <= 220; tick += 1) {
      sim.step(tick, []);
      const frame = sim.packRenderFrame(buf, -1, -1);
      const lure = parseStructures(frame.worldDelta).find((s) => s.kind === STRUCT_LURE);
      if (lure !== undefined && lure.hp < TIDEBREAK_TUNING.lureMaxHp) {
        sawLureDamage = true;
      }
      if (lure !== undefined && lure.hp === 0) {
        drained = true;
        break;
      }
    }
    expect(sawLureDamage).toBe(true);
    expect(drained).toBe(true);

    // Compare enemy center-of-mass pull: verify dropping a new lure reuses the dead lure slot
    tick += 1;
    sim.step(tick, [{ tick, seq: 0, playerId: 1, kind: CMD_DROP_LURE, argA: lx, argB: ly, argC: 0 }]);
    const afterReuse = sim.packRenderFrame(buf, -1, -1);
    expect(afterReuse.worldDelta?.structureCount).toBe(lureSlotCount);
    const reusedLure = parseStructures(afterReuse.worldDelta).find((s) => s.kind === STRUCT_LURE);
    expect(reusedLure?.hp).toBeGreaterThan(0);
    expect(reusedLure?.maxHp).toBe(TIDEBREAK_TUNING.lureMaxHp);
  });

  it('produces friendly units from spawners on spawnIntervalTicks and respects friendlyCapPct', () => {
    const sim = createTidebreakSim();
    // initialUnits=0 isolates pure spawner/hive production math
    sim.init(0x505, { tickHz: 20, gridSize: 48, maxUnits: 1600, initialUnits: 0 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    expect(sim.packRenderFrame(buf, -1, -1).hud?.friendlyUnits).toBe(0);
    expect(sim.packRenderFrame(buf, -1, -1).hud?.enemyUnits).toBe(0);

    // Ticks 1..4: not divisible by spawnIntervalTicks (5) -> 0 units spawned
    for (let t = 1; t <= 4; t += 1) sim.step(t, []);
    const at4 = sim.packRenderFrame(buf, -1, -1);
    expect(at4.hud?.friendlyUnits).toBe(0);
    expect(at4.hud?.enemyUnits).toBe(0);

    // Tick 5: batchBase = clampInt(trunc(1600/800), 2, 96) = 2
    // 4 spawners * 2 = 8 friendlies; 6 hives * (2 + wave-1) = 12 enemies
    sim.step(5, []);
    const at5 = sim.packRenderFrame(buf, -1, -1);
    expect(at5.hud?.friendlyUnits).toBe(8);
    expect(at5.hud?.enemyUnits).toBe(12);

    // Place a 5th spawner on tick 6 in clear space -> costs 150 flux
    sim.step(6, [{ tick: 6, seq: 0, playerId: 1, kind: CMD_PLACE_SPAWNER, argA: 24, argB: 20, argC: 0 }]);
    expect(sim.packRenderFrame(buf, -1, -1).hud?.spawnerCount).toBe(5);

    // Step to tick 10: 5 spawners produce 10 more friendlies -> 18 total
    for (let t = 7; t <= 10; t += 1) sim.step(t, []);
    const at10 = sim.packRenderFrame(buf, -1, -1);
    expect(at10.hud?.friendlyUnits).toBe(18);

    // Verify FX_SPAWN_PULSE fires at tick 20 ((20 + 0*5) % 20 === 0 for spawner 0)
    for (let t = 11; t <= 20; t += 1) sim.step(t, []);
    const at20 = sim.packRenderFrame(buf, -1, -1);
    const spawnFx = parseFxEvents(at20.fxEvents).filter((f) => f.kind === FX_SPAWN_PULSE);
    expect(spawnFx.length).toBeGreaterThanOrEqual(1);
    expect(spawnFx[0]?.c).toBe(2);

    // Verify friendlyCapPct (45%): maxUnits=16 -> friendlyCap = trunc(16 * 45 / 100) = 7
    const cappedSim = createTidebreakSim();
    cappedSim.init(0x506, { tickHz: 20, gridSize: 48, maxUnits: 16, initialUnits: 0 });
    const capBuf = new ArrayBuffer(cappedSim.getRenderBufferByteLength());
    for (let t = 1; t <= 15; t += 1) cappedSim.step(t, []);
    const capHud = cappedSim.packRenderFrame(capBuf, -1, -1).hud;
    expect(capHud?.friendlyUnits).toBe(7);
    expect(capHud?.enemyUnits).toBe(9);
  });

  it('fires turrets within range, damages/kills enemies, and enforces exact turretCooldownTicks', () => {
    const sim = createTidebreakSim();
    // gridSize=128 isolates hive0 (r=48) strictly outside starting turret range (24)
    sim.init(0x606, { tickHz: 20, gridSize: 128, maxUnits: 1600, initialUnits: 0 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());
    const initFrame = sim.packRenderFrame(buf, -1, -1);
    const hive0 = parseStructures(initFrame.worldDelta).find((s) => s.kind === STRUCT_HIVE);
    expect(hive0).toBeDefined();
    if (hive0 === undefined) return;

    // Place a turret 3 tiles away from hive0 (well within turretRangeQ10 = 24 tiles)
    const tx = clampInt(hive0.x + 3, 2, 125);
    const ty = clampInt(hive0.y, 2, 125);
    sim.step(1, [{ tick: 1, seq: 0, playerId: 1, kind: CMD_PLACE_TURRET, argA: tx, argB: ty, argC: 0 }]);

    // Ticks 2..4: no enemies exist yet -> turret does not fire and cooldown stays 0
    for (let t = 2; t <= 4; t += 1) {
      sim.step(t, []);
      expect(parseFxEvents(sim.packRenderFrame(buf, -1, -1).fxEvents)).toEqual([]);
    }

    // Tick 5: hives spawn enemies; note structures iterate in index order (turret index 14 > hive0 index 8),
    // so turret fires on tick 5 or tick 6 once spatialGrid contains the spawned enemies!
    let fireTick = -1;
    let firstHits = 0;
    for (let t = 5; t <= 7; t += 1) {
      sim.step(t, []);
      const frame = sim.packRenderFrame(buf, -1, -1);
      const pulses = parseFxEvents(frame.fxEvents).filter(
        (f) => f.kind === FX_TURRET_PULSE && f.a === (tx << Q10_SHIFT) + Q10_HALF && f.b === (ty << Q10_SHIFT) + Q10_HALF,
      );
      if (pulses.length === 1) {
        fireTick = t;
        firstHits = pulses[0]?.e ?? 0;
        break;
      }
    }
    expect(fireTick).toBe(6);
    expect(firstHits).toBeGreaterThanOrEqual(1);

    // Check exact cooldown set to turretCooldownTicks (8) on the placed turret
    const placedAfterFire = parseStructures(sim.packRenderFrame(buf, -1, -1).worldDelta).find(
      (s) => s.kind === STRUCT_TURRET && s.x === tx && s.y === ty,
    );
    expect(placedAfterFire?.cd).toBe(TIDEBREAK_TUNING.turretCooldownTicks);

    // For the next turretCooldownTicks - 1 = 7 ticks, the placed turret MUST NOT fire
    for (let offset = 1; offset < TIDEBREAK_TUNING.turretCooldownTicks; offset += 1) {
      sim.step(fireTick + offset, []);
      const frame = sim.packRenderFrame(buf, -1, -1);
      const pulses = parseFxEvents(frame.fxEvents).filter(
        (f) => f.kind === FX_TURRET_PULSE && f.a === (tx << Q10_SHIFT) + Q10_HALF && f.b === (ty << Q10_SHIFT) + Q10_HALF,
      );
      expect(pulses).toEqual([]);
    }

    // On fireTick + turretCooldownTicks (tick 14), enemies spawned at tick 10 are in range -> turret fires again!
    sim.step(fireTick + TIDEBREAK_TUNING.turretCooldownTicks, []);
    const secondFrame = sim.packRenderFrame(buf, -1, -1);
    const secondPulses = parseFxEvents(secondFrame.fxEvents).filter(
      (f) => f.kind === FX_TURRET_PULSE && f.a === (tx << Q10_SHIFT) + Q10_HALF && f.b === (ty << Q10_SHIFT) + Q10_HALF,
    );
    expect(secondPulses).toHaveLength(1);
    expect(secondFrame.hud?.kills).toBeGreaterThanOrEqual(1);
  });

  it('damages hives, clears TILE_HIVE cells with hiveKillReward on destruction, and triggers MATCH_VICTORY when all hives fall', () => {
    const sim = createTidebreakSim();
    sim.init(0x707, { tickHz: 20, gridSize: 32, maxUnits: 2000, initialUnits: 2000 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());

    // Place 4 extra spawners on tick 1 to overwhelm all 6 hives quickly via pure commands
    sim.step(1, [
      { tick: 1, seq: 0, playerId: 1, kind: CMD_PLACE_SPAWNER, argA: 14, argB: 12, argC: 0 },
      { tick: 1, seq: 1, playerId: 1, kind: CMD_PLACE_SPAWNER, argA: 18, argB: 12, argC: 0 },
      { tick: 1, seq: 2, playerId: 1, kind: CMD_PLACE_SPAWNER, argA: 14, argB: 20, argC: 0 },
      { tick: 1, seq: 3, playerId: 1, kind: CMD_PLACE_SPAWNER, argA: 18, argB: 20, argC: 0 },
    ]);

    let tick = 1;
    let firstHiveKilled = false;
    let verifiedHiveKillReward = false;
    let lastLiveHiveKey = '';

    // Command-driven victory: direct friendly swarm sequentially onto each live hive and clear nearby enemies with bombs
    while (tick < 2000) {
      const frame = sim.packRenderFrame(buf, -1, -1);
      const hud = frame.hud;
      if (hud?.matchStatus === MATCH_VICTORY) break;

      const structs = parseStructures(frame.worldDelta);
      const liveHives = structs.filter((s) => s.kind === STRUCT_HIVE && s.hp > 0);
      const deadHives = structs.filter((s) => s.kind === STRUCT_HIVE && s.hp === 0);

      if (!firstHiveKilled && deadHives.length > 0) {
        const fallen = deadHives[0];
        expect(fallen).toBeDefined();
        if (fallen !== undefined && frame.worldDelta?.grid !== null && frame.worldDelta?.grid !== undefined) {
          // All 3x3 TILE_HIVE cells around the destroyed hive are cleared to TILE_EMPTY
          for (let dy = -1; dy <= 1; dy += 1) {
            for (let dx = -1; dx <= 1; dx += 1) {
              expect(frame.worldDelta.grid[(fallen.y + dy) * 32 + (fallen.x + dx)]).toBe(TILE_EMPTY);
            }
          }
        }
        firstHiveKilled = true;
      }

      const target = liveHives[0];
      const cmds: TidebreakCommand[] = [];
      tick += 1;
      let spentThisTick = 0;
      if (target !== undefined) {
        const key = `${target.x},${target.y}`;
        if (key !== lastLiveHiveKey) {
          // Place rally beacon ~6 tiles offset from the hive so friendly orbit ring (r=5..14) sweeps straight through the 3x3 TILE_HIVE tiles
          const bx = clampInt(target.x + (target.x < 16 ? 6 : -6), 2, 29);
          const by = clampInt(target.y + (target.y < 16 ? 3 : -3), 2, 29);
          cmds.push({ tick, seq: 0, playerId: 1, kind: CMD_SET_BEACON, argA: bx, argB: by, argC: 0 });
          lastLiveHiveKey = key;
        }
        if (tick % 10 === 1 && (hud?.resources ?? 0) >= TIDEBREAK_TUNING.bombCost) {
          cmds.push({ tick, seq: 1, playerId: 1, kind: CMD_DROP_BOMB, argA: target.x, argB: target.y, argC: 0 });
          spentThisTick = TIDEBREAK_TUNING.bombCost;
        }
      }
      const prevRes = hud?.resources ?? 0;
      const prevKills = hud?.kills ?? 0;
      const prevHivesAlive = hud?.hivesAlive ?? 0;
      sim.step(tick, cmds);
      const nextHud = sim.packRenderFrame(buf, -1, -1).hud;
      const hivesKilledNow = prevHivesAlive - (nextHud?.hivesAlive ?? prevHivesAlive);
      if (hivesKilledNow > 0 && !verifiedHiveKillReward) {
        const passive = tick % TIDEBREAK_TUNING.passiveFluxIntervalTicks === 0 ? TIDEBREAK_TUNING.passiveFluxAmount : 0;
        const killDelta = (nextHud?.kills ?? prevKills) - prevKills;
        expect(nextHud?.resources).toBe(
          prevRes - spentThisTick + passive + killDelta * TIDEBREAK_TUNING.enemyKillReward + hivesKilledNow * TIDEBREAK_TUNING.hiveKillReward,
        );
        verifiedHiveKillReward = true;
      }
    }

    expect(firstHiveKilled).toBe(true);
    expect(verifiedHiveKillReward).toBe(true);
    const victoryFrame = sim.packRenderFrame(buf, -1, -1);
    expect(victoryFrame.hud?.hivesAlive).toBe(0);
    expect(victoryFrame.hud?.hivesTotal).toBe(TIDEBREAK_TUNING.hiveCount);
    expect(victoryFrame.hud?.matchStatus).toBe(MATCH_VICTORY);

    // Once MATCH_VICTORY is reached, subsequent steps advance tick only without mutating match state
    const victoryResources = victoryFrame.hud?.resources ?? 0;
    const victoryKills = victoryFrame.hud?.kills ?? 0;
    sim.step(tick + 1, [{ tick: tick + 1, seq: 0, playerId: 1, kind: CMD_DROP_BOMB, argA: 16, argB: 16, argC: 0 }]);
    const frozenHud = sim.packRenderFrame(buf, -1, -1).hud;
    expect(frozenHud?.tick).toBe(tick + 1);
    expect(frozenHud?.matchStatus).toBe(MATCH_VICTORY);
    expect(frozenHud?.resources).toBe(victoryResources);
    expect(frozenHud?.kills).toBe(victoryKills);
  });

  it('damages core HP when enemies breach center and transitions to MATCH_DEFEAT at 0 core HP', () => {
    const sim = createTidebreakSim();
    // High enemy density on smallest 32x32 map, erasing bunker walls & rallying friendlies away so enemies overrun core
    sim.init(0x808, { tickHz: 20, gridSize: 32, maxUnits: 16_000, initialUnits: 16_000 });
    const buf = new ArrayBuffer(sim.getRenderBufferByteLength());

    sim.step(1, [
      { tick: 1, seq: 0, playerId: 1, kind: CMD_SET_BEACON, argA: 2, argB: 2, argC: 0 },
      { tick: 1, seq: 1, playerId: 1, kind: CMD_ERASE_WALL, argA: 16, argB: 8, argC: 4 },
      { tick: 1, seq: 2, playerId: 1, kind: CMD_ERASE_WALL, argA: 16, argB: 24, argC: 4 },
      { tick: 1, seq: 3, playerId: 1, kind: CMD_ERASE_WALL, argA: 8, argB: 16, argC: 4 },
      { tick: 1, seq: 4, playerId: 1, kind: CMD_ERASE_WALL, argA: 24, argB: 16, argC: 4 },
    ]);

    let sawCoreDamage = false;
    let defeatTick = -1;
    for (let t = 2; t <= 400; t += 1) {
      sim.step(t, []);
      const hud = sim.packRenderFrame(buf, -1, -1).hud;
      if ((hud?.coreHp ?? TIDEBREAK_TUNING.coreMaxHp) < TIDEBREAK_TUNING.coreMaxHp) {
        sawCoreDamage = true;
      }
      if (hud?.matchStatus === MATCH_DEFEAT) {
        defeatTick = t;
        break;
      }
    }

    expect(sawCoreDamage).toBe(true);
    expect(defeatTick).toBeGreaterThanOrEqual(2);
    const defeatHud = sim.packRenderFrame(buf, -1, -1).hud;
    expect(defeatHud?.coreHp).toBe(0);
    expect(defeatHud?.matchStatus).toBe(MATCH_DEFEAT);

    // Further steps remain frozen in MATCH_DEFEAT
    sim.step(defeatTick + 1, []);
    const afterDefeatHud = sim.packRenderFrame(buf, -1, -1).hud;
    expect(afterDefeatHud?.coreHp).toBe(0);
    expect(afterDefeatHud?.matchStatus).toBe(MATCH_DEFEAT);
  });
});
