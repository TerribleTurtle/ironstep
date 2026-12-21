import {
  DIR8_DX,
  DIR8_DY,
  DIR8_VX_Q10,
  DIR8_VY_Q10,
  DIR_NONE,
  clampInt,
  distSq,
  isqrt,
  mulQ10,
  tileCenterQ10,
} from '@terribleturtles/ironstep/sim';
import { Q10_SCALE, Q10_SHIFT } from '@terribleturtles/ironstep/sim';
import {
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_WALL,
  COMBAT_TUNING,
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_BUILDING_HIT,
  FX_KIND_CORE_HIT,
  FX_KIND_KILL_POP,
  FX_KIND_PYLON_SEVERED,
  POWER_STATE_DRAINING,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  SIM_TUNING,
  TILE_CLIFF,
  UNIT_FLAG_ATTACKING,
  UNIT_FLAG_BLOCKED,
  UNIT_FLAG_NONE,
  UNIT_FLAG_SLOWED,
  UNIT_KIND_SWARMER,
  computeTurretHitDamage,
  computeUnitMeleeDamage,
  getBuildingDef,
  getTileDef,
  getTurretDef,
  getUnitAttackCooldownTicks,
  getUnitAttackDamage,
  getUnitDef,
  getUnitSpeedQ10,
} from './config.ts';
import type { TurretDef, TurretTargetPriority } from './config.ts';
import { packFxParam, pushFxEvent, removeUnitSwap } from './state.ts';
import type { SwarmState } from './state.ts';

function getBuildingDamageTier(hp: number, maxHp: number): number {
  if (maxHp <= 0 || hp <= 0) return 0;
  const pct100 = hp * 100;
  if (pct100 < maxHp * SIM_TUNING.damageCriticalRatioPct) return 1;
  if (pct100 < maxHp * SIM_TUNING.damageMidRatioPct) return 2;
  return 3;
}

function isCoreCritical(coreHp: number, coreMaxHp: number): boolean {
  if (coreMaxHp <= 0) return false;
  return coreHp * 100 <= coreMaxHp * SIM_TUNING.coreCriticalRatioPct;
}

/**
 * 0-GC spatial-grid target selection for a turret.
 * Deterministic tie-breaking: highest priorityScore, smallest distSq, lowest unit index.
 */
function findTurretTarget(
  state: SwarmState,
  centerX: number,
  centerY: number,
  rangeQ10: number,
  priority: TurretTargetPriority,
): number {
  const { spatialGrid, currX, currY, hp, kind, slowTicks } = state;
  const shift = spatialGrid.cellShift;
  const gridW = spatialGrid.width;
  const minCx = clampInt((centerX - rangeQ10) >> shift, 0, gridW - 1);
  const maxCx = clampInt((centerX + rangeQ10) >> shift, 0, gridW - 1);
  const minCy = clampInt((centerY - rangeQ10) >> shift, 0, spatialGrid.height - 1);
  const maxCy = clampInt((centerY + rangeQ10) >> shift, 0, spatialGrid.height - 1);

  const rangeSq = rangeQ10 * rangeQ10;
  const cellStart = spatialGrid.cellStart;
  const sortedUnitIds = spatialGrid.sortedUnitIds;

  let bestId = -1;
  let bestScore = -1;
  let bestDistSq = rangeSq;

  for (let cy = minCy; cy <= maxCy; cy++) {
    const rowOffset = cy * gridW;
    for (let cx = minCx; cx <= maxCx; cx++) {
      const cell = rowOffset + cx;
      const start = cellStart[cell] ?? 0;
      const end = cellStart[cell + 1] ?? 0;
      for (let k = start; k < end; k++) {
        const uid = sortedUnitIds[k] ?? 0;
        if ((hp[uid] ?? 0) === 0) continue;

        const dx = (currX[uid] ?? 0) - centerX;
        const dy = (currY[uid] ?? 0) - centerY;
        const dSq = distSq(dx, dy);
        if (dSq > rangeSq) continue;

        let score = 0;
        if (priority === 'armored') {
          score = getUnitDef(kind[uid] ?? 0).armor;
        } else if (priority === 'unslowed') {
          score = (slowTicks[uid] ?? 0) === 0 ? 1 : 0;
        }

        if (
          bestId === -1 ||
          score > bestScore ||
          (score === bestScore &&
            (dSq < bestDistSq || (dSq === bestDistSq && uid < bestId)))
        ) {
          bestId = uid;
          bestScore = score;
          bestDistSq = dSq;
        }
      }
    }
  }

  return bestId;
}

