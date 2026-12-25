import { describe, expect, it } from 'vitest';
import {
  FNV1A_OFFSET_BASIS,
  createStateDigest,
  digestsEqual,
  fnv1aI32,
  fnv1aU32,
} from '../sim/hash.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/types.ts';
import { WorkerHost } from './workerHost.ts';
import type { WorkerLike } from './workerHost.ts';
import { WorkerRuntime } from './workerRuntime.ts';
import type {
  HostToWorkerMessage,
  RuntimeScheduler,
  RuntimeTimerHandle,
  WorkerToHostMessage,
  WorkerTransport,
} from './workerRuntime.ts';

/** Minimal map-free 2P 60 Hz platformer/duel config proving BaseSimConfig needs zero TD fields. */
interface DuelConfig extends BaseSimConfig {
  readonly tickHz: number;
  readonly gravityQ10: number;
  readonly renderBufferBytes: number;
}

interface DuelCommand extends BaseSimCommand {
  readonly moveX: number;
  readonly jump: boolean;
}

interface DuelHud {
  readonly p1X: number;
  readonly p1Y: number;
  readonly p2X: number;
  readonly p2Y: number;
}

class TwoPlayerPlatformerSim implements SimModule<DuelConfig, DuelCommand, null, DuelHud> {
  public readonly simVersion = '0.1.0-duel';
  private tick = 0;
  private branchId = 0;
  private gravityQ10 = 128;
  private renderBufferBytes = 0;
  private readonly x = new Int32Array(2);
  private readonly y = new Int32Array(2);
  private readonly vy = new Int32Array(2);

  public init(seed: number, config: DuelConfig): void {
    this.tick = 0;
    this.branchId = 0;
    this.gravityQ10 = config.gravityQ10 | 0;
    this.renderBufferBytes = config.renderBufferBytes | 0;
    this.x[0] = (seed & 0xff) << 4;
    this.x[1] = 4096 + ((seed >>> 8) & 0xff);
    this.y[0] = 0;
    this.y[1] = 0;
    this.vy[0] = 0;
    this.vy[1] = 0;
  }

  public getTick(): number {
    return this.tick;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public getRenderBufferByteLength(): number {
    return this.renderBufferBytes;
  }

  public step(tick: number, commands: readonly DuelCommand[]): void {
    this.tick = tick >>> 0;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd === undefined || (cmd.playerId !== 1 && cmd.playerId !== 2)) continue;
      const slot = cmd.playerId - 1;
      this.x[slot] = ((this.x[slot] ?? 0) + cmd.moveX * 64) | 0;
      if (cmd.jump && (this.y[slot] ?? 0) === 0) {
        this.vy[slot] = 512;
      }
    }
    for (let p = 0; p < 2; p++) {
      let nextY = ((this.y[p] ?? 0) + (this.vy[p] ?? 0)) | 0;
      let nextVy = ((this.vy[p] ?? 0) - this.gravityQ10) | 0;
      if (nextY <= 0) {
        nextY = 0;
        nextVy = 0;
      }
      this.y[p] = nextY;
      this.vy[p] = nextVy;
    }
  }

  public hash(): StateDigest {
    let p1: number = FNV1A_OFFSET_BASIS;
    p1 = fnv1aI32(fnv1aI32(fnv1aI32(p1, this.x[0] ?? 0), this.y[0] ?? 0), this.vy[0] ?? 0);
    let p2: number = FNV1A_OFFSET_BASIS;
    p2 = fnv1aI32(fnv1aI32(fnv1aI32(p2, this.x[1] ?? 0), this.y[1] ?? 0), this.vy[1] ?? 0);
    const meta = fnv1aI32(fnv1aU32(FNV1A_OFFSET_BASIS, this.tick), this.gravityQ10);
    return createStateDigest(p1, p2, meta, this.renderBufferBytes >>> 0, 0);
  }

  public serialize(): Uint8Array {
    const out = new Uint8Array(40);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, this.tick, true);
    dv.setUint32(4, this.branchId, true);
    dv.setInt32(8, this.gravityQ10, true);
    dv.setInt32(12, this.renderBufferBytes, true);
    for (let p = 0; p < 2; p++) {
      dv.setInt32(16 + p * 12, this.x[p] ?? 0, true);
      dv.setInt32(20 + p * 12, this.y[p] ?? 0, true);
      dv.setInt32(24 + p * 12, this.vy[p] ?? 0, true);
    }
    return out;
  }

  public deserialize(bytes: Uint8Array): void {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.tick = dv.getUint32(0, true);
    this.branchId = dv.getUint32(4, true);
    this.gravityQ10 = dv.getInt32(8, true);
    this.renderBufferBytes = dv.getInt32(12, true);
    for (let p = 0; p < 2; p++) {
      this.x[p] = dv.getInt32(16 + p * 12, true);
      this.y[p] = dv.getInt32(20 + p * 12, true);
      this.vy[p] = dv.getInt32(24 + p * 12, true);
    }
  }

  public packRenderFrame(unitBuf: ArrayBuffer): PackedFrameMeta<null, DuelHud> {
    if (this.renderBufferBytes >= 16) {
      const view = new Int32Array(unitBuf, 0, 4);
      view[0] = this.x[0] ?? 0;
      view[1] = this.y[0] ?? 0;
      view[2] = this.x[1] ?? 0;
      view[3] = this.y[1] ?? 0;
    }
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: 2,
      worldVersion: 1,
      worldDelta: null,
      hud: {
        p1X: this.x[0] ?? 0,
        p1Y: this.y[0] ?? 0,
        p2X: this.x[1] ?? 0,
        p2Y: this.y[1] ?? 0,
      },
      hashes: this.hash(),
    };
  }
}

