import { compareCommands } from '../../engine/sim/timeline.ts';
import {
  CMD_CLEAR_UNITS,
  CMD_PLACE_BUILDING,
  CMD_REMOVE_BUILDING,
  CMD_SPAWN_SWARM,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MAX_PLAYER_COUNT,
  SIM_VERSION,
  SYSTEM_PLAYER_ID,
  isCommandAllowedInConfig,
  validateSwarmConfig,
} from './config.ts';
import type { MapLayoutId, SwarmCommand, SwarmSimConfig } from './config.ts';

/** Canonical binary byte size of a serialized 25-field little-endian SwarmSimConfig block. */
export const SWARM_CONFIG_BYTE_LENGTH = 100 as const;

export const MAX_VARINT_U32_BYTES = 5 as const;
export const MAX_COMMANDS_PER_TICK = 4096 as const;
export const MAX_REPLAY_TICK_GROUPS = 262144 as const;
export const MAX_REPLAY_TOTAL_COMMANDS = 262144 as const;

/** Binary replay magic "SWMR" (Swarm Replay) in little-endian u32. */
export const SWMR_MAGIC = 0x524d5753 as const;
export const SWMR_FORMAT_VERSION = 1 as const;
export const SWMR_MAX_SIM_VERSION_BYTES = 64 as const;
export const MAX_SWMR_FINAL_TICK = 262144 as const;
export const MAX_SWMR_REPLAY_BYTES = 524288 as const;

const SWMR_FIXED_PREFIX_BYTES = 8 as const; // magic(4) + formatVersion(2) + versionByteLen(2)
const SWMR_FIXED_TRAILER_HEADER_BYTES =
  4 + SWARM_CONFIG_BYTE_LENGTH + 12; // seed(4) + config(100) + branchId(4) + finalTick(4) + claimedRootHash(4)

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface SwmrReplayHeader {
  readonly magic: number;
  readonly formatVersion: number;
  readonly simVersion: string;
  readonly headerByteLength: number;
  readonly seed: number;
  readonly config: SwarmSimConfig;
  readonly branchId: number;
  readonly finalTick: number;
  readonly claimedRootHash: number;
}

export interface SwmrReplay extends SwmrReplayHeader {
  readonly commands: readonly SwarmCommand[];
}

export interface EncodeSwmrReplayInput {
  readonly simVersion?: string;
  readonly seed: number;
  readonly config: SwarmSimConfig;
  readonly branchId?: number;
  readonly finalTick: number;
  readonly claimedRootHash: number;
  readonly commands: readonly SwarmCommand[];
}

const CTRL_KIND_MASK = 0x07 as const;
const CTRL_HAS_COORDS = 0x08 as const;
const CTRL_HAS_ARG0 = 0x10 as const;
const CTRL_HAS_ARG1 = 0x20 as const;
const CTRL_RESERVED_MASK = 0xc0 as const;

const MIN_I32 = -0x80000000 as const;
const MAX_I32 = 0x7fffffff as const;
const MAX_U32 = 0xffffffff as const;

export interface SwarmCommandPacket {
  readonly branchId: number;
  readonly tick: number;
  readonly commands: readonly SwarmCommand[];
}

export interface VarintDecodeResult {
  readonly value: number;
  readonly nextOffset: number;
}

class ByteWriter {
  private buf: Uint8Array;
  private length = 0;

  public constructor(initialCapacity = 64) {
    this.buf = new Uint8Array(initialCapacity > 16 ? initialCapacity : 16);
  }

