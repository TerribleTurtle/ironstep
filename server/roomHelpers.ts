import type { SubsystemHashes } from '../src/engine/sim/types.ts';
import {
  HEX_TOKEN_RE,
  NET_TUNING,
  bytesToHex,
  isPlainRecord,
} from '../src/game/net/protocol.ts';
import type { RoomRole } from '../src/game/net/protocol.ts';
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

const UTF8_ENCODER = new TextEncoder();

export const ROOM_ERR_TAG_FULL = '[ROOM_FULL]' as const;
export const ROOM_ERR_TAG_NOT_INITIALIZED = '[ROOM_NOT_INITIALIZED]' as const;
export const ROOM_ERR_TAG_RATE_LIMITED = '[ROOM_RATE_LIMITED]' as const;
export const ROOM_ERR_TAG_CAPACITY_LIMITED = '[ROOM_CAPACITY_LIMITED]' as const;

export type RoomRpcErrorCode =
  | 'ROOM_FULL'
  | 'ROOM_NOT_INITIALIZED'
  | 'ROOM_RATE_LIMITED'
  | 'ROOM_CAPACITY_LIMITED'
  | 'BAD_REQUEST';

export interface ParsedRoomRpcError {
  readonly code: RoomRpcErrorCode;
  readonly status: 400 | 404 | 409 | 429 | 503;
  readonly message: string;
}

export function createRoomFullError(roomId: string, playerCount: number): Error {
  return new Error(
    `${ROOM_ERR_TAG_FULL} Room "${roomId}" is full (${playerCount}/${playerCount} player slots claimed)`,
  );
}

export function createRoomNotInitializedError(
  detail = 'RoomDO has not been initialized',
): Error {
  return new Error(`${ROOM_ERR_TAG_NOT_INITIALIZED} ${detail}`);
}

export function createRoomRateLimitedError(
  detail = 'Daily new-room limit reached for your network; you can still join existing rooms.',
): Error {
  return new Error(`${ROOM_ERR_TAG_RATE_LIMITED} ${detail}`);
}

export function createRoomCapacityLimitedError(
  detail = 'Server daily capacity reached for new rooms; active rooms and reconnects remain available.',
): Error {
  return new Error(`${ROOM_ERR_TAG_CAPACITY_LIMITED} ${detail}`);
}

/**
 * Decode DO RPC error prefix tags (`[ROOM_FULL]`, `[ROOM_NOT_INITIALIZED]`,
 * `[ROOM_RATE_LIMITED]`, `[ROOM_CAPACITY_LIMITED]`) across Cloudflare's
 * structured-clone RPC boundary and strip the internal tag prefix before
 * returning user-facing HTTP `{ error }` payloads.
 */
export function parseRoomRpcError(err: unknown): ParsedRoomRpcError {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.startsWith(ROOM_ERR_TAG_FULL)) {
    return {
      code: 'ROOM_FULL',
      status: 409,
      message: raw.slice(ROOM_ERR_TAG_FULL.length).trimStart(),
    };
  }
  if (raw.startsWith(ROOM_ERR_TAG_NOT_INITIALIZED)) {
    return {
      code: 'ROOM_NOT_INITIALIZED',
      status: 404,
      message: raw.slice(ROOM_ERR_TAG_NOT_INITIALIZED.length).trimStart(),
    };
  }
  if (raw.startsWith(ROOM_ERR_TAG_RATE_LIMITED)) {
    return {
      code: 'ROOM_RATE_LIMITED',
      status: 429,
      message: raw.slice(ROOM_ERR_TAG_RATE_LIMITED.length).trimStart(),
    };
  }
  if (raw.startsWith(ROOM_ERR_TAG_CAPACITY_LIMITED)) {
    return {
      code: 'ROOM_CAPACITY_LIMITED',
      status: 503,
      message: raw.slice(ROOM_ERR_TAG_CAPACITY_LIMITED.length).trimStart(),
    };
  }
  return {
    code: 'BAD_REQUEST',
    status: 400,
    message: raw,
  };
}

export const MAX_PENDING_COMMANDS_BLOB_BYTES =
  NET_TUNING.maxCommandPacketBytes - 16;

export function encodeBoundedPendingCommandsBlob(
  commands: readonly SwarmCommand[],
  config: SwarmSimConfig,
  maxBytes: number = MAX_PENDING_COMMANDS_BLOB_BYTES,
): Uint8Array {
  const blob = encodeTickCommands(commands, config);
  if (blob.byteLength > maxBytes) {
    throw new RangeError(
      `Pending tick commands (${blob.byteLength} B) exceed max byte budget (${maxBytes} B)`,
    );
  }
  return blob;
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

export function computeMajorityVotesRequired(connectedPlayers: number): number {
  return Math.floor(Math.max(1, connectedPlayers) / 2) + 1;
}

export function computePeerConsensusTarget(connectedPlayers: number): number {
  return Math.min(2, Math.max(1, connectedPlayers));
}

export function resolvePausedBySlot(paused: boolean, slot: number): number {
  return paused && slot >= 1 && slot <= MAX_PLAYER_COUNT ? slot : 0;
}

export function createSyntheticRootHashes(rootHash: number): SubsystemHashes {
  const h = rootHash >>> 0;
  return {
    units: h,
    buildings: h,
    economy: h,
    rng: h,
    flow: h,
    root: h,
  };
}

export interface SocketAttachment {
  readonly slot: number;
  readonly playerUid: string;
  readonly role: RoomRole;
}

export function parseSocketAttachment(raw: unknown): SocketAttachment | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const slot = raw['slot'];
  const playerUid = raw['playerUid'];
  const role = raw['role'];
  if (
    typeof slot !== 'number' ||
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot > MAX_PLAYER_COUNT ||
    typeof playerUid !== 'string' ||
    playerUid.length === 0 ||
    (role !== 'host' && role !== 'guest' && role !== 'spectator')
  ) {
    return null;
  }
  return { slot, playerUid, role };
}

