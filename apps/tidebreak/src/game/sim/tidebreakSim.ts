import {
  COS_LUT_Q10,
  Q10_HALF,
  Q10_SCALE,
  SIN_LUT_Q10,
  clampInt,
} from '@terribleturtles/ironstep/sim';
import type { PackedFrameMeta, SimModule, StateDigest } from '@terribleturtles/ironstep/sim';
import { applyTidebreakCommands } from './commands.ts';
import {
  MATCH_ACTIVE,
  MATCH_DEFEAT,
  MATCH_VICTORY,
  STRUCT_HIVE,
  STRUCT_SPAWNER,
  STRUCT_STRIDE_I32,
  STRUCT_TURRET,
  TEAM_ENEMY,
  TEAM_FRIENDLY,
  TIDEBREAK_SIM_VERSION,
  TIDEBREAK_TUNING,
  TILE_CORE,
  TILE_EMPTY,
  TILE_HIVE,
  UNIT_BREACHER,
  UNIT_SWARMER,
  computeTidebreakSnapshotBytes,
  validateTidebreakConfig,
} from './config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakHudState,
  TidebreakQueryReq,
  TidebreakQueryRes,
  TidebreakWorldDelta,
} from './config.ts';
import {
  getTidebreakRenderBufferByteLength,
  packTidebreakRenderFrame,
} from './renderPack.ts';
import {
  deserializeTidebreakStateInPlace,
  hashTidebreakState,
  serializeTidebreakState,
  serializeTidebreakStateInto,
} from './snapshot.ts';
import {
  ST_X,
  ST_Y,
  addStructure,
  allocateSimBuffers,
  createInitialTidebreakState,
  placeWallRaw,
  rebuildFlows,
  spawnUnit,
  syncFlowCosts,
} from './state.ts';
import type { TidebreakSimState } from './state.ts';
import {
  compactDeadTidebreakUnits,
  countAliveHives,
  stepTidebreakStructures,
  stepTidebreakUnits,
} from './units.ts';