  public writeByte(byte: number): void {
    if (this.length >= this.buf.byteLength) {
      const next = new Uint8Array(this.buf.byteLength * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.length] = byte & 0xff;
    this.length++;
  }

  public writeVarintU32(value: number): void {
    assertU32(value, 'u32 varint');
    let v = value >>> 0;
    while (v >= 0x80) {
      this.writeByte((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    this.writeByte(v);
  }

  public writeZigZagI32(value: number): void {
    this.writeVarintU32(zigzagEncodeI32(value));
  }

  public toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

class ByteReader {
  private readonly bytes: Uint8Array;
  public offset: number;

  public constructor(bytes: Uint8Array, initialOffset = 0) {
    this.bytes = bytes;
    this.offset = initialOffset;
  }

  public remaining(): number {
    return this.bytes.byteLength - this.offset;
  }

  public readByte(): number {
    if (this.offset >= this.bytes.byteLength) {
      throw new RangeError('Unexpected end of binary command stream');
    }
    const b = this.bytes[this.offset] ?? 0;
    this.offset++;
    return b;
  }

  public readVarintU32(): number {
    const res = decodeVarintU32(this.bytes, this.offset);
    this.offset = res.nextOffset;
    return res.value;
  }

  public readZigZagI32(): number {
    return zigzagDecodeI32(this.readVarintU32());
  }
}

function assertU32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw new RangeError(`Invalid ${label}: ${value} (expected integer in 0..${MAX_U32})`);
  }
}

function assertI32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < MIN_I32 || value > MAX_I32) {
    throw new RangeError(
      `Invalid ${label}: ${value} (expected integer in ${MIN_I32}..${MAX_I32})`,
    );
  }
}

function isKnownCommandKind(kind: number): boolean {
  return (
    kind === CMD_PLACE_BUILDING ||
    kind === CMD_REMOVE_BUILDING ||
    kind === CMD_SPAWN_SWARM ||
    kind === CMD_CLEAR_UNITS
  );
}

function assertValidCommand(cmd: SwarmCommand, config?: SwarmSimConfig): void {
  assertU32(cmd.tick, 'command.tick');
  assertU32(cmd.seq, 'command.seq');
  if (
    !Number.isInteger(cmd.playerId) ||
    cmd.playerId < SYSTEM_PLAYER_ID ||
    cmd.playerId > MAX_PLAYER_COUNT
  ) {
    throw new RangeError(`Invalid command.playerId: ${cmd.playerId}`);
  }
  if (!isKnownCommandKind(cmd.kind)) {
    throw new RangeError(`Invalid command.kind: ${cmd.kind}`);
  }
  assertI32(cmd.tileX, 'command.tileX');
  assertI32(cmd.tileY, 'command.tileY');
  assertI32(cmd.arg0, 'command.arg0');
  assertI32(cmd.arg1, 'command.arg1');

  if (config !== undefined && !isCommandAllowedInConfig(config, cmd)) {
    throw new RangeError(
      `Command kind ${cmd.kind} (playerId=${cmd.playerId}) is disallowed by rulesFlags=0x${(config.rulesFlags >>> 0).toString(16)}`,
    );
  }
}

function decodeMapLayoutIdChecked(raw: number): MapLayoutId {
  if (raw === MAP_LAYOUT_CANYON) return MAP_LAYOUT_CANYON;
  if (raw === MAP_LAYOUT_OPEN) return MAP_LAYOUT_OPEN;
  throw new RangeError(`Invalid binary SwarmSimConfig mapLayoutId: ${raw}`);
}

function decodeBoolFlagChecked(raw: number, label: string): boolean {
  if (raw === 0) return false;
  if (raw === 1) return true;
  throw new RangeError(`Invalid binary SwarmSimConfig ${label}: ${raw} (expected 0 or 1)`);
}

export function sortCommandsIfNeeded(commands: readonly SwarmCommand[]): readonly SwarmCommand[] {
  for (let i = 1; i < commands.length; i++) {
    const prev = commands[i - 1];
    const curr = commands[i];
    if (prev !== undefined && curr !== undefined && compareCommands(prev, curr) > 0) {
      return commands.slice().sort(compareCommands);
    }
  }
  return commands;
}

/**
 * Serialize all 25 `SwarmSimConfig` fields into a canonical 100-byte little-endian block.
 */
export function writeSwarmConfigLE(
  config: SwarmSimConfig,
  target?: Uint8Array,
  byteOffset = 0,
): Uint8Array {
  validateSwarmConfig(config);

  const out = target ?? new Uint8Array(SWARM_CONFIG_BYTE_LENGTH);
  if (
    !Number.isInteger(byteOffset) ||
    byteOffset < 0 ||
    byteOffset + SWARM_CONFIG_BYTE_LENGTH > out.byteLength
  ) {
    throw new RangeError(
      `writeSwarmConfigLE target buffer too small at offset ${byteOffset} (need ${SWARM_CONFIG_BYTE_LENGTH} bytes, have ${out.byteLength})`,
    );
  }

  const view = new DataView(out.buffer, out.byteOffset + byteOffset, SWARM_CONFIG_BYTE_LENGTH);
  let off = 0;
  const writeI32 = (val: number): void => {
    view.setInt32(off, val | 0, true);
    off += 4;
  };
  const writeU32 = (val: number): void => {
    view.setUint32(off, val >>> 0, true);
    off += 4;
  };

  writeI32(config.width);
  writeI32(config.height);
  writeI32(config.maxUnits);
  writeI32(config.presetId);
  writeI32(config.coreHalfExtent);
  writeI32(config.startingCredits);
  writeI32(config.wallBuildCost);
  writeI32(config.wallRefundCredits);
  writeI32(config.wallMaxHp);
  writeI32(config.coreMaxHp);
  writeI32(config.passiveIncomePerSec);
  writeI32(config.unitSpeedQ10);
  writeI32(config.unitMaxHp);
  writeI32(config.unitAttackDamage);
  writeI32(config.unitAttackCooldownTicks);
  writeI32(config.steeringKeepQ10);
  writeI32(config.separationRadiusQ10);
  writeI32(config.separationWeightQ10);
  writeI32(config.separationMaxNeighbors);
  writeI32(config.unitCollisionRadiusQ10);
  writeI32(config.initialSwarmCount);
  writeU32(config.waveDirectorEnabled ? 1 : 0);
  writeI32(config.mapLayoutId);
  writeU32(config.rulesFlags);
  writeI32(config.playerCount);

  return out;
}

/**
 * Decode and validate a canonical 100-byte little-endian `SwarmSimConfig` block.
 */
export function readSwarmConfigLE(bytes: Uint8Array, byteOffset = 0): SwarmSimConfig {
  if (
    !Number.isInteger(byteOffset) ||
    byteOffset < 0 ||
    byteOffset + SWARM_CONFIG_BYTE_LENGTH > bytes.byteLength
  ) {
    throw new RangeError(
      `readSwarmConfigLE truncated buffer at offset ${byteOffset} (need ${SWARM_CONFIG_BYTE_LENGTH} bytes, have ${bytes.byteLength})`,
    );
  }

  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset + byteOffset,
    SWARM_CONFIG_BYTE_LENGTH,
  );
  let off = 0;
  const readI32 = (): number => {
    const val = view.getInt32(off, true);
    off += 4;
    return val;
  };
  const readU32 = (): number => {
    const val = view.getUint32(off, true);
    off += 4;
    return val;
  };