export function isActivePlayerAttachment(
  attachment: SocketAttachment,
  playerCount: number,
): boolean {
  return (
    attachment.slot >= 1 &&
    attachment.slot <= playerCount &&
    attachment.role !== 'spectator'
  );
}

export function decodeStoredRole(raw: string): RoomRole {
  if (raw === 'host') return 'host';
  if (raw === 'guest') return 'guest';
  return 'spectator';
}

export function decodeStoredMatchStatus(raw: number): MatchStatus {
  if (raw === MATCH_STATUS_VICTORY) return MATCH_STATUS_VICTORY;
  if (raw === MATCH_STATUS_DEFEAT) return MATCH_STATUS_DEFEAT;
  return MATCH_STATUS_ACTIVE;
}

export function slotSetToMask(slots: ReadonlySet<number>): number {
  let mask = 0;
  for (const s of slots) {
    if (s >= 1 && s <= MAX_PLAYER_COUNT) {
      mask |= 1 << (s - 1);
    }
  }
  return mask;
}

export function maskToSlotSet(mask: number): Set<number> {
  const out = new Set<number>();
  for (let slot = 1; slot <= MAX_PLAYER_COUNT; slot++) {
    if ((mask & (1 << (slot - 1))) !== 0) {
      out.add(slot);
    }
  }
  return out;
}

export function encodeStoredPauseCode(pause: boolean | undefined): number {
  if (pause === undefined) return 2;
  return pause ? 1 : 0;
}

export function decodeStoredPauseCode(code: number): boolean | undefined {
  if (code === 1) return true;
  if (code === 0) return false;
  return undefined;
}

export function generateSessionTokenHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function generateSeedU32(): number {
  const words = new Uint32Array(1);
  crypto.getRandomValues(words);
  const candidate = (words[0] ?? 1337) >>> 0;
  return candidate !== 0 ? candidate : 1337;
}

export async function sha256TokenBytes(sessionToken: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    UTF8_ENCODER.encode(sessionToken.toLowerCase()),
  );
  return new Uint8Array(digest);
}

/**
 * Normalize client IPs for rate-limiting and daily quota buckets:
 * - IPv6 addresses are normalized to their canonical `/64` prefix so a host
 *   cannot rotate lower 64-bit interface IDs to bypass per-IP limits.
 * - IPv4-mapped IPv6 (`::ffff:a.b.c.d`) normalizes to `a.b.c.d`.
 */
export function normalizeClientIpForRateLimit(rawIp: string): string {
  let clean = rawIp.trim().toLowerCase();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }
  if (!clean.includes(':')) {
    return clean;
  }

  const ipv4MappedMatch = /^(?:::(?:ffff:)?|(?:0{1,4}:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(
    clean,
  );
  if (ipv4MappedMatch !== null && ipv4MappedMatch[1] !== undefined) {
    return ipv4MappedMatch[1];
  }

  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) {
    return clean;
  }
  const left =
    doubleColonParts[0] !== undefined && doubleColonParts[0].length > 0
      ? doubleColonParts[0].split(':')
      : [];
  const right =
    doubleColonParts.length === 2 &&
    doubleColonParts[1] !== undefined &&
    doubleColonParts[1].length > 0
      ? doubleColonParts[1].split(':')
      : [];

  let groups: string[];
  if (doubleColonParts.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return clean;
    }
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) {
      return clean;
    }
    groups = left;
  }

  const padded: string[] = [];
  for (let i = 0; i < 4; i++) {
    const g = groups[i];
    if (g === undefined || !/^[0-9a-f]{1,4}$/.test(g)) {
      return clean;
    }
    padded.push(g.padStart(4, '0'));
  }
  return `${padded[0]}:${padded[1]}:${padded[2]}:${padded[3]}::/64`;
}

/**
 * Hash a normalized client IP into a 32-char hex digest (128-bit prefix) so `QuotaDO`
 * tracks per-network daily room limits without storing raw IP PII in SQLite.
 */
export async function hashClientIp(clientIp: string): Promise<string> {
  const normalized = normalizeClientIpForRateLimit(clientIp);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    UTF8_ENCODER.encode(`pylonfall-ip:${normalized}`),
  );
  return bytesToHex(new Uint8Array(digest, 0, 16));
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  return crypto.subtle.timingSafeEqual(a, b);
}

export function extractBearerToken(authHeader: string | null): string | null {
  if (authHeader === null) return null;
  const trimmed = authHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = trimmed.slice(7).trim().toLowerCase();
  return HEX_TOKEN_RE.test(token) ? token : null;
}

export function isSendableCloseCode(code: number): boolean {
  return (
    code >= 1000 &&
    code < 5000 &&
    code !== 1004 &&
    code !== 1005 &&
    code !== 1006 &&
    code !== 1015
  );
}