/**
 * 0-GC spatial-grid next chain-lightning hop target for Arc turrets.
 * Skips already-visited unit IDs in `chainVisitedIds[0..visitedCount-1]`.
 */
function findChainTarget(
  state: SwarmState,
  centerX: number,
  centerY: number,
  radiusQ10: number,
  visitedIds: Int32Array,
  visitedCount: number,
): number {
  const { spatialGrid, currX, currY, hp, slowTicks } = state;
  const shift = spatialGrid.cellShift;
  const gridW = spatialGrid.width;
  const minCx = clampInt((centerX - radiusQ10) >> shift, 0, gridW - 1);
  const maxCx = clampInt((centerX + radiusQ10) >> shift, 0, gridW - 1);
  const minCy = clampInt((centerY - radiusQ10) >> shift, 0, spatialGrid.height - 1);
  const maxCy = clampInt((centerY + radiusQ10) >> shift, 0, spatialGrid.height - 1);

  const radiusSq = radiusQ10 * radiusQ10;
  const cellStart = spatialGrid.cellStart;
  const sortedUnitIds = spatialGrid.sortedUnitIds;

  let bestId = -1;
  let bestUnslowed = -1;
  let bestDistSq = radiusSq;

  for (let cy = minCy; cy <= maxCy; cy++) {
    const rowOffset = cy * gridW;
    for (let cx = minCx; cx <= maxCx; cx++) {
      const cell = rowOffset + cx;
      const start = cellStart[cell] ?? 0;
      const end = cellStart[cell + 1] ?? 0;
      for (let k = start; k < end; k++) {
        const uid = sortedUnitIds[k] ?? 0;
        if ((hp[uid] ?? 0) === 0) continue;

        let alreadyVisited = false;
        for (let v = 0; v < visitedCount; v++) {
          if ((visitedIds[v] ?? -1) === uid) {
            alreadyVisited = true;
            break;
          }
        }
        if (alreadyVisited) continue;

        const dx = (currX[uid] ?? 0) - centerX;
        const dy = (currY[uid] ?? 0) - centerY;
        const dSq = distSq(dx, dy);
        if (dSq > radiusSq) continue;

        const unslowed = (slowTicks[uid] ?? 0) === 0 ? 1 : 0;
        if (
          bestId === -1 ||
          unslowed > bestUnslowed ||
          (unslowed === bestUnslowed &&
            (dSq < bestDistSq || (dSq === bestDistSq && uid < bestId)))
        ) {
          bestId = uid;
          bestUnslowed = unslowed;
          bestDistSq = dSq;
        }
      }
    }
  }

  return bestId;
}

/** Apply turret damage, armor reduction, slow debuff, and kill bounty to a single live unit. */
function applyTurretHit(state: SwarmState, uid: number, turretDef: TurretDef): boolean {
  const prevHp = state.hp[uid] ?? 0;
  if (prevHp === 0) {
    return false;
  }

  const unitDef = getUnitDef(state.kind[uid] ?? 0);
  const dmg = computeTurretHitDamage(
    turretDef.damage,
    turretDef.armorPierce,
    unitDef.armor,
  );

  if (turretDef.slowDurationTicks > 0) {
    const prevSlow = state.slowTicks[uid] ?? 0;
    if (turretDef.slowDurationTicks > prevSlow) {
      state.slowTicks[uid] = turretDef.slowDurationTicks;
    }
    state.flags[uid] = (state.flags[uid] ?? 0) | UNIT_FLAG_SLOWED;
  }

  if (prevHp > dmg) {
    state.hp[uid] = prevHp - dmg;
    return false;
  }

  state.hp[uid] = 0;
  state.credits = (state.credits + unitDef.killBountyCredits) | 0;
  const deathX = state.currX[uid] ?? 0;
  const deathY = state.currY[uid] ?? 0;
  pushFxEvent(
    state,
    FX_KIND_KILL_POP,
    deathX,
    deathY,
    deathX,
    deathY,
    packFxParam(unitDef.id, COMBAT_TUNING.killPopFxDurationTicks),
  );
  return true;
}

/**
 * Deterministic 0-GC turret targeting & weapon firing pass.
 * Gated by BFS Relay Pylon power or local capacitor drain buffer.
 * Defers swap-remove death compaction until after all turrets fire so
 * spatialGrid indices stay exact across splash/chain/multi-turret hits.
 */
