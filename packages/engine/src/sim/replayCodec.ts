import { compareCommands } from './timeline.ts';
import type { BaseSimCommand } from './types.ts';

export const MAX_VARINT_U32_BYTES = 5 as const;
export const MAX_COMMANDS_PER_TICK = 4096 as const;
export const MAX_REPLAY_TICK_GROUPS = 262144 as const;
export const MAX_REPLAY_TOTAL_COMMANDS = 262144 as const;

/** Default binary replay magic `"LKPR"` (`0x52504b4c` little-endian u32). */
export const DEFAULT_REPLAY_MAGIC = 0x52504b4c as const;
export const DEFAULT_REPLAY_FORMAT_VERSION = 1 as const;
export const DEFAULT_MAX_SIM_VERSION_BYTES = 64 as const;
export const DEFAULT_MAX_FINAL_TICK = 262144 as const;
export const DEFAULT_MAX_REPLAY_BYTES = 524288 as const;
export const MAX_LENGTH_PREFIXED_CONFIG_BYTES = 16384 as const;

const REPLAY_FIXED_PREFIX_BYTES = 8 as const; // magic(4) + formatVersion(2) + versionByteLen(2)
const REPLAY_TRAILER_SCALAR_BYTES = 12 as const; // branchId(4) + finalTick(4) + claimedRootHash(4)

const MIN_I32 = -0x80000000 as const;
const MAX_I32 = 0x7fffffff as const;
const MAX_U32 = 0xffffffff as const;
const MAX_U16 = 0xffff as const;

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface VarintDecodeResult {
  readonly value: number;
  readonly nextOffset: number;
}

export interface CommandPacket<TCmd extends BaseSimCommand> {
  readonly branchId: number;
  readonly tick: number;
  readonly commands: readonly TCmd[];
}

export function assertReplayU32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw new RangeError(
      `Invalid ${label}: ${value} (expected integer in 0..${MAX_U32})`,
    );
  }
}

export function assertReplayI32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < MIN_I32 || value > MAX_I32) {
    throw new RangeError(
      `Invalid ${label}: ${value} (expected integer in ${MIN_I32}..${MAX_I32})`,
    );
  }
}

function assertU16(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_U16) {
    throw new RangeError(
      `Invalid ${label}: ${value} (expected integer in 0..${MAX_U16})`,
    );
  }
}

/** Map signed 32-bit integer `[-2^31 .. 2^31 - 1]` to unsigned 32-bit ZigZag integer. */
export function zigzagEncodeI32(value: number): number {
  assertReplayI32(value, 'ZigZag i32');
  return ((value << 1) ^ (value >> 31)) >>> 0;
}

/** Map unsigned 32-bit ZigZag integer back to signed 32-bit integer `[-2^31 .. 2^31 - 1]`. */
export function zigzagDecodeI32(encoded: number): number {
  assertReplayU32(encoded, 'ZigZag u32');
  const u = encoded >>> 0;
  return ((u >>> 1) ^ -(u & 1)) | 0;
}

export class BinaryWriter {
  private buf: Uint8Array;
  private length = 0;

  public constructor(initialCapacity = 64) {
    this.buf = new Uint8Array(initialCapacity > 16 ? initialCapacity : 16);
  }

  public get byteLength(): number {
    return this.length;
  }

