import { describe, expect, it } from 'vitest';
import {
  FNV1A_OFFSET_BASIS,
  combineSubsystemHashes,
  fnv1aI32,
  fnv1aU32,
} from '../sim/hash.ts';
import {
  SIM_TICK_MS,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  SubsystemHashes,
} from '../sim/types.ts';
import { WorkerHost } from './workerHost.ts';
import type { ViteHotLike, WorkerLike } from './workerHost.ts';
import { WorkerRuntime } from './workerRuntime.ts';
import type {
  HostToWorkerMessage,
  RuntimeScheduler,
  RuntimeTimerHandle,
  WorkerToHostMessage,
  WorkerTransport,
} from './workerRuntime.ts';

interface TestConfig extends BaseSimConfig {
  readonly stride: number;
}

interface TestCommand extends BaseSimCommand {
  readonly delta: number;
}

interface TestWorldDelta {
  readonly worldVersion: number;
  readonly wallCount: number;
}

const CMD_ADD_VALUE = 1 as const;
const CMD_PLACE_WALL = 2 as const;

class DeterministicMockSim implements SimModule<TestConfig, TestCommand, TestWorldDelta> {
  public readonly simVersion = '0.1.0-test';
  public packCalls = 0;
  public stepCalls = 0;
  public serializeCalls = 0;
  public deserializeCalls = 0;

  private seed = 0;
  private tick = 0;
  private accumulator = 0;
  private wallCount = 0;
  private worldVersion = 1;
  private activeUnits = 0;
  private stride = 1;

  public init(seed: number, config: TestConfig): void {
    this.seed = seed >>> 0;
    this.tick = 0;
    this.accumulator = (seed & 0xff) | 0;
    this.wallCount = 0;
    this.worldVersion = 1;
    this.activeUnits = Math.min(config.maxUnits, 4);
    this.stride = config.stride;
  }

  public step(tick: number, commands: readonly TestCommand[]): void {
    this.stepCalls++;
    this.tick = tick >>> 0;
    this.accumulator = (this.accumulator + this.stride) | 0;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined) continue;
      if (cmd.kind === CMD_ADD_VALUE) {
        this.accumulator = (this.accumulator + cmd.delta) | 0;
      } else if (cmd.kind === CMD_PLACE_WALL) {
        this.wallCount = (this.wallCount + cmd.delta) | 0;
        this.worldVersion = (this.worldVersion + 1) >>> 0;
      }
    }
  }

  public hash(): SubsystemHashes {
    const units = fnv1aI32(fnv1aU32(FNV1A_OFFSET_BASIS, this.tick), this.accumulator);
    const buildings = fnv1aI32(fnv1aU32(FNV1A_OFFSET_BASIS, this.worldVersion), this.wallCount);
    const economy = fnv1aI32(FNV1A_OFFSET_BASIS, this.activeUnits);
    const rng = fnv1aU32(FNV1A_OFFSET_BASIS, this.seed);
    const flow = fnv1aI32(FNV1A_OFFSET_BASIS, this.stride);
    return combineSubsystemHashes({ units, buildings, economy, rng, flow });
  }

  public serialize(): Uint8Array {
    this.serializeCalls++;
    const out = new Uint8Array(28);
    const view = new DataView(out.buffer);
    view.setUint32(0, this.seed, true);
    view.setUint32(4, this.tick, true);
    view.setInt32(8, this.accumulator, true);
    view.setInt32(12, this.wallCount, true);
    view.setUint32(16, this.worldVersion, true);
    view.setUint32(20, this.activeUnits, true);
    view.setInt32(24, this.stride, true);
    return out;
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeCalls++;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.seed = view.getUint32(0, true);
    this.tick = view.getUint32(4, true);
    this.accumulator = view.getInt32(8, true);
    this.wallCount = view.getInt32(12, true);
    this.worldVersion = view.getUint32(16, true);
    this.activeUnits = view.getUint32(20, true);
    this.stride = view.getInt32(24, true);
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
  ): PackedFrameMeta<TestWorldDelta> {
    this.packCalls++;
    const required = this.activeUnits * UNIT_STRIDE_BYTES;
    if (unitBuf.byteLength < required) {
      throw new RangeError(`unitBuf too small: ${unitBuf.byteLength} < ${required}`);
    }
    const view = new Int32Array(unitBuf, 0, this.activeUnits * UNIT_STRIDE_I32);
    for (let i = 0; i < this.activeUnits; i++) {
      const base = i * UNIT_STRIDE_I32;
      view[base] = (this.accumulator - this.stride) | 0;
      view[base + 1] = i;
      view[base + 2] = this.accumulator;
      view[base + 3] = i;
      view[base + 4] = 0;
      view[base + 5] = 40 | (40 << 16);
    }

    const worldDelta: TestWorldDelta | null =
      lastWorldVersion !== this.worldVersion
        ? { worldVersion: this.worldVersion, wallCount: this.wallCount }
        : null;

    return {
      tick: this.tick,
      branchId: 0,
      activeUnits: this.activeUnits,
      worldVersion: this.worldVersion,
      worldDelta,
      hashes: this.hash(),
    };
  }
}

