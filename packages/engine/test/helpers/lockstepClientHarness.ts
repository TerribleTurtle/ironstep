import {
  createLockstepProtocolCodec,
} from '../../src/protocol/index.ts';
import { WorkerHost } from '../../src/runtime/workerHost.ts';
import type { WorkerLike } from '../../src/runtime/workerHost.ts';
import { WorkerRuntime } from '../../src/runtime/workerRuntime.ts';
import type {
  HostToWorkerMessage,
  WorkerToHostMessage,
} from '../../src/runtime/workerRuntime.ts';
import {
  FNV1A_OFFSET_BASIS,
  createStateDigest,
  fnv1aI32,
  fnv1aU32,
} from '../../src/sim/hash.ts';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
  createReplayCodec,
} from '../../src/sim/replayCodec.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../../src/sim/types.ts';

export interface ArenaConfig extends BaseSimConfig {
  readonly tickHz: 60;
  readonly arenaRadius: number;
  readonly maxPlayers: number;
  readonly turbo: boolean;
}

export interface ArenaCommand extends BaseSimCommand {
  readonly dx: number;
  readonly dy: number;
}

export interface ArenaHud {
  readonly x: number;
  readonly y: number;
}

export type ArenaSlotLabel = 'motion' | 'energy' | 'score' | 'rng' | 'rules';
export const ARENA_DIGEST_LABELS = ['motion', 'energy', 'score', 'rng', 'rules'] as const;

export type ArenaCustomC2S = { readonly type: 'pingTag'; readonly tag: number };
export type ArenaCustomS2C = { readonly type: 'pongTag'; readonly tag: number };

export const CUSTOM_C2S_PING = 0x41 as const;
export const CUSTOM_S2C_PONG = 0x51 as const;

export function encodeArenaConfig(cfg: ArenaConfig): Uint8Array {
  // Variable-size 9-byte config (intentionally !== 100 bytes to prove u16 length-prefixed framing)
  const w = new BinaryWriter(9);
  w.writeByte(cfg.tickHz);
  w.writeU32LE(cfg.arenaRadius);
  w.writeByte(cfg.maxPlayers);
  w.writeByte(cfg.turbo ? 1 : 0);
  w.writeU16LE(0xa55a);
  return w.toUint8Array();
}

export function decodeArenaConfig(bytes: Uint8Array, byteOffset = 0): ArenaConfig {
  const r = new BinaryReader(bytes, byteOffset);
  const hz = r.readByte();
  if (hz !== 60) {
    throw new RangeError(`Expected 60 Hz arena config, got ${hz}`);
  }
  const arenaRadius = r.readU32LE();
  const maxPlayers = r.readByte();
  const turbo = r.readByte() === 1;
  const marker = r.readU16LE();
  if (marker !== 0xa55a) {
    throw new RangeError(`Invalid arena config marker: 0x${marker.toString(16)}`);
  }
  return { tickHz: 60, arenaRadius, maxPlayers, turbo };
}

export const ARENA_CMD_STREAM = createCommandStreamCodec<ArenaConfig, ArenaCommand>({
  validateCommand(cmd) {
    if (cmd.playerId < 1 || cmd.playerId > 4) {
      throw new RangeError(`Invalid arena playerId: ${cmd.playerId}`);
    }
  },
  writeCommand(writer, cmd, seqDelta) {
    writer.writeVarintU32(seqDelta);
    writer.writeByte(cmd.playerId);
    writer.writeByte(cmd.kind);
    writer.writeZigZagI32(cmd.dx);
    writer.writeZigZagI32(cmd.dy);
  },
  readCommand(reader, tick, prevSeq, _prevPlayerId, indexInTick) {
    const seqDelta = reader.readVarintU32();
    const seq = indexInTick === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const playerId = reader.readByte();
    const kind = reader.readByte();
    const dx = reader.readZigZagI32();
    const dy = reader.readZigZagI32();
    return { tick, seq, playerId, kind, dx, dy };
  },
});

export const ARENA_REPLAY_CODEC = createReplayCodec<ArenaConfig, ArenaCommand>({
  magic: 0x50525241,
  formatVersion: 1,
  defaultSimVersion: '1.0.0',
  label: 'ARRP',
  encodeConfig: encodeArenaConfig,
  decodeConfig: (slice) => decodeArenaConfig(slice, 0),
  configsEqual: (a, b) =>
    a.tickHz === b.tickHz &&
    a.arenaRadius === b.arenaRadius &&
    a.maxPlayers === b.maxPlayers &&
    a.turbo === b.turbo,
  encodeCommandStream: ARENA_CMD_STREAM.encodeReplayCommandStream,
  decodeCommandStream: ARENA_CMD_STREAM.decodeReplayCommandStream,
});

export const ARENA_PROTOCOL = createLockstepProtocolCodec<
  ArenaConfig,
  ArenaCommand,
  ArenaSlotLabel,
  0 | 1,
  ArenaCustomC2S,
  ArenaCustomS2C