export function stepTurrets(state: SwarmState): void {
  const {
    width,
    buildings,
    buildingPowerState,
    buildingCooldown,
    turretCells,
    turretCount,
    currX,
    currY,
    spatialGrid,
    splashScratchIds,
    chainVisitedIds,
  } = state;

  if (turretCount <= 0) {
    return;
  }

  const hasUnits = state.activeUnits > 0;
  if (hasUnits) {
    spatialGrid.rebuild(currX, currY, state.activeUnits);
  }

  let killedAny = false;

  for (let ti = 0; ti < turretCount; ti++) {
    const cell = turretCells[ti] ?? 0;
    const turretDef = getTurretDef(buildings[cell] ?? BUILDING_NONE);
    if (turretDef === null) continue;

    let cd = buildingCooldown[cell] ?? 0;
    if (cd > 0) {
      cd--;
      buildingCooldown[cell] = cd;
    }

    const pState = buildingPowerState[cell] ?? POWER_STATE_UNPOWERED;
    if (pState !== POWER_STATE_POWERED && pState !== POWER_STATE_DRAINING) {
      continue;
    }
    if (cd > 0 || !hasUnits) {
      continue;
    }

    const tx = cell % width;
    const ty = Math.trunc(cell / width);
    const srcX = tileCenterQ10(tx);
    const srcY = tileCenterQ10(ty);

    const primaryUid = findTurretTarget(
      state,
      srcX,
      srcY,
      turretDef.rangeQ10,
      turretDef.targetPriority,
    );
    if (primaryUid === -1) {
      continue;
    }

    buildingCooldown[cell] = turretDef.fireIntervalTicks;
    const tgtX = currX[primaryUid] ?? 0;
    const tgtY = currY[primaryUid] ?? 0;

    pushFxEvent(
      state,
      turretDef.fxKind,
      srcX,
      srcY,
      tgtX,
      tgtY,
      packFxParam(turretDef.splashRadiusQ10, turretDef.fxDurationTicks),
    );

    if (applyTurretHit(state, primaryUid, turretDef)) {
      killedAny = true;
    }

    // AoE splash detonation (Mortar)
    if (turretDef.splashRadiusQ10 > 0 && turretDef.splashMaxTargets > 1) {
      const candidates = spatialGrid.queryRadius(
        tgtX,
        tgtY,
        turretDef.splashRadiusQ10,
        currX,
        currY,
        splashScratchIds,
        splashScratchIds.length,
        primaryUid,
      );
      let extraHits = 0;
      const maxExtra = turretDef.splashMaxTargets - 1;
      for (let s = 0; s < candidates && extraHits < maxExtra; s++) {
        const splashUid = splashScratchIds[s] ?? -1;
        if (splashUid < 0 || (state.hp[splashUid] ?? 0) === 0) continue;
        if (applyTurretHit(state, splashUid, turretDef)) {
          killedAny = true;
        }
        extraHits++;
      }
    }

    // Chain lightning bounces (Arc/Slow)
    if (turretDef.chainCount > 0 && turretDef.chainRadiusQ10 > 0) {
      const maxVisited = chainVisitedIds.length;
      chainVisitedIds[0] = primaryUid;
      let visitedCount = 1;
      let hopX = tgtX;
      let hopY = tgtY;

      for (let hop = 0; hop < turretDef.chainCount && visitedCount < maxVisited; hop++) {
        const nextUid = findChainTarget(
          state,
          hopX,
          hopY,
          turretDef.chainRadiusQ10,
          chainVisitedIds,
          visitedCount,
        );
        if (nextUid === -1) {
          break;
        }
        chainVisitedIds[visitedCount] = nextUid;
        visitedCount++;

        const nextX = currX[nextUid] ?? 0;
        const nextY = currY[nextUid] ?? 0;
        pushFxEvent(
          state,
          turretDef.fxKind,
          hopX,
          hopY,
          nextX,
          nextY,
          packFxParam(0, turretDef.fxDurationTicks),
        );
        if (applyTurretHit(state, nextUid, turretDef)) {
          killedAny = true;
        }
        hopX = nextX;
        hopY = nextY;
      }
    }
  }

  // Deterministic reverse-index compaction preserves prev/curr pairing with zero ghosts
  if (killedAny) {
    for (let i = state.activeUnits - 1; i >= 0; i--) {
      if ((state.hp[i] ?? 0) === 0) {
        removeUnitSwap(state, i);
      }
    }
  }
}

/**
 * Deterministic 0-GC unit steering, slow decay, wall sliding, and melee breaching pass.
 */