class FakeScheduler implements RuntimeScheduler {
  public currentTimeMs = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

  public now(): number {
    return this.currentTimeMs;
  }

  public setTimeout(callback: () => void, delayMs: number): RuntimeTimerHandle {
    const id = this.nextId++;
    this.timers.set(id, { dueMs: this.currentTimeMs + Math.max(0, delayMs), cb: callback });
    return { id };
  }

  public clearTimeout(handle: RuntimeTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public activeTimerCount(): number {
    return this.timers.size;
  }

  public advanceBy(ms: number): void {
    const target = this.currentTimeMs + ms;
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
        this.currentTimeMs = entry.dueMs;
        entry.cb();
      }
    }
    this.currentTimeMs = target;
  }
}

interface RecordedOutgoing {
  readonly message: WorkerToHostMessage<TestWorldDelta>;
  readonly transfer: readonly Transferable[];
}

function createConfig(maxUnits = 16): TestConfig {
  return {
    width: 32,
    height: 32,
    maxUnits,
    presetId: 0,
    stride: 7,
  };
}

function createCmd(tick: number, kind: number, delta: number, seq = 0): TestCommand {
  return { tick, seq, playerId: 1, kind, delta };
}

/**
 * In-memory Worker bridge connecting WorkerHost <-> WorkerRuntime synchronously
 * while validating Transferable lists and terminate() calls.
 */
class PairedInMemoryWorker implements WorkerLike<TestConfig, TestCommand, TestWorldDelta> {
  public terminated = false;
  public recycledBuffers: ArrayBuffer[] = [];
  public hostToWorkerTransfers: Transferable[][] = [];
  public onmessage:
    | ((event: MessageEvent<WorkerToHostMessage<TestWorldDelta>>) => void)
    | null = null;
  public onerror: ((event: ErrorEvent) => void) | null = null;
  private readonly runtime: WorkerRuntime<TestConfig, TestCommand, TestWorldDelta>;

  public constructor(
    sim: DeterministicMockSim,
    scheduler: FakeScheduler,
    snapshotIntervalTicks = 20,
  ) {
    const transport: WorkerTransport<TestWorldDelta> = {
      postMessage: (message) => {
        if (this.terminated) return;
        const event = new MessageEvent<WorkerToHostMessage<TestWorldDelta>>('message', {
          data: message,
        });
        this.onmessage?.(event);
      },
    };
    this.runtime = new WorkerRuntime(sim, transport, {
      scheduler,
      snapshotIntervalTicks,
    });
  }

  public postMessage(
    message: HostToWorkerMessage<TestConfig, TestCommand>,
    transfer?: Transferable[],
  ): void {
    if (this.terminated) return;
    if (transfer !== undefined && transfer.length > 0) {
      this.hostToWorkerTransfers.push(transfer.slice());
    }
    if (message.type === 'recycle') {
      this.recycledBuffers.push(message.buf);
    }
    this.runtime.handleMessage(message);
  }

  public terminate(): void {
    this.terminated = true;
    this.runtime.dispose();
  }
}