  const config: SwarmSimConfig = Object.freeze({
    width: readI32(),
    height: readI32(),
    maxUnits: readI32(),
    presetId: readI32(),
    coreHalfExtent: readI32(),
    startingCredits: readI32(),
    wallBuildCost: readI32(),
    wallRefundCredits: readI32(),
    wallMaxHp: readI32(),
    coreMaxHp: readI32(),
    passiveIncomePerSec: readI32(),
    unitSpeedQ10: readI32(),
    unitMaxHp: readI32(),
    unitAttackDamage: readI32(),
    unitAttackCooldownTicks: readI32(),
    steeringKeepQ10: readI32(),
    separationRadiusQ10: readI32(),
    separationWeightQ10: readI32(),
    separationMaxNeighbors: readI32(),
    unitCollisionRadiusQ10: readI32(),
    initialSwarmCount: readI32(),
    waveDirectorEnabled: decodeBoolFlagChecked(readU32(), 'waveDirectorEnabled'),
    mapLayoutId: decodeMapLayoutIdChecked(readI32()),
    rulesFlags: readU32(),
    playerCount: readI32(),
  });

  validateSwarmConfig(config);
  return config;
}

/** Exact structural equality across all 25 `SwarmSimConfig` fields. */
export function swarmConfigsEqual(a: SwarmSimConfig, b: SwarmSimConfig): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.maxUnits === b.maxUnits &&
    a.presetId === b.presetId &&
    a.coreHalfExtent === b.coreHalfExtent &&
    a.startingCredits === b.startingCredits &&
    a.wallBuildCost === b.wallBuildCost &&
    a.wallRefundCredits === b.wallRefundCredits &&
    a.wallMaxHp === b.wallMaxHp &&
    a.coreMaxHp === b.coreMaxHp &&
    a.passiveIncomePerSec === b.passiveIncomePerSec &&
    a.unitSpeedQ10 === b.unitSpeedQ10 &&
    a.unitMaxHp === b.unitMaxHp &&
    a.unitAttackDamage === b.unitAttackDamage &&
    a.unitAttackCooldownTicks === b.unitAttackCooldownTicks &&
    a.steeringKeepQ10 === b.steeringKeepQ10 &&
    a.separationRadiusQ10 === b.separationRadiusQ10 &&
    a.separationWeightQ10 === b.separationWeightQ10 &&
    a.separationMaxNeighbors === b.separationMaxNeighbors &&
    a.unitCollisionRadiusQ10 === b.unitCollisionRadiusQ10 &&
    a.initialSwarmCount === b.initialSwarmCount &&
    a.waveDirectorEnabled === b.waveDirectorEnabled &&
    a.mapLayoutId === b.mapLayoutId &&
    a.rulesFlags === b.rulesFlags &&
    a.playerCount === b.playerCount
  );
}

/** Map signed 32-bit integer `[-2^31 .. 2^31 - 1]` to unsigned 32-bit ZigZag integer. */
export function zigzagEncodeI32(value: number): number {
  assertI32(value, 'ZigZag i32');
  return ((value << 1) ^ (value >> 31)) >>> 0;
}

