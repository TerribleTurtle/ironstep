import {
  MAX_COMMANDS_PER_TICK,
  MAX_REPLAY_TICK_GROUPS,
  MAX_REPLAY_TOTAL_COMMANDS,
  MAX_VARINT_U32_BYTES,
  assertReplayU32,
  createCommandStreamCodec,
  createReplayCodec,
  decodeVarintU32,
  encodeVarintU32,
  isValidSemver as isValidEngineSemver,
  sortCommandsIfNeeded,
} from '@terribleturtles/ironstep/sim';
import type {
  CommandPacket,
  DecodedReplay,
  EncodeReplayInput,
  ReplayCodec,
  ReplayHeader,
  VarintDecodeResult,
} from '@terribleturtles/ironstep/sim';
import {
  CMD_INPUT_DELTA,
  CMD_LAG_SHIELD,
  MAX_PLAYER_COUNT,
  MIN_PLAYER_COUNT,
  SIM_VERSION,
  isValidStageLayout,
  validateNullSwarmConfig,
} from './config.ts';
import type { NullSwarmCommand, NullSwarmConfig } from './config.ts';

export {
  MAX_COMMANDS_PER_TICK,
  MAX_REPLAY_TICK_GROUPS,
  MAX_REPLAY_TOTAL_COMMANDS,
  MAX_VARINT_U32_BYTES,
  decodeVarintU32,
  encodeVarintU32,
  sortCommandsIfNeeded,
};
export type { ReplayCodec, VarintDecodeResult };

/** Canonical binary byte size of a serialized 11-field little-endian NullSwarmConfig block. */
export const NULLSWARM_CONFIG_BYTE_LENGTH = 44 as const;

/** Binary replay magic "NSWM" (Null Swarm Replay) in little-endian u32. */
export const NSWM_MAGIC = 0x4d57534e as const;
export const NSWM_FORMAT_VERSION = 1 as const;
export const NSWM_MAX_SIM_VERSION_BYTES = 64 as const;
/** Up to 3 hours at 30 Hz (`324,000` ticks). */
export const MAX_NSWM_FINAL_TICK = 324_000 as const;
export const MAX_NSWM_REPLAY_BYTES = 524_288 as const;

export type NswmReplayHeader = ReplayHeader<NullSwarmConfig>;
export type NswmReplay = DecodedReplay<NullSwarmConfig, NullSwarmCommand>;
export type EncodeNswmReplayInput = EncodeReplayInput<
  NullSwarmConfig,
  NullSwarmCommand
>;
export type NullSwarmCommandPacket = CommandPacket<NullSwarmCommand>;

const MAX_U32 = 0xffffffff as const;

export function assertValidNullSwarmCommand(
  cmd: NullSwarmCommand,
  config?: NullSwarmConfig,
): void {
  assertReplayU32(cmd.tick, 'command.tick');
  assertReplayU32(cmd.seq, 'command.seq');
  const maxSlot = config !== undefined ? config.playerCount : MAX_PLAYER_COUNT;
  if (
    !Number.isInteger(cmd.playerId) ||
    cmd.playerId < MIN_PLAYER_COUNT ||
    cmd.playerId > maxSlot
  ) {
    throw new RangeError(`Invalid command.playerId: ${cmd.playerId}`);
  }
  const rawKind: number = cmd.kind;
  if (cmd.kind === CMD_INPUT_DELTA) {
    if (
      !Number.isInteger(cmd.inputByte) ||
      cmd.inputByte < 0 ||
      cmd.inputByte > 0xff
    ) {
      throw new RangeError(`Invalid command.inputByte: ${cmd.inputByte}`);
    }
    return;
  }
  if (cmd.kind === CMD_LAG_SHIELD) {
    if (typeof cmd.active !== 'boolean') {
      throw new RangeError(`Invalid command.active: ${String(cmd.active)}`);
    }
    return;
  }
  throw new RangeError(`Invalid command.kind: ${String(rawKind)}`);
}

