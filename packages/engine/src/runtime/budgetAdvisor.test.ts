import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BUDGET_P2P_MAX_PLAYERS,
  DEFAULT_BUDGET_SNAPSHOT_BYTES,
  DEFAULT_BUDGET_STEP_RATIO,
  createCommandStreamCodec,
  createStateDigest,
} from '../sim/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  DevBudgetWarning,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/index.ts';
import { createLockstepProtocolCodec } from '../protocol/index.ts';
import {
  DirectSimHost,
  WorkerRuntime,
} from './index.ts';
import type {
  HostToWorkerMessage,
  RuntimeScheduler,
  WorkerToHostMessage,
} from './index.ts';
import {
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
} from '../net/index.ts';
import type { RoomSocketConnection, RoomSocketHandlers } from '../net/index.ts';

interface DummyConfig extends BaseSimConfig {
  readonly tickHz: number;
}
interface DummyCmd extends BaseSimCommand {
  readonly val: number;
}

class ConfigurableBudgetSim implements SimModule<DummyConfig, DummyCmd, null, undefined> {
  public readonly simVersion = '0.1.0';
  private tick = 0;
  private snapBytes: number;
  private readonly onStepHook: (() => void) | undefined;

  public serializeInto?: (dest: Uint8Array) => number;

  public constructor(opts: {
    readonly snapshotBytes?: number;
    readonly withSerializeInto?: boolean;
    readonly onStep?: () => void;
  }) {
    this.snapBytes = opts.snapshotBytes ?? 64;
    this.onStepHook = opts.onStep;
    if (opts.withSerializeInto === true) {
      this.serializeInto = (dest: Uint8Array): number => {
        if (dest.byteLength < this.snapBytes) {
          throw new RangeError('dest too small');
        }
        dest.fill(0, 0, this.snapBytes);
        return this.snapBytes;
      };
    }
  }

  public setSnapshotBytes(nextBytes: number): void {
    this.snapBytes = nextBytes;
  }

  public init(_seed: number, _config: DummyConfig): void {
    this.tick = 0;
  }

  public step(tick: number, _commands: readonly DummyCmd[]): void {
    this.tick = tick >>> 0;
    this.onStepHook?.();
  }

  public hash(): StateDigest {
    return createStateDigest(this.tick, this.snapBytes, 0, 0, 0);
  }

  public serialize(): Uint8Array {
    return new Uint8Array(this.snapBytes);
  }

  public deserialize(_bytes: Uint8Array): void {
    // no-op
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public packRenderFrame(): PackedFrameMeta<null, undefined> {
    return {
      tick: this.tick,
      branchId: 0,
      activeUnits: 0,
      worldVersion: 0,
      worldDelta: null,
      hashes: this.hash(),
    };
  }
}

const DUMMY_CMD_CODEC = createCommandStreamCodec<DummyConfig, DummyCmd>({
  validateCommand() {},
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeByte(cmd.val);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const d = r.readVarintU32();
    return {
      tick,
      seq: idx === 0 ? d : (prevSeq + d) >>> 0,
      playerId: r.readByte(),
      kind: r.readByte(),
      val: r.readByte(),
    };
  },
});

const DUMMY_PROTOCOL = createLockstepProtocolCodec<DummyConfig, DummyCmd>({
  maxPlayers: 8,
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: (c) => new Uint8Array([c.tickHz]),
  decodeConfig: (b) => ({ tickHz: b[0] ?? 20 }),
  encodeCommandPacket: DUMMY_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: DUMMY_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: DUMMY_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: DUMMY_CMD_CODEC.decodeTickCommands,
});