/** Map unsigned 32-bit ZigZag integer back to signed 32-bit integer `[-2^31 .. 2^31 - 1]`. */
export function zigzagDecodeI32(encoded: number): number {
  assertU32(encoded, 'ZigZag u32');
  const u = encoded >>> 0;
  return ((u >>> 1) ^ -(u & 1)) | 0;
}

/** Encode a single unsigned 32-bit integer as a 1..5 byte LEB128 varint. */
export function encodeVarintU32(value: number): Uint8Array {
  const writer = new ByteWriter(MAX_VARINT_U32_BYTES);
  writer.writeVarintU32(value);
  return writer.toUint8Array();
}

/**
 * Decode a single unsigned 32-bit LEB128 varint at `offset`, enforcing a strict 5-byte
 * bound and rejecting 5th-byte upper-bit overflows (`byte > 0x0f`, i.e. `>= 2^32`).
 */
export function decodeVarintU32(bytes: Uint8Array, offset = 0): VarintDecodeResult {
  if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.byteLength) {
    throw new RangeError(
      `decodeVarintU32 out-of-bounds offset ${offset} (length=${bytes.byteLength})`,
    );
  }

  let result = 0;
  let cursor = offset;

  for (let byteIdx = 0; byteIdx < MAX_VARINT_U32_BYTES; byteIdx++) {
    if (cursor >= bytes.byteLength) {
      throw new RangeError('decodeVarintU32 truncated varint');
    }
    const byte = bytes[cursor] ?? 0;
    cursor++;

    if (byteIdx === MAX_VARINT_U32_BYTES - 1 && byte > 0x0f) {
      throw new RangeError(
        `decodeVarintU32 5-byte u32 overflow (5th byte 0x${byte.toString(16)} > 0x0f)`,
      );
    }

    const shift = byteIdx * 7;
    result = (result | ((byte & 0x7f) << shift)) >>> 0;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: cursor };
    }
  }

  throw new RangeError('decodeVarintU32 exceeded 5-byte u32 varint limit');
}

function writeTickCommandBlock(
  writer: ByteWriter,
  orderedCommands: readonly SwarmCommand[],
  expectedTick: number | null,
  config?: SwarmSimConfig,
): void {
  if (orderedCommands.length > MAX_COMMANDS_PER_TICK) {
    throw new RangeError(
      `Tick command count (${orderedCommands.length}) exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
    );
  }

  writer.writeVarintU32(orderedCommands.length);
  let prevSeq = 0;

  for (let i = 0; i < orderedCommands.length; i++) {
    const cmd = orderedCommands[i];
    if (cmd === undefined) {
      throw new RangeError(`Undefined command at index ${i}`);
    }
    assertValidCommand(cmd, config);
    if (expectedTick !== null && cmd.tick !== 0 && cmd.tick !== expectedTick) {
      throw new RangeError(
        `Command tick (${cmd.tick}) does not match expected packet/group tick (${expectedTick})`,
      );
    }

    const seq = cmd.seq >>> 0;
    if (seq < prevSeq) {
      throw new RangeError(`Non-monotonic command seq (${seq} < ${prevSeq})`);
    }
    const seqDelta = seq - prevSeq;
    prevSeq = seq;

    const hasCoords = cmd.tileX !== -1 || cmd.tileY !== -1;
    const hasArg0 = cmd.arg0 !== 0;
    const hasArg1 = cmd.arg1 !== 0;
    const ctrl =
      (cmd.kind & CTRL_KIND_MASK) |
      (hasCoords ? CTRL_HAS_COORDS : 0) |
      (hasArg0 ? CTRL_HAS_ARG0 : 0) |
      (hasArg1 ? CTRL_HAS_ARG1 : 0);

    writer.writeByte(ctrl);
    writer.writeVarintU32(cmd.playerId);
    writer.writeVarintU32(seqDelta);
    if (hasCoords) {
      writer.writeZigZagI32(cmd.tileX);
      writer.writeZigZagI32(cmd.tileY);
    }
    if (hasArg0) {
      writer.writeZigZagI32(cmd.arg0);
    }
    if (hasArg1) {
      writer.writeZigZagI32(cmd.arg1);
    }
  }
}

function readTickCommandBlock(
  reader: ByteReader,
  tick: number,
  config?: SwarmSimConfig,
): SwarmCommand[] {
  assertU32(tick, 'tick');
  const count = reader.readVarintU32();
  if (count > MAX_COMMANDS_PER_TICK) {
    throw new RangeError(
      `Decoded tick command count (${count}) exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
    );
  }
  // Every encoded command uses at least 3 bytes: ctrl(1) + playerId(>=1) + seqDelta(>=1)
  if (count * 3 > reader.remaining()) {
    throw new RangeError(
      `Truncated tick command block: count=${count} requires at least ${count * 3} bytes, have ${reader.remaining()}`,
    );
  }

  const out: SwarmCommand[] = [];
  let prevSeq = 0;
  let prevPlayerId = 0;

  for (let i = 0; i < count; i++) {
    const ctrl = reader.readByte();
    if ((ctrl & CTRL_RESERVED_MASK) !== 0) {
      throw new RangeError(`Non-zero reserved bits in command control byte: 0x${ctrl.toString(16)}`);
    }

    const kind = ctrl & CTRL_KIND_MASK;
    if (!isKnownCommandKind(kind)) {
      throw new RangeError(`Unknown wire command kind: ${kind}`);
    }

    const playerId = reader.readVarintU32();
    if (playerId < SYSTEM_PLAYER_ID || playerId > MAX_PLAYER_COUNT) {
      throw new RangeError(`Invalid wire command playerId: ${playerId}`);
    }

    const seqDelta = reader.readVarintU32();
    const nextSeq = prevSeq + seqDelta;
    if (nextSeq > MAX_U32) {
      throw new RangeError(`Wire command seq overflow (${prevSeq} + ${seqDelta} > ${MAX_U32})`);
    }
    if (i > 0 && seqDelta === 0 && playerId < prevPlayerId) {
      throw new RangeError(
        `Non-canonical playerId order (${playerId} < ${prevPlayerId}) on equal seq ${nextSeq}`,
      );
    }
    prevSeq = nextSeq;
    prevPlayerId = playerId;

    const hasCoords = (ctrl & CTRL_HAS_COORDS) !== 0;
    const tileX = hasCoords ? reader.readZigZagI32() : -1;
    const tileY = hasCoords ? reader.readZigZagI32() : -1;
    const arg0 = (ctrl & CTRL_HAS_ARG0) !== 0 ? reader.readZigZagI32() : 0;
    const arg1 = (ctrl & CTRL_HAS_ARG1) !== 0 ? reader.readZigZagI32() : 0;

    const cmd: SwarmCommand = {
      tick: tick >>> 0,
      seq: nextSeq >>> 0,
      playerId,
      kind,
      tileX,
      tileY,
      arg0,
      arg1,
    };
    if (config !== undefined && !isCommandAllowedInConfig(config, cmd)) {
      throw new RangeError(
        `Decoded command kind ${kind} (playerId=${playerId}) is disallowed by rulesFlags=0x${(config.rulesFlags >>> 0).toString(16)}`,
      );
    }
    out.push(cmd);
  }

  return out;
}