class DeterministicClock implements RuntimeScheduler {
  private nowMs = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { readonly dueMs: number; readonly cb: () => void }>();

  public now(): number {
    return this.nowMs;
  }

  public setTimeout(cb: () => void, delayMs: number): RuntimeTimerHandle {
    const id = this.nextId++;
    this.timers.set(id, { dueMs: this.nowMs + Math.max(0, delayMs), cb });
    return { id };
  }

  public clearTimeout(handle: RuntimeTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public advanceMs(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let chosenId: number | null = null;
      let earliest = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.dueMs <= target && entry.dueMs < earliest) {
          earliest = entry.dueMs;
          chosenId = id;
        }
      }
      if (chosenId === null) {
        this.nowMs = target;
        return;
      }
      const entry = this.timers.get(chosenId);
      this.timers.delete(chosenId);
      this.nowMs = earliest;
      entry?.cb();
    }
  }
}

function createPairedDuelHost(
  sim: TwoPlayerPlatformerSim,
  clock: DeterministicClock,
  onFrame?: (byteLength: number, tick: number) => void,
): { readonly host: WorkerHost<DuelConfig, DuelCommand, null, DuelHud>; readonly worker: WorkerLike<DuelConfig, DuelCommand, null, DuelHud> } {
  let onMsg:
    | ((event: {
        readonly data: WorkerToHostMessage<null, DuelHud, DuelCommand>;
      }) => void)
    | null = null;
  const worker: WorkerLike<DuelConfig, DuelCommand, null, DuelHud> = {
    get onmessage() {
      return onMsg;
    },
    set onmessage(fn) {
      onMsg = fn;
    },
    onerror: null,
    postMessage(msg: HostToWorkerMessage<DuelConfig, DuelCommand>) {
      runtime.handleMessage(msg);
    },
    terminate() {
      runtime.dispose();
    },
  };
  const transport: WorkerTransport<null, DuelHud, DuelCommand> = {
    postMessage(msg: WorkerToHostMessage<null, DuelHud, DuelCommand>) {
      onMsg?.({ data: msg });
    },
  };
  const runtime = new WorkerRuntime(sim, transport, {
    scheduler: clock,
    snapshotIntervalTicks: 30,
  });
  const host = new WorkerHost(worker, {
    now: () => clock.now(),
    onFrame(frame) {
      onFrame?.(frame.unitBuf.byteLength, frame.meta.tick);
    },
  });
  return { host, worker };
}