describe('opt-in Dev Budget Advisor', () => {
  it('stays strictly zero-cost with zero budgetWarning messages when omitted', () => {
    let clockMs = 0;
    const scheduler: RuntimeScheduler = {
      now: () => clockMs,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    const posted: WorkerToHostMessage<null, undefined, DummyCmd, never>[] = [];
    const sim = new ConfigurableBudgetSim({
      snapshotBytes: DEFAULT_BUDGET_SNAPSHOT_BYTES + 1024,
      withSerializeInto: false,
      onStep: () => {
        clockMs += 45; // 90% of 50 ms tick budget at 20 Hz
      },
    });
    const runtime = new WorkerRuntime(
      sim,
      { postMessage: (msg) => posted.push(msg) },
      { scheduler, tickHz: 20 },
    );

    const initMsg: HostToWorkerMessage<DummyConfig, DummyCmd> = {
      type: 'init',
      sessionId: 1,
      seed: 1,
      config: { tickHz: 20 },
      clockMode: 'local',
      paused: true,
    };
    runtime.handleMessage(initMsg);
    runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });

    expect(posted.some((m) => m.type === 'budgetWarning')).toBe(false);
    runtime.dispose();
  });

  it('warns on step() > 60% tick budget (with cooldown), missing serializeInto, and oversized snapshots via DirectSimHost', () => {
    expect(DEFAULT_BUDGET_STEP_RATIO).toBe(0.6);
    expect(DEFAULT_BUDGET_SNAPSHOT_BYTES).toBe(262_144);
    expect(DEFAULT_BUDGET_P2P_MAX_PLAYERS).toBe(4);

    let clockMs = 0;
    let stepCostMs = 35; // > 30 ms (60% of 50 ms at 20 Hz)
    const scheduler: RuntimeScheduler = {
      now: () => clockMs,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    const warnings: DevBudgetWarning[] = [];
    const sim = new ConfigurableBudgetSim({
      snapshotBytes: 4096,
      withSerializeInto: false,
      onStep: () => {
        clockMs += stepCostMs;
      },
    });

    const host = new DirectSimHost(sim, {
      scheduler,
      tickHz: 20,
      timeline: { snapshotIntervalTicks: 2 },
      budgetAdvisor: {
        maxSnapshotBytes: 2048,
        stepWarningCooldownTicks: 5,
        onWarning: (w) => warnings.push(w),
      },
    });

    host.init(42, { tickHz: 20 }, { clockMode: 'local', paused: true });

    expect(warnings.map((w) => w.code)).toEqual([
      'missing_serialize_into',
      'snapshot_oversized',
    ]);
    expect(warnings[1]?.measured).toBe(4096);
    expect(warnings[1]?.threshold).toBe(2048);

    // Tick 1: exceeds 60% budget -> emits once
    host.stepOnce();
    const stepWarningsAfter1 = warnings.filter((w) => w.code === 'step_budget_exceeded');
    expect(stepWarningsAfter1).toHaveLength(1);
    expect(stepWarningsAfter1[0]?.measured).toBe(35);
    expect(stepWarningsAfter1[0]?.threshold).toBeCloseTo(30, 5);

    // Ticks 2..5: within 5-tick cooldown -> no spam
    for (let i = 0; i < 4; i += 1) {
      host.stepOnce();
    }
    expect(warnings.filter((w) => w.code === 'step_budget_exceeded')).toHaveLength(1);

    // Tick 6: cooldown elapsed -> emits second step warning
    host.stepOnce();
    expect(warnings.filter((w) => w.code === 'step_budget_exceeded')).toHaveLength(2);

    // Snapshot growth >= 25% re-warns on snapshot save tick (tick 8)
    stepCostMs = 5;
    sim.setSnapshotBytes(6000);
    host.stepOnce(); // tick 7
    host.stepOnce(); // tick 8 (saves snapshot)
    const snapWarnings = warnings.filter((w) => w.code === 'snapshot_oversized');
    expect(snapWarnings).toHaveLength(2);
    expect(snapWarnings[1]?.measured).toBe(6000);

    host.dispose();
  });

  it('does not warn missing_serialize_into when SimModule implements serializeInto()', () => {
    const warnings: DevBudgetWarning[] = [];
    const sim = new ConfigurableBudgetSim({
      snapshotBytes: 128,
      withSerializeInto: true,
    });
    const host = new DirectSimHost(sim, {
      tickHz: 30,
      budgetAdvisor: { onWarning: (w) => warnings.push(w) },
    });

    host.init(7, { tickHz: 30 }, { clockMode: 'local', paused: true });
    expect(warnings).toEqual([]);
    host.dispose();
  });

  it('warns on full-mesh P2P > 4 players in LockstepClient (both config clamp and 5P room roster)', async () => {
    const warnings: DevBudgetWarning[] = [];
    const sim = new ConfigurableBudgetSim({ snapshotBytes: 64, withSerializeInto: true });
    const bridge = createLockstepHostBridge({ defaultMatchStatus: 0 });
    const host = new DirectSimHost(sim, {
      tickHz: 20,
      onFrame: (frame, tel) => bridge.onFrame(frame, tel),
      onConfirmedTick: (ev, tel) => bridge.onConfirmedTick(ev, tel),
    });
    const adapter = createLockstepClientAdapter({
      protocol: DUMMY_PROTOCOL,
      createDefaultConfig: () => ({ tickHz: 20 }),
    });

    let capturedHandlers: RoomSocketHandlers | null = null;
    const emitFromServer = (bytes: Uint8Array): void => {
      capturedHandlers?.onMessage(bytes);
    };
    const openSocketFn = (
      _url: string,
      _protocols: readonly string[],
      handlers: RoomSocketHandlers,
    ): RoomSocketConnection => {
      capturedHandlers = handlers;
      setTimeout(() => {
        handlers.onOpen();
        handlers.onMessage(
          DUMMY_PROTOCOL.encodeServerWelcomeFrame({
            slot: 1,
            role: 'host',
            seed: 1,
            config: { tickHz: 20 },
            branchId: 0,
            currentTick: 0,
            paused: false,
            matchStatus: 0,
            connectedMask: 0b11111,
            uploaderSlot: 1,
          }),
        );
      }, 0);
      return {
        send: () => {},
        close: () => {},
      };
    };

    const fetchFn = async (input: string): Promise<Response> => {
      if (input.endsWith('/join')) {
        return Response.json({
          roomId: 'room-5p',
          slot: 1,
          role: 'host',
          playerUid: 'u1',
          sessionToken: 'a'.repeat(32),
          simVersion: '0.1.0',
          seed: 1,
          configHex: '14',
          branchId: 0,
          currentTick: 0,
          paused: false,
          matchStatus: 0,
        });
      }
      const bundle = DUMMY_PROTOCOL.encodeCatchupBundle({
        simVersion: '0.1.0',
        seed: 1,
        config: { tickHz: 20 },
        branchId: 0,
        currentTick: 0,
        paused: false,
        matchStatus: 0,
        snapshot: null,
        tickCommands: [],
        safeSpots: [],
      });
      return new Response(new Uint8Array(bundle), { status: 200 });
    };

    const client = new LockstepClient(host, adapter, {
      baseOrigin: 'http://localhost',
      fetchFn,
      openSocketFn,
      p2p: { enabled: true, maxPlayers: 6 },
      onBudgetWarning: (w) => warnings.push(w),
    });
    bridge.attach(client);

    // Immediate config clamp warning (> 4 maxPlayers requested)
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe('p2p_full_mesh_limit');
    expect(warnings[0]?.measured).toBe(6);
    expect(warnings[0]?.threshold).toBe(4);

    await client.connect('room-5p', { playerCount: 5 });
    emitFromServer(
      DUMMY_PROTOCOL.encodeServerPeerRosterFrame({
        branchId: 0,
        connectedMask: 0b11111,
        playerCount: 5,
        currentTick: 0,
        uploaderSlot: 1,
      }),
    );

    const p2pWarnings = warnings.filter((w) => w.code === 'p2p_full_mesh_limit');
    expect(p2pWarnings).toHaveLength(2);
    expect(p2pWarnings[1]?.measured).toBe(5);
    expect(p2pWarnings[1]?.threshold).toBe(4);

    // Dropping back to 4P and growing again to 5P must re-fire the warning
    emitFromServer(
      DUMMY_PROTOCOL.encodeServerPeerRosterFrame({
        branchId: 0,
        connectedMask: 0b1111,
        playerCount: 4,
        currentTick: 0,
        uploaderSlot: 1,
      }),
    );
    emitFromServer(
      DUMMY_PROTOCOL.encodeServerPeerRosterFrame({
        branchId: 0,
        connectedMask: 0b11111,
        playerCount: 5,
        currentTick: 0,
        uploaderSlot: 1,
      }),
    );
    expect(warnings.filter((w) => w.code === 'p2p_full_mesh_limit')).toHaveLength(3);

    // Reconnecting to the same room ID clears prior deduplication state and re-fires on 5P
    await client.connect('room-5p', { playerCount: 5 });
    emitFromServer(
      DUMMY_PROTOCOL.encodeServerPeerRosterFrame({
        branchId: 0,
        connectedMask: 0b11111,
        playerCount: 5,
        currentTick: 0,
        uploaderSlot: 1,
      }),
    );
    expect(warnings.filter((w) => w.code === 'p2p_full_mesh_limit')).toHaveLength(4);

    client.dispose();
    host.dispose();
  });

  it('detects rollback snapshot growth, initFromSnapshot warnings, and resets step cooldown on seek/branch', () => {
    let clockMs = 0;
    const scheduler: RuntimeScheduler = {
      now: () => clockMs,
      setTimeout: () => ({ id: 1 }),
      clearTimeout: () => {},
    };
    const warnings: DevBudgetWarning[] = [];
    const sim = new ConfigurableBudgetSim({
      snapshotBytes: 512,
      withSerializeInto: true,
      onStep: () => {
        clockMs += 40;
      },
    });
    const host = new DirectSimHost(sim, {
      scheduler,
      tickHz: 20,
      budgetAdvisor: {
        maxSnapshotBytes: 1024,
        stepWarningCooldownTicks: 50,
        onWarning: (w) => warnings.push(w),
      },
    });

    // 1. Rollback mode post-init snapshot growth
    host.init(1, { tickHz: 20 }, {
      clockMode: 'rollback',
      paused: true,
      rollback: { maxRollbackFrames: 8, localPlayerSlot: 1 },
    });
    expect(warnings).toEqual([]);
    sim.setSnapshotBytes(2048);
    host.pushRemoteTick(0, 1, []);
    expect(warnings.some((w) => w.code === 'snapshot_oversized')).toBe(true);

    // 2. step_budget_exceeded cooldown resets after seek/branch rewind
    warnings.length = 0;
    sim.setSnapshotBytes(512);
    host.init(1, { tickHz: 20 }, { clockMode: 'local', paused: true });
    host.stepOnce(); // tick 1 -> fires step warning
    host.stepOnce(); // tick 2 -> suppressed by 50-tick cooldown
    expect(warnings.filter((w) => w.code === 'step_budget_exceeded')).toHaveLength(1);
    host.branch(0, true); // rewind to tick 0 -> clears cooldown
    host.stepOnce(); // tick 1 on branch 1 -> fires again!
    expect(warnings.filter((w) => w.code === 'step_budget_exceeded')).toHaveLength(2);

    // 3. initFromSnapshot emits missing_serialize_into and snapshot_oversized
    const noInPlaceWarnings: DevBudgetWarning[] = [];
    const noInPlaceSim = new ConfigurableBudgetSim({
      snapshotBytes: 3000,
      withSerializeInto: false,
    });
    const snapHost = new DirectSimHost(noInPlaceSim, {
      tickHz: 20,
      budgetAdvisor: {
        maxSnapshotBytes: 1024,
        onWarning: (w) => noInPlaceWarnings.push(w),
      },
    });
    const snapBytes = noInPlaceSim.serialize();
    const hashes = noInPlaceSim.hash();
    snapHost.initFromSnapshot(1, { tickHz: 20 }, {
      snapshotTick: 0,
      snapshot: snapBytes,
      expectedRootHash: hashes.root,
      clockMode: 'remote',
      paused: true,
    });
    expect(noInPlaceWarnings.map((w) => w.code)).toEqual([
      'missing_serialize_into',
      'snapshot_oversized',
    ]);

    snapHost.dispose();
    host.dispose();
  });
});
