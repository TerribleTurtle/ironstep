import { describe, expect, it } from 'vitest';
import { SIM_TICK_HZ } from '../../engine/sim/types.ts';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_WALL,
  MATCH_CONFIG,
  POWER_STATE_DRAINING,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  TELEGRAPH_CONFIG,
  TILE_CLIFF,
  TILE_DEFS,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  TURRET_DEFS,
} from './config.ts';
import { formatMatchClock } from './hudFormat.ts';
import { PLACEABLE_ROLE_META, inspectMapTile } from './inspect.ts';

const FIXTURE = {
  width: 8,
  height: 8,
  coreHp: 4200,
  coreMaxHp: 5000,
  criticalCoreHp: 1200,
} as const;

function makeGrid(): {
  tiles: Uint8Array;
  buildings: Uint8Array;
  buildingHp: Uint16Array;
  buildingMaxHp: Uint16Array;
  buildingPowerState: Uint8Array;
  buildingCapacitor: Uint16Array;
} {
  const len = FIXTURE.width * FIXTURE.height;
  return {
    tiles: new Uint8Array(len),
    buildings: new Uint8Array(len),
    buildingHp: new Uint16Array(len),
    buildingMaxHp: new Uint16Array(len),
    buildingPowerState: new Uint8Array(len),
    buildingCapacitor: new Uint16Array(len),
  };
}

