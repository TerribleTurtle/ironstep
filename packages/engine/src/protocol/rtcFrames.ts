import { fnv1aBytes } from '../sim/hash.ts';
import { BinaryReader, BinaryWriter } from '../sim/replayCodec.ts';
import type { BaseSimCommand } from '../sim/types.ts';
import { MAX_SUPPORTED_PLAYERS, assertByteRange, assertU32 } from './types.ts';

export const RTC_P2P_INPUT_BUNDLE = 0xd1 as const;
export const RTC_P2P_TICK_BUNDLE = 0xd2 as const;
export const RTC_P2P_PING = 0xd3 as const;
export const RTC_P2P_PONG = 0xd4 as const;
export const RTC_P2P_CUSTOM = 0xd5 as const;

export const DEFAULT_RTC_REDUNDANCY_K = 6 as const;
export const MIN_RTC_REDUNDANCY_K = 1 as const;
export const MAX_RTC_REDUNDANCY_K = 16 as const;
export const MAX_RTC_DATACHANNEL_BYTES = 16384 as const;
export const MAX_RTC_CUSTOM_PAYLOAD_BYTES = 4096 as const;

export interface RtcInputBundleEntry<TCmd extends BaseSimCommand> {
  readonly tick: number;
  readonly commands: readonly TCmd[];
}

export interface RtcInputBundlePayload<TCmd extends BaseSimCommand> {
  readonly branchId: number;
  readonly senderSlot: number;
  readonly entries: readonly RtcInputBundleEntry<TCmd>[];
}

export interface RtcTickBundleEncodeEntry<TCmd extends BaseSimCommand> {
  readonly tick: number;
  readonly commands: readonly TCmd[];
  /** Optional precomputed FNV-1a hash of the canonical encoded `commandsBlob`; verified if provided. */
  readonly commandsBlobHash?: number;
}

export interface RtcTickBundleEncodePayload<TCmd extends BaseSimCommand> {
  readonly branchId: number;
  readonly senderSlot: number;
  readonly entries: readonly RtcTickBundleEncodeEntry<TCmd>[];
}

export interface RtcTickBundleEntry<TCmd extends BaseSimCommand> {
  readonly tick: number;
  readonly commands: readonly TCmd[];
  /** Verified unsigned 32-bit FNV-1a hash of the canonical encoded `commandsBlob`. */
  readonly commandsBlobHash: number;
}

export interface RtcTickBundlePayload<TCmd extends BaseSimCommand> {
  readonly branchId: number;
  readonly senderSlot: number;
  readonly entries: readonly RtcTickBundleEntry<TCmd>[];
}

export interface RtcPingPayload {
  readonly branchId: number;
  readonly senderSlot: number;
  readonly seq: number;
  /** Truncated unsigned 32-bit monotonic client timestamp in milliseconds. */
  readonly clientSendMs: number;
}

export interface RtcPongPayload {
  readonly branchId: number;
  readonly senderSlot: number;
  readonly seq: number;
  /** Echoed client timestamp in milliseconds (`u32`). */
  readonly clientSendMs: number;
}

export interface RtcCustomPayload {
  readonly branchId: number;
  readonly senderSlot: number;
  readonly customOpcode: number;
  readonly payload: Uint8Array;
}

export type RtcPeerFrame<TCmd extends BaseSimCommand> =
  | ({
      readonly type: 'inputBundle';
    } & RtcInputBundlePayload<TCmd>)
  | ({
      readonly type: 'tickBundle';
    } & RtcTickBundlePayload<TCmd>)
  | ({
      readonly type: 'ping';
    } & RtcPingPayload)
  | ({
      readonly type: 'pong';
    } & RtcPongPayload)
  | ({
      readonly type: 'custom';
    } & RtcCustomPayload);

export interface RtcSlidingTickEntry<T> {
  readonly tick: number;
  readonly value: T;
}

export function validateRtcRedundancyK(k: number): number {
  if (
    !Number.isInteger(k) ||
    k < MIN_RTC_REDUNDANCY_K ||
    k > MAX_RTC_REDUNDANCY_K
  ) {
    throw new RangeError(
      `Invalid RTC redundancy K: ${k} (expected integer in ${MIN_RTC_REDUNDANCY_K}..${MAX_RTC_REDUNDANCY_K})`,
    );
  }
  return k;
}

