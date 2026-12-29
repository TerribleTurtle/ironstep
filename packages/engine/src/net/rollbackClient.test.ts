import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  WS_C2S_CLOCK_PING,
  WS_S2C_CLOCK_PONG,
  bytesToHex,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import { DirectSimHost } from '../runtime/directSimHost.ts';
import type { RuntimeScheduler, RuntimeTimerHandle } from '../runtime/workerRuntime.ts';
import {
  BinaryReader,
  BinaryWriter,
  FNV1A_OFFSET_BASIS,
  RepeatLastCommandPredictor,
  createCommandStreamCodec,
  createStateDigest,
  digestsEqual,
  fnv1aI32,
  fnv1aU32,
} from '../sim/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  PeerLinkState,
  SimModule,
  StateDigest,
} from '../sim/index.ts';
import { LockstepClient, RollbackClockController } from './index.ts';
import type {
  LockstepClientAdapter,
  LockstepSimHost,
  RoomSocketConnection,
  RoomSocketHandlers,
} from './index.ts';

interface DuelConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

interface DuelCmd extends BaseSimCommand {
  readonly dx: number;
}

const MATCH_ACTIVE = LOCKSTEP_MATCH_ACTIVE;
const MATCH_VICTORY = 1 as const;
type DuelMatchStatus = typeof MATCH_ACTIVE | typeof MATCH_VICTORY;

const CMD_STEP = 1 as const;
const CMD_WIN = 2 as const;

function encodeDuelConfig(cfg: DuelConfig): Uint8Array {
  const w = new BinaryWriter(2);
  w.writeByte(cfg.tickHz);
  w.writeByte(cfg.playerCount);
  return w.toUint8Array();
}

function decodeDuelConfig(bytes: Uint8Array): DuelConfig {
  const r = new BinaryReader(bytes);
  const hz = r.readByte();
  if (hz !== 20) throw new RangeError(`Expected 20Hz config, got ${hz}`);
  const playerCount = r.readByte();
  return { tickHz: 20, playerCount };
}

