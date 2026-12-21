import { encodeTickCommands } from '../src/game/sim/codec.ts';
import {
  BUILDING_DEF_BY_ID,
  CMD_CLEAR_UNITS,
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  CMD_SPAWN_SWARM,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  MAX_PLAYER_COUNT,
  MIN_PLAYER_COUNT,
  PRESET_STANDARD,
  UNIT_KIND_COUNT,
  createCompetitiveConfig,
  getPresetConfig,
  isCommandAllowedInConfig,
  validateSwarmConfig,
} from '../src/game/sim/config.ts';
import type {
  MatchStatus,
  SwarmCommand,
  SwarmSimConfig,
} from '../src/game/sim/config.ts';
import {
  MAX_PENDING_COMMANDS_BLOB_BYTES,
  ROOM_ERR_TAG_CAPACITY_LIMITED,
  ROOM_ERR_TAG_FULL,
  ROOM_ERR_TAG_NOT_INITIALIZED,
  ROOM_ERR_TAG_RATE_LIMITED,
  computeMajorityVotesRequired,
  computePeerConsensusTarget,
  createRoomCapacityLimitedError,
  createRoomFullError,
  createRoomNotInitializedError,
  createRoomRateLimitedError,
  createSyntheticRootHashes,
  decodeStoredPauseCode,
  decodeStoredRole,
  encodeBoundedPendingCommandsBlob as encodeEngineBoundedPendingCommandsBlob,
  encodeStoredPauseCode,
  extractBearerToken,
  generateSeedU32,
  generateSessionTokenHex,
  hashClientIp as hashEngineClientIp,
  isActivePlayerAttachment,
  isSendableCloseCode,
  maskToSlotSet,
  normalizeClientIpForRateLimit,
  parseRoomRpcError,
  parseSocketAttachment,
  resolvePausedBySlot,
  sha256TokenBytes,
  slotSetToMask,
  timingSafeEqualBytes,
} from '@terribleturtles/ironstep/cloudflare';
import type {
  ParsedRoomRpcError,
  RoomRpcErrorCode,
  SocketAttachment,
} from '@terribleturtles/ironstep/cloudflare';

export {
  MAX_PENDING_COMMANDS_BLOB_BYTES,
  ROOM_ERR_TAG_CAPACITY_LIMITED,
  ROOM_ERR_TAG_FULL,
  ROOM_ERR_TAG_NOT_INITIALIZED,
  ROOM_ERR_TAG_RATE_LIMITED,
  computeMajorityVotesRequired,
  computePeerConsensusTarget,
  createRoomCapacityLimitedError,
  createRoomFullError,
  createRoomNotInitializedError,
  createRoomRateLimitedError,
  createSyntheticRootHashes,
  decodeStoredPauseCode,
  decodeStoredRole,
  encodeStoredPauseCode,
  extractBearerToken,
  generateSeedU32,
  generateSessionTokenHex,
  isActivePlayerAttachment,
  isSendableCloseCode,
  maskToSlotSet,
  normalizeClientIpForRateLimit,
  parseRoomRpcError,
  parseSocketAttachment,
  resolvePausedBySlot,
  sha256TokenBytes,
  slotSetToMask,
  timingSafeEqualBytes,
};
export type { ParsedRoomRpcError, RoomRpcErrorCode, SocketAttachment };

export const PYLON_IP_HASH_SALT_PREFIX = 'pylonfall-ip:' as const;

export function hashClientIp(clientIp: string): Promise<string> {
  return hashEngineClientIp(clientIp, PYLON_IP_HASH_SALT_PREFIX);
}

export function encodeBoundedPendingCommandsBlob(
  commands: readonly SwarmCommand[],
  config: SwarmSimConfig,
  maxBytes: number = MAX_PENDING_COMMANDS_BLOB_BYTES,
): Uint8Array {
  return encodeEngineBoundedPendingCommandsBlob(
    commands,
    config,
    (cmds, cfg) => encodeTickCommands(cmds, cfg),
    maxBytes,
  );
}

