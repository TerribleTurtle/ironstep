import { describe, expect, it } from 'vitest';
import { createStateDigest } from '../sim/hash.ts';
import { DEFAULT_TICK_MS, Q10_SCALE } from '../sim/types.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  RenderFrame,
} from '../sim/types.ts';
import {
  DEFAULT_INITIAL_FPS,
  DEFAULT_MAX_FRAME_DT_MS,
  DEFAULT_MIN_FRAME_DT_MS,
  PresentationDriver,
  lerpQ10ToFloat,
} from './presentationDriver.ts';
import type {
  PresentationFrameSource,
  PresentationRafHost,
  PresentationStepInfo,
} from './presentationDriver.ts';
import { WorkerHost } from './workerHost.ts';
import type { ViteHotLike, WorkerLike } from './workerHost.ts';
import type {
  HostToWorkerMessage,
  WorkerFrameKind,
  WorkerTelemetry,
  WorkerToHostMessage,
} from './workerProtocol.ts';

interface MockWorldDelta {
  readonly version: number;
}

interface MockHud {
  readonly label: string;
}

class FakeRafHost implements PresentationRafHost {
  public nextId = 1;
  public cancelledIds: number[] = [];
  private readonly callbacks = new Map<number, (ts: number) => void>();

  public requestAnimationFrame(callback: (timestamp: number) => void): number {
    const id = this.nextId++;
    this.callbacks.set(id, callback);
    return id;
  }

  public cancelAnimationFrame(handle: number): void {
    this.cancelledIds.push(handle);
    this.callbacks.delete(handle);
  }

  public pendingCount(): number {
    return this.callbacks.size;
  }

  public flush(timestamp: number): number {
    const batch = [...this.callbacks.entries()];
    this.callbacks.clear();
    for (const [, cb] of batch) {
      cb(timestamp);
    }
    return batch.length;
  }
}

class FakeFrameSource implements PresentationFrameSource<MockWorldDelta, MockHud> {
  public frame: RenderFrame<MockWorldDelta, MockHud> | null = null;
  public frameKind: WorkerFrameKind | null = null;
  public telemetry: WorkerTelemetry | null = null;
  public alpha = 1;
  public lastAlphaNowMs: number | undefined;

  public getFrontFrame(): RenderFrame<MockWorldDelta, MockHud> | null {
    return this.frame;
  }

  public getInterpolationAlpha(nowMs?: number): number {
    this.lastAlphaNowMs = nowMs;
    return this.alpha;
  }

  public getLastFrameKind(): WorkerFrameKind | null {
    return this.frameKind;
  }

  public getTelemetry(): WorkerTelemetry | null {
    return this.telemetry;
  }
}

function makeFrame(
  tick: number,
  branchId = 0,
  worldVersion = 1,
): RenderFrame<MockWorldDelta, MockHud> {
  return {
    unitBuf: new ArrayBuffer(0),
    meta: {
      tick,
      branchId,
      activeUnits: 0,
      worldVersion,
      worldDelta: { version: worldVersion },
      hashes: createStateDigest(tick, branchId, worldVersion, 0, 0),
      hud: { label: `t${tick}` },
    },
  };
}

function makeTelemetry(
  sessionId: number,
  tick: number,
  branchId = 0,
  paused = false,
): WorkerTelemetry {
  return {
    sessionId,
    tick,
    minReplayableTick: 0,
    maxRecordedTick: tick,
    branchId,
    paused,
    clockMode: 'local',
    activeUnits: 0,
    simMs: 1,
    simEmaMs: 1,
    snapshotCount: 1,
    freeBufferCount: 2,
    droppedFrameCount: 0,
    lastSeekTicks: 0,
    lastSeekMs: 0,
  };
}

