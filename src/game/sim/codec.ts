import {
  MAX_COMMANDS_PER_TICK,
  MAX_REPLAY_TICK_GROUPS,
  MAX_REPLAY_TOTAL_COMMANDS,
  MAX_VARINT_U32_BYTES,
  assertReplayI32,
  assertReplayU32,
  createCommandStreamCodec,
  createReplayCodec,
  decodeVarintU32,
  encodeVarintU32,
  isValidSemver as isValidEngineSemver,
  sortCommandsIfNeeded,
  zigzagDecodeI32,
  zigzagEncodeI32,
} from '../../engine/sim/replayCodec.ts';
import type {
  CommandPacket,
  DecodedReplay,
  EncodeReplayInput,
  ReplayCodec,
  ReplayHeader,
  VarintDecodeResult,
} from '../../engine/sim/replayCodec.ts';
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

export {
  MAX_COMMANDS_PER_TICK,
  MAX_REPLAY_TICK_GROUPS,
  MAX_REPLAY_TOTAL_COMMANDS,
  MAX_VARINT_U32_BYTES,
  decodeVarintU32,
  encodeVarintU32,
  sortCommandsIfNeeded,
  zigzagDecodeI32,
  zigzagEncodeI32,
};
export type { ReplayCodec, VarintDecodeResult };

/** Canonical binary byte size of a serialized 25-field little-endian SwarmSimConfig block. */
export const SWARM_CONFIG_BYTE_LENGTH = 100 as const;

/** Binary replay magic "SWMR" (Swarm Replay) in little-endian u32. */
export const SWMR_MAGIC = 0x524d5753 as const;
export const SWMR_FORMAT_VERSION = 1 as const;
export const SWMR_MAX_SIM_VERSION_BYTES = 64 as const;
export const MAX_SWMR_FINAL_TICK = 262144 as const;
export const MAX_SWMR_REPLAY_BYTES = 524288 as const;

export type SwmrReplayHeader = ReplayHeader<SwarmSimConfig>;
export type SwmrReplay = DecodedReplay<SwarmSimConfig, SwarmCommand>;
export type EncodeSwmrReplayInput = EncodeReplayInput<SwarmSimConfig, SwarmCommand>;
export type SwarmCommandPacket = CommandPacket<SwarmCommand>;

const CTRL_KIND_MASK = 0x07 as const;
const CTRL_HAS_COORDS = 0x08 as const;
const CTRL_HAS_ARG0 = 0x10 as const;
const CTRL_HAS_ARG1 = 0x20 as const;
const CTRL_RESERVED_MASK = 0xc0 as const;

const MAX_U32 = 0xffffffff as const;

function isKnownCommandKind(kind: number): boolean {
  return (
    kind === CMD_PLACE_BUILDING ||
    kind === CMD_REMOVE_BUILDING ||
    kind === CMD_SPAWN_SWARM ||
    kind === CMD_CLEAR_UNITS
  );
}