/**
 * Bounded, strictly-ascending `K`-tick sliding window for unordered DataChannel
 * redundant input bundles (`0xd1`) and verified tick-tail gossip (`0xd2`).
 */
export class RtcSlidingTickWindow<T> {
  public readonly capacity: number;
  private readonly items: { tick: number; value: T }[] = [];

  public constructor(capacity: number = DEFAULT_RTC_REDUNDANCY_K) {
    this.capacity = validateRtcRedundancyK(capacity);
  }

  public get size(): number {
    return this.items.length;
  }

  public get oldestTick(): number | null {
    const first = this.items[0];
    return first !== undefined ? first.tick : null;
  }

  public get newestTick(): number | null {
    const last = this.items[this.items.length - 1];
    return last !== undefined ? last.tick : null;
  }

  public push(tick: number, value: T): boolean {
    assertU32(tick, 'rtcWindow.tick');
    const cleanTick = tick >>> 0;
    const len = this.items.length;
    if (len === 0) {
      this.items.push({ tick: cleanTick, value });
      return true;
    }

    const last = this.items[len - 1];
    if (last !== undefined && cleanTick > last.tick) {
      this.items.push({ tick: cleanTick, value });
      if (this.items.length > this.capacity) {
        this.items.shift();
      }
      return true;
    }

    // Binary search for exact update or out-of-order insertion inside active window
    let lo = 0;
    let hi = len - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const item = this.items[mid];
      if (item === undefined) break;
      if (item.tick === cleanTick) {
        item.value = value;
        return true;
      }
      if (item.tick < cleanTick) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    // Stale tick older than current full window
    if (lo === 0 && len >= this.capacity) {
      return false;
    }

    this.items.splice(lo, 0, { tick: cleanTick, value });
    if (this.items.length > this.capacity) {
      this.items.shift();
    }
    return true;
  }

  public get(tick: number): T | undefined {
    if (!Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) {
      return undefined;
    }
    const cleanTick = tick >>> 0;
    let lo = 0;
    let hi = this.items.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const item = this.items[mid];
      if (item === undefined) break;
      if (item.tick === cleanTick) {
        return item.value;
      }
      if (item.tick < cleanTick) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return undefined;
  }

  public has(tick: number): boolean {
    return this.get(tick) !== undefined;
  }

  public pruneThrough(tickInclusive: number): number {
    assertU32(tickInclusive, 'rtcWindow.tickInclusive');
    const cleanTick = tickInclusive >>> 0;
    let dropCount = 0;
    while (dropCount < this.items.length) {
      const item = this.items[dropCount];
      if (item === undefined || item.tick > cleanTick) {
        break;
      }
      dropCount++;
    }
    if (dropCount > 0) {
      this.items.splice(0, dropCount);
    }
    return dropCount;
  }

  public entries(): readonly RtcSlidingTickEntry<T>[] {
    return this.items.map((item) => ({ tick: item.tick, value: item.value }));
  }

  public clear(): void {
    this.items.length = 0;
  }
}

// --- Stateless Unordered DataChannel Frame Encoders ---

export function encodeRtcPingFrame(
  payload: RtcPingPayload,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): Uint8Array {
  assertU32(payload.branchId, 'rtcPing.branchId');
  assertByteRange(payload.senderSlot, 1, maxPlayers, 'rtcPing.senderSlot');
  assertU32(payload.seq, 'rtcPing.seq');
  assertU32(payload.clientSendMs, 'rtcPing.clientSendMs');

  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  out[0] = RTC_P2P_PING;
  out[1] = payload.senderSlot & 0xff;
  out[2] = 0;
  out[3] = 0;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint32(8, payload.seq >>> 0, true);
  view.setUint32(12, payload.clientSendMs >>> 0, true);
  return out;
}

export function encodeRtcPongFrame(
  payload: RtcPongPayload,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): Uint8Array {
  assertU32(payload.branchId, 'rtcPong.branchId');
  assertByteRange(payload.senderSlot, 1, maxPlayers, 'rtcPong.senderSlot');
  assertU32(payload.seq, 'rtcPong.seq');
  assertU32(payload.clientSendMs, 'rtcPong.clientSendMs');

  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  out[0] = RTC_P2P_PONG;
  out[1] = payload.senderSlot & 0xff;
  out[2] = 0;
  out[3] = 0;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint32(8, payload.seq >>> 0, true);
  view.setUint32(12, payload.clientSendMs >>> 0, true);
  return out;
}

