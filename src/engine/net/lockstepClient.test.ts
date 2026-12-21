import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  bytesToHex,
  createLockstepProtocolCodec,
  resolveLockstepTickIntervals,
} from '../protocol/index.ts';
import { WorkerHost } from '../runtime/workerHost.ts';
import type { WorkerLike } from '../runtime/workerHost.ts';
import { WorkerRuntime } from '../runtime/workerRuntime.ts';
import type {
  HostToWorkerMessage,
  WorkerToHostMessage,
} from '../runtime/workerRuntime.ts';
import {
  FNV1A_OFFSET_BASIS,
  createStateDigest,
  fnv1aI32,
  fnv1aU32,
} from '../sim/hash.ts';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
  createReplayCodec,
  stepReplayTicks,
} from '../sim/replayCodec.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/types.ts';
import { LockstepClient, TabTokenLease } from './index.ts';
import type {
  LockstepClientAdapter,
  RoomSocketConnection,
  RoomSocketHandlers,
  TabBroadcastChannel,
} from './index.ts';

interface ArenaConfig extends BaseSimConfig {
  readonly tickHz: 60;
  readonly arenaRadius: number;
  readonly maxPlayers: number;
  readonly turbo: boolean;
}

interface ArenaCommand extends BaseSimCommand {
  readonly dx: number;
  readonly dy: number;
}

interface ArenaHud {
  readonly x: number;
  readonly y: number;
}

type ArenaSlotLabel = 'motion' | 'energy' | 'score' | 'rng' | 'rules';
const ARENA_DIGEST_LABELS = ['motion', 'energy', 'score', 'rng', 'rules'] as const;

type ArenaCustomC2S = { readonly type: 'pingTag'; readonly tag: number };
type ArenaCustomS2C = { readonly type: 'pongTag'; readonly tag: number };

const CUSTOM_C2S_PING = 0x41 as const;
const CUSTOM_S2C_PONG = 0x51 as const;

function encodeArenaConfig(cfg: ArenaConfig): Uint8Array {
  // Variable-size 9-byte config (intentionally !== 100 bytes to prove u16 length-prefixed framing)
  const w = new BinaryWriter(9);
  w.writeByte(cfg.tickHz);
  w.writeU32LE(cfg.arenaRadius);
  w.writeByte(cfg.maxPlayers);
  w.writeByte(cfg.turbo ? 1 : 0);
  w.writeU16LE(0xa55a);
  return w.toUint8Array();
}