/**
 * Encode a client/server WebSocket command packet (`branchId` + `tick` + canonical command list).
 */
export function encodeCommandPacket(
  packet: SwarmCommandPacket,
  config?: SwarmSimConfig,
): Uint8Array {
  assertU32(packet.branchId, 'packet.branchId');
  assertU32(packet.tick, 'packet.tick');

  const packetTick = packet.tick >>> 0;
  const normalized: SwarmCommand[] = [];
  for (let i = 0; i < packet.commands.length; i++) {
    const cmd = packet.commands[i];
    if (cmd === undefined) {
      throw new RangeError(`Undefined command at packet index ${i}`);
    }
    if (cmd.tick !== 0 && (cmd.tick >>> 0) !== packetTick) {
      throw new RangeError(
        `Command tick (${cmd.tick}) does not match packet tick (${packetTick})`,
      );
    }
    normalized.push(cmd.tick === packetTick ? cmd : { ...cmd, tick: packetTick });
  }

  const ordered = sortCommandsIfNeeded(normalized);
  const writer = new ByteWriter(16 + ordered.length * 8);
  writer.writeVarintU32(packet.branchId >>> 0);
  writer.writeVarintU32(packetTick);
  writeTickCommandBlock(writer, ordered, packetTick, config);
  return writer.toUint8Array();
}

/**
 * Decode a binary WebSocket command packet and enforce `isCommandAllowedInConfig` when `config` is supplied.
 */
export function decodeCommandPacket(
  bytes: Uint8Array,
  config?: SwarmSimConfig,
): SwarmCommandPacket {
  const reader = new ByteReader(bytes, 0);
  const branchId = reader.readVarintU32();
  const tick = reader.readVarintU32();
  const commands = readTickCommandBlock(reader, tick, config);
  if (reader.remaining() !== 0) {
    throw new RangeError(
      `decodeCommandPacket found ${reader.remaining()} trailing byte(s)`,
    );
  }
  return {
    branchId,
    tick,
    commands,
  };
}

/**
 * Encode all commands belonging to a single closed tick in canonical `(seq, playerId)` order
 * for `RoomDO` WebSocket broadcast and SQLite `tick_commands.commands_blob` persistence.
 */
