import type { PlaceableBuildingId } from '../sim/config.ts';
import type { PeerCursorTool } from './protocolTypes.ts';

export type BlueprintToolMode = 'place' | 'remove';

export interface PendingBlueprint {
  readonly tileX: number;
  readonly tileY: number;
  readonly tool: BlueprintToolMode;
  readonly buildingId: PlaceableBuildingId;
  readonly playerId: number;
  readonly plannerName: string;
  readonly paused: boolean;
  readonly createdTick: number;
  readonly expiresAtTick: number;
}

export interface TeammateCursorState {
  readonly slot: number;
  readonly displayName: string;
  readonly tool: PeerCursorTool;
  readonly buildingId: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly updatedAtMs: number;
}

export interface PlacementFlashEvent {
  readonly tileX: number;
  readonly tileY: number;
  readonly playerId: number;
  readonly buildingId: PlaceableBuildingId;
}
