import { DirectSimHost, WorkerHost, WorkerRuntime } from '@terribleturtles/ironstep/runtime';
import type {
  HostToWorkerMessage,
  WorkerLike,
  WorkerToHostMessage,
} from '@terribleturtles/ironstep/runtime';
import { describe, expect, it } from 'vitest';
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
  SIM_TICK_HZ,
  STANDARD_CONFIG,
  TELEGRAPH_CONFIG,
  TILE_CLIFF,
  TILE_DEFS,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  TURRET_DEFS,
  createPlaceBuildingCmd,
} from './config.ts';
import type {
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from './config.ts';
import { formatMatchClock } from './hudFormat.ts';
import {
  PLACEABLE_ROLE_META,
  createInspectableSwarmSim,
  inspectMapTile,
  inspectSwarmStateTile,
} from './inspect.ts';
import type { SwarmQueryRequest, SwarmQueryResponse } from './inspect.ts';
import { createSwarmSim } from './swarmSim.ts';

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

describe('SwarmSim query() RPC proof via DirectSimHost & WorkerHost', () => {
  it('inspects Core, terrain, placed structures, and planned blueprints via DirectSimHost.query() without mutating sim state', async () => {
    const rawSim = createSwarmSim();
    const queryableSim = createInspectableSwarmSim(rawSim);
    const host = new DirectSimHost(queryableSim);

    host.init(4242, STANDARD_CONFIG, { clockMode: 'local', paused: true });
    const state = rawSim.getState();
    const hashBefore = rawSim.hash();

    // 1. Core HQ inspection matches direct inspectSwarmStateTile oracle
    const coreInspection = await host.query({
      kind: 'inspectTile',
      tileX: state.coreTileX,
      tileY: state.coreTileY,
    });
    expect(coreInspection).toEqual(
      inspectSwarmStateTile(state, state.coreTileX, state.coreTileY),
    );
    expect(coreInspection?.title).toBe('Core HQ');
    expect(coreInspection?.hp).toBe(STANDARD_CONFIG.coreMaxHp);

    // 2. Out-of-bounds returns null cleanly
    expect(
      await host.query({ kind: 'inspectTile', tileX: -1, tileY: 0 }),
    ).toBeNull();

    // 3. Find a buildable open tile inside Core power range, place a Relay Pylon, step, and query
    const coreRange = BUILDING_DEFS[BUILDING_CORE].relayRangeTiles;
    let buildX = -1;
    let buildY = -1;
    for (let dy = -4; dy <= 4 && buildX < 0; dy++) {
      for (let dx = -4; dx <= 4 && buildX < 0; dx++) {
        if (dx * dx + dy * dy > coreRange * coreRange) continue;
        const tx = state.coreTileX + dx;
        const ty = state.coreTileY + dy;
        const cell = ty * state.width + tx;
        if (
          state.tiles[cell] === TILE_OPEN &&
          state.buildings[cell] === BUILDING_NONE
        ) {
          buildX = tx;
          buildY = ty;
        }
      }
    }
    expect(buildX).toBeGreaterThanOrEqual(0);

    // Query with planned blueprint overlay before building exists
    const plannedInfo = await host.query({
      kind: 'inspectTile',
      tileX: buildX,
      tileY: buildY,
      plannedBlueprint: {
        tool: 'place',
        buildingId: BUILDING_PYLON,
        playerId: 1,
        plannerName: 'Atlas',
        paused: true,
      },
    });
    expect(plannedInfo?.title).toBe('Relay Pylon');
    expect(plannedInfo?.statusLabel).toBe('PLANNED · PAUSED');
    expect(plannedInfo?.subtitle).toContain('Planned by Atlas');
    expect(rawSim.hash()).toEqual(hashBefore);

    // Place the Relay Pylon and advance 1 tick -> query reads live powered state
    host.enqueue(createPlaceBuildingCmd(1, 0, 1, buildX, buildY, BUILDING_PYLON));
    host.stepOnce();

    const hashAfterBuild = rawSim.hash();
    const builtInfo = await host.query({
      kind: 'inspectTile',
      tileX: buildX,
      tileY: buildY,
    });
    expect(builtInfo).toEqual(inspectSwarmStateTile(rawSim.getState(), buildX, buildY));
    expect(builtInfo?.title).toBe('Relay Pylon');
    expect(builtInfo?.statusLabel).toBe('POWERED');
    expect(builtInfo?.hp).toBe(BUILDING_DEFS[BUILDING_PYLON].maxHp);
    expect(rawSim.hash()).toEqual(hashAfterBuild);

    host.dispose();
  });

  it('routes tile inspection over WorkerHost.query() -> WorkerRuntime with zero main-thread sim copies', async () => {
    const queryableSim = createInspectableSwarmSim();
    let terminated = false;
    let runtimeRef: WorkerRuntime<
      SwarmSimConfig,
      SwarmCommand,
      SwarmWorldDelta,
      SwarmHudTelemetry,
      SwarmQueryRequest,
      SwarmQueryResponse
    > | null = null;

    let onMsg:
      | ((event: {
          readonly data: WorkerToHostMessage<
            SwarmWorldDelta,
            SwarmHudTelemetry,
            SwarmCommand,
            SwarmQueryResponse
          >;
        }) => void)
      | null = null;
    const workerLike: WorkerLike<
      SwarmSimConfig,
      SwarmCommand,
      SwarmWorldDelta,
      SwarmHudTelemetry,
      SwarmQueryRequest,
      SwarmQueryResponse
    > = {
      get onmessage() {
        return onMsg;
      },
      set onmessage(fn) {
        onMsg = fn;
      },
      onerror: null,
      postMessage(
        message: HostToWorkerMessage<SwarmSimConfig, SwarmCommand, SwarmQueryRequest>,
      ) {
        if (!terminated) {
          runtimeRef?.handleMessage(message);
        }
      },
      terminate() {
        terminated = true;
        runtimeRef?.dispose();
      },
    };

    runtimeRef = new WorkerRuntime(queryableSim, {
      postMessage(
        message: WorkerToHostMessage<
          SwarmWorldDelta,
          SwarmHudTelemetry,
          SwarmCommand,
          SwarmQueryResponse
        >,
      ) {
        if (!terminated) {
          onMsg?.({ data: message });
        }
      },
    });

    const host = new WorkerHost(workerLike);
    host.init(9001, STANDARD_CONFIG, { clockMode: 'local', paused: true });

    const coreX = STANDARD_CONFIG.width >> 1;
    const coreY = STANDARD_CONFIG.height >> 1;
    const res = await host.query({
      kind: 'inspectTile',
      tileX: coreX,
      tileY: coreY,
    });

    expect(res?.title).toBe('Core HQ');
    expect(res?.tileX).toBe(coreX);
    expect(res?.tileY).toBe(coreY);
    expect(res?.hp).toBe(STANDARD_CONFIG.coreMaxHp);
    expect(res?.statusLabel).toBe('POWER SOURCE');

    host.dispose();
    expect(terminated).toBe(true);
  });
});
