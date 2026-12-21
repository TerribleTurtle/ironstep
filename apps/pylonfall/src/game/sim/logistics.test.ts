import { describe, expect, it } from 'vitest';
import { WorkerRuntime } from '@terribleturtles/ironstep/runtime';
import type {
  RuntimeScheduler,
  RuntimeTimerHandle,
  WorkerToHostMessage,
} from '@terribleturtles/ironstep/runtime';
import { firstDivergingDigestSlot } from '@terribleturtles/ironstep/sim';
import { UNIT_STRIDE_BYTES } from '@terribleturtles/ironstep/sim';
import type { PackedFrameMeta } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET,
  BUILDING_WALL,
  PLACEABLE_BUILDING_IDS,
  POWER_STATE_DRAINING,
  SIM_TICK_HZ,
  SIM_TICK_MS,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  STANDARD_CONFIG,
  TILE_CLIFF,
  TILE_OPEN,
  TILE_ORE,
  UNIT_KIND_SWARMER,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
  getBuildingDef,
} from './config.ts';
import type {
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from './config.ts';
import { rebuildTopology } from './state.ts';
import { SwarmSim, createSwarmSim } from './swarmSim.ts';

const TEST_FIXTURES = {
  seed: 0x20260419,
  playerId: 1,
  highCredits: 5000,
  coreRelayRange: BUILDING_DEFS[BUILDING_CORE].relayRangeTiles,
  pylonRelayRange: BUILDING_DEFS[BUILDING_PYLON].relayRangeTiles,
  extractorCapTicks: BUILDING_DEFS[BUILDING_EXTRACTOR].capacitorTicks,
  turretCapTicks: BUILDING_DEFS[BUILDING_TURRET].capacitorTicks,
  extractorIncome: BUILDING_DEFS[BUILDING_EXTRACTOR].incomePerSec,
  pylon1OffsetX: 5,
  pylon2OffsetX: 15,
  extractorOffsetX: 22,
  turretOffsetX: 22,
  turretOffsetY: 2,
  openTileOffsetX: 6,
  openTileOffsetY: 0,
  midDrainTicks: 25,
  postDrainExtraTicks: 15,
  idleBridgeTicks: 60,
  breachSwarmCount: 64,
  breachMaxTicks: 260,
} as const;

function createHighCreditConfig(): SwarmSimConfig {
  return {
    ...STANDARD_CONFIG,
    startingCredits: TEST_FIXTURES.highCredits,
  };
}

/** Prepare deterministic open corridor & ore vein east of Core for repeatable relay tests. */
function prepareRelayTestCorridor(sim: SwarmSim): {
  readonly cx: number;
  readonly cy: number;
  readonly pylon1X: number;
  readonly pylon2X: number;
  readonly extractorX: number;
  readonly turretX: number;
  readonly turretY: number;
} {
  const st = sim.getState();
  const cx = st.coreTileX;
  const cy = st.coreTileY;
  const pylon1X = cx + TEST_FIXTURES.pylon1OffsetX;
  const pylon2X = cx + TEST_FIXTURES.pylon2OffsetX;
  const extractorX = cx + TEST_FIXTURES.extractorOffsetX;
  const turretX = cx + TEST_FIXTURES.turretOffsetX;
  const turretY = cy + TEST_FIXTURES.turretOffsetY;

  for (let dy = -3; dy <= 4; dy++) {
    for (let dx = 3; dx <= TEST_FIXTURES.extractorOffsetX + 2; dx++) {
      const cell = (cy + dy) * st.width + (cx + dx);
      st.tiles[cell] = TILE_OPEN;
    }
  }
  st.tiles[cy * st.width + extractorX] = TILE_ORE;
  rebuildTopology(st);

  return { cx, cy, pylon1X, pylon2X, extractorX, turretX, turretY };
}

class SyncFakeScheduler implements RuntimeScheduler {
  public nowMs = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

  public now(): number {
    return this.nowMs;
  }

  public setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle {
    const id = this.nextId++;
    this.timers.set(id, { dueMs: this.nowMs + Math.max(0, delayMs), cb: callback });
    return { id };
  }

  public clearTimeout(handle: RuntimeTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public advanceTicks(ticks: number): void {
    const target = this.nowMs + ticks * SIM_TICK_MS;
    while (true) {
      let nextId: number | null = null;
      let nextDue = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.dueMs <= target && entry.dueMs < nextDue) {
          nextDue = entry.dueMs;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId);
      this.timers.delete(nextId);
      if (entry !== undefined) {
        this.nowMs = entry.dueMs;
        entry.cb();
      }
    }
    this.nowMs = target;
  }
}

describe('Wave 2.1a building registry, Relay Pylon BFS power, capacitor drain & split bridge', () => {
  it('enforces exhaustive BUILDING_DEFS placement, ore vein gating, Core protection, and generalized breaching', () => {
    const allIds = [
      BUILDING_NONE,
      BUILDING_CORE,
      BUILDING_WALL,
      BUILDING_PYLON,
      BUILDING_EXTRACTOR,
      BUILDING_TURRET,
    ] as const;

    for (const id of allIds) {
      const def = getBuildingDef(id);
      expect(def.id).toBe(id);
      expect(def).toBe(BUILDING_DEFS[id]);
    }
    for (const id of PLACEABLE_BUILDING_IDS) {
      expect(BUILDING_DEFS[id].placeable).toBe(true);
      expect(BUILDING_DEFS[id].removable).toBe(true);
      expect(BUILDING_DEFS[id].buildCost).toBeGreaterThan(0);
    }

    const sim = createSwarmSim();
    const config = createHighCreditConfig();
    sim.init(TEST_FIXTURES.seed, config);
    const { cx, cy, extractorX } = prepareRelayTestCorridor(sim);
    const openX = cx + TEST_FIXTURES.openTileOffsetX;
    const openY = cy + TEST_FIXTURES.openTileOffsetY;

    // 1. Extractor on open ground must fail; on ore vein must succeed
    const creditsBefore = sim.getState().credits;
    sim.step(1, [
      createPlaceBuildingCmd(1, 1, TEST_FIXTURES.playerId, openX, openY, BUILDING_EXTRACTOR),
    ]);
    expect(sim.getState().buildings[openY * config.width + openX]).toBe(BUILDING_NONE);
    expect(sim.getState().credits).toBe(creditsBefore);

    sim.step(2, [
      createPlaceBuildingCmd(2, 2, TEST_FIXTURES.playerId, extractorX, cy, BUILDING_EXTRACTOR),
    ]);
    expect(sim.getState().buildings[cy * config.width + extractorX]).toBe(BUILDING_EXTRACTOR);
    expect(sim.getState().credits).toBe(
      creditsBefore - BUILDING_DEFS[BUILDING_EXTRACTOR].buildCost,
    );

    // 2. Core cannot be removed
    const creditsBeforeCoreRemove = sim.getState().credits;
    sim.step(3, [createRemoveBuildingCmd(3, 3, TEST_FIXTURES.playerId, cx, cy)]);
    expect(sim.getState().buildings[cy * config.width + cx]).toBe(BUILDING_CORE);
    expect(sim.getState().credits).toBe(creditsBeforeCoreRemove);

    // 3. Enemies breach a blocking Relay Pylon (not just walls) without inflating wallsDestroyed
    // Seal column openX with cliffs except (openX, openY) so COST_BUILDING=24 routes through the Pylon
    const st = sim.getState();
    for (let ty = 0; ty < config.height; ty++) {
      if (ty === openY) continue;
      st.tiles[ty * config.width + openX] = TILE_CLIFF;
    }
    rebuildTopology(st);
    const pylonCell = openY * config.width + openX;
    sim.step(4, [
      createPlaceBuildingCmd(4, 4, TEST_FIXTURES.playerId, openX, openY, BUILDING_PYLON),
      createSpawnSwarmCmd(
        4,
        5,
        TEST_FIXTURES.playerId,
        TEST_FIXTURES.breachSwarmCount,
        openX + 2,
        openY,
        UNIT_KIND_SWARMER,
      ),
    ]);
    expect(sim.getState().buildings[pylonCell]).toBe(BUILDING_PYLON);

    let pylonDestroyedTick = -1;
    for (let t = 5; t <= TEST_FIXTURES.breachMaxTicks; t++) {
      sim.step(t, []);
      if (sim.getState().buildings[pylonCell] === BUILDING_NONE) {
        pylonDestroyedTick = t;
        break;
      }
    }
    expect(pylonDestroyedTick).toBeGreaterThan(4);
    expect(sim.getState().buildingsDestroyed).toBeGreaterThanOrEqual(1);
    expect(sim.getState().wallsDestroyed).toBe(0);
  });

  it('connects distant Ore Extractor & Turret via BFS Relay Pylons, drains capacitor on severance with exact snapshot round-trip parity, and resumes income on reconnect', () => {
    const config = createHighCreditConfig();
    const sim = createSwarmSim();
    sim.init(TEST_FIXTURES.seed, config);
    const { cy, pylon1X, pylon2X, extractorX, turretX, turretY } =
      prepareRelayTestCorridor(sim);
    const width = config.width;

    const pylon1Cell = cy * width + pylon1X;
    const pylon2Cell = cy * width + pylon2X;
    const extractorCell = cy * width + extractorX;
    const turretCell = turretY * width + turretX;

    // Tick 1: Place Extractor & Turret out of Core range (distance 20 > Core range 12) -> unpowered
    sim.step(1, [
      createPlaceBuildingCmd(1, 1, TEST_FIXTURES.playerId, extractorX, cy, BUILDING_EXTRACTOR),
      createPlaceBuildingCmd(1, 2, TEST_FIXTURES.playerId, turretX, turretY, BUILDING_TURRET),
    ]);
    expect(sim.getState().buildingPowerState[extractorCell]).toBe(POWER_STATE_UNPOWERED);
    expect(sim.getState().buildingPowerState[turretCell]).toBe(POWER_STATE_UNPOWERED);
    expect(sim.getState().activeExtractors).toBe(0);
    expect(sim.getState().incomePerSec).toBe(config.passiveIncomePerSec);

    // Run 19 more ticks (reach tick 20 = 1st income tick) -> only passive income arrives
    const creditsAfterPlace = sim.getState().credits;
    for (let t = 2; t <= SIM_TICK_HZ; t++) {
      sim.step(t, []);
    }
    expect(sim.getState().credits).toBe(creditsAfterPlace + config.passiveIncomePerSec);

    // Tick 21: Link Core -> Pylon1 (dist 8 <= 12) -> Pylon2 (dist 8 <= 10) -> Extractor & Turret (dist <= 5 <= 10)
    sim.step(21, [
      createPlaceBuildingCmd(21, 3, TEST_FIXTURES.playerId, pylon1X, cy, BUILDING_PYLON),
      createPlaceBuildingCmd(21, 4, TEST_FIXTURES.playerId, pylon2X, cy, BUILDING_PYLON),
    ]);

    const connectedState = sim.getState();
    expect(connectedState.buildingConnected[pylon1Cell]).toBe(1);
    expect(connectedState.buildingConnected[pylon2Cell]).toBe(1);
    expect(connectedState.buildingConnected[extractorCell]).toBe(1);
    expect(connectedState.buildingConnected[turretCell]).toBe(1);
    expect(connectedState.buildingPowerState[extractorCell]).toBe(POWER_STATE_POWERED);
    expect(connectedState.buildingPowerState[turretCell]).toBe(POWER_STATE_POWERED);
    expect(connectedState.buildingCapacitor[extractorCell]).toBe(TEST_FIXTURES.extractorCapTicks);
    expect(connectedState.buildingCapacitor[turretCell]).toBe(TEST_FIXTURES.turretCapTicks);
    expect(connectedState.powerLinkCount).toBe(4);
    expect(connectedState.activeExtractors).toBe(1);
    expect(connectedState.incomePerSec).toBe(
      config.passiveIncomePerSec + TEST_FIXTURES.extractorIncome,
    );

    // Run to tick 40 (2nd income tick) -> passive + extractor income arrives
    const creditsAfterLink = sim.getState().credits;
    for (let t = 22; t <= SIM_TICK_HZ * 2; t++) {
      sim.step(t, []);
    }
    expect(sim.getState().credits).toBe(
      creditsAfterLink + config.passiveIncomePerSec + TEST_FIXTURES.extractorIncome,
    );

    // Tick 41: Sever Pylon 1! Downstream Pylon 2 goes unpowered immediately; Extractor & Turret enter DRAINING
    const severTick = SIM_TICK_HZ * 2 + 1;
    sim.step(severTick, [
      createRemoveBuildingCmd(severTick, 5, TEST_FIXTURES.playerId, pylon1X, cy),
    ]);

    const afterSever = sim.getState();
    expect(afterSever.buildingConnected[pylon2Cell]).toBe(0);
    expect(afterSever.buildingConnected[extractorCell]).toBe(0);
    expect(afterSever.buildingConnected[turretCell]).toBe(0);
    expect(afterSever.buildingPowerState[pylon2Cell]).toBe(POWER_STATE_UNPOWERED);
    expect(afterSever.buildingPowerState[extractorCell]).toBe(POWER_STATE_DRAINING);
    expect(afterSever.buildingPowerState[turretCell]).toBe(POWER_STATE_DRAINING);
    // Step 4 decremented capacitor by 1 on the sever tick
    expect(afterSever.buildingCapacitor[extractorCell]).toBe(
      TEST_FIXTURES.extractorCapTicks - 1,
    );
    expect(afterSever.buildingCapacitor[turretCell]).toBe(TEST_FIXTURES.turretCapTicks - 1);

    // Advance mid-way through drain, then serialize -> deserialize into a fresh SwarmSim
    const snapshotTick = severTick + TEST_FIXTURES.midDrainTicks;
    for (let t = severTick + 1; t <= snapshotTick; t++) {
      sim.step(t, []);
    }

    const bytes = sim.serialize();
    const restored = new SwarmSim();
    restored.deserialize(bytes);
    expect(firstDivergingDigestSlot(sim.hash(), restored.hash())).toBeNull();
    expect(restored.getState().buildingPowerState[extractorCell]).toBe(POWER_STATE_DRAINING);
    expect(restored.getState().buildingCapacitor[extractorCell]).toBe(
      sim.getState().buildingCapacitor[extractorCell],
    );

    // Step both uninterrupted & restored sims past full capacitor drain for both Extractor & Turret
    const endDrainTick =
      severTick + TEST_FIXTURES.turretCapTicks + TEST_FIXTURES.postDrainExtraTicks;
    for (let t = snapshotTick + 1; t <= endDrainTick; t++) {
      sim.step(t, []);
      restored.step(t, []);
    }

    // Exact bit-for-bit parity across all 5 subsystems after full capacitor drain
    expect(firstDivergingDigestSlot(sim.hash(), restored.hash())).toBeNull();
    expect(restored.hash()).toEqual(sim.hash());

    const starved = restored.getState();
    expect(starved.buildingCapacitor[extractorCell]).toBe(0);
    expect(starved.buildingCapacitor[turretCell]).toBe(0);
    expect(starved.buildingPowerState[extractorCell]).toBe(POWER_STATE_UNPOWERED);
    expect(starved.buildingPowerState[turretCell]).toBe(POWER_STATE_UNPOWERED);
    expect(starved.activeExtractors).toBe(0);
    expect(starved.drainingBuildings).toBe(0);
    expect(starved.incomePerSec).toBe(config.passiveIncomePerSec);

    // Verify starved extractor adds 0 extra credits over a full 20-tick income cycle
    const creditsWhileStarved = restored.getState().credits;
    for (let t = endDrainTick + 1; t <= endDrainTick + SIM_TICK_HZ; t++) {
      restored.step(t, []);
    }
    expect(restored.getState().credits).toBe(
      creditsWhileStarved + config.passiveIncomePerSec,
    );

    // Reconnect Pylon 1 -> power, capacitors, and Extractor income resume immediately
    const reconnectTick = endDrainTick + SIM_TICK_HZ + 1;
    restored.step(reconnectTick, [
      createPlaceBuildingCmd(reconnectTick, 6, TEST_FIXTURES.playerId, pylon1X, cy, BUILDING_PYLON),
    ]);
    expect(restored.getState().buildingPowerState[extractorCell]).toBe(POWER_STATE_POWERED);
    expect(restored.getState().buildingPowerState[turretCell]).toBe(POWER_STATE_POWERED);
    expect(restored.getState().buildingCapacitor[extractorCell]).toBe(
      TEST_FIXTURES.extractorCapTicks,
    );
    expect(restored.getState().incomePerSec).toBe(
      config.passiveIncomePerSec + TEST_FIXTURES.extractorIncome,
    );
  });

  it('streams live per-tick HUD credits over WorkerRuntime with zero terrain re-sends and zero worldDelta uploads on idle ticks', () => {
    const sim = createSwarmSim();
    const scheduler = new SyncFakeScheduler();
    const frames: Array<PackedFrameMeta<SwarmWorldDelta, SwarmHudTelemetry>> = [];

    const runtime = new WorkerRuntime<
      SwarmSimConfig,
      ReturnType<typeof createPlaceBuildingCmd>,
      SwarmWorldDelta,
      SwarmHudTelemetry
    >(
      sim,
      {
        postMessage(message: WorkerToHostMessage<SwarmWorldDelta, SwarmHudTelemetry>) {
          if (message.type === 'frame') {
            frames.push(message.meta);
            runtime.handleMessage({
              type: 'recycle',
              sessionId: message.sessionId,
              buf: message.unitBuf,
            });
          }
        },
      },
      { scheduler, snapshotIntervalTicks: 40 },
    );

    const config = createHighCreditConfig();
    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: TEST_FIXTURES.seed,
      config,
      clockMode: 'local',
      paused: false,
    });

    // Frame 0 must send static terrain once
    const initFrame = frames[0];
    expect(initFrame).toBeDefined();
    expect(initFrame?.worldDelta).not.toBeNull();
    expect(initFrame?.worldDelta?.tiles).not.toBeNull();
    expect(initFrame?.hud?.credits).toBe(config.startingCredits);

    // Place a wall on tick 1 -> emits building worldDelta with tiles === null (static terrain NOT re-sent)
    const cx = config.width >> 1;
    const cy = config.height >> 1;
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createPlaceBuildingCmd(1, 0, TEST_FIXTURES.playerId, cx + 4, cy, BUILDING_WALL),
    });
    scheduler.advanceTicks(1);

    const placeFrame = frames[frames.length - 1];
    expect(placeFrame?.tick).toBe(1);
    expect(placeFrame?.worldDelta).not.toBeNull();
    expect(placeFrame?.worldDelta?.tiles).toBeNull();
    expect(placeFrame?.worldDelta?.hasStructuralChange).toBe(true);
    const creditsAfterWall = placeFrame?.hud?.credits ?? 0;
    expect(creditsAfterWall).toBe(config.startingCredits - config.wallBuildCost);

    // Advance 60 idle ticks (3 simulated seconds) -> live credits tick up 3x with ZERO worldDelta payloads!
    const framesBeforeIdle = frames.length;
    scheduler.advanceTicks(TEST_FIXTURES.idleBridgeTicks);

    const idleFrames = frames.slice(framesBeforeIdle);
    expect(idleFrames.length).toBe(TEST_FIXTURES.idleBridgeTicks);
    for (const f of idleFrames) {
      expect(f.worldDelta).toBeNull();
      expect(f.hud).toBeDefined();
    }

    const finalCredits = idleFrames[idleFrames.length - 1]?.hud?.credits ?? 0;
    const expectedIncomeCycles = Math.floor(
      (1 + TEST_FIXTURES.idleBridgeTicks) / SIM_TICK_HZ,
    );
    expect(finalCredits).toBe(
      creditsAfterWall + expectedIncomeCycles * config.passiveIncomePerSec,
    );

    // Direct packRenderFrame check with explicit lastTerrainVersion also verifies terrain-once split
    const buf = new ArrayBuffer(config.maxUnits * UNIT_STRIDE_BYTES);
    const st = sim.getState();
    const directNoDelta = sim.packRenderFrame(buf, st.worldVersion, st.terrainVersion);
    expect(directNoDelta.worldDelta).toBeNull();
    expect(directNoDelta.hud?.credits).toBe(finalCredits);
  });
});
