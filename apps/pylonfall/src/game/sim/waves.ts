import {
  DIR8_DX,
  DIR8_DY,
  DIR_NONE,
  clampInt,
  tileCenterQ10,
} from '@terribleturtles/ironstep/sim';
import {
  BUILDING_NONE,
  COMBAT_TUNING,
  FX_KIND_WAVE_BURST,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SPAWN_CONFIG,
  SPAWN_FRONT_ALL,
  SPAWN_FRONT_EDGES,
  SPAWN_FRONT_PORTAL_MASKS,
  TELEGRAPH_CONFIG,
  WAVE_SPAWN_BURSTS,
  getBuildingDef,
  getUnitDef,
  getUnitMaxHp,
  getWavePhaseForTick,
  scaleWaveGroupCount,
} from './config.ts';
import type { SpawnFrontId } from './config.ts';
import {
  inMapBounds,
  isSolidCell,
  packFxParam,
  pushFxEvent,
  spawnUnit,
} from './state.ts';
import type { SwarmState } from './state.ts';

function countMatchingPortals(state: SwarmState, frontMask: number): number {
  let count = 0;
  for (let p = 0; p < state.portalCount; p++) {
    if (((state.portalFrontMask[p] ?? 0) & frontMask) !== 0) {
      count++;
    }
  }
  return count;
}

function pickMatchingPortalIndex(
  state: SwarmState,
  frontMask: number,
  matchCount: number,
  pick: number,
): number {
  if (matchCount <= 0) {
    return pick % state.portalCount;
  }
  let remaining = pick % matchCount;
  for (let p = 0; p < state.portalCount; p++) {
    if (((state.portalFrontMask[p] ?? 0) & frontMask) !== 0) {
      if (remaining === 0) return p;
      remaining--;
    }
  }
  return 0;
}

function findEdgeFallbackTile(
  state: SwarmState,
  edge: number,
): { readonly tx: number; readonly ty: number } | null {
  const { width, height } = state;
  if (edge === 0) {
    for (let tx = 1; tx < width - 1; tx++) {
      if (!isSolidCell(state, width + tx)) return { tx, ty: 1 };
    }
  } else if (edge === 1) {
    const tx = width - 2;
    for (let ty = 1; ty < height - 1; ty++) {
      if (!isSolidCell(state, ty * width + tx)) return { tx, ty };
    }
  } else if (edge === 2) {
    const ty = height - 2;
    for (let tx = 1; tx < width - 1; tx++) {
      if (!isSolidCell(state, ty * width + tx)) return { tx, ty };
    }
  } else {
    for (let ty = 1; ty < height - 1; ty++) {
      if (!isSolidCell(state, ty * width + 1)) return { tx: 1, ty };
    }
  }
  return null;
}

/**
 * Walk each active Spawn Portal along `state.flowField.flowDir` for up to
 * `TELEGRAPH_CONFIG.portalPathWaypoints` waypoints (striding `portalPathStepStride`
 * cells per recorded point). Unused trailing slots are padded with `-1, -1`.
 */
export function buildPortalPaths(state: SwarmState): Int32Array {
  const { width, height, portalCount, portalCoords, buildings } = state;
  const flowDir = state.flowField.flowDir;
  const waypoints = TELEGRAPH_CONFIG.portalPathWaypoints;
  const stride = TELEGRAPH_CONFIG.portalPathStepStride;
  const out = new Int32Array(portalCount * waypoints * 2);
  out.fill(-1);

  for (let p = 0; p < portalCount; p++) {
    let tx = portalCoords[p * 2] ?? -1;
    let ty = portalCoords[p * 2 + 1] ?? -1;
    if (tx < 0 || tx >= width || ty < 0 || ty >= height) {
      continue;
    }

    const base = p * waypoints * 2;
    out[base] = tx;
    out[base + 1] = ty;

    let stopped = false;
    for (let w = 1; w < waypoints && !stopped; w++) {
      let moved = false;
      for (let s = 0; s < stride; s++) {
        const cell = ty * width + tx;
        const b = buildings[cell] ?? BUILDING_NONE;
        if (b !== BUILDING_NONE && getBuildingDef(b).isPowerSource) {
          stopped = true;
          break;
        }
        const dir = flowDir[cell] ?? DIR_NONE;
        if (dir === DIR_NONE) {
          stopped = true;
          break;
        }
        const nx = tx + (DIR8_DX[dir] ?? 0);
        const ny = ty + (DIR8_DY[dir] ?? 0);
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) {
          stopped = true;
          break;
        }
        tx = nx;
        ty = ny;
        moved = true;
      }

      if (moved) {
        out[base + w * 2] = tx;
        out[base + w * 2 + 1] = ty;
      }
    }
  }

  return out;
}