describe('WorkerRuntime 3-buffer Transferable recycling', () => {
  it('reuses the exact 3 allocated ArrayBuffers with zero extra allocations and flushes pending frames on recycle', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const outgoing: RecordedOutgoing[] = [];

    const runtime = new WorkerRuntime(sim, {
      postMessage(message, transfer) {
        outgoing.push({ message, transfer: transfer ?? [] });
      },
    }, { scheduler, bufferPoolSize: 3, snapshotIntervalTicks: 20 });

    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 42,
      config: createConfig(16),
      paused: true,
    });

    // Frame 0 (init) uses 1 of 3 buffers -> 2 left free
    expect(outgoing.length).toBe(1);
    const frame0 = outgoing[0];
    expect(frame0?.message.type).toBe('frame');
    expect(frame0?.transfer.length).toBe(1);
    if (frame0?.message.type !== 'frame') throw new Error('expected frame0');
    expect(frame0.message.telemetry.freeBufferCount).toBe(2);
    expect(frame0.message.unitBuf.byteLength).toBe(16 * UNIT_STRIDE_BYTES);

    // Step twice without recycling -> uses remaining 2 buffers (freeBufferCount reaches 0)
    runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });
    runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });
    expect(outgoing.length).toBe(3);

    const seenBuffers = new Set<ArrayBuffer>();
    for (const item of outgoing) {
      if (item.message.type === 'frame') {
        seenBuffers.add(item.message.unitBuf);
        expect(item.transfer[0]).toBe(item.message.unitBuf);
      }
    }
    expect(seenBuffers.size).toBe(3);

    // 4th frame while all 3 buffers are in-flight: must NOT allocate a 4th buffer!
    const packCallsBeforeDrop = sim.packCalls;
    runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });
    expect(sim.packCalls).toBe(packCallsBeforeDrop);
    const droppedStatus = outgoing[outgoing.length - 1];
    expect(droppedStatus?.message.type).toBe('status');
    if (droppedStatus?.message.type !== 'status') throw new Error('expected status');
    expect(droppedStatus.message.telemetry.droppedFrameCount).toBe(1);
    expect(droppedStatus.message.telemetry.tick).toBe(3);

    // Stale sessionId or wrong-sized buffer recycle must be ignored
    runtime.handleMessage({
      type: 'recycle',
      sessionId: 999,
      buf: frame0.message.unitBuf,
    });
    runtime.handleMessage({
      type: 'recycle',
      sessionId: 1,
      buf: new ArrayBuffer(0),
    });
    expect(outgoing.length).toBe(4);

    // Recycling a valid buffer from session 1 immediately flushes the pending tick-3 frame!
    runtime.handleMessage({
      type: 'recycle',
      sessionId: 1,
      buf: frame0.message.unitBuf,
    });
    expect(outgoing.length).toBe(5);
    const flushed = outgoing[4];
    expect(flushed?.message.type).toBe('frame');
    if (flushed?.message.type !== 'frame') throw new Error('expected flushed frame');
    expect(flushed.message.meta.tick).toBe(3);
    expect(flushed.message.unitBuf).toBe(frame0.message.unitBuf);
    expect(seenBuffers.has(flushed.message.unitBuf)).toBe(true);
  });

  it('cycles buffers end-to-end with WorkerHost over 40 ticks with zero dropped frames and terminates on HMR dispose', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const fakeWorker = new PairedInMemoryWorker(sim, scheduler, 10);
    const observedBuffers = new Set<ArrayBuffer>();
    let lastTick = -1;

    const host = new WorkerHost(fakeWorker, {
      now: () => scheduler.now(),
      onFrame(frame) {
        observedBuffers.add(frame.unitBuf);
        lastTick = frame.meta.tick;
      },
    });

    const hotCallbacks: Array<() => void> = [];
    const fakeHot: ViteHotLike = {
      dispose(cb) {
        hotCallbacks.push(cb);
      },
    };
    host.bindHmrDispose(fakeHot);

    host.init(777, createConfig(16), { clockMode: 'local', paused: false });
    expect(lastTick).toBe(0);

    // Advance 40 ticks (2,000 ms @ 20Hz)
    scheduler.advanceBy(40 * SIM_TICK_MS);
    expect(lastTick).toBe(40);
    expect(host.getTelemetry()?.droppedFrameCount).toBe(0);
    expect(observedBuffers.size).toBeLessThanOrEqual(3);
    expect(fakeWorker.recycledBuffers.length).toBe(40);
    expect(fakeWorker.hostToWorkerTransfers.length).toBe(40);

    // Pause clears the local timer immediately
    host.setPaused(true);
    expect(scheduler.activeTimerCount()).toBe(0);
    expect(host.getInterpolationAlpha(scheduler.now() + 25)).toBe(1);

    // Trigger Vite HMR dispose -> terminates worker cleanly
    expect(fakeWorker.terminated).toBe(false);
    for (const cb of hotCallbacks) cb();
    expect(fakeWorker.terminated).toBe(true);
    expect(host.isDisposed()).toBe(true);
  });
});