>({
  maxPlayers: 4,
  wsSubprotocol: 'arena.v1',
  keepalivePing: 'ar:ping',
  keepalivePong: 'ar:pong',
  catchupMagic: 0x42435241,
  digestSlotLabels: ARENA_DIGEST_LABELS,
  isValidMatchStatus: (raw): raw is 0 | 1 => raw === 0 || raw === 1,
  encodeConfig: encodeArenaConfig,
  decodeConfig: (slice) => decodeArenaConfig(slice, 0),
  encodeCommandPacket: ARENA_CMD_STREAM.encodeCommandPacket,
  decodeCommandPacket: ARENA_CMD_STREAM.decodeCommandPacket,
  encodeTickCommands: ARENA_CMD_STREAM.encodeTickCommands,
  decodeTickCommands: ARENA_CMD_STREAM.decodeTickCommands,
  decodeCustomClientFrame(opcode, bytes) {
    if (opcode !== CUSTOM_C2S_PING || bytes.byteLength !== 3) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { type: 'pingTag', tag: view.getUint16(1, true) };
  },
  decodeCustomServerFrame(opcode, bytes) {
    if (opcode !== CUSTOM_S2C_PONG || bytes.byteLength !== 3) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { type: 'pongTag', tag: view.getUint16(1, true) };
  },
});

export class ArenaSim implements SimModule<ArenaConfig, ArenaCommand, null, ArenaHud> {
  public readonly simVersion = '1.0.0';
  private seed = 0;
  private tick = 0;
  private branchId = 0;
  private posX = 0;
  private posY = 0;
  private cfg: ArenaConfig = {
    tickHz: 60,
    arenaRadius: 500,
    maxPlayers: 2,
    turbo: false,
  };

  public init(nextSeed: number, nextCfg: ArenaConfig): void {
    this.seed = nextSeed >>> 0;
    this.cfg = nextCfg;
    this.tick = 0;
    this.branchId = 0;
    this.posX = 0;
    this.posY = 0;
  }

  public getTick(): number {
    return this.tick;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public getPosition(): ArenaHud {
    return { x: this.posX, y: this.posY };
  }

  public step(targetTick: number, commands: readonly ArenaCommand[]): void {
    this.tick = targetTick >>> 0;
    const mult = this.cfg.turbo ? 2 : 1;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      this.posX = (this.posX + cmd.dx * mult) | 0;
      this.posY = (this.posY + cmd.dy * mult) | 0;
    }
  }

  public serialize(): Uint8Array {
    const w = new BinaryWriter(29);
    w.writeU32LE(this.seed);
    w.writeU32LE(this.tick);
    w.writeU32LE(this.branchId);
    w.writeI32LE(this.posX);
    w.writeI32LE(this.posY);
    w.writeBytes(encodeArenaConfig(this.cfg));
    return w.toUint8Array();
  }

  public deserialize(bytes: Uint8Array): void {
    const r = new BinaryReader(bytes);
    this.seed = r.readU32LE();
    this.tick = r.readU32LE();
    this.branchId = r.readU32LE();
    this.posX = r.readI32LE();
    this.posY = r.readI32LE();
    this.cfg = decodeArenaConfig(r.readBytes(9));
  }

  public hash(): StateDigest {
    let motion: number = FNV1A_OFFSET_BASIS;
    motion = fnv1aI32(fnv1aI32(fnv1aU32(motion, this.tick), this.posX), this.posY);
    const rules = fnv1aU32(
      fnv1aI32(FNV1A_OFFSET_BASIS, this.cfg.arenaRadius),
      this.cfg.turbo ? 1 : 0,
    );
    return createStateDigest(motion, 0x11, 0x22, this.seed, rules);
  }

  public packRenderFrame(_unitBuf: ArrayBuffer): PackedFrameMeta<null, ArenaHud> {
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: 0,
      worldVersion: 1,
      worldDelta: null,
      hud: { x: this.posX, y: this.posY },
      hashes: this.hash(),
    };
  }
}

export function createInMemoryHost(
  onFrame: (
    sessionId: number,
    tick: number,
    branchId: number,
    hashes: StateDigest,
  ) => void,
): {
  readonly host: WorkerHost<ArenaConfig, ArenaCommand, null, ArenaHud>;
  dispose(): void;
} {
  let onMsg:
    | ((event: {
        readonly data: WorkerToHostMessage<null, ArenaHud, ArenaCommand>;
      }) => void)
    | null = null;
  const fakeWorker: WorkerLike<ArenaConfig, ArenaCommand, null, ArenaHud> = {
    get onmessage() {
      return onMsg;
    },
    set onmessage(fn) {
      onMsg = fn;
    },
    onerror: null,
    postMessage(msg: HostToWorkerMessage<ArenaConfig, ArenaCommand>) {
      runtime.handleMessage(msg);
    },
    terminate() {
      runtime.dispose();
    },
  };
  const runtime = new WorkerRuntime(new ArenaSim(), {
    postMessage(msg: WorkerToHostMessage<null, ArenaHud, ArenaCommand>) {
      onMsg?.({ data: msg });
    },
  });
  const host = new WorkerHost(fakeWorker, {
    onFrame(frame, telemetry) {
      onFrame(
        telemetry.sessionId,
        frame.meta.tick,
        frame.meta.branchId,
        frame.meta.hashes,
      );
    },
  });
  return {
    host,
    dispose() {
      host.dispose();
    },
  };
}
