import type { BaseSimConfig } from '../sim/types.ts';
import {
  RoomLobbyController as CoreRoomLobbyController,
} from '../room/roomLobbyController.ts';
import type {
  RoomLobbyControllerDeps as CoreRoomLobbyControllerDeps,
} from '../room/roomLobbyController.ts';

export type RoomLobbyControllerDeps<
  TConfig extends BaseSimConfig,
  TTimer = ReturnType<typeof setTimeout>,
> = CoreRoomLobbyControllerDeps<TConfig, WebSocket, TTimer>;

export class RoomLobbyController<
  TConfig extends BaseSimConfig,
  TTimer = ReturnType<typeof setTimeout>,
> extends CoreRoomLobbyController<TConfig, WebSocket, TTimer> {}