export function stepUnits(state: SwarmState, activeCount: number): void {
  const {
    width,
    height,
    config,
    currX,
    currY,
    vx: vxArr,
    vy: vyArr,
    kind: kindArr,
    flags: flagsArr,
    attackCooldown: cdArr,
    slowTicks: slowArr,
    tiles,
    buildings,
    buildingHp,
    buildingMaxHp,
    buildingCapacitor,
    buildingCooldown,
    spatialGrid,
    sepForceScratch,
    hasPylonFlowField,
  } = state;

  const coreFlowDir = state.flowField.flowDir;
  const pylonFlowDir = state.pylonFlowField.flowDir;
  spatialGrid.rebuild(currX, currY, activeCount);

  const maxTx = width - 1;
  const maxTy = height - 1;
  const colRadius = config.unitCollisionRadiusQ10;
  const minCoord = colRadius;
  const maxCoordX = ((width << Q10_SHIFT) - 1 - colRadius) | 0;
  const maxCoordY = ((height << Q10_SHIFT) - 1 - colRadius) | 0;

  const keepQ10 = config.steeringKeepQ10;
  const blendQ10 = (Q10_SCALE - keepQ10) | 0;
  const sepRadiusQ10 = config.separationRadiusQ10;
  const sepWeightQ10 = config.separationWeightQ10;
  const sepMaxNeighbors = config.separationMaxNeighbors;

  let visualDamageTierChanged = false;

  for (let i = 0; i < activeCount; i++) {
    const x = currX[i] ?? 0;
    const y = currY[i] ?? 0;
    const tx = clampInt(x >> Q10_SHIFT, 0, maxTx);
    const ty = clampInt(y >> Q10_SHIFT, 0, maxTy);
    const cell = ty * width + tx;

    const unitKind = kindArr[i] ?? UNIT_KIND_SWARMER;
    const unitDef = getUnitDef(unitKind);

    const startTileDef = getTileDef(tiles[cell] ?? TILE_CLIFF);
    let slow = slowArr[i] ?? 0;
    let speedQ10 = getUnitSpeedQ10(config, unitKind);
    if (
      startTileDef.moveSpeedScaleQ10 !== Q10_SCALE &&
      startTileDef.moveSpeedScaleQ10 > 0
    ) {
      speedQ10 = mulQ10(speedQ10, startTileDef.moveSpeedScaleQ10);
    }
    let isSlowed = false;
    if (slow > 0) {
      isSlowed = true;
      speedQ10 = mulQ10(speedQ10, COMBAT_TUNING.slowSpeedScaleQ10);
      slow--;
      slowArr[i] = slow;
    }

    // Sample flow direction: Runners flank exposed Relay Pylons whenever any exist
    let dir: number;
    if (unitDef.targetsPylons && hasPylonFlowField) {
      const pylonDir = pylonFlowDir[cell] ?? DIR_NONE;
      dir = pylonDir <= 7 ? pylonDir : (coreFlowDir[cell] ?? DIR_NONE);
    } else {
      dir = coreFlowDir[cell] ?? DIR_NONE;
    }

    let desiredVx = 0;
    let desiredVy = 0;
    if (dir <= 7) {
      desiredVx = mulQ10(DIR8_VX_Q10[dir] ?? 0, speedQ10);
      desiredVy = mulQ10(DIR8_VY_Q10[dir] ?? 0, speedQ10);
    }

    // Add 0-GC spatial separation steering
    spatialGrid.computeSeparationQ10(
      i,
      currX,
      currY,
      sepRadiusQ10,
      sepMaxNeighbors,
      sepForceScratch,
      0,
    );
    const sepFx = sepForceScratch[0] ?? 0;
    const sepFy = sepForceScratch[1] ?? 0;
    if (sepFx !== 0 || sepFy !== 0) {
      const sepWeightSpeedQ10 = mulQ10(speedQ10, sepWeightQ10);
      desiredVx = (desiredVx + mulQ10(sepFx, sepWeightSpeedQ10)) | 0;
      desiredVy = (desiredVy + mulQ10(sepFy, sepWeightSpeedQ10)) | 0;
    }

    // Cap combined desired velocity to prevent extreme separation launch spikes
    const maxSpeedQ10 = mulQ10(speedQ10, SIM_TUNING.maxSpeedScaleQ10);
    const maxSpeedSq = maxSpeedQ10 * maxSpeedQ10;
    const desiredSq = desiredVx * desiredVx + desiredVy * desiredVy;
    if (desiredSq > maxSpeedSq) {
      const len = isqrt(desiredSq);
      if (len > 0) {
        desiredVx = Math.trunc((desiredVx * maxSpeedQ10) / len) | 0;
        desiredVy = Math.trunc((desiredVy * maxSpeedQ10) / len) | 0;
      }
    }

    // Low-pass integer velocity blend (anti-jitter on tile boundaries)
    let nvx = (mulQ10(vxArr[i] ?? 0, keepQ10) + mulQ10(desiredVx, blendQ10)) | 0;
    let nvy = (mulQ10(vyArr[i] ?? 0, keepQ10) + mulQ10(desiredVy, blendQ10)) | 0;

    const startDef = getBuildingDef(buildings[cell] ?? BUILDING_NONE);
    const startInSolid = startTileDef.blocksMovement || startDef.blocksMovement;

    let blockedBuildingCell = -1;
    let blockedX = false;
    let blockedY = false;

    // Axis-separated collision: X axis first
    let nextX = clampInt((x + nvx) | 0, minCoord, maxCoordX);
    if (nvx !== 0) {
      const probeX =
        nvx > 0
          ? clampInt((nextX + colRadius) | 0, minCoord, maxCoordX)
          : clampInt((nextX - colRadius) | 0, minCoord, maxCoordX);
      const ptx = probeX >> Q10_SHIFT;
      if (ptx !== tx || !startInSolid) {
        const pCell = ty * width + ptx;
        const pTileDef = getTileDef(tiles[pCell] ?? TILE_CLIFF);
        const pDef = getBuildingDef(buildings[pCell] ?? BUILDING_NONE);
        if (pTileDef.blocksMovement || pDef.blocksMovement) {
          nextX = x;
          nvx = 0;
          blockedX = true;
          if (pDef.attackable && pDef.blocksMovement) {
            blockedBuildingCell = pCell;
          }
        }
      }
    }

    // Axis-separated collision: Y axis second (using resolved nextX)
    const resolvedTx = clampInt(nextX >> Q10_SHIFT, 0, maxTx);
    let nextY = clampInt((y + nvy) | 0, minCoord, maxCoordY);
    if (nvy !== 0) {
      const probeY =
        nvy > 0
          ? clampInt((nextY + colRadius) | 0, minCoord, maxCoordY)
          : clampInt((nextY - colRadius) | 0, minCoord, maxCoordY);
      const pty = probeY >> Q10_SHIFT;
      if (pty !== ty || !startInSolid) {
        const pCell = pty * width + resolvedTx;
        const pTileDef = getTileDef(tiles[pCell] ?? TILE_CLIFF);
        const pDef = getBuildingDef(buildings[pCell] ?? BUILDING_NONE);
        if (pTileDef.blocksMovement || pDef.blocksMovement) {
          nextY = y;
          nvy = 0;
          blockedY = true;
          if (blockedBuildingCell === -1 && pDef.attackable && pDef.blocksMovement) {
            blockedBuildingCell = pCell;
          }
        }
      }
    }

    const resolvedTy = clampInt(nextY >> Q10_SHIFT, 0, maxTy);
    const resolvedCell = resolvedTy * width + resolvedTx;

    // If blocked while the flow field points into an adjacent attackable building, breach it
    if (blockedBuildingCell === -1 && (blockedX || blockedY) && dir <= 7) {
      const ftx = resolvedTx + (DIR8_DX[dir] ?? 0);
      const fty = resolvedTy + (DIR8_DY[dir] ?? 0);
      if (ftx >= 0 && ftx < width && fty >= 0 && fty < height) {
        const fCell = fty * width + ftx;
        const fDef = getBuildingDef(buildings[fCell] ?? BUILDING_NONE);
        if (fDef.attackable && fDef.blocksMovement) {
          blockedBuildingCell = fCell;
        }
      }
    }

    let cd = cdArr[i] ?? 0;
    if (cd > 0) {
      cd--;
    }

    let uFlags: number = UNIT_FLAG_NONE;
    if (isSlowed) {
      uFlags |= UNIT_FLAG_SLOWED;
    }
    if (blockedX && blockedY) {
      uFlags |= UNIT_FLAG_BLOCKED;
    }

    const baseAttackDmg = getUnitAttackDamage(config, unitKind);
    const attackCd = getUnitAttackCooldownTicks(config, unitKind);

    if (blockedBuildingCell !== -1) {
      uFlags |= UNIT_FLAG_ATTACKING;
      if (cd === 0) {
        cd = attackCd;
        const targetId = buildings[blockedBuildingCell] ?? BUILDING_NONE;
        const targetDef = getBuildingDef(targetId);
        const attackDmg = computeUnitMeleeDamage(baseAttackDmg, unitDef, targetDef);
        const prevHp = buildingHp[blockedBuildingCell] ?? 0;
        const maxHp = buildingMaxHp[blockedBuildingCell] ?? 0;
        const btx = blockedBuildingCell % width;
        const bty = Math.trunc(blockedBuildingCell / width);
        const bCenterX = tileCenterQ10(btx);
        const bCenterY = tileCenterQ10(bty);
        if (prevHp > attackDmg) {
          const nextHp = prevHp - attackDmg;
          buildingHp[blockedBuildingCell] = nextHp;
          pushFxEvent(
            state,
            FX_KIND_BUILDING_HIT,
            nextX,
            nextY,
            bCenterX,
            bCenterY,
            packFxParam(targetId, COMBAT_TUNING.buildingHitFxDurationTicks),
          );
          if (
            getBuildingDamageTier(prevHp, maxHp) !==
            getBuildingDamageTier(nextHp, maxHp)
          ) {
            visualDamageTierChanged = true;
          }
        } else if (prevHp > 0) {
          buildingHp[blockedBuildingCell] = 0;
          buildingMaxHp[blockedBuildingCell] = 0;
          buildingCapacitor[blockedBuildingCell] = 0;
          buildingCooldown[blockedBuildingCell] = 0;
          buildings[blockedBuildingCell] = BUILDING_NONE;
          state.buildingsDestroyed = (state.buildingsDestroyed + 1) >>> 0;
          if (targetId === BUILDING_WALL) {
            state.wallsDestroyed = (state.wallsDestroyed + 1) >>> 0;
          }
          if (targetId === BUILDING_PYLON) {
            state.pylonsLost = (state.pylonsLost + 1) >>> 0;
            pushFxEvent(
              state,
              FX_KIND_PYLON_SEVERED,
              bCenterX,
              bCenterY,
              bCenterX,
              bCenterY,
              packFxParam(targetId, COMBAT_TUNING.pylonSeveredFxDurationTicks),
            );
          } else {
            pushFxEvent(
              state,
              FX_KIND_BUILDING_DESTROYED,
              bCenterX,
              bCenterY,
              bCenterX,
              bCenterY,
              packFxParam(targetId, COMBAT_TUNING.buildingDestroyedFxDurationTicks),
            );
          }
          state.topologyDirty = true;
          state.hasStructuralWorldChange = true;
          state.worldVersion = (state.worldVersion + 1) >>> 0;
        }
      }
    } else {
      const standingDef = getBuildingDef(buildings[resolvedCell] ?? BUILDING_NONE);
      if (standingDef.isPowerSource && standingDef.attackable) {
        uFlags |= UNIT_FLAG_ATTACKING;
        if (cd === 0 && state.coreHp > 0) {
          cd = attackCd;
          const attackDmg = computeUnitMeleeDamage(baseAttackDmg, unitDef, standingDef);
          const prevCoreHp = state.coreHp;
          const nextCoreHp = prevCoreHp > attackDmg ? prevCoreHp - attackDmg : 0;
          const actualDmg = prevCoreHp - nextCoreHp;
          state.coreHp = nextCoreHp;
          state.coreDamageTaken = (state.coreDamageTaken + actualDmg) >>> 0;
          pushFxEvent(
            state,
            FX_KIND_CORE_HIT,
            nextX,
            nextY,
            tileCenterQ10(state.coreTileX),
            tileCenterQ10(state.coreTileY),
            packFxParam(actualDmg, COMBAT_TUNING.coreHitFxDurationTicks),
          );
          if (nextCoreHp === 0) {
            state.topologyDirty = true;
            state.hasStructuralWorldChange = true;
            state.worldVersion = (state.worldVersion + 1) >>> 0;
          } else if (
            isCoreCritical(prevCoreHp, state.coreMaxHp) !==
            isCoreCritical(nextCoreHp, state.coreMaxHp)
          ) {
            visualDamageTierChanged = true;
          }
        }
      }
    }

    currX[i] = nextX;
    currY[i] = nextY;
    vxArr[i] = nvx;
    vyArr[i] = nvy;
    flagsArr[i] = uFlags;
    cdArr[i] = cd;
  }

  if (visualDamageTierChanged) {
    state.worldVersion = (state.worldVersion + 1) >>> 0;
  }
}