export function spawnSwarmBatch(
  state: SwarmState,
  tileX: number,
  tileY: number,
  requestedCount: number,
  rawUnitKind: number,
  spawnFront: SpawnFrontId = SPAWN_FRONT_ALL,
): number {
  const remaining = state.maxUnits - state.activeUnits;
  const count = requestedCount < remaining ? requestedCount : remaining;
  if (count <= 0) {
    return 0;
  }

  const { width, height, prng, config, portalCount, portalCoords } = state;
  const unitDef = getUnitDef(rawUnitKind);
  const unitKind = unitDef.id;
  const unitHp = getUnitMaxHp(config, unitKind);
  const perimeterMode = tileX < 0 || tileY < 0;
  const usePortals = perimeterMode && portalCount > 0;
  const frontMask = SPAWN_FRONT_PORTAL_MASKS[spawnFront];
  const matchingPortalCount = usePortals ? countMatchingPortals(state, frontMask) : 0;
  const portalSpread =
    count >= SPAWN_CONFIG.portalLargeBatchThreshold
      ? SPAWN_CONFIG.portalLargeBatchSpreadTiles
      : SPAWN_CONFIG.portalSpawnSpreadTiles;
  const frontEdges = SPAWN_FRONT_EDGES[spawnFront];
  const frontEdgeCount = frontEdges.length;
  let spawned = 0;

  for (let n = 0; n < count; n++) {
    let chosenTx = -1;
    let chosenTy = -1;
    let lastEdge = frontEdges[0] ?? 0;
    let lastPortalIdx = 0;

    for (let attempt = 0; attempt < SPAWN_CONFIG.placementAttempts; attempt++) {
      let tx: number;
      let ty: number;

      if (usePortals) {
        const poolCount = matchingPortalCount > 0 ? matchingPortalCount : portalCount;
        const pick = poolCount === 1 ? 0 : prng.nextInt(poolCount);
        const portalIdx = pickMatchingPortalIndex(
          state,
          frontMask,
          matchingPortalCount,
          pick,
        );
        lastPortalIdx = portalIdx;
        const px = portalCoords[portalIdx * 2] ?? 1;
        const py = portalCoords[portalIdx * 2 + 1] ?? 1;
        tx = clampInt(px + prng.nextRange(-portalSpread, portalSpread), 1, width - 2);
        ty = clampInt(py + prng.nextRange(-portalSpread, portalSpread), 1, height - 2);
      } else if (perimeterMode) {
        const edge =
          frontEdgeCount === 1
            ? (frontEdges[0] ?? 0)
            : (frontEdges[prng.nextInt(frontEdgeCount)] ?? 0);
        lastEdge = edge;
        const depth = prng.nextRange(
          SPAWN_CONFIG.perimeterDepthMin,
          SPAWN_CONFIG.perimeterDepthMax,
        );
        const margin = SPAWN_CONFIG.perimeterEdgeMargin;
        if (edge === 0) {
          tx = prng.nextRange(margin, width - 1 - margin);
          ty = depth;
        } else if (edge === 1) {
          tx = width - 1 - depth;
          ty = prng.nextRange(margin, height - 1 - margin);
        } else if (edge === 2) {
          tx = prng.nextRange(margin, width - 1 - margin);
          ty = height - 1 - depth;
        } else {
          tx = depth;
          ty = prng.nextRange(margin, height - 1 - margin);
        }
      } else {
        const spread = SPAWN_CONFIG.clusterSpreadTiles;
        tx = clampInt(tileX + prng.nextRange(-spread, spread), 1, width - 2);
        ty = clampInt(tileY + prng.nextRange(-spread, spread), 1, height - 2);
      }

      const cell = ty * width + tx;
      if (!isSolidCell(state, cell)) {
        chosenTx = tx;
        chosenTy = ty;
        break;
      }
    }

    if (chosenTx === -1) {
      if (portalCount > 0) {
        const fallbackIdx = usePortals ? lastPortalIdx : 0;
        const px = portalCoords[fallbackIdx * 2] ?? -1;
        const py = portalCoords[fallbackIdx * 2 + 1] ?? -1;
        if (inMapBounds(state, px, py) && !isSolidCell(state, py * width + px)) {
          chosenTx = px;
          chosenTy = py;
        }
      }
      if (chosenTx === -1) {
        const edgeFallback = perimeterMode
          ? findEdgeFallbackTile(state, lastEdge)
          : null;
        if (edgeFallback !== null) {
          chosenTx = edgeFallback.tx;
          chosenTy = edgeFallback.ty;
        } else {
          // Deterministic fallback along top perimeter row
          for (let tx = 1; tx < width - 1; tx++) {
            if (!isSolidCell(state, width + tx)) {
              chosenTx = tx;
              chosenTy = 1;
              break;
            }
          }
        }
      }
    }

    if (chosenTx === -1 || chosenTy === -1) {
      break;
    }

    const jitterX = prng.nextRange(
      SPAWN_CONFIG.tileJitterMinQ10,
      SPAWN_CONFIG.tileJitterMaxQ10,
    );
    const jitterY = prng.nextRange(
      SPAWN_CONFIG.tileJitterMinQ10,
      SPAWN_CONFIG.tileJitterMaxQ10,
    );
    const xQ10 = (tileCenterQ10(chosenTx) + jitterX) | 0;
    const yQ10 = (tileCenterQ10(chosenTy) + jitterY) | 0;

    if (spawnUnit(state, xQ10, yQ10, unitKind, unitHp) !== -1) {
      spawned++;
    }
  }

  return spawned;
}

