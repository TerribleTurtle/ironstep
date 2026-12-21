import { describe, expect, it } from 'vitest';
import { tileCenterQ10 } from '@terribleturtles/ironstep/sim';
import { INTEGRATION_UNREACHABLE } from '@terribleturtles/ironstep/spatial';
import { firstDivergingDigestSlot } from '@terribleturtles/ironstep/sim';
import { Q10_SCALE, UNIT_STRIDE_BYTES } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_CORE,
  BUILDING_DEFS,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_WALL,
  LARGE_CONFIG,
  MAP_GEN_CONFIG,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_DEFS,
  MAP_LAYOUT_IDS,
  MAP_LAYOUT_OPEN,
  PORTAL_FRONT_MASK_EAST,
  PORTAL_FRONT_MASK_NORTH,
  PORTAL_FRONT_MASK_SOUTH,
  SIM_TICK_HZ,
  PORTAL_FRONT_MASK_WEST,
  PRESET_DEFS,
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
  STANDARD_CONFIG,
  STRESS_CONFIG,
  TELEGRAPH_CONFIG,
  TILE_CLIFF,
  TILE_DEFS,
  TILE_IDS,
  TILE_OPEN,
  TILE_ORE,
  TILE_ORE_RICH,
  TILE_PORTAL,
  TILE_ROUGH,
  UNIT_FLAG_SLOWED,
  UNIT_KIND_SWARMER,
  WAVE_PHASE_DEFS,
  WAVE_SPAWN_BURSTS,
  coalesceWorldDelta,
  createPlaceBuildingCmd,
  createSpawnSwarmCmd,
  getPresetConfig,
  getTileDef,
} from './config.ts';
import type { SwarmSimConfig, SwarmWorldDelta } from './config.ts';
import { PRESET_DISPLAY_ORDER } from './hudFormat.ts';
import {
  CANYON_ARCHETYPE_CROSS,
  CANYON_ARCHETYPE_DIAGONAL_X,
  CANYON_ARCHETYPE_FORKED_TWIN,
  CANYON_ARCHETYPE_RING_ATOLL,
  selectCanyonArchetype,
} from './mapGen.ts';
import { isSolidCell, rebuildTopology, spawnUnit } from './state.ts';
import { SwarmSim, createSwarmSim } from './swarmSim.ts';

const MAP_TEST_FIXTURES = {
  seedCount: 20,
  seedBase: 0x22a00001,
  seedStride: 0x9e3779b1,
  playerId: 1,
  highCredits: 5000,
  roughCompareTicks: 30,
  slowCorridorHalfY: 3,
  slowCorridorSpanX: 20,
  slowStartOffsetX: 16,
  arcSlowTicks: 40,
  portalSpawnCount: 80,
  expectedAllFrontMask:
    PORTAL_FRONT_MASK_NORTH |
    PORTAL_FRONT_MASK_EAST |
    PORTAL_FRONT_MASK_SOUTH |
    PORTAL_FRONT_MASK_WEST,
} as const;

function makeDelta(overrides: Partial<SwarmWorldDelta> = {}): SwarmWorldDelta {
  return {
    width: STANDARD_CONFIG.width,
    height: STANDARD_CONFIG.height,
    worldVersion: 1,
    terrainVersion: 1,
    hasStructuralChange: false,
    tiles: null,
    buildings: new Uint8Array(4),
    buildingHp: new Uint16Array(4),
    buildingMaxHp: new Uint16Array(4),
    buildingPowerState: new Uint8Array(4),
    buildingCapacitor: new Uint16Array(4),
    powerLinks: new Int32Array(0),
    portalCoords: new Int32Array([4, 4, 75, 40]),
    coreHp: 5000,
    coreMaxHp: 5000,
    ...overrides,
  };
}

