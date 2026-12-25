import {
  HEX_TOKEN_RE,
  MAX_SUPPORTED_PLAYERS,
  NET_TUNING,
  bytesToHex,
} from '../protocol/index.ts';
import type { RoomRole } from '../protocol/index.ts';
import type { BaseSimCommand, StateDigest } from '../sim/types.ts';

const UTF8_ENCODER = new TextEncoder();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const DEFAULT_IP_HASH_SALT_PREFIX = 'lockstep-ip:' as const;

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
 * Decode room RPC error prefix tags across host boundaries and strip the internal
 * tag prefix before returning user-facing HTTP `{ error }` payloads.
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

/**
 * Canonicalize concurrent same-tick commands by `(tick, playerId, perPlayerSeq)`,
 * preserving per-player FIFO arrival order (and an optional chronological paused-merge prefix)
 * and stamping dense wire `seq = 0..N-1`.
 */
export function canonicalizeTickCommandsByPlayer<TCmd extends BaseSimCommand>(
  commands: readonly TCmd[],
  targetTick: number,
  preservePrefixCount = 0,
): TCmd[] {
  if (commands.length === 0) {
    return [];
  }
  const uTick = targetTick >>> 0;
  const clampedPrefix = Math.max(
    0,
    Math.min(commands.length, Math.trunc(preservePrefixCount)),
  );
  const prefix = clampedPrefix > 0 ? commands.slice(0, clampedPrefix) : [];
  const tail = commands.slice(clampedPrefix);
  tail.sort((a, b) => {
    const ap = a.playerId >>> 0;
    const bp = b.playerId >>> 0;
    return ap < bp ? -1 : ap > bp ? 1 : 0;
  });
  const combined = clampedPrefix > 0 ? [...prefix, ...tail] : tail;
  return combined.map((cmd, idx) => ({
    ...cmd,
    tick: uTick,
    seq: idx >>> 0,
  }));
}

export function encodeBoundedPendingCommandsBlob<
  TConfig,
  TCmd extends BaseSimCommand,
>(
  commands: readonly TCmd[],
  config: TConfig,
  encodeTickCommands: (cmds: readonly TCmd[], cfg: TConfig) => Uint8Array,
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

export function computeMajorityVotesRequired(connectedPlayers: number): number {
  return Math.floor(Math.max(1, connectedPlayers) / 2) + 1;
}

export function computePeerConsensusTarget(connectedPlayers: number): number {
  return Math.min(2, Math.max(1, connectedPlayers));
}

export function resolvePausedBySlot(
  paused: boolean,
  slot: number,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): number {
  return paused && slot >= 1 && slot <= maxPlayers ? slot : 0;
}

export function createSyntheticRootHashes(rootHash: number): StateDigest {
  const h = rootHash >>> 0;
  return {
    root: h,
    slots: [h, h, h, h, h],
  };
}

export interface SocketAttachment {
  readonly slot: number;
  readonly playerUid: string;
  readonly role: RoomRole;
}

export function parseSocketAttachment(
  raw: unknown,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): SocketAttachment | null {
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
    slot > maxPlayers ||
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

export function slotSetToMask(
  slots: ReadonlySet<number>,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): number {
  let mask = 0;
  for (const s of slots) {
    if (s >= 1 && s <= maxPlayers) {
      mask |= 1 << (s - 1);
    }
  }
  return mask;
}

export function maskToSlotSet(
  mask: number,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): Set<number> {
  const out = new Set<number>();
  for (let slot = 1; slot <= maxPlayers; slot++) {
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
 * Normalize client IPs for rate-limiting and daily quota buckets (IPv6 `/64` prefix,
 * IPv4-mapped IPv6 `::ffff:a.b.c.d` -> `a.b.c.d`).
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
 * Hash a normalized client IP into a 32-char hex digest (128-bit prefix) using a
 * parameterized per-app `saltPrefix` so quota storage never persists raw IP PII.
 */
export async function hashClientIp(
  clientIp: string,
  saltPrefix: string = DEFAULT_IP_HASH_SALT_PREFIX,
): Promise<string> {
  const normalized = normalizeClientIpForRateLimit(clientIp);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    UTF8_ENCODER.encode(`${saltPrefix}${normalized}`),
  );
  return bytesToHex(new Uint8Array(digest, 0, 16));
}

/**
 * Runtime-agnostic constant-time byte-slice comparison (works identically across
 * Cloudflare Workers, Node.js, Bun, Deno, and browsers without non-standard WebCrypto extensions).
 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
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

/**
 * Exact comma-separated RFC 6455 `Sec-WebSocket-Protocol` token match so substring
 * subprotocols (e.g. `super-game.v1-beta`) never falsely select `game.v1`.
 */
export function hasWsSubprotocol(
  protocolHeader: string | null | undefined,
  expectedSubprotocol: string,
): boolean {
  if (
    protocolHeader === null ||
    protocolHeader === undefined ||
    expectedSubprotocol.length === 0
  ) {
    return false;
  }
  const parts = protocolHeader.split(',');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]?.trim() === expectedSubprotocol) {
      return true;
    }
  }
  return false;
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
