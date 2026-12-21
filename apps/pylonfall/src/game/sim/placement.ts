import {
  BUILDING_NONE,
  POWER_STATE_NONE,
  POWER_STATE_POWERED,
  POWER_STATE_UNPOWERED,
  TILE_CLIFF,
  TILE_PORTAL,
  getBuildingBuildCost,
  getBuildingDef,
  getTileDef,
} from './config.ts';
import type { BuildingId, SwarmSimConfig } from './config.ts';

export type PlacementRejectReason =
  | 'none'
  | 'out_of_bounds'
  | 'cliff'
  | 'portal'
  | 'occupied'
  | 'needs_ore'
  | 'insufficient_credits';

export type PreviewLinkDirection = 'inbound' | 'outbound';

export interface PreviewPowerLink {
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly direction: PreviewLinkDirection;
}

export interface PlacementEvaluation {
  readonly valid: boolean;
  readonly reason: PlacementRejectReason;
  readonly cost: number;
  readonly willBePowered: boolean;
  readonly previewLinks: readonly PreviewPowerLink[];
}

export interface BlueprintPowerOverlayItem {
  readonly tileX: number;
  readonly tileY: number;
  readonly tool: 'place' | 'remove';
  readonly buildingId: BuildingId;
}

export interface PlacementPowerOverlay {
  readonly buildings: Uint8Array;
  readonly buildingPowerState: Uint8Array;
}

export interface ProjectedPowerNetwork extends PlacementPowerOverlay {
  readonly powerLinks: Int32Array;
}

export interface PlacementFeedbackDisplay {
  readonly tone: 'none' | 'warn' | 'error';
  readonly message: string;
}

/**
 * Zero-allocation deterministic placement validity check shared by `SwarmSim.step()`
 * and `evaluateBuildingPlacement()`. Guarantees exact sim-vs-UI parity.
 */
export function validateBuildingPlacement(
  tiles: Uint8Array,
  buildings: Uint8Array,
  width: number,
  height: number,
  credits: number,
  config: SwarmSimConfig,
  tileX: number,
  tileY: number,
  buildingId: BuildingId,
): PlacementRejectReason {
  if (tileX < 0 || tileX >= width || tileY < 0 || tileY >= height) {
    return 'out_of_bounds';
  }

  const def = getBuildingDef(buildingId);
  if (!def.placeable) {
    return 'occupied';
  }

  const cell = tileY * width + tileX;
  const tileId = tiles[cell] ?? TILE_CLIFF;
  const tileDef = getTileDef(tileId);
  if (!tileDef.buildable) {
    return tileId === TILE_PORTAL ? 'portal' : 'cliff';
  }

  if ((buildings[cell] ?? BUILDING_NONE) !== BUILDING_NONE) {
    return 'occupied';
  }

  if (def.requiresOreTile && !tileDef.isOre) {
    return 'needs_ore';
  }

  const cost = getBuildingBuildCost(config, def.id);
  if (credits < cost) {
    return 'insufficient_credits';
  }

  return 'none';
}