function decodeArenaConfig(bytes: Uint8Array, byteOffset = 0): ArenaConfig {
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

const ARENA_CMD_STREAM = createCommandStreamCodec<ArenaConfig, ArenaCommand>({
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

const ARENA_REPLAY_CODEC = createReplayCodec<ArenaConfig, ArenaCommand>({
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

const ARENA_PROTOCOL = createLockstepProtocolCodec<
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

class ArenaSim implements SimModule<ArenaConfig, ArenaCommand, null, ArenaHud> {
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

function createInMemoryHost(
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
  const fakeWorker: WorkerLike<ArenaConfig, ArenaCommand, null, ArenaHud> = {
    onmessage: null,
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
      fakeWorker.onmessage?.(new MessageEvent('message', { data: msg }));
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

describe('LockstepClient 60 Hz non-TD map-free adapter & length-prefixed framing', () => {
  it('hydrates 9-byte length-prefixed catch-up v3, scales heartbeats/snapshots to 60 Hz (120/900), routes custom frames, and exports verifiable generic replays', async () => {
    expect(resolveLockstepTickIntervals(60)).toEqual({
      heartbeatIntervalTicks: 120,
      metaPersistIntervalTicks: 600,
      snapshotUploadIntervalTicks: 900,
    });

    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 1200,
      maxPlayers: 2,
      turbo: true,
    };
    const token = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const sentFrames: Uint8Array[] = [];
    const socketRig: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const receivedCustomPongs: number[] = [];

    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      tabChannelName: 'arena.tabs.v1',
      tabMessagePrefix: 'ar',
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };

    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      { readonly sessionToken?: string },
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;

    const { host, dispose: disposeHost } = createInMemoryHost(
      (sessionId, tick, branchId, hashes) => {
        clientRef?.notifySimFrame(sessionId, tick, branchId, hashes, 0);
      },
    );

    const catchupBytes = ARENA_PROTOCOL.encodeCatchupBundle({
      simVersion: '1.0.0',
      seed: 9001,
      config: arenaCfg,
      branchId: 0,
      currentTick: 0,
      paused: false,
      matchStatus: 0,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });

    const client = new LockstepClient(host, adapter, {
      baseOrigin: 'http://arena.test',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'arena-60hz',
            slot: 1,
            playerUid: 'uid-host',
            sessionToken: token,
            role: 'host',
            simVersion: '1.0.0',
            seed: 9001,
            configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: 0,
          });
        }
        const copy = new Uint8Array(catchupBytes.byteLength);
        copy.set(catchupBytes);
        return new Response(copy.buffer, { status: 200 });
      },
      openSocketFn: async (
        _wsUrl,
        protocols,
        handlers,
      ): Promise<RoomSocketConnection> => {
        expect(protocols[0]).toBe('arena.v1');
        socketRig.handlers = handlers;
        handlers.onOpen();
        return {
          send(data) {
            if (data instanceof Uint8Array) {
              sentFrames.push(data);
            }
          },
          close() {
            // no-op
          },
        };
      },
      onCustomServerFrame: (frame) => {
        if (frame.type === 'pongTag') {
          receivedCustomPongs.push(frame.tag);
        }
      },
    });
    clientRef = client;

    const connected = await client.connect('arena-60hz');
    expect(connected.phase).toBe('connected');
    expect(connected.config).toEqual(arenaCfg);

    const activeHandlers = socketRig.handlers;
    if (activeHandlers === null) {
      throw new Error('Expected openSocketFn to capture RoomSocketHandlers');
    }

    // Deliver 9-byte length-prefixed WS_S2C_WELCOME and 120 authoritative 60 Hz ticks
    activeHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b01,
        uploaderSlot: 1,
        seed: 9001,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );

    for (let t = 1; t <= 120; t++) {
      const cmds: ArenaCommand[] =
        t === 1
          ? [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 3, dy: -2 }]
          : [];
      const { frame } = ARENA_PROTOCOL.encodeServerTickFrame(0, t, cmds, arenaCfg);
      activeHandlers.onMessage(frame);
    }

    // At 60 Hz, tick 40 must NOT emit a 20 Hz heartbeat; first periodic heartbeat fires at tick 120 (2 s * 60 Hz)!
    const heartbeats = sentFrames
      .map((raw) => ARENA_PROTOCOL.decodeClientWsFrame(raw, arenaCfg))
      .filter((f) => f.type === 'heartbeat');
    expect(heartbeats).toHaveLength(1);
    expect(heartbeats[0]?.tick).toBe(120);

    // Custom C2S & S2C extension frames round-trip cleanly
    const pingFrame = new Uint8Array([CUSTOM_C2S_PING, 0x34, 0x12]);
    expect(client.sendCustomHostFrame(pingFrame)).toBe(true);
    expect(
      ARENA_PROTOCOL.decodeClientWsFrame(
        sentFrames[sentFrames.length - 1] ?? new Uint8Array(),
        arenaCfg,
      ),
    ).toEqual({ type: 'pingTag', tag: 0x1234 });

    activeHandlers.onMessage(new Uint8Array([CUSTOM_S2C_PONG, 0x78, 0x56]));
    expect(receivedCustomPongs).toEqual([0x5678]);

    // Export length-prefixed generic replay and verify deterministic rootHash via stepReplayTicks
    const exportedReplay = await client.exportFullReplay();
    expect(exportedReplay.tick).toBe(120);
    expect(exportedReplay.usedCatchupHistory).toBe(false);

    const decodedReplay = ARENA_REPLAY_CODEC.decode(exportedReplay.bytes);
    expect(decodedReplay.config).toEqual(arenaCfg);
    expect(decodedReplay.commands).toEqual([
      { tick: 1, seq: 0, playerId: 1, kind: 1, dx: 3, dy: -2 },
    ]);

    const verifySim = new ArenaSim();
    stepReplayTicks(verifySim, decodedReplay);
    expect(verifySim.hash().root).toBe(decodedReplay.claimedRootHash);
    expect(verifySim.getPosition()).toEqual({ x: 6, y: -4 });

    client.dispose();
    disposeHost();
  });

  it('isolates custom TabTokenLease channel names and message prefixes across tabs', async () => {
    const listeners = new Set<(ev: { readonly data: unknown }) => void>();
    const openedChannels: string[] = [];
    const createChannel = (name: string): TabBroadcastChannel => {
      openedChannels.push(name);
      return {
        postMessage(data) {
          for (const listener of listeners) {
            listener({ data });
          }
        },
        addEventListener(_type, listener) {
          listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          listeners.delete(listener);
        },
        close() {
          // no-op
        },
      };
    };

    const tabA = new TabTokenLease({
      createTabChannel: createChannel,
      channelName: 'arena.tabs.v1',
      messagePrefix: 'ar',
      tabId: 'tab-a',
    });
    const tabB = new TabTokenLease({
      createTabChannel: createChannel,
      channelName: 'arena.tabs.v1',
      messagePrefix: 'ar',
      tabId: 'tab-b',
    });

    tabA.claim('room-1', 'deadbeef', true);
    const claimed = await tabB.probe('room-1', 'deadbeef', () => false);
    expect(claimed).toBe(true);
    expect(openedChannels).toEqual(['arena.tabs.v1', 'arena.tabs.v1']);

    tabA.dispose();
    tabB.dispose();
  });
});