describe('lerpQ10ToFloat', () => {
  it('interpolates Q10 fixed-point coordinates to logical units and pixel scales accurately', () => {
    expect(lerpQ10ToFloat(0, Q10_SCALE, 0)).toBe(0);
    expect(lerpQ10ToFloat(0, Q10_SCALE, 0.5)).toBe(0.5);
    expect(lerpQ10ToFloat(0, Q10_SCALE, 1)).toBe(1);

    // Tile-to-pixel scaling (32 px per tile)
    expect(lerpQ10ToFloat(Q10_SCALE, 2 * Q10_SCALE, 0.25, 32)).toBe(40);
    expect(lerpQ10ToFloat(-2 * Q10_SCALE, -Q10_SCALE, 0.5, 32)).toBe(-48);
    expect(lerpQ10ToFloat(-Q10_SCALE, Q10_SCALE, 0.5, 16)).toBe(0);

    // Stationary entity preserves exact coordinate for any alpha
    expect(lerpQ10ToFloat(3072, 3072, 0.37, 24)).toBe(72);
  });

  it('clamps out-of-range and non-finite alpha values safely', () => {
    expect(lerpQ10ToFloat(1024, 2048, -0.5, 10)).toBe(10);
    expect(lerpQ10ToFloat(1024, 2048, 2.5, 10)).toBe(20);
    expect(lerpQ10ToFloat(1024, 2048, Number.NEGATIVE_INFINITY, 10)).toBe(10);
    expect(lerpQ10ToFloat(1024, 2048, Number.POSITIVE_INFINITY, 10)).toBe(20);
    expect(lerpQ10ToFloat(1024, 2048, Number.NaN, 10)).toBe(20);
  });
});