/**
 * Deterministic 5-minute Wave Director driven strictly by WAVE_PHASE_DEFS / WAVE_SPAWN_BURSTS.
 * Advances `state.wave` and spawns scheduled perimeter bursts in canonical order with 0 allocations.
 */
export function stepWaveDirector(state: SwarmState): void {
  if (!state.config.waveDirectorEnabled || state.matchStatus !== MATCH_STATUS_ACTIVE) {
    return;
  }

  const tick = state.tick;
  state.wave = getWavePhaseForTick(tick).id;

  const burstCount = WAVE_SPAWN_BURSTS.length;
  while (state.nextWaveBurstIndex < burstCount) {
    const burst = WAVE_SPAWN_BURSTS[state.nextWaveBurstIndex];
    if (burst === undefined || burst.triggerTick > tick) {
      break;
    }

    const groups = burst.groups;
    const playerCount = state.config.playerCount;
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g];
      if (group !== undefined && group.count > 0) {
        const scaledCount = scaleWaveGroupCount(group.count, playerCount);
        if (scaledCount > 0) {
          spawnSwarmBatch(state, -1, -1, scaledCount, group.unitKind, burst.front);
        }
      }
    }

    // Emit expanding shockwave FX at each spawning portal for this wave burst
    if (state.portalCount > 0) {
      const frontMask = SPAWN_FRONT_PORTAL_MASKS[burst.front];
      const matchCount = countMatchingPortals(state, frontMask);
      const paramWord = packFxParam(burst.phaseId, COMBAT_TUNING.waveBurstFxDurationTicks);
      for (let p = 0; p < state.portalCount; p++) {
        if (matchCount > 0 && ((state.portalFrontMask[p] ?? 0) & frontMask) === 0) {
          continue;
        }
        const px = state.portalCoords[p * 2] ?? -1;
        const py = state.portalCoords[p * 2 + 1] ?? -1;
        if (px >= 0 && py >= 0) {
          const cxQ10 = tileCenterQ10(px);
          const cyQ10 = tileCenterQ10(py);
          pushFxEvent(state, FX_KIND_WAVE_BURST, cxQ10, cyQ10, cxQ10, cyQ10, paramWord);
        }
      }
    }

    state.nextWaveBurstIndex++;
  }
}

/** Evaluate deterministic victory (hold Core to 5:00) and defeat (Core HP reaches 0). */
export function stepMatchOutcome(state: SwarmState): void {
  if (state.matchStatus !== MATCH_STATUS_ACTIVE) {
    return;
  }

  if (state.coreHp <= 0) {
    state.matchStatus = MATCH_STATUS_DEFEAT;
    state.matchEndTick = state.tick;
    return;
  }

  if (state.config.waveDirectorEnabled && state.tick >= MATCH_CONFIG.durationTicks) {
    state.matchStatus = MATCH_STATUS_VICTORY;
    state.matchEndTick = state.tick;
  }
}