describe('60 Hz 2P non-TD engine fixture', () => {
  it('runs drift-free 60 Hz lockstep with 0-byte render frames, zero pool deadlocks, rewind/branch, and snapshot round-trips', async () => {
    const clock = new DeterministicClock();
    const sim = new TwoPlayerPlatformerSim();
    const frameLengths: number[] = [];
    const { host } = createPairedDuelHost(sim, clock, (len) => frameLengths.push(len));

    const cfg: DuelConfig = { tickHz: 60, gravityQ10: 128, renderBufferBytes: 0 };
    host.init(0x2026, cfg, { clockMode: 'local', paused: false });

    const inputsBeforeBranch: readonly DuelCommand[] = [
      { tick: 10, seq: 0, playerId: 1, kind: 1, moveX: 2, jump: true },
      { tick: 15, seq: 1, playerId: 2, kind: 1, moveX: -1, jump: false },
      { tick: 45, seq: 2, playerId: 2, kind: 1, moveX: -3, jump: true },
    ];
    host.enqueueBatch(inputsBeforeBranch);

    // 1,000 ms at 60 Hz must execute exactly 60 ticks with zero dropped 0-byte frames
    clock.advanceMs(1000);
    expect(host.getTelemetry()?.tick).toBe(60);
    expect(host.getTelemetry()?.droppedFrameCount).toBe(0);
    expect(frameLengths.length).toBeGreaterThanOrEqual(61);
    expect(frameLengths.every((len) => len === 0)).toBe(true);

    // Interpolation alpha scales to unrounded 1000/60 ms
    const halfTickAlpha = host.getInterpolationAlpha(clock.now() + 500 / 60);
    expect(halfTickAlpha).toBeCloseTo(0.5, 5);

    // Rewind & branch to tick 30, then run alternate P2 input to tick 75
    host.branch(30, false);
    expect(host.getTelemetry()?.tick).toBe(30);
    expect(host.getTelemetry()?.branchId).toBe(1);

    const altCmd: DuelCommand = { tick: 40, seq: 0, playerId: 2, kind: 1, moveX: 4, jump: true };
    host.enqueue(altCmd);
    clock.advanceMs(750); // 45 more ticks at 60 Hz -> tick 75
    expect(host.getTelemetry()?.tick).toBe(75);
    expect(host.getTelemetry()?.droppedFrameCount).toBe(0);

    // Oracle replay from tick 0 matches branched timeline bit-for-bit
    const oracle = new TwoPlayerPlatformerSim();
    oracle.init(0x2026, cfg);
    oracle.setBranchId(1);
    for (let t = 1; t <= 75; t++) {
      const cmds: DuelCommand[] = [];
      if (t === 10) cmds.push(inputsBeforeBranch[0]!);
      if (t === 15) cmds.push(inputsBeforeBranch[1]!);
      if (t === 40) cmds.push(altCmd);
      oracle.step(t, cmds);
    }

    const exported = await host.exportState();
    expect(exported.tick).toBe(75);
    expect(digestsEqual(exported.hashes, oracle.hash())).toBe(true);

    // Snapshot round-trip hydration into a second WorkerHost with custom 16-byte render stride
    const customCfg: DuelConfig = { tickHz: 60, gravityQ10: 128, renderBufferBytes: 16 };
    const sim2 = new TwoPlayerPlatformerSim();
    const clock2 = new DeterministicClock();
    const customLengths: number[] = [];
    const { host: host2 } = createPairedDuelHost(sim2, clock2, (len) => customLengths.push(len));

    host2.init(0x2026, customCfg, { clockMode: 'remote', paused: false });
    expect(customLengths[0]).toBe(16);

    const snapAt30 = oracle.serialize();
    host2.initFromSnapshot(0x2026, cfg, {
      snapshotTick: 75,
      snapshot: exported.snapshot,
      expectedRootHash: exported.hashes.root,
      branchId: 1,
      clockMode: 'remote',
      paused: false,
    });
    expect(host2.getFrontFrame()?.meta.tick).toBe(75);
    expect(digestsEqual(host2.getFrontFrame()!.meta.hashes, oracle.hash())).toBe(true);
    expect(snapAt30.byteLength).toBe(40);

    host.dispose();
    host2.dispose();
  });

  it('rejects out-of-range tickHz and negative render buffer byte lengths cleanly', () => {
    const clock = new DeterministicClock();
    const sim = new TwoPlayerPlatformerSim();
    const errors: string[] = [];
    const { host } = createPairedDuelHost(sim, clock);
    const badHost = new WorkerHost(
      {
        onmessage: null,
        onerror: null,
        postMessage(msg: HostToWorkerMessage<DuelConfig, DuelCommand>) {
          badRuntime.handleMessage(msg);
        },
        terminate() {
          badRuntime.dispose();
        },
      },
      {
        onError: (msg) => errors.push(msg),
      },
    );
    const badRuntime = new WorkerRuntime(
      new TwoPlayerPlatformerSim(),
      {
        postMessage(msg: WorkerToHostMessage<null, DuelHud, DuelCommand>) {
          badHost.isDisposed();
          if (msg.type === 'error') {
            errors.push(msg.message);
          }
        },
      },
      { scheduler: clock },
    );

    expect(() =>
      host.init(1, { tickHz: 15, gravityQ10: 128, renderBufferBytes: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      host.init(1, { tickHz: 120, gravityQ10: 128, renderBufferBytes: 0 }),
    ).toThrow(RangeError);

    badHost.init(1, { tickHz: 60, gravityQ10: 128, renderBufferBytes: -4 });
    expect(errors.some((m) => m.includes('getRenderBufferByteLength'))).toBe(true);

    host.dispose();
    badHost.dispose();
  });
});
