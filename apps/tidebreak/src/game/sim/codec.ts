import {
  createCommandStreamCodec,
  createReplayCodec,
  zigzagDecodeI32,
  zigzagEncodeI32,
} from '@terribleturtles/ironstep/sim';
import {
  CMD_DROP_BOMB,
  CMD_DROP_LURE,
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  MAX_GRID_SIZE,
  MAX_STRUCTURES,
  MAX_TIDEBREAK_PLAYERS,
  SNAPSHOT_HEADER_BYTES,
  TIDEBREAK_SNAPSHOT_MAGIC,
  TIDEBREAK_SNAPSHOT_VERSION,
  TIDEBREAK_TICK_HZ,
  computeTidebreakSnapshotBytes,
  isValidTidebreakMatchStatus,
  validateTidebreakConfig,
} from './config.ts';
import type { TidebreakCommand, TidebreakConfig } from './config.ts';

export const TIDEBREAK_CONFIG_WIRE_BYTES = 14 as const;
const MAX_CMD_BRUSH_RADIUS = 16 as const;

export function isValidTidebreakCommandKind(kind: number): boolean {
  return (
    kind === CMD_PAINT_WALL ||
    kind === CMD_ERASE_WALL ||
    kind === CMD_SET_BEACON ||
    kind === CMD_PLACE_SPAWNER ||
    kind === CMD_PLACE_TURRET ||
    kind === CMD_DROP_BOMB ||
    kind === CMD_DROP_LURE
  );
}

export function encodeTidebreakConfig(config: TidebreakConfig): Uint8Array {
  const v = validateTidebreakConfig(config);
  const out = new Uint8Array(TIDEBREAK_CONFIG_WIRE_BYTES);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, v.tickHz);
  dv.setUint8(1, v.playerCount);
  dv.setUint16(2, v.gridSize, true);
  dv.setUint32(4, v.maxUnits >>> 0, true);
  dv.setUint32(8, v.initialUnits >>> 0, true);
  dv.setUint16(12, 0, true);
  return out;
}

export function decodeTidebreakConfig(
  bytes: Uint8Array,
  offset = 0,
): TidebreakConfig {
  if (offset < 0 || offset + TIDEBREAK_CONFIG_WIRE_BYTES > bytes.byteLength) {
    throw new RangeError(
      `TidebreakConfig truncated: need ${TIDEBREAK_CONFIG_WIRE_BYTES} B at offset ${offset}, have ${bytes.byteLength}`,
    );
  }
  const dv = new DataView(
    bytes.buffer,
    bytes.byteOffset + offset,
    TIDEBREAK_CONFIG_WIRE_BYTES,
  );
  const tickHz = dv.getUint8(0);
  const playerCount = dv.getUint8(1);
  const gridSize = dv.getUint16(2, true);
  const maxUnits = dv.getUint32(4, true);
  const initialUnits = dv.getUint32(8, true);
  const reserved = dv.getUint16(12, true);
  if (reserved !== 0) {
    throw new RangeError(`TidebreakConfig non-zero reserved field: ${reserved}`);
  }
  const v = validateTidebreakConfig({
    tickHz,
    playerCount,
    gridSize,
    maxUnits,
    initialUnits,
  });
  return {
    tickHz: v.tickHz,
    playerCount: v.playerCount,
    gridSize: v.gridSize,
    maxUnits: v.maxUnits,
    initialUnits: v.initialUnits,
  };
}

export function tidebreakConfigsEqual(
  a: TidebreakConfig,
  b: TidebreakConfig,
): boolean {
  return (
    (a.tickHz ?? TIDEBREAK_TICK_HZ) === (b.tickHz ?? TIDEBREAK_TICK_HZ) &&
    a.gridSize === b.gridSize &&
    a.maxUnits === b.maxUnits
  );
}

export const TIDEBREAK_CMD_CODEC = createCommandStreamCodec<
  TidebreakConfig,
  TidebreakCommand
