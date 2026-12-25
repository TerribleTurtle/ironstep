import { describe, expect, it } from 'vitest';
import type { RoomBugBundle } from '../protocol/index.ts';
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
  fnv1aBytes,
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
import {
  LockstepClient,
  TabTokenLease,
  createLockstepHostBridge,
  defaultOpenBrowserSocket,
} from './index.ts';
import type {
  ClientDiagnosticBugBundle,
  CreateRtcPeerConnectionFn,
  LockstepClientAdapter,
  RollbackSimHost,
  RoomSocketConnection,
  RoomSocketHandlers,
  RtcDataChannelInitLike,
  RtcDataChannelLike,
  RtcIceCandidateLike,
  RtcPeerConnectionLike,
  RtcSessionDescriptionLike,
  TabBroadcastChannel,
} from './index.ts';
import type { PeerLinkState } from '../sim/types.ts';
import { DirectSimHost } from '../runtime/directSimHost.ts';
import type { RuntimeScheduler, RuntimeTimerHandle } from '../runtime/workerRuntime.ts';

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

  it('auto-freezes the first ClientDiagnosticBugBundle in the background on desyncAlert before disconnect/reset clears local state', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 400,
      maxPlayers: 2,
      turbo: false,
    };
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
      { readonly seed?: number },
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;
    const { host, dispose: disposeHost } = createInMemoryHost(
      (sessionId, tick, branchId, hashes) => {
        clientRef?.notifySimFrame(sessionId, tick, branchId, hashes, 0);
      },
    );
    const socketRig: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const bugBundleResolvers: Array<(res: Response) => void> = [];
    let bugBundleFetchCount = 0;

    const serverBugBundle: RoomBugBundle<ArenaSlotLabel> = {
      roomId: 'arena-desync-freeze',
      simVersion: '1.0.0',
      seed: 555,
      configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
      branchId: 0,
      currentTick: 3,
      replayStreamHex: bytesToHex(
        ARENA_CMD_STREAM.encodeReplayCommandStream(
          [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 2, dy: 1 }],
          arenaCfg,
        ),
      ),
      desync: {
        branchId: 0,
        tick: 3,
        slotA: 1,
        slotB: 2,
        subsystem: 'motion',
        hashesA: createStateDigest(1, 2, 3, 4, 5),
        hashesB: createStateDigest(9, 2, 3, 4, 5),
      },
      safeSpots: [],
    };

    const frozenCallbacks: ClientDiagnosticBugBundle<ArenaSlotLabel>[] = [];
    const client = new LockstepClient<
      ArenaConfig,
      ArenaCommand,
      { readonly seed?: number },
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    >(host, adapter, {
      baseOrigin: 'https://arena.example.test',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      onDesyncBundleFrozen: (bundle) => {
        frozenCallbacks.push(bundle);
      },
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return Response.json({
            roomId: 'arena-desync-freeze',
            slot: 1,
            playerUid: 'uid-freeze-1',
            sessionToken: 'c'.repeat(32),
            role: 'host',
            simVersion: '1.0.0',
            seed: 555,
            configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
          });
        }
        if (input.includes('/catchup')) {
          const bytes = ARENA_PROTOCOL.encodeCatchupBundle({
            simVersion: '1.0.0',
            seed: 555,
            config: arenaCfg,
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
            snapshot: null,
            tickCommands: [],
            safeSpots: [],
          });
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          return new Response(copy.buffer, {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          });
        }
        if (input.endsWith('/bug-bundle')) {
          bugBundleFetchCount += 1;
          return await new Promise<Response>((resolve) => {
            bugBundleResolvers.push(resolve);
          });
        }
        throw new Error(`Unexpected fetch URL: ${input}`);
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        socketRig.handlers = handlers;
        handlers.onOpen();
        const conn: RoomSocketConnection = {
          send() {
            // no-op
          },
          close() {
            // no-op
          },
        };
        return conn;
      },
    });
    clientRef = client;

    await client.connect('arena-desync-freeze');
    const activeHandlers = socketRig.handlers;
    expect(activeHandlers).not.toBeNull();
    if (activeHandlers === null) return;

    activeHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 555,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );

    const tick3Digest = createStateDigest(11, 22, 33, 44, 55);
    const tick4Digest = createStateDigest(66, 77, 88, 99, 100);
    client.notifyConfirmedTick(1, 3, 0, tick3Digest, LOCKSTEP_MATCH_ACTIVE);
    client.notifyConfirmedTick(1, 4, 0, tick4Digest, LOCKSTEP_MATCH_ACTIVE);

    // Trigger first desyncAlert targeting tick 3, then a duplicate alert (must NOT trigger a 2nd fetch)
    activeHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
        branchId: 0,
        tick: 3,
        slotA: 1,
        slotB: 2,
        subsystem: 'motion',
        hashA: 11,
        hashB: 99,
      }),
    );
    activeHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
        branchId: 0,
        tick: 4,
        slotA: 1,
        slotB: 2,
        subsystem: 'score',
        hashA: 66,
        hashB: 88,
      }),
    );
    expect(bugBundleFetchCount).toBe(1);

    // Wipe live client session state immediately via disconnect() while the fetch is still in flight
    client.disconnect();
    expect(client.getState().phase).toBe('disconnected');
    expect(client.getState().desyncAlert).toBeNull();

    // exportDesyncBugBundle() after disconnect awaits the still-in-flight auto-freeze capture!
    const exportedWhileInFlight = client.exportDesyncBugBundle();

    // Now resolve the background /bug-bundle response
    const firstResolver = bugBundleResolvers.shift();
    expect(firstResolver).toBeDefined();
    firstResolver?.(Response.json(serverBugBundle));

    const frozen = await client.waitForFrozenDesyncBugBundle();
    expect(frozen).not.toBeNull();
    expect(frozenCallbacks).toHaveLength(1);
    expect(client.getFrozenDesyncBugBundle()).toEqual(frozen);
    expect(await exportedWhileInFlight).toEqual(frozen);
    expect(frozen?.clientSlot).toBe(1);
    expect(frozen?.clientTick).toBe(3);
    expect(frozen?.clientBranchId).toBe(0);
    expect(frozen?.clientHashes).toEqual(tick3Digest);
    expect(frozen?.desyncSubsystem).toBe('motion');
    expect(frozen?.serverBundle.roomId).toBe('arena-desync-freeze');

    // Reconnect and verify stale in-flight capture cleared by clearFrozenDesyncBugBundle() cannot clobber a newer alert
    client.clearFrozenDesyncBugBundle();
    expect(client.getFrozenDesyncBugBundle()).toBeNull();
    await client.connect('arena-desync-freeze');
    const secondHandlers = socketRig.handlers;
    expect(secondHandlers).not.toBeNull();
    if (secondHandlers === null) return;
    secondHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 555,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    secondHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
        branchId: 0,
        tick: 3,
        slotA: 1,
        slotB: 2,
        subsystem: 'motion',
        hashA: 11,
        hashB: 99,
      }),
    );
    const staleResolver = bugBundleResolvers.shift();
    expect(staleResolver).toBeDefined();
    client.clearFrozenDesyncBugBundle();
    secondHandlers.onMessage(
      ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
        branchId: 0,
        tick: 4,
        slotA: 1,
        slotB: 2,
        subsystem: 'score',
        hashA: 66,
        hashB: 88,
      }),
    );
    const freshResolver = bugBundleResolvers.shift();
    expect(freshResolver).toBeDefined();
    // Resolve stale capture FIRST -> must be ignored so fresh capture wins!
    staleResolver?.(Response.json(serverBugBundle));
    await Promise.resolve();
    expect(client.getFrozenDesyncBugBundle()).toBeNull();
    freshResolver?.(
      Response.json({
        ...serverBugBundle,
        currentTick: 4,
        desync: { ...serverBugBundle.desync!, tick: 4, subsystem: 'score' },
      }),
    );
    const freshFrozen = await client.waitForFrozenDesyncBugBundle();
    expect(freshFrozen?.desyncSubsystem).toBe('score');
    expect(frozenCallbacks).toHaveLength(2);

    client.dispose();
    disposeHost();
  });

  it('integrates opt-in P2P mesh, early peer hints, verified tick gossip dedup/tamper recovery, custom frames, coverage gating, and branch/reset window flush', async () => {
    // Minimal deterministic mock WebRTC fabric bridging two LockstepClient instances in memory
    class PairDataChannel implements RtcDataChannelLike {
      public readonly label: string;
      public readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
      public binaryType = 'arraybuffer';
      public onopen: (() => void) | null = null;
      public onclose: (() => void) | null = null;
      public onerror: ((event: unknown) => void) | null = null;
      public onmessage: ((event: { readonly data: unknown }) => void) | null = null;
      public peer: PairDataChannel | null = null;

      public constructor(label: string) {
        this.label = label;
      }

      public open(): void {
        if (this.readyState === 'open' || this.readyState === 'closed') return;
        this.readyState = 'open';
        this.onopen?.();
      }

      public send(data: Uint8Array): void {
        if (this.readyState !== 'open') throw new Error('closed');
        if (this.peer !== null && this.peer.readyState === 'open') {
          this.peer.onmessage?.({ data: data.slice() });
        }
      }

      public close(): void {
        if (this.readyState === 'closed') return;
        this.readyState = 'closed';
        this.onclose?.();
      }
    }

    const allPcs: PairPeerConnection[] = [];
    class PairPeerConnection implements RtcPeerConnectionLike {
      public readonly id: number;
      public connectionState = 'new';
      public iceConnectionState = 'new';
      public onicecandidate:
        | ((event: { readonly candidate: RtcIceCandidateLike | null }) => void)
        | null = null;
      public ondatachannel:
        | ((event: { readonly channel: RtcDataChannelLike }) => void)
        | null = null;
      public onconnectionstatechange: (() => void) | null = null;
      public oniceconnectionstatechange: (() => void) | null = null;
      public dc: PairDataChannel | null = null;
      public closed = false;

      public constructor(id: number) {
        this.id = id;
        allPcs.push(this);
      }

      public createDataChannel(
        label: string,
        _init?: RtcDataChannelInitLike,
      ): RtcDataChannelLike {
        const ch = new PairDataChannel(label);
        this.dc = ch;
        return ch;
      }

      public async createOffer(): Promise<RtcSessionDescriptionLike> {
        return { type: 'offer', sdp: `o:${this.id}` };
      }

      public async createAnswer(): Promise<RtcSessionDescriptionLike> {
        return { type: 'answer', sdp: `a:${this.id}` };
      }

      public async setLocalDescription(): Promise<void> {
        this.onicecandidate?.({
          candidate: { candidate: `candidate:${this.id} 1 udp 1 127.0.0.1 900${this.id} typ host` },
        });
      }

      public async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
        if (desc.type === 'answer') {
          const remoteId = Number.parseInt(desc.sdp.split(':')[1] ?? '0', 10);
          const remote = allPcs.find((p) => p.id === remoteId);
          if (remote !== undefined && this.dc !== null && !this.closed && !remote.closed) {
            const rdc = new PairDataChannel(this.dc.label);
            remote.dc = rdc;
            this.dc.peer = rdc;
            rdc.peer = this.dc;
            remote.ondatachannel?.({ channel: rdc });
            this.dc.open();
            rdc.open();
          }
        }
      }

      public async addIceCandidate(): Promise<void> {
        // Accept Trickle ICE candidate
      }

      public close(): void {
        this.closed = true;
        this.dc?.close();
      }
    }

    let nextPcId = 1;
    const createPc: CreateRtcPeerConnectionFn = () => new PairPeerConnection(nextPcId++);

    class SyncFakeScheduler implements RuntimeScheduler {
      public currentMs = 0;
      private nextId = 1;
      private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

      public now(): number {
        return this.currentMs;
      }

      public setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle {
        const id = this.nextId++;
        this.timers.set(id, { dueMs: this.currentMs + Math.max(0, delayMs), cb: callback });
        return { id };
      }

      public clearTimeout(handle: RuntimeTimerHandle): void {
        this.timers.delete(handle.id);
      }

      public advanceBy(ms: number): void {
        const target = this.currentMs + ms;
        while (true) {
          let nextDue = Infinity;
          let nextId: number | null = null;
          for (const [id, entry] of this.timers) {
            if (entry.dueMs <= target && entry.dueMs < nextDue) {
              nextDue = entry.dueMs;
              nextId = id;
            }
          }
          if (nextId === null) break;
          const entry = this.timers.get(nextId);
          this.timers.delete(nextId);
          if (entry !== undefined) {
            this.currentMs = entry.dueMs;
            entry.cb();
          }
        }
        this.currentMs = target;
      }
    }

    const arenaCfg: ArenaConfig = { tickHz: 60, arenaRadius: 200, maxPlayers: 4, turbo: false };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const sched1 = new SyncFakeScheduler();
    const sched2 = new SyncFakeScheduler();

    const sim1 = new ArenaSim();
    const sim2 = new ArenaSim();
    const clientRefs: {
      1: LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C> | null;
      2: LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C> | null;
    } = { 1: null, 2: null };

    const host1 = new DirectSimHost(sim1, {
      scheduler: sched1,
      tickHz: 60,
      onConfirmedTick: (ev) => {
        clientRefs[1]?.notifyConfirmedTick(ev.sessionId, ev.tick, ev.branchId, ev.hashes, LOCKSTEP_MATCH_ACTIVE);
      },
      onFrame: (f, tel) => {
        clientRefs[1]?.notifySimFrame(tel.sessionId, f.meta.tick, f.meta.branchId, f.meta.hashes, LOCKSTEP_MATCH_ACTIVE);
      },
    });
    const host2 = new DirectSimHost(sim2, {
      scheduler: sched2,
      tickHz: 60,
      onConfirmedTick: (ev) => {
        clientRefs[2]?.notifyConfirmedTick(ev.sessionId, ev.tick, ev.branchId, ev.hashes, LOCKSTEP_MATCH_ACTIVE);
      },
      onFrame: (f, tel) => {
        clientRefs[2]?.notifySimFrame(tel.sessionId, f.meta.tick, f.meta.branchId, f.meta.hashes, LOCKSTEP_MATCH_ACTIVE);
      },
    });

    const sockets = new Map<number, RoomSocketHandlers>();
    const peerChanges1: PeerLinkState[] = [];
    const peerHints1: { senderSlot: number; tick: number; commands: readonly ArenaCommand[] }[] = [];
    const customPeerFrames2: { senderSlot: number; opcode: number; payload: Uint8Array }[] = [];
    const errors2: string[] = [];
    let rehydrateFetches2 = 0;

    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };

    const makeFetch = (slot: 1 | 2) => async (input: string) => {
      if (input.includes('/join')) {
        return new Response(
          JSON.stringify({
            roomId: 'p2p-arena',
            slot,
            playerUid: `uid-${slot}`,
            sessionToken: `${slot}`.repeat(64),
            role: slot === 1 ? 'host' : 'guest',
            simVersion: '1.0.0',
            seed: 4242,
            configHex: cfgHex,
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
            inLobby: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (slot === 2) {
        rehydrateFetches2 += 1;
      }
      const bundle = ARENA_PROTOCOL.encodeCatchupBundle({
        simVersion: '1.0.0',
        seed: 4242,
        config: arenaCfg,
        branchId: 0,
        currentTick: 0,
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        snapshot: null,
        tickCommands: [],
        safeSpots: [],
        players: [
          { slot: 1, role: 'host', displayName: 'Host', connected: true },
          { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
        ],
        spectatorCount: 0,
      });
      return new Response(new Uint8Array(bundle), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    };

    const makeOpenSocket = (slot: 1 | 2) => async (
      _url: string,
      _protocols: readonly string[],
      handlers: RoomSocketHandlers,
    ): Promise<RoomSocketConnection> => {
      sockets.set(slot, handlers);
      handlers.onOpen();
      return {
        send(data) {
          if (typeof data === 'string') return;
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          const decoded = ARENA_PROTOCOL.decodeClientWsFrameTagged(bytes, arenaCfg);
          if (decoded.kind === 'core' && decoded.frame.type === 'rtcSignal') {
            const target = sockets.get(decoded.frame.toSlot);
            target?.onMessage(
              ARENA_PROTOCOL.encodeServerRtcSignalFrame({
                branchId: decoded.frame.branchId,
                fromSlot: slot,
                signalKind: decoded.frame.signalKind,
                payload: decoded.frame.payload,
              }),
            );
          }
        },
        close() {
          sockets.delete(slot);
        },
      };
    };

    const c1 = new LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C>(
      host1,
      adapter,
      {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
        p2p: { enabled: true, createPeerConnection: createPc, pingIntervalMs: 500 },
        now: () => sched1.now(),
        scheduleInterval: () => () => {},
        fetchFn: makeFetch(1),
        openSocketFn: makeOpenSocket(1),
        onPeerLinkStateChange: (peer) => peerChanges1.push(peer),
        onPeerInputHint: (senderSlot, tick, commands) => {
          peerHints1.push({ senderSlot, tick, commands });
        },
      },
    );
    const c2 = new LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C>(
      host2,
      adapter,
      {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
        p2p: { enabled: true, createPeerConnection: createPc, pingIntervalMs: 500 },
        now: () => sched2.now(),
        scheduleInterval: () => () => {},
        fetchFn: makeFetch(2),
        openSocketFn: makeOpenSocket(2),
        onCustomPeerFrame: (senderSlot, opcode, payload) => {
          customPeerFrames2.push({ senderSlot, opcode, payload });
        },
        onError: (msg) => errors2.push(msg),
      },
    );
    clientRefs[1] = c1;
    clientRefs[2] = c2;

    await c1.connect('p2p-arena');
    await c2.connect('p2p-arena');

    // Deliver Welcome frames in Waiting Room (inLobby=true): P2P pre-warms before tick 0!
    sockets.get(1)?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: true,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    sockets.get(2)?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 2,
        role: 'guest',
        paused: true,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }

    // Both clients transitioned to transport: 'p2p', fired onPeerLinkStateChange, and report full P2P coverage
    expect(c1.hasFullP2pCoverage()).toBe(true);
    expect(c2.hasFullP2pCoverage()).toBe(true);
    expect(c1.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('p2p');
    expect(peerChanges1.some((p) => p.slot === 2 && p.transport === 'p2p')).toBe(true);

    // Custom P2P frame (0xd5) reaches slot 2 directly over DataChannel
    expect(c1.sendCustomPeerFrame(0x33, new Uint8Array([1, 2, 3]))).toBe(true);
    expect(customPeerFrames2).toHaveLength(1);
    expect(customPeerFrames2[0]?.senderSlot).toBe(1);
    expect(customPeerFrames2[0]?.opcode).toBe(0x33);

    // Spectators present -> hasFullP2pCoverage() MUST return false
    sockets.get(1)?.onMessage(
      ARENA_PROTOCOL.encodeServerPlayerDirectoryFrame({
        branchId: 0,
        playerCount: 2,
        spectatorCount: 1,
        players: [
          { slot: 1, role: 'host', displayName: 'Host', connected: true },
          { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
        ],
      }),
    );
    expect(c1.hasFullP2pCoverage()).toBe(false);
    // Spectator leaves -> coverage restored
    sockets.get(1)?.onMessage(
      ARENA_PROTOCOL.encodeServerPlayerDirectoryFrame({
        branchId: 0,
        playerCount: 2,
        spectatorCount: 0,
        players: [
          { slot: 1, role: 'host', displayName: 'Host', connected: true },
          { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
        ],
      }),
    );
    expect(c1.hasFullP2pCoverage()).toBe(true);

    // Leave lobby / unpause match
    for (const s of [1, 2]) {
      sockets.get(s)?.onMessage(
        ARENA_PROTOCOL.encodeServerPauseStateFrame({
          branchId: 0,
          paused: false,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          actorSlot: 1,
          currentTick: 0,
        }),
      );
    }

    // Slot 2 sends command -> P2P early hint (0xd1) reaches Slot 1 before WS tick 1!
    const p2Move: ArenaCommand = { tick: 0, seq: 0, playerId: 2, kind: 1, dx: 4, dy: -2 };
    expect(c2.sendCommands([p2Move])).toBe(true);
    expect(peerHints1).toHaveLength(1);
    expect(peerHints1[0]?.senderSlot).toBe(2);
    expect(peerHints1[0]?.tick).toBe(1);

    // Advance Slot 1 by 1 speculative tick (17 ms at 60 Hz): executes P2's early hint!
    sched1.advanceBy(18);
    expect(host1.getTelemetry()?.rollback?.predictedTick).toBe(1);

    // Canonical WS tick 1 arrives on Slot 1 FIRST -> exact hit (0 rollbacks!), AND Slot 1 gossips tick 1 via 0xd2 to Slot 2!
    const tick1Cmd: ArenaCommand = { tick: 1, seq: 0, playerId: 2, kind: 1, dx: 4, dy: -2 };
    const tick1Frame = ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [tick1Cmd], arenaCfg).frame;
    sockets.get(1)?.onMessage(tick1Frame);
    expect(host1.getTelemetry()?.rollback?.rollbackCount).toBe(0);
    expect(host1.getConfirmedTick()).toBe(1);

    // Slot 2 received Slot 1's 0xd2 gossip before WS tick 1 arrived: in rollback mode 0xd2 is strictly speculative!
    expect(host2.getConfirmedTick()).toBe(0);
    // Now canonical WS tick 1 arrives at Slot 2 -> verified byte match, commits tick 1 cleanly!
    sockets.get(2)?.onMessage(tick1Frame);
    expect(host2.getConfirmedTick()).toBe(1);
    expect(errors2).toEqual([]);

    // remoteBranch flushes sliding windows WITHOUT tearing down healthy open RTCPeerConnections
    const pcsBeforeBranch = allPcs.length;
    for (const s of [1, 2]) {
      sockets.get(s)?.onMessage(
        ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
          branchId: 1,
          targetTick: 0,
          paused: false,
          actorSlot: 1,
        }),
      );
    }
    expect(allPcs.length).toBe(pcsBeforeBranch);
    expect(allPcs.every((pc) => !pc.closed)).toBe(true);
    expect(c1.hasFullP2pCoverage()).toBe(true);

    // Tampered P2P tick gossip on Slot 2 -> canonical WS tick 1 mismatch triggers fallback + rehydration!
    const forgedTick1 = ARENA_PROTOCOL.encodeRtcTickBundleFrame(
      {
        branchId: 1,
        senderSlot: 1,
        entries: [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 99, dy: 0 }] }],
      },
      arenaCfg,
    );
    const pc2 = allPcs.find((p) => p.dc !== null && !p.closed && p.id === 2);
    pc2?.dc?.onmessage?.({ data: forgedTick1 });
    expect(host2.getConfirmedTick()).toBe(0);

    // Canonical WS tick 1 (empty commands) arrives -> detects mismatch vs forged gossip in rollback mode ->
    // demotes ONLY offending senderSlot 1 to relay WITHOUT disabling P2P globally or triggering HTTP rehydration!
    const canonicalEmptyTick1 = ARENA_PROTOCOL.encodeServerTickFrame(1, 1, [], arenaCfg).frame;
    const fetchesBeforeMismatch = rehydrateFetches2;
    sockets.get(2)?.onMessage(canonicalEmptyTick1);
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }
    expect(errors2.some((e) => e.includes('P2P tick gossip mismatch'))).toBe(true);
    expect(c2.isP2pEnabled()).toBe(true);
    expect(c2.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('relay');
    expect(rehydrateFetches2).toBe(fetchesBeforeMismatch);
    expect(host2.getConfirmedTick()).toBe(1);

    // 5-player room clamps P2P cleanly back to relay
    sockets.get(1)?.onMessage(
      ARENA_PROTOCOL.encodeServerPeerRosterFrame({
        branchId: 1,
        connectedMask: 0b11111,
        uploaderSlot: 1,
        playerCount: 5,
        currentTick: 1,
      }),
    );
    expect(c1.hasFullP2pCoverage()).toBe(false);
    expect(c1.getPeerLinkStates().every((p) => p.transport === 'relay')).toBe(true);

    // Backwards compatibility: RollbackSimHost omitting optional pushPeerInputHints? works cleanly
    const minimalRollbackHost: RollbackSimHost<ArenaConfig, ArenaCommand> = {
      init: () => 1,
      initFromSnapshot: () => 1,
      setPaused: () => {},
      pushRemoteTick: () => {},
      pushRemoteCatchup: () => {},
      pushRemoteBranch: () => {},
      exportState: async () => ({
        sessionId: 1,
        requestId: 1,
        tick: 0,
        branchId: 0,
        minReplayableTick: 0,
        maxRecordedTick: 0,
        hashes: createStateDigest(0, 0, 0, 0, 0),
        snapshot: new Uint8Array(0),
      }),
      getTelemetry: () => null,
      enqueue: () => {},
      enqueueBatch: () => {},
      setClockDilation: () => {},
      setInputDelay: () => {},
    };
    const compatClient = new LockstepClient(minimalRollbackHost, adapter, {
      syncMode: 'rollback',
      p2p: false,
    });
    expect(compatClient.isP2pEnabled()).toBe(false);
    compatClient.dispose();

    c1.dispose();
    c2.dispose();
    host1.dispose();
    host2.dispose();
  });

  it('caps unverified P2P tick-tail gossip so a forged flood can never evict hashes or silently drop canonical WS ticks', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 64,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const sched: RuntimeScheduler = {
      now: () => 1000,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      scheduler: sched,
      now: () => sched.now(),
      onConfirmedTick: (ev) => {
        clientRef?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          LOCKSTEP_MATCH_ACTIVE,
        );
      },
      onFrame: (f, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          LOCKSTEP_MATCH_ACTIVE,
        );
      },
    });

    interface FloodDc {
      label: string;
      binaryType: string;
      readyState: 'connecting' | 'open' | 'closing' | 'closed';
      onopen: (() => void) | null;
      onclose: (() => void) | null;
      onerror: ((event: unknown) => void) | null;
      onmessage: ((event: { readonly data: unknown }) => void) | null;
      send: (data: Uint8Array) => void;
      close: () => void;
    }

    const dcBox: { dc: FloodDc | null } = { dc: null };
    const createPc: CreateRtcPeerConnectionFn = () => {
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          const dc: FloodDc = {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {
              dc.readyState = 'closed';
            },
          };
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          const dc: FloodDc = {
            label: 'ironstep.p2p',
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {
              dc.readyState = 'closed';
            },
          };
          dcBox.dc = dc;
          pc.ondatachannel?.({ channel: dc });
          dc.onopen?.();
        },
        async addIceCandidate() {},
        close() {},
      };
      return pc;
    };

    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    let catchupFetches = 0;
    const errors: string[] = [];

    const client = new LockstepClient<ArenaConfig, ArenaCommand, Record<string, never>, ArenaSlotLabel, number, ArenaCustomS2C>(
      host,
      adapter,
      {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
        p2p: { enabled: true, createPeerConnection: createPc, pingIntervalMs: 500 },
        now: () => sched.now(),
        scheduleInterval: () => () => {},
        onError: (msg) => errors.push(msg),
        fetchFn: async (input) => {
          if (input.endsWith('/join')) {
            return new Response(
              JSON.stringify({
                roomId: 'flood-arena',
                slot: 2,
                playerUid: 'uid-2',
                sessionToken: '2'.repeat(64),
                role: 'guest',
                simVersion: '1.0.0',
                seed: 4242,
                configHex: cfgHex,
                branchId: 0,
                currentTick: 0,
                paused: false,
                matchStatus: LOCKSTEP_MATCH_ACTIVE,
                inLobby: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          catchupFetches += 1;
          const bundle = ARENA_PROTOCOL.encodeCatchupBundle({
            simVersion: '1.0.0',
            seed: 4242,
            config: arenaCfg,
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
            snapshot: null,
            tickCommands: [],
            safeSpots: [],
            players: [
              { slot: 1, role: 'host', displayName: 'Host', connected: true },
              { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
            ],
            spectatorCount: 0,
          });
          return new Response(new Uint8Array(bundle), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        },
        openSocketFn: async (_url, _protocols, handlers) => {
          wsBox.handlers = handlers;
          handlers.onOpen();
          return {
            send() {},
            close() {},
          };
        },
      },
    );

    clientRef = client;
    await client.connect('flood-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 2,
        role: 'guest',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    // Open P2P link from slot 1 -> slot 2 via offer signal
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 1,
        signalKind: 'offer',
        payload: new TextEncoder().encode('offer:1'),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    expect(dcBox.dc).not.toBeNull();
    expect(client.hasFullP2pCoverage()).toBe(true);

    // Untrusted peer floods 280 forged sequential ticks (18 batches of 16 ticks) ahead of WS!
    for (let start = 1; start <= 280; start += 16) {
      const entries = [];
      for (let t = start; t < start + 16 && t <= 280; t += 1) {
        entries.push({
          tick: t,
          commands: [{ tick: t, seq: 0, playerId: 1, kind: 1, dx: 9, dy: 0 }],
        });
      }
      const forgedBundle = ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        { branchId: 0, senderSlot: 1, entries },
        arenaCfg,
      );
      dcBox.dc?.onmessage?.({ data: forgedBundle });
    }

    // Victim must NEVER advance unboundedly ahead of canonical WS (capped at <= 16 unverified ticks)
    expect(host.getConfirmedTick()).toBeLessThanOrEqual(16);

    // Canonical WS tick 1 (empty commands) arrives -> MUST still detect mismatch against tick 1 and demote senderSlot 1 to relay!
    const fetchesBeforeWs = catchupFetches;
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [], arenaCfg).frame);
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }
    expect(errors.some((e) => e.includes('P2P tick gossip mismatch at tick 1'))).toBe(true);
    expect(client.isP2pEnabled()).toBe(true);
    expect(client.getPeerLinkStates().find((p) => p.slot === 1)?.transport).toBe('relay');
    expect(catchupFetches).toBe(fetchesBeforeWs);
    expect(host.getConfirmedTick()).toBe(1);

    client.dispose();
    host.dispose();
  });

  it('catches 32-bit FNV-1a colliding 0xd2 tick gossip via exact canonical commandsBlob byte comparison', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 200,
      maxPlayers: 2,
      turbo: false,
    };
    // Deterministic birthday search for two distinct ArenaCommand lists with the EXACT same 32-bit fnv1aBytes
    const seen = new Map<number, ArenaCommand>();
    let collidingPair: readonly [ArenaCommand, ArenaCommand] | null = null;
    for (let i = 1; i <= 150000; i += 1) {
      const candidate: ArenaCommand = {
        tick: 1,
        seq: 0,
        playerId: 1,
        kind: 1,
        dx: i,
        dy: (i * 2654435761) | 0,
      };
      const blob = ARENA_PROTOCOL.encodeTickCommands([candidate], arenaCfg);
      const h = fnv1aBytes(blob);
      const prev = seen.get(h);
      if (prev !== undefined && prev.dx !== candidate.dx) {
        collidingPair = [prev, candidate];
        break;
      }
      seen.set(h, candidate);
    }
    expect(collidingPair).not.toBeNull();
    const [forgedCmd, canonicalCmd] = collidingPair!;
    const forgedBlob = ARENA_PROTOCOL.encodeTickCommands([forgedCmd], arenaCfg);
    const canonicalBlob = ARENA_PROTOCOL.encodeTickCommands([canonicalCmd], arenaCfg);
    expect(fnv1aBytes(forgedBlob)).toBe(fnv1aBytes(canonicalBlob));
    expect(forgedBlob).not.toEqual(canonicalBlob);

    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const sched: RuntimeScheduler = {
      now: () => 1000,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    const sim = new ArenaSim();
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(sim, {
      tickHz: 60,
      scheduler: sched,
      onFrame: (f, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          LOCKSTEP_MATCH_ACTIVE,
        );
      },
    });
    const dcBox: { dc: RtcDataChannelLike | null } = { dc: null };
    const createPc: CreateRtcPeerConnectionFn = () => {
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          return {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {},
          };
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          const dc: RtcDataChannelLike = {
            label: 'ironstep.p2p',
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {},
          };
          dcBox.dc = dc;
          pc.ondatachannel?.({ channel: dc });
          dc.onopen?.();
        },
        async addIceCandidate() {},
        close() {},
      };
      return pc;
    };

    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    let catchupFetches = 0;
    const errors: string[] = [];
    const client = new LockstepClient(host, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => 1000,
      scheduleInterval: () => () => {},
      onError: (msg) => errors.push(msg),
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'collision-arena',
              slot: 2,
              playerUid: 'uid-2',
              sessionToken: '2'.repeat(64),
              role: 'guest',
              simVersion: '1.0.0',
              seed: 4242,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              inLobby: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        catchupFetches += 1;
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 4242,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
              players: [
                { slot: 1, role: 'host', displayName: 'Host', connected: true },
                { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
              ],
              spectatorCount: 0,
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return { send() {}, close() {} };
      },
    });
    clientRef = client;
    await client.connect('collision-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 2,
        role: 'guest',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 1,
        signalKind: 'offer',
        payload: new TextEncoder().encode('offer:1'),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }

    // Peer 1 injects forgedCmd over 0xd2; server delivers FNV-1a-colliding canonicalCmd over WS!
    dcBox.dc?.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        { branchId: 0, senderSlot: 1, entries: [{ tick: 1, commands: [forgedCmd] }] },
        arenaCfg,
      ),
    });
    const fetchesBefore = catchupFetches;
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [canonicalCmd], arenaCfg).frame,
    );
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }

    expect(errors.some((e) => e.includes('P2P tick gossip mismatch at tick 1'))).toBe(true);
    expect(client.isP2pEnabled()).toBe(false);
    expect(catchupFetches).toBeGreaterThan(fetchesBefore);

    client.dispose();
    host.dispose();
  });

  it('gates heartbeats, snapshot uploads, hashCheck replies, matchStatus, and onConfirmedTick behind highestWsVerifiedTick and flushes on WS confirmation', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 200,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: 0,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const sched: RuntimeScheduler = {
      now: () => 1000,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };

    const confirmedEvents: number[] = [];
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      scheduler: sched,
      onConfirmedTick: (ev) => {
        confirmedEvents.push(ev.tick);
        clientRef?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          ev.tick >= 2 ? 1 : 0,
        );
      },
      onFrame: (f, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          f.meta.tick >= 2 ? 1 : 0,
        );
      },
    });

    const dcBox: { dc: RtcDataChannelLike | null } = { dc: null };
    const createPc: CreateRtcPeerConnectionFn = () => {
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          const dc: RtcDataChannelLike = {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {},
          };
          dcBox.dc = dc;
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          dcBox.dc?.onopen?.();
        },
        async addIceCandidate() {},
        close() {},
      };
      return pc;
    };

    const sentWsFrames: ReturnType<typeof ARENA_PROTOCOL.decodeClientWsFrameTagged>[] = [];
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(host, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      heartbeatIntervalTicks: 2,
      snapshotUploadIntervalTicks: 2,
      autoUploadSnapshots: true,
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => 1000,
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'gated-arena',
              slot: 1,
              playerUid: 'uid-1',
              sessionToken: '1'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 4242,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              inLobby: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 4242,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
              players: [
                { slot: 1, role: 'host', displayName: 'Host', connected: true },
                { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
              ],
              spectatorCount: 0,
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return {
          send(data) {
            if (typeof data !== 'string') {
              sentWsFrames.push(
                ARENA_PROTOCOL.decodeClientWsFrameTagged(
                  data instanceof Uint8Array ? data : new Uint8Array(data),
                  arenaCfg,
                ),
              );
            }
          },
          close() {},
        };
      },
    });
    clientRef = client;
    await client.connect('gated-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'answer',
        payload: new TextEncoder().encode('answer:2'),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    expect(dcBox.dc).not.toBeNull();
    sentWsFrames.length = 0;

    // Peer 2 sends unverified 0xd2 gossip for ticks 1, 2, AND 3 (continuous gossip lead: tick 3 stays unverified!)
    const cmd1: ArenaCommand = { tick: 1, seq: 0, playerId: 2, kind: 1, dx: 5, dy: 0 };
    const cmd3: ArenaCommand = { tick: 3, seq: 0, playerId: 2, kind: 1, dx: 7, dy: 0 };
    dcBox.dc?.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [
            { tick: 1, commands: [cmd1] },
            { tick: 2, commands: [] },
            { tick: 3, commands: [cmd3] },
          ],
        },
        arenaCfg,
      ),
    });
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }

    // Server sends hashCheck for unverified tick 2 AND caller explicitly invokes uploadSnapshotNow() while highestWsVerifiedTick === 0
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerHashCheckFrame(0, 2));
    const manualUploadWhileUnverified = await client.uploadSnapshotNow();
    expect(manualUploadWhileUnverified).toBe(false);

    // ZERO heartbeats, snapshot uploads, hashCheck replies, matchStatus transitions, or onConfirmedTick before WS!
    expect(confirmedEvents).toEqual([]);
    expect(host.getConfirmedTick()).toBe(0);
    expect(client.getState().matchStatus).toBe(0);
    expect(
      sentWsFrames.filter(
        (f) =>
          f.kind === 'core' &&
          (f.frame.type === 'heartbeat' || f.frame.type === 'snapshotUpload'),
      ),
    ).toEqual([]);

    // Now canonical WS ticks 1 & 2 arrive WHILE tick 3 is STILL unverified in flight (continuous 0xd2 lead: p2pGossipPendingBlobs.size === 1)!
    // Deferred confirmed events, matchStatus, heartbeat & snapshot upload for verified tick 2 MUST still flush without starvation!
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [cmd1], arenaCfg).frame,
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 2, [], arenaCfg).frame,
    );
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }

    expect(confirmedEvents).toEqual([1, 2]);
    expect(host.getConfirmedTick()).toBe(2);
    expect(client.getState().matchStatus).toBe(1);
    const heartbeats = sentWsFrames.filter(
      (f) => f.kind === 'core' && f.frame.type === 'heartbeat',
    );
    const uploads = sentWsFrames.filter(
      (f) => f.kind === 'core' && f.frame.type === 'snapshotUpload',
    );
    expect(heartbeats.length).toBeGreaterThanOrEqual(1);
    expect(uploads).toHaveLength(1);
    if (uploads[0]?.kind === 'core' && uploads[0].frame.type === 'snapshotUpload') {
      expect(uploads[0].frame.tick).toBe(2);
    }

    // Subsequent hashCheck for verified tick 2 now succeeds immediately
    const hbBeforeCheck = sentWsFrames.filter(
      (f) => f.kind === 'core' && f.frame.type === 'heartbeat',
    ).length;
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerHashCheckFrame(0, 2));
    const hbAfterCheck = sentWsFrames.filter(
      (f) => f.kind === 'core' && f.frame.type === 'heartbeat',
    ).length;
    expect(hbAfterCheck).toBe(hbBeforeCheck + 1);

    client.dispose();
    host.dispose();
  });

  it('enforces P2P 0xd1 hint tick window bounds, <= 2 revisions per tick, and per-peer token-bucket relay fallback', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 200,
      maxPlayers: 3,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const nowMs = 5000;
    const sched: RuntimeScheduler = {
      now: () => nowMs,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      scheduler: sched,
      onFrame: (f, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          LOCKSTEP_MATCH_ACTIVE,
        );
      },
    });
    interface MockHintDc {
      label: string;
      binaryType: string;
      readyState: 'connecting' | 'open' | 'closing' | 'closed';
      closed: boolean;
      onopen: (() => void) | null;
      onclose: (() => void) | null;
      onerror: ((event: unknown) => void) | null;
      onmessage: ((event: { readonly data: unknown }) => void) | null;
      send: (data: Uint8Array) => void;
      close: () => void;
    }

    const dcsByRemoteSlot = new Map<number, MockHintDc>();
    let nextCreatedSlot = 2;

    const createPc: CreateRtcPeerConnectionFn = () => {
      const assignedRemoteSlot = nextCreatedSlot++;
      let localDc: MockHintDc | null = null;
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          const dc: MockHintDc = {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            closed: false,
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {
              dc.closed = true;
              dc.readyState = 'closed';
            },
          };
          localDc = dc;
          dcsByRemoteSlot.set(assignedRemoteSlot, dc);
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: `offer:${assignedRemoteSlot}` };
        },
        async createAnswer() {
          return { type: 'answer', sdp: `answer:${assignedRemoteSlot}` };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          localDc?.onopen?.();
        },
        async addIceCandidate() {},
        close() {
          localDc?.close();
        },
      };
      return pc;
    };

    const observedHints: { senderSlot: number; tick: number; dx: number }[] = [];
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(host, adapter, {
      syncMode: 'rollback',
      rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => nowMs,
      scheduleInterval: () => () => {},
      onPeerInputHint: (senderSlot, tick, cmds) => {
        observedHints.push({ senderSlot, tick, dx: cmds[0]?.dx ?? 0 });
      },
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'hint-bounds-arena',
              slot: 1,
              playerUid: 'uid-1',
              sessionToken: '1'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 4242,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              inLobby: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 4242,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
              players: [
                { slot: 1, role: 'host', displayName: 'P1', connected: true },
                { slot: 2, role: 'guest', displayName: 'P2', connected: true },
                { slot: 3, role: 'guest', displayName: 'P3', connected: true },
              ],
              spectatorCount: 0,
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return { send() {}, close() {} };
      },
    });
    clientRef = client;
    await client.connect('hint-bounds-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b111,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    for (const remoteSlot of [2, 3]) {
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRtcSignalFrame({
          branchId: 0,
          fromSlot: remoteSlot,
          signalKind: 'ready',
          payload: new Uint8Array(0),
        }),
      );
    }
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    for (const remoteSlot of [2, 3]) {
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRtcSignalFrame({
          branchId: 0,
          fromSlot: remoteSlot,
          signalKind: 'answer',
          payload: new TextEncoder().encode(`answer:${remoteSlot}`),
        }),
      );
    }
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    expect(client.hasFullP2pCoverage()).toBe(true);
    const dc2 = dcsByRemoteSlot.get(2)!;
    const dc3 = dcsByRemoteSlot.get(3)!;
    expect(dc2).toBeDefined();
    expect(dc3).toBeDefined();

    // 1. Out-of-window far-future 0xd1 entries (tick 50,000) MUST be rejected
    dc2.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [
            {
              tick: 50000,
              commands: [{ tick: 50000, seq: 0, playerId: 2, kind: 1, dx: 9, dy: 0 }],
            },
          ],
        },
        arenaCfg,
      ),
    });
    expect(observedHints).toEqual([]);

    // 2. Oscillating A -> B -> A -> B on (slot 2, tick 1) MUST be capped at <= 2 revisions
    for (const dx of [10, 20, 10, 20]) {
      dc2.onmessage?.({
        data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
          {
            branchId: 0,
            senderSlot: 2,
            entries: [
              { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: 1, dx, dy: 0 }] },
            ],
          },
          arenaCfg,
        ),
      });
    }
    expect(observedHints).toEqual([
      { senderSlot: 2, tick: 1, dx: 10 },
      { senderSlot: 2, tick: 1, dx: 20 },
    ]);

    // 3. Flooding 0xd1 bundles from Slot 2 exhausts Slot 2's token bucket and falls ONLY Slot 2 back to WS relay!
    for (let burst = 0; burst < 80; burst += 1) {
      dc2.onmessage?.({
        data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
          {
            branchId: 0,
            senderSlot: 2,
            entries: [
              {
                tick: 2,
                commands: [{ tick: 2, seq: 0, playerId: 2, kind: 1, dx: burst + 1, dy: 0 }],
              },
            ],
          },
          arenaCfg,
        ),
      });
    }
    expect(dc2.closed).toBe(true);
    expect(client.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('relay');
    // Honest Slot 3 stays on P2P undisturbed!
    expect(dc3.closed).toBe(false);
    expect(client.getPeerLinkStates().find((p) => p.slot === 3)?.transport).toBe('p2p');

    // Immediate 'ready' spam from demoted Slot 2 must NOT reopen P2P in the active session
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    expect(client.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('relay');

    client.dispose();
    host.dispose();
  });

  it('transitions cleanly to error state and closes socket when canonical rehydration fails after a forged 0xd2 mismatch', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 200,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const sched: RuntimeScheduler = {
      now: () => 1000,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      scheduler: sched,
      onFrame: (f, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          f.meta.tick,
          f.meta.branchId,
          f.meta.hashes,
          LOCKSTEP_MATCH_ACTIVE,
        );
      },
    });

    const dcBox: { dc: RtcDataChannelLike | null } = { dc: null };
    const createPc: CreateRtcPeerConnectionFn = () => {
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          return {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {},
          };
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          const dc: RtcDataChannelLike = {
            label: 'ironstep.p2p',
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {},
          };
          dcBox.dc = dc;
          pc.ondatachannel?.({ channel: dc });
          dc.onopen?.();
        },
        async addIceCandidate() {},
        close() {},
      };
      return pc;
    };

    let failNextCatchup = false;
    let wsClosed = false;
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(host, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => 1000,
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'rehydrate-fail-arena',
              slot: 2,
              playerUid: 'uid-2',
              sessionToken: '2'.repeat(64),
              role: 'guest',
              simVersion: '1.0.0',
              seed: 4242,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              inLobby: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (failNextCatchup) {
          return new Response('Upstream 503', { status: 503 });
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 4242,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
              players: [
                { slot: 1, role: 'host', displayName: 'Host', connected: true },
                { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
              ],
              spectatorCount: 0,
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return {
          send() {},
          close() {
            wsClosed = true;
          },
        };
      },
    });
    clientRef = client;
    await client.connect('rehydrate-fail-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 2,
        role: 'guest',
        paused: false,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 1,
        signalKind: 'offer',
        payload: new TextEncoder().encode('offer:1'),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }

    failNextCatchup = true;
    dcBox.dc?.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 1,
          entries: [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 9, dy: 0 }] }],
        },
        arenaCfg,
      ),
    });
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [], arenaCfg).frame,
    );
    for (let i = 0; i < 32; i += 1) {
      await Promise.resolve();
    }

    expect(wsClosed).toBe(true);
    expect(client.getState().phase).toBe('error');
    expect(client.getState().lastError).toContain('Canonical re-hydration failed');

    client.dispose();
    host.dispose();
  });

  it('does not self-retrigger exportState in a tight loop when a custom LockstepSimHost exports an unverified gossip tick', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 200,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: 0,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };

    let latestSteppedTick = 0;
    let exportCalls = 0;
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, never>,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;
    const digest = createStateDigest(1, 2, 3, 4, 5);
    const customHost = {
      init() {
        latestSteppedTick = 0;
        queueMicrotask(() => {
          clientRef?.notifySimFrame(1, 0, 0, digest, 0);
        });
        return 1;
      },
      initFromSnapshot() {
        return 1;
      },
      setPaused() {},
      pushRemoteTick(_branchId: number, tick: number) {
        if (tick > latestSteppedTick) {
          latestSteppedTick = tick;
        }
        clientRef?.notifySimFrame(1, tick, 0, digest, 0);
      },
      pushRemoteCatchup() {},
      pushRemoteBranch() {},
      async exportState() {
        exportCalls += 1;
        if (exportCalls > 4) {
          throw new Error('Infinite self-retriggering exportState loop');
        }
        return {
          sessionId: 1,
          requestId: exportCalls,
          tick: latestSteppedTick,
          branchId: 0,
          minReplayableTick: 0,
          maxRecordedTick: latestSteppedTick,
          hashes: digest,
          snapshot: new Uint8Array([1, 2, 3, 4]),
        };
      },
      getTelemetry() {
        return null;
      },
    };

    const dcBox: { dc: RtcDataChannelLike | null } = { dc: null };
    const createPc: CreateRtcPeerConnectionFn = () => {
      const pc: RtcPeerConnectionLike = {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label) {
          const dc: RtcDataChannelLike = {
            label,
            binaryType: 'arraybuffer',
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {},
          };
          dcBox.dc = dc;
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: 'offer:1' };
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'answer:2' };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          dcBox.dc?.onopen?.();
        },
        async addIceCandidate() {},
        close() {},
      };
      return pc;
    };

    const sentUploads: number[] = [];
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(customHost, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      heartbeatIntervalTicks: 2,
      snapshotUploadIntervalTicks: 2,
      autoUploadSnapshots: true,
      p2p: { enabled: true, createPeerConnection: createPc },
      now: () => 1000,
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'custom-host-arena',
              slot: 1,
              playerUid: 'uid-1',
              sessionToken: '1'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 4242,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              inLobby: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 4242,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
              players: [
                { slot: 1, role: 'host', displayName: 'Host', connected: true },
                { slot: 2, role: 'guest', displayName: 'Guest', connected: true },
              ],
              spectatorCount: 0,
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return {
          send(data) {
            if (typeof data !== 'string') {
              const decoded = ARENA_PROTOCOL.decodeClientWsFrameTagged(
                data instanceof Uint8Array ? data : new Uint8Array(data),
                arenaCfg,
              );
              if (decoded.kind === 'core' && decoded.frame.type === 'snapshotUpload') {
                sentUploads.push(decoded.frame.tick);
              }
            }
          },
          close() {},
        };
      },
    });
    clientRef = client;
    await client.connect('custom-host-arena');
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 4242,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'answer',
        payload: new TextEncoder().encode('answer:2'),
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }

    // Peer 2 gossips ticks 1..3 -> customHost steps to tick 3
    dcBox.dc?.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [
            { tick: 1, commands: [] },
            { tick: 2, commands: [] },
            { tick: 3, commands: [] },
          ],
        },
        arenaCfg,
      ),
    });

    // WS confirms ticks 1 & 2 while customHost.exportState() still returns tick 3 (> highestWsVerifiedTick = 2)
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [], arenaCfg).frame);
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerTickFrame(0, 2, [], arenaCfg).frame);
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }

    // Must probe exportState ONCE, see tick 3 > highestWsVerifiedTick (2), and wait quietly for WS tick 3!
    expect(exportCalls).toBe(1);
    expect(sentUploads).toEqual([]);

    // Once WS confirms tick 3, deferred upload flushes cleanly with 1 more exportState call!
    wsBox.handlers?.onMessage(ARENA_PROTOCOL.encodeServerTickFrame(0, 3, [], arenaCfg).frame);
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    expect(exportCalls).toBe(2);
    expect(sentUploads).toEqual([3]);

    client.dispose();
  });

  it('orders DirectSimHost onFrame before onConfirmedTick without dropping same-tick terminal transitions and re-buffers preHydrationFrames when drain re-enters hydration', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 500,
      maxPlayers: 2,
      turbo: false,
    };

    // 1. P1-6: DirectSimHost + createLockstepHostBridge + LockstepClient in rollback mode:
    //    when predictedTick === confirmedTick on terminal tick 1 (hud.x >= 10 -> matchStatus = 1),
    //    terminal WS_C2S_HEARTBEAT (matchStatus = 1) MUST be sent immediately on tick 1 and appliedCount fires once!
    const sim1 = new ArenaSim();
    const bridge = createLockstepHostBridge<0 | 1, ArenaHud>({
      defaultMatchStatus: 0,
      resolveMatchStatus: (hud) => ((hud?.x ?? 0) >= 10 ? 1 : 0),
    });
    const fakeSched: RuntimeScheduler = {
      now: () => 0,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    const host1 = new DirectSimHost(sim1, {
      tickHz: 60,
      scheduler: fakeSched,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });

    const sentHb1: { tick: number; matchStatus: 0 | 1 }[] = [];
    const appliedTicks1: number[] = [];
    const wsBox1: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const adapter1: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: 0,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      createDefaultConfig: () => arenaCfg,
    };

    const client1 = new LockstepClient(host1, adapter1, {
      baseOrigin: 'http://arena.local',
      syncMode: 'rollback',
      autoUploadSnapshots: false,
      heartbeatIntervalTicks: 1000,
      scheduleInterval: () => () => {},
      onSimFrameApplied: (t) => appliedTicks1.push(t),
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'term-room',
            slot: 1,
            playerUid: 'u1',
            sessionToken: 'a'.repeat(64),
            role: 'host',
            simVersion: '1.0.0',
            seed: 42,
            configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: 0,
          });
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 42,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: (_u, _p, handlers) => {
        wsBox1.handlers = handlers;
        handlers.onOpen();
        return {
          send(bytes) {
            if (bytes instanceof Uint8Array && bytes[0] === 0x02) {
              const dec = ARENA_PROTOCOL.decodeClientWsFrame(bytes, arenaCfg);
              if ('type' in dec && dec.type === 'heartbeat') {
                sentHb1.push({ tick: dec.tick, matchStatus: dec.matchStatus });
              }
            }
          },
          close() {},
        };
      },
    });
    bridge.attach(client1);
    await client1.connect('term-room');
    appliedTicks1.length = 0;

    // Authoritative tick 1 arrives while predictedTick === confirmedTick === 0, moving x to +15 (terminal status = 1!)
    wsBox1.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(
        0,
        1,
        [{ tick: 1, seq: 0, playerId: 1, kind: 1, dx: 15, dy: 0 }],
        arenaCfg,
      ).frame,
    );
    expect(appliedTicks1).toEqual([1]);
    expect(sentHb1).toEqual([{ tick: 1, matchStatus: 1 }]);
    bridge.detach();
    client1.dispose();
    host1.dispose();

    // 2. P2-15: When draining preHydrationFrames re-enters this.hydrating = true (e.g. remoteBranch outside local window),
    //    trailing frames in preHydrationFrames MUST be re-buffered and applied AFTER the nested hydration completes!
    const sim2 = new ArenaSim();
    const bridge2 = createLockstepHostBridge<0 | 1, ArenaHud>({
      defaultMatchStatus: 0,
    });
    const host2 = new DirectSimHost(sim2, {
      tickHz: 60,
      onFrame: bridge2.onFrame,
      onConfirmedTick: bridge2.onConfirmedTick,
    });
    const wsBox2: { handlers: RoomSocketHandlers | null } = { handlers: null };
    let catchupCount = 0;
    let resolveFirstCatchup: ((res: Response) => void) | null = null;
    let resolveSecondCatchup: ((res: Response) => void) | null = null;

    const snapSim20 = new ArenaSim();
    snapSim20.init(42, arenaCfg);
    for (let t = 1; t <= 20; t++) snapSim20.step(t, []);
    const snap20Bytes = snapSim20.serialize();
    const snap20Root = snapSim20.hash().root;

    const snapSim10 = new ArenaSim();
    snapSim10.init(42, arenaCfg);
    snapSim10.setBranchId(1);
    for (let t = 1; t <= 10; t++) snapSim10.step(t, []);
    const snap10Bytes = snapSim10.serialize();
    const snap10Root = snapSim10.hash().root;

    const client2 = new LockstepClient(host2, adapter1, {
      baseOrigin: 'http://arena.local',
      jitterBufferTicks: 0,
      autoUploadSnapshots: false,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return Response.json({
            roomId: 'nested-hyd-room',
            slot: 1,
            playerUid: 'u1',
            sessionToken: 'b'.repeat(64),
            role: 'host',
            simVersion: '1.0.0',
            seed: 42,
            configHex: bytesToHex(encodeArenaConfig(arenaCfg)),
            branchId: 0,
            currentTick: 20,
            paused: true,
            matchStatus: 0,
          });
        }
        catchupCount += 1;
        if (catchupCount === 1) {
          return new Promise<Response>((r) => {
            resolveFirstCatchup = r;
          });
        }
        return new Promise<Response>((r) => {
          resolveSecondCatchup = r;
        });
      },
      openSocketFn: (_u, _p, handlers) => {
        wsBox2.handlers = handlers;
        handlers.onOpen();
        return { send() {}, close() {} };
      },
    });
    bridge2.attach(client2);

    const connectPromise = client2.connect('nested-hyd-room');
    for (let i = 0; i < 12 && resolveFirstCatchup === null; i++) {
      await Promise.resolve();
    }

    // While initial catchup (hydrated at snapshot floor tick 20) is in flight, server broadcasts:
    //   (a) remoteBranch(branchId=1, targetTick=10, paused=true) [< minReplayableTick=20 -> forces nested catchup!]
    //   (b) tick(branchId=1, tick=11, dx=+25) [must NOT be processed against stale pre-hydration state!]
    wsBox2.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
        branchId: 1,
        targetTick: 10,
        paused: false,
        actorSlot: 1,
      }),
    );
    wsBox2.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(
        1,
        11,
        [{ tick: 11, seq: 0, playerId: 1, kind: 1, dx: 25, dy: 0 }],
        arenaCfg,
      ).frame,
    );

    resolveFirstCatchup!(
      new Response(
        new Uint8Array(
          ARENA_PROTOCOL.encodeCatchupBundle({
            simVersion: '1.0.0',
            seed: 42,
            config: arenaCfg,
            branchId: 0,
            currentTick: 20,
            paused: true,
            matchStatus: 0,
            snapshot: {
              tick: 20,
              branchId: 0,
              rootHash: snap20Root,
              stateBlob: snap20Bytes,
            },
            tickCommands: [],
            safeSpots: [],
          }),
        ),
        { status: 200 },
      ),
    );
    await connectPromise;

    for (let i = 0; i < 12 && resolveSecondCatchup === null; i++) {
      await Promise.resolve();
    }
    expect(resolveSecondCatchup).not.toBeNull();

    // Now resolve the nested branch-1 catchup at tick 10 -> re-buffered tick 11 (dx=+25) MUST replay after tick 10!
    resolveSecondCatchup!(
      new Response(
        new Uint8Array(
          ARENA_PROTOCOL.encodeCatchupBundle({
            simVersion: '1.0.0',
            seed: 42,
            config: arenaCfg,
            branchId: 1,
            currentTick: 10,
            paused: false,
            matchStatus: 0,
            snapshot: {
              tick: 10,
              branchId: 1,
              rootHash: snap10Root,
              stateBlob: snap10Bytes,
            },
            tickCommands: [],
            safeSpots: [],
          }),
        ),
        { status: 200 },
      ),
    );
    for (let i = 0; i < 24; i++) {
      await Promise.resolve();
    }

    expect(client2.getState().branchId).toBe(1);
    expect(client2.getState().appliedTick).toBe(11);
    expect(sim2.getPosition().x).toBe(25);

    bridge2.detach();
    client2.dispose();
    host2.dispose();
  });

  it('prevents cross-slot rollback 0xd2 spoofing, purges demoted peer hints/overlays, gates onDrainedTickCommands behind WS confirmation, and reports rollback terminal matchStatus', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 500,
      maxPlayers: 3,
      turbo: false,
    };
    const cfgHex = bytesToHex(ARENA_PROTOCOL.encodeConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: 0,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      createDefaultConfig: () => arenaCfg,
    };
    let schedNowMs = 1_000;
    let nextTimerId = 1;
    const timers = new Map<number, { due: number; cb: () => void }>();
    const manualSched = {
      now: () => schedNowMs,
      setTimeout: (cb: () => void, delayMs: number) => {
        const id = nextTimerId++;
        timers.set(id, { due: schedNowMs + Math.max(0, delayMs), cb });
        return { id };
      },
      clearTimeout: (h: { readonly id: number }) => {
        timers.delete(h.id);
      },
      advanceBy: (ms: number) => {
        const target = schedNowMs + ms;
        while (true) {
          let earliestId = -1;
          let earliestDue = Number.POSITIVE_INFINITY;
          for (const [id, entry] of timers) {
            if (entry.due <= target && entry.due < earliestDue) {
              earliestDue = entry.due;
              earliestId = id;
            }
          }
          if (earliestId === -1) break;
          const firing = timers.get(earliestId)!;
          timers.delete(earliestId);
          schedNowMs = firing.due;
          firing.cb();
        }
        schedNowMs = target;
      },
    };

    // 1. 3-player rollback P2P: Slot 3 cannot spoof Slot 2 via 0xd2, mismatch demotes ONLY Slot 3 (keeping Slot 2 on P2P),
    //    and demoting an abusive 0xd1 sender purges its speculative hints & invokes onPeerDemoted!
    const dcsByRemoteSlot = new Map<number, RtcDataChannelLike>();
    let nextRemoteSlot = 2;
    const makeMockPc = (
      assignedSlot: number,
      onDc: (dc: RtcDataChannelLike) => void,
    ): RtcPeerConnectionLike => {
      let localDc: RtcDataChannelLike | null = null;
      return {
        connectionState: 'connected',
        iceConnectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        createDataChannel(label: string) {
          let state: 'open' | 'closed' = 'open';
          const dc: RtcDataChannelLike = {
            label,
            binaryType: 'arraybuffer',
            get readyState() {
              return state;
            },
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send() {},
            close() {
              state = 'closed';
            },
          };
          localDc = dc;
          onDc(dc);
          return dc;
        },
        async createOffer() {
          return { type: 'offer', sdp: `offer:${assignedSlot}` };
        },
        async createAnswer() {
          return { type: 'answer', sdp: `answer:${assignedSlot}` };
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          localDc?.onopen?.();
        },
        async addIceCandidate() {},
        close() {
          localDc?.close();
        },
      };
    };
    const createPc3 = (): RtcPeerConnectionLike => {
      const assignedSlot = nextRemoteSlot++;
      return makeMockPc(assignedSlot, (dc) => {
        dcsByRemoteSlot.set(assignedSlot, dc);
      });
    };

    const simRb = new ArenaSim();
    const bridgeRb = createLockstepHostBridge<0 | 1, ArenaHud>({
      defaultMatchStatus: 0,
      resolveMatchStatus: (hud) => ((hud?.x ?? 0) >= 50 ? 1 : 0),
    });
    const hostRb = new DirectSimHost(simRb, {
      tickHz: 60,
      scheduler: manualSched,
      onFrame: (frame, tel) => bridgeRb.onFrame(frame, tel),
      onConfirmedTick: (ev, tel) => bridgeRb.onConfirmedTick(ev, tel),
    });
    let catchupCalls = 0;
    const demotedSlots: number[] = [];
    const sentHeartbeats: { tick: number; matchStatus: number }[] = [];
    const wsRb: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const clientRb = new LockstepClient(hostRb, adapter, {
      syncMode: 'rollback',
      rollback: { maxRollbackFrames: 8, inputDelayTicks: 0 },
      p2p: { enabled: true, enableTickGossip: true, createPeerConnection: createPc3 },
      onPeerDemoted: (slot) => demotedSlots.push(slot),
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'rb-3p-hard',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'a'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 101,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        catchupCalls += 1;
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 101,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsRb.handlers = handlers;
        handlers.onOpen();
        return {
          send(raw) {
            if (raw instanceof Uint8Array) {
              const decoded = ARENA_PROTOCOL.decodeClientWsFrame(raw, arenaCfg);
              if (decoded.type === 'heartbeat') {
                sentHeartbeats.push({
                  tick: decoded.tick,
                  matchStatus: decoded.matchStatus,
                });
              }
            }
          },
          close() {},
        };
      },
    });
    bridgeRb.attach(clientRb);
    await clientRb.connect('rb-3p-hard');
    wsRb.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b111,
        uploaderSlot: 1,
        seed: 101,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    for (const remoteSlot of [2, 3]) {
      wsRb.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRtcSignalFrame({
          branchId: 0,
          fromSlot: remoteSlot,
          signalKind: 'ready',
          payload: new Uint8Array(0),
        }),
      );
    }
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    for (const remoteSlot of [2, 3]) {
      wsRb.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRtcSignalFrame({
          branchId: 0,
          fromSlot: remoteSlot,
          signalKind: 'answer',
          payload: new TextEncoder().encode(`answer:${remoteSlot}`),
        }),
      );
    }
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    expect(dcsByRemoteSlot.size).toBe(2);

    // Advance local speculative prediction to tick 3 (3 x 16.67ms = 51ms at 60 Hz)
    manualSched.advanceBy(51);
    expect(hostRb.getTelemetry()?.rollback?.predictedTick).toBe(3);

    // Honest Slot 2 sends genuine 0xd1 hints at tick 1 (dx = +12, still active < 50) AND tick 3 (dx = +45 -> x = 57 >= 50 speculative terminal!)
    // in one multi-tick resimulation so tick 1 misses speculativeHudRing while simRb sits at predictedTick=3 (x=57)!
    const dc2 = dcsByRemoteSlot.get(2)!;
    const dc3 = dcsByRemoteSlot.get(3)!;
    dc2.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [
            { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: 1, dx: 12, dy: 0 }] },
            { tick: 3, commands: [{ tick: 3, seq: 0, playerId: 2, kind: 1, dx: 45, dy: 0 }] },
          ],
        },
        arenaCfg,
      ),
    });
    expect(simRb.getPosition().x).toBe(57);

    // Malicious Slot 3 sends 0xd2 tick gossip at tick 1 claiming Slot 2 moved dx = -40!
    // Slot 2's direct 0xd1 hint MUST NOT be overwritten by Slot 3's gossip!
    dc3.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 3,
          entries: [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: 1, dx: -40, dy: 0 }] }],
        },
        arenaCfg,
      ),
    });
    expect(simRb.getPosition().x).toBe(57);

    // Canonical WS tick 1 arrives confirming Slot 2's dx = +12 -> detects Slot 3's forged 0xd2 mismatch,
    // demotes ONLY Slot 3 to relay, keeps Slot 2 on P2P, performs ZERO extra HTTP catchup fetches,
    // AND MUST NOT leak speculative tick-3 terminal matchStatus=1 onto confirmed tick 1 (where x=12 < 50)!
    const catchupBefore = catchupCalls;
    wsRb.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(
        0,
        1,
        [{ tick: 1, seq: 0, playerId: 2, kind: 1, dx: 12, dy: 0 }],
        arenaCfg,
      ).frame,
    );
    expect(demotedSlots).toContain(3);
    expect(clientRb.getPeerLinkStates().find((p) => p.slot === 3)?.transport).toBe('relay');
    expect(clientRb.getPeerLinkStates().find((p) => p.slot === 2)?.transport).toBe('p2p');
    expect(catchupCalls).toBe(catchupBefore);
    expect(sentHeartbeats.some((hb) => hb.tick === 1 && hb.matchStatus === 1)).toBe(false);

    // Now Slot 2 injects a speculative 0xd1 hint at tick 2 (dx = +30 -> x = 87), then floods > 64 frames to trigger demotion ->
    // demotion MUST purge ALL of Slot 2's unconfirmed speculative hints at ticks 2 & 3 (rolling simRb back to confirmed x = 12) and fire onPeerDemoted(2)!
    dc2.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [{ tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: 1, dx: 30, dy: 0 }] }],
        },
        arenaCfg,
      ),
    });
    expect(simRb.getPosition().x).toBe(87);
    for (let i = 0; i < 60; i++) {
      dc2.onmessage?.({
        data: ARENA_PROTOCOL.encodeRtcInputBundleFrame(
          {
            branchId: 0,
            senderSlot: 2,
            entries: [
              { tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: 1, dx: 30, dy: 0 }] },
              { tick: 3, commands: [{ tick: 3, seq: 0, playerId: 2, kind: 1, dx: 1, dy: 0 }] },
            ],
          },
          arenaCfg,
        ),
      });
    }
    expect(demotedSlots).toContain(2);
    expect(simRb.getPosition().x).toBe(12);

    // Finding #4: Canonical WS tick 2 delivers dx = +60 (reaching x = 72 >= 50 terminal matchStatus = 1 while predictedTick = 3 > 2!) ->
    // LockstepClient MUST immediately send a terminal heartbeat with matchStatus = 1 at tick 2!
    wsRb.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(
        0,
        2,
        [{ tick: 2, seq: 0, playerId: 2, kind: 1, dx: 60, dy: 0 }],
        arenaCfg,
      ).frame,
    );
    expect(sentHeartbeats.some((hb) => hb.tick === 2 && hb.matchStatus === 1)).toBe(true);

    bridgeRb.detach();
    clientRb.dispose();
    hostRb.dispose();

    // 2. Lockstep 0xd2: onDrainedTickCommands MUST NOT fire on unverified 0xd2 ticks until WS confirms them!
    let lsDc: RtcDataChannelLike | null = null;
    const simLs = new ArenaSim();
    const bridgeLs = createLockstepHostBridge<0 | 1, ArenaHud>({
      defaultMatchStatus: 0,
    });
    const hostLs = new DirectSimHost(simLs, {
      tickHz: 60,
      scheduler: manualSched,
      onFrame: bridgeLs.onFrame,
      onConfirmedTick: bridgeLs.onConfirmedTick,
    });
    const drainedBatches: ArenaCommand[][] = [];
    const wsLs: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const clientLs = new LockstepClient(hostLs, adapter, {
      syncMode: 'lockstep',
      jitterBufferTicks: 0,
      p2p: {
        enabled: true,
        enableTickGossip: true,
        createPeerConnection: () =>
          makeMockPc(2, (dc) => {
            lsDc = dc;
          }),
      },
      onDrainedTickCommands: (cmds) => drainedBatches.push([...cmds]),
      scheduleInterval: () => () => {},
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'ls-drain-gate',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'b'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 202,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 202,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsLs.handlers = handlers;
        handlers.onOpen();
        return { send() {}, close() {} };
      },
    });
    bridgeLs.attach(clientLs);
    await clientLs.connect('ls-drain-gate');
    wsLs.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 202,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    wsLs.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    );
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
    wsLs.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 2,
        signalKind: 'answer',
        payload: new TextEncoder().encode('answer:2'),
      }),
    );
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }

    const gossipCmd: ArenaCommand = { tick: 1, seq: 0, playerId: 2, kind: 1, dx: 5, dy: 0 };
    lsDc!.onmessage?.({
      data: ARENA_PROTOCOL.encodeRtcTickBundleFrame(
        {
          branchId: 0,
          senderSlot: 2,
          entries: [{ tick: 1, commands: [gossipCmd] }],
        },
        arenaCfg,
      ),
    });
    // Unverified gossip MUST NOT invoke onDrainedTickCommands!
    expect(drainedBatches).toHaveLength(0);

    // Canonical WS tick 1 arrives -> verifies gossip and NOW invokes onDrainedTickCommands!
    wsLs.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerTickFrame(0, 1, [gossipCmd], arenaCfg).frame,
    );
    expect(drainedBatches).toEqual([[gossipCmd]]);

    clientLs.dispose();
    hostLs.dispose();
  });

  it('transitions previously tracked peer slots to disconnected when dropped from players and connectedMask', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 32,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const peerChanges: PeerLinkState[] = [];
    const bridge = createLockstepHostBridge();
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });
    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const client = new LockstepClient(host, adapter, {
      onPeerLinkStateChange: (changed) => peerChanges.push(changed),
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'peer-drop-test',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'c'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 77,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 77,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
              players: [
                { slot: 1, role: 'host', connected: true, displayName: 'P1' },
                { slot: 2, role: 'guest', connected: true, displayName: 'P2' },
              ],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return { send() {}, close() {} };
      },
    });
    bridge.attach(client);
    await client.connect('peer-drop-test');

    // Initial welcome shows both slots 1 & 2 connected
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 0b11,
        uploaderSlot: 1,
        seed: 77,
        branchId: 0,
        currentTick: 0,
        config: arenaCfg,
      }),
    );
    expect(client.getPeerLinkStates().find((p) => p.slot === 2)?.connected).toBe(true);
    expect(client.getPeerLinkStates().find((p) => p.slot === 2)?.status).toBe('nominal');

    // Player directory drops slot 2 from players AND roster mask clears slot 2
    peerChanges.length = 0;
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerPlayerDirectoryFrame({
        branchId: 0,
        playerCount: 1,
        players: [{ slot: 1, role: 'host', connected: true, displayName: 'P1' }],
        spectatorCount: 0,
      }),
    );
    wsBox.handlers?.onMessage(
      ARENA_PROTOCOL.encodeServerPeerRosterFrame({
        connectedMask: 0b01,
        uploaderSlot: 1,
        playerCount: 1,
        branchId: 0,
        currentTick: 0,
      }),
    );

    const slot2State = client.getPeerLinkStates().find((p) => p.slot === 2);
    expect(slot2State?.connected).toBe(false);
    expect(slot2State?.status).toBe('disconnected');
    expect(
      peerChanges.some((p) => p.slot === 2 && !p.connected && p.status === 'disconnected'),
    ).toBe(true);

    client.dispose();
    host.dispose();
  });

  it('aborts connect before assigning socket or fetching /catchup if socket closes before openSocketFn resolves', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 32,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const bridge = createLockstepHostBridge();
    const host = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });
    let catchupFetches = 0;
    let socketClosed = false;
    const client = new LockstepClient(host, adapter, {
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'early-close',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'd'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 88,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        catchupFetches += 1;
        return new Response(new Uint8Array(0), { status: 500 });
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        handlers.onOpen();
        handlers.onClose(1008, 'Kicked immediately');
        return {
          send() {},
          close() {
            socketClosed = true;
          },
        };
      },
    });
    bridge.attach(client);

    await expect(client.connect('early-close')).rejects.toThrow(/Kicked immediately/);
    expect(catchupFetches).toBe(0);
    expect(socketClosed).toBe(true);

    client.dispose();
    host.dispose();
  });

  it('catches periodic snapshot upload rejections and re-checks uploaderSlot on deferred retries', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 32,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      number,
      ArenaCustomS2C
    > = {
      protocol: ARENA_PROTOCOL,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: '1.0.0',
      defaultTickHz: 60,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };
    const bridge = createLockstepHostBridge();
    const baseHost = new DirectSimHost(new ArenaSim(), {
      tickHz: 60,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });

    let exportMode: 'reject' | 'defer' | 'resolve' = 'reject';
    const deferredBox: {
      resolve: ((v: Awaited<ReturnType<typeof baseHost.exportState>>) => void) | null;
    } = { resolve: null };
    let exportCalls = 0;
    const wrappedHost: RollbackSimHost<ArenaConfig, ArenaCommand> = {
      init: (seed, cfg, opts) => baseHost.init(seed, cfg, opts),
      initFromSnapshot: (seed, cfg, opts) =>
        baseHost.initFromSnapshot(seed, cfg, opts),
      enqueue: (cmd) => baseHost.enqueue(cmd),
      enqueueBatch: (cmds) => baseHost.enqueueBatch(cmds),
      pushRemoteTick: (b, t, c, o) => baseHost.pushRemoteTick(b, t, c, o),
      pushRemoteCatchup: (b, e) => baseHost.pushRemoteCatchup(b, e),
      pushPeerInputHints: (b, s, e) => baseHost.pushPeerInputHints(b, s, e),
      clearPeerInputHints: (b, s) => baseHost.clearPeerInputHints(b, s),
      setInputDelay: (d) => baseHost.setInputDelay(d),
      pushRemoteBranch: (b, t, p) => baseHost.pushRemoteBranch(b, t, p),
      setPaused: (p) => baseHost.setPaused(p),
      setClockDilation: (r) => baseHost.setClockDilation(r),
      getTelemetry: () => baseHost.getTelemetry(),
      exportState: async (opts) => {
        exportCalls += 1;
        if (exportMode === 'reject') {
          throw new Error('transient export failure');
        }
        if (exportMode === 'defer') {
          return await new Promise((resolve) => {
            deferredBox.resolve = resolve;
          });
        }
        return await baseHost.exportState(opts);
      },
    };

    const wsBox: { handlers: RoomSocketHandlers | null } = { handlers: null };
    const sentFrames: Uint8Array[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const client = new LockstepClient(wrappedHost, adapter, {
      jitterBufferTicks: 0,
      autoUploadSnapshots: true,
      snapshotUploadIntervalTicks: 10,
      fetchFn: async (input) => {
        if (input.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'upload-guard',
              slot: 1,
              playerUid: 'u1',
              sessionToken: 'e'.repeat(64),
              role: 'host',
              simVersion: '1.0.0',
              seed: 99,
              configHex: cfgHex,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 99,
              config: arenaCfg,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: 0,
              snapshot: null,
              tickCommands: [],
              safeSpots: [],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        handlers.onOpen();
        return {
          send(data) {
            if (data instanceof Uint8Array) sentFrames.push(data);
          },
          close() {},
        };
      },
    });
    bridge.attach(client);

    try {
      await client.connect('upload-guard');
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerWelcomeFrame({
          slot: 1,
          role: 'host',
          paused: false,
          matchStatus: 0,
          connectedMask: 0b11,
          uploaderSlot: 1,
          seed: 99,
          branchId: 0,
          currentTick: 0,
          config: arenaCfg,
        }),
      );

      // 1. Periodic upload at tick 10 rejects -> MUST NOT produce unhandledRejection
      for (let t = 1; t <= 10; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(0, t, [], arenaCfg).frame,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
      expect(exportCalls).toBe(1);
      expect(unhandled).toEqual([]);

      // 2. Start an in-flight upload at tick 20, request a deferred retry at tick 30,
      //    then lose uploaderSlot to slot 2 BEFORE the in-flight upload finishes ->
      //    deferred retry MUST NOT execute!
      exportMode = 'defer';
      for (let t = 11; t <= 20; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(0, t, [], arenaCfg).frame,
        );
      }
      expect(exportCalls).toBe(2);
      for (let t = 21; t <= 30; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(0, t, [], arenaCfg).frame,
        );
      }
      // Switch uploaderSlot away from slot 1 to slot 2
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerPeerRosterFrame({
          connectedMask: 0b11,
          uploaderSlot: 2,
          playerCount: 2,
          branchId: 0,
          currentTick: 30,
        }),
      );
      exportMode = 'resolve';
      const release = deferredBox.resolve;
      expect(release).not.toBeNull();
      const snapVal = await baseHost.exportState();
      release?.(snapVal);
      await new Promise((r) => setTimeout(r, 25));

      // No third exportState() call should have fired for deferred retry after losing uploaderSlot
      expect(exportCalls).toBe(2);
      // Verify tick 31 also does not trigger a stale deferred upload
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerTickFrame(0, 31, [], arenaCfg).frame,
      );
      await new Promise((r) => setTimeout(r, 25));
      expect(exportCalls).toBe(2);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      client.dispose();
      baseHost.dispose();
    }
  });

  it('defaultOpenBrowserSocket recovers from Blob arrayBuffer rejection and suppresses post-close Blob delivery', async () => {
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    let createdCloseCount = 0;

    class FakeBrowserWebSocket {
      public binaryType = 'blob';
      public readyState = 1;
      public constructor(_url: string, _protocols?: unknown) {}
      public addEventListener(type: string, fn: (ev: unknown) => void): void {
        let set = listeners.get(type);
        if (set === undefined) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      }
      public send(_data: unknown): void {}
      public close(_code?: number, _reason?: string): void {
        createdCloseCount += 1;
        this.readyState = 3;
      }
    }

    const emitWs = (type: string, ev: unknown): void => {
      for (const fn of listeners.get(type) ?? []) {
        fn(ev);
      }
    };

    Object.defineProperty(globalThis, 'WebSocket', {
      value: FakeBrowserWebSocket,
      configurable: true,
      writable: true,
    });

    try {
      const received: (Uint8Array | ArrayBuffer | string)[] = [];
      const errors: string[] = [];
      let closedCalls = 0;

      const connPromise = defaultOpenBrowserSocket('ws://127.0.0.1/ws', ['v1'], {
        onOpen: () => {},
        onMessage: (data) => received.push(data),
        onClose: () => {
          closedCalls += 1;
        },
        onError: (msg) => errors.push(msg),
      });

      emitWs('open', {});
      const conn = await connPromise;

      // 1. Failing Blob must report error and NOT poison subsequent Blob frames
      const failingBlob = new Blob([new Uint8Array([1])]);
      failingBlob.arrayBuffer = async () => {
        throw new Error('corrupt blob');
      };
      const goodBlob = new Blob([new Uint8Array([9, 8, 7])]);
      emitWs('message', { data: failingBlob });
      emitWs('message', { data: goodBlob });

      await new Promise((r) => setTimeout(r, 20));
      expect(errors.length).toBe(1);
      expect(received).toEqual([new Uint8Array([9, 8, 7])]);

      // 2. Pending Blob resolving AFTER close() MUST NOT invoke onMessage
      const lateBlobBox: { resolve: ((buf: ArrayBuffer) => void) | null } = {
        resolve: null,
      };
      const lateBlob = new Blob([new Uint8Array([4, 5])]);
      lateBlob.arrayBuffer = () =>
        new Promise<ArrayBuffer>((resolve) => {
          lateBlobBox.resolve = resolve;
        });
      emitWs('message', { data: lateBlob });
      conn.close(1000, 'Done');
      emitWs('close', { code: 1000, reason: 'Done' });
      lateBlobBox.resolve?.(new Uint8Array([4, 5]).buffer);

      await new Promise((r) => setTimeout(r, 20));
      expect(createdCloseCount).toBe(1);
      expect(closedCalls).toBe(1);
      expect(received).toEqual([new Uint8Array([9, 8, 7])]);
    } finally {
      if (origDesc !== undefined) {
        Object.defineProperty(globalThis, 'WebSocket', origDesc);
      } else {
        Reflect.deleteProperty(globalThis, 'WebSocket');
      }
    }
  });

  it('forwards Authorization: Bearer sessionToken across connect, snapshot fallback, rewind, replay export, and desync bug bundles, and prevents split-brain on rewind /catchup failures', async () => {
    const arenaCfg: ArenaConfig = {
      tickHz: 60,
      arenaRadius: 500,
      maxPlayers: 2,
      turbo: false,
    };
    const cfgHex = bytesToHex(encodeArenaConfig(arenaCfg));
    const sessionToken = 'f'.repeat(64);
    const expectedBearer = `Bearer ${sessionToken}`;
    const readAuthLog: string[] = [];

    const sim = new ArenaSim();
    const bridge = createLockstepHostBridge<0 | 1>({ defaultMatchStatus: 0 });
    let clientRef: LockstepClient<
      ArenaConfig,
      ArenaCommand,
      Record<string, unknown>,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > | null = null;
    const host = new DirectSimHost(sim, {
      maxSnapshots: 2,
      snapshotIntervalTicks: 2,
      onFrame: (f, t) => bridge.onFrame(f, t),
      onConfirmedTick: (e, t) => bridge.onConfirmedTick(e, t),
      onError: (msg) => {
        clientRef?.notifySimError(msg);
      },
    });

    const wsBox: { handlers: RoomSocketHandlers | null; closed: boolean } = {
      handlers: null,
      closed: false,
    };
    let catchupMode: 'corrupt_snap' | 'ok' | 'fail_once' | 'fail_always' = 'corrupt_snap';
    let catchupBranchId = 0;
    let catchupCurrentTick = 2;

    const adapter: LockstepClientAdapter<
      ArenaConfig,
      ArenaCommand,
      ArenaSlotLabel,
      0 | 1,
      ArenaCustomS2C
    > = {
      clientName: 'ArenaClient',
      simVersion: '1.0.0',
      activeMatchStatus: 0,
      protocol: ARENA_PROTOCOL,
      replayCodec: ARENA_REPLAY_CODEC,
      createDefaultConfig: () => arenaCfg,
    };

    const client = new LockstepClient(host, adapter, {
      baseOrigin: 'https://auth.arena.test',
      jitterBufferTicks: 0,
      fetchFn: async (input, init) => {
        if (input.endsWith('/join')) {
          return Response.json({
            roomId: 'auth-rewind-room',
            slot: 1,
            playerUid: 'uid-auth-1',
            sessionToken,
            role: 'host',
            simVersion: '1.0.0',
            seed: 4242,
            configHex: cfgHex,
            branchId: catchupBranchId,
            currentTick: catchupCurrentTick,
            paused: false,
            matchStatus: 0,
          });
        }

        const authHeader = new Headers(init?.headers).get('Authorization');
        readAuthLog.push(`${new URL(input).pathname}:${authHeader ?? 'none'}`);
        if (authHeader !== expectedBearer) {
          return Response.json({ error: 'Missing or invalid Bearer token' }, { status: 401 });
        }

        if (input.includes('/bug-bundle')) {
          const bugBundle: RoomBugBundle<ArenaSlotLabel> = {
            roomId: 'auth-rewind-room',
            simVersion: '1.0.0',
            seed: 4242,
            configHex: cfgHex,
            branchId: catchupBranchId,
            currentTick: catchupCurrentTick,
            replayStreamHex: '',
            desync: {
              branchId: catchupBranchId,
              tick: catchupCurrentTick,
              slotA: 1,
              slotB: 2,
              subsystem: 'motion',
              hashesA: createStateDigest(1, 2, 3, 4, 5),
              hashesB: createStateDigest(9, 2, 3, 4, 5),
            },
            safeSpots: [],
          };
          return Response.json(bugBundle);
        }

        if (catchupMode === 'fail_once') {
          catchupMode = 'ok';
          return new Response('transient wake 503', { status: 503 });
        }
        if (catchupMode === 'fail_always') {
          return new Response('persistent 503', { status: 503 });
        }

        const ignoreSnapshots = new URL(input).searchParams.get('ignoreSnapshots') === '1';
        const useCorruptSnap = catchupMode === 'corrupt_snap' && !ignoreSnapshots;
        if (catchupMode === 'corrupt_snap' && ignoreSnapshots) {
          catchupMode = 'ok';
        }
        const snapSim = new ArenaSim();
        snapSim.init(4242, arenaCfg);
        snapSim.setBranchId(catchupBranchId);
        for (let t = 1; t <= catchupCurrentTick; t += 1) {
          snapSim.step(t, []);
        }
        const validSnap = snapSim.serialize();

        return new Response(
          new Uint8Array(
            ARENA_PROTOCOL.encodeCatchupBundle({
              simVersion: '1.0.0',
              seed: 4242,
              config: arenaCfg,
              branchId: catchupBranchId,
              currentTick: catchupCurrentTick,
              paused: false,
              matchStatus: 0,
              snapshot: ignoreSnapshots
                ? null
                : {
                    branchId: catchupBranchId,
                    tick: catchupCurrentTick,
                    rootHash: useCorruptSnap ? 0xdeadbeef : snapSim.hash().root,
                    stateBlob: validSnap,
                  },
              tickCommands: [],
              safeSpots: [],
            }),
          ),
          { status: 200 },
        );
      },
      openSocketFn: async (_url, _protocols, handlers) => {
        wsBox.handlers = handlers;
        wsBox.closed = false;
        handlers.onOpen();
        return {
          send() {},
          close() {
            wsBox.closed = true;
          },
        };
      },
    });
    clientRef = client;
    bridge.attach(client);

    try {
      // 1. connect() + snapshot-fallback /catchup both carry Authorization: Bearer <sessionToken>
      await client.connect('auth-rewind-room');
      expect(client.getState().usedSnapshotFallback).toBe(true);
      expect(readAuthLog).toEqual([
        `/api/rooms/auth-rewind-room/catchup:${expectedBearer}`,
        `/api/rooms/auth-rewind-room/catchup:${expectedBearer}`,
      ]);

      // Re-connect at tick 10 with a valid snapshot so initFromSnapshot sets minReplayableTick === 10 (> 2)
      client.disconnect();
      catchupMode = 'ok';
      catchupBranchId = 0;
      catchupCurrentTick = 10;
      await client.connect('auth-rewind-room');
      expect(client.getState().usedSnapshotFallback).toBe(false);
      expect(host.getTelemetry()?.minReplayableTick).toBe(10);

      for (let t = 11; t <= 12; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(0, t, [], arenaCfg).frame,
        );
      }

      // 2. exportFullReplay() when minReplayableTick > 0 fetches /catchup?ignoreSnapshots=1 WITH Bearer token
      catchupBranchId = 0;
      catchupCurrentTick = 12;
      const replay = await client.exportFullReplay();
      expect(replay.usedCatchupHistory).toBe(true);
      expect(replay.tick).toBe(12);

      // 3. Rewind below minReplayableTick with transient single /catchup 503:
      //    - blocks sendCommands() while hydrating
      //    - retries /catchup WITH Bearer token and recovers cleanly onto branch 1!
      catchupMode = 'fail_once';
      catchupBranchId = 1;
      catchupCurrentTick = 2;
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
          paused: false,
          actorSlot: 1,
          branchId: 1,
          targetTick: 2,
        }),
      );
      // While rewind rehydration is in flight, both player and host frame sends MUST be blocked
      expect(
        client.sendCommands([{ tick: 0, seq: 0, playerId: 1, kind: 1, dx: 1, dy: 0 }]),
      ).toBe(false);
      expect(client.sendCustomHostFrame(new Uint8Array([CUSTOM_C2S_PING, 9]))).toBe(
        false,
      );

      // Buffer tick 3 on branch 1 while rewind catchup retry is in flight
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerTickFrame(
          1,
          3,
          [{ tick: 3, seq: 0, playerId: 1, kind: 1, dx: 5, dy: 0 }],
          arenaCfg,
        ).frame,
      );

      await new Promise((r) => setTimeout(r, 30));
      expect(client.getState().phase).toBe('connected');
      expect(client.sendCustomHostFrame(new Uint8Array([CUSTOM_C2S_PING, 9]))).toBe(
        true,
      );
      expect(client.getBranchId()).toBe(1);
      expect(client.getAppliedTick()).toBe(3);
      expect(sim.getPosition().x).toBe(5);

      // 4. Desync auto-freeze AND manual exportDesyncBugBundle() both carry Authorization: Bearer <sessionToken>
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerDesyncAlertFrame({
          slotA: 1,
          slotB: 2,
          subsystem: 'motion',
          branchId: 1,
          tick: 3,
          hashA: 1,
          hashB: 9,
        }),
      );
      const frozen = await client.waitForFrozenDesyncBugBundle();
      expect(frozen?.serverBundle.roomId).toBe('auth-rewind-room');
      const manualDiag = await client.exportDesyncBugBundle();
      expect(manualDiag.serverBundle.roomId).toBe('auth-rewind-room');

      // Advance again so minReplayableTick > 1, then trigger persistent /catchup failure on branch 2 ->
      // MUST close socket and transition phase -> 'error' (never left in split-brain 'connected' on branch 2!)
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerPauseStateFrame({
          paused: false,
          matchStatus: 0,
          actorSlot: 1,
          branchId: 1,
          currentTick: 3,
        }),
      );
      for (let t = 4; t <= 12; t += 1) {
        wsBox.handlers?.onMessage(
          ARENA_PROTOCOL.encodeServerTickFrame(1, t, [], arenaCfg).frame,
        );
      }
      catchupMode = 'fail_always';
      catchupBranchId = 2;
      catchupCurrentTick = 1;
      wsBox.handlers?.onMessage(
        ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
          paused: false,
          actorSlot: 1,
          branchId: 2,
          targetTick: 1,
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(wsBox.closed).toBe(true);
      expect(client.getState().phase).toBe('error');
      expect(client.getState().lastError).toContain('Rewind re-hydration failed');
      expect(readAuthLog.every((entry) => entry.endsWith(`:${expectedBearer}`))).toBe(true);
    } finally {
      bridge.detach();
      client.dispose();
      host.dispose();
    }
  });
});
