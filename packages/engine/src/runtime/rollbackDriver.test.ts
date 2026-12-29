import { describe, expect, it } from 'vitest';
import {
  FNV1A_OFFSET_BASIS,
  RepeatLastCommandPredictor,
  Timeline,
  createStateDigest,
  digestsEqual,
  fnv1aI32,
  fnv1aU32,
} from '../sim/index.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
  SyncTestReproBundle,
} from '../sim/index.ts';
import { DirectSimHost } from './directSimHost.ts';
import { PresentationDriver } from './presentationDriver.ts';
import { RollbackDriver, SyncTestMismatchError } from './rollbackDriver.ts';
import { WorkerHost } from './workerHost.ts';
import type { WorkerLike } from './workerHost.ts';
import { WorkerRuntime } from './workerRuntime.ts';
import type {
  ConfirmedTickEvent,
  HostToWorkerMessage,
  RuntimeScheduler,
  RuntimeTimerHandle,
  WorkerToHostMessage,
} from './workerRuntime.ts';

interface RbConfig extends BaseSimConfig {
  readonly maxUnits: number;
}

interface RbCmd extends BaseSimCommand {
  readonly dx: number;
  readonly dy: number;
}

interface RbWorldDelta {
  readonly worldVersion: number;
  readonly sum: number;
}

const CMD_MOVE = 1 as const;
const CMD_BUILD_WORLD = 2 as const;

class FakeScheduler implements RuntimeScheduler {
  private currentMs = 0;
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
      let nextId: number | null = null;
      let nextDue = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.dueMs <= target && entry.dueMs < nextDue) {
          nextDue = entry.dueMs;
          nextId = id;
        }
      }
      if (nextId === null) {
        break;
      }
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

class RollbackFixtureSim implements SimModule<RbConfig, RbCmd, RbWorldDelta> {
  public readonly simVersion = '0.1.0-rb';
  public serializeIntoCalls = 0;
  public deserializeInPlaceCalls = 0;
  public serializeCalls = 0;
  public deserializeCalls = 0;
  /** Optional test hook to inject hidden non-serialized state to prove Sync-Test catches bugs. */
  public injectHiddenDrift = false;

  private seed = 0;
  private tick = 0;
  private branchId = 0;
  private p1x = 0;
  private p2x = 0;
  private worldVersion = 1;
  private hiddenCounter = 0;

  public getMaxSnapshotByteLength(): number {
    return 24;
  }

  public init(seed: number, _config: RbConfig): void {
    this.seed = seed >>> 0;
    this.tick = 0;
    this.branchId = 0;
    this.p1x = 0;
    this.p2x = 0;
    this.worldVersion = 1;
    this.hiddenCounter = 0;
  }

  public getTick(): number {
    return this.tick;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public step(tick: number, commands: readonly RbCmd[]): void {
    this.tick = tick >>> 0;
    if (this.injectHiddenDrift) {
      this.hiddenCounter = (this.hiddenCounter + 1) | 0;
    }
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      if (cmd.kind === CMD_MOVE) {
        if (cmd.playerId === 1) {
          this.p1x = (this.p1x + cmd.dx) | 0;
        } else if (cmd.playerId === 2) {
          this.p2x = (this.p2x + cmd.dx) | 0;
        }
      } else if (cmd.kind === CMD_BUILD_WORLD) {
        this.worldVersion = (this.worldVersion + 1) >>> 0;
        this.p1x = (this.p1x + cmd.dx) | 0;
      }
    }
  }

  public hash(): StateDigest {
    let h0 = fnv1aU32(FNV1A_OFFSET_BASIS, this.tick);
    h0 = fnv1aI32(h0, this.p1x);
    h0 = fnv1aI32(h0, this.p2x);
    if (this.injectHiddenDrift) {
      h0 = fnv1aI32(h0, this.hiddenCounter);
    }
    const h1 = fnv1aU32(FNV1A_OFFSET_BASIS, this.worldVersion);
    const h2 = fnv1aU32(FNV1A_OFFSET_BASIS, this.seed);
    return createStateDigest(h0, h1, h2, 0, 0);
  }

  public serializeInto(dest: Uint8Array): number {
    this.serializeIntoCalls += 1;
    const dv = new DataView(dest.buffer, dest.byteOffset, dest.byteLength);
    dv.setUint32(0, this.seed, true);
    dv.setUint32(4, this.tick, true);
    dv.setInt32(8, this.p1x, true);
    dv.setInt32(12, this.p2x, true);
    dv.setUint32(16, this.worldVersion, true);
    dv.setUint32(20, this.branchId, true);
    return 24;
  }

  public serialize(): Uint8Array {
    this.serializeCalls += 1;
    const out = new Uint8Array(24);
    this.serializeInto(out);
    return out;
  }

  public deserializeInPlace(src: Uint8Array): void {
    this.deserializeInPlaceCalls += 1;
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    this.seed = dv.getUint32(0, true);
    this.tick = dv.getUint32(4, true);
    this.p1x = dv.getInt32(8, true);
    this.p2x = dv.getInt32(12, true);
    this.worldVersion = dv.getUint32(16, true);
    this.branchId = dv.getUint32(20, true);
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeCalls += 1;
    this.deserializeInPlace(bytes);
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public packRenderFrame(
    _unitBuf: ArrayBuffer,
    lastWorldVersion: number,
  ): PackedFrameMeta<RbWorldDelta> {
    const dirty = lastWorldVersion !== this.worldVersion;
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: 2,
      worldVersion: this.worldVersion,
      worldDelta: dirty
        ? { worldVersion: this.worldVersion, sum: (this.p1x + this.p2x) | 0 }
        : null,
      hashes: this.hash(),
    };
  }

  public getPositions(): { readonly p1x: number; readonly p2x: number } {
    return { p1x: this.p1x, p2x: this.p2x };
  }
}