describe('inspectMapTile', () => {
  it('returns null for out-of-bounds coordinates', () => {
    const grid = makeGrid();
    expect(
      inspectMapTile({
        ...grid,
        width: FIXTURE.width,
        height: FIXTURE.height,
        coreHp: FIXTURE.coreHp,
        coreMaxHp: FIXTURE.coreMaxHp,
        tileX: -1,
        tileY: 2,
      }),
    ).toBeNull();
    expect(
      inspectMapTile({
        ...grid,
        width: FIXTURE.width,
        height: FIXTURE.height,
        coreHp: FIXTURE.coreHp,
        coreMaxHp: FIXTURE.coreMaxHp,
        tileX: FIXTURE.width,
        tileY: 2,
      }),
    ).toBeNull();
  });

  it('identifies Core HQ with live HP and critical status threshold', () => {
    const grid = makeGrid();
    const cell = 3 * FIXTURE.width + 3;
    grid.buildings[cell] = BUILDING_CORE;

    const healthy = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 3,
      tileY: 3,
    });
    expect(healthy?.title).toBe('Core HQ');
    expect(healthy?.hp).toBe(FIXTURE.coreHp);
    expect(healthy?.maxHp).toBe(FIXTURE.coreMaxHp);
    expect(healthy?.statusLabel).toBe('POWER SOURCE');
    expect(healthy?.statusTone).toBe('accent');

    const critical = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.criticalCoreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 3,
      tileY: 3,
    });
    expect(critical?.statusLabel).toBe('CRITICAL HP');
    expect(critical?.statusTone).toBe('danger');
  });

  it('identifies Walls, Relay Pylons, and Extractors with live HP, power state, and ore yield', () => {
    const grid = makeGrid();
    const wallCell = 1 * FIXTURE.width + 1;
    grid.buildings[wallCell] = BUILDING_WALL;
    grid.buildingHp[wallCell] = 80;
    grid.buildingMaxHp[wallCell] = BUILDING_DEFS[BUILDING_WALL].maxHp;

    const wallInfo = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 1,
      tileY: 1,
    });
    expect(wallInfo?.title).toBe('Wall');
    expect(wallInfo?.statusLabel).toBe('DAMAGED');
    expect(wallInfo?.hp).toBe(80);

    const pylonCell = 1 * FIXTURE.width + 2;
    grid.buildings[pylonCell] = BUILDING_PYLON;
    grid.buildingHp[pylonCell] = BUILDING_DEFS[BUILDING_PYLON].maxHp;
    grid.buildingMaxHp[pylonCell] = BUILDING_DEFS[BUILDING_PYLON].maxHp;
    grid.buildingPowerState[pylonCell] = POWER_STATE_POWERED;

    const pylonInfo = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 2,
      tileY: 1,
    });
    expect(pylonInfo?.title).toBe('Relay Pylon');
    expect(pylonInfo?.statusLabel).toBe('POWERED');
    expect(pylonInfo?.stats.some((s) => s.value === `${BUILDING_DEFS[BUILDING_PYLON].relayRangeTiles} tiles`)).toBe(true);

    const extCell = 1 * FIXTURE.width + 3;
    grid.tiles[extCell] = TILE_ORE_RICH;
    grid.buildings[extCell] = BUILDING_EXTRACTOR;
    grid.buildingHp[extCell] = BUILDING_DEFS[BUILDING_EXTRACTOR].maxHp;
    grid.buildingMaxHp[extCell] = BUILDING_DEFS[BUILDING_EXTRACTOR].maxHp;
    grid.buildingPowerState[extCell] = POWER_STATE_DRAINING;
    grid.buildingCapacitor[extCell] = 48; // 2.4s @ 20Hz

    const extInfo = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 3,
      tileY: 1,
    });
    expect(extInfo?.title).toBe('Extractor');
    expect(extInfo?.statusLabel).toBe('BACKUP · 2.4s');
    expect(extInfo?.statusTone).toBe('warn');
    expect(
      extInfo?.stats.some(
        (s) => s.value === `+${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec} cr/s`,
      ),
    ).toBe(true);
    expect(extInfo?.resourceNote).toContain('Unlimited rich ore');
  });

  it('identifies turrets with combat role stats and unpowered alerts', () => {
    const grid = makeGrid();

    const laserCell = 2 * FIXTURE.width + 2;
    grid.buildings[laserCell] = BUILDING_TURRET_LASER;
    grid.buildingHp[laserCell] = BUILDING_DEFS[BUILDING_TURRET_LASER].maxHp;
    grid.buildingMaxHp[laserCell] = BUILDING_DEFS[BUILDING_TURRET_LASER].maxHp;
    grid.buildingPowerState[laserCell] = POWER_STATE_UNPOWERED;

    const laserInfo = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 2,
      tileY: 2,
    });
    expect(laserInfo?.title).toBe(TURRET_DEFS[BUILDING_TURRET_LASER].label);
    expect(laserInfo?.statusLabel).toBe('UNPOWERED');
    expect(laserInfo?.statusTone).toBe('danger');
    expect(
      laserInfo?.stats.some(
        (s) => s.label === 'Armor Pierce' && s.value === `${TURRET_DEFS[BUILDING_TURRET_LASER].armorPierce}`,
      ),
    ).toBe(true);

    const mortarCell = 2 * FIXTURE.width + 3;
    grid.buildings[mortarCell] = BUILDING_TURRET_MORTAR;
    grid.buildingPowerState[mortarCell] = POWER_STATE_POWERED;
    const mortarInfo = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 3,
      tileY: 2,
    });
    expect(mortarInfo?.stats.some((s) => s.label === 'Splash')).toBe(true);

    const arcCell = 2 * FIXTURE.width + 4;
    grid.buildings[arcCell] = BUILDING_TURRET_ARC;
    grid.buildingPowerState[arcCell] = POWER_STATE_POWERED;
    const arcInfo = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 4,
      tileY: 2,
    });
    expect(arcInfo?.stats.some((s) => s.label === 'Chain Slow')).toBe(true);
  });

  it('identifies all terrain and resource node types cleanly', () => {
    const grid = makeGrid();
    const cases: ReadonlyArray<{
      readonly tileId: number;
      readonly expectedTitle: string;
      readonly expectedStatus: string;
    }> = [
      { tileId: TILE_OPEN, expectedTitle: 'Open Ground', expectedStatus: 'BUILDABLE' },
      { tileId: TILE_ROUGH, expectedTitle: 'Rough Ground', expectedStatus: '70% ENEMY SPEED' },
      {
        tileId: TILE_ORE,
        expectedTitle: 'Ore Vein',
        expectedStatus: `UNLIMITED · +${TILE_DEFS[TILE_ORE].extractorIncomePerSec}/s`,
      },
      {
        tileId: TILE_ORE_RICH,
        expectedTitle: 'Rich Ore Vein',
        expectedStatus: `UNLIMITED · +${TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec}/s`,
      },
      { tileId: TILE_CLIFF, expectedTitle: 'Canyon Cliff', expectedStatus: 'IMPASSABLE' },
      { tileId: TILE_PORTAL, expectedTitle: 'Spawn Portal', expectedStatus: 'WAVE ORIGIN' },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      if (c === undefined) continue;
      grid.tiles[i] = c.tileId;
      grid.buildings[i] = BUILDING_NONE;
      const info = inspectMapTile({
        ...grid,
        width: FIXTURE.width,
        height: FIXTURE.height,
        coreHp: FIXTURE.coreHp,
        coreMaxHp: FIXTURE.coreMaxHp,
        tileX: i,
        tileY: 0,
      });
      expect(info?.subjectKind).toBe('tile');
      expect(info?.title).toBe(c.expectedTitle);
      expect(info?.statusLabel).toBe(c.expectedStatus);
      if (c.tileId === TILE_PORTAL) {
        expect(info?.stats.some((s) => s.label === 'Wave Alert')).toBe(true);
        expect(info?.description).toContain('North lane');
      }
    }
  });

  it('identifies paused co-op planned blueprints and queued erase overlays with planner attribution', () => {
    const grid = makeGrid();
    const oreCell = 4 * FIXTURE.width + 2;
    grid.tiles[oreCell] = TILE_ORE_RICH;

    const plannedExt = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 2,
      tileY: 4,
      plannedBlueprint: {
        tool: 'place',
        buildingId: BUILDING_EXTRACTOR,
        playerId: 2,
        plannerName: 'Lyra',
        paused: true,
      },
    });
    expect(plannedExt?.subjectKind).toBe('building');
    expect(plannedExt?.buildingId).toBe(BUILDING_EXTRACTOR);
    expect(plannedExt?.title).toBe('Extractor');
    expect(plannedExt?.subtitle).toContain('Planned by Lyra');
    expect(plannedExt?.statusLabel).toBe('PLANNED · PAUSED');
    expect(plannedExt?.hp).toBeNull();
    expect(
      plannedExt?.stats.some((s) => s.label === 'Planned By' && s.value === 'Lyra'),
    ).toBe(true);
    expect(
      plannedExt?.stats.some((s) => s.label === 'Undo' && s.value.includes('0% burn')),
    ).toBe(true);

    const wallCell = 5 * FIXTURE.width + 5;
    grid.buildings[wallCell] = BUILDING_WALL;
    grid.buildingHp[wallCell] = BUILDING_DEFS[BUILDING_WALL].maxHp;
    grid.buildingMaxHp[wallCell] = BUILDING_DEFS[BUILDING_WALL].maxHp;
    const queuedErase = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 5,
      tileY: 5,
      plannedBlueprint: {
        tool: 'remove',
        buildingId: BUILDING_WALL,
        playerId: 3,
        plannerName: 'Orion',
        paused: true,
      },
    });
    expect(queuedErase?.title).toBe('Wall');
    expect(queuedErase?.statusLabel).toBe('ERASE QUEUED');
    expect(queuedErase?.statusTone).toBe('danger');
    expect(
      queuedErase?.stats.some(
        (s) => s.label === 'Erase Queued By' && s.value === 'Orion',
      ),
    ).toBe(true);
  });

  it('derives role metadata and inspection copy dynamically from sim registries', () => {
    const grid = makeGrid();
    const pylonRange = BUILDING_DEFS[BUILDING_PYLON].relayRangeTiles;
    const matchClock = formatMatchClock(MATCH_CONFIG.durationTicks);
    const telegraphSec = Math.trunc(TELEGRAPH_CONFIG.leadTicks / SIM_TICK_HZ);

    expect(PLACEABLE_ROLE_META[BUILDING_PYLON].shortRole).toBe(`Relay ${pylonRange}`);
    expect(PLACEABLE_ROLE_META[BUILDING_PYLON].summary).toContain(`${pylonRange} tiles`);

    grid.buildings[0] = BUILDING_CORE;
    const core = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 0,
      tileY: 0,
    });
    expect(core?.description).toContain(matchClock);
    expect(core?.stats.some((s) => s.value === `Hold ${matchClock}`)).toBe(true);

    grid.buildings[1] = BUILDING_WALL;
    const wall = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 1,
      tileY: 0,
    });
    expect(wall?.description).toContain('1.5x damage');

    grid.buildings[2] = BUILDING_PYLON;
    const pylon = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 2,
      tileY: 0,
    });
    expect(pylon?.description).toContain(`${pylonRange} tiles`);
    expect(pylon?.description).toContain('6–9.6s backup battery');

    grid.tiles[3] = TILE_ORE_RICH;
    const richOre = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 3,
      tileY: 0,
    });
    expect(richOre?.description).toContain('+67% credit yield');
    expect(richOre?.resourceNote).toContain('+67% yield');

    grid.tiles[4] = TILE_PORTAL;
    const portal = inspectMapTile({
      ...grid,
      width: FIXTURE.width,
      height: FIXTURE.height,
      coreHp: FIXTURE.coreHp,
      coreMaxHp: FIXTURE.coreMaxHp,
      tileX: 4,
      tileY: 0,
    });
    expect(portal?.stats.some((s) => s.value === `${telegraphSec}s crimson warning`)).toBe(true);
    expect(portal?.description).toContain(`${telegraphSec} seconds`);
  });
});
