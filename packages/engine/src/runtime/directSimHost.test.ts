import { describe, expect, it } from 'vitest';
import { LockstepClient } from '../net/lockstepClient.ts';
import type {
  LockstepClientAdapter,
  LockstepSimHost,
  RoomSocketConnection,
  RoomSocketHandlers,
} from '../net/index.ts';
import {
  LOCKSTEP_MATCH_ACTIVE,
  bytesToHex,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import {
  FNV1A_OFFSET_BASIS,
  createStateDigest,
  fnv1aI32,
  fnv1aU32,
} from '../sim/hash.ts';
import { BinaryReader, BinaryWriter, createCommandStreamCodec } from '../sim/replayCodec.ts';
import {
  DEFAULT_TICK_MS,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  DevBudgetWarning,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/types.ts';
import { DirectSimHost } from './directSimHost.ts';
import { PresentationDriver } from './presentationDriver.ts';
import { ManualTickClockPolicy } from './tickClockPolicy.ts';
import { WorkerHost } from './workerHost.ts';
import type { SimHost, ViteHotLike, WorkerLike } from './workerHost.ts';
import type {
  HostToWorkerMessage,
  WorkerToHostMessage,
} from './workerProtocol.ts';
import { WorkerRuntime } from './workerRuntime.ts';
import type { RuntimeScheduler, RuntimeTimerHandle } from './workerRuntime.ts';

interface GridConfig extends BaseSimConfig {
  readonly width: number;
  readonly height: number;
  readonly maxUnits: number;
  readonly zeroTransfer?: boolean;
}

interface GridCommand extends BaseSimCommand {
  readonly x: number;
  readonly y: number;
  readonly value: number;
}

interface GridWorldDelta {
  readonly worldVersion: number;
  readonly cellCount: number;
}

interface GridHud {
  readonly tick: number;
  readonly sum: number;
}

type GridQueryReq =
  | { readonly kind: 'cell'; readonly x: number; readonly y: number }
  | { readonly kind: 'sum' }
  | { readonly kind: 'fail'; readonly reason: string };

type GridQueryRes =
  | { readonly kind: 'cell'; readonly x: number; readonly y: number; readonly value: number }
  | { readonly kind: 'sum'; readonly tick: number; readonly sum: number };

const CMD_SET_CELL = 1 as const;

class QueryableGridSim
  implements
    SimModule<
      GridConfig,
      GridCommand,
      GridWorldDelta,
      GridHud,
      GridQueryReq,
      GridQueryRes
    >
{
  public readonly simVersion = '1.0.0-test';
  public queryCalls = 0;
  public packCalls = 0;

  private seed = 0;
  private tick = 0;
  private branchId = 0;
  private width = 4;
  private height = 4;
  private maxUnits = 2;
  private zeroTransfer = false;
  private worldVersion = 1;
  private cells = new Int32Array(16);

  public init(seed: number, config: GridConfig): void {
    this.seed = seed >>> 0;
    this.tick = 0;
    this.branchId = 0;
    this.width = config.width;
    this.height = config.height;
    this.maxUnits = config.maxUnits;
    this.zeroTransfer = config.zeroTransfer === true;
    this.worldVersion = 1;
    this.cells = new Int32Array(this.width * this.height);
    if (this.cells.length > 0) {
      this.cells[0] = (this.seed & 0xff) | 0;
    }
  }

  public getTick(): number {
    return this.tick;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public step(tick: number, commands: readonly GridCommand[]): void {
    this.tick = tick >>> 0;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined || cmd.kind !== CMD_SET_CELL) continue;
      if (cmd.x >= 0 && cmd.y >= 0 && cmd.x < this.width && cmd.y < this.height) {
        this.cells[cmd.y * this.width + cmd.x] = cmd.value | 0;
        this.worldVersion = (this.worldVersion + 1) >>> 0;
      }
    }
  }

  public hash(): StateDigest {
    let h0: number = FNV1A_OFFSET_BASIS;
    h0 = fnv1aU32(h0, this.seed);
    h0 = fnv1aU32(h0, this.tick);
    let h1: number = FNV1A_OFFSET_BASIS;
    h1 = fnv1aU32(h1, this.worldVersion);
    for (let i = 0; i < this.cells.length; i++) {
      h1 = fnv1aI32(h1, this.cells[i] ?? 0);
    }
    return createStateDigest(h0, h1, this.width, this.height, this.maxUnits);
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(28 + this.cells.length * 4);
    const view = new DataView(out.buffer);
    view.setUint32(0, this.seed, true);
    view.setUint32(4, this.tick, true);
    view.setUint32(8, this.branchId, true);
    view.setInt32(12, this.width, true);
    view.setInt32(16, this.height, true);
    view.setInt32(20, this.maxUnits, true);
    view.setUint32(24, this.worldVersion, true);
    for (let i = 0; i < this.cells.length; i++) {
      view.setInt32(28 + i * 4, this.cells[i] ?? 0, true);
    }
    return out;
  }

  public deserialize(bytes: Uint8Array): void {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.seed = view.getUint32(0, true);
    this.tick = view.getUint32(4, true);
    this.branchId = view.getUint32(8, true);
    this.width = view.getInt32(12, true);
    this.height = view.getInt32(16, true);
    this.maxUnits = view.getInt32(20, true);
    this.worldVersion = view.getUint32(24, true);
    this.cells = new Int32Array(this.width * this.height);
    for (let i = 0; i < this.cells.length; i++) {
      this.cells[i] = view.getInt32(28 + i * 4, true);
    }
  }

  public getRenderBufferByteLength(): number {
    return this.zeroTransfer ? 0 : this.maxUnits * UNIT_STRIDE_BYTES;
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
  ): PackedFrameMeta<GridWorldDelta, GridHud> {
    this.packCalls++;
    const activeUnits = this.zeroTransfer ? 0 : Math.min(this.maxUnits, 1);
    if (activeUnits > 0) {
      const view = new Int32Array(unitBuf, 0, activeUnits * UNIT_STRIDE_I32);
      view[0] = (this.tick - 1) * 1024;
      view[1] = 0;
      view[2] = this.tick * 1024;
      view[3] = 0;
      view[4] = 0;
      view[5] = 100 | (100 << 16);
    }
    let sum = 0;
    for (let i = 0; i < this.cells.length; i++) {
      sum = (sum + (this.cells[i] ?? 0)) | 0;
    }
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits,
      worldVersion: this.worldVersion,
      worldDelta:
        lastWorldVersion !== this.worldVersion
          ? { worldVersion: this.worldVersion, cellCount: this.cells.length }
          : null,
      hud: { tick: this.tick, sum },
      hashes: this.hash(),
    };
  }

  public query(request: GridQueryReq): GridQueryRes {
    this.queryCalls++;
    switch (request.kind) {
      case 'cell': {
        if (
          request.x < 0 ||
          request.y < 0 ||
          request.x >= this.width ||
          request.y >= this.height
        ) {
          throw new RangeError(`Cell out of bounds: (${request.x}, ${request.y})`);
        }
        return {
          kind: 'cell',
          x: request.x,
          y: request.y,
          value: this.cells[request.y * this.width + request.x] ?? 0,
        };
      }
      case 'sum': {
        let sum = 0;
        for (let i = 0; i < this.cells.length; i++) {
          sum = (sum + (this.cells[i] ?? 0)) | 0;
        }
        return { kind: 'sum', tick: this.tick, sum };
      }
      case 'fail':
        throw new Error(request.reason);
    }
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
    this.timers.set(id, {
      dueMs: this.currentTimeMs + Math.max(0, delayMs),
      cb: callback,
    });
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
      if (nextId === null) break;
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

/**
 * Controllable Worker harness that can defer worker->host delivery to test
 * concurrent in-flight queries, out-of-order replies, session superseding, and disposal.
 */
class ControllableQueryWorker
  implements
    WorkerLike<
      GridConfig,
      GridCommand,
      GridWorldDelta,
      GridHud,
      GridQueryReq,
      GridQueryRes
    >
{
  public terminated = false;
  public deferOutgoing = false;
  public readonly queuedOutgoing: Array<
    WorkerToHostMessage<GridWorldDelta, GridHud, GridCommand, GridQueryRes>
  > = [];
  public onmessage:
    | ((
        event: MessageEvent<
          WorkerToHostMessage<GridWorldDelta, GridHud, GridCommand, GridQueryRes>
        >,
      ) => void)
    | null = null;
  public onerror: ((event: ErrorEvent) => void) | null = null;
  private readonly runtime: WorkerRuntime<
    GridConfig,
    GridCommand,
    GridWorldDelta,
    GridHud,
    GridQueryReq,
    GridQueryRes
  >;

  public constructor(
    sim: SimModule<
      GridConfig,
      GridCommand,
      GridWorldDelta,
      GridHud,
      GridQueryReq,
      GridQueryRes
    >,
    scheduler: FakeScheduler,
  ) {
    this.runtime = new WorkerRuntime(
      sim,
      {
        postMessage: (message) => {
          if (this.terminated) return;
          if (this.deferOutgoing) {
            this.queuedOutgoing.push(message);
            return;
          }
          this.deliver(message);
        },
      },
      { scheduler, snapshotIntervalTicks: 10 },
    );
  }

  public postMessage(
    message: HostToWorkerMessage<GridConfig, GridCommand, GridQueryReq>,
  ): void {
    if (this.terminated) return;
    this.runtime.handleMessage(message);
  }

  public deliver(
    message: WorkerToHostMessage<GridWorldDelta, GridHud, GridCommand, GridQueryRes>,
  ): void {
    if (this.terminated) return;
    this.onmessage?.(new MessageEvent('message', { data: message }));
  }

  public flushOutgoing(reverse = false): void {
    const batch = this.queuedOutgoing.splice(0, this.queuedOutgoing.length);
    if (reverse) {
      batch.reverse();
    }
    for (let i = 0; i < batch.length; i++) {
      const msg = batch[i];
      if (msg !== undefined) {
        this.deliver(msg);
      }
    }
  }

  public emitWorkerError(message: string): void {
    const ev: ErrorEvent = Object.assign(new Event('error'), {
      message,
      filename: '',
      lineno: 0,
      colno: 0,
      error: null,
    });
    this.onerror?.(ev);
  }

  public terminate(): void {
    this.terminated = true;
    this.queuedOutgoing.length = 0;
    this.runtime.dispose();
  }
}

describe('WorkerHost.query() RPC & WorkerRuntime query isolation', () => {
  it('executes read-only typed queries without mutating sim hash, stepping ticks, or packing frames', async () => {
    const sim = new QueryableGridSim();
    const scheduler = new FakeScheduler();
    const worker = new ControllableQueryWorker(sim, scheduler);
    const errors: string[] = [];

    const host = new WorkerHost(worker, {
      now: () => scheduler.now(),
      onError(msg) {
        errors.push(msg);
      },
    });

    // Rejects cleanly before init
    await expect(host.query({ kind: 'sum' })).rejects.toThrow(/not been initialized/i);

    host.init(42, { width: 4, height: 4, maxUnits: 4 }, { paused: true });
    host.enqueue({ tick: 1, seq: 0, playerId: 1, kind: CMD_SET_CELL, x: 2, y: 1, value: 99 });
    host.stepOnce();

    const hashBefore = sim.hash();
    const packsBefore = sim.packCalls;
    const tickBefore = sim.getTick();

    const cellRes = await host.query({ kind: 'cell', x: 2, y: 1 });
    const sumRes = await host.query({ kind: 'sum' });

    expect(cellRes).toEqual({ kind: 'cell', x: 2, y: 1, value: 99 });
    expect(sumRes).toEqual({ kind: 'sum', tick: 1, sum: 42 + 99 });
    expect(sim.hash()).toEqual(hashBefore);
    expect(sim.packCalls).toBe(packsBefore);
    expect(sim.getTick()).toBe(tickBefore);
    expect(errors).toEqual([]);
  });

  it('correlates concurrent out-of-order queries by requestId and isolates query errors from session onError', async () => {
    const sim = new QueryableGridSim();
    const scheduler = new FakeScheduler();
    const worker = new ControllableQueryWorker(sim, scheduler);
    const errors: string[] = [];

    const host = new WorkerHost(worker, {
      now: () => scheduler.now(),
      onError(msg) {
        errors.push(msg);
      },
    });

    host.init(10, { width: 4, height: 4, maxUnits: 4 }, { paused: true });
    host.enqueue({ tick: 1, seq: 0, playerId: 1, kind: CMD_SET_CELL, x: 1, y: 2, value: 77 });
    host.stepOnce();

    worker.deferOutgoing = true;
    const pCell = host.query({ kind: 'cell', x: 1, y: 2 });
    const pFail = host.query({ kind: 'fail', reason: 'invalid pick' });
    const pSum = host.query({ kind: 'sum' });
    const pExport = host.exportState();

    // Deliver all responses in reverse order to prove requestId correlation
    worker.flushOutgoing(true);
    worker.deferOutgoing = false;

    const [cell, sum, exported] = await Promise.all([pCell, pSum, pExport]);
    await expect(pFail).rejects.toThrow('invalid pick');

    expect(cell).toEqual({ kind: 'cell', x: 1, y: 2, value: 77 });
    expect(sum).toEqual({ kind: 'sum', tick: 1, sum: 87 });
    expect(exported.tick).toBe(1);
    // Query failure must NOT trigger global onError or poison exportState/ticks
    expect(errors).toEqual([]);

    host.stepOnce();
    expect(host.getTelemetry()?.tick).toBe(2);
  });

  it('rejects cleanly when SimModule omits query() without triggering global onError', async () => {
    const inner = new QueryableGridSim();
    const simWithoutQuery: SimModule<
      GridConfig,
      GridCommand,
      GridWorldDelta,
      GridHud,
      GridQueryReq,
      GridQueryRes
    > = {
      simVersion: inner.simVersion,
      init: (seed, cfg) => inner.init(seed, cfg),
      step: (tick, cmds) => inner.step(tick, cmds),
      hash: () => inner.hash(),
      serialize: () => inner.serialize(),
      deserialize: (bytes) => inner.deserialize(bytes),
      getRenderBufferByteLength: () => inner.getRenderBufferByteLength(),
      packRenderFrame: (buf, lastWorld) => inner.packRenderFrame(buf, lastWorld),
      getTick: () => inner.getTick(),
      setBranchId: (branchId) => inner.setBranchId(branchId),
    };

    const scheduler = new FakeScheduler();
    const worker = new ControllableQueryWorker(simWithoutQuery, scheduler);
    const errors: string[] = [];
    const host = new WorkerHost(worker, {
      now: () => scheduler.now(),
      onError(msg) {
        errors.push(msg);
      },
    });

    host.init(5, { width: 4, height: 4, maxUnits: 2 }, { paused: true });
    await expect(host.query({ kind: 'sum' })).rejects.toThrow(/does not implement query/i);
    expect(errors).toEqual([]);
  });

  it('rejects in-flight queries on session supersede, failed snapshot hydration, worker error, and dispose', async () => {
    const sim = new QueryableGridSim();
    const scheduler = new FakeScheduler();
    const worker = new ControllableQueryWorker(sim, scheduler);
    const errors: string[] = [];

    const host = new WorkerHost(worker, {
      now: () => scheduler.now(),
      onError(msg) {
        errors.push(msg);
      },
    });

    host.init(1, { width: 4, height: 4, maxUnits: 2 }, { paused: true });

    // 1. Session supersede rejects old in-flight query and ignores stale response
    worker.deferOutgoing = true;
    const supersededQuery = host.query({ kind: 'sum' });
    const staleResponses = worker.queuedOutgoing.splice(0, worker.queuedOutgoing.length);
    worker.deferOutgoing = false;

    host.init(2, { width: 4, height: 4, maxUnits: 2 }, { paused: true });
    await expect(supersededQuery).rejects.toThrow(/superseded/i);

    // Late delivery of stale queryResult must be ignored cleanly
    for (const stale of staleResponses) {
      worker.deliver(stale);
    }
    expect(await host.query({ kind: 'sum' })).toEqual({ kind: 'sum', tick: 0, sum: 2 });

    // 2. Failed initFromSnapshot leaves runtime uninitialized for that sessionId:
    // both query() and exportState() must reject cleanly, never hang
    const badSnap = sim.serialize();
    host.initFromSnapshot(2, { width: 4, height: 4, maxUnits: 2 }, {
      snapshotTick: 0,
      snapshot: badSnap,
      expectedRootHash: (sim.hash().root ^ 0x12345678) >>> 0,
    });
    expect(errors.length).toBe(1);
    await expect(host.query({ kind: 'sum' })).rejects.toThrow(/not initialized/i);
    await expect(host.exportState()).rejects.toThrow(/not initialized/i);

    // 2b. Failed re-init() must also leave runtime uninitialized rather than active on stale state
    const failingSim = new QueryableGridSim();
    let failNextInit = false;
    const wrappedFailSim: SimModule<
      GridConfig,
      GridCommand,
      GridWorldDelta,
      GridHud,
      GridQueryReq,
      GridQueryRes
    > = {
      simVersion: failingSim.simVersion,
      init(seed, cfg) {
        if (failNextInit) {
          throw new Error('init exploded');
        }
        failingSim.init(seed, cfg);
      },
      step: (tick, cmds) => failingSim.step(tick, cmds),
      hash: () => failingSim.hash(),
      serialize: () => failingSim.serialize(),
      deserialize: (bytes) => failingSim.deserialize(bytes),
      getRenderBufferByteLength: () => failingSim.getRenderBufferByteLength(),
      packRenderFrame: (buf, lastWorld) => failingSim.packRenderFrame(buf, lastWorld),
      getTick: () => failingSim.getTick(),
      setBranchId: (branchId) => failingSim.setBranchId(branchId),
      query: (req) => failingSim.query(req),
    };
    const failErrors: string[] = [];
    const failHost = new DirectSimHost(wrappedFailSim, {
      scheduler,
      onError(msg) {
        failErrors.push(msg);
      },
    });
    failHost.init(1, { width: 4, height: 4, maxUnits: 2 }, { paused: true });
    expect(await failHost.query({ kind: 'sum' })).toEqual({ kind: 'sum', tick: 0, sum: 1 });
    failNextInit = true;
    failHost.init(2, { width: 4, height: 4, maxUnits: 2 }, { paused: true });
    expect(failErrors).toEqual(['init exploded']);
    await expect(failHost.query({ kind: 'sum' })).rejects.toThrow(/not initialized/i);
    await expect(failHost.exportState()).rejects.toThrow(/not initialized/i);
    failHost.dispose();

    // 3. Re-init, then fatal worker onerror rejects in-flight query
    host.init(3, { width: 4, height: 4, maxUnits: 2 }, { paused: true });
    worker.deferOutgoing = true;
    const crashedQuery = host.query({ kind: 'sum' });
    worker.emitWorkerError('worker crashed');
    await expect(crashedQuery).rejects.toThrow('worker crashed');
    worker.queuedOutgoing.length = 0;

    // 4. Dispose rejects in-flight query and future queries
    const disposedQuery = host.query({ kind: 'sum' });
    host.dispose();
    await expect(disposedQuery).rejects.toThrow(/disposed/i);
    await expect(host.query({ kind: 'sum' })).rejects.toThrow(/disposed/i);
  });
});

describe('DirectSimHost & shared SimHost contract', () => {
  it('runs local clock, buffer recycling, rewind/branch, exportState, query, and HMR dispose with zero Web Workers', async () => {
    const sim = new QueryableGridSim();
    const scheduler = new FakeScheduler();
    const liveTicks: number[] = [];
    const errors: string[] = [];

    const host: SimHost<
      GridConfig,
      GridCommand,
      GridWorldDelta,
      GridHud,
      GridQueryReq,
      GridQueryRes
    > = new DirectSimHost(sim, {
      scheduler,
      tuning: { bufferPoolSize: 3 },
      timeline: { snapshotIntervalTicks: 10 },
      onLiveTick(frame) {
        liveTicks.push(frame.meta.tick);
      },
      onError(msg) {
        errors.push(msg);
      },
    });

    await expect(host.query({ kind: 'sum' })).rejects.toThrow(/not been initialized/i);

    const sessionId = host.init(
      17,
      { width: 4, height: 4, maxUnits: 4 },
      { clockMode: 'local', paused: false },
    );
    expect(sessionId).toBe(1);
    expect(host.getLastFrameKind()).toBe('seek');
    expect(host.getFrontFrame()?.meta.tick).toBe(0);
    expect(scheduler.activeTimerCount()).toBe(1);

    // Advance 40 ticks on local clock with commands and verify zero dropped frames
    host.enqueue({ tick: 5, seq: 0, playerId: 1, kind: CMD_SET_CELL, x: 1, y: 1, value: 50 });
    host.enqueueBatch([
      { tick: 15, seq: 0, playerId: 1, kind: CMD_SET_CELL, x: 2, y: 2, value: 60 },
      { tick: 25, seq: 0, playerId: 1, kind: CMD_SET_CELL, x: 3, y: 3, value: 70 },
    ]);
    scheduler.advanceBy(40 * DEFAULT_TICK_MS);

    expect(liveTicks.length).toBe(40);
    expect(host.getTelemetry()?.tick).toBe(40);
    expect(host.getTelemetry()?.droppedFrameCount).toBe(0);
    expect(host.getLastFrameKind()).toBe('live');

    // Interpolation alpha shares scheduler clock automatically
    scheduler.currentTimeMs += DEFAULT_TICK_MS / 2;
    expect(host.getInterpolationAlpha()).toBeCloseTo(0.5, 5);

    // Async query returns live state without mutating hash
    const hashAt40 = sim.hash();
    expect(await host.query({ kind: 'cell', x: 3, y: 3 })).toEqual({
      kind: 'cell',
      x: 3,
      y: 3,
      value: 70,
    });
    expect(await host.query({ kind: 'sum' })).toEqual({
      kind: 'sum',
      tick: 40,
      sum: 17 + 50 + 60 + 70,
    });
    expect(sim.hash()).toEqual(hashAt40);

    // Seek backward to tick 10 (before tick 15 & 25 edits) and verify query sees tick-10 state
    host.seek(10, true);
    expect(host.getTelemetry()?.tick).toBe(10);
    expect(host.getTelemetry()?.paused).toBe(true);
    expect(host.getInterpolationAlpha()).toBe(1);
    expect(await host.query({ kind: 'cell', x: 1, y: 1 })).toEqual({
      kind: 'cell',
      x: 1,
      y: 1,
      value: 50,
    });
    expect(await host.query({ kind: 'cell', x: 2, y: 2 })).toEqual({
      kind: 'cell',
      x: 2,
      y: 2,
      value: 0,
    });

    // Branch at tick 10, step once, export state with commands
    host.branch(10, true);
    host.enqueue({ tick: 11, seq: 0, playerId: 1, kind: CMD_SET_CELL, x: 0, y: 1, value: 123 });
    host.stepOnce();
    const exported = await host.exportState({ includeCommands: true });
    expect(exported.tick).toBe(11);
    expect(exported.branchId).toBe(1);
    expect(exported.commands?.map((c) => c.tick)).toEqual([5, 11]);
    expect(errors).toEqual([]);

    // HMR dispose clears active timers and rejects future queries
    host.setPaused(false);
    expect(scheduler.activeTimerCount()).toBe(1);
    const hmrCallbacks: Array<() => void> = [];
    const hot: ViteHotLike = {
      dispose(cb) {
        hmrCallbacks.push(cb);
      },
    };
    host.bindHmrDispose(hot);
    expect(hmrCallbacks.length).toBe(1);
    hmrCallbacks[0]?.();
    expect(host.isDisposed()).toBe(true);
    expect(scheduler.activeTimerCount()).toBe(0);
    await expect(host.query({ kind: 'sum' })).rejects.toThrow(/disposed/i);
  });

  it('supports 0-byte no-transfer mode, remote snapshot hydration, re-entrant onFrame setPaused, and callback error isolation', async () => {
    const sim = new QueryableGridSim();
    const scheduler = new FakeScheduler();
    const errors: string[] = [];
    let autoPausedAtTick = -1;

    const host = new DirectSimHost(sim, {
      scheduler,
      onFrame(frame, telemetry, frameKind) {
        if (frameKind === 'live' && frame.meta.tick === 3 && !telemetry.paused) {
          autoPausedAtTick = frame.meta.tick;
          host.setPaused(true);
        }
      },
      onError(msg) {
        errors.push(msg);
      },
    });

    host.init(
      9,
      { width: 4, height: 4, maxUnits: 0, zeroTransfer: true },
      { clockMode: 'local', paused: false },
    );
    expect(host.getFrontFrame()?.unitBuf.byteLength).toBe(0);
    expect(host.getTelemetry()?.freeBufferCount).toBe(0);

    // Advance 10 ticks worth of time: re-entrant setPaused(true) at tick 3 must halt loop cleanly
    scheduler.advanceBy(10 * DEFAULT_TICK_MS);
    expect(autoPausedAtTick).toBe(3);
    expect(host.getTelemetry()?.tick).toBe(3);
    expect(host.getTelemetry()?.paused).toBe(true);
    expect(scheduler.activeTimerCount()).toBe(0);

    // Snapshot roundtrip into a second DirectSimHost in remote clock mode
    const exported = await host.exportState();
    const peerHost = new DirectSimHost(new QueryableGridSim(), {
      scheduler,
      onError(msg) {
        errors.push(msg);
      },
    });
    peerHost.initFromSnapshot(9, { width: 4, height: 4, maxUnits: 0, zeroTransfer: true }, {
      snapshotTick: exported.tick,
      snapshot: exported.snapshot,
      expectedRootHash: exported.hashes.root,
      branchId: exported.branchId,
      catchupTicks: [
        {
          tick: 5,
          commands: [{ tick: 5, seq: 0, playerId: 1, kind: CMD_SET_CELL, x: 2, y: 0, value: 44 }],
        },
      ],
      clockMode: 'remote',
    });
    expect(peerHost.getTelemetry()?.tick).toBe(5);
    expect(await peerHost.query({ kind: 'cell', x: 2, y: 0 })).toEqual({
      kind: 'cell',
      x: 2,
      y: 0,
      value: 44,
    });
    expect(errors).toEqual([]);

    // Throwing inside onFrame must propagate directly and NOT trigger onError
    const throwErrors: string[] = [];
    let shouldThrow = false;
    const throwingHost = new DirectSimHost(new QueryableGridSim(), {
      scheduler,
      onFrame() {
        if (shouldThrow) {
          throw new Error('presentation callback boom');
        }
      },
      onError(msg) {
        throwErrors.push(msg);
      },
    });
    throwingHost.init(1, { width: 4, height: 4, maxUnits: 2 }, { paused: true });
    shouldThrow = true;
    expect(() => throwingHost.stepOnce()).toThrow('presentation callback boom');
    expect(throwErrors).toEqual([]);
    shouldThrow = false;
    throwingHost.stepOnce();
    expect(throwingHost.getTelemetry()?.tick).toBe(2);
    expect(throwingHost.getTelemetry()?.droppedFrameCount).toBe(0);

    host.dispose();
    peerHost.dispose();
    throwingHost.dispose();
  });

  it('integrates directly with PresentationDriver for interpolation alpha and live-tick deduping', () => {
    const scheduler = new FakeScheduler();
    const host = new DirectSimHost(new QueryableGridSim(), { scheduler });

    const renderedAlphas: number[] = [];
    const liveTicks: number[] = [];
    const driver = new PresentationDriver<GridWorldDelta, GridHud>({
      source: host,
      rafHost: null,
      now: () => scheduler.now(),
      onRender(_frame, alpha) {
        renderedAlphas.push(alpha);
      },
      onLiveTick(frame) {
        liveTicks.push(frame.meta.tick);
      },
    });

    host.init(3, { width: 4, height: 4, maxUnits: 2 }, { clockMode: 'local', paused: false });
    driver.step(scheduler.now());
    expect(liveTicks).toEqual([]);

    scheduler.advanceBy(DEFAULT_TICK_MS);
    scheduler.currentTimeMs += DEFAULT_TICK_MS * 0.25;
    driver.step(scheduler.now());
    driver.step(scheduler.now() + 10);

    expect(liveTicks).toEqual([1]);
    expect(renderedAlphas[1]).toBeCloseTo(0.25, 5);
    expect(renderedAlphas[2]).toBeCloseTo(0.45, 5);

    host.seek(0, true);
    driver.step(scheduler.now());
    expect(liveTicks).toEqual([1]);
    expect(renderedAlphas[renderedAlphas.length - 1]).toBe(1);

    driver.dispose();
    host.dispose();
  });

  it('integrates directly with LockstepClient as a zero-Worker LockstepSimHost', async () => {
    const scheduler = new FakeScheduler();
    const sim = new QueryableGridSim();
    let clientRef: LockstepClient<GridConfig, GridCommand> | null = null;
    const host = new DirectSimHost(sim, {
      scheduler,
      onFrame(frame, telemetry) {
        clientRef?.notifySimFrame(
          telemetry.sessionId,
          frame.meta.tick,
          frame.meta.branchId,
          frame.meta.hashes,
          LOCKSTEP_MATCH_ACTIVE,
        );
      },
    });

    // Compile-time structural verification that DirectSimHost satisfies LockstepSimHost
    const lockstepHost: LockstepSimHost<GridConfig, GridCommand> = host;

    const encodeCfg = (cfg: GridConfig): Uint8Array => {
      const w = new BinaryWriter(12);
      w.writeU32LE(cfg.width);
      w.writeU32LE(cfg.height);
      w.writeU32LE(cfg.maxUnits);
      return w.toUint8Array();
    };
    const decodeCfg = (bytes: Uint8Array): GridConfig => {
      const r = new BinaryReader(bytes);
      return { width: r.readU32LE(), height: r.readU32LE(), maxUnits: r.readU32LE() };
    };
    const cmdStream = createCommandStreamCodec<GridConfig, GridCommand>({
      validateCommand() {},
      writeCommand(writer, cmd, seqDelta) {
        writer.writeVarintU32(seqDelta);
        writer.writeByte(cmd.playerId);
        writer.writeByte(cmd.kind);
        writer.writeZigZagI32(cmd.x);
        writer.writeZigZagI32(cmd.y);
        writer.writeZigZagI32(cmd.value);
      },
      readCommand(reader, tick, prevSeq, _prevPlayerId, indexInTick) {
        const seqDelta = reader.readVarintU32();
        const seq = indexInTick === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
        return {
          tick,
          seq,
          playerId: reader.readByte(),
          kind: reader.readByte(),
          x: reader.readZigZagI32(),
          y: reader.readZigZagI32(),
          value: reader.readZigZagI32(),
        };
      },
    });
    const protocol = createLockstepProtocolCodec<GridConfig, GridCommand>({
      encodeConfig: encodeCfg,
      decodeConfig: decodeCfg,
      encodeCommandPacket: cmdStream.encodeCommandPacket,
      decodeCommandPacket: cmdStream.decodeCommandPacket,
      encodeTickCommands: cmdStream.encodeTickCommands,
      decodeTickCommands: cmdStream.decodeTickCommands,
      isValidMatchStatus: (raw): raw is number => raw === LOCKSTEP_MATCH_ACTIVE,
    });
    const adapter: LockstepClientAdapter<GridConfig, GridCommand> = {
      protocol,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      simVersion: sim.simVersion,
      createDefaultConfig: () => ({ width: 4, height: 4, maxUnits: 2 }),
    };

    const cfg: GridConfig = { width: 4, height: 4, maxUnits: 2 };
    const openedHandlers: RoomSocketHandlers[] = [];
    const sentFrames: Uint8Array[] = [];

    const client = new LockstepClient(lockstepHost, adapter, {
      baseOrigin: 'https://test.local',
      jitterBufferTicks: 0,
      fetchFn: async (url) => {
        if (url.endsWith('/join')) {
          return new Response(
            JSON.stringify({
              roomId: 'direct-room',
              slot: 1,
              role: 'host',
              playerUid: 'u1',
              sessionToken: 'a'.repeat(32),
              seed: 77,
              configHex: bytesToHex(encodeCfg(cfg)),
              simVersion: sim.simVersion,
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const catchup = protocol.encodeCatchupBundle({
          simVersion: sim.simVersion,
          seed: 77,
          config: cfg,
          branchId: 0,
          currentTick: 0,
          paused: false,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          snapshot: null,
          tickCommands: [],
          safeSpots: [],
        });
        return new Response(new Uint8Array(catchup), { status: 200 });
      },
      openSocketFn: (_wsUrl, _protocols, handlers): RoomSocketConnection => {
        openedHandlers.push(handlers);
        queueMicrotask(() => {
          handlers.onOpen();
          handlers.onMessage(
            protocol.encodeServerWelcomeFrame({
              slot: 1,
              role: 'host',
              branchId: 0,
              currentTick: 0,
              paused: false,
              matchStatus: LOCKSTEP_MATCH_ACTIVE,
              seed: 77,
              config: cfg,
              connectedMask: 1,
              uploaderSlot: 1,
            }),
          );
        });
        return {
          send(data) {
            if (data instanceof Uint8Array) {
              sentFrames.push(data);
            }
          },
          close() {},
        };
      },
    });
    clientRef = client;

    await client.connect('direct-room', {});
    expect(client.isConnected()).toBe(true);
    expect(host.getTelemetry()?.clockMode).toBe('remote');

    // Push a server tick frame through LockstepClient -> DirectSimHost and verify via query()
    const tickFrame = protocol.encodeServerTickFrame(0, 1, [
      { tick: 1, seq: 0, playerId: 1, kind: CMD_SET_CELL, x: 3, y: 2, value: 888 },
    ]);
    openedHandlers[0]?.onMessage(tickFrame.frame);

    expect(host.getTelemetry()?.tick).toBe(1);
    expect(await host.query({ kind: 'cell', x: 3, y: 2 })).toEqual({
      kind: 'cell',
      x: 3,
      y: 2,
      value: 888,
    });

    const uploaded = await client.uploadSnapshotNow();
    expect(uploaded).toBe(true);
    expect(sentFrames.length).toBeGreaterThan(0);

    client.dispose();
    host.dispose();
  });

  it('prevents timer leaks on re-entrant init/seek, suppresses onLiveTick on re-entrant dispose/init, and preserves local loop + recycles buffers if onFrame throws', () => {
    const scheduler = new FakeScheduler();
    const liveTicks: number[] = [];
    let reentered = false;

    // 1. Re-entrant init() inside a timer-driven local tick must not leak a duplicate timer
    //    and must suppress onLiveTick for the superseded frame
    const reinitHost = new DirectSimHost(new QueryableGridSim(), {
      scheduler,
      onFrame(frame, _tel, frameKind) {
        if (!reentered && frameKind === 'live' && frame.meta.tick === 2) {
          reentered = true;
          reinitHost.init(
            55,
            { width: 4, height: 4, maxUnits: 2 },
            { clockMode: 'local', paused: false },
          );
        }
      },
      onLiveTick(frame) {
        liveTicks.push(frame.meta.tick);
      },
    });
    reinitHost.init(1, { width: 4, height: 4, maxUnits: 2 }, { clockMode: 'local', paused: false });
    expect(scheduler.activeTimerCount()).toBe(1);
    scheduler.advanceBy(2 * DEFAULT_TICK_MS);
    expect(reentered).toBe(true);
    expect(scheduler.activeTimerCount()).toBe(1);
    // Tick 2 triggered re-entrant init() in onFrame, so onLiveTick must only have seen tick 1
    expect(liveTicks).toEqual([1]);
    reinitHost.dispose();
    expect(scheduler.activeTimerCount()).toBe(0);

    // 2. Re-entrant seek(..., false) during a timer tick must leave exactly 1 active timer
    let sought = false;
    const seekHost = new DirectSimHost(new QueryableGridSim(), {
      scheduler,
      onFrame(frame, _tel, frameKind) {
        if (!sought && frameKind === 'live' && frame.meta.tick === 2) {
          sought = true;
          seekHost.seek(0, false);
        }
      },
    });
    seekHost.init(2, { width: 4, height: 4, maxUnits: 2 }, { clockMode: 'local', paused: false });
    scheduler.advanceBy(2 * DEFAULT_TICK_MS);
    expect(sought).toBe(true);
    expect(scheduler.activeTimerCount()).toBe(1);
    seekHost.dispose();
    expect(scheduler.activeTimerCount()).toBe(0);

    // 3. Throwing inside onFrame during a local timer tick with bufferPoolSize=2 must
    //    keep the local clock alive AND immediately recycle the retired buffer (0 dropped frames)
    const throwErrors: string[] = [];
    let throwOnTick2 = true;
    const resilientHost = new DirectSimHost(new QueryableGridSim(), {
      scheduler,
      tuning: { bufferPoolSize: 2 },
      onFrame(frame, _tel, frameKind) {
        if (throwOnTick2 && frameKind === 'live' && frame.meta.tick === 2) {
          throwOnTick2 = false;
          throw new Error('transient render error');
        }
      },
      onError(msg) {
        throwErrors.push(msg);
      },
    });
    resilientHost.init(
      3,
      { width: 4, height: 4, maxUnits: 2 },
      { clockMode: 'local', paused: false },
    );
    expect(() => scheduler.advanceBy(2 * DEFAULT_TICK_MS)).toThrow('transient render error');
    expect(throwErrors).toEqual([]);
    expect(scheduler.activeTimerCount()).toBe(1);

    // Subsequent timer ticks continue cleanly with zero dropped frames
    scheduler.advanceBy(3 * DEFAULT_TICK_MS);
    expect(resilientHost.getTelemetry()?.tick).toBe(5);
    expect(resilientHost.getTelemetry()?.droppedFrameCount).toBe(0);
    resilientHost.dispose();
    expect(scheduler.activeTimerCount()).toBe(0);
  });

  it('destroys double-fire risk for budgetAdvisor/onBudgetWarning and reuses EMPTY_UNIT_BUFFER on 0-byte frames', () => {
    // 1. DirectSimHost must fire onBudgetWarning exactly once per threshold breach (never double-firing
    //    between WorkerRuntime and SimHostCore when budgetAdvisor + onBudgetWarning are both passed).
    const warnings: DevBudgetWarning[] = [];
    const slowSim = new QueryableGridSim();
    const origSerialize = slowSim.serialize.bind(slowSim);
    slowSim.serialize = () => {
      const base = origSerialize();
      const big = new Uint8Array(Math.max(base.byteLength, 2048));
      big.set(base, 0);
      return big;
    };
    const scheduler = new FakeScheduler();
    const budgetHost = new DirectSimHost(slowSim, {
      scheduler,
      timeline: { snapshotIntervalTicks: 1 },
      budgetAdvisor: {
        maxSnapshotBytes: 1024,
        stepWarningCooldownTicks: 100,
        onWarning: (warning) => warnings.push(warning),
      },
    });
    budgetHost.init(
      11,
      { width: 4, height: 4, maxUnits: 2 },
      { clockMode: 'local', paused: false },
    );
    scheduler.advanceBy(DEFAULT_TICK_MS);
    const snapWarnings = warnings.filter((w) => w.code === 'snapshot_oversized');
    expect(snapWarnings).toHaveLength(1);
    budgetHost.dispose();

    // 2. Zero-byte render frames reuse the module-level EMPTY_UNIT_BUFFER instead of allocating per frame.
    const zeroSim = new QueryableGridSim();
    const seenBuffers: ArrayBuffer[] = [];
    const zeroHost = new DirectSimHost(zeroSim, {
      scheduler,
      onFrame: (frame) => {
        seenBuffers.push(frame.unitBuf);
      },
    });
    zeroHost.init(
      12,
      { width: 4, height: 4, maxUnits: 0, zeroTransfer: true },
      { clockMode: 'local', paused: false },
    );
    scheduler.advanceBy(3 * DEFAULT_TICK_MS);
    expect(seenBuffers.length).toBeGreaterThanOrEqual(4);
    for (const buf of seenBuffers) {
      expect(buf.byteLength).toBe(0);
      expect(buf).toBe(seenBuffers[0]);
    }
    zeroHost.dispose();
  });

  it('supports ManualTickClockPolicy via tuning.clockPolicy with zero scheduled timers', () => {
    const scheduler = new FakeScheduler();
    const sim = new QueryableGridSim();
    const host = new DirectSimHost(sim, {
      scheduler,
      tuning: { clockPolicy: new ManualTickClockPolicy() },
    });

    host.init(5, { width: 4, height: 4, maxUnits: 2 }, { clockMode: 'local', paused: false });
    expect(scheduler.activeTimerCount()).toBe(0);

    // Advancing wall-clock time never auto-steps when ManualTickClockPolicy is active
    scheduler.advanceBy(10 * DEFAULT_TICK_MS);
    expect(host.getTelemetry()?.tick).toBe(0);
    expect(scheduler.activeTimerCount()).toBe(0);

    // Explicit stepOnce() still advances deterministically
    host.stepOnce();
    expect(host.getTelemetry()?.tick).toBe(1);
    host.dispose();
  });
});
