import { describe, expect, it } from 'vitest';
import type { BaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import {
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
} from '@terribleturtles/ironstep/net';
import { DirectSimHost } from '@terribleturtles/ironstep/runtime';
import type { RuntimeScheduler, RuntimeTimerHandle } from '@terribleturtles/ironstep/runtime';
import { RepeatLastCommandPredictor, digestsEqual } from '@terribleturtles/ironstep/sim';
import {
  DEFAULT_LAB_CONFIG,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  LAB_REPLAY_CODEC,
  LAB_SIM_VERSION,
  LAB_TICK_HZ,
  LabSim,
  createLabInputCmd,
  decodeLabConfig,
} from '../sim/labSim.ts';
import type { LabCommand, LabConfig, LabHud } from '../sim/labSim.ts';
import { LAB_PROTOCOL } from './protocol.ts';
import type { LabDigestSlot } from './protocol.ts';
import { VirtualLabRelay } from './virtualRelay.ts';
import type { VirtualRelayScheduler } from './virtualRelay.ts';

class DeterministicVirtualClock implements VirtualRelayScheduler, RuntimeScheduler {
  public currentMs = 1_000;
  private nextId = 1;
  private readonly timers = new Map<number, { dueMs: number; cb: () => void }>();

  public now(): number {
    return this.currentMs;
  }

  public setTimeout(cb: () => void, delayMs: number): RuntimeTimerHandle {
    const id = this.nextId++;
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
    this.timers.set(id, { dueMs: this.currentMs + safeDelay, cb });
    return { id };
  }

  public clearTimeout(handle: RuntimeTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public scheduleTimeout(cb: () => void, delayMs: number): () => void {
    const h = this.setTimeout(cb, delayMs);
    return () => this.clearTimeout(h);
  }

  public scheduleInterval(cb: () => void, intervalMs: number): () => void {
    let active = true;
    let h: RuntimeTimerHandle | null = null;
    const arm = (): void => {
      if (!active) return;
      h = this.setTimeout(() => {
        if (!active) return;
        cb();
        arm();
      }, intervalMs);
    };
    arm();
    return () => {
      active = false;
      if (h !== null) {
        this.clearTimeout(h);
        h = null;
      }
    };
  }

  public async advanceByAsync(ms: number, sliceMs = 10): Promise<void> {
    let remaining = Math.max(0, ms);
    const step = Math.max(1, sliceMs);
    while (remaining > 0) {
      const target = this.currentMs + Math.min(step, remaining);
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
      await Promise.resolve();
      await Promise.resolve();
      remaining -= Math.min(step, remaining);
    }
  }
}

describe('VirtualLabRelay timing, clamping, PRNG determinism, desync pause, close roster & rollback parity', () => {
  it('paces fractional 30.000 Hz ticks (90 ticks in 3000 ms), clamps desired > maxTick to maxTick, and uses seeded PRNG', async () => {
    const clock = new DeterministicVirtualClock();
    const relay = new VirtualLabRelay(
      'vr-timing',
      1337,
      { rttMs: 0, jitterMs: 0, lossPct: 0 },
      DEFAULT_LAB_CONFIG,
      { scheduler: clock, rngSeed: 0x12345678 },
    );

    const joinRes = await relay.fetchFn('http://virtual.lab/api/rooms/vr-timing/join', {
      method: 'POST',
    });
    const joinJson: unknown = await joinRes.json();
    const token =
      typeof joinJson === 'object' &&
      joinJson !== null &&
      'sessionToken' in joinJson &&
      typeof joinJson.sessionToken === 'string'
        ? joinJson.sessionToken
        : '';

    const seenTicks: number[] = [];
    const commandsByTick = new Map<number, readonly LabCommand[]>();
    const sock = await relay.openSocketFn('ws://virtual.lab/ws', [`token.${token}`], {
      onOpen: () => {},
      onClose: () => {},
      onError: () => {},
      onMessage: (raw) => {
        if (!(raw instanceof Uint8Array)) return;
        const frame = LAB_PROTOCOL.decodeServerWsFrame(raw, DEFAULT_LAB_CONFIG);
        if (frame.type === 'tick') {
          seenTicks.push(frame.tick);
          if (frame.commands.length > 0) {
            commandsByTick.set(frame.tick, frame.commands);
          }
        }
      },
    });
    await clock.advanceByAsync(0, 1);

    // Send a command targeting tick 999 (> currentTick + 8): MUST clamp to maxTick (8), NOT snap backward to minTick (1)
    sock.send(
      LAB_PROTOCOL.encodeClientCommandsFrame(
        {
          branchId: 0,
          tick: 999,
          commands: [createLabInputCmd(1, INPUT_RIGHT, 999)],
        },
        DEFAULT_LAB_CONFIG,
      ),
    );

    // Advance exactly 3,000 ms at 30.000 Hz -> exactly 90 ticks (old Math.round(1000/30)=33ms gave 90/91 with +1.01% drift!)
    await clock.advanceByAsync(3_000, 10);
    expect(relay.getCurrentTick()).toBe(90);
    expect(seenTicks.length).toBe(90);
    // Clamped command landed on tick 8 (maxTick), not tick 1 (minTick)
    expect(commandsByTick.get(1)).toBeUndefined();
    expect(commandsByTick.get(8)?.[0]?.mask).toBe(INPUT_RIGHT);

    sock.close();
    relay.dispose();

    // Seeded PRNG produces identical packet-loss sequences across independent relays
    const rA = new VirtualLabRelay(
      'seed-a',
      42,
      { rttMs: 80, jitterMs: 25, lossPct: 25 },
      DEFAULT_LAB_CONFIG,
      { scheduler: clock, rngSeed: 999 },
    );
    const rB = new VirtualLabRelay(
      'seed-b',
      42,
      { rttMs: 80, jitterMs: 25, lossPct: 25 },
      DEFAULT_LAB_CONFIG,
      { scheduler: clock, rngSeed: 999 },
    );
    const seqA = Array.from({ length: 64 }, () => rA.shouldDropPacket());
    const seqB = Array.from({ length: 64 }, () => rB.shouldDropPacket());
    expect(seqA).toEqual(seqB);
    expect(seqA.some(Boolean)).toBe(true);
    expect(seqA.some((v) => !v)).toBe(true);
    rA.dispose();
    rB.dispose();
  });

  it('broadcasts updated PEER_ROSTER on peer close and pauses metronome on heartbeat desync', async () => {
    const clock = new DeterministicVirtualClock();
    const relay = new VirtualLabRelay(
      'vr-lifecycle',
      1337,
      { rttMs: 0, jitterMs: 0, lossPct: 0 },
      DEFAULT_LAB_CONFIG,
      { scheduler: clock, rngSeed: 77 },
    );

    const join1: unknown = await (await relay.fetchFn('http://virtual.lab/join')).json();
    const join2: unknown = await (await relay.fetchFn('http://virtual.lab/join')).json();
    const tok1 =
      typeof join1 === 'object' && join1 !== null && 'sessionToken' in join1 && typeof join1.sessionToken === 'string'
        ? join1.sessionToken
        : '';
    const tok2 =
      typeof join2 === 'object' && join2 !== null && 'sessionToken' in join2 && typeof join2.sessionToken === 'string'
        ? join2.sessionToken
        : '';

    const p1Rosters: number[] = [];
    const p1Pauses: boolean[] = [];
    const p1Desyncs: number[] = [];

    const s1 = await relay.openSocketFn('ws://virtual.lab/ws', [`token.${tok1}`], {
      onOpen: () => {},
      onClose: () => {},
      onError: () => {},
      onMessage: (raw) => {
        if (!(raw instanceof Uint8Array)) return;
        const frame = LAB_PROTOCOL.decodeServerWsFrame(raw, DEFAULT_LAB_CONFIG);
        if (frame.type === 'peerRoster') p1Rosters.push(frame.connectedMask);
        if (frame.type === 'pauseState') p1Pauses.push(frame.paused);
        if (frame.type === 'desyncAlert') p1Desyncs.push(frame.tick);
      },
    });
    const s2 = await relay.openSocketFn('ws://virtual.lab/ws', [`token.${tok2}`], {
      onOpen: () => {},
      onClose: () => {},
      onError: () => {},
      onMessage: () => {},
    });

    await clock.advanceByAsync(200, 10);
    expect(p1Rosters[p1Rosters.length - 1]).toBe(0b11);

    // Send mismatched heartbeats at tick 5 -> must alert, pause metronome, and broadcast pauseState(true)
    const simClean = new LabSim();
    const simDrifted = new LabSim();
    simClean.init(1337, DEFAULT_LAB_CONFIG);
    simDrifted.init(1337, DEFAULT_LAB_CONFIG);
    simDrifted.injectLocalDrift(1);

    s1.send(
      LAB_PROTOCOL.encodeClientHeartbeatFrame({
        branchId: 0,
        tick: 5,
        hashes: simClean.hash(),
        matchStatus: 0,
      }),
    );
    s2.send(
      LAB_PROTOCOL.encodeClientHeartbeatFrame({
        branchId: 0,
        tick: 5,
        hashes: simDrifted.hash(),
        matchStatus: 0,
      }),
    );
    await clock.advanceByAsync(20, 5);
    expect(p1Desyncs).toEqual([5]);
    expect(relay.isPaused()).toBe(true);
    expect(p1Pauses[p1Pauses.length - 1]).toBe(true);

    const tickAtDesync = relay.getCurrentTick();
    await clock.advanceByAsync(500, 20);
    expect(relay.getCurrentTick()).toBe(tickAtDesync);

    // Closing peer 2 must broadcast PEER_ROSTER with connectedMask = 0b01 to peer 1
    s2.close();
    await clock.advanceByAsync(20, 5);
    expect(p1Rosters[p1Rosters.length - 1]).toBe(0b01);

    s1.close();
    relay.dispose();
  });

  it('converges 2 rollback peers over VirtualLabRelay under RTT/jitter with real rollbacks (rbBeforeSteady > 0) and exact confirmed digest parity', async () => {
    const clock = new DeterministicVirtualClock();
    const relay = new VirtualLabRelay(
      'vr-rollback',
      1337,
      { rttMs: 120, jitterMs: 30, lossPct: 10 },
      DEFAULT_LAB_CONFIG,
      { scheduler: clock, rngSeed: 0xc0ffee },
    );

    const adapter = createLockstepClientAdapter({
      protocol: LAB_PROTOCOL,
      replayCodec: LAB_REPLAY_CODEC,
      simVersion: LAB_SIM_VERSION,
      createDefaultConfig: () => DEFAULT_LAB_CONFIG,
    });

    const makePeer = () => {
      const sim = new LabSim();
      const bridge = createLockstepHostBridge<LabHud>();
      const confirmedHuds: LabHud[] = [];
      const host = new DirectSimHost<LabConfig, LabCommand, null, LabHud>(sim, {
        scheduler: clock,
        tickHz: LAB_TICK_HZ,
        rollback: { inputPredictor: new RepeatLastCommandPredictor<LabCommand>() },
        onFrame: (f, tel) => bridge.onFrame(f, tel),
        onConfirmedTick: (ev, tel) => {
          bridge.onConfirmedTick(ev, tel);
          if (ev.hud !== undefined) confirmedHuds.push(ev.hud);
        },
      });
      const client = new LockstepClient<
        LabConfig,
        LabCommand,
        BaseJoinRoomRequest,
        LabDigestSlot,
        number
      >(host, adapter, {
        baseOrigin: 'http://virtual.lab',
        fetchFn: relay.fetchFn,
        openSocketFn: relay.openSocketFn,
        syncMode: 'rollback',
        rollback: { maxRollbackFrames: 24, inputDelayTicks: 0 },
        autoInputDelay: true,
        heartbeatIntervalTicks: 15,
        tabProbeTimeoutMs: 0,
        createTabChannel: () => null,
        now: () => clock.now(),
        scheduleTimeout: (cb, ms) => clock.scheduleTimeout(cb, ms),
        scheduleInterval: (cb, ms) => clock.scheduleInterval(cb, ms),
        p2p: {
          enabled: false,
        },
      });
      bridge.attach(client);
      return { sim, host, bridge, client, confirmedHuds };
    };

    const p1 = makePeer();
    const p2 = makePeer();
    try {
      await p1.client.connect('vr-rollback', { seed: 1337, playerCount: 2 });
      await p2.client.connect('vr-rollback', { playerCount: 2 });
      await clock.advanceByAsync(500, 10);

      // Drive active opposing inputs so rollback mispredictions actually occur
      const masks = [INPUT_RIGHT, INPUT_DOWN, INPUT_LEFT, INPUT_RIGHT | INPUT_DOWN];
      for (let i = 0; i < 16; i += 1) {
        p1.client.sendCommands([createLabInputCmd(1, masks[i % masks.length] ?? INPUT_RIGHT)]);
        p2.client.sendCommands([createLabInputCmd(2, masks[(i + 2) % masks.length] ?? INPUT_LEFT)]);
        await clock.advanceByAsync(120, 10);
      }

      const rbBeforeSteady =
        (p1.client.getRollbackNetMetrics()?.rollbackCount ?? 0) +
        (p2.client.getRollbackNetMetrics()?.rollbackCount ?? 0);
      expect(rbBeforeSteady).toBeGreaterThan(0);
      expect(p1.confirmedHuds.length).toBeGreaterThan(0);
      expect(p2.confirmedHuds.length).toBeGreaterThan(0);

      // Let in-flight commands settle, then run steady-state idle ticks: monotonic FIFO WS must produce 0 extra rollbacks
      await clock.advanceByAsync(600, 10);
      const rbAtSteadyStart =
        (p1.client.getRollbackNetMetrics()?.rollbackCount ?? 0) +
        (p2.client.getRollbackNetMetrics()?.rollbackCount ?? 0);
      await clock.advanceByAsync(800, 10);
      const rbAfterSteady =
        (p1.client.getRollbackNetMetrics()?.rollbackCount ?? 0) +
        (p2.client.getRollbackNetMetrics()?.rollbackCount ?? 0);
      expect(rbAfterSteady).toBe(rbAtSteadyStart);

      // Pause to snap both peers to confirmedTick and verify bit-exact StateDigest parity
      p1.client.sendPause(true);
      await clock.advanceByAsync(800, 10);

      expect(p1.host.getTelemetry()?.clockMode).toBe('rollback');
      expect(p2.host.getTelemetry()?.clockMode).toBe('rollback');
      expect(p1.host.getConfirmedTick()).toBeGreaterThan(40);
      expect(p1.host.getConfirmedTick()).toBe(p2.host.getConfirmedTick());
      expect(digestsEqual(p1.sim.hash(), p2.sim.hash())).toBe(true);
    } finally {
      p1.bridge.detach();
      p2.bridge.detach();
      p1.client.dispose();
      p2.client.dispose();
      p1.host.dispose();
      p2.host.dispose();
      relay.dispose();
    }
  });

  it('paces exact 20.000 Hz ticks (60 ticks in 3000 ms) and maintains bit-exact 20 Hz lockstep parity', async () => {
    const clock = new DeterministicVirtualClock();
    const cfg20 = decodeLabConfig(new Uint8Array([20, 2]));
    const relay = new VirtualLabRelay(
      'vr-20hz-lockstep',
      1337,
      { rttMs: 60, jitterMs: 10, lossPct: 0 },
      cfg20,
      { scheduler: clock, rngSeed: 0x20202020 },
    );

    const makePeer = () => {
      const sim = new LabSim();
      const bridge = createLockstepHostBridge<LabHud>();
      const host = new DirectSimHost<LabConfig, LabCommand, null, LabHud>(sim, {
        tickHz: cfg20.tickHz,
        scheduler: clock,
        onFrame: (frame, tel) => bridge.onFrame(frame, tel),
        onConfirmedTick: (ev, tel) => bridge.onConfirmedTick(ev, tel),
      });
      const adapter = createLockstepClientAdapter({
        protocol: LAB_PROTOCOL,
        replayCodec: LAB_REPLAY_CODEC,
        simVersion: LAB_SIM_VERSION,
        createDefaultConfig: () => cfg20,
      });
      const client = new LockstepClient<
        LabConfig,
        LabCommand,
        BaseJoinRoomRequest,
        LabDigestSlot,
        number
      >(host, adapter, {
        baseOrigin: 'http://virtual.lab',
        fetchFn: relay.fetchFn,
        openSocketFn: relay.openSocketFn,
        syncMode: 'lockstep',
        heartbeatIntervalTicks: 10,
        tabProbeTimeoutMs: 0,
        createTabChannel: () => null,
        now: () => clock.now(),
        scheduleTimeout: (cb, ms) => clock.scheduleTimeout(cb, ms),
        scheduleInterval: (cb, ms) => clock.scheduleInterval(cb, ms),
        p2p: { enabled: false },
      });
      bridge.attach(client);
      return { sim, host, bridge, client };
    };

    const p1 = makePeer();
    const p2 = makePeer();
    try {
      await p1.client.connect('vr-20hz-lockstep', { seed: 1337, playerCount: 2 });
      await p2.client.connect('vr-20hz-lockstep', { playerCount: 2 });
      await clock.advanceByAsync(0, 1);

      p1.client.sendCommands([createLabInputCmd(1, INPUT_RIGHT)]);
      p2.client.sendCommands([createLabInputCmd(2, INPUT_DOWN)]);
      await clock.advanceByAsync(3_000, 10);

      expect(relay.getCurrentTick()).toBe(60);

      p1.client.sendPause(true);
      await clock.advanceByAsync(400, 10);
      expect(p1.host.getTelemetry()?.tick).toBe(p2.host.getTelemetry()?.tick);
      expect(p1.host.getTelemetry()?.tick).toBeGreaterThanOrEqual(55);
      expect(digestsEqual(p1.sim.hash(), p2.sim.hash())).toBe(true);
    } finally {
      p1.bridge.detach();
      p2.bridge.detach();
      p1.client.dispose();
      p2.client.dispose();
      p1.host.dispose();
      p2.host.dispose();
      relay.dispose();
    }
  });
});