>({
  validateCommand(cmd, config) {
    if (
      !Number.isInteger(cmd.playerId) ||
      cmd.playerId < 1 ||
      cmd.playerId > MAX_TIDEBREAK_PLAYERS
    ) {
      throw new RangeError(`Invalid TidebreakCommand playerId: ${cmd.playerId}`);
    }
    if (!Number.isInteger(cmd.kind) || !isValidTidebreakCommandKind(cmd.kind)) {
      throw new RangeError(`Invalid TidebreakCommand kind: ${cmd.kind}`);
    }
    const maxCoord = config !== undefined ? config.gridSize : MAX_GRID_SIZE;
    if (
      !Number.isInteger(cmd.argA) ||
      cmd.argA < 0 ||
      cmd.argA > maxCoord ||
      !Number.isInteger(cmd.argB) ||
      cmd.argB < 0 ||
      cmd.argB > maxCoord ||
      !Number.isInteger(cmd.argC) ||
      cmd.argC < 0 ||
      cmd.argC > MAX_CMD_BRUSH_RADIUS
    ) {
      throw new RangeError(
        `Invalid TidebreakCommand args: (${cmd.argA}, ${cmd.argB}, ${cmd.argC})`,
      );
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeVarintU32(zigzagEncodeI32(cmd.argA | 0));
    w.writeVarintU32(zigzagEncodeI32(cmd.argB | 0));
    w.writeVarintU32(zigzagEncodeI32(cmd.argC | 0));
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    const playerId = r.readByte();
    const kind = r.readByte();
    const argA = zigzagDecodeI32(r.readVarintU32());
    const argB = zigzagDecodeI32(r.readVarintU32());
    const argC = zigzagDecodeI32(r.readVarintU32());
    return {
      tick,
      seq: idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0,
      playerId,
      kind,
      argA,
      argB,
      argC,
    };
  },
});

export const TIDEBREAK_REPLAY_CODEC = createReplayCodec<
  TidebreakConfig,
  TidebreakCommand
>({
  encodeConfig: encodeTidebreakConfig,
  decodeConfig: (bytes) => {
    if (bytes.byteLength !== TIDEBREAK_CONFIG_WIRE_BYTES) {
      throw new RangeError(
        `Expected ${TIDEBREAK_CONFIG_WIRE_BYTES} B TidebreakConfig, got ${bytes.byteLength}`,
      );
    }
    return decodeTidebreakConfig(bytes, 0);
  },
  configsEqual: tidebreakConfigsEqual,
  encodeCommandStream: TIDEBREAK_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: TIDEBREAK_CMD_CODEC.decodeReplayCommandStream,
});

export function inspectTidebreakSnapshotHeader(blob: Uint8Array): {
  readonly seed: number;
  readonly tick: number;
  readonly config: TidebreakConfig;
} {
  if (blob.byteLength < SNAPSHOT_HEADER_BYTES) {
    throw new RangeError(`Tidebreak snapshot too small: ${blob.byteLength} B`);
  }
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const magic = dv.getUint32(0, true);
  const version = dv.getUint32(4, true);
  if (magic !== TIDEBREAK_SNAPSHOT_MAGIC || version !== TIDEBREAK_SNAPSHOT_VERSION) {
    throw new RangeError(
      `Invalid Tidebreak snapshot magic/version: 0x${magic.toString(16)} v${version}`,
    );
  }
  const tick = dv.getUint32(8, true);
  const seed = dv.getUint32(16, true);
  const gridSize = dv.getUint32(36, true);
  const maxUnits = dv.getUint32(40, true);
  const tickHz = dv.getUint32(44, true);
  const activeUnits = dv.getUint32(48, true);
  const structureCount = dv.getUint32(52, true);
  const matchStatus = dv.getUint32(76, true);
  const reserved = dv.getUint32(100, true);

  validateTidebreakConfig({ tickHz, gridSize, maxUnits, initialUnits: maxUnits });
  if (
    activeUnits > maxUnits ||
    structureCount > MAX_STRUCTURES ||
    !isValidTidebreakMatchStatus(matchStatus) ||
    reserved !== 0
  ) {
    throw new RangeError('Invalid Tidebreak snapshot header bounds');
  }
  const expectedBytes = computeTidebreakSnapshotBytes(gridSize, activeUnits);
  if (blob.byteLength !== expectedBytes) {
    throw new RangeError(
      `Tidebreak snapshot length mismatch: got ${blob.byteLength} B, expected ${expectedBytes} B`,
    );
  }

  return {
    seed,
    tick,
    config: {
      tickHz,
      gridSize,
      maxUnits,
      initialUnits: maxUnits,
    },
  };
}
