import type { BaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import {
  LockstepClient,
  createLockstepClientAdapter,
  createLockstepHostBridge,
} from '@terribleturtles/ironstep/net';
import { DirectSimHost } from '@terribleturtles/ironstep/runtime';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LAB_CONFIG,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  LAB_REPLAY_CODEC,
  LAB_SIM_VERSION,
  LAB_TICK_HZ,
  LabSim,
  createLabInputCmd,
} from '../sim/labSim.ts';
import type { LabCommand, LabConfig, LabHud } from '../sim/labSim.ts';
import { FifoDelayQueue } from './fifoDelayQueue.ts';
import { LAB_PROTOCOL } from './protocol.ts';
import type { LabDigestSlot } from './protocol.ts';
import { VirtualLabRelay } from './virtualRelay.ts';

describe('FifoDelayQueue strict TCP/WS ordering under high jitter', () => {
  it('never inverts message delivery order across 300 jittery frames (220 ms RTT / 80 ms jitter)', () => {
    vi.useFakeTimers();
    try {
      let fakeNow = 1000;
      const q = new FifoDelayQueue(() => fakeNow);
      const delivered: number[] = [];

      // Deterministic alternating high/low jitter delays that previously caused setTimeout inversion
      const jitterPattern = [180, 40, 175, 35, 190, 30, 145, 75, 160, 50];
      for (let i = 0; i < 300; i += 1) {
        const delay = jitterPattern[i % jitterPattern.length] ?? 100;
        const seq = i;
        q.enqueue(delay, () => delivered.push(seq));
        fakeNow += 33;
        vi.advanceTimersByTime(33);
      }

      fakeNow += 1000;
      vi.advanceTimersByTime(1000);

      expect(delivered).toHaveLength(300);
      for (let i = 0; i < delivered.length; i += 1) {
        expect(delivered[i]).toBe(i);
      }
      q.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels pending deliveries cleanly on dispose', () => {
    vi.useFakeTimers();
    try {
      let fakeNow = 0;
      const q = new FifoDelayQueue(() => fakeNow);
      const delivered: number[] = [];
      q.enqueue(120, () => delivered.push(1));
      q.enqueue(140, () => delivered.push(2));
      q.dispose();
      fakeNow += 500;
      vi.advanceTimersByTime(500);
      expect(delivered).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels pending delayMs=0 microtasks when clear() is called', async () => {
    const q = new FifoDelayQueue(() => 100);
    const delivered: number[] = [];
    q.enqueue(0, () => delivered.push(1));
    q.clear();
    await Promise.resolve();
    expect(delivered).toEqual([]);
    q.dispose();
  });

  it('keeps 2P Ocean Lag Rollback (220 ms RTT / 35 ms jitter / autoInputDelay=false) zero-desync across 450+ ticks', async () => {
    vi.useFakeTimers();
    const relay = new VirtualLabRelay('ocean-soak', 1337, {
      rttMs: 220,
      jitterMs: 35,
      lossPct: 0,
    });
    const desyncAlerts: string[] = [];
    const packetEvents: number[] = [];

    const makePeer = () => {
      const sim = new LabSim();
      const bridge = createLockstepHostBridge<LabHud>();
      const host = new DirectSimHost<LabConfig, LabCommand, null, LabHud>(sim, {
        tickHz: LAB_TICK_HZ,
        onFrame: (f, t) => bridge.onFrame(f, t),
        onConfirmedTick: (e, t) => bridge.onConfirmedTick(e, t),
      });
      const adapter = createLockstepClientAdapter({
        protocol: LAB_PROTOCOL,
        replayCodec: LAB_REPLAY_CODEC,
        simVersion: LAB_SIM_VERSION,
        createDefaultConfig: () => DEFAULT_LAB_CONFIG,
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
        autoInputDelay: false,
        heartbeatIntervalTicks: 15,
        tabProbeTimeoutMs: 5,
        onDesyncBundleFrozen: () => {
          desyncAlerts.push('desync');
        },
      });
      bridge.attach(client);
      return { sim, host, client };
    };

    const p1 = makePeer();
    const p2 = makePeer();
    try {
      const c1 = p1.client.connect('ocean-soak', { seed: 1337, playerCount: 2 });
      await vi.advanceTimersByTimeAsync(100);
      await c1;
      const c2 = p2.client.connect('ocean-soak', {});
      await vi.advanceTimersByTimeAsync(100);
      await c2;

      const dirs = [INPUT_RIGHT, INPUT_DOWN, INPUT_LEFT, INPUT_UP];
      for (let step = 0; step < 160; step += 1) {
        if (step % 2 === 0) {
          p1.client.sendCommands([createLabInputCmd(1, dirs[step % dirs.length] ?? INPUT_RIGHT)]);
          packetEvents.push(1);
        }
        if (step % 3 === 0) {
          p2.client.sendCommands([createLabInputCmd(2, dirs[(step + 2) % dirs.length] ?? INPUT_LEFT)]);
          packetEvents.push(2);
        }
        await vi.advanceTimersByTimeAsync(100);
      }

      // Now hold steady with zero input changes for 2 seconds (~60 ticks):
      // EmptyInputPredictor must cause 0 false rollbacks once in-flight commands confirm.
      await vi.advanceTimersByTimeAsync(400);
      const rbBeforeSteady = p1.client.getRollbackNetMetrics()?.rollbackCount ?? 0;
      await vi.advanceTimersByTimeAsync(2000);
      const rbAfterSteady = p1.client.getRollbackNetMetrics()?.rollbackCount ?? 0;

      const t1 = p1.client.getRollbackNetMetrics()?.confirmedTick ?? 0;
      const t2 = p2.client.getRollbackNetMetrics()?.confirmedTick ?? 0;
      expect(t1).toBeGreaterThanOrEqual(450);
      expect(t2).toBeGreaterThanOrEqual(450);
      expect(packetEvents.length).toBeGreaterThan(100);
      expect(desyncAlerts).toEqual([]);
      expect(rbAfterSteady).toBe(rbBeforeSteady);
    } finally {
      p1.client.dispose();
      p1.host.dispose();
      p2.client.dispose();
      p2.host.dispose();
      relay.dispose();
      vi.useRealTimers();
    }
  });
});
