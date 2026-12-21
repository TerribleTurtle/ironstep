import {
  FNV1A_OFFSET_BASIS,
  createStateDigest,
  fnv1aBytes,
  fnv1aI32,
  fnv1aI32Array,
  fnv1aU16Array,
  fnv1aU32,
} from '@terribleturtles/ironstep/sim';
import {
  FX_STRIDE_I32,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from '@terribleturtles/ironstep/sim';
import type {
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
import { sortCommandsIfNeeded } from './codec.ts';
import { stepTurrets, stepUnits } from './combat.ts';
import {
  BUILDING_NONE,
  BUILDING_WALL,
  CMD_CLEAR_UNITS,
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  CMD_SPAWN_SWARM,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  POWER_STATE_DRAINING,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  SIM_TICK_HZ,
  SIM_TUNING,
  SIM_VERSION,
  UNIT_KIND_SWARMER,
  WAVE_PHASE_COUNT,
  WAVE_SPAWN_BURSTS,
  getBuildingBuildCost,
  getBuildingDef,
  getBuildingMaxHp,
  getBuildingRefundCredits,
  isCommandAllowedInConfig,
} from './config.ts';
import type {
  SwarmCommand,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from './config.ts';
import { generateDeterministicMap } from './mapGen.ts';
import { validateBuildingPlacement } from './placement.ts';
import { deserializeSwarmState, serializeSwarmState } from './snapshot.ts';
import {
  createSwarmState,
  inMapBounds,
  rebuildTopology,
  refreshPowerCounters,
  resetTickFx,
} from './state.ts';
import type { SwarmState } from './state.ts';
import {
  buildPortalPaths,
  spawnSwarmBatch,
  stepMatchOutcome,
  stepWaveDirector,
} from './waves.ts';

export {
  SNAPSHOT_FIXED_PREFIX_BYTES,
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_MAGIC,
  SNAPSHOT_PAYLOAD_FLAG_RAW_FULL,
  SNAPSHOT_SCALAR_I32_COUNT,
  inspectSnapshotHeader,
} from './snapshot.ts';
export type { SnapshotHeaderInfo } from './snapshot.ts';

function applyCommand(state: SwarmState, cmd: SwarmCommand): void {
  const {
    width,
    config,
    tiles,
    buildings,
    buildingHp,
    buildingMaxHp,
    buildingCapacitor,
    buildingCooldown,
  } = state;

  if (!isCommandAllowedInConfig(config, cmd)) {
    return;
  }

  switch (cmd.kind) {
    case CMD_PLACE_BUILDING: {
      const requestedId = cmd.arg0 === BUILDING_NONE ? BUILDING_WALL : cmd.arg0;
      const def = getBuildingDef(requestedId);
      const reject = validateBuildingPlacement(
        tiles,
        buildings,
        width,
        state.height,
        state.credits,
        config,
        cmd.tileX,
        cmd.tileY,
        def.id,
      );
      if (reject !== 'none') return;

      const cell = cmd.tileY * width + cmd.tileX;
      const cost = getBuildingBuildCost(config, def.id);
      const rawMaxHp = getBuildingMaxHp(config, def.id);
      const clampedHp = rawMaxHp > 0xffff ? 0xffff : rawMaxHp < 1 ? 1 : rawMaxHp;

      state.credits = (state.credits - cost) | 0;
      buildings[cell] = def.id;
      buildingHp[cell] = clampedHp;
      buildingMaxHp[cell] = clampedHp;
      buildingCapacitor[cell] = 0;
      buildingCooldown[cell] = 0;

      state.buildingsBuilt = (state.buildingsBuilt + 1) >>> 0;
      if (def.id === BUILDING_WALL) {
        state.wallsBuilt = (state.wallsBuilt + 1) >>> 0;
      }
      state.topologyDirty = true;
      state.hasStructuralWorldChange = true;
      state.worldVersion = (state.worldVersion + 1) >>> 0;
      return;
    }

    case CMD_REMOVE_BUILDING: {
      if (!inMapBounds(state, cmd.tileX, cmd.tileY)) return;
      const cell = cmd.tileY * width + cmd.tileX;
      const existing = buildings[cell] ?? BUILDING_NONE;
      const def = getBuildingDef(existing);
      if (!def.removable) return;

      buildings[cell] = BUILDING_NONE;
      buildingHp[cell] = 0;
      buildingMaxHp[cell] = 0;
      buildingCapacitor[cell] = 0;
      buildingCooldown[cell] = 0;
      state.credits = (state.credits + getBuildingRefundCredits(config, def.id)) | 0;
      state.topologyDirty = true;
      state.hasStructuralWorldChange = true;
      state.worldVersion = (state.worldVersion + 1) >>> 0;
      return;
    }

    case CMD_SPAWN_SWARM: {
      const count = cmd.arg0 > 0 ? cmd.arg0 : 0;
      const kind = cmd.arg1 >= 0 ? cmd.arg1 : UNIT_KIND_SWARMER;
      spawnSwarmBatch(state, cmd.tileX, cmd.tileY, count, kind);
      return;
    }

    case CMD_CLEAR_UNITS: {
      state.activeUnits = 0;
      return;
    }

    default:
      return;
  }
}

function stepPowerAndEconomy(state: SwarmState): void {
  const {
    buildings,
    buildingConnected,
    buildingCapacitor,
    buildingPowerState,
    powerNodeCells,
    powerNodeCount,
  } = state;

  let powerStateTransitioned = false;
  let visualCapacitorStep = false;
  const stepInterval = SIM_TUNING.capacitorVisualStepTicks;

  for (let i = 0; i < powerNodeCount; i++) {
    const cell = powerNodeCells[i] ?? 0;
    const def = getBuildingDef(buildings[cell] ?? BUILDING_NONE);
    if (def.capacitorTicks <= 0) {
      continue;
    }

    if ((buildingConnected[cell] ?? 0) !== 0) {
      buildingCapacitor[cell] = def.capacitorTicks;
      if ((buildingPowerState[cell] ?? POWER_STATE_UNPOWERED) !== POWER_STATE_POWERED) {
        buildingPowerState[cell] = POWER_STATE_POWERED;
        powerStateTransitioned = true;
      }
    } else {
      const prevCap = buildingCapacitor[cell] ?? 0;
      if (prevCap > 0) {
        const nextCap = prevCap - 1;
        buildingCapacitor[cell] = nextCap;
        if (nextCap === 0) {
          buildingPowerState[cell] = POWER_STATE_UNPOWERED;
          powerStateTransitioned = true;
        } else {
          buildingPowerState[cell] = POWER_STATE_DRAINING;
          if (stepInterval > 0 && nextCap % stepInterval === 0) {
            visualCapacitorStep = true;
          }
        }
      }
    }
  }

  if (powerStateTransitioned) {
    refreshPowerCounters(state);
    state.hasStructuralWorldChange = true;
    state.worldVersion = (state.worldVersion + 1) >>> 0;
  } else if (visualCapacitorStep) {
    state.worldVersion = (state.worldVersion + 1) >>> 0;
  }

  // Passive + active Ore Extractor economy income (every SIM_TICK_HZ = 20 ticks)
  state.incomeAccumTicks = (state.incomeAccumTicks + 1) | 0;
  if (state.incomeAccumTicks >= SIM_TICK_HZ) {
    state.incomeAccumTicks = 0;
    state.credits = (state.credits + state.incomePerSec) | 0;
  }
}

/**
 * Deterministic headless Swarm Sandbox simulation implementing SimModule.
 * Pure integer Q10 math, 0-GC spatial separation & turret combat, breachable
 * Core + Relay Pylon flow fields, BFS power logistics, and canonical binary snapshots.
 */
export class SwarmSim
  implements SimModule<SwarmSimConfig, SwarmCommand, SwarmWorldDelta, SwarmHudTelemetry>
{
  public readonly simVersion: string = SIM_VERSION;
  private state: SwarmState | null = null;

  public init(seed: number, config: SwarmSimConfig): void {
    const nextState = createSwarmState(seed, config);
    generateDeterministicMap(nextState);
    if (nextState.config.initialSwarmCount > 0) {
      spawnSwarmBatch(
        nextState,
        -1,
        -1,
        nextState.config.initialSwarmCount,
        UNIT_KIND_SWARMER,
      );
    }
    this.state = nextState;
  }

  public getState(): SwarmState {
    if (this.state === null) {
      throw new Error('SwarmSim has not been initialized. Call init() or deserialize() first.');
    }
    return this.state;
  }

  public getTick(): number {
    return this.getState().tick;
  }

  public getActiveUnits(): number {
    return this.getState().activeUnits;
  }

  public getBranchId(): number {
    return this.getState().branchId;
  }

  public setBranchId(branchId: number): void {
    this.getState().branchId = branchId >>> 0;
  }

  public step(tick: number, commands: readonly SwarmCommand[]): void {
    const state = this.getState();
    state.tick = tick >>> 0;
    resetTickFx(state);

    // 1. Snapshot prevX/prevY for all currently active units (zero allocations)
    const initialCount = state.activeUnits;
    const prevX = state.prevX;
    const prevY = state.prevY;
    const currX = state.currX;
    const currY = state.currY;
    for (let i = 0; i < initialCount; i++) {
      prevX[i] = currX[i] ?? 0;
      prevY[i] = currY[i] ?? 0;
    }

    // 2. Apply commands in canonical (tick, seq, playerId) order
    const cmdCount = commands.length;
    if (cmdCount === 1) {
      const only = commands[0];
      if (only !== undefined) {
        applyCommand(state, only);
      }
    } else if (cmdCount > 1) {
      const ordered = sortCommandsIfNeeded(commands);
      for (let i = 0; i < ordered.length; i++) {
        const cmd = ordered[i];
        if (cmd !== undefined) {
          applyCommand(state, cmd);
        }
      }
    }

    // 3. Recompute flow fields & BFS power graph if commands altered topology
    if (state.topologyDirty) {
      rebuildTopology(state);
    }

    // 4. Advance power capacitor buffers & passive/extractor income
    stepPowerAndEconomy(state);

    // 5. Run deterministic 5-minute Wave Director spawns
    stepWaveDirector(state);

    // 6. Rebuild 0-GC spatial grid and run unit steering + slow + wall sliding + building breaching
    const activeCount = state.activeUnits;
    if (activeCount > 0) {
      stepUnits(state, activeCount);
    }

    // 7. Flush topology rebuild before turret fire if melee combat destroyed any building/pylon/Core
    //    so power starvation and destroyed turrets take effect immediately.
    if (state.topologyDirty) {
      rebuildTopology(state);
    }

    // 8. Run 0-GC spatial-grid turret targeting, armor/splash/chain/slow combat & death compaction
    if (state.turretCount > 0) {
      stepTurrets(state);
    }

    // 9. Evaluate deterministic victory (hold Core to 5:00) and defeat (Core HP <= 0)
    stepMatchOutcome(state);
  }

  public hash(): StateDigest {
    const state = this.getState();
    const count = state.activeUnits;

    let unitsHash: number = FNV1A_OFFSET_BASIS;
    unitsHash = fnv1aU32(unitsHash, count);
    unitsHash = fnv1aI32Array(state.prevX, count, unitsHash);
    unitsHash = fnv1aI32Array(state.prevY, count, unitsHash);
    unitsHash = fnv1aI32Array(state.currX, count, unitsHash);
    unitsHash = fnv1aI32Array(state.currY, count, unitsHash);
    unitsHash = fnv1aI32Array(state.vx, count, unitsHash);
    unitsHash = fnv1aI32Array(state.vy, count, unitsHash);
    unitsHash = fnv1aU16Array(state.hp, count, unitsHash);
    unitsHash = fnv1aU16Array(state.maxHp, count, unitsHash);
    unitsHash = fnv1aBytes(state.kind, 0, count, unitsHash);
    unitsHash = fnv1aBytes(state.flags, 0, count, unitsHash);
    unitsHash = fnv1aBytes(state.attackCooldown, 0, count, unitsHash);
    unitsHash = fnv1aBytes(state.slowTicks, 0, count, unitsHash);

    let buildingsHash: number = FNV1A_OFFSET_BASIS;
    buildingsHash = fnv1aU32(buildingsHash, state.width);
    buildingsHash = fnv1aU32(buildingsHash, state.height);
    buildingsHash = fnv1aI32(buildingsHash, state.coreTileX);
    buildingsHash = fnv1aI32(buildingsHash, state.coreTileY);
    buildingsHash = fnv1aI32(buildingsHash, state.coreHp);
    buildingsHash = fnv1aI32(buildingsHash, state.coreMaxHp);
    buildingsHash = fnv1aBytes(state.tiles, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aBytes(state.buildings, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aU16Array(state.buildingHp, state.mapSize, buildingsHash);
    buildingsHash = fnv1aU16Array(state.buildingMaxHp, state.mapSize, buildingsHash);
    buildingsHash = fnv1aU16Array(state.buildingCapacitor, state.mapSize, buildingsHash);
    buildingsHash = fnv1aBytes(state.buildingCooldown, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aBytes(state.buildingConnected, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aBytes(state.buildingPowerState, 0, state.mapSize, buildingsHash);
    buildingsHash = fnv1aU32(buildingsHash, state.powerLinkCount);
    buildingsHash = fnv1aI32Array(state.powerLinks, state.powerLinkCount * 2, buildingsHash);
    buildingsHash = fnv1aU32(buildingsHash, state.turretCount);
    buildingsHash = fnv1aU32(buildingsHash, state.portalCount);
    if (state.portalCount > 0) {
      buildingsHash = fnv1aI32Array(
        state.portalCoords,
        state.portalCount * 2,
        buildingsHash,
      );
      buildingsHash = fnv1aBytes(
        state.portalFrontMask,
        0,
        state.portalCount,
        buildingsHash,
      );
    }

    const c = state.config;
    let economyHash: number = FNV1A_OFFSET_BASIS;
    economyHash = fnv1aU32(economyHash, state.seed);
    economyHash = fnv1aI32(economyHash, c.width);
    economyHash = fnv1aI32(economyHash, c.height);
    economyHash = fnv1aI32(economyHash, c.maxUnits);
    economyHash = fnv1aI32(economyHash, c.presetId);
    economyHash = fnv1aI32(economyHash, c.coreHalfExtent);
    economyHash = fnv1aI32(economyHash, c.startingCredits);
    economyHash = fnv1aI32(economyHash, c.wallBuildCost);
    economyHash = fnv1aI32(economyHash, c.wallRefundCredits);
    economyHash = fnv1aI32(economyHash, c.wallMaxHp);
    economyHash = fnv1aI32(economyHash, c.coreMaxHp);
    economyHash = fnv1aI32(economyHash, c.passiveIncomePerSec);
    economyHash = fnv1aI32(economyHash, c.unitSpeedQ10);
    economyHash = fnv1aI32(economyHash, c.unitMaxHp);
    economyHash = fnv1aI32(economyHash, c.unitAttackDamage);
    economyHash = fnv1aI32(economyHash, c.unitAttackCooldownTicks);
    economyHash = fnv1aI32(economyHash, c.steeringKeepQ10);
    economyHash = fnv1aI32(economyHash, c.separationRadiusQ10);
    economyHash = fnv1aI32(economyHash, c.separationWeightQ10);
    economyHash = fnv1aI32(economyHash, c.separationMaxNeighbors);
    economyHash = fnv1aI32(economyHash, c.unitCollisionRadiusQ10);
    economyHash = fnv1aI32(economyHash, c.initialSwarmCount);
    economyHash = fnv1aU32(economyHash, c.waveDirectorEnabled ? 1 : 0);
    economyHash = fnv1aI32(economyHash, c.mapLayoutId);
    economyHash = fnv1aU32(economyHash, c.rulesFlags);
    economyHash = fnv1aI32(economyHash, c.playerCount);
    economyHash = fnv1aU32(economyHash, state.tick);
    economyHash = fnv1aI32(economyHash, state.credits);
    economyHash = fnv1aI32(economyHash, state.incomeAccumTicks);
    economyHash = fnv1aI32(economyHash, state.incomePerSec);
    economyHash = fnv1aU32(economyHash, state.wave);
    economyHash = fnv1aU32(economyHash, state.nextWaveBurstIndex);
    economyHash = fnv1aU32(economyHash, state.matchStatus);
    economyHash = fnv1aU32(economyHash, state.matchEndTick);
    economyHash = fnv1aU32(economyHash, state.totalSpawned);
    economyHash = fnv1aU32(economyHash, state.totalKilled);
    economyHash = fnv1aU32(economyHash, state.buildingsBuilt);
    economyHash = fnv1aU32(economyHash, state.buildingsDestroyed);
    economyHash = fnv1aU32(economyHash, state.wallsBuilt);
    economyHash = fnv1aU32(economyHash, state.wallsDestroyed);
    economyHash = fnv1aI32(economyHash, state.peakIncomePerSec);
    economyHash = fnv1aU32(economyHash, state.coreDamageTaken);
    economyHash = fnv1aU32(economyHash, state.pylonsLost);

    const rngHash = state.prng.hash();
    let flowHash = state.flowField.hash();
    flowHash = fnv1aU32(flowHash, state.hasPylonFlowField ? 1 : 0);
    if (state.hasPylonFlowField) {
      flowHash = fnv1aU32(flowHash, state.pylonFlowField.hash());
    }

    return createStateDigest(
      unitsHash,
      buildingsHash,
      economyHash,
      rngHash,
      flowHash,
    );
  }

  public serialize(): Uint8Array {
    return serializeSwarmState(this.getState(), this.simVersion);
  }

  public deserialize(bytes: Uint8Array): void {
    this.state = deserializeSwarmState(bytes, this.state, this.simVersion);
  }

  public getRenderBufferByteLength(): number {
    return Math.max(1, this.getState().config.maxUnits) * UNIT_STRIDE_BYTES;
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
    lastTerrainVersion?: number,
  ): PackedFrameMeta<SwarmWorldDelta, SwarmHudTelemetry> {
    const state = this.getState();
    const activeUnits = state.activeUnits;
    const requiredBytes = activeUnits * UNIT_STRIDE_BYTES;
    if (unitBuf.byteLength < requiredBytes) {
      throw new RangeError(
        `packRenderFrame buffer too small: need ${requiredBytes} bytes for ${activeUnits} units, got ${unitBuf.byteLength}`,
      );
    }

    if (activeUnits > 0) {
      const view = new Int32Array(unitBuf, 0, activeUnits * UNIT_STRIDE_I32);
      const prevX = state.prevX;
      const prevY = state.prevY;
      const currX = state.currX;
      const currY = state.currY;
      const kind = state.kind;
      const flags = state.flags;
      const hp = state.hp;
      const maxHp = state.maxHp;

      for (let i = 0; i < activeUnits; i++) {
        const base = i * UNIT_STRIDE_I32;
        view[base] = prevX[i] ?? 0;
        view[base + 1] = prevY[i] ?? 0;
        view[base + 2] = currX[i] ?? 0;
        view[base + 3] = currY[i] ?? 0;
        view[base + 4] = ((kind[i] ?? 0) & 0xff) | (((flags[i] ?? 0) & 0xff) << 8);
        view[base + 5] = ((hp[i] ?? 0) & 0xffff) | (((maxHp[i] ?? 0) & 0xffff) << 16);
      }
    }

    const worldDirty = lastWorldVersion !== state.worldVersion;
    const terrainDirty =
      lastTerrainVersion !== undefined
        ? lastTerrainVersion !== state.terrainVersion
        : worldDirty;
    const shouldEmitDelta = worldDirty || terrainDirty;

    let worldDelta: SwarmWorldDelta | null = null;
    if (shouldEmitDelta) {
      const hasStructuralChange =
        state.hasStructuralWorldChange || terrainDirty || lastWorldVersion <= 0;
      worldDelta = {
        width: state.width,
        height: state.height,
        worldVersion: state.worldVersion,
        terrainVersion: state.terrainVersion,
        hasStructuralChange,
        tiles: terrainDirty ? state.tiles.slice() : null,
        buildings: state.buildings.slice(),
        buildingHp: state.buildingHp.slice(),
        buildingMaxHp: state.buildingMaxHp.slice(),
        buildingPowerState: state.buildingPowerState.slice(),
        buildingCapacitor: state.buildingCapacitor.slice(),
        powerLinks: state.powerLinks.slice(0, state.powerLinkCount * 2),
        portalCoords: state.portalCoords.slice(0, state.portalCount * 2),
        portalFrontMask: state.portalFrontMask.slice(0, state.portalCount),
        portalPaths:
          hasStructuralChange && state.portalCount > 0
            ? buildPortalPaths(state)
            : null,
        coreHp: state.coreHp,
        coreMaxHp: state.coreMaxHp,
      };
      state.hasStructuralWorldChange = false;
    }

    const fxEvents =
      state.fxCount > 0 ? state.fxBuffer.slice(0, state.fxCount * FX_STRIDE_I32) : null;

    const hasNextBurst =
      state.config.waveDirectorEnabled &&
      state.matchStatus === MATCH_STATUS_ACTIVE &&
      state.nextWaveBurstIndex < WAVE_SPAWN_BURSTS.length;
    const nextBurstIndex = hasNextBurst ? state.nextWaveBurstIndex : -1;

    const hud: SwarmHudTelemetry = {
      credits: state.credits,
      incomePerSec: state.incomePerSec,
      coreHp: state.coreHp,
      coreMaxHp: state.coreMaxHp,
      poweredBuildings: state.poweredBuildings,
      drainingBuildings: state.drainingBuildings,
      unpoweredBuildings: state.unpoweredBuildings,
      activeExtractors: state.activeExtractors,
      wave: state.wave,
      waveCount: WAVE_PHASE_COUNT,
      matchStatus: state.matchStatus,
      matchEndTick: state.matchEndTick,
      matchDurationTicks: MATCH_CONFIG.durationTicks,
      nextBurstIndex,
      totalSpawned: state.totalSpawned,
      totalKilled: state.totalKilled,
      buildingsBuilt: state.buildingsBuilt,
      buildingsDestroyed: state.buildingsDestroyed,
      wallsBuilt: state.wallsBuilt,
      wallsDestroyed: state.wallsDestroyed,
      peakIncomePerSec: state.peakIncomePerSec,
      coreDamageTaken: state.coreDamageTaken,
      pylonsLost: state.pylonsLost,
    };

    return {
      tick: state.tick,
      branchId: state.branchId,
      activeUnits,
      worldVersion: state.worldVersion,
      terrainVersion: state.terrainVersion,
      worldDelta,
      hud,
      fxEvents,
      hashes: this.hash(),
    };
  }
}

export function createSwarmSim(): SwarmSim {
  return new SwarmSim();
}