function computeProjectedPowerNetwork(
  projectedBuildings: Uint8Array,
  width: number,
  height: number,
  coreTileX: number,
  coreTileY: number,
  coreHp: number,
): ProjectedPowerNetwork {
  const mapSize = width * height;
  const projectedPowerState = new Uint8Array(mapSize);
  projectedPowerState.fill(POWER_STATE_NONE);

  if (width <= 0 || height <= 0 || mapSize <= 0) {
    return {
      buildings: projectedBuildings,
      buildingPowerState: projectedPowerState,
      powerLinks: new Int32Array(0),
    };
  }

  const connected = new Uint8Array(mapSize);
  const nodeCells = new Int32Array(mapSize);
  let nodeCount = 0;
  for (let cell = 0; cell < mapSize; cell++) {
    const b = projectedBuildings[cell] ?? BUILDING_NONE;
    if (b === BUILDING_NONE) continue;
    const def = getBuildingDef(b);
    if (def.isPowerSource) {
      connected[cell] = 1;
      projectedPowerState[cell] = POWER_STATE_POWERED;
    } else if (def.requiresPower) {
      nodeCells[nodeCount++] = cell;
    }
  }

  const queue = new Int32Array(nodeCount + 1);
  const links = new Int32Array(nodeCount * 2);
  let head = 0;
  let tail = 0;
  let linkCount = 0;

  const coreCenterCell =
    coreTileX >= 0 && coreTileX < width && coreTileY >= 0 && coreTileY < height
      ? coreTileY * width + coreTileX
      : -1;
  if (coreHp > 0 && coreCenterCell >= 0 && coreCenterCell < mapSize) {
    const coreDef = getBuildingDef(projectedBuildings[coreCenterCell] ?? BUILDING_NONE);
    if (coreDef.isPowerSource) {
      queue[tail++] = coreCenterCell;
    }
  }

  while (head < tail) {
    const srcCell = queue[head++] ?? 0;
    const srcDef = getBuildingDef(projectedBuildings[srcCell] ?? BUILDING_NONE);
    const range = srcDef.relayRangeTiles;
    if (range <= 0) continue;

    const rangeSq = range * range;
    const sx = srcCell % width;
    const sy = Math.trunc(srcCell / width);

    for (let i = 0; i < nodeCount; i++) {
      const dstCell = nodeCells[i] ?? 0;
      if ((connected[dstCell] ?? 0) !== 0) continue;

      const dx = (dstCell % width) - sx;
      const dy = Math.trunc(dstCell / width) - sy;
      if (dx * dx + dy * dy <= rangeSq) {
        connected[dstCell] = 1;
        const linkOff = linkCount * 2;
        links[linkOff] = srcCell;
        links[linkOff + 1] = dstCell;
        linkCount++;

        const dstDef = getBuildingDef(projectedBuildings[dstCell] ?? BUILDING_NONE);
        if (dstDef.relaysPower) {
          queue[tail++] = dstCell;
        }
      }
    }
  }

  for (let i = 0; i < nodeCount; i++) {
    const cell = nodeCells[i] ?? 0;
    projectedPowerState[cell] =
      (connected[cell] ?? 0) === 1 ? POWER_STATE_POWERED : POWER_STATE_UNPOWERED;
  }

  return {
    buildings: projectedBuildings,
    buildingPowerState: projectedPowerState,
    powerLinks: links.slice(0, linkCount * 2),
  };
}

/**
 * Projects staged `place`/`remove` blueprints onto the live grid and runs the same
 * deterministic BFS power-link rules as `rebuildPowerNetwork()`.
 *
 * Allows paused blueprint chains (Core -> Ghost Pylon -> Ghost Pylon -> Turret)
 * and queued removals to preview accurate power state and links without mutating sim state.
 */
export function projectPowerNetworkWithBlueprints(
  tiles: Uint8Array,
  buildings: Uint8Array,
  width: number,
  height: number,
  coreTileX: number,
  coreTileY: number,
  coreHp: number,
  blueprints: readonly BlueprintPowerOverlayItem[],
): ProjectedPowerNetwork {
  const mapSize = width * height;
  const projectedBuildings = new Uint8Array(buildings);

  if (width <= 0 || height <= 0 || mapSize <= 0) {
    return computeProjectedPowerNetwork(
      projectedBuildings,
      width,
      height,
      coreTileX,
      coreTileY,
      coreHp,
    );
  }

  // Apply queued removals first so severed live relays drop out of projected power before
  // projecting staged placements (UI placement validation still checks live occupancy).
  for (let i = 0; i < blueprints.length; i++) {
    const bp = blueprints[i];
    if (bp === undefined || bp.tool !== 'remove') continue;
    if (bp.tileX < 0 || bp.tileY < 0 || bp.tileX >= width || bp.tileY >= height) {
      continue;
    }
    const cell = bp.tileY * width + bp.tileX;
    const liveId = projectedBuildings[cell] ?? BUILDING_NONE;
    if (liveId !== BUILDING_NONE && getBuildingDef(liveId).removable) {
      projectedBuildings[cell] = BUILDING_NONE;
    }
  }

  for (let i = 0; i < blueprints.length; i++) {
    const bp = blueprints[i];
    if (bp === undefined || bp.tool !== 'place') continue;
    if (bp.tileX < 0 || bp.tileY < 0 || bp.tileX >= width || bp.tileY >= height) {
      continue;
    }
    const def = getBuildingDef(bp.buildingId);
    if (!def.placeable) continue;
    const cell = bp.tileY * width + bp.tileX;
    if ((projectedBuildings[cell] ?? BUILDING_NONE) !== BUILDING_NONE) {
      continue;
    }
    const tileDef = getTileDef(tiles[cell] ?? TILE_CLIFF);
    if (!tileDef.buildable) continue;
    if (def.requiresOreTile && !tileDef.isOre) continue;
    projectedBuildings[cell] = def.id;
  }

  return computeProjectedPowerNetwork(
    projectedBuildings,
    width,
    height,
    coreTileX,
    coreTileY,
    coreHp,
  );
}