export function encodeTickCommands(
  commands: readonly SwarmCommand[],
  config?: SwarmSimConfig,
): Uint8Array {
  let sharedTick: number | null = null;
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i];
    if (cmd === undefined) {
      throw new RangeError(`Undefined command at index ${i}`);
    }
    assertU32(cmd.tick, 'command.tick');
    if (sharedTick === null) {
      sharedTick = cmd.tick >>> 0;
    } else if ((cmd.tick >>> 0) !== sharedTick) {
      throw new RangeError(
        `encodeTickCommands requires uniform tick (got ${cmd.tick} vs ${sharedTick})`,
      );
    }
  }

  const ordered = sortCommandsIfNeeded(commands);
  const writer = new ByteWriter(8 + ordered.length * 8);
  writeTickCommandBlock(writer, ordered, sharedTick, config);
  return writer.toUint8Array();
}

/**
 * Decode a single tick's `commands_blob` at `tick`, enforcing `isCommandAllowedInConfig` when `config` is supplied.
 */
export function decodeTickCommands(
  bytes: Uint8Array,
  tick: number,
  config?: SwarmSimConfig,
): SwarmCommand[] {
  const reader = new ByteReader(bytes, 0);
  const commands = readTickCommandBlock(reader, tick, config);
  if (reader.remaining() !== 0) {
    throw new RangeError(
      `decodeTickCommands found ${reader.remaining()} trailing byte(s)`,
    );
  }
  return commands;
}

/**
 * Encode an entire match's `0..finalTick` command history into a compact flattened
 * `tickGroupCount` + `(tickDelta + tickCommandBlock)*` varint replay stream (`< 20 KB` for 2,000 commands).
 */
export function encodeReplayCommandStream(
  commands: readonly SwarmCommand[],
  config?: SwarmSimConfig,
): Uint8Array {
  if (commands.length > MAX_REPLAY_TOTAL_COMMANDS) {
    throw new RangeError(
      `Replay command count (${commands.length}) exceeds MAX_REPLAY_TOTAL_COMMANDS (${MAX_REPLAY_TOTAL_COMMANDS})`,
    );
  }
  if (commands.length === 0) {
    return new Uint8Array([0]);
  }

  const ordered = sortCommandsIfNeeded(commands);
  let groupCount = 0;
  let lastTick = -1;
  for (let i = 0; i < ordered.length; i++) {
    const cmd = ordered[i];
    if (cmd === undefined) {
      throw new RangeError(`Undefined command at index ${i}`);
    }
    assertValidCommand(cmd, config);
    const t = cmd.tick >>> 0;
    if (t !== lastTick) {
      groupCount++;
      lastTick = t;
    }
  }

  const writer = new ByteWriter(16 + ordered.length * 8);
  writer.writeVarintU32(groupCount);

  let prevTick = 0;
  let cursor = 0;
  while (cursor < ordered.length) {
    const first = ordered[cursor];
    if (first === undefined) break;
    const groupTick = first.tick >>> 0;
    let end = cursor + 1;
    while (end < ordered.length && ((ordered[end]?.tick ?? -1) >>> 0) === groupTick) {
      end++;
    }

    const tickDelta = groupTick - prevTick;
    prevTick = groupTick;
    writer.writeVarintU32(tickDelta);
    writeTickCommandBlock(writer, ordered.slice(cursor, end), groupTick, config);
    cursor = end;
  }

  return writer.toUint8Array();
}

/**
 * Decode a flattened varint replay command stream back into canonical `(tick, seq, playerId)` order.
 */
export function decodeReplayCommandStream(
  bytes: Uint8Array,
  config?: SwarmSimConfig,
): SwarmCommand[] {
  const reader = new ByteReader(bytes, 0);
  const groupCount = reader.readVarintU32();
  if (groupCount > MAX_REPLAY_TICK_GROUPS) {
    throw new RangeError(
      `Replay tick group count (${groupCount}) exceeds MAX_REPLAY_TICK_GROUPS (${MAX_REPLAY_TICK_GROUPS})`,
    );
  }
  // Every non-empty tick group uses at least 5 bytes: tickDelta(>=1) + count(>=1) + 1 command(>=3)
  if (groupCount * 5 > reader.remaining()) {
    throw new RangeError(
      `Truncated replay command stream: groupCount=${groupCount} exceeds remaining ${reader.remaining()} bytes`,
    );
  }

  const out: SwarmCommand[] = [];
  let prevTick = 0;

  for (let g = 0; g < groupCount; g++) {
    const tickDelta = reader.readVarintU32();
    if (g > 0 && tickDelta === 0) {
      throw new RangeError(
        `Non-ascending tickDelta=0 at replay group #${g} (tick=${prevTick})`,
      );
    }
    const tick = prevTick + tickDelta;
    if (tick > MAX_U32) {
      throw new RangeError(`Replay tick overflow (${prevTick} + ${tickDelta} > ${MAX_U32})`);
    }
    prevTick = tick;

    const groupCmds = readTickCommandBlock(reader, tick, config);
    if (groupCmds.length === 0) {
      throw new RangeError(`Empty tick command group at replay tick ${tick}`);
    }
    if (out.length + groupCmds.length > MAX_REPLAY_TOTAL_COMMANDS) {
      throw new RangeError(
        `Replay command stream exceeds MAX_REPLAY_TOTAL_COMMANDS (${MAX_REPLAY_TOTAL_COMMANDS})`,
      );
    }
    for (let i = 0; i < groupCmds.length; i++) {
      const cmd = groupCmds[i];
      if (cmd !== undefined) {
        out.push(cmd);
      }
    }
  }

  if (reader.remaining() !== 0) {
    throw new RangeError(
      `decodeReplayCommandStream found ${reader.remaining()} trailing byte(s)`,
    );
  }
  return out;
}