describe('Wave 2.2a registries, canyon map generator, tiered ore, rough slow & Snapshot v5', () => {
  it('defines exhaustive TILE_DEFS, PRESET_DEFS (preserving STRESS ID 1), MAP_LAYOUT_DEFS & Wave 2.2 pacing', () => {
    expect(PRESET_STANDARD).toBe(0);
    expect(PRESET_STRESS).toBe(1);
    expect(PRESET_LARGE).toBe(2);
    expect(PRESET_DISPLAY_ORDER).toEqual([PRESET_STANDARD, PRESET_LARGE, PRESET_STRESS]);

    expect(getPresetConfig(PRESET_STANDARD)).toBe(STANDARD_CONFIG);
    expect(getPresetConfig(PRESET_LARGE)).toBe(LARGE_CONFIG);
    expect(getPresetConfig(PRESET_STRESS)).toBe(STRESS_CONFIG);
    expect(STANDARD_CONFIG.width).toBe(80);
    expect(STANDARD_CONFIG.height).toBe(80);
    expect(LARGE_CONFIG.width).toBe(128);
    expect(LARGE_CONFIG.height).toBe(128);
    expect(STRESS_CONFIG.width).toBe(192);
    expect(STRESS_CONFIG.height).toBe(192);
    expect(STRESS_CONFIG.maxUnits).toBe(16384);

    for (const id of PRESET_DISPLAY_ORDER) {
      expect(PRESET_DEFS[id].id).toBe(id);
      expect(PRESET_DEFS[id].config.mapLayoutId).toBe(MAP_LAYOUT_CANYON);
    }

    for (const layoutId of MAP_LAYOUT_IDS) {
      expect(MAP_LAYOUT_DEFS[layoutId].id).toBe(layoutId);
      expect(MAP_LAYOUT_DEFS[layoutId].shortLabel.length).toBeGreaterThan(0);
      expect(MAP_LAYOUT_DEFS[layoutId].title.length).toBeGreaterThan(0);
    }
    expect(MAP_LAYOUT_DEFS[MAP_LAYOUT_CANYON].shortLabel).toBe('Canyon');
    expect(MAP_LAYOUT_DEFS[MAP_LAYOUT_OPEN].shortLabel).toBe('Open');

    for (const tileId of TILE_IDS) {
      const def = getTileDef(tileId);
      expect(def).toBe(TILE_DEFS[tileId]);
      expect(def.id).toBe(tileId);
    }
    expect(TILE_DEFS[TILE_ORE].extractorIncomePerSec).toBe(6);
    expect(TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec).toBe(10);
    expect(TILE_DEFS[TILE_ROUGH].moveSpeedScaleQ10).toBe(717);
    expect(TILE_DEFS[TILE_PORTAL].buildable).toBe(false);
    expect(TILE_DEFS[TILE_PORTAL].blocksMovement).toBe(false);
    expect(TILE_DEFS[TILE_CLIFF].buildable).toBe(false);
    expect(TILE_DEFS[TILE_CLIFF].blocksMovement).toBe(true);
    expect(TELEGRAPH_CONFIG.leadTicks).toBe(15 * SIM_TICK_HZ);

    // Wave pacing invariants: 0:30 Calm, pure-Swarmer Burst 1, reachable Climax final burst
    expect(WAVE_PHASE_DEFS[0].endTick).toBe(600);
    expect(WAVE_SPAWN_BURSTS[0]?.triggerTick).toBe(600);
    expect(WAVE_SPAWN_BURSTS[0]?.groups).toEqual([
      { unitKind: UNIT_KIND_SWARMER, count: 32 },
    ]);
    const lastBurst = WAVE_SPAWN_BURSTS[WAVE_SPAWN_BURSTS.length - 1];
    expect(lastBurst?.triggerTick).toBe(5340);
  });

  it('satisfies fairness, reachability, starter-ore cap, outer rich ore, cliff border, and rough choke invariants across 20 seeds', () => {
    const coreRelayRange = BUILDING_DEFS[BUILDING_CORE].relayRangeTiles;
    const coreRelayRangeSq = coreRelayRange * coreRelayRange;

    for (let i = 0; i < MAP_TEST_FIXTURES.seedCount; i++) {
      const seed = (MAP_TEST_FIXTURES.seedBase + Math.imul(i, MAP_TEST_FIXTURES.seedStride)) >>> 0;
      const sim = createSwarmSim();
      sim.init(seed, STANDARD_CONFIG);
      const st = sim.getState();

      // 4 cardinal Spawn Portals with full N/E/S/W coverage, 3x3 TILE_PORTAL pads, & 100% BFS reachability
      expect(st.portalCount).toBe(4);
      let combinedMask = 0;
      for (let p = 0; p < st.portalCount; p++) {
        const px = st.portalCoords[p * 2] ?? -1;
        const py = st.portalCoords[p * 2 + 1] ?? -1;
        const mask = st.portalFrontMask[p] ?? 0;
        combinedMask |= mask;

        const cell = py * st.width + px;
        expect(st.tiles[cell]).toBe(TILE_PORTAL);
        expect(isSolidCell(st, cell)).toBe(false);
        expect(st.flowField.integrationField[cell]).not.toBe(INTEGRATION_UNREACHABLE);

        // Verify 3x3 portal pad stamped & unbuildable
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            expect(st.tiles[(py + dy) * st.width + (px + dx)]).toBe(TILE_PORTAL);
          }
        }
      }
      expect(combinedMask).toBe(MAP_TEST_FIXTURES.expectedAllFrontMask);

      // Perimeter cliff border intact
      for (let tx = 0; tx < st.width; tx++) {
        expect(st.tiles[tx]).toBe(TILE_CLIFF);
        expect(st.tiles[(st.height - 1) * st.width + tx]).toBe(TILE_CLIFF);
      }
      for (let ty = 0; ty < st.height; ty++) {
        expect(st.tiles[ty * st.width]).toBe(TILE_CLIFF);
        expect(st.tiles[ty * st.width + (st.width - 1)]).toBe(TILE_CLIFF);
      }

      // Count starter ore within Core relay range, outer Rich Ore, and rough choke tiles
      let starterOreInCoreRange = 0;
      let richOreInCoreRange = 0;
      let richOreOuter = 0;
      let roughCount = 0;
      for (let ty = 0; ty < st.height; ty++) {
        const rowOff = ty * st.width;
        for (let tx = 0; tx < st.width; tx++) {
          const tile = st.tiles[rowOff + tx] ?? TILE_CLIFF;
          const dx = tx - st.coreTileX;
          const dy = ty - st.coreTileY;
          const dSq = dx * dx + dy * dy;
          if (tile === TILE_ORE && dSq <= coreRelayRangeSq) {
            starterOreInCoreRange++;
          } else if (tile === TILE_ORE_RICH) {
            if (dSq <= coreRelayRangeSq) {
              richOreInCoreRange++;
            } else {
              richOreOuter++;
            }
          } else if (tile === TILE_ROUGH) {
            roughCount++;
          }
        }
      }

      expect(starterOreInCoreRange).toBe(MAP_GEN_CONFIG.starterOreTotalCap);
      expect(richOreInCoreRange).toBe(0);
      expect(richOreOuter).toBeGreaterThanOrEqual(MAP_GEN_CONFIG.richOrePocketMin * 4);
      expect(roughCount).toBeGreaterThanOrEqual(16);
    }

    // Proportional scaling sanity on Large (128x128) and Stress (192x192)
    for (const presetCfg of [LARGE_CONFIG, STRESS_CONFIG]) {
      const sim = createSwarmSim();
      sim.init(MAP_TEST_FIXTURES.seedBase, presetCfg);
      const st = sim.getState();
      expect(st.portalCount).toBe(4);
      for (let p = 0; p < st.portalCount; p++) {
        const px = st.portalCoords[p * 2] ?? 0;
        const py = st.portalCoords[p * 2 + 1] ?? 0;
        expect(st.flowField.integrationField[py * st.width + px]).not.toBe(
          INTEGRATION_UNREACHABLE,
        );
      }
    }
  });

  it('selects all 4 Canyon archetypes deterministically across seeds with 100% BFS reachability and expanded 128x128 playable area', () => {
    const seenArchetypes = new Set<number>();
    const coreRelayRange = BUILDING_DEFS[BUILDING_CORE].relayRangeTiles;
    const coreRelayRangeSq = coreRelayRange * coreRelayRange;

    for (let i = 0; i < 24; i++) {
      const seed = (MAP_TEST_FIXTURES.seedBase + Math.imul(i, MAP_TEST_FIXTURES.seedStride)) >>> 0;
      const arch = selectCanyonArchetype(seed);
      seenArchetypes.add(arch);

      const sim = createSwarmSim();
      sim.init(seed, LARGE_CONFIG);
      const st = sim.getState();

      expect(st.portalCount).toBe(4);
      let combinedMask = 0;
      let minPx = st.width;
      let maxPx = 0;
      let minPy = st.height;
      let maxPy = 0;
      let innerRichCount = 0;
      for (let p = 0; p < st.portalCount; p++) {
        const px = st.portalCoords[p * 2] ?? 0;
        const py = st.portalCoords[p * 2 + 1] ?? 0;
        combinedMask |= st.portalFrontMask[p] ?? 0;
        expect(st.flowField.integrationField[py * st.width + px]).not.toBe(
          INTEGRATION_UNREACHABLE,
        );
      }
      expect(combinedMask).toBe(MAP_TEST_FIXTURES.expectedAllFrontMask);

      for (let ty = 0; ty < st.height; ty++) {
        for (let tx = 0; tx < st.width; tx++) {
          const tile = st.tiles[ty * st.width + tx] ?? TILE_CLIFF;
          if (tile !== TILE_CLIFF) {
            if (tx < minPx) minPx = tx;
            if (tx > maxPx) maxPx = tx;
            if (ty < minPy) minPy = ty;
            if (ty > maxPy) maxPy = ty;
          }
          if (tile === TILE_ORE_RICH) {
            const dx = tx - st.coreTileX;
            const dy = ty - st.coreTileY;
            const dSq = dx * dx + dy * dy;
            expect(dSq).toBeGreaterThan(coreRelayRangeSq);
            if (dSq <= 20 * 20) {
              innerRichCount++;
            }
          }
        }
      }
      const bboxArea = (maxPx - minPx + 1) * (maxPy - minPy + 1);
      const deadRingPct = ((st.mapSize - bboxArea) * 100) / st.mapSize;
      expect(deadRingPct).toBeLessThanOrEqual(20);
      expect(innerRichCount).toBeGreaterThanOrEqual(MAP_GEN_CONFIG.richOreInnerPocketCount * 4);
    }

    expect(seenArchetypes.has(CANYON_ARCHETYPE_CROSS)).toBe(true);
    expect(seenArchetypes.has(CANYON_ARCHETYPE_DIAGONAL_X)).toBe(true);
    expect(seenArchetypes.has(CANYON_ARCHETYPE_FORKED_TWIN)).toBe(true);
    expect(seenArchetypes.has(CANYON_ARCHETYPE_RING_ATOLL)).toBe(true);
  });

  it('enforces tile-driven Extractor yields (+6/s TILE_ORE vs +10/s TILE_ORE_RICH) and blocks building on TILE_PORTAL', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      startingCredits: MAP_TEST_FIXTURES.highCredits,
      waveDirectorEnabled: false,
    };
    const sim = createSwarmSim();
    sim.init(MAP_TEST_FIXTURES.seedBase, config);
    const st = sim.getState();
    const cx = st.coreTileX;
    const cy = st.coreTileY;

    // Place a basic ore tile and a rich ore tile inside Core relay reach (5 tiles)
    const basicOreX = cx + 3;
    const richOreX = cx + 5;
    st.tiles[cy * st.width + basicOreX] = TILE_ORE;
    st.tiles[cy * st.width + richOreX] = TILE_ORE_RICH;
    rebuildTopology(st);

    const portalX = st.portalCoords[0] ?? 0;
    const portalY = st.portalCoords[1] ?? 0;
    const portalCell = portalY * st.width + portalX;

    // Attempting to build on a TILE_PORTAL must fail silently without spending credits
    const creditsBeforePortal = st.credits;
    sim.step(1, [
      createPlaceBuildingCmd(1, 1, MAP_TEST_FIXTURES.playerId, portalX, portalY, BUILDING_WALL),
    ]);
    expect(st.buildings[portalCell]).toBe(BUILDING_NONE);
    expect(st.credits).toBe(creditsBeforePortal);

    // Place Extractor on TILE_ORE -> +5/s above passive
    sim.step(2, [
      createPlaceBuildingCmd(
        2,
        2,
        MAP_TEST_FIXTURES.playerId,
        basicOreX,
        cy,
        BUILDING_EXTRACTOR,
      ),
    ]);
    expect(st.buildings[cy * st.width + basicOreX]).toBe(BUILDING_EXTRACTOR);
    expect(st.incomePerSec).toBe(
      config.passiveIncomePerSec + TILE_DEFS[TILE_ORE].extractorIncomePerSec,
    );

    // Place second Extractor on TILE_ORE_RICH -> additional +8/s
    sim.step(3, [
      createPlaceBuildingCmd(
        3,
        3,
        MAP_TEST_FIXTURES.playerId,
        richOreX,
        cy,
        BUILDING_EXTRACTOR,
      ),
    ]);
    expect(st.buildings[cy * st.width + richOreX]).toBe(BUILDING_EXTRACTOR);
    expect(st.activeExtractors).toBe(2);
    expect(st.incomePerSec).toBe(
      config.passiveIncomePerSec +
        TILE_DEFS[TILE_ORE].extractorIncomePerSec +
        TILE_DEFS[TILE_ORE_RICH].extractorIncomePerSec,
    );
  });

  it('applies ~70% rough-terrain slow without setting UNIT_FLAG_SLOWED and stacks with Arc slow', () => {
    const config: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      waveDirectorEnabled: false,
    };

    const prepareLane = (tileType: typeof TILE_OPEN | typeof TILE_ROUGH): SwarmSim => {
      const sim = createSwarmSim();
      sim.init(MAP_TEST_FIXTURES.seedBase, config);
      const st = sim.getState();
      const cx = st.coreTileX;
      const cy = st.coreTileY;
      const wallDy = MAP_TEST_FIXTURES.slowCorridorHalfY + 1;
      for (let dx = 2; dx <= MAP_TEST_FIXTURES.slowCorridorSpanX; dx++) {
        for (
          let dy = -MAP_TEST_FIXTURES.slowCorridorHalfY;
          dy <= MAP_TEST_FIXTURES.slowCorridorHalfY;
          dy++
        ) {
          st.tiles[(cy + dy) * st.width + (cx + dx)] = tileType;
        }
        // Cliff canyon walls along the corridor so COST_ROUGH=2 flow cannot skirt outside
        st.tiles[(cy - wallDy) * st.width + (cx + dx)] = TILE_CLIFF;
        st.tiles[(cy + wallDy) * st.width + (cx + dx)] = TILE_CLIFF;
      }
      rebuildTopology(st);
      spawnUnit(
        st,
        tileCenterQ10(cx + MAP_TEST_FIXTURES.slowStartOffsetX),
        tileCenterQ10(cy),
        UNIT_KIND_SWARMER,
        40,
      );
      return sim;
    };

    const openSim = prepareLane(TILE_OPEN);
    const roughSim = prepareLane(TILE_ROUGH);
    const stackedSim = prepareLane(TILE_ROUGH);
    stackedSim.getState().slowTicks[0] = MAP_TEST_FIXTURES.arcSlowTicks;

    const startX = openSim.getState().currX[0] ?? 0;
    for (let t = 1; t <= MAP_TEST_FIXTURES.roughCompareTicks; t++) {
      openSim.step(t, []);
      roughSim.step(t, []);
      stackedSim.step(t, []);
      // Rough terrain must NOT set UNIT_FLAG_SLOWED (reserved for Arc turrets)
      expect((roughSim.getState().flags[0] ?? 0) & UNIT_FLAG_SLOWED).toBe(0);
      expect((stackedSim.getState().flags[0] ?? 0) & UNIT_FLAG_SLOWED).toBe(
        UNIT_FLAG_SLOWED,
      );
    }

    const openTravel = startX - (openSim.getState().currX[0] ?? startX);
    const roughTravel = startX - (roughSim.getState().currX[0] ?? startX);
    const stackedTravel = startX - (stackedSim.getState().currX[0] ?? startX);

    const ratio = roughTravel / openTravel;
    expect(openTravel).toBeGreaterThan(Q10_SCALE * 3);
    expect(ratio).toBeGreaterThan(0.64);
    expect(ratio).toBeLessThan(0.76);
    // Rough + Arc slow stacks multiplicatively (~35% speed)
    expect(stackedTravel).toBeLessThan(Math.floor(roughTravel * 0.65));
  });

  it('routes perimeter spawning through portals on Canyon and edge fallback on MAP_LAYOUT_OPEN, with Snapshot v5 parity', () => {
    // 1. Canyon layout spawns Wave 2 Burst 1 (tick 600, NORTH) near the North portal
    const canyonSim = createSwarmSim();
    canyonSim.init(MAP_TEST_FIXTURES.seedBase, STANDARD_CONFIG);
    const cState = canyonSim.getState();
    const northPx = cState.portalCoords[0] ?? 0;
    const northPy = cState.portalCoords[1] ?? 0;

    canyonSim.step(600, []);
    expect(cState.activeUnits).toBe(32);
    for (let i = 0; i < cState.activeUnits; i++) {
      const ux = (cState.currX[i] ?? 0) >> 10;
      const uy = (cState.currY[i] ?? 0) >> 10;
      expect(Math.abs(ux - northPx)).toBeLessThanOrEqual(4);
      expect(Math.abs(uy - northPy)).toBeLessThanOrEqual(4);
    }

    // Snapshot v5 preserves portals, mapLayoutId, and worldDelta portalCoords + nextBurstIndex
    const snapBytes = canyonSim.serialize();
    const restored = new SwarmSim();
    restored.deserialize(snapBytes);
    expect(firstDivergingDigestSlot(canyonSim.hash(), restored.hash())).toBeNull();
    expect(restored.getState().portalCount).toBe(4);
    expect(restored.getState().config.mapLayoutId).toBe(MAP_LAYOUT_CANYON);

    const renderBuf = new ArrayBuffer(STANDARD_CONFIG.maxUnits * UNIT_STRIDE_BYTES);
    const frameMeta = restored.packRenderFrame(renderBuf, 0);
    expect(frameMeta.worldDelta?.portalCoords.length).toBe(8);
    expect(frameMeta.hud?.nextBurstIndex).toBe(1);

    // 2. MAP_LAYOUT_OPEN has 0 portals and spawns cleanly on perimeter edges
    const openConfig: SwarmSimConfig = {
      ...STANDARD_CONFIG,
      mapLayoutId: MAP_LAYOUT_OPEN,
      waveDirectorEnabled: false,
    };
    const openSim = createSwarmSim();
    openSim.init(MAP_TEST_FIXTURES.seedBase, openConfig);
    expect(openSim.getState().portalCount).toBe(0);

    openSim.step(1, [
      createSpawnSwarmCmd(1, 1, MAP_TEST_FIXTURES.playerId, MAP_TEST_FIXTURES.portalSpawnCount),
    ]);
    expect(openSim.getActiveUnits()).toBe(MAP_TEST_FIXTURES.portalSpawnCount);

    const openSnap = openSim.serialize();
    const restoredOpen = new SwarmSim();
    restoredOpen.deserialize(openSnap);
    expect(firstDivergingDigestSlot(openSim.hash(), restoredOpen.hash())).toBeNull();
    expect(restoredOpen.getState().portalCount).toBe(0);
    expect(restoredOpen.getState().config.mapLayoutId).toBe(MAP_LAYOUT_OPEN);
  });

  it('preserves tiles, portalPaths, and structural flags in coalesceWorldDelta while dropping stale terrain', () => {
    const initialTiles = new Uint8Array([TILE_OPEN, TILE_CLIFF, TILE_ORE, TILE_PORTAL]);
    const paths = new Int32Array([4, 4, 10, 10]);

    const frame0 = makeDelta({
      worldVersion: 1,
      terrainVersion: 1,
      hasStructuralChange: true,
      tiles: initialTiles,
      portalPaths: paths,
    });
    const damageFrame = makeDelta({
      worldVersion: 2,
      terrainVersion: 1,
      hasStructuralChange: false,
      tiles: null,
      portalPaths: null,
      coreHp: 4950,
    });

    const merged = coalesceWorldDelta(frame0, damageFrame);
    expect(merged.worldVersion).toBe(2);
    expect(merged.coreHp).toBe(4950);
    expect(merged.tiles).toBe(initialTiles);
    expect(merged.portalPaths).toBe(paths);
    expect(merged.hasStructuralChange).toBe(true);

    // New map reset (different terrainVersion) must NOT inherit stale tiles or paths
    const freshMapTiles = new Uint8Array([TILE_CLIFF, TILE_OPEN, TILE_ROUGH, TILE_ORE_RICH]);
    const resetFrame = makeDelta({
      worldVersion: 1,
      terrainVersion: 2,
      hasStructuralChange: true,
      tiles: freshMapTiles,
      portalPaths: null,
    });
    const afterReset = coalesceWorldDelta(merged, resetFrame);
    expect(afterReset.tiles).toBe(freshMapTiles);
    expect(afterReset.portalPaths).toBeNull();
  });
});