const DUEL_CMD_CODEC = createCommandStreamCodec<DuelConfig, DuelCmd>({
  validateCommand(cmd) {
    if (cmd.playerId < 1 || cmd.playerId > 4) {
      throw new RangeError(`Invalid playerId ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.dx);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const playerId = r.readByte();
    const kind = r.readByte();
    const dx = r.readZigZagI32();
    return { tick, seq, playerId, kind, dx };
  },
});

const DUEL_PROTOCOL = createLockstepProtocolCodec<
  DuelConfig,
  DuelCmd,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  DuelMatchStatus
>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is DuelMatchStatus =>
    raw === MATCH_ACTIVE || raw === MATCH_VICTORY,
  encodeConfig: encodeDuelConfig,
  decodeConfig: decodeDuelConfig,
  encodeCommandPacket: DUEL_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: DUEL_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: DUEL_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: DUEL_CMD_CODEC.decodeTickCommands,
});

class FakeClockScheduler implements RuntimeScheduler {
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

  public scheduleInterval(cb: () => void, intervalMs: number): () => void {
    let active = true;
    let handle: RuntimeTimerHandle | null = null;
    const arm = (): void => {
      if (!active) return;
      handle = this.setTimeout(() => {
        if (!active) return;
        cb();
        arm();
      }, intervalMs);
    };
    arm();
    return () => {
      active = false;
      if (handle !== null) {
        this.clearTimeout(handle);
        handle = null;
      }
    };
  }

  public advanceBy(ms: number): void {
    const target = this.currentMs + ms;
    while (true) {
      let nextId: number | null = null;
      let nextDue = Infinity;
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

class DuelSim implements SimModule<DuelConfig, DuelCmd, { readonly v: number }, DuelMatchStatus> {
  public readonly simVersion = '0.1.0-duel';
  private tick = 0;
  private branchId = 0;
  private p1 = 0;
  private p2 = 0;
  private status: DuelMatchStatus = MATCH_ACTIVE;

  public getMaxSnapshotByteLength(): number {
    return 20;
  }

  public init(_seed: number, _config: DuelConfig): void {
    this.tick = 0;
    this.branchId = 0;
    this.p1 = 0;
    this.p2 = 0;
    this.status = MATCH_ACTIVE;
  }

  public getTick(): number {
    return this.tick;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public step(tick: number, commands: readonly DuelCmd[]): void {
    this.tick = tick >>> 0;
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      if (cmd.kind === CMD_STEP) {
        if (cmd.playerId === 1) this.p1 = (this.p1 + cmd.dx) | 0;
        if (cmd.playerId === 2) this.p2 = (this.p2 + cmd.dx) | 0;
      } else if (cmd.kind === CMD_WIN) {
        this.status = MATCH_VICTORY;
      }
    }
  }

  public hash(): StateDigest {
    let h0 = fnv1aU32(FNV1A_OFFSET_BASIS, this.tick);
    h0 = fnv1aI32(h0, this.p1);
    h0 = fnv1aI32(h0, this.p2);
    const h1 = fnv1aU32(FNV1A_OFFSET_BASIS, this.status);
    return createStateDigest(h0, h1, 0, 0, 0);
  }

  public serializeInto(dest: Uint8Array): number {
    const dv = new DataView(dest.buffer, dest.byteOffset, dest.byteLength);
    dv.setUint32(0, this.tick, true);
    dv.setUint32(4, this.branchId, true);
    dv.setInt32(8, this.p1, true);
    dv.setInt32(12, this.p2, true);
    dv.setUint32(16, this.status, true);
    return 20;
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(20);
    this.serializeInto(out);
    return out;
  }

  public deserializeInPlace(src: Uint8Array): void {
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    this.tick = dv.getUint32(0, true);
    this.branchId = dv.getUint32(4, true);
    this.p1 = dv.getInt32(8, true);
    this.p2 = dv.getInt32(12, true);
    this.status = dv.getUint32(16, true) === MATCH_VICTORY ? MATCH_VICTORY : MATCH_ACTIVE;
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public packRenderFrame(): PackedFrameMeta<{ readonly v: number }, DuelMatchStatus> {
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: 2,
      worldVersion: 1,
      worldDelta: null,
      hud: this.status,
      hashes: this.hash(),
    };
  }

  public getPositions(): { readonly p1: number; readonly p2: number; readonly status: DuelMatchStatus } {
    return { p1: this.p1, p2: this.p2, status: this.status };
  }
}

describe('CLOCK_PING / CLOCK_PONG wire codec & RollbackClockController', () => {
  it('encodes and decodes additive CLOCK_PING (0x0f) and CLOCK_PONG (0x22) frames strictly', () => {
    const pingBytes = DUEL_PROTOCOL.encodeClientClockPingFrame({
      branchId: 3,
      seq: 42,
      clientSendMs: 123456,
    });
    expect(pingBytes[0]).toBe(WS_C2S_CLOCK_PING);
    expect(pingBytes.byteLength).toBe(13);
    expect(DUEL_PROTOCOL.decodeClientWsFrame(pingBytes)).toEqual({
      type: 'clockPing',
      branchId: 3,
      seq: 42,
      clientSendMs: 123456,
    });
    expect(() => DUEL_PROTOCOL.decodeClientWsFrame(pingBytes.subarray(0, 10))).toThrow(
      RangeError,
    );

    const pongBytes = DUEL_PROTOCOL.encodeServerClockPongFrame({
      branchId: 3,
      seq: 42,
      clientSendMs: 123456,
      serverTick: 99,
    });
    expect(pongBytes[0]).toBe(WS_S2C_CLOCK_PONG);
    expect(pongBytes.byteLength).toBe(17);
    expect(DUEL_PROTOCOL.decodeServerWsFrame(pongBytes)).toEqual({
      type: 'clockPong',
      branchId: 3,
      seq: 42,
      clientSendMs: 123456,
      serverTick: 99,
    });
    expect(() => DUEL_PROTOCOL.decodeServerWsFrame(pongBytes.subarray(0, 12))).toThrow(
      RangeError,
    );
  });

  it('paces sub-ms clock dilation, enforces auto-delay hysteresis, and classifies PeerLinkStatus', () => {
    const ctrl = new RollbackClockController({
      tickHz: 20,
      maxRollbackFrames: 16,
      fixedInputDelayTicks: 0,
      autoInputDelay: true,
    });

    // Client behind ideal target -> positive dilation (> 1.0)
    const sample1 = ctrl.recordPong(
      { branchId: 0, seq: 1, clientSendMs: 1000, serverTick: 20 },
      1080, // RTT = 80ms (oneWay = 40ms -> ~0.8 tick)
      18, // local predictedTick behind serverTick (20)
    );
    expect(sample1.rttMs).toBe(80);
    expect(sample1.rateMultiplier).toBeGreaterThan(1);
    expect(sample1.rateMultiplier).toBeLessThanOrEqual(1.05);

    // Client far ahead of ideal target -> negative dilation (< 1.0)
    const sample2 = ctrl.recordPong(
      { branchId: 0, seq: 2, clientSendMs: 2000, serverTick: 20 },
      2080,
      28,
    );
    expect(sample2.rateMultiplier).toBeLessThan(1);
    expect(sample2.rateMultiplier).toBeGreaterThanOrEqual(0.95);

    // Auto-delay hysteresis: single high-RTT spike must NOT immediately bump delay
    ctrl.recordPong({ branchId: 0, seq: 3, clientSendMs: 3000, serverTick: 25 }, 3260, 26);
    expect(ctrl.getInputDelayTicks()).toBe(0);

    // Sustained high RTT bumps delay after hysteresis samples
    for (let i = 4; i <= 10; i += 1) {
      ctrl.recordPong(
        { branchId: 0, seq: i, clientSendMs: i * 1000, serverTick: 25 + i },
        i * 1000 + 260,
        26 + i,
      );
    }
    expect(ctrl.getInputDelayTicks()).toBeGreaterThanOrEqual(1);
    expect(ctrl.getInputDelayTicks()).toBeLessThanOrEqual(4);

    // PeerLinkStatus classification
    expect(ctrl.classifyPeerLink(false, 0)).toBe('disconnected');
    expect(ctrl.classifyPeerLink(true, 16)).toBe('stalled');
    expect(ctrl.classifyPeerLink(true, 8)).toBe('degraded');
  });
});

describe('LockstepClient rollback sync mode (multi-client simulated latency/jitter + zero-rollback spectators)', () => {
  it('converges 2 rollback players bit-exactly under asymmetric latency/jitter, keeps spectators in remote mode, gates CLOCK_PING, and uses confirmed-only heartbeats/hashCheck', async () => {
    const scheduler = new FakeClockScheduler();
    const cfg: DuelConfig = { tickHz: 20, playerCount: 2 };
    const cfgHex = bytesToHex(encodeDuelConfig(cfg));

    // Virtual relay with per-peer simulated one-way latency & jitter
    interface PeerPipe {
      readonly slot: number;
      readonly role: 'host' | 'guest' | 'spectator';
      readonly latencyMs: number;
      handlers: RoomSocketHandlers | null;
      sentFrames: Uint8Array[];
      clockPingsReceived: number;
    }

    const peers = new Map<number, PeerPipe>();
    let serverTick = 0;
    let serverPaused = false;
    const serverInLobby = false;
    let pendingServerCmds: DuelCmd[] = [];
    let nextSeq = 0;

    const deliverToPeer = (peer: PeerPipe, payload: Uint8Array, extraDelayMs = 0): void => {
      scheduler.setTimeout(() => {
        peer.handlers?.onMessage(payload);
      }, peer.latencyMs + extraDelayMs);
    };

    const closeServerTick = (): void => {
      if (serverPaused || serverInLobby) return;
      serverTick += 1;
      const cmds = pendingServerCmds.map((cmd, idx) => ({
        ...cmd,
        tick: serverTick,
        seq: idx,
      }));
      pendingServerCmds = [];
      nextSeq = 0;
      const { frame } = DUEL_PROTOCOL.encodeServerTickFrame(0, serverTick, cmds, cfg);
      for (const peer of peers.values()) {
        // Add small alternating jitter on peer 2 to exercise ±1 tick reconciliation
        const jitter = peer.slot === 2 ? (serverTick % 2 === 0 ? 15 : 0) : 0;
        deliverToPeer(peer, frame, jitter);
      }
    };

    const adapter: LockstepClientAdapter<
      DuelConfig,
      DuelCmd,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      DuelMatchStatus
    > = {
      activeMatchStatus: MATCH_ACTIVE,
      createDefaultConfig: () => cfg,
      protocol: DUEL_PROTOCOL,
      simVersion: '0.1.0-duel',
    };

    const makePeerClient = (
      slot: number,
      role: 'host' | 'guest' | 'spectator',
      latencyMs: number,
    ) => {
      const sim = new DuelSim();
      const peer: PeerPipe = {
        slot,
        role,
        latencyMs,
        handlers: null,
        sentFrames: [],
        clockPingsReceived: 0,
      };
      peers.set(slot, peer);

      const peerLinkChanges: PeerLinkState[] = [];
      let clientRef: LockstepClient<
        DuelConfig,
        DuelCmd,
        Record<string, never>,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        DuelMatchStatus
      > | null = null;

      const host = new DirectSimHost(sim, {
        scheduler,
        tickHz: 20,
        rollback: { inputPredictor: new RepeatLastCommandPredictor<DuelCmd>() },
        onConfirmedTick: (ev, tel) => {
          const status = host.getFrontFrame()?.meta.hud ?? MATCH_ACTIVE;
          clientRef?.notifyConfirmedTick(ev.sessionId, ev.tick, ev.branchId, ev.hashes, status);
          void tel;
        },
        onFrame: (frame, tel) => {
          clientRef?.notifySimFrame(
            tel.sessionId,
            frame.meta.tick,
            frame.meta.branchId,
            frame.meta.hashes,
            frame.meta.hud ?? MATCH_ACTIVE,
          );
        },
      });

      const token = `${slot}`.repeat(64);
      const client = new LockstepClient<
        DuelConfig,
        DuelCmd,
        Record<string, never>,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        DuelMatchStatus
      >(host, adapter, {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 16, inputDelayTicks: 0 },
        clockPingIntervalMs: 300,
        heartbeatIntervalTicks: 5,
        autoUploadSnapshots: false,
        now: () => scheduler.now(),
        scheduleInterval: (cb, ms) => scheduler.scheduleInterval(cb, ms),
        onPeerLinkStateChange: (st) => {
          peerLinkChanges.push(st);
        },
        fetchFn: async (input: string) => {
          if (input.includes('/join')) {
            return new Response(
              JSON.stringify({
                roomId: 'duel-room',
                slot,
                playerUid: `uid-${slot}`,
                sessionToken: token,
                role,
                simVersion: '0.1.0-duel',
                seed: 777,
                configHex: cfgHex,
                branchId: 0,
                currentTick: serverTick,
                paused: serverPaused,
                matchStatus: MATCH_ACTIVE,
                inLobby: serverInLobby,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          const bundle = DUEL_PROTOCOL.encodeCatchupBundle({
            simVersion: '0.1.0-duel',
            seed: 777,
            config: cfg,
            branchId: 0,
            currentTick: serverTick,
            paused: serverPaused,
            matchStatus: MATCH_ACTIVE,
            snapshot: null,
            tickCommands: [],
            safeSpots: [],
            players: [
              { slot: 1, role: 'host', displayName: 'P1', connected: true },
              { slot: 2, role: 'guest', displayName: 'P2', connected: true },
            ],
            spectatorCount: 1,
          });
          return new Response(bundle.slice().buffer, { status: 200 });
        },
        openSocketFn: (_url, _protocols, handlers): RoomSocketConnection => {
          peer.handlers = handlers;
          scheduler.setTimeout(() => {
            handlers.onOpen();
            handlers.onMessage(
              DUEL_PROTOCOL.encodeServerWelcomeFrame({
                slot,
                role,
                paused: serverPaused,
                matchStatus: MATCH_ACTIVE,
                connectedMask: 0b11,
                uploaderSlot: 1,
                seed: 777,
                branchId: 0,
                currentTick: serverTick,
                config: cfg,
              }),
            );
          }, 1);
          return {
            send: (data) => {
              if (typeof data === 'string') return;
              const copy = data.slice();
              peer.sentFrames.push(copy);
              const decoded = DUEL_PROTOCOL.decodeClientWsFrame(copy, cfg);
              if (decoded.type === 'commands') {
                scheduler.setTimeout(() => {
                  for (const c of decoded.packet.commands) {
                    pendingServerCmds.push({ ...c, seq: nextSeq++, playerId: slot });
                  }
                }, latencyMs);
              } else if (decoded.type === 'clockPing') {
                peer.clockPingsReceived += 1;
                if (!serverPaused && !serverInLobby && role !== 'spectator') {
                  scheduler.setTimeout(() => {
                    const pong = DUEL_PROTOCOL.encodeServerClockPongFrame({
                      branchId: 0,
                      seq: decoded.seq,
                      clientSendMs: decoded.clientSendMs,
                      serverTick,
                    });
                    deliverToPeer(peer, pong);
                  }, latencyMs);
                }
              }
            },
            close: () => {
              peer.handlers = null;
            },
          };
        },
      });
      clientRef = client;
      return { sim, host, client, peer, peerLinkChanges };
    };

    const p1 = makePeerClient(1, 'host', 25); // 50ms RTT
    const p2 = makePeerClient(2, 'guest', 55); // 110ms RTT + jitter
    const spec = makePeerClient(0, 'spectator', 30);

    const connectAll = Promise.all([
      p1.client.connect('duel-room'),
      p2.client.connect('duel-room'),
      spec.client.connect('duel-room'),
    ]);
    scheduler.advanceBy(10);
    await connectAll;

    // Zero-rollback spectators stay in 'remote' mode while players run in 'rollback' mode!
    expect(p1.host.getTelemetry()?.clockMode).toBe('rollback');
    expect(p2.host.getTelemetry()?.clockMode).toBe('rollback');
    expect(spec.host.getTelemetry()?.clockMode).toBe('remote');

    // Run 20 ticks (1000ms) with interleaved player commands
    for (let t = 1; t <= 20; t += 1) {
      if (t === 3 || t === 7 || t === 12) {
        p1.client.sendCommands([{ tick: 0, seq: 0, playerId: 1, kind: CMD_STEP, dx: 4 }]);
      }
      if (t === 4 || t === 9 || t === 14) {
        p2.client.sendCommands([{ tick: 0, seq: 0, playerId: 2, kind: CMD_STEP, dx: -3 }]);
      }
      scheduler.advanceBy(50);
      closeServerTick();
    }

    // Drain remaining in-flight frames
    scheduler.advanceBy(250);

    // Pause both peers so speculative states snap cleanly to confirmedTick and verify bit-exact convergence!
    serverPaused = true;
    const pauseFrame = DUEL_PROTOCOL.encodeServerPauseStateFrame({
      paused: true,
      matchStatus: MATCH_ACTIVE,
      actorSlot: 1,
      branchId: 0,
      currentTick: serverTick,
    });
    for (const peer of peers.values()) {
      deliverToPeer(peer, pauseFrame);
    }
    scheduler.advanceBy(200);

    expect(p1.host.getConfirmedTick()).toBe(20);
    expect(p2.host.getConfirmedTick()).toBe(20);
    expect(p1.sim.getPositions()).toEqual(p2.sim.getPositions());
    expect(p1.sim.getPositions()).toEqual({ p1: 12, p2: -9, status: MATCH_ACTIVE });
    expect(
      digestsEqual(
        p1.host.getFrontFrame()!.meta.hashes,
        p2.host.getFrontFrame()!.meta.hashes,
      ),
    ).toBe(true);
    // Spectator converged to exact same state too
    expect(spec.sim.getPositions()).toEqual(p1.sim.getPositions());

    // Players sent CLOCK_PING while active, spectator sent ZERO CLOCK_PING!
    expect(p1.peer.clockPingsReceived).toBeGreaterThan(0);
    expect(p2.peer.clockPingsReceived).toBeGreaterThan(0);
    expect(spec.peer.clockPingsReceived).toBe(0);

    // While paused, ZERO additional CLOCK_PING frames may be sent!
    const p1PingsAtPause = p1.peer.clockPingsReceived;
    scheduler.advanceBy(1500);
    expect(p1.peer.clockPingsReceived).toBe(p1PingsAtPause);

    // RollbackNetMetrics populated on players (with real rollbacks & mispredictions) and null on spectator
    const p1Metrics = p1.client.getRollbackNetMetrics();
    const p2Metrics = p2.client.getRollbackNetMetrics();
    expect(p1Metrics).not.toBeNull();
    expect(p2Metrics).not.toBeNull();
    expect(p1Metrics!.rttMs).toBeGreaterThan(0);
    expect(p1Metrics!.confirmedTick).toBe(20);
    expect(p1Metrics!.rollbackCount).toBeGreaterThan(0);
    expect(p1Metrics!.mispredictionCount).toBeGreaterThan(0);
    expect(p1Metrics!.maxRollbackDepth).toBeGreaterThan(0);
    expect(p2Metrics!.rttMs).toBeGreaterThan(0);
    expect(p2Metrics!.confirmedTick).toBe(20);
    expect(p2Metrics!.rollbackCount).toBeGreaterThan(0);
    expect(p2Metrics!.mispredictionCount).toBeGreaterThan(0);
    expect(p2Metrics!.maxRollbackDepth).toBeGreaterThan(0);
    expect(spec.client.getRollbackNetMetrics()).toBeNull();

    // Confirmed-hash ring answers WS_S2C_HASH_CHECK for an earlier confirmed tick (e.g. tick 15)!
    const hbBefore = p1.peer.sentFrames.filter((b) => b[0] === 0x02).length;
    p1.peer.handlers?.onMessage(DUEL_PROTOCOL.encodeServerHashCheckFrame(0, 15));
    const hbAfter = p1.peer.sentFrames.filter((b) => b[0] === 0x02);
    expect(hbAfter.length).toBe(hbBefore + 1);
    const decodedHb = DUEL_PROTOCOL.decodeClientWsFrame(hbAfter[hbAfter.length - 1]!);
    expect(decodedHb.type).toBe('heartbeat');
    if (decodedHb.type === 'heartbeat') {
      expect(decodedHb.tick).toBe(15);
    }

    // PeerLinkState hook fired on peer disconnect via peerRoster
    p1.peer.handlers?.onMessage(
      DUEL_PROTOCOL.encodeServerPeerRosterFrame({
        connectedMask: 0b01, // slot 2 disconnected
        uploaderSlot: 1,
        playerCount: 2,
        branchId: 0,
        currentTick: 20,
      }),
    );
    expect(p1.peerLinkChanges.some((s) => s.slot === 2 && s.status === 'disconnected')).toBe(
      true,
    );

    p1.client.dispose();
    p2.client.dispose();
    spec.client.dispose();
    p1.host.dispose();
    p2.host.dispose();
    spec.host.dispose();
  });

  it('rejects syncMode: rollback when given a legacy LockstepSimHost lacking rollback methods', () => {
    const cfg: DuelConfig = { tickHz: 20, playerCount: 2 };
    const legacyHost: LockstepSimHost<DuelConfig, DuelCmd> = {
      init: () => 1,
      initFromSnapshot: () => 1,
      setPaused: () => undefined,
      pushRemoteTick: () => undefined,
      pushRemoteCatchup: () => undefined,
      pushRemoteBranch: () => undefined,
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
    };

    expect(
      () =>
        new LockstepClient(
          legacyHost,
          {
            activeMatchStatus: MATCH_ACTIVE,
            createDefaultConfig: () => cfg,
            protocol: DUEL_PROTOCOL,
          },
          { syncMode: 'rollback' },
        ),
    ).toThrow(/RollbackSimHost/);
  });

  it('resumes CLOCK_PING after non-local remoteBranch re-hydration and avoids false disconnected blip before welcome', async () => {
    const scheduler = new FakeClockScheduler();
    const cfg: DuelConfig = { tickHz: 20, playerCount: 2 };
    const cfgHex = bytesToHex(encodeDuelConfig(cfg));
    const sim = new DuelSim();

    const peerLinkEvents: PeerLinkState[] = [];
    const sockState: { handlers: RoomSocketHandlers | null } = { handlers: null };
    let clockPings = 0;
    let bundleBranchId = 0;
    let bundleTick = 0;
    let bundleSnapshot: Uint8Array | null = null;
    let bundleSnapshotTick = 0;
    let bundleSnapshotRoot = 0;

    let clientRef: LockstepClient<
      DuelConfig,
      DuelCmd,
      Record<string, never>,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      DuelMatchStatus
    > | null = null;

    const host = new DirectSimHost(sim, {
      scheduler,
      tickHz: 20,
      onConfirmedTick: (ev) => {
        clientRef?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          MATCH_ACTIVE,
        );
      },
      onFrame: (frame, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          frame.meta.tick,
          frame.meta.branchId,
          frame.meta.hashes,
          frame.meta.hud ?? MATCH_ACTIVE,
        );
      },
    });

    // Build a valid tick-10 snapshot so client starts with minReplayableTick = 10
    const snapSim = new DuelSim();
    snapSim.init(777, cfg);
    for (let t = 1; t <= 10; t += 1) {
      snapSim.step(t, []);
    }
    bundleSnapshot = snapSim.serialize();
    bundleSnapshotTick = 10;
    bundleSnapshotRoot = snapSim.hash().root;
    bundleTick = 10;

    const client = new LockstepClient<
      DuelConfig,
      DuelCmd,
      Record<string, never>,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      DuelMatchStatus
    >(
      host,
      {
        activeMatchStatus: MATCH_ACTIVE,
        createDefaultConfig: () => cfg,
        protocol: DUEL_PROTOCOL,
        simVersion: '0.1.0-duel',
      },
      {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 16 },
        clockPingIntervalMs: 300,
        now: () => scheduler.now(),
        scheduleInterval: (cb, ms) => scheduler.scheduleInterval(cb, ms),
        onPeerLinkStateChange: (ev) => peerLinkEvents.push(ev),
        fetchFn: async (input: string) => {
          if (input.includes('/join')) {
            return new Response(
              JSON.stringify({
                roomId: 'rehydrate-room',
                slot: 1,
                playerUid: 'uid-1',
                sessionToken: 'a'.repeat(64),
                role: 'host',
                simVersion: '0.1.0-duel',
                seed: 777,
                configHex: cfgHex,
                branchId: bundleBranchId,
                currentTick: bundleTick,
                paused: false,
                matchStatus: MATCH_ACTIVE,
                inLobby: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          const bundle = DUEL_PROTOCOL.encodeCatchupBundle({
            simVersion: '0.1.0-duel',
            seed: 777,
            config: cfg,
            branchId: bundleBranchId,
            currentTick: bundleTick,
            paused: false,
            matchStatus: MATCH_ACTIVE,
            snapshot:
              bundleSnapshot !== null
                ? {
                    tick: bundleSnapshotTick,
                    branchId: bundleBranchId,
                    rootHash: bundleSnapshotRoot,
                    stateBlob: bundleSnapshot,
                  }
                : null,
            tickCommands: [],
            safeSpots: [],
            players: [{ slot: 1, role: 'host', displayName: 'P1', connected: true }],
            spectatorCount: 0,
          });
          return new Response(bundle.slice().buffer, { status: 200 });
        },
        openSocketFn: (_url, _protocols, handlers): RoomSocketConnection => {
          sockState.handlers = handlers;
          // Intentionally delay WS_S2C_WELCOME until AFTER connect() HTTP /catchup finishes
          scheduler.setTimeout(() => {
            handlers.onOpen();
            handlers.onMessage(
              DUEL_PROTOCOL.encodeServerWelcomeFrame({
                slot: 1,
                role: 'host',
                paused: false,
                matchStatus: MATCH_ACTIVE,
                connectedMask: 0b01,
                uploaderSlot: 1,
                seed: 777,
                branchId: 0,
                currentTick: 10,
                config: cfg,
              }),
            );
          }, 20);
          return {
            send: (data) => {
              if (typeof data === 'string') return;
              const decoded = DUEL_PROTOCOL.decodeClientWsFrame(data, cfg);
              if (decoded.type === 'clockPing') {
                clockPings += 1;
              }
            },
            close: () => {
              sockState.handlers = null;
            },
          };
        },
      },
    );
    clientRef = client;

    await client.connect('rehydrate-room');
    // Before delayed welcome arrives, NO false 'disconnected' blip was emitted!
    expect(peerLinkEvents.some((e) => e.status === 'disconnected')).toBe(false);

    scheduler.advanceBy(30); // Welcome arrives
    expect(peerLinkEvents.some((e) => e.slot === 1 && e.status === 'nominal')).toBe(true);

    // Pause first so clock ping loop stops (cancelClockPingInterval === null)
    sockState.handlers?.onMessage(
      DUEL_PROTOCOL.encodeServerPauseStateFrame({
        paused: true,
        matchStatus: MATCH_ACTIVE,
        actorSlot: 1,
        branchId: 0,
        currentTick: 10,
      }),
    );

    // Trigger non-local remoteBranch to targetTick=2 (< minReplayableTick=10), unpaused!
    bundleBranchId = 1;
    bundleTick = 2;
    bundleSnapshot = null;
    const pingsBeforeRehydrate = clockPings;
    sockState.handlers?.onMessage(
      DUEL_PROTOCOL.encodeServerRemoteBranchFrame({
        paused: false,
        actorSlot: 1,
        branchId: 1,
        targetTick: 2,
      }),
    );
    // Let async fetchCatchupBundle() + Response.arrayBuffer() + hydrateWorkerFromBundle() settle
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 10));

    // CLOCK_PING loop MUST have resumed automatically after non-local re-hydration!
    scheduler.advanceBy(650);
    expect(clockPings).toBeGreaterThan(pingsBeforeRehydrate);

    client.dispose();
    host.dispose();
  });

  it('aligns WS_C2S_COMMANDS target tick with autoInputDelay under 220 ms RTT so local inputs do not self-rollback', async () => {
    const scheduler = new FakeClockScheduler();
    const cfg: DuelConfig = { tickHz: 20, playerCount: 1 };
    const cfgHex = bytesToHex(encodeDuelConfig(cfg));
    const oneWayMs = 110; // 220 ms RTT -> autoInputDelay ramps to >= 1 tick at 20 Hz

    let serverTick = 0;
    let handlersRef: RoomSocketHandlers | null = null;
    const sentCommandTicks: number[] = [];
    const scheduledByTick = new Map<number, DuelCmd[]>();

    const deliverToClient = (payload: Uint8Array): void => {
      scheduler.setTimeout(() => {
        handlersRef?.onMessage(payload);
      }, oneWayMs);
    };

    const closeServerTick = (): void => {
      serverTick += 1;
      const queued = scheduledByTick.get(serverTick) ?? [];
      scheduledByTick.delete(serverTick);
      const cmds = queued.map((cmd, idx) => ({
        ...cmd,
        tick: serverTick,
        seq: idx,
      }));
      const { frame } = DUEL_PROTOCOL.encodeServerTickFrame(0, serverTick, cmds, cfg);
      deliverToClient(frame);
    };

    const sim = new DuelSim();
    let clientRef: LockstepClient<
      DuelConfig,
      DuelCmd,
      Record<string, never>,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      DuelMatchStatus
    > | null = null;

    const host = new DirectSimHost(sim, {
      scheduler,
      tickHz: 20,
      onConfirmedTick: (ev) => {
        clientRef?.notifyConfirmedTick(
          ev.sessionId,
          ev.tick,
          ev.branchId,
          ev.hashes,
          MATCH_ACTIVE,
        );
      },
      onFrame: (frame, tel) => {
        clientRef?.notifySimFrame(
          tel.sessionId,
          frame.meta.tick,
          frame.meta.branchId,
          frame.meta.hashes,
          frame.meta.hud ?? MATCH_ACTIVE,
        );
      },
    });

    const client = new LockstepClient<
      DuelConfig,
      DuelCmd,
      Record<string, never>,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      DuelMatchStatus
    >(
      host,
      {
        activeMatchStatus: MATCH_ACTIVE,
        createDefaultConfig: () => cfg,
        protocol: DUEL_PROTOCOL,
        simVersion: '0.1.0-duel',
      },
      {
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 16 },
        autoInputDelay: true,
        clockPingIntervalMs: 300,
        now: () => scheduler.now(),
        scheduleInterval: (cb, ms) => scheduler.scheduleInterval(cb, ms),
        fetchFn: async (input: string) => {
          if (input.includes('/join')) {
            return new Response(
              JSON.stringify({
                roomId: 'auto-delay-room',
                slot: 1,
                playerUid: 'uid-1',
                sessionToken: 'b'.repeat(64),
                role: 'host',
                simVersion: '0.1.0-duel',
                seed: 9001,
                configHex: cfgHex,
                branchId: 0,
                currentTick: 0,
                paused: false,
                matchStatus: MATCH_ACTIVE,
                inLobby: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          const bundle = DUEL_PROTOCOL.encodeCatchupBundle({
            simVersion: '0.1.0-duel',
            seed: 9001,
            config: cfg,
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: MATCH_ACTIVE,
            snapshot: null,
            tickCommands: [],
            safeSpots: [],
            players: [{ slot: 1, role: 'host', displayName: 'P1', connected: true }],
            spectatorCount: 0,
          });
          return new Response(bundle.slice().buffer, { status: 200 });
        },
        openSocketFn: (_url, _protocols, handlers): RoomSocketConnection => {
          handlersRef = handlers;
          scheduler.setTimeout(() => {
            handlers.onOpen();
            handlers.onMessage(
              DUEL_PROTOCOL.encodeServerWelcomeFrame({
                slot: 1,
                role: 'host',
                paused: false,
                matchStatus: MATCH_ACTIVE,
                connectedMask: 0b01,
                uploaderSlot: 1,
                seed: 9001,
                branchId: 0,
                currentTick: 0,
                config: cfg,
              }),
            );
          }, 0);
          return {
            send: (data) => {
              if (typeof data === 'string') return;
              const copy = data.slice();
              scheduler.setTimeout(() => {
                const decoded = DUEL_PROTOCOL.decodeClientWsFrame(copy, cfg);
                if (decoded.type === 'clockPing') {
                  deliverToClient(
                    DUEL_PROTOCOL.encodeServerClockPongFrame({
                      branchId: decoded.branchId,
                      seq: decoded.seq,
                      clientSendMs: decoded.clientSendMs,
                      serverTick,
                    }),
                  );
                } else if (decoded.type === 'commands') {
                  sentCommandTicks.push(decoded.packet.tick);
                  const nextTick = serverTick + 1;
                  const targetTick =
                    decoded.packet.tick > nextTick
                      ? Math.min(decoded.packet.tick, nextTick + 8)
                      : nextTick;
                  const bucket = scheduledByTick.get(targetTick) ?? [];
                  for (const cmd of decoded.packet.commands) {
                    bucket.push({ ...cmd, playerId: 1 });
                  }
                  scheduledByTick.set(targetTick, bucket);
                }
              }, oneWayMs);
            },
            close: () => {
              handlersRef = null;
            },
          };
        },
      },
    );
    clientRef = client;

    const cancelServerLoop = scheduler.scheduleInterval(closeServerTick, 50);
    await client.connect('auto-delay-room');

    // Warm up clock dilation & autoInputDelay hysteresis (~4 s at 220 ms RTT)
    scheduler.advanceBy(4000);
    const delayAfterWarmup = client.getRollbackNetMetrics()?.inputDelayTicks ?? 0;
    expect(delayAfterWarmup).toBeGreaterThanOrEqual(1);

    const rollbacksBefore = host.getTelemetry()?.rollback?.rollbackCount ?? 0;

    // Issue 8 local inputs spaced 250 ms apart while autoInputDelay >= 1
    for (let i = 0; i < 8; i += 1) {
      expect(
        client.sendCommands([{ tick: 0, seq: 0, playerId: 1, kind: CMD_STEP, dx: 1 }]),
      ).toBe(true);
      scheduler.advanceBy(250);
    }
    scheduler.advanceBy(500);

    const rollbacksAfter = host.getTelemetry()?.rollback?.rollbackCount ?? 0;
    expect(sentCommandTicks).toHaveLength(8);
    expect(sentCommandTicks.every((t) => t > 0)).toBe(true);
    expect(sim.getPositions().p1).toBe(8);
    expect(rollbacksAfter - rollbacksBefore).toBe(0);

    cancelServerLoop();
    client.dispose();
    host.dispose();
  });
});