  private ensureCapacity(extraBytes: number): void {
    const needed = this.length + extraBytes;
    if (needed <= this.buf.byteLength) {
      return;
    }
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) {
      nextCap *= 2;
    }
    const next = new Uint8Array(nextCap);
    next.set(this.buf);
    this.buf = next;
  }

  public writeByte(byte: number): void {
    this.ensureCapacity(1);
    this.buf[this.length] = byte & 0xff;
    this.length++;
  }

  public writeU16LE(value: number): void {
    assertU16(value, 'u16');
    this.ensureCapacity(2);
    const off = this.length;
    this.buf[off] = value & 0xff;
    this.buf[off + 1] = (value >>> 8) & 0xff;
    this.length = off + 2;
  }

  public writeU32LE(value: number): void {
    assertReplayU32(value, 'u32');
    this.ensureCapacity(4);
    const off = this.length;
    const u = value >>> 0;
    this.buf[off] = u & 0xff;
    this.buf[off + 1] = (u >>> 8) & 0xff;
    this.buf[off + 2] = (u >>> 16) & 0xff;
    this.buf[off + 3] = (u >>> 24) & 0xff;
    this.length = off + 4;
  }

  public writeI32LE(value: number): void {
    assertReplayI32(value, 'i32');
    this.ensureCapacity(4);
    const off = this.length;
    const u = value >>> 0;
    this.buf[off] = u & 0xff;
    this.buf[off + 1] = (u >>> 8) & 0xff;
    this.buf[off + 2] = (u >>> 16) & 0xff;
    this.buf[off + 3] = (u >>> 24) & 0xff;
    this.length = off + 4;
  }

  public writeBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) {
      return;
    }
    this.ensureCapacity(bytes.byteLength);
    this.buf.set(bytes, this.length);
    this.length += bytes.byteLength;
  }

  public writeVarintU32(value: number): void {
    assertReplayU32(value, 'u32 varint');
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

  /** Return a zero-copy live view of written bytes (invalidated if the writer grows). */
  public subarray(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }

  public toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

export class BinaryReader {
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

  public readU16LE(): number {
    const off = this.offset;
    if (off + 2 > this.bytes.byteLength) {
      throw new RangeError('Unexpected end of binary stream reading u16');
    }
    this.offset = off + 2;
    return (this.bytes[off] ?? 0) | ((this.bytes[off + 1] ?? 0) << 8);
  }

  public readU32LE(): number {
    const off = this.offset;
    if (off + 4 > this.bytes.byteLength) {
      throw new RangeError('Unexpected end of binary stream reading u32');
    }
    this.offset = off + 4;
    return (
      ((this.bytes[off] ?? 0) |
        ((this.bytes[off + 1] ?? 0) << 8) |
        ((this.bytes[off + 2] ?? 0) << 16) |
        ((this.bytes[off + 3] ?? 0) << 24)) >>>
      0
    );
  }

  public readI32LE(): number {
    const off = this.offset;
    if (off + 4 > this.bytes.byteLength) {
      throw new RangeError('Unexpected end of binary stream reading i32');
    }
    this.offset = off + 4;
    return (
      (this.bytes[off] ?? 0) |
      ((this.bytes[off + 1] ?? 0) << 8) |
      ((this.bytes[off + 2] ?? 0) << 16) |
      ((this.bytes[off + 3] ?? 0) << 24)
    );
  }

  public readBytes(byteLength: number): Uint8Array {
    if (
      !Number.isInteger(byteLength) ||
      byteLength < 0 ||
      this.offset + byteLength > this.bytes.byteLength
    ) {
      throw new RangeError(
        `Unexpected end of binary stream reading ${byteLength} byte(s)`,
      );
    }
    const slice = this.bytes.subarray(this.offset, this.offset + byteLength);
    this.offset += byteLength;
    return slice;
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

/** Encode a single unsigned 32-bit integer as a 1..5 byte LEB128 varint. */
export function encodeVarintU32(value: number): Uint8Array {
  const writer = new BinaryWriter(MAX_VARINT_U32_BYTES);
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

/**
 * Validate a strict SemVer 2.0 identifier (`1..maxBytes` ASCII bytes, zero path-traversal characters).
 */
export function isValidSemver(
  version: string,
  maxBytes: number = DEFAULT_MAX_SIM_VERSION_BYTES,
): boolean {
  if (version.length === 0 || version.length > maxBytes || !SEMVER_RE.test(version)) {
    return false;
  }
  return true;
}

export function sortCommandsIfNeeded<TCmd extends BaseSimCommand>(
  commands: readonly TCmd[],
): readonly TCmd[] {
  for (let i = 1; i < commands.length; i++) {
    const prev = commands[i - 1];
    const curr = commands[i];
    if (prev !== undefined && curr !== undefined && compareCommands(prev, curr) > 0) {
      return commands.slice().sort(compareCommands);
    }
  }
  return commands;
}

export interface CommandItemWireCodec<
  TConfig,
  TCmd extends BaseSimCommand,
> {
  /** Minimum wire bytes per command for pre-loop truncation OOM checks (default `3`). */
  readonly minCommandWireBytes?: number;
  validateCommand(cmd: TCmd, config?: TConfig): void;
  writeCommand(
    writer: BinaryWriter,
    cmd: TCmd,
    seqDelta: number,
    config?: TConfig,
  ): void;
  readCommand(
    reader: BinaryReader,
    tick: number,
    prevSeq: number,
    prevPlayerId: number,
    indexInTick: number,
    config?: TConfig,
  ): TCmd;
}

export interface CommandStreamCodec<
  TConfig,
  TCmd extends BaseSimCommand,
> {
  encodeCommandPacket(packet: CommandPacket<TCmd>, config?: TConfig): Uint8Array;
  decodeCommandPacket(bytes: Uint8Array, config?: TConfig): CommandPacket<TCmd>;
  encodeTickCommands(commands: readonly TCmd[], config?: TConfig): Uint8Array;
  decodeTickCommands(bytes: Uint8Array, tick: number, config?: TConfig): TCmd[];
  encodeReplayCommandStream(commands: readonly TCmd[], config?: TConfig): Uint8Array;
  decodeReplayCommandStream(bytes: Uint8Array, config?: TConfig): TCmd[];
}

export function createCommandStreamCodec<
  TConfig,
  TCmd extends BaseSimCommand,
>(itemCodec: CommandItemWireCodec<TConfig, TCmd>): CommandStreamCodec<TConfig, TCmd> {
  const minCmdBytes = Math.max(1, Math.trunc(itemCodec.minCommandWireBytes ?? 3));
  const minTickGroupBytes = 2 + minCmdBytes;

  function writeTickCommandBlock(
    writer: BinaryWriter,
    orderedCommands: readonly TCmd[],
    expectedTick: number | null,
    config?: TConfig,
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
      assertReplayU32(cmd.tick, 'command.tick');
      assertReplayU32(cmd.seq, 'command.seq');
      itemCodec.validateCommand(cmd, config);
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

      itemCodec.writeCommand(writer, cmd, seqDelta, config);
    }
  }

  function readTickCommandBlock(
    reader: BinaryReader,
    tick: number,
    config?: TConfig,
  ): TCmd[] {
    assertReplayU32(tick, 'tick');
    const count = reader.readVarintU32();
    if (count > MAX_COMMANDS_PER_TICK) {
      throw new RangeError(
        `Decoded tick command count (${count}) exceeds MAX_COMMANDS_PER_TICK (${MAX_COMMANDS_PER_TICK})`,
      );
    }
    if (count * minCmdBytes > reader.remaining()) {
      throw new RangeError(
        `Truncated tick command block: count=${count} requires at least ${count * minCmdBytes} bytes, have ${reader.remaining()}`,
      );
    }

    const out: TCmd[] = [];
    let prevSeq = 0;
    let prevPlayerId = 0;

    for (let i = 0; i < count; i++) {
      const cmd = itemCodec.readCommand(
        reader,
        tick >>> 0,
        prevSeq,
        prevPlayerId,
        i,
        config,
      );
      if (!Number.isInteger(cmd.seq) || cmd.seq < prevSeq || cmd.seq > MAX_U32) {
        throw new RangeError(
          `Wire command seq overflow or regression (${cmd.seq} after ${prevSeq})`,
        );
      }
      const nextSeq = cmd.seq >>> 0;
      if (i > 0 && nextSeq === prevSeq && cmd.playerId < prevPlayerId) {
        throw new RangeError(
          `Non-canonical playerId order (${cmd.playerId} < ${prevPlayerId}) on equal seq ${nextSeq}`,
        );
      }
      itemCodec.validateCommand(cmd, config);
      prevSeq = nextSeq;
      prevPlayerId = cmd.playerId;
      out.push(cmd);
    }

    return out;
  }

  return {
    encodeCommandPacket(packet: CommandPacket<TCmd>, config?: TConfig): Uint8Array {
      assertReplayU32(packet.branchId, 'packet.branchId');
      assertReplayU32(packet.tick, 'packet.tick');

      const packetTick = packet.tick >>> 0;
      const normalized: TCmd[] = [];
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
      const writer = new BinaryWriter(16 + ordered.length * 8);
      writer.writeVarintU32(packet.branchId >>> 0);
      writer.writeVarintU32(packetTick);
      writeTickCommandBlock(writer, ordered, packetTick, config);
      return writer.toUint8Array();
    },

    decodeCommandPacket(bytes: Uint8Array, config?: TConfig): CommandPacket<TCmd> {
      const reader = new BinaryReader(bytes, 0);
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
    },

    encodeTickCommands(commands: readonly TCmd[], config?: TConfig): Uint8Array {
      let sharedTick: number | null = null;
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (cmd === undefined) {
          throw new RangeError(`Undefined command at index ${i}`);
        }
        assertReplayU32(cmd.tick, 'command.tick');
        if (sharedTick === null) {
          sharedTick = cmd.tick >>> 0;
        } else if ((cmd.tick >>> 0) !== sharedTick) {
          throw new RangeError(
            `encodeTickCommands requires uniform tick (got ${cmd.tick} vs ${sharedTick})`,
          );
        }
      }

      const ordered = sortCommandsIfNeeded(commands);
      const writer = new BinaryWriter(8 + ordered.length * 8);
      writeTickCommandBlock(writer, ordered, sharedTick, config);
      return writer.toUint8Array();
    },

    decodeTickCommands(bytes: Uint8Array, tick: number, config?: TConfig): TCmd[] {
      const reader = new BinaryReader(bytes, 0);
      const commands = readTickCommandBlock(reader, tick, config);
      if (reader.remaining() !== 0) {
        throw new RangeError(
          `decodeTickCommands found ${reader.remaining()} trailing byte(s)`,
        );
      }
      return commands;
    },

    encodeReplayCommandStream(
      commands: readonly TCmd[],
      config?: TConfig,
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
        assertReplayU32(cmd.tick, 'command.tick');
        assertReplayU32(cmd.seq, 'command.seq');
        itemCodec.validateCommand(cmd, config);
        const t = cmd.tick >>> 0;
        if (t !== lastTick) {
          groupCount++;
          lastTick = t;
        }
      }

      const writer = new BinaryWriter(16 + ordered.length * 8);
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
    },

    decodeReplayCommandStream(bytes: Uint8Array, config?: TConfig): TCmd[] {
      const reader = new BinaryReader(bytes, 0);
      const groupCount = reader.readVarintU32();
      if (groupCount > MAX_REPLAY_TICK_GROUPS) {
        throw new RangeError(
          `Replay tick group count (${groupCount}) exceeds MAX_REPLAY_TICK_GROUPS (${MAX_REPLAY_TICK_GROUPS})`,
        );
      }
      if (groupCount * minTickGroupBytes > reader.remaining()) {
        throw new RangeError(
          `Truncated replay command stream: groupCount=${groupCount} exceeds remaining ${reader.remaining()} bytes`,
        );
      }

      const out: TCmd[] = [];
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
    },
  };
}

export interface ReplayHeader<TConfig> {
  readonly magic: number;
  readonly formatVersion: number;
  readonly simVersion: string;
  readonly headerByteLength: number;
  readonly seed: number;
  readonly config: TConfig;
  readonly branchId: number;
  readonly finalTick: number;
  readonly claimedRootHash: number;
}

export interface DecodedReplay<TConfig, TCmd extends BaseSimCommand>
  extends ReplayHeader<TConfig> {
  readonly commands: readonly TCmd[];
}

export interface EncodeReplayInput<TConfig, TCmd extends BaseSimCommand> {
  readonly simVersion?: string;
  readonly seed: number;
  readonly config: TConfig;
  readonly branchId?: number;
  readonly finalTick: number;
  readonly claimedRootHash: number;
  readonly commands: readonly TCmd[];
}

export interface ReplayCodecOptions<TConfig, TCmd extends BaseSimCommand> {
  readonly magic?: number;
  readonly formatVersion?: number;
  readonly defaultSimVersion?: string;
  readonly maxSimVersionBytes?: number;
  readonly maxFinalTick?: number;
  readonly maxReplayBytes?: number;
  /**
   * When omitted (default for generic games), `ReplayCodec` frames `config` with a
   * `u16 configByteLength` prefix (`1..16384`). When set (e.g. `100` for `SWMR` v1),
   * writes/reads exact `fixedConfigByteLength` bytes with zero extra prefix bytes.
   */
  readonly fixedConfigByteLength?: number;
  readonly label?: string;
  encodeConfig(config: TConfig): Uint8Array;
  decodeConfig(bytes: Uint8Array, byteOffset?: number): TConfig;
  configsEqual(a: TConfig, b: TConfig): boolean;
  encodeCommandStream(commands: readonly TCmd[], config?: TConfig): Uint8Array;
  decodeCommandStream(bytes: Uint8Array, config?: TConfig): TCmd[];
}

export interface ReplayCodec<TConfig, TCmd extends BaseSimCommand> {
  readonly magic: number;
  readonly formatVersion: number;
  readonly maxFinalTick: number;
  readonly maxReplayBytes: number;
  inspectHeader(bytes: Uint8Array): ReplayHeader<TConfig>;
  encode(input: EncodeReplayInput<TConfig, TCmd>): Uint8Array;
  decode(bytes: Uint8Array, expectedConfig?: TConfig): DecodedReplay<TConfig, TCmd>;
}

/**
 * Pure headless binary replay envelope codec (`/sim` — zero browser, Worker, or Cloudflare imports).
 */
export function createReplayCodec<TConfig, TCmd extends BaseSimCommand>(
  options: ReplayCodecOptions<TConfig, TCmd>,
): ReplayCodec<TConfig, TCmd> {
  const expectedMagic = (options.magic ?? DEFAULT_REPLAY_MAGIC) >>> 0;
  const expectedFormatVersion = options.formatVersion ?? DEFAULT_REPLAY_FORMAT_VERSION;
  const maxSimVersionBytes = options.maxSimVersionBytes ?? DEFAULT_MAX_SIM_VERSION_BYTES;
  const maxFinalTick = options.maxFinalTick ?? DEFAULT_MAX_FINAL_TICK;
  const maxReplayBytes = options.maxReplayBytes ?? DEFAULT_MAX_REPLAY_BYTES;
  const fixedConfigLen = options.fixedConfigByteLength;
  const label = options.label ?? 'Replay';

  if (
    fixedConfigLen !== undefined &&
    (!Number.isInteger(fixedConfigLen) ||
      fixedConfigLen < 1 ||
      fixedConfigLen > MAX_LENGTH_PREFIXED_CONFIG_BYTES)
  ) {
    throw new RangeError(`Invalid fixedConfigByteLength: ${fixedConfigLen}`);
  }

  function inspectHeader(bytes: Uint8Array): ReplayHeader<TConfig> {
    if (bytes.byteLength < REPLAY_FIXED_PREFIX_BYTES) {
      throw new RangeError(
        `${label} replay too short (${bytes.byteLength} < ${REPLAY_FIXED_PREFIX_BYTES} bytes)`,
      );
    }
    if (bytes.byteLength > maxReplayBytes) {
      throw new RangeError(
        `${label} replay exceeds maxReplayBytes (${bytes.byteLength} > ${maxReplayBytes})`,
      );
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = view.getUint32(0, true);
    if (magic !== expectedMagic) {
      throw new RangeError(
        `Invalid ${label} magic: 0x${magic.toString(16).padStart(8, '0')} (expected 0x${expectedMagic.toString(16).padStart(8, '0')})`,
      );
    }

    const formatVersion = view.getUint16(4, true);
    if (formatVersion !== expectedFormatVersion) {
      throw new RangeError(
        `Unsupported ${label} formatVersion: ${formatVersion} (expected ${expectedFormatVersion})`,
      );
    }

    const versionByteLen = view.getUint16(6, true);
    if (versionByteLen === 0 || versionByteLen > maxSimVersionBytes) {
      throw new RangeError(
        `Invalid ${label} simVersion byte length: ${versionByteLen}`,
      );
    }

    const minAfterVersion =
      fixedConfigLen !== undefined
        ? 4 + fixedConfigLen + REPLAY_TRAILER_SCALAR_BYTES + 1
        : 4 + 2 + 1 + REPLAY_TRAILER_SCALAR_BYTES + 1;

    if (bytes.byteLength < REPLAY_FIXED_PREFIX_BYTES + versionByteLen + minAfterVersion) {
      throw new RangeError(
        `Truncated ${label} replay header/body (${bytes.byteLength} bytes)`,
      );
    }

    let simVersion: string;
    try {
      simVersion = UTF8_DECODER.decode(
        bytes.subarray(
          REPLAY_FIXED_PREFIX_BYTES,
          REPLAY_FIXED_PREFIX_BYTES + versionByteLen,
        ),
      );
    } catch {
      throw new RangeError(`Invalid UTF-8 in ${label} simVersion field`);
    }
    if (!isValidSemver(simVersion, maxSimVersionBytes)) {
      throw new RangeError(`Invalid ${label} SemVer simVersion: "${simVersion}"`);
    }

    let off = REPLAY_FIXED_PREFIX_BYTES + versionByteLen;
    const seed = view.getUint32(off, true);
    off += 4;

    let config: TConfig;
    if (fixedConfigLen !== undefined) {
      config = options.decodeConfig(bytes, off);
      off += fixedConfigLen;
    } else {
      const configByteLength = view.getUint16(off, true);
      off += 2;
      if (
        configByteLength === 0 ||
        configByteLength > MAX_LENGTH_PREFIXED_CONFIG_BYTES ||
        off + configByteLength + REPLAY_TRAILER_SCALAR_BYTES + 1 > bytes.byteLength
      ) {
        throw new RangeError(
          `Invalid or truncated ${label} configByteLength: ${configByteLength}`,
        );
      }
      config = options.decodeConfig(bytes.subarray(off, off + configByteLength), 0);
      off += configByteLength;
    }

    const branchId = view.getUint32(off, true);
    off += 4;

    const finalTick = view.getUint32(off, true);
    off += 4;
    if (finalTick > maxFinalTick) {
      throw new RangeError(
        `${label} finalTick (${finalTick}) exceeds maxFinalTick (${maxFinalTick})`,
      );
    }

    const claimedRootHash = view.getUint32(off, true);
    off += 4;

    return {
      magic,
      formatVersion,
      simVersion,
      headerByteLength: off,
      seed,
      config,
      branchId,
      finalTick,
      claimedRootHash,
    };
  }

  function encode(input: EncodeReplayInput<TConfig, TCmd>): Uint8Array {
    const simVersion = input.simVersion ?? options.defaultSimVersion ?? '';
    if (!isValidSemver(simVersion, maxSimVersionBytes)) {
      throw new RangeError(`Invalid ${label} SemVer simVersion: "${simVersion}"`);
    }
    const versionBytes = UTF8_ENCODER.encode(simVersion);
    if (versionBytes.byteLength === 0 || versionBytes.byteLength > maxSimVersionBytes) {
      throw new RangeError(
        `Invalid ${label} simVersion byte length: ${versionBytes.byteLength}`,
      );
    }

    assertReplayU32(input.seed, 'replay.seed');
    const branchId = input.branchId ?? 0;
    assertReplayU32(branchId, 'replay.branchId');
    assertReplayU32(input.finalTick, 'replay.finalTick');
    if (input.finalTick > maxFinalTick) {
      throw new RangeError(
        `${label} finalTick (${input.finalTick}) exceeds maxFinalTick (${maxFinalTick})`,
      );
    }
    assertReplayU32(input.claimedRootHash, 'replay.claimedRootHash');

    for (let i = 0; i < input.commands.length; i++) {
      const cmd = input.commands[i];
      if (cmd === undefined) {
        throw new RangeError(`Undefined command at replay index ${i}`);
      }
      assertReplayU32(cmd.tick, 'command.tick');
      const cmdTick = cmd.tick >>> 0;
      if (cmdTick < 1 || cmdTick > (input.finalTick >>> 0)) {
        throw new RangeError(
          `${label} replay command tick (${cmdTick}) outside valid step range 1..${input.finalTick}`,
        );
      }
    }

    const configBytes = options.encodeConfig(input.config);
    if (fixedConfigLen !== undefined) {
      if (configBytes.byteLength !== fixedConfigLen) {
        throw new RangeError(
          `Expected ${fixedConfigLen}-byte config block, got ${configBytes.byteLength}`,
        );
      }
    } else if (
      configBytes.byteLength === 0 ||
      configBytes.byteLength > MAX_LENGTH_PREFIXED_CONFIG_BYTES
    ) {
      throw new RangeError(
        `Config byte length (${configBytes.byteLength}) outside 1..${MAX_LENGTH_PREFIXED_CONFIG_BYTES}`,
      );
    }

    const commandStream = options.encodeCommandStream(input.commands, input.config);
    const configFramingBytes =
      fixedConfigLen !== undefined ? fixedConfigLen : 2 + configBytes.byteLength;
    const headerByteLength =
      REPLAY_FIXED_PREFIX_BYTES +
      versionBytes.byteLength +
      4 +
      configFramingBytes +
      REPLAY_TRAILER_SCALAR_BYTES;
    const totalBytes = headerByteLength + commandStream.byteLength;
    if (totalBytes > maxReplayBytes) {
      throw new RangeError(
        `Encoded ${label} replay (${totalBytes} bytes) exceeds maxReplayBytes (${maxReplayBytes})`,
      );
    }

    const out = new Uint8Array(totalBytes);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

    view.setUint32(0, expectedMagic, true);
    view.setUint16(4, expectedFormatVersion, true);
    view.setUint16(6, versionBytes.byteLength, true);
    out.set(versionBytes, REPLAY_FIXED_PREFIX_BYTES);

    let off = REPLAY_FIXED_PREFIX_BYTES + versionBytes.byteLength;
    view.setUint32(off, input.seed >>> 0, true);
    off += 4;

    if (fixedConfigLen === undefined) {
      view.setUint16(off, configBytes.byteLength, true);
      off += 2;
    }
    out.set(configBytes, off);
    off += configBytes.byteLength;

    view.setUint32(off, branchId >>> 0, true);
    off += 4;
    view.setUint32(off, input.finalTick >>> 0, true);
    off += 4;
    view.setUint32(off, input.claimedRootHash >>> 0, true);
    off += 4;

    out.set(commandStream, off);
    return out;
  }

  function decode(
    bytes: Uint8Array,
    expectedConfig?: TConfig,
  ): DecodedReplay<TConfig, TCmd> {
    const header = inspectHeader(bytes);
    if (
      expectedConfig !== undefined &&
      !options.configsEqual(header.config, expectedConfig)
    ) {
      throw new RangeError(`${label} replay config does not match expected config`);
    }

    const effectiveConfig = expectedConfig ?? header.config;
    const bodyBytes = bytes.subarray(header.headerByteLength);
    const commands = options.decodeCommandStream(bodyBytes, effectiveConfig);

    if (commands.length > 0) {
      const firstTick = (commands[0]?.tick ?? 0) >>> 0;
      const lastTick = (commands[commands.length - 1]?.tick ?? 0) >>> 0;
      if (firstTick < 1) {
        throw new RangeError(
          `${label} replay contains invalid tick-0 command (commands must be in 1..${header.finalTick})`,
        );
      }
      if (lastTick > header.finalTick) {
        throw new RangeError(
          `${label} replay command tick (${lastTick}) exceeds finalTick (${header.finalTick})`,
        );
      }
    }

    return {
      ...header,
      commands,
    };
  }

  return Object.freeze({
    magic: expectedMagic,
    formatVersion: expectedFormatVersion,
    maxFinalTick,
    maxReplayBytes,
    inspectHeader,
    encode,
    decode,
  });
}

export interface ReplaySteppableSim<TConfig, TCmd extends BaseSimCommand> {
  init(seed: number, config: TConfig): void;
  setBranchId?(branchId: number): void;
  step(tick: number, commands: readonly TCmd[]): void;
}

const EMPTY_STEP_COMMANDS: readonly never[] = Object.freeze([]);

/**
 * Deterministically initialize and step a `SimModule`-compatible instance from tick `0..finalTick`
 * using canonical pre-sorted replay commands (`0` per-empty-tick allocations).
 */
export function stepReplayTicks<TConfig, TCmd extends BaseSimCommand>(
  sim: ReplaySteppableSim<TConfig, TCmd>,
  replay: DecodedReplay<TConfig, TCmd>,
  maxTicks: number = DEFAULT_MAX_FINAL_TICK,
): void {
  if (!Number.isInteger(maxTicks) || maxTicks < 0 || replay.finalTick > maxTicks) {
    throw new RangeError(
      `Replay finalTick (${replay.finalTick}) exceeds allowed maxTicks (${maxTicks})`,
    );
  }

  sim.init(replay.seed, replay.config);
  sim.setBranchId?.(replay.branchId >>> 0);

  const commands = replay.commands;
  const cmdLen = commands.length;
  let cursor = 0;

  for (let tick = 1; tick <= replay.finalTick; tick++) {
    const first = commands[cursor];
    if (first === undefined || (first.tick >>> 0) !== tick) {
      sim.step(tick, EMPTY_STEP_COMMANDS);
      continue;
    }
    const start = cursor;
    cursor++;
    while (cursor < cmdLen && ((commands[cursor]?.tick ?? 0) >>> 0) === tick) {
      cursor++;
    }
    sim.step(tick, commands.slice(start, cursor));
  }
}