export class TidebreakSim
  implements
    SimModule<
      TidebreakConfig,
      TidebreakCommand,
      TidebreakWorldDelta,
      TidebreakHudState,
      TidebreakQueryReq,
      TidebreakQueryRes
    >
{
  public readonly simVersion = TIDEBREAK_SIM_VERSION;
  private readonly state: TidebreakSimState = createInitialTidebreakState();

  public init(seed: number, config: TidebreakConfig): void {
    const s = this.state;
    const v = validateTidebreakConfig(config);
    s.gridSize = v.gridSize;
    s.maxUnits = v.maxUnits;
    s.tickHz = v.tickHz;
    s.seed = seed >>> 0;
    s.tick = 0;
    s.branchId = 0;
    s.prng.reseed(s.seed);

    allocateSimBuffers(s, v.gridSize, v.maxUnits);
    s.grid.fill(TILE_EMPTY);
    s.structs.fill(0);
    s.activeUnits = 0;
    s.friendlyUnits = 0;
    s.enemyUnits = 0;
    s.structureCount = 0;
    s.coreHp = TIDEBREAK_TUNING.coreMaxHp;
    s.coreMaxHp = TIDEBREAK_TUNING.coreMaxHp;
    s.resources = TIDEBREAK_TUNING.startingResources;
    s.wave = 1;
    s.kills = 0;
    s.wallCount = 0;
    s.matchStatus = MATCH_ACTIVE;
    s.worldVersion = 1;
    s.terrainVersion = 1;
    s.rebuiltFlowThisTick = false;
    s.fxCount = 0;

    const g = v.gridSize;
    const cx = g >> 1;
    const cy = g >> 1;
    s.viewport = { minX: 0, minY: 0, maxX: g * Q10_SCALE, maxY: g * Q10_SCALE };

    const half = TIDEBREAK_TUNING.coreHalfTiles;
    for (let dy = -half; dy < half; dy += 1) {
      for (let dx = -half; dx < half; dx += 1) {
        s.grid[clampInt(cy + dy, 1, g - 2) * g + clampInt(cx + dx, 1, g - 2)] = TILE_CORE;
      }
    }

    const spOff = clampInt(Math.trunc(g / 28), 4, 16);
    const tuOff = clampInt(Math.trunc(g / 20), 6, 22);
    addStructure(s, STRUCT_SPAWNER, TEAM_FRIENDLY, cx - spOff, cy - spOff, TIDEBREAK_TUNING.spawnerMaxHp);
    addStructure(s, STRUCT_SPAWNER, TEAM_FRIENDLY, cx + spOff, cy - spOff, TIDEBREAK_TUNING.spawnerMaxHp);
    addStructure(s, STRUCT_SPAWNER, TEAM_FRIENDLY, cx - spOff, cy + spOff, TIDEBREAK_TUNING.spawnerMaxHp);
    addStructure(s, STRUCT_SPAWNER, TEAM_FRIENDLY, cx + spOff, cy + spOff, TIDEBREAK_TUNING.spawnerMaxHp);
    addStructure(s, STRUCT_TURRET, TEAM_FRIENDLY, cx - tuOff, cy, TIDEBREAK_TUNING.turretMaxHp);
    addStructure(s, STRUCT_TURRET, TEAM_FRIENDLY, cx + tuOff, cy, TIDEBREAK_TUNING.turretMaxHp);
    addStructure(s, STRUCT_TURRET, TEAM_FRIENDLY, cx, cy - tuOff, TIDEBREAK_TUNING.turretMaxHp);
    addStructure(s, STRUCT_TURRET, TEAM_FRIENDLY, cx, cy + tuOff, TIDEBREAK_TUNING.turretMaxHp);

    const bunkerR = clampInt(Math.trunc(g / 14), 8, 34);
    const bunkerSpan = clampInt(Math.trunc(g / 40), 2, 10);
    for (let step = -bunkerSpan; step <= bunkerSpan; step += 1) {
      placeWallRaw(s, cx + step, cy - bunkerR);
      placeWallRaw(s, cx + step, cy + bunkerR);
      placeWallRaw(s, cx - bunkerR, cy + step);
      placeWallRaw(s, cx + bunkerR, cy + step);
    }

    const hiveR = clampInt(Math.trunc((g * 38) / 100), 10, (g >> 1) - 6);
    for (let i = 0; i < TIDEBREAK_TUNING.hiveCount; i += 1) {
      const ang = (i * 42 + 12) & 255;
      const hx = clampInt(cx + Math.trunc(((COS_LUT_Q10[ang] ?? 0) * hiveR) / Q10_SCALE), 4, g - 5);
      const hy = clampInt(cy + Math.trunc(((SIN_LUT_Q10[ang] ?? 0) * hiveR) / Q10_SCALE), 4, g - 5);
      addStructure(s, STRUCT_HIVE, TEAM_ENEMY, hx, hy, TIDEBREAK_TUNING.hiveMaxHp);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          s.grid[(hy + dy) * g + (hx + dx)] = TILE_HIVE;
        }
      }
    }

    s.beaconX = clampInt(cx + Math.trunc(g / 8), 3, g - 4);
    s.beaconY = clampInt(cy - Math.trunc(g / 10), 3, g - 4);

    const initF = Math.trunc((v.initialUnits * TIDEBREAK_TUNING.initialFriendlyPct) / 100);
    const initE = v.initialUnits - initF;
    const spreadF = clampInt(Math.trunc(g / 7), 4, 48);
    const spreadE = clampInt(Math.trunc(g / 9), 4, 40);
    const maxCoord = (g - 1) * Q10_SCALE - 1;

    for (let i = 0; i < initF; i += 1) {
      const sb = (i & 3) * STRUCT_STRIDE_I32;
      const sx = s.structs[sb + ST_X] ?? cx;
      const sy = s.structs[sb + ST_Y] ?? cy;
      const ang = s.prng.nextInt(256);
      const dist = (s.prng.nextInt(spreadF + 1) + s.prng.nextInt(spreadF + 1)) >> 1;
      const ux = clampInt(
        sx * Q10_SCALE + (COS_LUT_Q10[ang] ?? 0) * dist + s.prng.nextInt(Q10_SCALE) - Q10_HALF,
        Q10_SCALE,
        maxCoord,
      );
      const uy = clampInt(
        sy * Q10_SCALE + (SIN_LUT_Q10[ang] ?? 0) * dist + s.prng.nextInt(Q10_SCALE) - Q10_HALF,
        Q10_SCALE,
        maxCoord,
      );
      spawnUnit(s, TEAM_FRIENDLY, UNIT_SWARMER, ux, uy, i & 3);
    }

    for (let i = 0; i < initE; i += 1) {
      const hIdx = 8 + (i % TIDEBREAK_TUNING.hiveCount);
      const sb = hIdx * STRUCT_STRIDE_I32;
      const hx = s.structs[sb + ST_X] ?? 8;
      const hy = s.structs[sb + ST_Y] ?? 8;
      const ang = s.prng.nextInt(256);
      const dist = (s.prng.nextInt(spreadE + 1) + s.prng.nextInt(spreadE + 1)) >> 1;
      const ux = clampInt(
        hx * Q10_SCALE + (COS_LUT_Q10[ang] ?? 0) * dist + s.prng.nextInt(Q10_SCALE) - Q10_HALF,
        Q10_SCALE,
        maxCoord,
      );
      const uy = clampInt(
        hy * Q10_SCALE + (SIN_LUT_Q10[ang] ?? 0) * dist + s.prng.nextInt(Q10_SCALE) - Q10_HALF,
        Q10_SCALE,
        maxCoord,
      );
      spawnUnit(s, TEAM_ENEMY, i % 7 === 0 ? UNIT_BREACHER : UNIT_SWARMER, ux, uy, hIdx);
    }

    syncFlowCosts(s);
    rebuildFlows(s, true, true, true);
  }

  public getTick(): number {
    return this.state.tick;
  }

  public setBranchId(branchId: number): void {
    this.state.branchId = branchId >>> 0;
  }

  public getMaxSnapshotByteLength(): number {
    return computeTidebreakSnapshotBytes(this.state.gridSize, this.state.maxUnits);
  }

  public getRenderBufferByteLength(): number {
    return getTidebreakRenderBufferByteLength(this.state.maxUnits);
  }

  public query(request: TidebreakQueryReq): TidebreakQueryRes {
    if (request.type === 'setViewport') {
      this.state.viewport = {
        minX: request.viewport.minX | 0,
        minY: request.viewport.minY | 0,
        maxX: request.viewport.maxX | 0,
        maxY: request.viewport.maxY | 0,
      };
    }
    return { ok: true, viewport: this.state.viewport };
  }

  public step(tick: number, commands: readonly TidebreakCommand[]): void {
    const s = this.state;
    s.tick = tick >>> 0;
    s.fxCount = 0;
    s.rebuiltFlowThisTick = false;
    if (s.matchStatus !== MATCH_ACTIVE) return;

    applyTidebreakCommands(s, commands);
    if (s.enemyFlowDirty || s.friendlyFlowDirty) {
      rebuildFlows(s, s.enemyFlowDirty, s.friendlyFlowDirty);
      s.rebuiltFlowThisTick = true;
    }

    s.wave = (1 + Math.trunc(s.tick / TIDEBREAK_TUNING.wavePeriodTicks)) >>> 0;
    if (s.tick % TIDEBREAK_TUNING.passiveFluxIntervalTicks === 0) {
      s.resources += TIDEBREAK_TUNING.passiveFluxAmount;
    }
    s.spatialGrid.rebuild(s.posX, s.posY, s.activeUnits);
    stepTidebreakStructures(s);
    stepTidebreakUnits(s);
    compactDeadTidebreakUnits(s);

    if (s.coreHp <= 0) {
      s.coreHp = 0;
      s.matchStatus = MATCH_DEFEAT;
      s.worldVersion = (s.worldVersion + 1) >>> 0;
      return;
    }
    if (countAliveHives(s) === 0) {
      s.matchStatus = MATCH_VICTORY;
      s.worldVersion = (s.worldVersion + 1) >>> 0;
    }
  }

  public hash(): StateDigest {
    return hashTidebreakState(this.state);
  }

  public serializeInto(dest: Uint8Array): number {
    return serializeTidebreakStateInto(this.state, dest);
  }

  public serialize(): Uint8Array {
    return serializeTidebreakState(this.state);
  }

  public deserializeInPlace(src: Uint8Array): void {
    deserializeTidebreakStateInPlace(this.state, src);
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
    lastTerrainVersion: number = -1,
  ): PackedFrameMeta<TidebreakWorldDelta, TidebreakHudState> {
    return packTidebreakRenderFrame(
      this.state,
      unitBuf,
      lastWorldVersion,
      lastTerrainVersion,
    );
  }
}

export function createTidebreakSim(): TidebreakSim {
  return new TidebreakSim();
}