function createWorkerHarness(
  sim: RollbackFixtureSim,
  scheduler: FakeScheduler,
  options?: {
    readonly inputPredictor?: RepeatLastCommandPredictor<RbCmd>;
    readonly onConfirmedTick?: (ev: ConfirmedTickEvent) => void;
    readonly onError?: (msg: string) => void;
    readonly onSyncTestMismatch?: (bundle: SyncTestReproBundle<RbCmd>) => void;
  },
): {
  readonly host: WorkerHost<RbConfig, RbCmd, RbWorldDelta>;
  readonly runtime: WorkerRuntime<RbConfig, RbCmd, RbWorldDelta>;
} {
  let runtimeRef: WorkerRuntime<RbConfig, RbCmd, RbWorldDelta> | null = null;
  let onMsg:
    | ((event: {
        readonly data: WorkerToHostMessage<RbWorldDelta, undefined, RbCmd>;
      }) => void)
    | null = null;
  const workerLike: WorkerLike<RbConfig, RbCmd, RbWorldDelta> = {
    get onmessage() {
      return onMsg;
    },
    set onmessage(fn) {
      onMsg = fn;
    },
    onerror: null,
    postMessage(msg: HostToWorkerMessage<RbConfig, RbCmd>) {
      runtimeRef?.handleMessage(msg);
    },
    terminate() {
      runtimeRef?.dispose();
    },
  };
  const runtime = new WorkerRuntime<RbConfig, RbCmd, RbWorldDelta>(
    sim,
    {
      postMessage(msg: WorkerToHostMessage<RbWorldDelta, undefined, RbCmd>) {
        onMsg?.({ data: msg });
      },
    },
    {
      scheduler,
      tickHz: 20,
      ...(options?.inputPredictor !== undefined
        ? { inputPredictor: options.inputPredictor }
        : {}),
    },
  );
  runtimeRef = runtime;
  const host = new WorkerHost<RbConfig, RbCmd, RbWorldDelta>(workerLike, {
    tickHz: 20,
    now: () => scheduler.now(),
    ...(options?.onConfirmedTick !== undefined
      ? { onConfirmedTick: (ev) => options.onConfirmedTick?.(ev) }
      : {}),
    ...(options?.onError !== undefined ? { onError: options.onError } : {}),
    ...(options?.onSyncTestMismatch !== undefined
      ? { onSyncTestMismatch: options.onSyncTestMismatch }
      : {}),
  });
  return { host, runtime };
}