describe('WorkerRuntime 100x rewind & branch seeking + pluggable clocks', () => {
  it('skips all intermediate packRenderFrame calls during a 150-tick rewind seek and matches exact historical hashes', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const framesByTick = new Map<number, PackedFrameMeta<TestWorldDelta>>();
    const allFrames: Array<PackedFrameMeta<TestWorldDelta>> = [];

    const runtime = new WorkerRuntime(sim, {
      postMessage(message) {
        if (message.type === 'frame') {
          framesByTick.set(message.meta.tick, message.meta);
          allFrames.push(message.meta);
          // Immediately recycle so buffer pool never starves
          runtime.handleMessage({
            type: 'recycle',
            sessionId: message.sessionId,
            buf: message.unitBuf,
          });
        }
      },
    }, { scheduler, snapshotIntervalTicks: 50 });

    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 1337,
      config: createConfig(8),
      clockMode: 'local',
      paused: false,
    });

    // Inject commands at ticks 25, 75, 130, 180
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(25, CMD_ADD_VALUE, 100),
    });
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(75, CMD_PLACE_WALL, 3),
    });
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(130, CMD_ADD_VALUE, 250),
    });
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(180, CMD_PLACE_WALL, 5),
    });

    scheduler.advanceBy(200 * SIM_TICK_MS);
    expect(runtime.getTelemetry().tick).toBe(200);
    expect(runtime.getTelemetry().maxRecordedTick).toBe(200);

    const tick87Expected = framesByTick.get(87);
    expect(tick87Expected).toBeDefined();

    // Seek backward from 200 -> 87 (restores tick 50 snapshot + replays 37 ticks headlessly)
    const packCallsBeforeSeek = sim.packCalls;
    runtime.handleMessage({
      type: 'seek',
      sessionId: 1,
      targetTick: 87,
      pause: true,
    });

    // Exactly ONE packRenderFrame call for the entire seek (0 intermediate packs!)
    expect(sim.packCalls - packCallsBeforeSeek).toBe(1);
    expect(runtime.getTelemetry().tick).toBe(87);
    expect(runtime.getTelemetry().maxRecordedTick).toBe(200);
    expect(runtime.getTelemetry().lastSeekTicks).toBe(37);
    expect(runtime.getTelemetry().paused).toBe(true);
    expect(scheduler.activeTimerCount()).toBe(0);

    const seekedFrame = allFrames[allFrames.length - 1];
    expect(seekedFrame?.tick).toBe(87);
    expect(seekedFrame?.hashes).toEqual(tick87Expected?.hashes);
    expect(seekedFrame?.worldDelta).not.toBeNull();
    expect(seekedFrame?.worldDelta?.wallCount).toBe(3);

    // Seek backward to tick 45 (restores tick 0 genesis snapshot + replays 45 ticks headlessly)
    const tick45Expected = framesByTick.get(45);
    const packCallsBeforeSeek2 = sim.packCalls;
    runtime.handleMessage({
      type: 'seek',
      sessionId: 1,
      targetTick: 45,
      pause: true,
    });
    expect(sim.packCalls - packCallsBeforeSeek2).toBe(1);
    const seeked45 = allFrames[allFrames.length - 1];
    expect(seeked45?.hashes).toEqual(tick45Expected?.hashes);
    expect(seeked45?.worldDelta?.wallCount).toBe(0);
  });

  it('branches deterministically at an earlier tick, increments branchId, prunes future ticks, and matches a clean replay', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const frames: Array<PackedFrameMeta<TestWorldDelta>> = [];

    const runtime = new WorkerRuntime(sim, {
      postMessage(message) {
        if (message.type === 'frame') {
          frames.push(message.meta);
          runtime.handleMessage({
            type: 'recycle',
            sessionId: message.sessionId,
            buf: message.unitBuf,
          });
        }
      },
    }, { scheduler, snapshotIntervalTicks: 40 });

    const cfg = createConfig(8);
    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 2026,
      config: cfg,
      clockMode: 'local',
      paused: false,
    });

    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(20, CMD_ADD_VALUE, 50),
    });
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(90, CMD_PLACE_WALL, 9),
    });

    scheduler.advanceBy(120 * SIM_TICK_MS);
    expect(runtime.getTelemetry().tick).toBe(120);
    expect(runtime.getTelemetry().branchId).toBe(0);

    // Branch at tick 60 (drops tick-90 wall command) and continue unpaused
    const packCallsBeforeBranch = sim.packCalls;
    runtime.handleMessage({
      type: 'branch',
      sessionId: 1,
      targetTick: 60,
      pause: false,
    });
    expect(sim.packCalls - packCallsBeforeBranch).toBe(1);
    expect(runtime.getTelemetry().tick).toBe(60);
    expect(runtime.getTelemetry().maxRecordedTick).toBe(60);
    expect(runtime.getTelemetry().branchId).toBe(1);

    // Stale branchId=0 command must be silently dropped
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      branchId: 0,
      command: createCmd(65, CMD_ADD_VALUE, 9999),
    });

    // Valid branchId=1 command
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      branchId: 1,
      command: createCmd(70, CMD_PLACE_WALL, 2),
    });

    scheduler.advanceBy(40 * SIM_TICK_MS);
    expect(runtime.getTelemetry().tick).toBe(100);
    const latestFrame = frames[frames.length - 1];
    expect(latestFrame?.branchId).toBe(1);

    // Verify exact parity against a clean fresh simulation from tick 0..100
    const cleanSim = new DeterministicMockSim();
    cleanSim.init(2026, cfg);
    for (let t = 1; t <= 100; t++) {
      const cmds: TestCommand[] = [];
      if (t === 20) cmds.push(createCmd(20, CMD_ADD_VALUE, 50));
      if (t === 70) cmds.push(createCmd(70, CMD_PLACE_WALL, 2));
      cleanSim.step(t, cmds);
    }
    expect(latestFrame?.hashes).toEqual(cleanSim.hash());
  });

  it('auto-branches when a new command is enqueued while previewing an earlier tick', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const runtime = new WorkerRuntime(sim, {
      postMessage(message) {
        if (message.type === 'frame') {
          runtime.handleMessage({
            type: 'recycle',
            sessionId: message.sessionId,
            buf: message.unitBuf,
          });
        }
      },
    }, { scheduler, snapshotIntervalTicks: 25 });

    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 9,
      config: createConfig(8),
      clockMode: 'local',
      paused: false,
    });
    scheduler.advanceBy(60 * SIM_TICK_MS);

    runtime.handleMessage({ type: 'seek', sessionId: 1, targetTick: 30, pause: true });
    expect(runtime.getTelemetry().branchId).toBe(0);
    expect(runtime.getTelemetry().maxRecordedTick).toBe(60);

    // Enqueue a command while at tick 30 -> forks branch 0 -> 1 and truncates maxRecordedTick
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(0, CMD_PLACE_WALL, 1),
    });
    expect(runtime.getTelemetry().branchId).toBe(1);
    expect(runtime.getTelemetry().maxRecordedTick).toBe(30);

    runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });
    expect(runtime.getTelemetry().tick).toBe(31);
  });

  it('supports pluggable remote clock mode with zero local timers, single-pack catch-up, and stale-branch drops', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const frames: Array<PackedFrameMeta<TestWorldDelta>> = [];

    const runtime = new WorkerRuntime(sim, {
      postMessage(message) {
        if (message.type === 'frame') {
          frames.push(message.meta);
          runtime.handleMessage({
            type: 'recycle',
            sessionId: message.sessionId,
            buf: message.unitBuf,
          });
        }
      },
    }, { scheduler, snapshotIntervalTicks: 25 });

    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 55,
      config: createConfig(8),
      clockMode: 'remote',
      paused: false,
    });

    // Zero local timers in remote mode!
    expect(scheduler.activeTimerCount()).toBe(0);
    scheduler.advanceBy(500);
    expect(runtime.getTelemetry().tick).toBe(0);

    // Remote catch-up burst across 60 ticks packs ONLY ONCE
    const packBefore = sim.packCalls;
    runtime.handleMessage({
      type: 'remoteCatchup',
      sessionId: 1,
      branchId: 0,
      ticks: [
        { tick: 10, commands: [createCmd(10, CMD_ADD_VALUE, 12)] },
        { tick: 60, commands: [createCmd(60, CMD_PLACE_WALL, 4)] },
      ],
    });
    expect(sim.packCalls - packBefore).toBe(1);
    expect(runtime.getTelemetry().tick).toBe(60);
    const latestFrame = frames[frames.length - 1];
    expect(latestFrame?.worldDelta?.wallCount).toBe(4);

    // Stale branch remote tick is dropped
    runtime.handleMessage({
      type: 'remoteTick',
      sessionId: 1,
      branchId: 99,
      tick: 61,
      commands: [],
    });
    expect(runtime.getTelemetry().tick).toBe(60);
  });

  it('forks once on enqueueBatch during seek-preview without dropping commands 2..N for explicit branchId', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const frames: Array<PackedFrameMeta<TestWorldDelta>> = [];

    const runtime = new WorkerRuntime(
      sim,
      {
        postMessage(message) {
          if (message.type === 'frame') {
            frames.push(message.meta);
            runtime.handleMessage({
              type: 'recycle',
              sessionId: message.sessionId,
              buf: message.unitBuf,
            });
          }
        },
      },
      { scheduler, snapshotIntervalTicks: 25 },
    );

    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 17,
      config: createConfig(8),
      clockMode: 'local',
      paused: false,
    });
    scheduler.advanceBy(60 * SIM_TICK_MS);

    // Seek back to tick 30 while still on branchId=0
    runtime.handleMessage({ type: 'seek', sessionId: 1, targetTick: 30, pause: true });
    expect(runtime.getTelemetry().branchId).toBe(0);
    expect(runtime.getTelemetry().maxRecordedTick).toBe(60);

    // Stale branchId batch must be ignored without forking
    runtime.handleMessage({
      type: 'enqueueBatch',
      sessionId: 1,
      branchId: 99,
      commands: [createCmd(0, CMD_PLACE_WALL, 10)],
    });
    expect(runtime.getTelemetry().branchId).toBe(0);
    expect(runtime.getTelemetry().maxRecordedTick).toBe(60);

    // Valid branchId=0 batch with 3 commands must fork ONCE (branchId -> 1) and record ALL 3 commands
    runtime.handleMessage({
      type: 'enqueueBatch',
      sessionId: 1,
      branchId: 0,
      commands: [
        createCmd(0, CMD_PLACE_WALL, 2),
        createCmd(0, CMD_PLACE_WALL, 3),
        createCmd(0, CMD_PLACE_WALL, 5),
      ],
    });
    expect(runtime.getTelemetry().branchId).toBe(1);
    expect(runtime.getTelemetry().maxRecordedTick).toBe(30);

    runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });
    expect(runtime.getTelemetry().tick).toBe(31);
    const latestFrame = frames[frames.length - 1];
    expect(latestFrame?.worldDelta?.wallCount).toBe(10);
  });

  it('advances forward seek directly from currentTick when nearest snapshot equals currentTick', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const framesByTick = new Map<number, PackedFrameMeta<TestWorldDelta>>();
    const allFrames: Array<PackedFrameMeta<TestWorldDelta>> = [];

    const runtime = new WorkerRuntime(
      sim,
      {
        postMessage(message) {
          if (message.type === 'frame') {
            framesByTick.set(message.meta.tick, message.meta);
            allFrames.push(message.meta);
            runtime.handleMessage({
              type: 'recycle',
              sessionId: message.sessionId,
              buf: message.unitBuf,
            });
          }
        },
      },
      { scheduler, snapshotIntervalTicks: 50 },
    );

    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 314,
      config: createConfig(8),
      clockMode: 'local',
      paused: false,
    });
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(62, CMD_PLACE_WALL, 4),
    });

    // Snapshots saved at ticks 0, 50, 100
    scheduler.advanceBy(100 * SIM_TICK_MS);
    expect(runtime.getTelemetry().snapshotCount).toBe(3);

    // Seek backward to exact snapshot boundary tick 50
    runtime.handleMessage({ type: 'seek', sessionId: 1, targetTick: 50, pause: true });
    expect(runtime.getTelemetry().tick).toBe(50);

    // Seek forward from 50 -> 70: nearest snapshot <= 70 is tick 50 (=== currentTick),
    // so runtime must step forward 20 ticks without calling deserialize() again.
    const deserializeBefore = sim.deserializeCalls;
    runtime.handleMessage({ type: 'seek', sessionId: 1, targetTick: 70, pause: true });
    expect(sim.deserializeCalls).toBe(deserializeBefore);
    expect(runtime.getTelemetry().tick).toBe(70);
    expect(runtime.getTelemetry().lastSeekTicks).toBe(20);
    expect(allFrames[allFrames.length - 1]?.hashes).toEqual(framesByTick.get(70)?.hashes);
  });
});