export function encodeRtcCustomFrame(
  payload: RtcCustomPayload,
  maxPlayers: number = MAX_SUPPORTED_PLAYERS,
): Uint8Array {
  assertU32(payload.branchId, 'rtcCustom.branchId');
  assertByteRange(payload.senderSlot, 1, maxPlayers, 'rtcCustom.senderSlot');
  assertByteRange(payload.customOpcode, 0, 255, 'rtcCustom.customOpcode');
  if (payload.payload.byteLength > MAX_RTC_CUSTOM_PAYLOAD_BYTES) {
    throw new RangeError(
      `Invalid rtcCustom payload byteLength: ${payload.payload.byteLength} (max ${MAX_RTC_CUSTOM_PAYLOAD_BYTES})`,
    );
  }

  const out = new Uint8Array(10 + payload.payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = RTC_P2P_CUSTOM;
  out[1] = payload.senderSlot & 0xff;
  out[2] = payload.customOpcode & 0xff;
  out[3] = 0;
  view.setUint32(4, payload.branchId >>> 0, true);
  view.setUint16(8, payload.payload.byteLength, true);
  out.set(payload.payload, 10);
  return out;
}

// --- Codec-Bound Unordered DataChannel Bundle Codecs ---

export interface RtcFramesCodecDeps<TConfig, TCmd extends BaseSimCommand> {
  readonly maxPlayers: number;
  encodeTickCommands(commands: readonly TCmd[], config?: TConfig): Uint8Array;
  decodeTickCommands(bytes: Uint8Array, tick: number, config?: TConfig): TCmd[];
}

export interface RtcFrameCodecs<TConfig, TCmd extends BaseSimCommand> {
  encodeRtcInputBundleFrame(
    payload: RtcInputBundlePayload<TCmd>,
    config?: TConfig,
  ): Uint8Array;
  encodeRtcTickBundleFrame(
    payload: RtcTickBundleEncodePayload<TCmd>,
    config?: TConfig,
  ): Uint8Array;
  encodeRtcPingFrame(payload: RtcPingPayload): Uint8Array;
  encodeRtcPongFrame(payload: RtcPongPayload): Uint8Array;
  encodeRtcCustomFrame(payload: RtcCustomPayload): Uint8Array;
  decodeRtcPeerFrame(bytes: Uint8Array, config?: TConfig): RtcPeerFrame<TCmd>;
}

const EMPTY_TICK_COMMANDS_BLOB = new Uint8Array([0]);

function byteArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createRtcFrameCodecs<TConfig, TCmd extends BaseSimCommand>(
  deps: RtcFramesCodecDeps<TConfig, TCmd>,
): RtcFrameCodecs<TConfig, TCmd> {
  if (
    !Number.isInteger(deps.maxPlayers) ||
    deps.maxPlayers < 1 ||
    deps.maxPlayers > MAX_SUPPORTED_PLAYERS
  ) {
    throw new RangeError(
      `Invalid maxPlayers: ${String(deps.maxPlayers)} (expected integer in 1..${MAX_SUPPORTED_PLAYERS})`,
    );
  }
  return {
    encodeRtcInputBundleFrame(
      payload: RtcInputBundlePayload<TCmd>,
      config?: TConfig,
    ): Uint8Array {
      assertU32(payload.branchId, 'rtcInputBundle.branchId');
      assertByteRange(
        payload.senderSlot,
        1,
        deps.maxPlayers,
        'rtcInputBundle.senderSlot',
      );
      validateRtcRedundancyK(payload.entries.length);

      const writer = new BinaryWriter(64);
      writer.writeByte(RTC_P2P_INPUT_BUNDLE);
      writer.writeByte(payload.senderSlot);
      writer.writeByte(payload.entries.length);
      writer.writeByte(0);
      writer.writeU32LE(payload.branchId);

      let prevTick = -1;
      for (let i = 0; i < payload.entries.length; i++) {
        const entry = payload.entries[i];
        if (entry === undefined) {
          throw new RangeError(`Undefined rtcInputBundle entry at index ${i}`);
        }
        assertU32(entry.tick, 'rtcInputBundle.entry.tick');
        const cleanTick = entry.tick >>> 0;
        if (i > 0 && cleanTick <= prevTick) {
          throw new RangeError(
            `rtcInputBundle ticks must be strictly ascending (${cleanTick} <= ${prevTick})`,
          );
        }
        prevTick = cleanTick;
        const commandsBlob =
          entry.commands.length === 0
            ? EMPTY_TICK_COMMANDS_BLOB
            : deps.encodeTickCommands(entry.commands, config);
        writer.writeVarintU32(cleanTick);
        writer.writeVarintU32(commandsBlob.byteLength);
        writer.writeBytes(commandsBlob);
        if (writer.byteLength > MAX_RTC_DATACHANNEL_BYTES) {
          throw new RangeError(
            `rtcInputBundle frame (${writer.byteLength} B) exceeds MAX_RTC_DATACHANNEL_BYTES (${MAX_RTC_DATACHANNEL_BYTES})`,
          );
        }
      }

      return writer.toUint8Array();
    },

    encodeRtcTickBundleFrame(
      payload: RtcTickBundleEncodePayload<TCmd>,
      config?: TConfig,
    ): Uint8Array {
      assertU32(payload.branchId, 'rtcTickBundle.branchId');
      assertByteRange(
        payload.senderSlot,
        1,
        deps.maxPlayers,
        'rtcTickBundle.senderSlot',
      );
      validateRtcRedundancyK(payload.entries.length);

      const writer = new BinaryWriter(96);
      writer.writeByte(RTC_P2P_TICK_BUNDLE);
      writer.writeByte(payload.senderSlot);
      writer.writeByte(payload.entries.length);
      writer.writeByte(0);
      writer.writeU32LE(payload.branchId);

      let prevTick = -1;
      for (let i = 0; i < payload.entries.length; i++) {
        const entry = payload.entries[i];
        if (entry === undefined) {
          throw new RangeError(`Undefined rtcTickBundle entry at index ${i}`);
        }
        assertU32(entry.tick, 'rtcTickBundle.entry.tick');
        const cleanTick = entry.tick >>> 0;
        if (i > 0 && cleanTick <= prevTick) {
          throw new RangeError(
            `rtcTickBundle ticks must be strictly ascending (${cleanTick} <= ${prevTick})`,
          );
        }
        prevTick = cleanTick;
        const commandsBlob =
          entry.commands.length === 0
            ? EMPTY_TICK_COMMANDS_BLOB
            : deps.encodeTickCommands(entry.commands, config);
        const computedHash = fnv1aBytes(commandsBlob);
        if (entry.commandsBlobHash !== undefined) {
          assertU32(entry.commandsBlobHash, 'rtcTickBundle.entry.commandsBlobHash');
          if ((entry.commandsBlobHash >>> 0) !== computedHash) {
            throw new RangeError(
              `rtcTickBundle entry hash mismatch at tick ${cleanTick}: expected 0x${computedHash.toString(16)}, got 0x${(entry.commandsBlobHash >>> 0).toString(16)}`,
            );
          }
        }
        writer.writeVarintU32(cleanTick);
        writer.writeU32LE(computedHash);
        writer.writeVarintU32(commandsBlob.byteLength);
        writer.writeBytes(commandsBlob);
        if (writer.byteLength + 4 > MAX_RTC_DATACHANNEL_BYTES) {
          throw new RangeError(
            `rtcTickBundle frame (${writer.byteLength + 4} B) exceeds MAX_RTC_DATACHANNEL_BYTES (${MAX_RTC_DATACHANNEL_BYTES})`,
          );
        }
      }

      const body = writer.toUint8Array();
      const checksum = fnv1aBytes(body);
      const out = new Uint8Array(body.byteLength + 4);
      out.set(body, 0);
      new DataView(out.buffer).setUint32(body.byteLength, checksum, true);
      return out;
    },

    encodeRtcPingFrame(payload: RtcPingPayload): Uint8Array {
      return encodeRtcPingFrame(payload, deps.maxPlayers);
    },

    encodeRtcPongFrame(payload: RtcPongPayload): Uint8Array {
      return encodeRtcPongFrame(payload, deps.maxPlayers);
    },

    encodeRtcCustomFrame(payload: RtcCustomPayload): Uint8Array {
      return encodeRtcCustomFrame(payload, deps.maxPlayers);
    },

    decodeRtcPeerFrame(bytes: Uint8Array, config?: TConfig): RtcPeerFrame<TCmd> {
      if (bytes.byteLength < 1) {
        throw new RangeError('Empty RTC peer binary frame');
      }
      if (bytes.byteLength > MAX_RTC_DATACHANNEL_BYTES) {
        throw new RangeError(
          `RTC peer frame (${bytes.byteLength} B) exceeds MAX_RTC_DATACHANNEL_BYTES (${MAX_RTC_DATACHANNEL_BYTES})`,
        );
      }

      const tag = bytes[0] ?? 0;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

      switch (tag) {
        case RTC_P2P_INPUT_BUNDLE: {
          if (bytes.byteLength < 8) {
            throw new RangeError(
              `Truncated rtcInputBundle frame header (${bytes.byteLength} B)`,
            );
          }
          const senderSlot = bytes[1] ?? 0;
          assertByteRange(
            senderSlot,
            1,
            deps.maxPlayers,
            'rtcInputBundle.senderSlot',
          );
          const entryCount = validateRtcRedundancyK(bytes[2] ?? 0);
          const reserved = bytes[3] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(
              `Non-zero rtcInputBundle reserved byte: ${reserved}`,
            );
          }
          const branchId = view.getUint32(4, true);
          const reader = new BinaryReader(bytes, 8);
          const entries: RtcInputBundleEntry<TCmd>[] = [];
          let prevTick = -1;
          for (let i = 0; i < entryCount; i++) {
            const tick = reader.readVarintU32();
            if (i > 0 && tick <= prevTick) {
              throw new RangeError(
                `rtcInputBundle ticks must be strictly ascending (${tick} <= ${prevTick})`,
              );
            }
            prevTick = tick;
            const blobLen = reader.readVarintU32();
            if (blobLen === 0 || blobLen > reader.remaining()) {
              throw new RangeError(
                `Invalid rtcInputBundle entry blobLen=${blobLen} (remaining=${reader.remaining()})`,
              );
            }
            const blob = reader.readBytes(blobLen);
            const commands = deps.decodeTickCommands(blob, tick, config);
            entries.push({ tick, commands });
          }
          if (reader.remaining() !== 0) {
            throw new RangeError(
              `rtcInputBundle frame has ${reader.remaining()} trailing byte(s)`,
            );
          }
          return {
            type: 'inputBundle',
            branchId,
            senderSlot,
            entries,
          };
        }

        case RTC_P2P_TICK_BUNDLE: {
          if (bytes.byteLength < 12) {
            throw new RangeError(
              `Truncated rtcTickBundle frame (${bytes.byteLength} B)`,
            );
          }
          const bodyLen = bytes.byteLength - 4;
          const expectedChecksum = fnv1aBytes(bytes, 0, bodyLen);
          const claimedChecksum = view.getUint32(bodyLen, true);
          if (claimedChecksum !== expectedChecksum) {
            throw new RangeError(
              `rtcTickBundle frame checksum mismatch: expected 0x${expectedChecksum.toString(16)}, got 0x${claimedChecksum.toString(16)}`,
            );
          }

          const senderSlot = bytes[1] ?? 0;
          assertByteRange(
            senderSlot,
            1,
            deps.maxPlayers,
            'rtcTickBundle.senderSlot',
          );
          const entryCount = validateRtcRedundancyK(bytes[2] ?? 0);
          const reserved = bytes[3] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(
              `Non-zero rtcTickBundle reserved byte: ${reserved}`,
            );
          }
          const branchId = view.getUint32(4, true);
          const reader = new BinaryReader(bytes.subarray(0, bodyLen), 8);
          const entries: RtcTickBundleEntry<TCmd>[] = [];
          let prevTick = -1;
          for (let i = 0; i < entryCount; i++) {
            const tick = reader.readVarintU32();
            if (i > 0 && tick <= prevTick) {
              throw new RangeError(
                `rtcTickBundle ticks must be strictly ascending (${tick} <= ${prevTick})`,
              );
            }
            prevTick = tick;
            const claimedBlobHash = reader.readU32LE();
            const blobLen = reader.readVarintU32();
            if (blobLen === 0 || blobLen > reader.remaining()) {
              throw new RangeError(
                `Invalid rtcTickBundle entry blobLen=${blobLen} (remaining=${reader.remaining()})`,
              );
            }
            const blob = reader.readBytes(blobLen);
            const actualBlobHash = fnv1aBytes(blob);
            if (actualBlobHash !== claimedBlobHash) {
              throw new RangeError(
                `rtcTickBundle entry hash mismatch at tick ${tick}: expected 0x${actualBlobHash.toString(16)}, got 0x${claimedBlobHash.toString(16)}`,
              );
            }
            const commands = deps.decodeTickCommands(blob, tick, config);
            const canonicalBlob =
              commands.length === 0
                ? EMPTY_TICK_COMMANDS_BLOB
                : deps.encodeTickCommands(commands, config);
            if (!byteArraysEqual(blob, canonicalBlob)) {
              throw new RangeError(
                `rtcTickBundle entry at tick ${tick} is not canonically encoded`,
              );
            }
            entries.push({ tick, commands, commandsBlobHash: actualBlobHash });
          }
          if (reader.remaining() !== 0) {
            throw new RangeError(
              `rtcTickBundle frame has ${reader.remaining()} trailing byte(s)`,
            );
          }
          return {
            type: 'tickBundle',
            branchId,
            senderSlot,
            entries,
          };
        }

        case RTC_P2P_PING: {
          if (bytes.byteLength !== 16) {
            throw new RangeError(
              `Invalid rtcPing frame length: ${bytes.byteLength}`,
            );
          }
          const senderSlot = bytes[1] ?? 0;
          assertByteRange(senderSlot, 1, deps.maxPlayers, 'rtcPing.senderSlot');
          if ((bytes[2] ?? 0) !== 0 || (bytes[3] ?? 0) !== 0) {
            throw new RangeError('Non-zero rtcPing reserved bytes');
          }
          return {
            type: 'ping',
            branchId: view.getUint32(4, true),
            senderSlot,
            seq: view.getUint32(8, true),
            clientSendMs: view.getUint32(12, true),
          };
        }

        case RTC_P2P_PONG: {
          if (bytes.byteLength !== 16) {
            throw new RangeError(
              `Invalid rtcPong frame length: ${bytes.byteLength}`,
            );
          }
          const senderSlot = bytes[1] ?? 0;
          assertByteRange(senderSlot, 1, deps.maxPlayers, 'rtcPong.senderSlot');
          if ((bytes[2] ?? 0) !== 0 || (bytes[3] ?? 0) !== 0) {
            throw new RangeError('Non-zero rtcPong reserved bytes');
          }
          return {
            type: 'pong',
            branchId: view.getUint32(4, true),
            senderSlot,
            seq: view.getUint32(8, true),
            clientSendMs: view.getUint32(12, true),
          };
        }

        case RTC_P2P_CUSTOM: {
          if (bytes.byteLength < 10) {
            throw new RangeError(
              `Truncated rtcCustom frame header (${bytes.byteLength} B)`,
            );
          }
          const senderSlot = bytes[1] ?? 0;
          assertByteRange(senderSlot, 1, deps.maxPlayers, 'rtcCustom.senderSlot');
          const customOpcode = bytes[2] ?? 0;
          const reserved = bytes[3] ?? 0;
          if (reserved !== 0) {
            throw new RangeError(
              `Non-zero rtcCustom reserved byte: ${reserved}`,
            );
          }
          const payloadByteLen = view.getUint16(8, true);
          if (
            payloadByteLen > MAX_RTC_CUSTOM_PAYLOAD_BYTES ||
            bytes.byteLength !== 10 + payloadByteLen
          ) {
            throw new RangeError(
              `Invalid rtcCustom frame length: ${bytes.byteLength} (payloadByteLength=${payloadByteLen})`,
            );
          }
          return {
            type: 'custom',
            branchId: view.getUint32(4, true),
            senderSlot,
            customOpcode,
            payload: bytes.slice(10, 10 + payloadByteLen),
          };
        }

        default:
          throw new RangeError(
            `Unknown RTC peer binary frame opcode: 0x${tag.toString(16)}`,
          );
      }
    },
  };
}