describe('RollbackDriver & WorkerRuntime rollback mode (DirectSimHost & WorkerHost parity)', () => {
  it('reconciles 1-for-1 FIFO local commands across -1, 0, and +1 tick server stamping without double execution', () => {
    const scheduler = new FakeScheduler();
    const sim = new RollbackFixtureSim();
    const host = new DirectSimHost(sim, { scheduler, tickHz: 20 });

    host.init(1, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'rollback',
      paused: false,
      rollback: { maxRollbackFrames: 16, localPlayerSlot: 1, inputDelayTicks: 0 },
    });

    // Step 1: exact tick match (scheduled for tick 1, server confirms on tick 1)
    host.enqueue({ tick: 0, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 5, dy: 0 });
    scheduler.advanceBy(50); // speculative tick 1 (p1x = 5)
    expect(sim.getPositions().p1x).toBe(5);

    host.pushRemoteTick(0, 1, [
      { tick: 1, seq: 99, playerId: 1, kind: CMD_MOVE, dx: 5, dy: 0 },
    ]);
    // Exact match -> zero rollback!
    expect(host.getTelemetry()?.rollback?.rollbackCount).toBe(0);
    expect(host.getTelemetry()?.confirmedTick).toBe(1);
    expect(sim.getPositions().p1x).toBe(5);

    // Step 2: server stamps command 1 tick LATE (+1 tick jitter)
    // Enqueue at tick 1 -> scheduled for tick 2; server confirms tick 2 empty, then tick 3 with dx=7
    host.enqueue({ tick: 0, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 7, dy: 0 });
    scheduler.advanceBy(100); // speculative ticks 2 & 3 -> p1x = 5 + 7 = 12
    expect(sim.getPositions().p1x).toBe(12);

    host.pushRemoteTick(0, 2, []); // tick 2 arrives empty -> slides dx=7 to tick 3, rolls back once
    expect(host.getTelemetry()?.rollback?.rollbackCount).toBe(1);
    expect(sim.getPositions().p1x).toBe(12); // still 12 at tick 3 because dx=7 slid to tick 3!

    host.pushRemoteTick(0, 3, [
      { tick: 3, seq: 100, playerId: 1, kind: CMD_MOVE, dx: 7, dy: 0 },
    ]);
    // Because dx=7 slid to tick 3, tick 3 matches with ZERO second rollback!
    expect(host.getTelemetry()?.rollback?.rollbackCount).toBe(1);
    expect(host.getTelemetry()?.confirmedTick).toBe(3);
    expect(sim.getPositions().p1x).toBe(12);

    // Step 3: server stamps command 1 tick EARLY (-1 tick jitter)
    // Advance speculative to tick 5, enqueue dx=10 scheduled for tick 6, server confirms it on tick 5!
    scheduler.advanceBy(100); // ticks 4, 5
    host.enqueue({ tick: 0, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 10, dy: 0 });
    scheduler.advanceBy(50); // tick 6 executes dx=10 -> p1x = 22
    expect(sim.getPositions().p1x).toBe(22);

    host.pushRemoteTick(0, 4, []);
    host.pushRemoteTick(0, 5, [
      { tick: 5, seq: 101, playerId: 1, kind: CMD_MOVE, dx: 10, dy: 0 },
    ]);
    // Tick 5 matched FIFO entry scheduled for tick 6 and removed it from tick 6 -> p1x stays 22 (NOT 32!)
    expect(sim.getPositions().p1x).toBe(22);

    host.pushRemoteTick(0, 6, []);
    expect(sim.getPositions().p1x).toBe(22);
    expect(host.getTelemetry()?.confirmedTick).toBe(6);

    host.dispose();
  });

  it('rolls back on remote misprediction, invalidates worldVersion, and keeps WorkerHost & DirectSimHost bit-exact', async () => {
    const schedDirect = new FakeScheduler();
    const simDirect = new RollbackFixtureSim();
    const directEvents: ConfirmedTickEvent[] = [];
    const directHost = new DirectSimHost(simDirect, {
      scheduler: schedDirect,
      tickHz: 20,
      rollback: { inputPredictor: new RepeatLastCommandPredictor<RbCmd>() },
      onConfirmedTick: (ev) => directEvents.push(ev),
    });

    const schedWorker = new FakeScheduler();
    const simWorker = new RollbackFixtureSim();
    const workerEvents: ConfirmedTickEvent[] = [];
    const { host: workerHost } = createWorkerHarness(simWorker, schedWorker, {
      inputPredictor: new RepeatLastCommandPredictor<RbCmd>(),
      onConfirmedTick: (ev) => workerEvents.push(ev),
    });

    const cfg: RbConfig = { maxUnits: 4, tickHz: 20 };
    const initOpts = {
      clockMode: 'rollback' as const,
      paused: false,
      rollback: { maxRollbackFrames: 16, localPlayerSlot: 1, inputDelayTicks: 0 },
    };
    directHost.init(42, cfg, initOpts);
    workerHost.init(42, cfg, initOpts);

    // Tick 1: remote player 2 moves +3 (confirmed)
    schedDirect.advanceBy(50);
    schedWorker.advanceBy(50);
    const tick1Cmds: RbCmd[] = [
      { tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 3, dy: 0 },
    ];
    directHost.pushRemoteTick(0, 1, tick1Cmds);
    workerHost.pushRemoteTick(0, 1, tick1Cmds);

    // Advance 3 speculative ticks (ticks 2, 3, 4): RepeatLastCommandPredictor predicts p2 dx=+3 each tick -> p2x = 12
    schedDirect.advanceBy(150);
    schedWorker.advanceBy(150);
    expect(simDirect.getPositions().p2x).toBe(12);
    expect(simWorker.getPositions().p2x).toBe(12);

    // Authoritative tick 2 arrives: p2 actually changed direction to -2 AND p1 built world (+1 worldVersion)
    const tick2Cmds: RbCmd[] = [
      { tick: 2, seq: 0, playerId: 1, kind: CMD_BUILD_WORLD, dx: 1, dy: 0 },
      { tick: 2, seq: 1, playerId: 2, kind: CMD_MOVE, dx: -2, dy: 0 },
    ];
    directHost.pushRemoteTick(0, 2, tick2Cmds);
    workerHost.pushRemoteTick(0, 2, tick2Cmds);

    // After rollback: tick 1 (+3), tick 2 (-2), predicted tick 3 (-2), predicted tick 4 (-2) => p2x = -3
    expect(simDirect.getPositions()).toEqual({ p1x: 1, p2x: -3 });
    expect(simWorker.getPositions()).toEqual({ p1x: 1, p2x: -3 });
    expect(
      digestsEqual(
        directHost.getFrontFrame()!.meta.hashes,
        workerHost.getFrontFrame()!.meta.hashes,
      ),
    ).toBe(true);
    // worldVersion was invalidated post-rollback so worldDelta was emitted
    expect(directHost.getFrontFrame()?.meta.worldDelta).not.toBeNull();
    expect(workerHost.getFrontFrame()?.meta.worldDelta).not.toBeNull();

    // Confirmed events match identically and never exceed confirmedTick (2)
    expect(directEvents.map((e) => e.tick)).toEqual([1, 2]);
    expect(workerEvents.map((e) => e.tick)).toEqual([1, 2]);
    expect(directHost.getConfirmedTick()).toBe(2);
    expect(workerHost.getConfirmedTick()).toBe(2);

    // exportState() in rollback mode returns strictly CONFIRMED tick (2) + owned .slice() copy + confirmed commands only
    const expDirect = await directHost.exportState({ includeCommands: true });
    const expWorker = await workerHost.exportState({ includeCommands: true });
    expect(expDirect.tick).toBe(2);
    expect(expDirect.maxRecordedTick).toBe(2);
    expect(expWorker.tick).toBe(2);
    expect(expDirect.commands?.length).toBe(3); // tick 1 (1 cmd) + tick 2 (2 cmds)
    expect(expDirect.snapshot).toEqual(expWorker.snapshot);

    // Mutating speculative state afterwards must NOT mutate the exported snapshot bytes (no ring aliasing!)
    const savedCopy = expDirect.snapshot.slice();
    schedDirect.advanceBy(100);
    expect(expDirect.snapshot).toEqual(savedCopy);

    // Zero-GC snapshot hooks were used
    expect(simDirect.serializeIntoCalls).toBeGreaterThan(0);
    expect(simDirect.deserializeInPlaceCalls).toBeGreaterThan(0);

    directHost.dispose();
    workerHost.dispose();
  });

  it('snaps speculative state to confirmedTick on pause(true) and blocks local branch/seek/stepOnce in rollback mode', () => {
    const scheduler = new FakeScheduler();
    const sim = new RollbackFixtureSim();
    const errors: string[] = [];
    const host = new DirectSimHost(sim, {
      scheduler,
      tickHz: 20,
      onError: (m) => errors.push(m),
    });

    host.init(7, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'rollback',
      paused: false,
      rollback: { maxRollbackFrames: 16, localPlayerSlot: 1 },
    });

    host.enqueue({ tick: 0, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 9, dy: 0 });
    scheduler.advanceBy(150); // speculative ticks 1, 2, 3 (confirmedTick = 0)
    expect(host.getTelemetry()?.tick).toBe(3);
    expect(host.getTelemetry()?.confirmedTick).toBe(0);
    expect(sim.getPositions().p1x).toBe(9);

    // Local seek, branch, stepOnce are strictly blocked in rollback mode
    host.stepOnce();
    host.seek(1, true);
    host.branch(1, false);
    expect(errors.length).toBe(3);
    expect(errors[0]).toContain('rollback');

    // Server pause(true) snaps speculative state back to confirmedTick (0)
    host.setPaused(true);
    expect(host.getTelemetry()?.tick).toBe(0);
    expect(host.getTelemetry()?.confirmedTick).toBe(0);
    expect(sim.getPositions().p1x).toBe(0);

    host.dispose();
  });

  it('supports smooth sub-millisecond clock dilation without stalling or skipping ticks', () => {
    const scheduler = new FakeScheduler();
    const sim = new RollbackFixtureSim();
    const host = new DirectSimHost(sim, { scheduler, tickHz: 20 });

    host.init(1, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'rollback',
      paused: false,
      rollback: { maxRollbackFrames: 40, localPlayerSlot: 1 },
    });

    // Dilate +5% faster: over 1000ms at 20Hz nominal (20 ticks), +5% should yield 21 ticks
    host.setClockDilation(1.05);
    scheduler.advanceBy(1000);
    expect(host.getTelemetry()?.tick).toBe(21);

    // Dilate -5% slower: over next 1000ms, should yield ~19 ticks
    host.setClockDilation(0.95);
    scheduler.advanceBy(1000);
    expect(host.getTelemetry()?.tick).toBe(40);

    host.dispose();
  });

  it('passes Fixed (1..6) and Chaos Nested-Rollback Sync-Test on deterministic sim and catches hidden non-determinism', () => {
    // 1. Fixed 4-frame Sync-Test in DirectSimHost
    const sched1 = new FakeScheduler();
    const sim1 = new RollbackFixtureSim();
    const errors1: string[] = [];
    const host1 = new DirectSimHost(sim1, {
      scheduler: sched1,
      tickHz: 20,
      onError: (m) => errors1.push(m),
    });

    host1.init(123, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'local',
      paused: false,
      rollback: { syncTest: { fixedFrames: 4 } },
    });
    for (let i = 0; i < 12; i += 1) {
      host1.enqueue({ tick: 0, seq: 0, playerId: 1, kind: CMD_MOVE, dx: i + 1, dy: 0 });
      sched1.advanceBy(50);
    }
    expect(errors1).toEqual([]);
    expect(host1.getTelemetry()?.rollback?.syncTestCheckCount).toBeGreaterThanOrEqual(8);
    host1.dispose();

    // 2. Chaos Nested-Rollback Sync-Test in WorkerHost
    const sched2 = new FakeScheduler();
    const sim2 = new RollbackFixtureSim();
    const errors2: string[] = [];
    const { host: host2 } = createWorkerHarness(sim2, sched2, {
      onError: (m) => errors2.push(m),
    });
    host2.init(456, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'local',
      paused: false,
      rollback: { syncTest: { chaos: true, seed: 0x12345678, maxChaosFrames: 6 } },
    });
    for (let i = 0; i < 20; i += 1) {
      host2.enqueue({ tick: 0, seq: 0, playerId: 1, kind: CMD_MOVE, dx: (i % 3) + 1, dy: 0 });
      sched2.advanceBy(50);
    }
    expect(errors2).toEqual([]);
    expect(host2.getTelemetry()?.rollback?.syncTestCheckCount).toBeGreaterThanOrEqual(15);
    host2.dispose();

    // 3. Deliberate hidden non-serialized state MUST be caught by Sync-Test
    const sched3 = new FakeScheduler();
    const badSim = new RollbackFixtureSim();
    badSim.injectHiddenDrift = true;
    const errors3: string[] = [];
    const host3 = new DirectSimHost(badSim, {
      scheduler: sched3,
      tickHz: 20,
      onError: (m) => errors3.push(m),
    });
    host3.init(789, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'local',
      paused: false,
      rollback: { syncTest: { fixedFrames: 2 } },
    });
    sched3.advanceBy(200);
    expect(errors3.length).toBeGreaterThan(0);
    expect(errors3[0]).toContain('Sync-Test');
    host3.dispose();
  });

  it('drains bounded confirmed events through PresentationDriver.onConfirmedTick without duplicates', () => {
    const scheduler = new FakeScheduler();
    const sim = new RollbackFixtureSim();
    const host = new DirectSimHost(sim, { scheduler, tickHz: 20 });

    host.init(1, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'rollback',
      paused: false,
      rollback: { maxRollbackFrames: 16, localPlayerSlot: 1 },
    });

    const presentationConfirmed: number[] = [];
    const driver = new PresentationDriver({
      source: host,
      rafHost: null,
      now: () => scheduler.now(),
      onRender: () => undefined,
      onConfirmedTick: (ev) => {
        presentationConfirmed.push(ev.tick);
      },
    });

    // Speculative steps alone must NOT fire onConfirmedTick
    scheduler.advanceBy(150);
    driver.step(150);
    expect(presentationConfirmed).toEqual([]);

    // Authoritative ticks 1 & 2 arrive -> next animation frame drains ticks 1 & 2 once
    host.pushRemoteTick(0, 1, []);
    host.pushRemoteTick(0, 2, []);
    driver.step(166);
    expect(presentationConfirmed).toEqual([1, 2]);

    // Subsequent render frames without new confirmed ticks must not re-fire
    driver.step(182);
    expect(presentationConfirmed).toEqual([1, 2]);

    driver.dispose();
    host.dispose();
  });

  it('suppresses historical confirmedEvents during pushRemoteCatchup in rollback mode and resumes cleanly on subsequent live ticks', () => {
    const scheduler = new FakeScheduler();
    const sim = new RollbackFixtureSim();
    const confirmedTicks: number[] = [];
    const host = new DirectSimHost(sim, {
      scheduler,
      tickHz: 20,
      onConfirmedTick: (ev) => confirmedTicks.push(ev.tick),
    });

    host.init(1, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'rollback',
      paused: false,
      rollback: { maxRollbackFrames: 16, localPlayerSlot: 1 },
    });

    // Historical catchup replay (ticks 1..10) must NOT fire historical confirmed events
    host.pushRemoteCatchup(0, [
      { tick: 5, commands: [{ tick: 5, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 2, dy: 0 }] },
      { tick: 10, commands: [{ tick: 10, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 3, dy: 0 }] },
    ]);
    expect(host.getConfirmedTick()).toBe(10);
    expect(confirmedTicks).toEqual([]);
    expect(host.drainConfirmedEvents()).toEqual([]);

    // Next live tick (11) fires cleanly
    host.pushRemoteTick(0, 11, []);
    expect(host.getConfirmedTick()).toBe(11);
    expect(confirmedTicks).toEqual([11]);

    host.dispose();
  });

  it('emits a server-free SyncTestReproBundle from RollbackDriver, DirectSimHost, and WorkerHost on Sync-Test mismatch', () => {
    const encodeCfg = (cfg: RbConfig): Uint8Array =>
      new Uint8Array([cfg.tickHz ?? 20, cfg.maxUnits & 0xff]);
    const encodeStream = (cmds: readonly RbCmd[]): Uint8Array =>
      new Uint8Array(cmds.map((c) => c.tick & 0xff));

    // 1. Direct RollbackDriver mismatch emits SyncTestMismatchError + callback + getLastSyncTestReproBundle()
    const badDirectSim = new RollbackFixtureSim();
    badDirectSim.injectHiddenDrift = true;
    badDirectSim.init(0x51a0cafe, { maxUnits: 8, tickHz: 20 });
    const timeline = new Timeline<RbCmd>({ maxSnapshots: 16 });
    const directBundles: SyncTestReproBundle<RbCmd>[] = [];
    const driver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 8, syncTest: { fixedFrames: 2 } },
      seed: 0x51a0cafe,
      configHex: '1408',
      encodeReplayCommandStream: encodeStream,
      onSyncTestMismatch: (bundle) => directBundles.push(bundle),
    });
    driver.reset(0, badDirectSim, badDirectSim.hash());

    let caughtErr: unknown = null;
    try {
      for (let t = 1; t <= 4; t += 1) {
        const cmds: RbCmd[] =
          t === 1 ? [{ tick: 1, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 5, dy: 0 }] : [];
        timeline.recordCommands(cmds);
        badDirectSim.step(t, cmds);
        driver.recordAndVerifyLocalTick(
          badDirectSim,
          t,
          badDirectSim.hash(),
          timeline,
          () => t * 50,
        );
      }
    } catch (err: unknown) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(SyncTestMismatchError);
    expect(directBundles).toHaveLength(1);
    const directBundle = driver.getLastSyncTestReproBundle();
    expect(directBundle).not.toBeNull();
    expect(directBundle?.kind).toBe('ironstep.syncTestRepro');
    expect(directBundle?.version).toBe(1);
    expect(directBundle?.seed).toBe(0x51a0cafe);
    expect(directBundle?.configHex).toBe('1408');
    expect(directBundle?.tick).toBe(2);
    expect(directBundle?.baseTick).toBe(0);
    expect(directBundle?.rollbackDepth).toBe(2);
    expect(directBundle?.chaos).toBe(false);
    expect(directBundle?.divergingSlot).toBe(0);
    expect(digestsEqual(directBundle!.expectedHashes, directBundle!.actualHashes)).toBe(false);
    expect(directBundle?.confirmedCommands).toEqual([
      { tick: 1, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 5, dy: 0 },
    ]);
    expect(directBundle?.replayStreamHex).toBe('01');

    // 2. DirectSimHost forwards SyncTestReproBundle to onSyncTestMismatch (once) and getLastSyncTestReproBundle()
    const sched = new FakeScheduler();
    const badHostSim = new RollbackFixtureSim();
    badHostSim.injectHiddenDrift = true;
    const hostBundles: SyncTestReproBundle<RbCmd>[] = [];
    const hostErrors: string[] = [];
    const host = new DirectSimHost(badHostSim, {
      scheduler: sched,
      tickHz: 20,
      rollback: {
        encodeConfig: encodeCfg,
        encodeReplayCommandStream: encodeStream,
        onSyncTestMismatch: (b) => hostBundles.push(b),
      },
      onError: (m) => hostErrors.push(m),
    });
    host.init(0x7777, { maxUnits: 12, tickHz: 20 }, {
      clockMode: 'local',
      paused: false,
      rollback: { syncTest: { chaos: true, maxChaosFrames: 3, seed: 0x1234 } },
    });
    host.enqueue({ tick: 0, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 2, dy: 0 });
    sched.advanceBy(200);

    expect(hostErrors.length).toBeGreaterThan(0);
    expect(hostBundles).toHaveLength(1);
    const saved = host.getLastSyncTestReproBundle();
    expect(saved).toEqual(hostBundles[0]);
    expect(saved?.seed).toBe(0x7777);
    expect(saved?.configHex).toBe('140c');
    expect(saved?.chaos).toBe(true);
    expect(saved?.chaosSeed).toBe(0x1234);
    expect(saved?.divergingSlot).toBe(0);
    expect(saved?.confirmedCommands.length).toBeGreaterThanOrEqual(1);
    host.dispose();

    // 3. WorkerHost message-bridge path also forwards SyncTestReproBundle cleanly
    const workerSched = new FakeScheduler();
    const badWorkerSim = new RollbackFixtureSim();
    badWorkerSim.injectHiddenDrift = true;
    const workerBundles: SyncTestReproBundle<RbCmd>[] = [];
    const workerErrors: string[] = [];
    const { host: workerHost } = createWorkerHarness(badWorkerSim, workerSched, {
      onError: (m) => workerErrors.push(m),
      onSyncTestMismatch: (b) => workerBundles.push(b),
    });
    workerHost.init(0x9999, { maxUnits: 4, tickHz: 20 }, {
      clockMode: 'local',
      paused: false,
      rollback: { syncTest: { fixedFrames: 2 } },
    });
    workerSched.advanceBy(200);

    expect(workerErrors.length).toBeGreaterThan(0);
    expect(workerBundles).toHaveLength(1);
    expect(workerHost.getLastSyncTestReproBundle()).toEqual(workerBundles[0]);
    expect(workerHost.getLastSyncTestReproBundle()?.seed).toBe(0x9999);
    expect(workerHost.getLastSyncTestReproBundle()?.rollbackDepth).toBe(2);
    workerHost.dispose();
  });

  it('honors early remote peer hints before WS arrival, resimulates late hints without mutating Timeline, and clears on prune/branch/pause', () => {
    const sim = new RollbackFixtureSim();
    const cfg: RbConfig = { maxUnits: 8, tickHz: 20 };
    sim.init(909, cfg);
    const timeline = new Timeline<RbCmd>();
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    const driver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 8, inputDelayTicks: 0, localPlayerSlot: 1 },
      inputPredictor: new RepeatLastCommandPredictor<RbCmd>(),
    });
    driver.reset(0, sim, sim.hash());

    // 1. Early hint for remote slot 2 at tick 1 arrives BEFORE seenRemoteSlot[2] is ever set by WS.
    //    Spoofed playerId, localPlayerSlot (1), slot 0, and out-of-window ticks must all be ignored.
    const ignoredLocal = driver.applyPeerInputHints(
      1,
      [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 99, dy: 0 }] }],
      sim,
      () => 1,
    );
    expect(ignoredLocal).toEqual({ acceptedCount: 0, didRollback: false, rollbackDepth: 0 });

    const ignoredSystem = driver.applyPeerInputHints(
      0,
      [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 0, kind: CMD_MOVE, dx: 99, dy: 0 }] }],
      sim,
      () => 2,
    );
    expect(ignoredSystem).toEqual({ acceptedCount: 0, didRollback: false, rollbackDepth: 0 });

    const earlyRes = driver.applyPeerInputHints(
      2,
      [
        {
          tick: 1,
          commands: [
            { tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 7, dy: 0 },
            // Spoofed command claiming slot 1 inside slot 2's hint bundle must be stripped
            { tick: 1, seq: 1, playerId: 1, kind: CMD_MOVE, dx: 50, dy: 0 },
          ],
        },
        // Out-of-window (> confirmedTick + maxRollbackFrames = 8) must be ignored
        { tick: 9, commands: [{ tick: 9, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 11, dy: 0 }] },
      ],
      sim,
      () => 3,
    );
    expect(earlyRes).toEqual({ acceptedCount: 1, didRollback: false, rollbackDepth: 0 });
    expect(timeline.getCommandsForTick(1)).toEqual([]);

    // Step speculatively to tick 1 & tick 2: tick 1 executes P2's early hint (+7), tick 2 has no hint yet
    expect(driver.stepSpeculativeTick(sim, timeline, () => 10)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 20)).toBe(true);
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 7 });
    expect(driver.getConfirmedTick()).toBe(0);
    expect(driver.getPredictedTick()).toBe(2);

    // 2. Late hint arrives for already-speculated tick 2 (P2 moved +5) -> immediate speculative rollback!
    const lateRes = driver.applyPeerInputHints(
      2,
      [
        // Redundant retransmission of tick 1 (unchanged) + new tick 2
        { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 7, dy: 0 }] },
        { tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 5, dy: 0 }] },
      ],
      sim,
      () => 25,
    );
    expect(lateRes).toEqual({ acceptedCount: 1, didRollback: true, rollbackDepth: 1 });
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 12 });
    expect(driver.getConfirmedTick()).toBe(0);
    expect(driver.getPredictedTick()).toBe(2);
    // Timeline MUST remain strictly unmutated by speculative hints
    expect(timeline.getAllCommands()).toEqual([]);

    // Identical retransmission of the K-tick bundle must cause 0 redundant rollbacks
    const dupRes = driver.applyPeerInputHints(
      2,
      [
        { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 7, dy: 0 }] },
        { tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 5, dy: 0 }] },
      ],
      sim,
      () => 26,
    );
    expect(dupRes).toEqual({ acceptedCount: 0, didRollback: false, rollbackDepth: 0 });

    // 3. Canonical WS ticks 1 & 2 arrive matching hints -> exact-hit confirmation (0 extra rollbacks!)
    const confirmedTicks: number[] = [];
    const authRes = driver.applyAuthoritativeTicks(
      0,
      [
        { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 7, dy: 0 }] },
        { tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 5, dy: 0 }] },
      ],
      sim,
      timeline,
      40,
      () => 30,
      (t) => confirmedTicks.push(t),
      () => {
        throw new Error('Unexpected timeline fallback');
      },
    );
    expect(authRes).toEqual({
      confirmedCount: 2,
      didRollback: false,
      rollbackDepth: 0,
      latestConfirmedTick: 2,
    });
    expect(confirmedTicks).toEqual([1, 2]);
    expect(driver.getTelemetry().rollbackCount).toBe(1);

    // 4. Explicit empty hint overrides RepeatLastCommandPredictor (remote released movement at tick 3)
    const emptyHintRes = driver.applyPeerInputHints(
      2,
      [{ tick: 3, commands: [] }],
      sim,
      () => 35,
    );
    expect(emptyHintRes).toEqual({ acceptedCount: 1, didRollback: false, rollbackDepth: 0 });
    expect(driver.stepSpeculativeTick(sim, timeline, () => 40)).toBe(true);
    // Without empty hint, RepeatLastCommandPredictor would have added +5 (p2x = 17); with empty hint, p2x stays 12!
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 12 });

    // 5. snapToConfirmed clears all hints cleanly
    driver.applyPeerInputHints(
      2,
      [{ tick: 4, commands: [{ tick: 4, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 33, dy: 0 }] }],
      sim,
      () => 45,
    );
    expect(driver.snapToConfirmed(sim)).toBe(true);
    expect(driver.getPredictedTick()).toBe(2);
    // Step tick 3 & 4 after snapToConfirmed: tick 4 hint was cleared so predictor (+5/tick) runs instead of +33
    expect(driver.stepSpeculativeTick(sim, timeline, () => 50)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 60)).toBe(true);
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 22 });

    // 6. DirectSimHost + WorkerHost pushPeerInputHints integration (including Sync-Test alignment)
    const sched = new FakeScheduler();
    const hostSim = new RollbackFixtureSim();
    const frames: number[] = [];
    const directHost = new DirectSimHost(hostSim, {
      scheduler: sched,
      tickHz: 20,
      onFrame: (f) => frames.push(f.meta.tick),
    });
    directHost.init(505, cfg, {
      clockMode: 'rollback',
      paused: false,
      rollback: {
        maxRollbackFrames: 8,
        localPlayerSlot: 1,
        syncTest: { fixedFrames: 2 },
      },
    });
    sched.advanceBy(150); // speculates ticks 1..3
    const beforeFrames = frames.length;
    directHost.pushPeerInputHints(0, 2, [
      { tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 13, dy: 0 }] },
    ]);
    // Speculative hint resimulated and emitted updated live frame without advancing confirmedTick
    expect(frames.length).toBe(beforeFrames + 1);
    expect(hostSim.getPositions()).toEqual({ p1x: 0, p2x: 13 });
    expect(directHost.getConfirmedTick()).toBe(0);
    // Subsequent speculative tick with Fixed Sync-Test verifies bit-exact parity over resimulated executedCmds
    sched.advanceBy(50);
    expect(directHost.getTelemetry()?.rollback?.syncTestCheckCount).toBeGreaterThan(0);
    directHost.dispose();

    const workerSched = new FakeScheduler();
    const workerSim = new RollbackFixtureSim();
    const { host: workerHost } = createWorkerHarness(workerSim, workerSched);
    workerHost.init(505, cfg, {
      clockMode: 'rollback',
      paused: false,
      rollback: { maxRollbackFrames: 8, localPlayerSlot: 1 },
    });
    workerHost.pushPeerInputHints(0, 2, [
      { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 19, dy: 0 }] },
    ]);
    workerSched.advanceBy(50);
    expect(workerSim.getPositions()).toEqual({ p1x: 0, p2x: 19 });
    workerHost.dispose();
  });

  it('caps distinct P2P input hint revisions per (senderSlot, tick) at <= 2 to block oscillation CPU storms', () => {
    const sim = new RollbackFixtureSim();
    const cfg: RbConfig = { maxUnits: 8, tickHz: 20 };
    sim.init(919, cfg);
    const timeline = new Timeline<RbCmd>();
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    const driver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 8, inputDelayTicks: 0, localPlayerSlot: 1 },
    });
    driver.reset(0, sim, sim.hash());

    // Step speculatively to tick 3
    expect(driver.stepSpeculativeTick(sim, timeline, () => 10)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 20)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 30)).toBe(true);
    expect(driver.getPredictedTick()).toBe(3);

    // Revision 1 for (slot 2, tick 1): accepted and rolls back once
    const rev1 = driver.applyPeerInputHints(
      2,
      [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 10, dy: 0 }] }],
      sim,
      () => 31,
    );
    expect(rev1).toEqual({ acceptedCount: 1, didRollback: true, rollbackDepth: 3 });
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 10 });

    // Revision 2 for (slot 2, tick 1): legitimate same-tick merge/amendment accepted
    const rev2 = driver.applyPeerInputHints(
      2,
      [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 20, dy: 0 }] }],
      sim,
      () => 32,
    );
    expect(rev2).toEqual({ acceptedCount: 1, didRollback: true, rollbackDepth: 3 });
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 20 });

    // Revision 3 and Revision 4 (toggling back to 10) for (slot 2, tick 1) MUST be rejected with 0 rollbacks
    const rev3 = driver.applyPeerInputHints(
      2,
      [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 30, dy: 0 }] }],
      sim,
      () => 33,
    );
    expect(rev3).toEqual({ acceptedCount: 0, didRollback: false, rollbackDepth: 0 });
    const rev4 = driver.applyPeerInputHints(
      2,
      [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 10, dy: 0 }] }],
      sim,
      () => 34,
    );
    expect(rev4).toEqual({ acceptedCount: 0, didRollback: false, rollbackDepth: 0 });
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 20 });
    expect(driver.getTelemetry().rollbackCount).toBe(2);
  });

  it('sorts concurrent local and remote speculative commands by (tick, playerId, perPlayerSeq) with 0 spurious rollbacks and pre-sizes RollbackSnapshotRing slots upfront', () => {
    // 1. P2-14: initialSlotByteCapacity pre-allocates exact slotByteCapacity on tick 0 without 4096-byte default reallocation
    let seenDestCapacity = 0;
    const baseSim = new RollbackFixtureSim();
    const origSerializeInto = baseSim.serializeInto.bind(baseSim);
    const customSim: typeof baseSim & {
      serializeInto(dest: Uint8Array): number;
    } = Object.assign(baseSim, {
      serializeInto(dest: Uint8Array): number {
        if (seenDestCapacity === 0) {
          seenDestCapacity = dest.byteLength;
        }
        return origSerializeInto(dest);
      },
    });
    const cfg: RbConfig = { maxUnits: 8, tickHz: 20 };
    customSim.init(101, cfg);
    const sizedDriver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 8, localPlayerSlot: 2, inputDelayTicks: 0 },
      initialSlotByteCapacity: 16_384,
    });
    sizedDriver.reset(0, customSim, customSim.hash());
    expect(seenDestCapacity).toBe(16_384);

    // 2. P1-4: Local player is slot 2 (> remote slot 1), issuing commands across 4 consecutive ticks
    //    while remote slot 1 sends early P2P hints (including 2 commands on tick 2).
    //    Authoritative WS ticks arrive in canonical (tick, playerId, perPlayerSeq) order -> 0 rollbacks!
    const sim = new RollbackFixtureSim();
    sim.init(202, cfg);
    const timeline = new Timeline<RbCmd>();
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());
    const driver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 8, localPlayerSlot: 2, inputDelayTicks: 0 },
    });
    driver.reset(0, sim, sim.hash());

    for (let t = 1; t <= 4; t++) {
      // Local slot 2 enqueues command(s) for tick t
      expect(
        driver.enqueueLocalCommand({
          tick: 0,
          seq: 0,
          playerId: 2,
          kind: CMD_MOVE,
          dx: t,
          dy: 0,
        }),
      ).toBe(t);
      // Remote slot 1 P2P hint arrives before speculative step
      const p1Cmds: RbCmd[] =
        t === 2
          ? [
              { tick: 2, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 5, dy: 0 },
              { tick: 2, seq: 1, playerId: 1, kind: CMD_MOVE, dx: 3, dy: 0 },
            ]
          : [{ tick: t, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 2, dy: 0 }];
      driver.applyPeerInputHints(1, [{ tick: t, commands: p1Cmds }], sim, () => t * 10);
      expect(driver.stepSpeculativeTick(sim, timeline, () => t * 10 + 1)).toBe(true);
    }

    // Authoritative server ticks 1..4 arrive in canonical (tick, playerId, perPlayerSeq) order with dense seq 0..N-1
    const authBatch = [1, 2, 3, 4].map((t) => ({
      tick: t,
      commands:
        t === 2
          ? [
              { tick: 2, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 5, dy: 0 },
              { tick: 2, seq: 1, playerId: 1, kind: CMD_MOVE, dx: 3, dy: 0 },
              { tick: 2, seq: 2, playerId: 2, kind: CMD_MOVE, dx: 2, dy: 0 },
            ]
          : [
              { tick: t, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 2, dy: 0 },
              { tick: t, seq: 1, playerId: 2, kind: CMD_MOVE, dx: t, dy: 0 },
            ],
    }));

    const res = driver.applyAuthoritativeTicks(
      0,
      authBatch,
      sim,
      timeline,
      40,
      () => 100,
      () => {},
      () => {
        throw new Error('Unexpected timeline fallback');
      },
    );
    expect(res.didRollback).toBe(false);
    expect(driver.getTelemetry().rollbackCount).toBe(0);
    expect(driver.getTelemetry().mispredictionCount).toBe(0);
  });

  it('rolls back and overrides conflicting, empty, and out-of-order 0xd1 hints when canonical WS disagrees', () => {
    const sim = new RollbackFixtureSim();
    const cfg: RbConfig = { maxUnits: 8, tickHz: 20 };
    sim.init(303, cfg);
    const timeline = new Timeline<RbCmd>();
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    const driver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 8, inputDelayTicks: 0, localPlayerSlot: 1 },
      inputPredictor: new RepeatLastCommandPredictor<RbCmd>(),
    });
    driver.reset(0, sim, sim.hash());

    // Out-of-order 0xd1 hints: tick 3 arrives first, then tick 1, then explicit empty tick 2
    expect(
      driver.applyPeerInputHints(
        2,
        [{ tick: 3, commands: [{ tick: 3, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 9, dy: 0 }] }],
        sim,
        () => 1,
      ),
    ).toEqual({ acceptedCount: 1, didRollback: false, rollbackDepth: 0 });
    expect(
      driver.applyPeerInputHints(
        2,
        [
          { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 7, dy: 0 }] },
          { tick: 2, commands: [] },
        ],
        sim,
        () => 2,
      ),
    ).toEqual({ acceptedCount: 2, didRollback: false, rollbackDepth: 0 });

    expect(driver.stepSpeculativeTick(sim, timeline, () => 10)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 20)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 30)).toBe(true);
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 16 }); // 7 + 0 + 9

    // Canonical WS arrives DISAGREEING on every tick (tick 1: -4, tick 2: +6 overriding empty hint, tick 3: +2)
    const confirmed: number[] = [];
    const authRes = driver.applyAuthoritativeTicks(
      0,
      [
        { tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: -4, dy: 0 }] },
        { tick: 2, commands: [{ tick: 2, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 6, dy: 0 }] },
        { tick: 3, commands: [{ tick: 3, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 2, dy: 0 }] },
      ],
      sim,
      timeline,
      40,
      () => 40,
      (t) => confirmed.push(t),
      () => {
        throw new Error('Unexpected timeline fallback');
      },
    );

    expect(authRes).toEqual({
      confirmedCount: 3,
      didRollback: true,
      rollbackDepth: 3,
      latestConfirmedTick: 3,
    });
    expect(confirmed).toEqual([1, 2, 3]);
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 4 }); // -4 + 6 + 2
    expect(driver.getTelemetry().rollbackCount).toBe(1);
    expect(driver.getTelemetry().mispredictionCount).toBe(1);
  });

  it('clamps speculative lead at maxRollbackFrames, increments windowClampCount, and resumes after WS confirmation', () => {
    const sim = new RollbackFixtureSim();
    const cfg: RbConfig = { maxUnits: 8, tickHz: 20 };
    sim.init(404, cfg);
    const timeline = new Timeline<RbCmd>();
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    const driver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 4, inputDelayTicks: 0, localPlayerSlot: 1 },
    });
    driver.reset(0, sim, sim.hash());

    for (let i = 0; i < 4; i += 1) {
      expect(driver.stepSpeculativeTick(sim, timeline, () => i * 10)).toBe(true);
    }
    expect(driver.getPredictedTick()).toBe(4);
    expect(driver.getTelemetry().windowClampCount).toBe(0);

    // Exceeding maxRollbackFrames MUST clamp without advancing predictedTick
    expect(driver.stepSpeculativeTick(sim, timeline, () => 50)).toBe(false);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 60)).toBe(false);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 70)).toBe(false);
    expect(driver.getPredictedTick()).toBe(4);
    expect(driver.getTelemetry().windowClampCount).toBe(3);

    // Confirm ticks 1..2 -> window re-opens for exactly 2 more speculative ticks
    driver.applyAuthoritativeTicks(
      0,
      [
        { tick: 1, commands: [] },
        { tick: 2, commands: [] },
      ],
      sim,
      timeline,
      40,
      () => 80,
      () => {},
      () => {
        throw new Error('Unexpected timeline fallback');
      },
    );
    expect(driver.stepSpeculativeTick(sim, timeline, () => 90)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 100)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 110)).toBe(false);
    expect(driver.getPredictedTick()).toBe(6);
    expect(driver.getTelemetry().windowClampCount).toBe(4);
  });

  it('exercises restoreFromTimelineFallback when rollback base is absent from ring and evicts old confirmed ticks from ring', () => {
    const sim = new RollbackFixtureSim();
    const cfg: RbConfig = { maxUnits: 8, tickHz: 20 };
    sim.init(505, cfg);
    const timeline = new Timeline<RbCmd>();
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    // Construct driver without tick-0 ring snapshot to exercise the timeline fallback recovery path
    const driver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 4, inputDelayTicks: 0, localPlayerSlot: 1 },
      inputPredictor: new RepeatLastCommandPredictor<RbCmd>(),
    });

    expect(driver.stepSpeculativeTick(sim, timeline, () => 10)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 20)).toBe(true);
    expect(driver.exportConfirmedStateAtTick(0)).toBeNull();

    const fallbackTargets: number[] = [];
    const res = driver.applyAuthoritativeTicks(
      0,
      [{ tick: 1, commands: [{ tick: 1, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 8, dy: 0 }] }],
      sim,
      timeline,
      40,
      () => 30,
      () => {},
      (targetTick) => {
        fallbackTargets.push(targetTick);
        const snap = timeline.findNearestSnapshot(targetTick);
        expect(snap).not.toBeNull();
        if (snap !== null) {
          sim.deserialize(snap.bytes);
        }
      },
    );

    expect(fallbackTargets).toEqual([0]);
    expect(res.didRollback).toBe(true);
    expect(res.latestConfirmedTick).toBe(1);
    // Tick 1 confirmed (+8) + predicted tick 2 (+8 via RepeatLastCommandPredictor) => 16
    expect(sim.getPositions()).toEqual({ p1x: 0, p2x: 16 });
    // Fallback repopulated tick 0 in the ring
    expect(driver.exportConfirmedStateAtTick(0)).not.toBeNull();

    // Advance confirmed ticks past ringCapacity (maxRollbackFrames + 4 = 8) -> old ticks evict cleanly
    const emptyCmds: readonly RbCmd[] = [];
    const catchupEntries = Array.from({ length: 12 }, (_, idx) => ({
      tick: idx + 2,
      commands: emptyCmds,
    }));
    driver.applyAuthoritativeTicks(
      0,
      catchupEntries,
      sim,
      timeline,
      40,
      () => 40,
      () => {},
      () => {
        throw new Error('Unexpected timeline fallback');
      },
    );
    expect(driver.getConfirmedTick()).toBe(13);
    expect(driver.exportConfirmedStateAtTick(1)).toBeNull();
    expect(driver.exportConfirmedStateAtTick(13)).not.toBeNull();
  });

  it('fast-forwards cleanly when authoritativeTick > predictedTick both on exact match and after misprediction rollback', () => {
    const sim = new RollbackFixtureSim();
    const cfg: RbConfig = { maxUnits: 8, tickHz: 20 };
    sim.init(606, cfg);
    const timeline = new Timeline<RbCmd>();
    timeline.saveSnapshot(0, sim.serialize(), sim.hash());

    const driver = new RollbackDriver<RbConfig, RbCmd, RbWorldDelta>({
      config: { maxRollbackFrames: 8, inputDelayTicks: 0, localPlayerSlot: 1 },
      inputPredictor: new RepeatLastCommandPredictor<RbCmd>(),
    });
    driver.reset(0, sim, sim.hash());

    // Case A: Exact match on ticks 1..2, then fast-forward linearly through ticks 3..8
    expect(driver.stepSpeculativeTick(sim, timeline, () => 10)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 20)).toBe(true);
    const confirmedA: number[] = [];
    const resA = driver.applyAuthoritativeTicks(
      0,
      [
        { tick: 1, commands: [] },
        { tick: 2, commands: [] },
        { tick: 3, commands: [{ tick: 3, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 5, dy: 0 }] },
        { tick: 4, commands: [] },
        { tick: 5, commands: [{ tick: 5, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 3, dy: 0 }] },
        { tick: 6, commands: [] },
        { tick: 7, commands: [] },
        { tick: 8, commands: [{ tick: 8, seq: 0, playerId: 2, kind: CMD_MOVE, dx: 4, dy: 0 }] },
      ],
      sim,
      timeline,
      40,
      () => 30,
      (t) => confirmedA.push(t),
      () => {
        throw new Error('Unexpected timeline fallback');
      },
    );
    expect(resA).toEqual({
      confirmedCount: 8,
      didRollback: false,
      rollbackDepth: 0,
      latestConfirmedTick: 8,
    });
    expect(confirmedA).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(driver.getConfirmedTick()).toBe(8);
    expect(driver.getPredictedTick()).toBe(8);
    expect(sim.getPositions()).toEqual({ p1x: 3, p2x: 9 });

    // Case B: Speculate ticks 9..10 (predicting p2 repeats +4/tick), then WS delivers ticks 9..14 with p2 silent on tick 9
    expect(driver.stepSpeculativeTick(sim, timeline, () => 40)).toBe(true);
    expect(driver.stepSpeculativeTick(sim, timeline, () => 50)).toBe(true);
    expect(sim.getPositions()).toEqual({ p1x: 3, p2x: 17 });

    const confirmedB: number[] = [];
    const resB = driver.applyAuthoritativeTicks(
      0,
      [
        { tick: 9, commands: [] },
        { tick: 10, commands: [] },
        { tick: 11, commands: [{ tick: 11, seq: 0, playerId: 2, kind: CMD_MOVE, dx: -2, dy: 0 }] },
        { tick: 12, commands: [] },
        { tick: 13, commands: [] },
        { tick: 14, commands: [{ tick: 14, seq: 0, playerId: 1, kind: CMD_MOVE, dx: 7, dy: 0 }] },
      ],
      sim,
      timeline,
      40,
      () => 60,
      (t) => confirmedB.push(t),
      () => {
        throw new Error('Unexpected timeline fallback');
      },
    );
    expect(resB).toEqual({
      confirmedCount: 6,
      didRollback: true,
      rollbackDepth: 2,
      latestConfirmedTick: 14,
    });
    expect(confirmedB).toEqual([9, 10, 11, 12, 13, 14]);
    expect(driver.getConfirmedTick()).toBe(14);
    expect(driver.getPredictedTick()).toBe(14);
    expect(sim.getPositions()).toEqual({ p1x: 10, p2x: 7 }); // p1: 3+7, p2: 9-2
  });
});