/** Serialize all 11 `NullSwarmConfig` fields into a canonical 44-byte little-endian block. */
export function writeNullSwarmConfigLE(
  config: NullSwarmConfig,
  target?: Uint8Array,
  byteOffset = 0,
): Uint8Array {
  validateNullSwarmConfig(config);

  const out = target ?? new Uint8Array(NULLSWARM_CONFIG_BYTE_LENGTH);
  if (
    !Number.isInteger(byteOffset) ||
    byteOffset < 0 ||
    byteOffset + NULLSWARM_CONFIG_BYTE_LENGTH > out.byteLength
  ) {
    throw new RangeError(
      `writeNullSwarmConfigLE target buffer too small at offset ${byteOffset} (need ${NULLSWARM_CONFIG_BYTE_LENGTH} bytes, have ${out.byteLength})`,
    );
  }

  const view = new DataView(
    out.buffer,
    out.byteOffset + byteOffset,
    NULLSWARM_CONFIG_BYTE_LENGTH,
  );
  let off = 0;
  const writeI32 = (val: number): void => {
    view.setInt32(off, val | 0, true);
    off += 4;
  };
  const writeU32 = (val: number): void => {
    view.setUint32(off, val >>> 0, true);
    off += 4;
  };

  writeI32(config.tickHz);
  writeI32(config.width);
  writeI32(config.height);
  writeI32(config.maxEnemies);
  writeI32(config.maxProjectiles);
  writeI32(config.maxPickups);
  writeI32(config.playerCount);
  writeI32(config.startingHp);
  writeI32(config.startingRebootCharges);
  writeU32(config.rulesFlags);
  writeI32(config.stageLayout);

  return out;
}

/** Decode and validate a canonical 44-byte little-endian `NullSwarmConfig` block. */
export function readNullSwarmConfigLE(
  bytes: Uint8Array,
  byteOffset = 0,
): NullSwarmConfig {
  if (
    !Number.isInteger(byteOffset) ||
    byteOffset < 0 ||
    byteOffset + NULLSWARM_CONFIG_BYTE_LENGTH > bytes.byteLength
  ) {
    throw new RangeError(
      `readNullSwarmConfigLE truncated buffer at offset ${byteOffset} (need ${NULLSWARM_CONFIG_BYTE_LENGTH} bytes, have ${bytes.byteLength})`,
    );
  }

  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset + byteOffset,
    NULLSWARM_CONFIG_BYTE_LENGTH,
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

  const tickHz = readI32();
  const width = readI32();
  const height = readI32();
  const maxEnemies = readI32();
  const maxProjectiles = readI32();
  const maxPickups = readI32();
  const playerCount = readI32();
  const startingHp = readI32();
  const startingRebootCharges = readI32();
  const rulesFlags = readU32();
  const rawStageLayout = readI32();
  if (!isValidStageLayout(rawStageLayout)) {
    throw new RangeError(`NullSwarmConfig invalid stageLayout: ${rawStageLayout}`);
  }

  const config: NullSwarmConfig = Object.freeze({
    tickHz,
    width,
    height,
    maxEnemies,
    maxProjectiles,
    maxPickups,
    playerCount,
    startingHp,
    startingRebootCharges,
    rulesFlags,
    stageLayout: rawStageLayout,
  });

  validateNullSwarmConfig(config);
  return config;
}

export function nullSwarmConfigsEqual(
  a: NullSwarmConfig,
  b: NullSwarmConfig,
): boolean {
  return (
    a.tickHz === b.tickHz &&
    a.width === b.width &&
    a.height === b.height &&
    a.maxEnemies === b.maxEnemies &&
    a.maxProjectiles === b.maxProjectiles &&
    a.maxPickups === b.maxPickups &&
    a.playerCount === b.playerCount &&
    a.startingHp === b.startingHp &&
    a.startingRebootCharges === b.startingRebootCharges &&
    a.rulesFlags === b.rulesFlags &&
    a.stageLayout === b.stageLayout
  );
}

/**
 * Compact wire codec for 1-byte `inputByte` and server-emitted `CMD_LAG_SHIELD` commands:
 * `[header=(playerId<<1)|kindBit: varint][seqDelta: varint][payload: u8]` (3 bytes typical per event).
 */
const NULLSWARM_COMMAND_STREAM_CODEC = createCommandStreamCodec<
  NullSwarmConfig,
  NullSwarmCommand
