import { BUILDING_WALL, getBuildingBuildCost } from '../sim/config.ts';
import type { PlaceableBuildingId, SwarmSimConfig } from '../sim/config.ts';
import type { BlueprintToolMode, PendingBlueprint } from './overlayTypes.ts';

export function computeReservedBlueprintCredits(
  blueprints: readonly PendingBlueprint[],
  config: SwarmSimConfig,
): number {
  let total = 0;
  for (let i = 0; i < blueprints.length; i++) {
    const bp = blueprints[i];
    if (bp !== undefined && bp.paused && bp.tool === 'place') {
      total += getBuildingBuildCost(config, bp.buildingId);
    }
  }
  return total;
}

export interface LocalPausedBlueprintAction {
  readonly tool: BlueprintToolMode;
  readonly tileX: number;
  readonly tileY: number;
  readonly buildingId: PlaceableBuildingId;
  readonly playerId: number;
  readonly plannerName: string;
  readonly currentTick: number;
  readonly canQueueRemove: boolean;
}

export function applyLocalPausedBlueprint(
  blueprints: readonly PendingBlueprint[],
  action: LocalPausedBlueprintAction,
): { readonly blueprints: readonly PendingBlueprint[]; readonly changed: boolean } {
  if (action.tool === 'remove') {
    const existingPlaceIdx = blueprints.findIndex(
      (bp) =>
        bp.tool === 'place' &&
        bp.tileX === action.tileX &&
        bp.tileY === action.tileY,
    );
    if (existingPlaceIdx !== -1) {
      // Same-tile cancel-on-undo while paused: remove the staged build with 0% credit burn
      const next = blueprints.slice();
      next.splice(existingPlaceIdx, 1);
      return { blueprints: next, changed: true };
    }
    if (!action.canQueueRemove) {
      return { blueprints, changed: false };
    }
    const existingRemoveIdx = blueprints.findIndex(
      (bp) =>
        bp.tool === 'remove' &&
        bp.tileX === action.tileX &&
        bp.tileY === action.tileY,
    );
    if (existingRemoveIdx !== -1) {
      return { blueprints, changed: false };
    }
    return {
      blueprints: [
        ...blueprints,
        {
          tileX: action.tileX,
          tileY: action.tileY,
          tool: 'remove',
          buildingId: BUILDING_WALL,
          playerId: action.playerId,
          plannerName: action.plannerName,
          paused: true,
          createdTick: action.currentTick,
          expiresAtTick: action.currentTick + 1,
        },
      ],
      changed: true,
    };
  }

  const existingPlaceIdx = blueprints.findIndex(
    (bp) =>
      bp.tool === 'place' &&
      bp.tileX === action.tileX &&
      bp.tileY === action.tileY,
  );
  if (existingPlaceIdx !== -1) {
    const existing = blueprints[existingPlaceIdx];
    if (existing !== undefined && existing.buildingId === action.buildingId) {
      return { blueprints, changed: false };
    }
    const next = blueprints.slice();
    next.splice(existingPlaceIdx, 1);
    next.push({
      tileX: action.tileX,
      tileY: action.tileY,
      tool: 'place',
      buildingId: action.buildingId,
      playerId: action.playerId,
      plannerName: action.plannerName,
      paused: true,
      createdTick: action.currentTick,
      expiresAtTick: action.currentTick + 1,
    });
    return { blueprints: next, changed: true };
  }

  return {
    blueprints: [
      ...blueprints,
      {
        tileX: action.tileX,
        tileY: action.tileY,
        tool: 'place',
        buildingId: action.buildingId,
        playerId: action.playerId,
        plannerName: action.plannerName,
        paused: true,
        createdTick: action.currentTick,
        expiresAtTick: action.currentTick + 1,
      },
    ],
    changed: true,
  };
}
