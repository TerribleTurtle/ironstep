import { describe, expect, it } from 'vitest';
import { UNIT_STRIDE_BYTES } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  SPAWN_FRONT_NORTH,
  STANDARD_CONFIG,
  TELEGRAPH_CONFIG,
  TILE_CLIFF,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  WAVE_SPAWN_BURSTS,
  coalesceWorldDelta,
  createPlaceBuildingCmd,
} from './config.ts';
import type { SwarmSimConfig } from './config.ts';
import { formatWaveBurstForecast, isWaveBurstTelegraphed } from './hudFormat.ts';
import {
  evaluateBuildingPlacement,
  formatPlacementFeedback,
  projectPowerNetworkWithBlueprints,
  validateBuildingPlacement,
} from './placement.ts';
import { rebuildTopology } from './state.ts';
import { createSwarmSim } from './swarmSim.ts';

const PLACEMENT_TEST_FIXTURES = {
  seed: 0x22b00001,
  playerId: 1,
  highCredits: 2000,
  lowCredits: 5,
  coreRelayRange: BUILDING_DEFS[BUILDING_CORE].relayRangeTiles,
  pylonRelayRange: BUILDING_DEFS[BUILDING_PYLON].relayRangeTiles,
} as const;

describe('Wave 2.2b shared placement oracle & portalPaths telemetry', () => {
  it('matches rebuildPowerNetwork at exact Core relay boundary (dist = 12 vs 13) and never leaks off outer 3x3 Core tiles', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: PLACEMENT_TEST_FIXTURES.highCredits,
      waveDirectorEnabled: false,
    };
    const sim = createSwarmSim();
    sim.init(PLACEMENT_TEST_FIXTURES.seed, config);
    const st = sim.getState();
    const cx = st.coreTileX;
    const cy = st.coreTileY;

    // Clear an unobstructed horizontal strip east of Core up to dist = 16
    for (let dx = 2; dx <= 16; dx++) {
      const cell = cy * st.width + (cx + dx);
      st.tiles[cell] = TILE_OPEN;
      st.buildings[cell] = BUILDING_NONE;
    }
    rebuildTopology(st);

    const dist12X = cx + PLACEMENT_TEST_FIXTURES.coreRelayRange; // dist = 12 from coreCenter (11 from outer Core tile)
    const dist13X = cx + PLACEMENT_TEST_FIXTURES.coreRelayRange + 1; // dist = 13 from coreCenter (12 from outer Core tile!)

    // Oracle evaluation BEFORE placing: dist = 12 powered, dist = 13 unpowered
    const eval12 = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      st.credits,
      st.config,
      dist12X,
      cy,
      BUILDING_TURRET_PULSE,
    );
    const eval13 = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      st.credits,
      st.config,
      dist13X,
      cy,
      BUILDING_TURRET_PULSE,
    );

    expect(eval12.valid).toBe(true);
    expect(eval12.reason).toBe('none');
    expect(eval12.willBePowered).toBe(true);
    expect(eval12.previewLinks).toEqual([
      {
        fromX: cx,
        fromY: cy,
        toX: dist12X,
        toY: cy,
        direction: 'inbound',
      },
    ]);

    expect(eval13.valid).toBe(true);
    expect(eval13.reason).toBe('none');
    expect(eval13.willBePowered).toBe(false);
    expect(eval13.previewLinks).toEqual([]);
    expect(formatPlacementFeedback(eval13, BUILDING_TURRET_PULSE)).toEqual({
      tone: 'warn',
      message: 'Out of Power Range — place Relay Pylon',
    });

    // Place both turrets in the actual sim and confirm exact parity with rebuildPowerNetwork()
    sim.step(1, [
      createPlaceBuildingCmd(
        1,
        1,
        PLACEMENT_TEST_FIXTURES.playerId,
        dist12X,
        cy,
        BUILDING_TURRET_PULSE,
      ),
      createPlaceBuildingCmd(
        1,
        2,
        PLACEMENT_TEST_FIXTURES.playerId,
        dist13X,
        cy,
        BUILDING_TURRET_PULSE,
      ),
    ]);

    expect(st.buildingPowerState[cy * st.width + dist12X]).toBe(POWER_STATE_POWERED);
    expect(st.buildingPowerState[cy * st.width + dist13X]).toBe(POWER_STATE_UNPOWERED);

    // Also verify coreHp === 0 disables power predictions identically to rebuildPowerNetwork
    const evalCoreDead = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      0,
      st.credits,
      st.config,
      cx + 4,
      cy,
      BUILDING_TURRET_PULSE,
    );
    expect(evalCoreDead.willBePowered).toBe(false);
    expect(evalCoreDead.previewLinks).toEqual([]);
  });

  it('previews both inbound Core/Pylon links and outbound wake-up links when hovering a Relay Pylon', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: PLACEMENT_TEST_FIXTURES.highCredits,
      waveDirectorEnabled: false,
    };
    const sim = createSwarmSim();
    sim.init(PLACEMENT_TEST_FIXTURES.seed, config);
    const st = sim.getState();
    const cx = st.coreTileX;
    const cy = st.coreTileY;

    for (let dx = 2; dx <= 24; dx++) {
      const cell = cy * st.width + (cx + dx);
      st.tiles[cell] = TILE_OPEN;
      st.buildings[cell] = BUILDING_NONE;
    }
    rebuildTopology(st);

    // Place an offline turret at dist = 14 (outside Core range 5)
    const offlineTurretX = cx + 14;
    sim.step(1, [
      createPlaceBuildingCmd(
        1,
        1,
        PLACEMENT_TEST_FIXTURES.playerId,
        offlineTurretX,
        cy,
        BUILDING_TURRET_PULSE,
      ),
    ]);
    expect(st.buildingPowerState[cy * st.width + offlineTurretX]).toBe(
      POWER_STATE_UNPOWERED,
    );

    // Hover a Relay Pylon at dist = 5 (inside Core range 5, and distance 9 <= 12 from offline turret)
    const pylonX = cx + 5;
    const pylonEval = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      st.credits,
      st.config,
      pylonX,
      cy,
      BUILDING_PYLON,
    );

    expect(pylonEval.valid).toBe(true);
    expect(pylonEval.willBePowered).toBe(true);
    expect(pylonEval.previewLinks).toEqual([
      {
        fromX: cx,
        fromY: cy,
        toX: pylonX,
        toY: cy,
        direction: 'inbound',
      },
      {
        fromX: pylonX,
        fromY: cy,
        toX: offlineTurretX,
        toY: cy,
        direction: 'outbound',
      },
    ]);

    // Placing that Relay Pylon must actually power the offline turret in sim
    sim.step(2, [
      createPlaceBuildingCmd(
        2,
        1,
        PLACEMENT_TEST_FIXTURES.playerId,
        pylonX,
        cy,
        BUILDING_PYLON,
      ),
    ]);
    expect(st.buildingPowerState[cy * st.width + pylonX]).toBe(POWER_STATE_POWERED);
    expect(st.buildingPowerState[cy * st.width + offlineTurretX]).toBe(POWER_STATE_POWERED);
  });

  it('classifies every invalid placement reason identically to SwarmSim', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: PLACEMENT_TEST_FIXTURES.highCredits,
      waveDirectorEnabled: false,
    };
    const sim = createSwarmSim();
    sim.init(PLACEMENT_TEST_FIXTURES.seed, config);
    const st = sim.getState();
    const cx = st.coreTileX;
    const cy = st.coreTileY;

    const openX = cx + 4;
    const cliffX = 0;
    const portalX = st.portalCoords[0] ?? 0;
    const portalY = st.portalCoords[1] ?? 0;
    const oreX = cx + 5;
    const richOreX = cx + 6;
    st.tiles[cy * st.width + openX] = TILE_OPEN;
    st.tiles[cy * st.width + oreX] = TILE_ORE;
    st.tiles[cy * st.width + richOreX] = TILE_ORE_RICH;
    st.tiles[0] = TILE_CLIFF;
    st.tiles[portalY * st.width + portalX] = TILE_PORTAL;

    // Out of bounds
    expect(
      validateBuildingPlacement(
        st.tiles,
        st.buildings,
        st.width,
        st.height,
        st.credits,
        st.config,
        -1,
        0,
        BUILDING_WALL,
      ),
    ).toBe('out_of_bounds');

    // Cliff
    expect(
      validateBuildingPlacement(
        st.tiles,
        st.buildings,
        st.width,
        st.height,
        st.credits,
        st.config,
        cliffX,
        0,
        BUILDING_WALL,
      ),
    ).toBe('cliff');

    // Portal
    expect(
      validateBuildingPlacement(
        st.tiles,
        st.buildings,
        st.width,
        st.height,
        st.credits,
        st.config,
        portalX,
        portalY,
        BUILDING_WALL,
      ),
    ).toBe('portal');

    // Occupied (Core tile)
    expect(
      validateBuildingPlacement(
        st.tiles,
        st.buildings,
        st.width,
        st.height,
        st.credits,
        st.config,
        cx,
        cy,
        BUILDING_WALL,
      ),
    ).toBe('occupied');

    // Needs Ore (Extractor on open tile vs ore & rich ore)
    expect(
      validateBuildingPlacement(
        st.tiles,
        st.buildings,
        st.width,
        st.height,
        st.credits,
        st.config,
        openX,
        cy,
        BUILDING_EXTRACTOR,
      ),
    ).toBe('needs_ore');
    expect(
      validateBuildingPlacement(
        st.tiles,
        st.buildings,
        st.width,
        st.height,
        st.credits,
        st.config,
        oreX,
        cy,
        BUILDING_EXTRACTOR,
      ),
    ).toBe('none');
    expect(
      validateBuildingPlacement(
        st.tiles,
        st.buildings,
        st.width,
        st.height,
        st.credits,
        st.config,
        richOreX,
        cy,
        BUILDING_EXTRACTOR,
      ),
    ).toBe('none');

    // Insufficient credits
    const lowCreditEval = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      PLACEMENT_TEST_FIXTURES.lowCredits,
      st.config,
      oreX,
      cy,
      BUILDING_EXTRACTOR,
    );
    expect(lowCreditEval.valid).toBe(false);
    expect(lowCreditEval.reason).toBe('insufficient_credits');
    expect(formatPlacementFeedback(lowCreditEval, BUILDING_EXTRACTOR)).toEqual({
      tone: 'error',
      message: `Need ${BUILDING_DEFS[BUILDING_EXTRACTOR].buildCost} credits`,
    });
  });

  it('emits 12-waypoint portalPaths on structural/terrain deltas, omits on damage-only deltas, and formats wave forecasts', () => {
    const sim = createSwarmSim();
    sim.init(PLACEMENT_TEST_FIXTURES.seed, STANDARD_CONFIG);
    const st = sim.getState();
    const buf = new ArrayBuffer(STANDARD_CONFIG.maxUnits * UNIT_STRIDE_BYTES);

    // Frame 0 structural/terrain delta must include portalPaths + portalFrontMask
    const frame0 = sim.packRenderFrame(buf, 0, 0);
    const d0 = frame0.worldDelta;
    expect(d0).not.toBeNull();
    expect(d0?.portalFrontMask?.length).toBe(4);
    expect(d0?.portalPaths?.length).toBe(
      4 * TELEGRAPH_CONFIG.portalPathWaypoints * 2,
    );

    // First waypoint of each portal path matches portalCoords, and path progresses toward Core
    for (let p = 0; p < 4; p++) {
      const base = p * TELEGRAPH_CONFIG.portalPathWaypoints * 2;
      const px = st.portalCoords[p * 2] ?? -1;
      const py = st.portalCoords[p * 2 + 1] ?? -1;
      expect(d0?.portalPaths?.[base]).toBe(px);
      expect(d0?.portalPaths?.[base + 1]).toBe(py);

      const secondX = d0?.portalPaths?.[base + 2] ?? -1;
      const secondY = d0?.portalPaths?.[base + 3] ?? -1;
      expect(secondX).toBeGreaterThanOrEqual(0);
      expect(secondY).toBeGreaterThanOrEqual(0);
      const startDistSq =
        (px - st.coreTileX) * (px - st.coreTileX) +
        (py - st.coreTileY) * (py - st.coreTileY);
      const nextDistSq =
        (secondX - st.coreTileX) * (secondX - st.coreTileX) +
        (secondY - st.coreTileY) * (secondY - st.coreTileY);
      expect(nextDistSq).toBeLessThan(startDistSq);
    }

    // Damage-only worldVersion bump omits portalPaths; coalesceWorldDelta preserves them
    st.worldVersion = (st.worldVersion + 1) >>> 0;
    st.hasStructuralWorldChange = false;
    const frame1 = sim.packRenderFrame(buf, d0?.worldVersion ?? 0, d0?.terrainVersion ?? 0);
    const d1 = frame1.worldDelta;
    expect(d1).not.toBeNull();
    expect(d1?.hasStructuralChange).toBe(false);
    expect(d1?.portalPaths).toBeNull();

    if (d0 !== null && d1 !== null) {
      const coalesced = coalesceWorldDelta(d0, d1);
      expect(coalesced.portalPaths).toBe(d0.portalPaths);
    }

    // Wave forecast formatting & 15s telegraph window
    const burst0 = WAVE_SPAWN_BURSTS[0];
    expect(burst0).toBeDefined();
    if (burst0 !== undefined) {
      expect(burst0.front).toBe(SPAWN_FRONT_NORTH);
      expect(isWaveBurstTelegraphed(burst0, 299)).toBe(false);
      expect(isWaveBurstTelegraphed(burst0, 300)).toBe(true);
      expect(isWaveBurstTelegraphed(burst0, 600)).toBe(true);
      expect(formatWaveBurstForecast(burst0, 300)).toBe(
        'IN 0:15 · NORTH · 32 Swarmers',
      );
    }
  });

  it('projects chained ghost relay blueprints and queued removals for paused placement previews', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: PLACEMENT_TEST_FIXTURES.highCredits,
      waveDirectorEnabled: false,
    };
    const sim = createSwarmSim();
    sim.init(PLACEMENT_TEST_FIXTURES.seed, config);
    const st = sim.getState();
    const cx = st.coreTileX;
    const cy = st.coreTileY;
    const coreCell = cy * st.width + cx;
    const coreRange = PLACEMENT_TEST_FIXTURES.coreRelayRange;
    const step = PLACEMENT_TEST_FIXTURES.pylonRelayRange;

    // Clear a long horizontal strip east of Core for a 2-pylon ghost chain + turret
    for (let dx = 2; dx <= coreRange + step * 2 + 2; dx++) {
      const cell = cy * st.width + (cx + dx);
      st.tiles[cell] = TILE_OPEN;
      st.buildings[cell] = BUILDING_NONE;
    }
    // Cliff tile within Core range to confirm invalid ghost relays are ignored
    const cliffX = cx + 3;
    const cliffY = cy + 2;
    st.tiles[cliffY * st.width + cliffX] = TILE_CLIFF;
    st.buildings[cliffY * st.width + cliffX] = BUILDING_NONE;
    rebuildTopology(st);

    const pylonAX = cx + coreRange;
    const pylonBX = pylonAX + step;
    const turretX = pylonBX + step;
    const pylonACell = cy * st.width + pylonAX;
    const pylonBCell = cy * st.width + pylonBX;

    const projected = projectPowerNetworkWithBlueprints(
      st.tiles,
      st.buildings,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      [
        { tileX: pylonAX, tileY: cy, tool: 'place', buildingId: BUILDING_PYLON },
        { tileX: pylonBX, tileY: cy, tool: 'place', buildingId: BUILDING_PYLON },
        { tileX: cliffX, tileY: cliffY, tool: 'place', buildingId: BUILDING_PYLON },
      ],
    );

    expect(projected.buildingPowerState[pylonACell]).toBe(POWER_STATE_POWERED);
    expect(projected.buildingPowerState[pylonBCell]).toBe(POWER_STATE_POWERED);
    expect(projected.buildings[cliffY * st.width + cliffX]).toBe(BUILDING_NONE);
    expect(Array.from(projected.powerLinks)).toEqual([
      coreCell,
      pylonACell,
      pylonACell,
      pylonBCell,
    ]);

    // Hovering a turret at dist = 3*relayRange sees the inbound preview link from Ghost Pylon B
    const turretEval = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      st.credits,
      st.config,
      turretX,
      cy,
      BUILDING_TURRET_PULSE,
      projected,
    );
    expect(turretEval.valid).toBe(true);
    expect(turretEval.willBePowered).toBe(true);
    expect(turretEval.previewLinks).toEqual([
      {
        fromX: pylonBX,
        fromY: cy,
        toX: turretX,
        toY: cy,
        direction: 'inbound',
      },
    ]);

    // Hovering directly over Ghost Pylon A never self-links or pulls phantom inbound
    // power backwards from downstream Ghost Pylon B (which depends on Ghost Pylon A)
    const selfEval = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      st.credits,
      st.config,
      pylonAX,
      cy,
      BUILDING_PYLON,
      projected,
    );
    expect(selfEval.previewLinks).toEqual([
      { fromX: cx, fromY: cy, toX: pylonAX, toY: cy, direction: 'inbound' },
      { fromX: pylonAX, fromY: cy, toX: pylonBX, toY: cy, direction: 'outbound' },
    ]);

    // Hovering a non-relaying Turret to replace Ghost Pylon A shows only Core -> A
    // and never a phantom inbound feed from downstream Ghost Pylon B
    const replaceWithTurretEval = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      st.credits,
      st.config,
      pylonAX,
      cy,
      BUILDING_TURRET_PULSE,
      projected,
    );
    expect(replaceWithTurretEval.valid).toBe(true);
    expect(replaceWithTurretEval.willBePowered).toBe(true);
    expect(replaceWithTurretEval.previewLinks).toEqual([
      { fromX: cx, fromY: cy, toX: pylonAX, toY: cy, direction: 'inbound' },
    ]);

    // Outbound wake-up preview includes unpowered ghost turrets
    const ghostTurretX = cx + coreRange + 4;
    const unpoweredGhostOverlay = projectPowerNetworkWithBlueprints(
      st.tiles,
      st.buildings,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      [
        {
          tileX: ghostTurretX,
          tileY: cy,
          tool: 'place',
          buildingId: BUILDING_TURRET_PULSE,
        },
      ],
    );
    expect(unpoweredGhostOverlay.buildingPowerState[cy * st.width + ghostTurretX]).toBe(
      POWER_STATE_UNPOWERED,
    );
    const bridgePylonEval = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      st.credits,
      st.config,
      pylonAX,
      cy,
      BUILDING_PYLON,
      unpoweredGhostOverlay,
    );
    expect(bridgePylonEval.previewLinks).toEqual([
      { fromX: cx, fromY: cy, toX: pylonAX, toY: cy, direction: 'inbound' },
      { fromX: pylonAX, fromY: cy, toX: ghostTurretX, toY: cy, direction: 'outbound' },
    ]);

    // Queued removal of a live Pylon disconnects its dependent turret in placement previews
    sim.step(1, [
      createPlaceBuildingCmd(1, 1, PLACEMENT_TEST_FIXTURES.playerId, pylonAX, cy, BUILDING_PYLON),
    ]);
    expect(st.buildingPowerState[pylonACell]).toBe(POWER_STATE_POWERED);
    const removedOverlay = projectPowerNetworkWithBlueprints(
      st.tiles,
      st.buildings,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      [{ tileX: pylonAX, tileY: cy, tool: 'remove', buildingId: BUILDING_WALL }],
    );
    expect(removedOverlay.buildings[pylonACell]).toBe(BUILDING_NONE);
    const disconnectedEval = evaluateBuildingPlacement(
      st.tiles,
      st.buildings,
      st.buildingPowerState,
      st.width,
      st.height,
      cx,
      cy,
      st.coreHp,
      st.credits,
      st.config,
      ghostTurretX,
      cy,
      BUILDING_TURRET_PULSE,
      removedOverlay,
    );
    expect(disconnectedEval.willBePowered).toBe(false);
    expect(disconnectedEval.previewLinks).toEqual([]);
  });
});