>({
  minCommandWireBytes: 3,
  validateCommand: assertValidNullSwarmCommand,
  writeCommand(writer, cmd, seqDelta) {
    const kindBit = cmd.kind === CMD_LAG_SHIELD ? 1 : 0;
    writer.writeVarintU32((cmd.playerId << 1) | kindBit);
    writer.writeVarintU32(seqDelta);
    writer.writeByte(
      cmd.kind === CMD_LAG_SHIELD ? (cmd.active ? 1 : 0) : cmd.inputByte & 0xff,
    );
  },
  readCommand(reader, tick, prevSeq, prevPlayerId, indexInTick, config) {
    const header = reader.readVarintU32();
    const kindBit = header & 1;
    const playerId = header >>> 1;
    const maxSlot = config !== undefined ? config.playerCount : MAX_PLAYER_COUNT;
    if (playerId < MIN_PLAYER_COUNT || playerId > maxSlot) {
      throw new RangeError(`Invalid wire command playerId: ${playerId}`);
    }

    const seqDelta = reader.readVarintU32();
    const nextSeq = prevSeq + seqDelta;
    if (nextSeq > MAX_U32) {
      throw new RangeError(
        `Wire command seq overflow (${prevSeq} + ${seqDelta} > ${MAX_U32})`,
      );
    }
    if (indexInTick > 0 && seqDelta === 0 && playerId < prevPlayerId) {
      throw new RangeError(
        `Non-canonical playerId order (${playerId} < ${prevPlayerId}) on equal seq ${nextSeq}`,
      );
    }

    const payload = reader.readByte();
    if (kindBit === 1) {
      if (payload !== 0 && payload !== 1) {
        throw new RangeError(`Invalid wire lag-shield payload: ${payload}`);
      }
      const cmd: NullSwarmCommand = {
        tick: tick >>> 0,
        seq: nextSeq >>> 0,
        playerId,
        kind: CMD_LAG_SHIELD,
        active: payload === 1,
      };
      assertValidNullSwarmCommand(cmd, config);
      return cmd;
    }

    const cmd: NullSwarmCommand = {
      tick: tick >>> 0,
      seq: nextSeq >>> 0,
      playerId,
      kind: CMD_INPUT_DELTA,
      inputByte: payload,
    };
    assertValidNullSwarmCommand(cmd, config);
    return cmd;
  },
});

export function encodeCommandPacket(
  packet: NullSwarmCommandPacket,
  config?: NullSwarmConfig,
): Uint8Array {
  return NULLSWARM_COMMAND_STREAM_CODEC.encodeCommandPacket(packet, config);
}

export function decodeCommandPacket(
  bytes: Uint8Array,
  config?: NullSwarmConfig,
): NullSwarmCommandPacket {
  return NULLSWARM_COMMAND_STREAM_CODEC.decodeCommandPacket(bytes, config);
}

export function encodeTickCommands(
  commands: readonly NullSwarmCommand[],
  config?: NullSwarmConfig,
): Uint8Array {
  return NULLSWARM_COMMAND_STREAM_CODEC.encodeTickCommands(commands, config);
}

export function decodeTickCommands(
  bytes: Uint8Array,
  tick: number,
  config?: NullSwarmConfig,
): NullSwarmCommand[] {
  return NULLSWARM_COMMAND_STREAM_CODEC.decodeTickCommands(bytes, tick, config);
}

export function encodeReplayCommandStream(
  commands: readonly NullSwarmCommand[],
  config?: NullSwarmConfig,
): Uint8Array {
  return NULLSWARM_COMMAND_STREAM_CODEC.encodeReplayCommandStream(
    commands,
    config,
  );
}

export function decodeReplayCommandStream(
  bytes: Uint8Array,
  config?: NullSwarmConfig,
): NullSwarmCommand[] {
  return NULLSWARM_COMMAND_STREAM_CODEC.decodeReplayCommandStream(
    bytes,
    config,
  );
}

export function isValidSemver(version: string): boolean {
  return isValidEngineSemver(version, NSWM_MAX_SIM_VERSION_BYTES);
}

export const NSWM_REPLAY_CODEC: ReplayCodec<NullSwarmConfig, NullSwarmCommand> =
  createReplayCodec<NullSwarmConfig, NullSwarmCommand>({
    magic: NSWM_MAGIC,
    formatVersion: NSWM_FORMAT_VERSION,
    defaultSimVersion: SIM_VERSION,
    maxSimVersionBytes: NSWM_MAX_SIM_VERSION_BYTES,
    maxFinalTick: MAX_NSWM_FINAL_TICK,
    maxReplayBytes: MAX_NSWM_REPLAY_BYTES,
    label: 'NSWM',
    encodeConfig: (cfg) => writeNullSwarmConfigLE(cfg),
    decodeConfig: (bytes, byteOffset) => readNullSwarmConfigLE(bytes, byteOffset ?? 0),
    configsEqual: nullSwarmConfigsEqual,
    encodeCommandStream: encodeReplayCommandStream,
    decodeCommandStream: decodeReplayCommandStream,
  });

export function inspectNswmHeader(bytes: Uint8Array): NswmReplayHeader {
  return NSWM_REPLAY_CODEC.inspectHeader(bytes);
}

export function encodeNswmReplay(input: EncodeNswmReplayInput): Uint8Array {
  return NSWM_REPLAY_CODEC.encode(input);
}

export function decodeNswmReplay(
  bytes: Uint8Array,
  expectedConfig?: NullSwarmConfig,
): NswmReplay {
  return NSWM_REPLAY_CODEC.decode(bytes, expectedConfig);
}