describe('PresentationDriver', () => {
  it('drives RAF loop with clamped dtMs, smoothed FPS, alpha clamping, idle fallback, and hook ordering', () => {
    const raf = new FakeRafHost();
    const source = new FakeFrameSource();
    const trace: string[] = [];
    const alphas: number[] = [];
    const infos: PresentationStepInfo[] = [];

    const driver = new PresentationDriver({
      source,
      rafHost: raf,
      onBeforeRender(info) {
        trace.push(`before:${info.nowMs}`);
      },
      onRender(frame, alpha, info) {
        trace.push(`render:t${frame.meta.tick}`);
        alphas.push(alpha);
        infos.push(info);
      },
      onIdle(info) {
        trace.push(`idle:${info.nowMs}`);
        infos.push(info);
      },
      onAfterRender(info) {
        trace.push(`after:${info.nowMs}`);
      },
    });

    // Idempotent start() schedules exactly 1 RAF
    driver.start();
    driver.start();
    expect(driver.isRunning()).toBe(true);
    expect(raf.pendingCount()).toBe(1);

    // Frame 1: no front frame -> onIdle runs with initial 60 FPS dt
    raf.flush(1000);
    expect(trace).toEqual(['before:1000', 'idle:1000', 'after:1000']);
    expect(infos[0]?.dtMs).toBeCloseTo(1000 / DEFAULT_INITIAL_FPS, 5);
    expect(infos[0]?.fps).toBeCloseTo(DEFAULT_INITIAL_FPS, 5);
    expect(raf.pendingCount()).toBe(1);

    // Frame 2: live frame with alpha=0.4 at +20ms -> dtMs=20, instantFps=50
    trace.length = 0;
    source.frame = makeFrame(1);
    source.frameKind = 'live';
    source.telemetry = makeTelemetry(1, 1);
    source.alpha = 0.4;
    raf.flush(1020);

    expect(trace).toEqual(['before:1020', 'render:t1', 'after:1020']);
    expect(source.lastAlphaNowMs).toBe(1020);
    expect(alphas).toEqual([0.4]);
    expect(infos[1]?.dtMs).toBe(20);
    expect(infos[1]?.dtSec).toBeCloseTo(0.02, 6);
    expect(infos[1]?.fps).toBeCloseTo(60 * 0.9 + 50 * 0.1, 5);

    // Frame 3: extreme dt spike (+500ms) clamps to DEFAULT_MAX_FRAME_DT_MS, alpha>1 clamps to 1
    source.alpha = 1.75;
    raf.flush(1520);
    expect(infos[2]?.dtMs).toBe(DEFAULT_MAX_FRAME_DT_MS);
    expect(alphas[1]).toBe(1);

    // Frame 4: regressive timestamp (-5ms) clamps to DEFAULT_MIN_FRAME_DT_MS, alpha<0 clamps to 0
    source.alpha = -0.25;
    raf.flush(1515);
    expect(infos[3]?.dtMs).toBe(DEFAULT_MIN_FRAME_DT_MS);
    expect(alphas[2]).toBe(0);

    // Stop cancels pending RAF and does not advance further
    driver.stop();
    expect(driver.isRunning()).toBe(false);
    expect(raf.pendingCount()).toBe(0);
    expect(raf.cancelledIds.length).toBe(1);
  });

  it('dedupes onLiveTick across repeated RAF repaints and suppresses seek/catchup frames', () => {
    const raf = new FakeRafHost();
    const source = new FakeFrameSource();
    const liveDispatches: Array<{ readonly session: number; readonly branch: number; readonly tick: number }> = [];
    let renderCount = 0;

    const driver = new PresentationDriver({
      source,
      rafHost: raf,
      onRender() {
        renderCount++;
      },
      onLiveTick(frame, telemetry) {
        liveDispatches.push({
          session: telemetry?.sessionId ?? 0,
          branch: frame.meta.branchId,
          tick: frame.meta.tick,
        });
      },
    });

    driver.start();

    // Init emits tick 0 with frameKind='seek' -> silent for onLiveTick
    source.frame = makeFrame(0, 0);
    source.frameKind = 'seek';
    source.telemetry = makeTelemetry(1, 0);
    raf.flush(100);
    expect(renderCount).toBe(1);
    expect(liveDispatches).toEqual([]);

    // Tick 1 live painted across 3 consecutive RAF frames -> fires onLiveTick exactly ONCE
    source.frame = makeFrame(1, 0);
    source.frameKind = 'live';
    source.telemetry = makeTelemetry(1, 1);
    raf.flush(116);
    raf.flush(132);
    raf.flush(148);
    expect(renderCount).toBe(4);
    expect(liveDispatches).toEqual([{ session: 1, branch: 0, tick: 1 }]);

    // Tick 2 live -> fires once
    source.frame = makeFrame(2, 0);
    source.telemetry = makeTelemetry(1, 2);
    raf.flush(164);
    expect(liveDispatches).toEqual([
      { session: 1, branch: 0, tick: 1 },
      { session: 1, branch: 0, tick: 2 },
    ]);

    // Catchup jump to tick 25 -> silent, updates watermark
    source.frame = makeFrame(25, 0);
    source.frameKind = 'catchup';
    source.telemetry = makeTelemetry(1, 25);
    raf.flush(180);
    expect(liveDispatches.length).toBe(2);

    // Next live tick 26 -> resumes immediately
    source.frame = makeFrame(26, 0);
    source.frameKind = 'live';
    source.telemetry = makeTelemetry(1, 26);
    raf.flush(196);
    expect(liveDispatches[2]).toEqual({ session: 1, branch: 0, tick: 26 });

    // Rewind seek back to tick 25 -> silent; next live tick 26 on branch 1 fires!
    source.frame = makeFrame(25, 1);
    source.frameKind = 'seek';
    source.telemetry = makeTelemetry(1, 25, 1);
    raf.flush(212);
    expect(liveDispatches.length).toBe(3);

    source.frame = makeFrame(26, 1);
    source.frameKind = 'live';
    source.telemetry = makeTelemetry(1, 26, 1);
    raf.flush(228);
    expect(liveDispatches[3]).toEqual({ session: 1, branch: 1, tick: 26 });

    // New session (sessionId=2) with same tick/branch -> fires!
    source.frame = makeFrame(26, 1);
    source.frameKind = 'live';
    source.telemetry = makeTelemetry(2, 26, 1);
    raf.flush(244);
    expect(liveDispatches[4]).toEqual({ session: 2, branch: 1, tick: 26 });

    driver.dispose();
  });

  it('routes render errors to onRenderError without killing the loop, and cleans up via dispose() and HMR', () => {
    const raf = new FakeRafHost();
    const source = new FakeFrameSource();
    source.frame = makeFrame(1);
    source.frameKind = 'live';
    source.telemetry = makeTelemetry(1, 1);

    const caught: unknown[] = [];
    let afterCalls = 0;
    const hmrCallbacks: Array<() => void> = [];
    const fakeHot: ViteHotLike = {
      dispose(cb) {
        hmrCallbacks.push(cb);
      },
    };

    const driver = new PresentationDriver({
      source,
      rafHost: raf,
      hot: fakeHot,
      onRender() {
        throw new Error('synthetic render fault');
      },
      onRenderError(err) {
        caught.push(err);
      },
      onAfterRender() {
        afterCalls++;
      },
    });

    driver.start();
    raf.flush(100);
    expect(caught.length).toBe(1);
    expect(afterCalls).toBe(1);
    expect(driver.isRunning()).toBe(true);
    expect(raf.pendingCount()).toBe(1);

    // HMR dispose cancels pending RAF and locks driver permanently
    expect(hmrCallbacks.length).toBe(1);
    for (const cb of hmrCallbacks) cb();
    expect(driver.isDisposed()).toBe(true);
    expect(driver.isRunning()).toBe(false);
    expect(raf.pendingCount()).toBe(0);

    // Subsequent start() / step() calls after dispose() are strict no-ops
    driver.start();
    driver.step(200);
    expect(driver.isRunning()).toBe(false);
    expect(caught.length).toBe(1);
    expect(afterCalls).toBe(1);
  });

  it('stops cleanly if disposed mid-frame from a callback and supports headless null rafHost', () => {
    const raf = new FakeRafHost();
    const source = new FakeFrameSource();
    source.frame = makeFrame(5);
    source.frameKind = 'live';
    source.telemetry = makeTelemetry(1, 5);

    let afterCalls = 0;
    const driver = new PresentationDriver({
      source,
      rafHost: raf,
      onRender() {
        driver.dispose();
      },
      onAfterRender() {
        afterCalls++;
      },
    });

    driver.start();
    raf.flush(50);
    expect(driver.isDisposed()).toBe(true);
    expect(driver.isRunning()).toBe(false);
    expect(raf.pendingCount()).toBe(0);
    expect(afterCalls).toBe(0);

    // Headless null rafHost works cleanly via manual step()
    let headlessRenders = 0;
    const headless = new PresentationDriver({
      source,
      rafHost: null,
      onRender() {
        headlessRenders++;
      },
    });
    headless.start();
    expect(headless.isRunning()).toBe(true);
    headless.step(100);
    expect(headlessRenders).toBe(1);
    headless.dispose();
    expect(headless.getFps()).toBeGreaterThan(0);
  });

  it('integrates directly with WorkerHost for interpolation alpha and live-tick deduping', () => {
    const nowMs = 1000;
    const raf = new FakeRafHost();

    interface StubCfg extends BaseSimConfig {
      readonly tickHz: number;
    }
    type StubCmd = BaseSimCommand;

    let onMsg:
      | ((event: {
          readonly data: WorkerToHostMessage<MockWorldDelta, MockHud, StubCmd>;
        }) => void)
      | null = null;
    const fakeWorker: WorkerLike<StubCfg, StubCmd, MockWorldDelta, MockHud> = {
      get onmessage() {
        return onMsg;
      },
      set onmessage(fn) {
        onMsg = fn;
      },
      onerror: null,
      postMessage(_msg: HostToWorkerMessage<StubCfg, StubCmd>) {},
      terminate() {},
    };

    const emitWorkerFrame = (
      sessionId: number,
      tick: number,
      frameKind: WorkerFrameKind,
      paused = false,
    ): void => {
      const msg: WorkerToHostMessage<MockWorldDelta, MockHud, StubCmd> = {
        type: 'frame',
        sessionId,
        frameKind,
        unitBuf: new ArrayBuffer(0),
        meta: makeFrame(tick).meta,
        telemetry: makeTelemetry(sessionId, tick, 0, paused),
      };
      onMsg?.({ data: msg });
    };

    const host = new WorkerHost<StubCfg, StubCmd, MockWorldDelta, MockHud>(fakeWorker, {
      tickHz: 20,
      now: () => nowMs,
    });
    const sessionId = host.init(1, { tickHz: 20 });

    const renderedAlphas: number[] = [];
    const liveTicks: number[] = [];
    const driver = new PresentationDriver({
      source: host,
      rafHost: raf,
      onRender(_frame, alpha) {
        renderedAlphas.push(alpha);
      },
      onLiveTick(frame) {
        liveTicks.push(frame.meta.tick);
      },
    });
    driver.start();

    // Init frame ('seek') at t=1000ms -> renders with alpha=1 when paused, silent onLiveTick
    emitWorkerFrame(sessionId, 0, 'seek', true);
    raf.flush(1000);
    expect(renderedAlphas).toEqual([1]);
    expect(liveTicks).toEqual([]);

    // Live tick 1 arrives at t=1000ms (unpaused); RAF at +25ms (half of 50ms tick) -> alpha=0.5
    emitWorkerFrame(sessionId, 1, 'live', false);
    raf.flush(1000 + DEFAULT_TICK_MS / 2);
    raf.flush(1000 + DEFAULT_TICK_MS);
    expect(renderedAlphas).toEqual([1, 0.5, 1]);
    expect(liveTicks).toEqual([1]);

    // Unhandled render throw without onRenderError marks driver stopped cleanly
    const throwingDriver = new PresentationDriver({
      source: host,
      rafHost: raf,
      onRender() {
        throw new Error('unhandled');
      },
    });
    throwingDriver.start();
    expect(() => raf.flush(1100)).toThrow('unhandled');
    expect(throwingDriver.isRunning()).toBe(false);

    driver.dispose();
    throwingDriver.dispose();
    host.dispose();
  });

  it('prevents duplicate RAF leaks on re-entrant stop/start, cancels 0-indexed handles, resists non-finite clocks, and forwards fresh null telemetry', () => {
    // 1. Re-entrant stop() + start() inside onRender must schedule exactly 1 RAF (no duplicate loop)
    const raf = new FakeRafHost();
    raf.nextId = 0; // Verify 0-indexed RAF handle is tracked and cancelled cleanly
    const source = new FakeFrameSource();
    source.frame = makeFrame(1);
    source.frameKind = 'live';
    source.telemetry = makeTelemetry(1, 1);

    let restarted = false;
    const afterTelemetries: Array<WorkerTelemetry | null> = [];
    const driver = new PresentationDriver({
      source,
      rafHost: raf,
      onRender() {
        if (!restarted) {
          restarted = true;
          driver.stop();
          driver.start();
        }
        // Clear telemetry mid-frame to ensure onAfterRender sees null (not stale pre-render telemetry)
        source.telemetry = null;
      },
      onAfterRender(_info, telemetry) {
        afterTelemetries.push(telemetry);
      },
    });

    driver.start();
    expect(raf.pendingCount()).toBe(1);
    raf.flush(100);
    expect(raf.pendingCount()).toBe(1);
    expect(afterTelemetries).toEqual([null]);

    // Cancel must work even when requestAnimationFrame returns handle 0
    driver.stop();
    expect(raf.pendingCount()).toBe(0);
    raf.nextId = 0;
    driver.start();
    expect(raf.pendingCount()).toBe(1);
    driver.stop();
    expect(raf.pendingCount()).toBe(0);
    expect(raf.cancelledIds).toContain(0);
    driver.dispose();

    // 2. Re-entrant stop() + start() followed by an uncaught throw must cancel the newly scheduled RAF
    const throwRaf = new FakeRafHost();
    const throwingDriver = new PresentationDriver({
      source,
      rafHost: throwRaf,
      onRender() {
        throwingDriver.stop();
        throwingDriver.start();
        throw new Error('boom after restart');
      },
    });
    throwingDriver.start();
    expect(() => throwRaf.flush(100)).toThrow('boom after restart');
    expect(throwingDriver.isRunning()).toBe(false);
    expect(throwRaf.pendingCount()).toBe(0);
    throwingDriver.dispose();

    // 3. Synchronous throw in requestAnimationFrame resets running=false
    const brokenRaf: PresentationRafHost = {
      requestAnimationFrame() {
        throw new Error('raf unavailable');
      },
      cancelAnimationFrame() {},
    };
    const brokenDriver = new PresentationDriver({
      source,
      rafHost: brokenRaf,
      onRender() {},
    });
    expect(() => brokenDriver.start()).toThrow('raf unavailable');
    expect(brokenDriver.isRunning()).toBe(false);
    brokenDriver.dispose();

    // 4. Non-finite now() and subnormal minFrameDtMs must never poison dtMs or fpsEma
    let nowCalls = 0;
    const finiteInfos: PresentationStepInfo[] = [];
    const clockDriver = new PresentationDriver({
      source,
      rafHost: null,
      minFrameDtMs: 1e-310,
      now: () => {
        nowCalls++;
        return Number.NaN;
      },
      onRender(_frame, _alpha, info) {
        finiteInfos.push(info);
      },
    });
    clockDriver.step();
    expect(nowCalls).toBe(1);
    clockDriver.step(Number.POSITIVE_INFINITY);
    clockDriver.step(20);
    for (const info of finiteInfos) {
      expect(Number.isFinite(info.dtMs)).toBe(true);
      expect(Number.isFinite(info.dtSec)).toBe(true);
      expect(Number.isFinite(info.fps)).toBe(true);
    }
    expect(Number.isFinite(clockDriver.getFps())).toBe(true);
    clockDriver.dispose();
  });
});