function assertValidSwarmCommand(cmd: SwarmCommand, config?: SwarmSimConfig): void {
  assertReplayU32(cmd.tick, 'command.tick');
  assertReplayU32(cmd.seq, 'command.seq');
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
  assertReplayI32(cmd.tileX, 'command.tileX');
  assertReplayI32(cmd.tileY, 'command.tileY');
  assertReplayI32(cmd.arg0, 'command.arg0');
  assertReplayI32(cmd.arg1, 'command.arg1');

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

  const view = new DataView(
    out.buffer,
    out.byteOffset + byteOffset,
    SWARM_CONFIG_BYTE_LENGTH,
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

const SWARM_COMMAND_STREAM_CODEC = createCommandStreamCodec<
  SwarmSimConfig,
  SwarmCommand
>({
  minCommandWireBytes: 3,
  validateCommand: assertValidSwarmCommand,
  writeCommand(writer, cmd, seqDelta) {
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
  },
  readCommand(reader, tick, prevSeq, prevPlayerId, indexInTick, config) {
    const ctrl = reader.readByte();
    if ((ctrl & CTRL_RESERVED_MASK) !== 0) {
      throw new RangeError(
        `Non-zero reserved bits in command control byte: 0x${ctrl.toString(16)}`,
      );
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
    if (indexInTick > 0 && seqDelta === 0 && playerId < prevPlayerId) {
      throw new RangeError(
        `Non-canonical playerId order (${playerId} < ${prevPlayerId}) on equal seq ${nextSeq}`,
      );
    }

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
    return cmd;
  },
});

export function encodeCommandPacket(
  packet: SwarmCommandPacket,
  config?: SwarmSimConfig,
): Uint8Array {
  return SWARM_COMMAND_STREAM_CODEC.encodeCommandPacket(packet, config);
}

export function decodeCommandPacket(
  bytes: Uint8Array,
  config?: SwarmSimConfig,
): SwarmCommandPacket {
  return SWARM_COMMAND_STREAM_CODEC.decodeCommandPacket(bytes, config);
}

export function encodeTickCommands(
  commands: readonly SwarmCommand[],
  config?: SwarmSimConfig,
): Uint8Array {
  return SWARM_COMMAND_STREAM_CODEC.encodeTickCommands(commands, config);
}

export function decodeTickCommands(
  bytes: Uint8Array,
  tick: number,
  config?: SwarmSimConfig,
): SwarmCommand[] {
  return SWARM_COMMAND_STREAM_CODEC.decodeTickCommands(bytes, tick, config);
}

export function encodeReplayCommandStream(
  commands: readonly SwarmCommand[],
  config?: SwarmSimConfig,
): Uint8Array {
  return SWARM_COMMAND_STREAM_CODEC.encodeReplayCommandStream(commands, config);
}

export function decodeReplayCommandStream(
  bytes: Uint8Array,
  config?: SwarmSimConfig,
): SwarmCommand[] {
  return SWARM_COMMAND_STREAM_CODEC.decodeReplayCommandStream(bytes, config);
}

export function isValidSemver(version: string): boolean {
  return isValidEngineSemver(version, SWMR_MAX_SIM_VERSION_BYTES);
}

export const SWMR_REPLAY_CODEC: ReplayCodec<SwarmSimConfig, SwarmCommand> =
  createReplayCodec<SwarmSimConfig, SwarmCommand>({
    magic: SWMR_MAGIC,
    formatVersion: SWMR_FORMAT_VERSION,
    defaultSimVersion: SIM_VERSION,
    maxSimVersionBytes: SWMR_MAX_SIM_VERSION_BYTES,
    maxFinalTick: MAX_SWMR_FINAL_TICK,
    maxReplayBytes: MAX_SWMR_REPLAY_BYTES,
    fixedConfigByteLength: SWARM_CONFIG_BYTE_LENGTH,
    label: 'SWMR',
    encodeConfig: (cfg) => writeSwarmConfigLE(cfg),
    decodeConfig: (bytes, byteOffset) => readSwarmConfigLE(bytes, byteOffset ?? 0),
    configsEqual: swarmConfigsEqual,
    encodeCommandStream: encodeReplayCommandStream,
    decodeCommandStream: decodeReplayCommandStream,
  });

export function inspectSwmrHeader(bytes: Uint8Array): SwmrReplayHeader {
  return SWMR_REPLAY_CODEC.inspectHeader(bytes);
}

export function encodeSwmrReplay(input: EncodeSwmrReplayInput): Uint8Array {
  return SWMR_REPLAY_CODEC.encode(input);
}

export function decodeSwmrReplay(
  bytes: Uint8Array,
  expectedConfig?: SwarmSimConfig,
): SwmrReplay {
  return SWMR_REPLAY_CODEC.decode(bytes, expectedConfig);
}