/**
 * Validate a strict SemVer 2.0 identifier (`1..64` ASCII bytes, zero path-traversal characters).
 */
export function isValidSemver(version: string): boolean {
  if (
    version.length === 0 ||
    version.length > SWMR_MAX_SIM_VERSION_BYTES ||
    !SEMVER_RE.test(version)
  ) {
    return false;
  }
  return true;
}

/**
 * Parse and validate an `SWMR` binary replay header without decoding the command stream body.
 */
export function inspectSwmrHeader(bytes: Uint8Array): SwmrReplayHeader {
  if (bytes.byteLength < SWMR_FIXED_PREFIX_BYTES) {
    throw new RangeError(
      `SWMR replay too short (${bytes.byteLength} < ${SWMR_FIXED_PREFIX_BYTES} bytes)`,
    );
  }
  if (bytes.byteLength > MAX_SWMR_REPLAY_BYTES) {
    throw new RangeError(
      `SWMR replay exceeds MAX_SWMR_REPLAY_BYTES (${bytes.byteLength} > ${MAX_SWMR_REPLAY_BYTES})`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== SWMR_MAGIC) {
    throw new RangeError(
      `Invalid SWMR magic: 0x${magic.toString(16).padStart(8, '0')} (expected 0x${SWMR_MAGIC.toString(16)})`,
    );
  }

  const formatVersion = view.getUint16(4, true);
  if (formatVersion !== SWMR_FORMAT_VERSION) {
    throw new RangeError(
      `Unsupported SWMR formatVersion: ${formatVersion} (expected ${SWMR_FORMAT_VERSION})`,
    );
  }

  const versionByteLen = view.getUint16(6, true);
  if (versionByteLen === 0 || versionByteLen > SWMR_MAX_SIM_VERSION_BYTES) {
    throw new RangeError(`Invalid SWMR simVersion byte length: ${versionByteLen}`);
  }

  const headerByteLength =
    SWMR_FIXED_PREFIX_BYTES + versionByteLen + SWMR_FIXED_TRAILER_HEADER_BYTES;
  // Body always contains at least 1 byte for `tickGroupCount` varint
  if (bytes.byteLength < headerByteLength + 1) {
    throw new RangeError(
      `Truncated SWMR replay header/body (${bytes.byteLength} < ${headerByteLength + 1} bytes)`,
    );
  }

  let simVersion: string;
  try {
    simVersion = UTF8_DECODER.decode(
      bytes.subarray(SWMR_FIXED_PREFIX_BYTES, SWMR_FIXED_PREFIX_BYTES + versionByteLen),
    );
  } catch {
    throw new RangeError('Invalid UTF-8 in SWMR simVersion field');
  }
  if (!isValidSemver(simVersion)) {
    throw new RangeError(`Invalid SWMR SemVer simVersion: "${simVersion}"`);
  }

  let off = SWMR_FIXED_PREFIX_BYTES + versionByteLen;
  const seed = view.getUint32(off, true);
  off += 4;

  const config = readSwarmConfigLE(bytes, off);
  off += SWARM_CONFIG_BYTE_LENGTH;

  const branchId = view.getUint32(off, true);
  off += 4;

  const finalTick = view.getUint32(off, true);
  off += 4;
  if (finalTick > MAX_SWMR_FINAL_TICK) {
    throw new RangeError(
      `SWMR finalTick (${finalTick}) exceeds MAX_SWMR_FINAL_TICK (${MAX_SWMR_FINAL_TICK})`,
    );
  }

  const claimedRootHash = view.getUint32(off, true);

  return {
    magic,
    formatVersion,
    simVersion,
    headerByteLength,
    seed,
    config,
    branchId,
    finalTick,
    claimedRootHash,
  };
}

/**
 * Encode an `SWMR` binary replay embedding the 100-byte `SwarmSimConfig` header block
 * and flattened `0..finalTick` varint command stream.
 */
export function encodeSwmrReplay(input: EncodeSwmrReplayInput): Uint8Array {
  const simVersion = input.simVersion ?? SIM_VERSION;
  if (!isValidSemver(simVersion)) {
    throw new RangeError(`Invalid SWMR SemVer simVersion: "${simVersion}"`);
  }
  const versionBytes = UTF8_ENCODER.encode(simVersion);
  if (versionBytes.byteLength === 0 || versionBytes.byteLength > SWMR_MAX_SIM_VERSION_BYTES) {
    throw new RangeError(`Invalid SWMR simVersion byte length: ${versionBytes.byteLength}`);
  }

  assertU32(input.seed, 'replay.seed');
  const branchId = input.branchId ?? 0;
  assertU32(branchId, 'replay.branchId');
  assertU32(input.finalTick, 'replay.finalTick');
  if (input.finalTick > MAX_SWMR_FINAL_TICK) {
    throw new RangeError(
      `SWMR finalTick (${input.finalTick}) exceeds MAX_SWMR_FINAL_TICK (${MAX_SWMR_FINAL_TICK})`,
    );
  }
  assertU32(input.claimedRootHash, 'replay.claimedRootHash');

  for (let i = 0; i < input.commands.length; i++) {
    const cmd = input.commands[i];
    if (cmd === undefined) {
      throw new RangeError(`Undefined command at replay index ${i}`);
    }
    assertU32(cmd.tick, 'command.tick');
    const cmdTick = cmd.tick >>> 0;
    if (cmdTick < 1 || cmdTick > (input.finalTick >>> 0)) {
      throw new RangeError(
        `SWMR replay command tick (${cmdTick}) outside valid step range 1..${input.finalTick}`,
      );
    }
  }

  const commandStream = encodeReplayCommandStream(input.commands, input.config);
  const headerByteLength =
    SWMR_FIXED_PREFIX_BYTES + versionBytes.byteLength + SWMR_FIXED_TRAILER_HEADER_BYTES;
  const totalBytes = headerByteLength + commandStream.byteLength;
  if (totalBytes > MAX_SWMR_REPLAY_BYTES) {
    throw new RangeError(
      `Encoded SWMR replay (${totalBytes} bytes) exceeds MAX_SWMR_REPLAY_BYTES (${MAX_SWMR_REPLAY_BYTES})`,
    );
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint32(0, SWMR_MAGIC, true);
  view.setUint16(4, SWMR_FORMAT_VERSION, true);
  view.setUint16(6, versionBytes.byteLength, true);
  out.set(versionBytes, SWMR_FIXED_PREFIX_BYTES);

  let off = SWMR_FIXED_PREFIX_BYTES + versionBytes.byteLength;
  view.setUint32(off, input.seed >>> 0, true);
  off += 4;

  writeSwarmConfigLE(input.config, out, off);
  off += SWARM_CONFIG_BYTE_LENGTH;

  view.setUint32(off, branchId >>> 0, true);
  off += 4;
  view.setUint32(off, input.finalTick >>> 0, true);
  off += 4;
  view.setUint32(off, input.claimedRootHash >>> 0, true);
  off += 4;

  out.set(commandStream, off);
  return out;
}

/**
 * Decode and validate a complete `SWMR` binary replay, enforcing `expectedConfig`
 * (including `rulesFlags` command filtering) when supplied.
 */
export function decodeSwmrReplay(
  bytes: Uint8Array,
  expectedConfig?: SwarmSimConfig,
): SwmrReplay {
  const header = inspectSwmrHeader(bytes);
  if (expectedConfig !== undefined && !swarmConfigsEqual(header.config, expectedConfig)) {
    throw new RangeError('SWMR replay SwarmSimConfig does not match expected config');
  }

  const effectiveConfig = expectedConfig ?? header.config;
  const bodyBytes = bytes.subarray(header.headerByteLength);
  const commands = decodeReplayCommandStream(bodyBytes, effectiveConfig);

  if (commands.length > 0) {
    const firstTick = (commands[0]?.tick ?? 0) >>> 0;
    const lastTick = (commands[commands.length - 1]?.tick ?? 0) >>> 0;
    if (firstTick < 1) {
      throw new RangeError(
        `SWMR replay contains invalid tick-0 command (commands must be in 1..${header.finalTick})`,
      );
    }
    if (lastTick > header.finalTick) {
      throw new RangeError(
        `SWMR replay command tick (${lastTick}) exceeds finalTick (${header.finalTick})`,
      );
    }
  }

  return {
    ...header,
    commands,
  };
}
