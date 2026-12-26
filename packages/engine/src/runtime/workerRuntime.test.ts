import { describe, expect, it } from 'vitest';
import {
  FNV1A_OFFSET_BASIS,
  createStateDigest,
  fnv1aI32,
  fnv1aU32,
} from '../sim/hash.ts';
import {
  DEFAULT_TICK_MS,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/types.ts';
import { DirectSimHost } from './directSimHost.ts';
import { startAsyncSimWorker, startSimWorker } from './startSimWorker.ts';
import type { DedicatedWorkerScopeLike } from './startSimWorker.ts';
import { WorkerHost } from './workerHost.ts';
import type { ViteHotLike, WorkerLike } from './workerHost.ts';
import { DEFAULT_MAX_TOTAL_SNAPSHOT_BYTES, WorkerRuntime } from './workerRuntime.ts';
import type {
  HostToWorkerMessage,
  RuntimeScheduler,
  RuntimeTimerHandle,
  WorkerToHostMessage,
  WorkerTransport,
} from './workerRuntime.ts';

interface TestConfig extends BaseSimConfig {
  readonly width: number;
  readonly height: number;
  readonly maxUnits: number;
  readonly presetId: number;
  readonly stride: number;
}

interface TestCommand extends BaseSimCommand {
  readonly delta: number;
}

interface TestWorldDelta {
  readonly worldVersion: number;
  readonly terrainVersion: number;
  readonly terrainLoaded: boolean;
  readonly wallCount: number;
}

const CMD_ADD_VALUE = 1 as const;
const CMD_PLACE_WALL = 2 as const;

class DeterministicMockSim implements SimModule<TestConfig, TestCommand, TestWorldDelta> {
  public readonly simVersion = '0.1.0-test';
  public packCalls = 0;
  public initCalls = 0;
  public stepCalls = 0;
  public serializeCalls = 0;
  public deserializeCalls = 0;

  private seed = 0;
  private tick = 0;
  private branchId = 0;
  private accumulator = 0;
  private wallCount = 0;
  private worldVersion = 1;
  private terrainVersion = 1;
  private activeUnits = 0;
  private maxUnits = 1;
  private stride = 1;

  public init(seed: number, config: TestConfig): void {
    this.initCalls++;
    this.seed = seed >>> 0;
    this.tick = 0;
    this.branchId = 0;
    this.accumulator = (seed & 0xff) | 0;
    this.wallCount = 0;
    this.worldVersion = 1;
    this.terrainVersion = ((this.terrainVersion + 1) >>> 0) || 1;
    this.maxUnits = Math.max(1, config.maxUnits);
    this.activeUnits = Math.min(config.maxUnits, 4);
    this.stride = config.stride;
  }

  public getRenderBufferByteLength(): number {
    return this.maxUnits * UNIT_STRIDE_BYTES;
  }

  public getTick(): number {
    return this.tick;
  }

  public getBranchId(): number {
    return this.branchId;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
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

  public hash(): StateDigest {
    const units = fnv1aI32(fnv1aU32(FNV1A_OFFSET_BASIS, this.tick), this.accumulator);
    const buildings = fnv1aI32(fnv1aU32(FNV1A_OFFSET_BASIS, this.worldVersion), this.wallCount);
    const economy = fnv1aI32(FNV1A_OFFSET_BASIS, this.activeUnits);
    const rng = fnv1aU32(FNV1A_OFFSET_BASIS, this.seed);
    const flow = fnv1aI32(FNV1A_OFFSET_BASIS, this.stride);
    return createStateDigest(units, buildings, economy, rng, flow);
  }

  public serialize(): Uint8Array {
    this.serializeCalls++;
    const out = new Uint8Array(36);
    const view = new DataView(out.buffer);
    view.setUint32(0, this.seed, true);
    view.setUint32(4, this.tick, true);
    view.setInt32(8, this.accumulator, true);
    view.setInt32(12, this.wallCount, true);
    view.setUint32(16, this.worldVersion, true);
    view.setUint32(20, this.activeUnits, true);
    view.setInt32(24, this.stride, true);
    view.setUint32(28, this.terrainVersion, true);
    view.setUint32(32, this.branchId, true);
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
    this.maxUnits = Math.max(this.maxUnits, this.activeUnits);
    this.stride = view.getInt32(24, true);
    this.terrainVersion = view.getUint32(28, true);
    this.branchId = view.getUint32(32, true);
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
    lastTerrainVersion?: number,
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

    const worldDirty = lastWorldVersion !== this.worldVersion;
    const terrainDirty =
      lastTerrainVersion !== undefined
        ? lastTerrainVersion !== this.terrainVersion
        : worldDirty;
    const worldDelta: TestWorldDelta | null =
      worldDirty || terrainDirty
        ? {
            worldVersion: this.worldVersion,
            terrainVersion: this.terrainVersion,
            terrainLoaded: terrainDirty,
            wallCount: this.wallCount,
          }
        : null;

    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: this.activeUnits,
      worldVersion: this.worldVersion,
      terrainVersion: this.terrainVersion,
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
  public hostToWorkerTransfers: ArrayBuffer[][] = [];
  public workerToHostTransfers: ArrayBuffer[][] = [];
  public onmessage:
    | ((event: {
        readonly data: WorkerToHostMessage<TestWorldDelta, undefined, TestCommand>;
      }) => void)
    | null = null;
  public onerror: ((event: { readonly message?: string }) => void) | null = null;
  private readonly runtime: WorkerRuntime<TestConfig, TestCommand, TestWorldDelta>;

  public constructor(
    sim: DeterministicMockSim,
    scheduler: FakeScheduler,
    snapshotIntervalTicks = 20,
    maxSnapshots = 128,
  ) {
    const transport: WorkerTransport<TestWorldDelta, undefined, TestCommand> = {
      postMessage: (message, transfer) => {
        if (this.terminated) return;
        if (transfer !== undefined && transfer.length > 0) {
          this.workerToHostTransfers.push(transfer.slice());
        }
        this.onmessage?.({ data: message });
      },
    };
    this.runtime = new WorkerRuntime(sim, transport, {
      scheduler,
      snapshotIntervalTicks,
      maxSnapshots,
    });
  }

  public postMessage(
    message: HostToWorkerMessage<TestConfig, TestCommand>,
    transfer?: ArrayBuffer[],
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
    scheduler.advanceBy(40 * DEFAULT_TICK_MS);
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

    scheduler.advanceBy(200 * DEFAULT_TICK_MS);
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

    scheduler.advanceBy(120 * DEFAULT_TICK_MS);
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

    scheduler.advanceBy(40 * DEFAULT_TICK_MS);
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
    scheduler.advanceBy(60 * DEFAULT_TICK_MS);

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
    scheduler.advanceBy(60 * DEFAULT_TICK_MS);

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
    scheduler.advanceBy(100 * DEFAULT_TICK_MS);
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

describe('WorkerRuntime & WorkerHost Wave 3.0 remote snapshot sync, guards, and exportState', () => {
  it('hydrates late-join peer via initFromSnapshot + 1-pack catchupTicks, pins minReplayableTick against ring eviction, and matches tick-0 oracle', () => {
    const cfg = createConfig(8);
    const seed = 9901;

    // Build authoritative peer snapshot at tick 120 + catch-up commands through tick 165
    const authoritySim = new DeterministicMockSim();
    authoritySim.init(seed, cfg);
    authoritySim.setBranchId(3);
    for (let t = 1; t <= 120; t++) {
      const cmds: TestCommand[] = [];
      if (t === 35) cmds.push(createCmd(35, CMD_ADD_VALUE, 77));
      if (t === 90) cmds.push(createCmd(90, CMD_PLACE_WALL, 6));
      authoritySim.step(t, cmds);
    }
    const snap120Bytes = authoritySim.serialize();
    const snap120Root = authoritySim.hash().root;

    for (let t = 121; t <= 165; t++) {
      const cmds: TestCommand[] = [];
      if (t === 130) cmds.push(createCmd(130, CMD_ADD_VALUE, 45));
      if (t === 155) cmds.push(createCmd(155, CMD_PLACE_WALL, 2));
      authoritySim.step(t, cmds);
    }
    const expectedAt165 = authoritySim.hash();

    // Late-join peer with small ring (maxSnapshots = 2, interval = 15) to exercise floor pinning
    const peerSim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const worker = new PairedInMemoryWorker(peerSim, scheduler, 15, 2);
    const frames: Array<PackedFrameMeta<TestWorldDelta>> = [];
    const errors: string[] = [];

    const host = new WorkerHost(worker, {
      now: () => scheduler.now(),
      onFrame(frame) {
        frames.push(frame.meta);
      },
      onError(msg) {
        errors.push(msg);
      },
    });

    // First run a normal local session so terrainVersion/worldVersion caches were populated
    host.init(111, cfg, { clockMode: 'local', paused: true });
    expect(frames.length).toBe(1);
    expect(peerSim.initCalls).toBe(1);

    const packBeforeHydrate = peerSim.packCalls;
    const initCallsBeforeHydrate = peerSim.initCalls;
    host.initFromSnapshot(seed, cfg, {
      snapshotTick: 120,
      snapshot: snap120Bytes,
      expectedRootHash: snap120Root,
      branchId: 3,
      catchupTicks: [
        { tick: 130, commands: [createCmd(130, CMD_ADD_VALUE, 45)] },
        { tick: 155, commands: [createCmd(155, CMD_PLACE_WALL, 2)] },
        { tick: 165, commands: [] },
      ],
      clockMode: 'remote',
    });

    expect(errors).toEqual([]);
    // Must fast-forward 121..165 headlessly and emit EXACTLY 1 frame with full terrain + world delta!
    expect(peerSim.packCalls - packBeforeHydrate).toBe(1);
    expect(peerSim.initCalls).toBe(initCallsBeforeHydrate);
    expect(scheduler.activeTimerCount()).toBe(0);

    const hydratedFrame = frames[frames.length - 1];
    expect(hydratedFrame?.tick).toBe(165);
    expect(hydratedFrame?.branchId).toBe(3);
    expect(hydratedFrame?.hashes).toEqual(expectedAt165);
    expect(hydratedFrame?.worldDelta).not.toBeNull();
    expect(hydratedFrame?.worldDelta?.terrainLoaded).toBe(true);
    expect(hydratedFrame?.worldDelta?.wallCount).toBe(8);

    const tel = host.getTelemetry();
    expect(tel?.minReplayableTick).toBe(120);
    expect(tel?.maxRecordedTick).toBe(165);
    expect(tel?.branchId).toBe(3);
    expect(tel?.lastSeekTicks).toBe(45);

    // Seeking below minReplayableTick (e.g. tick 10) clamps safely to 120 and NEVER calls sim.init()
    host.seek(10, true);
    expect(peerSim.initCalls).toBe(initCallsBeforeHydrate);
    expect(host.getTelemetry()?.tick).toBe(120);
    expect(frames[frames.length - 1]?.hashes.root).toBe(snap120Root);
  });

  it('rejects tampered expectedRootHash in initFromSnapshot loudly without emitting frames or staying active', () => {
    const cfg = createConfig(8);
    const srcSim = new DeterministicMockSim();
    srcSim.init(5050, cfg);
    srcSim.step(1, [createCmd(1, CMD_PLACE_WALL, 3)]);
    const snapBytes = srcSim.serialize();
    const validRoot = srcSim.hash().root;

    const peerSim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const worker = new PairedInMemoryWorker(peerSim, scheduler);
    const frames: Array<PackedFrameMeta<TestWorldDelta>> = [];
    const errors: string[] = [];

    const host = new WorkerHost(worker, {
      now: () => scheduler.now(),
      onFrame(frame) {
        frames.push(frame.meta);
      },
      onError(msg) {
        errors.push(msg);
      },
    });

    // Establish session 1 first, then fail session 2 hydration with tampered hash
    host.init(1, cfg, { clockMode: 'local', paused: true });
    expect(frames.length).toBe(1);

    host.initFromSnapshot(5050, cfg, {
      snapshotTick: 1,
      snapshot: snapBytes,
      expectedRootHash: (validRoot ^ 0xdeadbeef) >>> 0,
      branchId: 1,
    });

    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/hash mismatch/i);
    expect(frames.length).toBe(1);

    // Remote ticks sent to failed session 2 must be ignored cleanly
    host.pushRemoteTick(1, 2, []);
    expect(frames.length).toBe(1);
  });

  it('blocks local enqueue, enqueueBatch, and branch loudly in remote mode while supporting pushRemoteBranch and zero-copy exportState', async () => {
    const cfg = createConfig(8);
    const peerSim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const worker = new PairedInMemoryWorker(peerSim, scheduler, 20);
    const errors: string[] = [];

    const host = new WorkerHost(worker, {
      now: () => scheduler.now(),
      onError(msg) {
        errors.push(msg);
      },
    });

    host.init(8080, cfg, { clockMode: 'remote', paused: false });
    host.pushRemoteCatchup(0, [
      { tick: 10, commands: [createCmd(10, CMD_ADD_VALUE, 30)] },
      { tick: 30, commands: [createCmd(30, CMD_PLACE_WALL, 5)] },
      { tick: 40, commands: [] },
    ]);
    expect(host.getTelemetry()?.tick).toBe(40);
    expect(errors).toEqual([]);

    // Local mutation calls in remote mode must fail loudly without mutating tick or branchId
    host.enqueue(createCmd(41, CMD_PLACE_WALL, 1));
    host.enqueueBatch([createCmd(41, CMD_ADD_VALUE, 99)]);
    host.branch(20, false);
    host.stepOnce();

    expect(errors.length).toBe(4);
    expect(errors[0]).toMatch(/remote/i);
    expect(errors[1]).toMatch(/remote/i);
    expect(errors[2]).toMatch(/remote/i);
    expect(errors[3]).toMatch(/remote/i);
    expect(host.getTelemetry()?.tick).toBe(40);
    expect(host.getTelemetry()?.maxRecordedTick).toBe(40);
    expect(host.getTelemetry()?.branchId).toBe(0);

    // Scrubbing backward in remote mode (40 -> 12) and then receiving overlapping remoteCatchup
    // must NOT duplicate already-recorded commands in (12, 40] and must fast-restore via snapshots
    host.seek(12, true);
    expect(host.getTelemetry()?.tick).toBe(12);
    expect(host.getTelemetry()?.maxRecordedTick).toBe(40);
    const deserializeBeforeResume = peerSim.deserializeCalls;
    host.pushRemoteCatchup(0, [
      { tick: 30, commands: [createCmd(30, CMD_PLACE_WALL, 5)] },
      { tick: 42, commands: [createCmd(42, CMD_ADD_VALUE, 11)] },
    ]);
    expect(peerSim.deserializeCalls).toBeGreaterThan(deserializeBeforeResume);
    expect(host.getTelemetry()?.tick).toBe(42);
    expect(host.getTelemetry()?.maxRecordedTick).toBe(42);
    expect(host.getFrontFrame()?.meta.worldDelta?.wallCount).toBe(5);

    // Server-authoritative pushRemoteBranch rewinds to tick 25 with branchId=4 in 1 pack
    const packBeforeBranch = peerSim.packCalls;
    host.pushRemoteBranch(4, 25);
    expect(peerSim.packCalls - packBeforeBranch).toBe(1);
    expect(host.getTelemetry()?.tick).toBe(25);
    expect(host.getTelemetry()?.maxRecordedTick).toBe(25);
    expect(host.getTelemetry()?.branchId).toBe(4);

    // Stale/duplicate remoteBranch (branchId <= 4) is silently ignored
    host.pushRemoteBranch(4, 15);
    host.pushRemoteBranch(2, 15);
    expect(host.getTelemetry()?.tick).toBe(25);
    expect(host.getTelemetry()?.branchId).toBe(4);

    // Advance on branch 4 and export zero-copy state + commands
    host.pushRemoteTick(4, 28, [createCmd(28, CMD_PLACE_WALL, 7)]);
    const transfersBeforeExport = worker.workerToHostTransfers.length;
    const exported = await host.exportState({ includeCommands: true });

    expect(exported.tick).toBe(28);
    expect(exported.branchId).toBe(4);
    expect(exported.minReplayableTick).toBe(0);
    expect(exported.maxRecordedTick).toBe(28);
    expect(exported.commands?.map((c) => c.tick)).toEqual([10, 28]);

    // Verify snapshot ArrayBuffer was transferred zero-copy from Worker to Host
    const latestTransfer =
      worker.workerToHostTransfers[worker.workerToHostTransfers.length - 1];
    expect(worker.workerToHostTransfers.length).toBeGreaterThan(transfersBeforeExport);
    expect(latestTransfer?.[0]).toBe(exported.snapshot.buffer);

    // Verify exported snapshot matches clean tick-0 oracle replay
    const restored = new DeterministicMockSim();
    restored.deserialize(exported.snapshot);
    expect(restored.getBranchId()).toBe(4);
    expect(restored.hash()).toEqual(exported.hashes);

    const oracle = new DeterministicMockSim();
    oracle.init(8080, cfg);
    for (let t = 1; t <= 28; t++) {
      const cmds: TestCommand[] = [];
      if (t === 10) cmds.push(createCmd(10, CMD_ADD_VALUE, 30));
      if (t === 28) cmds.push(createCmd(28, CMD_PLACE_WALL, 7));
      oracle.step(t, cmds);
    }
    expect(exported.hashes).toEqual(oracle.hash());
  });

  it('tags frameKind across init/live/seek/branch/catchup and fires onLiveTick strictly on live ticks', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const worker = new PairedInMemoryWorker(sim, scheduler, 10);

    const frameEvents: Array<{ readonly tick: number; readonly kind: string }> = [];
    const liveTicks: number[] = [];

    const host = new WorkerHost(worker, {
      now: () => scheduler.now(),
      onFrame(frame, _telemetry, frameKind) {
        frameEvents.push({ tick: frame.meta.tick, kind: frameKind });
      },
      onLiveTick(frame) {
        liveTicks.push(frame.meta.tick);
      },
    });

    // Init emits 'seek' (silent for onLiveTick)
    host.init(42, createConfig(8), { clockMode: 'local', paused: true });
    expect(frameEvents).toEqual([{ tick: 0, kind: 'seek' }]);
    expect(liveTicks).toEqual([]);
    expect(host.getLastFrameKind()).toBe('seek');

    // stepOnce emits 'live'
    host.stepOnce();
    expect(frameEvents[frameEvents.length - 1]).toEqual({ tick: 1, kind: 'live' });
    expect(liveTicks).toEqual([1]);

    // Local loop forward ticks emit 'live'
    host.setPaused(false);
    scheduler.advanceBy(3 * DEFAULT_TICK_MS);
    expect(liveTicks).toEqual([1, 2, 3, 4]);
    expect(host.getLastFrameKind()).toBe('live');

    // Seek backward emits 'seek' (no onLiveTick)
    host.seek(2, true);
    expect(frameEvents[frameEvents.length - 1]).toEqual({ tick: 2, kind: 'seek' });
    expect(liveTicks).toEqual([1, 2, 3, 4]);
    expect(host.getLastFrameKind()).toBe('seek');

    // Branch emits 'seek' (no onLiveTick)
    host.branch(1, true);
    expect(frameEvents[frameEvents.length - 1]).toEqual({ tick: 1, kind: 'seek' });
    expect(liveTicks).toEqual([1, 2, 3, 4]);

    // Remote clock: catchup emits 'catchup' (silent), single remoteTick emits 'live'
    const remoteCfg = createConfig(8);
    host.init(99, remoteCfg, { clockMode: 'remote', paused: false });
    expect(host.getLastFrameKind()).toBe('seek');
    const liveBeforeRemote = liveTicks.length;

    host.pushRemoteCatchup(0, [
      { tick: 5, commands: [] },
      { tick: 10, commands: [] },
    ]);
    expect(host.getLastFrameKind()).toBe('catchup');
    expect(liveTicks.length).toBe(liveBeforeRemote);

    host.pushRemoteTick(0, 11, []);
    expect(host.getLastFrameKind()).toBe('live');
    expect(liveTicks[liveTicks.length - 1]).toBe(11);

    // initFromSnapshot emits 'catchup' (silent for onLiveTick)
    const snapSim = new DeterministicMockSim();
    snapSim.init(99, remoteCfg);
    for (let t = 1; t <= 11; t++) snapSim.step(t, []);
    host.initFromSnapshot(99, remoteCfg, {
      snapshotTick: 11,
      snapshot: snapSim.serialize(),
      expectedRootHash: snapSim.hash().root,
      catchupTicks: [{ tick: 12, commands: [] }],
    });
    expect(host.getLastFrameKind()).toBe('catchup');
    expect(liveTicks[liveTicks.length - 1]).toBe(11);
  });

  it('scales default snapshotIntervalTicks by tickHz (60 Hz -> 120 ticks) and enforces maxTotalSnapshotBytes', () => {
    const sim = new DeterministicMockSim();
    const probeSim = new DeterministicMockSim();
    probeSim.init(7, { ...createConfig(8), tickHz: 60 });
    const singleSnapBytes = probeSim.serialize().byteLength;

    const scheduler = new FakeScheduler();
    const runtime = new WorkerRuntime(
      sim,
      {
        postMessage(message) {
          if (message.type === 'frame') {
            runtime.handleMessage({
              type: 'recycle',
              sessionId: message.sessionId,
              buf: message.unitBuf,
            });
          }
        },
      },
      { scheduler, maxTotalSnapshotBytes: singleSnapBytes + 4 },
    );

    // Initialize at 60 Hz without explicit snapshotIntervalTicks -> saves every 120 ticks (~2 s)
    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 7,
      config: { ...createConfig(8), tickHz: 60 },
      clockMode: 'local',
      paused: false,
    });

    // Advance ~100 ticks (< 120): must still only have the pinned tick-0 floor snapshot
    for (let i = 0; i < 100; i++) {
      scheduler.advanceBy(17);
    }
    expect(runtime.getTelemetry().tick).toBeGreaterThanOrEqual(80);
    expect(runtime.getTelemetry().tick).toBeLessThan(120);
    expect(runtime.getTelemetry().snapshotCount).toBe(1);

    // Advance past ticks 120 and 240: byte budget fits 1 ring snapshot + pinned floor = 2
    for (let i = 0; i < 160; i++) {
      scheduler.advanceBy(17);
    }
    expect(runtime.getTelemetry().tick).toBeGreaterThanOrEqual(240);
    expect(runtime.getTelemetry().snapshotCount).toBe(2);
  });

  it('holds ConfirmedTickEvent and telemetry.confirmedTick on unconfirmed remote ticks until canonical WS confirmation arrives', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const confirmedEvents: number[] = [];
    let runtimeRef: WorkerRuntime<TestConfig, TestCommand, TestWorldDelta> | null = null;
    let onMsg:
      | ((event: {
          readonly data: WorkerToHostMessage<TestWorldDelta, undefined, TestCommand>;
        }) => void)
      | null = null;
    const worker: WorkerLike<TestConfig, TestCommand, TestWorldDelta> = {
      get onmessage() {
        return onMsg;
      },
      set onmessage(fn) {
        onMsg = fn;
      },
      onerror: null,
      postMessage(msg) {
        runtimeRef?.handleMessage(msg);
      },
      terminate() {},
    };
    runtimeRef = new WorkerRuntime(
      sim,
      {
        postMessage(message) {
          onMsg?.({ data: message });
        },
      },
      { scheduler },
    );

    const host = new WorkerHost(worker, {
      onConfirmedTick: (ev) => confirmedEvents.push(ev.tick),
    });
    host.init(42, createConfig(8), { clockMode: 'remote', paused: false });

    // Unverified P2P gossip tick 1 steps rendered frame, but MUST NOT advance confirmedTick or emit onConfirmedTick
    host.pushRemoteTick(0, 1, [createCmd(1, CMD_ADD_VALUE, 5)], { confirmed: false });
    expect(host.getFrontFrame()?.meta.tick).toBe(1);
    expect(host.getConfirmedTick()).toBe(0);
    expect(host.getTelemetry()?.confirmedTick).toBe(0);
    expect(confirmedEvents).toEqual([]);

    // Canonical WS confirmation for tick 1 advances confirmedTick and flushes ConfirmedTickEvent
    host.pushRemoteTick(0, 1, [createCmd(1, CMD_ADD_VALUE, 5)], { confirmed: true });
    expect(host.getConfirmedTick()).toBe(1);
    expect(host.getTelemetry()?.confirmedTick).toBe(1);
    expect(confirmedEvents).toEqual([1]);

    host.dispose();
  });

  it('SimHostCore.processConfirmedEvents skips pushing stale events into confirmedEventsQueue after session reset or dispose', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    let reinitTriggered = false;
    const host = new DirectSimHost(sim, {
      scheduler,
      onFrame: (_frame, tel) => {
        if (!reinitTriggered && tel.tick >= 1) {
          reinitTriggered = true;
          // Start a fresh session mid-callback before processConfirmedEvents runs
          host.init(99, createConfig(8), { clockMode: 'remote', paused: false });
        }
      },
    });
    host.init(42, createConfig(8), { clockMode: 'remote', paused: false });
    host.drainConfirmedEvents();

    // Push tick 1 on session 1: onFrame resets to session 2, so session 1's confirmed event MUST NOT enter session 2's queue!
    host.pushRemoteTick(0, 1, [createCmd(1, CMD_ADD_VALUE, 5)], { confirmed: true });
    expect(reinitTriggered).toBe(true);
    expect(host.drainConfirmedEvents()).toEqual([]);

    // Now dispose inside onConfirmedTick on the first of 2 batched events ->
    // dispose() clears the queue, and the guard must prevent event 2 from being pushed after dispose.
    const seenTicks2: number[] = [];
    const workerMsgBox: {
      handler:
        | ((ev: {
            readonly data: WorkerToHostMessage<TestWorldDelta, undefined, TestCommand>;
          }) => void)
        | null;
    } = { handler: null };
    const fakeWorker: WorkerLike<TestConfig, TestCommand, TestWorldDelta> = {
      get onmessage() {
        return workerMsgBox.handler;
      },
      set onmessage(fn) {
        workerMsgBox.handler = fn;
      },
      onerror: null,
      postMessage() {},
      terminate() {},
    };
    const host2 = new WorkerHost(fakeWorker, {
      onConfirmedTick: (ev) => {
        seenTicks2.push(ev.tick);
        host2.dispose();
      },
    });
    const sess2 = host2.init(42, createConfig(8), { clockMode: 'remote', paused: false });
    const dummyHashes = createStateDigest(1, 2, 3, 4, 5);
    workerMsgBox.handler?.({
      data: {
        type: 'frame',
        sessionId: sess2,
        frameKind: 'live',
        unitBuf: new ArrayBuffer(0),
        meta: {
          tick: 2,
          branchId: 0,
          activeUnits: 0,
          worldVersion: 1,
          worldDelta: {
            worldVersion: 1,
            terrainVersion: 1,
            terrainLoaded: true,
            wallCount: 0,
          },
          hashes: dummyHashes,
        },
        telemetry: {
          sessionId: sess2,
          tick: 2,
          confirmedTick: 2,
          branchId: 0,
          minReplayableTick: 0,
          maxRecordedTick: 2,
          paused: false,
          clockMode: 'remote',
          activeUnits: 0,
          simMs: 0,
          simEmaMs: 0,
          snapshotCount: 1,
          freeBufferCount: 0,
          droppedFrameCount: 0,
          lastSeekTicks: 0,
          lastSeekMs: 0,
        },
        confirmedEvents: [
          { sessionId: sess2, branchId: 0, tick: 1, hashes: dummyHashes },
          { sessionId: sess2, branchId: 0, tick: 2, hashes: dummyHashes },
        ],
      },
    });
    expect(seenTicks2).toEqual([1]);
    expect(host2.drainConfirmedEvents()).toEqual([]);

    host.dispose();
  });

  it('WorkerRuntime historical exportState restores sim state on throw, slices default export buffer, and invalidates both world and terrain packed versions', () => {
    const sim = new DeterministicMockSim();
    const scheduler = new FakeScheduler();
    const reusableSnap = new Uint8Array(sim.serialize().byteLength);
    let throwOnReplayTick: number | null = null;
    const seenPackArgs: { lastWorld: number; lastTerrain: number }[] = [];

    const wrappedSim: SimModule<TestConfig, TestCommand, TestWorldDelta> = {
      simVersion: sim.simVersion,
      init: (seed, cfg) => sim.init(seed, cfg),
      setBranchId: (b) => sim.setBranchId(b),
      step: (tick, cmds) => {
        if (throwOnReplayTick !== null && tick === throwOnReplayTick) {
          throw new Error(`injected replay boom at tick ${tick}`);
        }
        sim.step(tick, cmds);
      },
      hash: () => sim.hash(),
      serialize: () => {
        const bytes = sim.serialize();
        reusableSnap.set(bytes);
        return reusableSnap;
      },
      deserialize: (bytes) => sim.deserialize(bytes),
      getTick: () => sim.getTick(),
      getRenderBufferByteLength: () => sim.getRenderBufferByteLength(),
      packRenderFrame: (buf, lastWorld, lastTerrain) => {
        seenPackArgs.push({
          lastWorld: lastWorld ?? -99,
          lastTerrain: lastTerrain ?? -99,
        });
        return sim.packRenderFrame(buf, lastWorld, lastTerrain);
      },
    };

    const messages: WorkerToHostMessage<TestWorldDelta, undefined, TestCommand>[] = [];
    const runtime = new WorkerRuntime(
      wrappedSim,
      {
        postMessage(message) {
          messages.push(message);
          if (message.type === 'frame') {
            runtime.handleMessage({
              type: 'recycle',
              sessionId: message.sessionId,
              buf: message.unitBuf,
            });
          }
        },
      },
      { scheduler, snapshotIntervalTicks: 10 },
    );

    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 123,
      config: createConfig(8),
      clockMode: 'local',
      paused: true,
    });
    for (let i = 0; i < 5; i += 1) {
      runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });
    }
    expect(sim.getTick()).toBe(5);
    const hashAtTick5 = sim.hash();

    // 1. Default exportState MUST return a sliced owned buffer (never sim's reusable scratch buffer)
    messages.length = 0;
    runtime.handleMessage({
      type: 'exportState',
      sessionId: 1,
      requestId: 10,
      includeCommands: false,
    });
    const expMsg = messages.find((m) => m.type === 'exportedState');
    expect(expMsg).toBeDefined();
    if (expMsg?.type === 'exportedState') {
      expect(expMsg.snapshot.buffer).not.toBe(reusableSnap.buffer);
    }

    // 2. Historical exportState throwing mid-replay MUST restore sim state & currentTick in finally
    throwOnReplayTick = 3;
    messages.length = 0;
    runtime.handleMessage({
      type: 'exportState',
      sessionId: 1,
      requestId: 11,
      includeCommands: false,
      targetTick: 4,
    });
    throwOnReplayTick = null;
    expect(messages.some((m) => m.type === 'error')).toBe(true);
    expect(sim.getTick()).toBe(5);
    expect(sim.hash()).toEqual(hashAtTick5);
    expect(runtime.getTelemetry().tick).toBe(5);

    // 3. handleSeek, forkIfPreviewing, and executeBranchRewind MUST reset BOTH worldVersion and terrainVersion to -1
    seenPackArgs.length = 0;
    runtime.handleMessage({ type: 'seek', sessionId: 1, targetTick: 2, pause: true });
    expect(seenPackArgs[seenPackArgs.length - 1]).toEqual({
      lastWorld: -1,
      lastTerrain: -1,
    });

    // Enqueue while previewing at tick 2 (< maxRecordedTick 5) -> triggers forkIfPreviewing()
    seenPackArgs.length = 0;
    runtime.handleMessage({
      type: 'enqueue',
      sessionId: 1,
      command: createCmd(1, CMD_ADD_VALUE, 1),
    });
    runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });
    expect(seenPackArgs[seenPackArgs.length - 1]).toEqual({
      lastWorld: -1,
      lastTerrain: -1,
    });

    // Explicit branch rewind -> triggers executeBranchRewind()
    seenPackArgs.length = 0;
    runtime.handleMessage({ type: 'branch', sessionId: 1, targetTick: 1, pause: true });
    expect(seenPackArgs[seenPackArgs.length - 1]).toEqual({
      lastWorld: -1,
      lastTerrain: -1,
    });

    runtime.dispose();
  });

  it('startSimWorker detaches its message listener on direct dispose() and on dispose message', () => {
    const createScope = () => {
      const listeners = new Set<
        (event: { readonly data: HostToWorkerMessage<TestConfig, TestCommand> }) => void
      >();
      let removedCount = 0;
      const scope: DedicatedWorkerScopeLike<TestConfig, TestCommand, TestWorldDelta> = {
        postMessage() {},
        addEventListener(_type, listener) {
          listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          if (listeners.delete(listener)) {
            removedCount += 1;
          }
        },
      };
      return { scope, listeners, getRemovedCount: () => removedCount };
    };

    // 1. Direct runtime.dispose() detaches listener once
    const s1 = createScope();
    const rt1 = startSimWorker(new DeterministicMockSim(), { scheduler: new FakeScheduler() }, s1.scope);
    expect(s1.listeners.size).toBe(1);
    rt1.dispose();
    rt1.dispose();
    expect(s1.listeners.size).toBe(0);
    expect(s1.getRemovedCount()).toBe(1);

    // 2. Host-sent { type: 'dispose' } message also detaches listener
    const s2 = createScope();
    startSimWorker(new DeterministicMockSim(), { scheduler: new FakeScheduler() }, s2.scope);
    expect(s2.listeners.size).toBe(1);
    const [listener] = [...s2.listeners];
    listener?.({ data: { type: 'dispose' } });
    expect(s2.listeners.size).toBe(0);
    expect(s2.getRemovedCount()).toBe(1);
  });

  it('startAsyncSimWorker buffers early init/loadSnapshot/step messages in FIFO order until createSim() resolves', async () => {
    const createScope = () => {
      const listeners = new Set<
        (event: { readonly data: HostToWorkerMessage<TestConfig, TestCommand> }) => void
      >();
      const posted: WorkerToHostMessage<TestWorldDelta, undefined, TestCommand, never>[] = [];
      let removedCount = 0;
      const scope: DedicatedWorkerScopeLike<TestConfig, TestCommand, TestWorldDelta> = {
        postMessage(msg) {
          posted.push(msg);
        },
        addEventListener(_type, listener) {
          listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          if (listeners.delete(listener)) {
            removedCount += 1;
          }
        },
      };
      const send = (msg: HostToWorkerMessage<TestConfig, TestCommand>): void => {
        for (const fn of [...listeners]) {
          fn({ data: msg });
        }
      };
      return { scope, listeners, posted, send, getRemovedCount: () => removedCount };
    };

    // 1. Pre-ready FIFO buffering: init -> enqueue -> stepOnce -> stepOnce -> exportState
    const s1 = createScope();
    let resolveSim!: (sim: DeterministicMockSim) => void;
    const simPromise = new Promise<DeterministicMockSim>((resolve) => {
      resolveSim = resolve;
    });
    const handle1 = startAsyncSimWorker(
      () => simPromise,
      { scheduler: new FakeScheduler() },
      s1.scope,
    );
    expect(s1.listeners.size).toBe(1);

    const cfg = createConfig(8);
    s1.send({
      type: 'init',
      sessionId: 1,
      seed: 42,
      config: cfg,
      clockMode: 'local',
      paused: true,
    });
    s1.send({
      type: 'enqueue',
      sessionId: 1,
      command: { tick: 1, seq: 0, playerId: 1, kind: CMD_ADD_VALUE, delta: 7 },
    });
    s1.send({ type: 'stepOnce', sessionId: 1 });
    s1.send({ type: 'stepOnce', sessionId: 1 });
    expect(s1.posted).toHaveLength(0);

    resolveSim(new DeterministicMockSim());
    const rt1 = await handle1.ready;
    expect(rt1).not.toBeNull();
    expect(handle1.getError()).toBeNull();
    expect(rt1?.getTelemetry().tick).toBe(2);
    expect(s1.posted.filter((m) => m.type === 'frame').length).toBeGreaterThanOrEqual(2);

    // 2. Pre-ready loadSnapshot also replays cleanly in FIFO order
    const oracleSim = new DeterministicMockSim();
    oracleSim.init(99, cfg);
    oracleSim.step(1, []);
    oracleSim.step(2, []);
    const snapBytes = oracleSim.serialize();
    const snapHash = oracleSim.hash().root;

    const s2 = createScope();
    let resolveSim2!: (sim: DeterministicMockSim) => void;
    const handle2 = startAsyncSimWorker(
      () => new Promise<DeterministicMockSim>((resolve) => { resolveSim2 = resolve; }),
      { scheduler: new FakeScheduler() },
      s2.scope,
    );
    s2.send({
      type: 'loadSnapshot',
      sessionId: 1,
      seed: 99,
      config: cfg,
      snapshotTick: 2,
      snapshot: snapBytes,
      expectedRootHash: snapHash,
      clockMode: 'remote',
      paused: true,
    });
    s2.send({
      type: 'remoteTick',
      sessionId: 1,
      branchId: 0,
      tick: 3,
      commands: [{ tick: 3, seq: 0, playerId: 1, kind: CMD_ADD_VALUE, delta: 5 }],
    });
    resolveSim2(new DeterministicMockSim());
    const rt2 = await handle2.ready;
    expect(rt2?.getTelemetry().tick).toBe(3);

    // Dispose detaches listener cleanly once and clears handle.getRuntime()
    expect(handle1.getRuntime()).toBe(rt1);
    handle1.dispose();
    handle1.dispose();
    expect(handle1.getRuntime()).toBeNull();
    expect(s1.listeners.size).toBe(0);
    expect(s1.getRemovedCount()).toBe(1);

    expect(handle2.getRuntime()).toBe(rt2);
    s2.send({ type: 'dispose' });
    expect(handle2.getRuntime()).toBeNull();
    expect(s2.listeners.size).toBe(0);
    expect(s2.getRemovedCount()).toBe(1);
  });

  it('startAsyncSimWorker surfaces async/sync createSim() errors cleanly and handles dispose-before-ready', async () => {
    const createScope = () => {
      const listeners = new Set<
        (event: { readonly data: HostToWorkerMessage<TestConfig, TestCommand> }) => void
      >();
      const posted: WorkerToHostMessage<TestWorldDelta, undefined, TestCommand, never>[] = [];
      let removedCount = 0;
      const scope: DedicatedWorkerScopeLike<TestConfig, TestCommand, TestWorldDelta> = {
        postMessage(msg) {
          posted.push(msg);
        },
        addEventListener(_type, listener) {
          listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          if (listeners.delete(listener)) {
            removedCount += 1;
          }
        },
      };
      const send = (msg: HostToWorkerMessage<TestConfig, TestCommand>): void => {
        for (const fn of [...listeners]) {
          fn({ data: msg });
        }
      };
      return { scope, listeners, posted, send, getRemovedCount: () => removedCount };
    };

    // 1. Async rejection surfaces { type: 'error', sessionId: 0 } without unhandled rejection
    const sFail = createScope();
    let rejectSim!: (err: Error) => void;
    const handleFail = startAsyncSimWorker(
      () => new Promise<DeterministicMockSim>((_res, rej) => { rejectSim = rej; }),
      { scheduler: new FakeScheduler() },
      sFail.scope,
    );
    sFail.send({
      type: 'init',
      sessionId: 1,
      seed: 1,
      config: createConfig(4),
      clockMode: 'local',
      paused: true,
    });
    rejectSim(new Error('WASM instantiate failed'));
    const rtFail = await handleFail.ready;
    expect(rtFail).toBeNull();
    expect(handleFail.getError()).toContain('WASM instantiate failed');
    expect(sFail.posted).toEqual([
      {
        type: 'error',
        sessionId: 0,
        message: 'WASM instantiate failed',
      },
    ]);

    // Subsequent init after failed bootstrap also surfaces the init error instead of hanging
    sFail.send({
      type: 'init',
      sessionId: 2,
      seed: 1,
      config: createConfig(4),
      clockMode: 'local',
      paused: true,
    });
    expect(sFail.posted).toHaveLength(2);
    expect(sFail.posted[1]).toEqual({
      type: 'error',
      sessionId: 0,
      message: 'WASM instantiate failed',
    });
    sFail.send({ type: 'dispose' });
    expect(sFail.listeners.size).toBe(0);

    // 2. Synchronous throw in createSim() is also caught cleanly
    const sSync = createScope();
    const handleSync = startAsyncSimWorker(
      () => {
        throw new Error('sync bootstrap boom');
      },
      { scheduler: new FakeScheduler() },
      sSync.scope,
    );
    expect(await handleSync.ready).toBeNull();
    expect(handleSync.getError()).toContain('sync bootstrap boom');
    expect(sSync.posted[0]).toEqual({
      type: 'error',
      sessionId: 0,
      message: 'sync bootstrap boom',
    });
    handleSync.dispose();

    // 3. Disposing before createSim() resolves drops buffered messages and never emits frames
    const sCancel = createScope();
    let resolveLate!: (sim: DeterministicMockSim) => void;
    const handleCancel = startAsyncSimWorker(
      () => new Promise<DeterministicMockSim>((res) => { resolveLate = res; }),
      { scheduler: new FakeScheduler() },
      sCancel.scope,
    );
    sCancel.send({
      type: 'init',
      sessionId: 1,
      seed: 1,
      config: createConfig(4),
      clockMode: 'local',
      paused: true,
    });
    handleCancel.dispose();
    expect(sCancel.listeners.size).toBe(0);
    resolveLate(new DeterministicMockSim());
    expect(await handleCancel.ready).toBeNull();
    expect(handleCancel.getRuntime()).toBeNull();
    expect(sCancel.posted).toHaveLength(0);

    // 4. Synchronous throw during FIFO drain disposes runtime, clears getRuntime(), and routes later init to initError
    const drainListeners = new Set<
      (event: { readonly data: HostToWorkerMessage<TestConfig, TestCommand> }) => void
    >();
    const drainPosted: WorkerToHostMessage<TestWorldDelta, undefined, TestCommand, never>[] = [];
    const drainScope: DedicatedWorkerScopeLike<TestConfig, TestCommand, TestWorldDelta> = {
      postMessage(msg) {
        if (
          msg.type === 'frame' ||
          (msg.type === 'error' && msg.sessionId === 1)
        ) {
          throw new Error('drain postMessage boom');
        }
        drainPosted.push(msg);
      },
      addEventListener(_type, listener) {
        drainListeners.add(listener);
      },
      removeEventListener(_type, listener) {
        drainListeners.delete(listener);
      },
    };
    let resolveDrainSim!: (sim: DeterministicMockSim) => void;
    const handleDrainFail = startAsyncSimWorker(
      () => new Promise<DeterministicMockSim>((res) => { resolveDrainSim = res; }),
      { scheduler: new FakeScheduler() },
      drainScope,
    );
    for (const fn of [...drainListeners]) {
      fn({
        data: {
          type: 'init',
          sessionId: 1,
          seed: 1,
          config: createConfig(4),
          clockMode: 'local',
          paused: true,
        },
      });
    }
    resolveDrainSim(new DeterministicMockSim());
    expect(await handleDrainFail.ready).toBeNull();
    expect(handleDrainFail.getRuntime()).toBeNull();
    expect(handleDrainFail.getError()).toContain('drain postMessage boom');
    expect(drainPosted).toEqual([
      { type: 'error', sessionId: 0, message: 'drain postMessage boom' },
    ]);
    // Subsequent init MUST surface initError rather than dispatching to the dead runtime
    for (const fn of [...drainListeners]) {
      fn({
        data: {
          type: 'init',
          sessionId: 2,
          seed: 1,
          config: createConfig(4),
          clockMode: 'local',
          paused: true,
        },
      });
    }
    expect(drainPosted).toHaveLength(2);
    expect(drainPosted[1]).toEqual({
      type: 'error',
      sessionId: 0,
      message: 'drain postMessage boom',
    });
    handleDrainFail.dispose();
    expect(drainListeners.size).toBe(0);
  });

  it('defaults maxTotalSnapshotBytes to 16 MiB to cap large 2 MiB snapshots and exposes telemetry & opt-in budget warning', () => {
    expect(DEFAULT_MAX_TOTAL_SNAPSHOT_BYTES).toBe(16 * 1024 * 1024);

    const LARGE_SNAP_BYTES = 2 * 1024 * 1024;
    class LargeSnapshotSim implements SimModule<TestConfig, TestCommand, TestWorldDelta> {
      public readonly simVersion = '0.1.0-large';
      private tick = 0;
      private readonly blob = new Uint8Array(LARGE_SNAP_BYTES);

      public init(_seed: number, _config: TestConfig): void {
        this.tick = 0;
      }
      public step(tick: number, _commands: readonly TestCommand[]): void {
        this.tick = tick >>> 0;
      }
      public hash(): StateDigest {
        return createStateDigest(this.tick, LARGE_SNAP_BYTES, 0, 0, 0);
      }
      public serialize(): Uint8Array {
        return this.blob;
      }
      public deserialize(_bytes: Uint8Array): void {}
      public getRenderBufferByteLength(): number {
        return 0;
      }
      public packRenderFrame(): PackedFrameMeta<TestWorldDelta> {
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

    const warnings: Array<{ readonly code: string; readonly measured: number; readonly threshold: number }> = [];
    const runtime = new WorkerRuntime(
      new LargeSnapshotSim(),
      { postMessage() {} },
      {
        scheduler: new FakeScheduler(),
        snapshotIntervalTicks: 1,
        onBudgetWarning: (w) => {
          warnings.push({ code: w.code, measured: w.measured, threshold: w.threshold });
        },
      },
    );

    runtime.handleMessage({
      type: 'init',
      sessionId: 1,
      seed: 1,
      config: createConfig(4),
      clockMode: 'local',
      paused: true,
    });

    // Save 12 x 2 MiB ring snapshots (would be 26 MiB uncapped; default 16 MiB cap retains at most 8 ring + 1 floor = 18 MiB)
    for (let i = 0; i < 12; i += 1) {
      runtime.handleMessage({ type: 'stepOnce', sessionId: 1 });
    }

    const tel = runtime.getTelemetry();
    expect(tel.maxTotalSnapshotBytes).toBe(DEFAULT_MAX_TOTAL_SNAPSHOT_BYTES);
    expect(tel.snapshotCount).toBe(9);
    expect(tel.snapshotTotalBytes).toBe(9 * LARGE_SNAP_BYTES);
    expect(tel.snapshotByteEvictions).toBe(4);
    expect(warnings.some((w) => w.code === 'snapshot_ring_budget_evicted')).toBe(true);

    runtime.dispose();
  });
});