/**
 * Pure placement & power-link preview oracle matching `rebuildPowerNetwork()`'s
 * exact `coreCenterCell` + `coreHp > 0` + integer squared-distance relay rules.
 *
 * - Restricts `isPowerSource` relay checks strictly to `coreCenterCell`
 *   (`coreTileY * width + coreTileX`, gated by `coreHp > 0`) so outer 3x3 Core
 *   tiles never produce 1-tile false-positive power previews.
 * - Computes inbound links from `coreCenterCell` and any powered Relay Pylon within
 *   `srcDef.relayRangeTiles` (using optional `powerOverlay` to include staged blueprints).
 * - When hovering a Relay Pylon that will itself be powered, also computes outbound
 *   wake-up links to currently disconnected `requiresPower` buildings within
 *   `PYLON.relayRangeTiles`.
 */
export function evaluateBuildingPlacement(
  tiles: Uint8Array,
  buildings: Uint8Array,
  buildingPowerState: Uint8Array,
  width: number,
  height: number,
  coreTileX: number,
  coreTileY: number,
  coreHp: number,
  credits: number,
  config: SwarmSimConfig,
  tileX: number,
  tileY: number,
  buildingId: BuildingId,
  powerOverlay?: PlacementPowerOverlay,
): PlacementEvaluation {
  const def = getBuildingDef(buildingId);
  const cost = getBuildingBuildCost(config, def.id);
  const reason = validateBuildingPlacement(
    tiles,
    buildings,
    width,
    height,
    credits,
    config,
    tileX,
    tileY,
    buildingId,
  );
  const valid = reason === 'none';

  // Compute live power-link previews when tile is valid or only blocked by credits
  const canPreviewPower =
    def.requiresPower && (valid || reason === 'insufficient_credits');

  if (!canPreviewPower) {
    return {
      valid,
      reason,
      cost,
      willBePowered: !def.requiresPower,
      previewLinks: [],
    };
  }

  const hoverCell = tileY * width + tileX;
  let powerBuildings = powerOverlay?.buildings ?? buildings;
  let powerState = powerOverlay?.buildingPowerState ?? buildingPowerState;
  if (powerOverlay !== undefined) {
    const stagedAtHover = powerOverlay.buildings[hoverCell] ?? BUILDING_NONE;
    if (stagedAtHover !== BUILDING_NONE && getBuildingDef(stagedAtHover).relaysPower) {
      // Hovering over an existing staged Relay Pylon replaces it: recompute projected
      // power without hoverCell so downstream relays that depend solely on hoverCell
      // cannot feed phantom inbound links back into it.
      const withoutHover = new Uint8Array(powerOverlay.buildings);
      withoutHover[hoverCell] = BUILDING_NONE;
      const reprojected = computeProjectedPowerNetwork(
        withoutHover,
        width,
        height,
        coreTileX,
        coreTileY,
        coreHp,
      );
      powerBuildings = reprojected.buildings;
      powerState = reprojected.buildingPowerState;
    }
  }
  const previewLinks: PreviewPowerLink[] = [];
  const mapSize = width * height;
  const coreCenterCell =
    coreTileX >= 0 && coreTileX < width && coreTileY >= 0 && coreTileY < height
      ? coreTileY * width + coreTileX
      : -1;

  // 1. Check authoritative Core center power source (exact match to rebuildPowerNetwork)
  if (coreHp > 0 && coreCenterCell >= 0 && coreCenterCell < mapSize) {
    const coreDef = getBuildingDef(powerBuildings[coreCenterCell] ?? BUILDING_NONE);
    if (coreDef.isPowerSource && coreDef.relayRangeTiles > 0) {
      const rangeSq = coreDef.relayRangeTiles * coreDef.relayRangeTiles;
      const dx = tileX - coreTileX;
      const dy = tileY - coreTileY;
      if (dx * dx + dy * dy <= rangeSq) {
        previewLinks.push({
          fromX: coreTileX,
          fromY: coreTileY,
          toX: tileX,
          toY: tileY,
          direction: 'inbound',
        });
      }
    }
  }

  // 2. Scan powered non-source relays (Relay Pylons) for inbound power links
  if (coreHp > 0) {
    for (let cell = 0; cell < mapSize; cell++) {
      if (cell === coreCenterCell || cell === hoverCell) continue;
      const b = powerBuildings[cell] ?? BUILDING_NONE;
      if (b === BUILDING_NONE) continue;
      const srcDef = getBuildingDef(b);
      if (srcDef.isPowerSource || !srcDef.relaysPower || srcDef.relayRangeTiles <= 0) {
        continue;
      }
      if ((powerState[cell] ?? 0) !== POWER_STATE_POWERED) {
        continue;
      }

      const sx = cell % width;
      const sy = Math.trunc(cell / width);
      const dx = tileX - sx;
      const dy = tileY - sy;
      const rangeSq = srcDef.relayRangeTiles * srcDef.relayRangeTiles;
      if (dx * dx + dy * dy <= rangeSq) {
        previewLinks.push({
          fromX: sx,
          fromY: sy,
          toX: tileX,
          toY: tileY,
          direction: 'inbound',
        });
      }
    }
  }

  const willBePowered = previewLinks.length > 0;

  // 3. Outbound wake-up links when hovering a Relay Pylon that will itself be powered
  if (willBePowered && def.relaysPower && def.relayRangeTiles > 0) {
    const outRangeSq = def.relayRangeTiles * def.relayRangeTiles;
    for (let cell = 0; cell < mapSize; cell++) {
      if (cell === hoverCell) continue;
      const b = powerBuildings[cell] ?? BUILDING_NONE;
      if (b === BUILDING_NONE) continue;
      const dstDef = getBuildingDef(b);
      if (!dstDef.requiresPower) continue;
      if ((powerState[cell] ?? 0) === POWER_STATE_POWERED) continue;

      const tx = cell % width;
      const ty = Math.trunc(cell / width);
      const dx = tx - tileX;
      const dy = ty - tileY;
      if (dx * dx + dy * dy <= outRangeSq) {
        previewLinks.push({
          fromX: tileX,
          fromY: tileY,
          toX: tx,
          toY: ty,
          direction: 'outbound',
        });
      }
    }
  }

  return {
    valid,
    reason,
    cost,
    willBePowered,
    previewLinks,
  };
}

/**
 * Format a concise human-readable HUD badge message for an invalid or unpowered
 * building placement hover/click.
 */
export function formatPlacementFeedback(
  evaluation: PlacementEvaluation,
  buildingId: BuildingId,
): PlacementFeedbackDisplay {
  const def = getBuildingDef(buildingId);

  if (!evaluation.valid) {
    switch (evaluation.reason) {
      case 'needs_ore':
        return { tone: 'error', message: 'Needs Ore Vein' };
      case 'insufficient_credits':
        return { tone: 'error', message: `Need ${evaluation.cost} credits` };
      case 'cliff':
        return { tone: 'error', message: 'Blocked by Cliff' };
      case 'portal':
        return { tone: 'error', message: 'Spawn Portal — cannot build' };
      case 'occupied':
        return { tone: 'error', message: 'Tile Occupied' };
      case 'out_of_bounds':
        return { tone: 'error', message: 'Out of Bounds' };
      case 'none':
      default:
        return { tone: 'none', message: '' };
    }
  }

  if (def.requiresPower && !evaluation.willBePowered) {
    return {
      tone: 'warn',
      message: 'Out of Power Range — place Relay Pylon',
    };
  }

  return { tone: 'none', message: '' };
}