export function assertValidIngressCommand(
  config: SwarmSimConfig,
  cmd: SwarmCommand,
): void {
  if (!isCommandAllowedInConfig(config, cmd)) {
    throw new RangeError(
      `Command kind ${cmd.kind} disallowed for slot ${cmd.playerId}`,
    );
  }
  switch (cmd.kind) {
    case CMD_PLACE_BUILDING: {
      if (
        cmd.tileX < 0 ||
        cmd.tileX >= config.width ||
        cmd.tileY < 0 ||
        cmd.tileY >= config.height
      ) {
        throw new RangeError(
          `Place command tile (${cmd.tileX}, ${cmd.tileY}) out of map bounds (${config.width}x${config.height})`,
        );
      }
      const buildingDef = BUILDING_DEF_BY_ID[cmd.arg0];
      if (buildingDef === undefined || !buildingDef.placeable) {
        throw new RangeError(`Invalid placeable buildingId: ${cmd.arg0}`);
      }
      if (cmd.arg1 !== 0) {
        throw new RangeError(`Unexpected place command arg1: ${cmd.arg1}`);
      }
      return;
    }
    case CMD_REMOVE_BUILDING: {
      if (
        cmd.tileX < 0 ||
        cmd.tileX >= config.width ||
        cmd.tileY < 0 ||
        cmd.tileY >= config.height
      ) {
        throw new RangeError(
          `Remove command tile (${cmd.tileX}, ${cmd.tileY}) out of map bounds (${config.width}x${config.height})`,
        );
      }
      if (cmd.arg0 !== 0 || cmd.arg1 !== 0) {
        throw new RangeError(
          `Unexpected remove command args (${cmd.arg0}, ${cmd.arg1})`,
        );
      }
      return;
    }
    case CMD_SPAWN_SWARM: {
      const inBounds =
        cmd.tileX >= 0 &&
        cmd.tileX < config.width &&
        cmd.tileY >= 0 &&
        cmd.tileY < config.height;
      const perimeterSpawn = cmd.tileX === -1 && cmd.tileY === -1;
      if (!inBounds && !perimeterSpawn) {
        throw new RangeError(
          `Spawn command tile (${cmd.tileX}, ${cmd.tileY}) out of map bounds`,
        );
      }
      if (cmd.arg0 < 1 || cmd.arg0 > config.maxUnits) {
        throw new RangeError(`Invalid spawn count: ${cmd.arg0}`);
      }
      if (cmd.arg1 < 0 || cmd.arg1 >= UNIT_KIND_COUNT) {
        throw new RangeError(`Invalid spawn unitKind: ${cmd.arg1}`);
      }
      return;
    }
    case CMD_CLEAR_UNITS: {
      if (
        cmd.tileX !== -1 ||
        cmd.tileY !== -1 ||
        cmd.arg0 !== 0 ||
        cmd.arg1 !== 0
      ) {
        throw new RangeError('Unexpected clearUnits command arguments');
      }
      return;
    }
    default:
      throw new RangeError(`Unknown command kind: ${cmd.kind}`);
  }
}

export interface BuildRoomConfigOptions {
  readonly presetId?: number;
  readonly mapLayoutId?: number;
  readonly playerCount?: number;
  readonly rulesFlags?: number;
}

export function buildRoomSimConfig(
  options: BuildRoomConfigOptions = {},
): SwarmSimConfig {
  const basePreset = getPresetConfig(options.presetId ?? PRESET_STANDARD);
  let baseWithLayout: SwarmSimConfig = basePreset;
  if (options.mapLayoutId !== undefined) {
    if (
      options.mapLayoutId !== MAP_LAYOUT_CANYON &&
      options.mapLayoutId !== MAP_LAYOUT_OPEN
    ) {
      throw new RangeError(`Invalid mapLayoutId: ${options.mapLayoutId}`);
    }
    if (options.mapLayoutId !== basePreset.mapLayoutId) {
      baseWithLayout = Object.freeze({
        ...basePreset,
        mapLayoutId: options.mapLayoutId,
      });
    }
  }
  const clampedPlayers = Math.max(
    MIN_PLAYER_COUNT,
    Math.min(MAX_PLAYER_COUNT, options.playerCount ?? 2),
  );
  let config = createCompetitiveConfig(baseWithLayout, clampedPlayers);
  if (options.rulesFlags !== undefined && options.rulesFlags !== config.rulesFlags) {
    config = Object.freeze({
      ...config,
      rulesFlags: options.rulesFlags,
    });
  }
  validateSwarmConfig(config);
  return config;
}

export function decodeStoredMatchStatus(raw: number): MatchStatus {
  if (raw === MATCH_STATUS_VICTORY) return MATCH_STATUS_VICTORY;
  if (raw === MATCH_STATUS_DEFEAT) return MATCH_STATUS_DEFEAT;
  return MATCH_STATUS_ACTIVE;
}
