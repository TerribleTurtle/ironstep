import { describe, expect, it } from 'vitest';
import {
  ARENA_CMD_CODEC,
  ARENA_CMD_IMPULSE,
  ARENA_CMD_TOGGLE_WALL,
  ARENA_DIGEST_LABELS,
  ARENA_PROTOCOL,
  BenchmarkArenaSim,
  ChaosCluster,
  decodeArenaConfig,
} from '../benchmarks/chaosHarness.ts';
import type {
  ArenaConfig,
  ArenaTickHz,
  ChaosPeerHandle,
  PeerLinkImpairment,
} from '../benchmarks/chaosHarness.ts';
import type { LockstepSyncMode } from './net/index.ts';
import { replayBugBundle } from './runtime/index.ts';
import { Prng, digestsEqual } from './sim/index.ts';
import type { StateDigest } from './sim/index.ts';

const EXPECTED_DISCONNECT_ERROR_RE = /closed|disconnect|cell-drop|chaos-drop|1006|socket/i;

function assertOnlyExpectedDisconnectErrors(
  errors: readonly string[],
  label: string,
): void {
  expect(errors.length, `${label} expected disconnect error`).toBeGreaterThanOrEqual(1);
  for (const msg of errors) {
    expect(
      EXPECTED_DISCONNECT_ERROR_RE.test(msg),
      `${label} unexpected non-disconnect pre-reconnect error: ${msg}`,
    ).toBe(true);
  }
}

async function pauseAndConverge(
  cluster: ChaosCluster,
  peers: readonly ChaosPeerHandle[],
  settleMs = 1_200,
): Promise<{
  readonly tick: number;
  readonly branchId: number;
  readonly hashes: StateDigest;
}> {
  const hostPeer = peers.find((p) => p.client.getState().role === 'host') ?? peers[0];
  if (hostPeer === undefined) {
    throw new Error('pauseAndConverge requires at least one peer');
  }
  hostPeer.client.sendPause(true);
  await cluster.clock.advanceByAsync(settleMs, 20);

  const states = peers.map((p) => p.client.getState());
  const expectedBranch = states[0]?.branchId ?? 0;
  const expectedTick = states[0]?.appliedTick ?? 0;

  for (let i = 0; i < peers.length; i += 1) {
    const peer = peers[i];
    const st = states[i];
    if (peer === undefined || st === undefined) continue;
    expect(peer.errors, `peer ${peer.key} unexpected runtime/client errors`).toEqual([]);
    expect(st.phase, `peer ${peer.key} phase`).toBe('connected');
    expect(st.paused, `peer ${peer.key} paused`).toBe(true);
    expect(st.desyncAlert, `peer ${peer.key} unexpected desync`).toBeNull();
    expect(st.branchId, `peer ${peer.key} branch mismatch`).toBe(expectedBranch);
    expect(st.appliedTick, `peer ${peer.key} appliedTick mismatch`).toBe(
      expectedTick,
    );
  }

  const exports = await Promise.all(peers.map((p) => p.host.exportState()));
  const ref = exports[0];
  if (ref === undefined) {
    throw new Error('Expected exported state from reference peer');
  }
  for (let i = 1; i < exports.length; i += 1) {
    const other = exports[i];
    expect(other).toBeDefined();
    if (other !== undefined) {
      expect(other.tick, `peer ${peers[i]?.key} exported tick`).toBe(ref.tick);
      expect(
        digestsEqual(ref.hashes, other.hashes),
        `peer ${peers[i]?.key} digest diverged at tick ${ref.tick}`,
      ).toBe(true);
    }
  }

  return { tick: expectedTick, branchId: expectedBranch, hashes: ref.hashes };
}

async function verifyCleanBugBundleReplay(
  cluster: ChaosCluster,
  converged: {
    readonly tick: number;
    readonly branchId: number;
    readonly hashes: StateDigest;
  },
): Promise<void> {
  const bundle = await cluster.exportServerBugBundle();
  expect(bundle.desync).toBeNull();
  expect(bundle.branchId).toBe(converged.branchId);
  expect(bundle.currentTick).toBe(converged.tick);

  const replayed = replayBugBundle({
    bundle,
    createSim: () => new BenchmarkArenaSim(),
    decodeConfig: decodeArenaConfig,
    decodeReplayCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
    digestSlotLabels: ARENA_DIGEST_LABELS,
  });
  expect(replayed.hasDrift).toBe(false);
  expect(replayed.replayedTick).toBe(converged.tick);
  expect(
    digestsEqual(replayed.finalHashes, converged.hashes),
    'live peers must match canonical tick-0 headless replay digest',
  ).toBe(true);
  expect(replayed.verdict === 'clean' || replayed.verdict === 'no_reference_hashes').toBe(
    true,
  );
}

describe('Phase 2 Headless Network-Chaos Soak, Fuzz & Desync Verdict Suite', () => {
  it('converges 4P lockstep WS-only under 0-250 ms RTT, 0-60 ms jitter, burst stalls, and mid-match reconnect', async () => {
    const config: ArenaConfig = {
      tickHz: 20,
      playerCount: 4,
      entityCount: 64,
      gridWidth: 32,
      gridHeight: 32,
      enableSpatial: true,
    };
    const cluster = new ChaosCluster({
      roomId: 'chaos-4p-lockstep',
      seed: 0x10203040,
      chaosSeed: 101,
      config,
    });

    try {
      const profiles: readonly PeerLinkImpairment[] = [
        { rttMs: 0, jitterMs: 0 },
        { rttMs: 90, jitterMs: 25 },
        { rttMs: 180, jitterMs: 45 },
        { rttMs: 250, jitterMs: 60 },
      ];
      const peers: ChaosPeerHandle[] = [];
      for (let i = 0; i < 4; i += 1) {
        peers.push(
          await cluster.addPeer({
            key: `p${i + 1}`,
            displayName: `Peer${i + 1}`,
            impairment: profiles[i] ?? { rttMs: 0, jitterMs: 0 },
            syncMode: 'lockstep',
            p2p: false,
            snapshotUploadIntervalTicks: 40,
          }),
        );
      }

      const rng = new Prng(9001);
      // Phase A: active inputs + wall toggles
      for (let step = 0; step < 25; step += 1) {
        const actor = peers[step % 4];
        if (actor !== undefined) {
          const slot = actor.client.getState().slot;
          actor.client.sendCommands([
            step % 7 === 0
              ? {
                  tick: 0,
                  seq: 0,
                  playerId: slot,
                  kind: ARENA_CMD_TOGGLE_WALL,
                  argA: rng.nextRange(2, 28),
                  argB: rng.nextRange(2, 28),
                }
              : {
                  tick: 0,
                  seq: 0,
                  playerId: slot,
                  kind: ARENA_CMD_IMPULSE,
                  argA: rng.nextRange(-64, 65),
                  argB: rng.nextRange(-64, 65),
                },
          ]);
        }
        await cluster.clock.advanceByAsync(120, 20);
      }

      // Phase B: 450 ms burst stall on P3 + sudden socket drop on P4
      cluster.wsProxy.triggerBurstStall('p3', 450);
      expect(cluster.wsProxy.forceDropSocket('p4', 1006, 'cell-drop')).toBe(true);
      await cluster.clock.advanceByAsync(700, 20);

      // Keep sending commands while P4 is offline
      const p1 = peers[0];
      const p2 = peers[1];
      if (p1 !== undefined && p2 !== undefined) {
        p1.client.sendCommands([
          { tick: 0, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 40, argB: -20 },
        ]);
        p2.client.sendCommands([
          { tick: 0, seq: 0, playerId: 2, kind: ARENA_CMD_TOGGLE_WALL, argA: 10, argB: 10 },
        ]);
      }
      await cluster.clock.advanceByAsync(600, 20);

      // Phase C: mid-match reconnect for P4 using its stored session token
      const p4 = peers[3];
      expect(p4?.getStoredToken()).not.toBeNull();
      // Expected disconnect error from intentional forceDropSocket('p4') — must not mask unrelated errors
      if (p4 !== undefined) {
        assertOnlyExpectedDisconnectErrors(p4.errors, 'p4');
        p4.errors.length = 0;
      }
      await p4?.reconnect(cluster.roomId);

      // Continue ticking after reconnect
      for (let step = 0; step < 12; step += 1) {
        const actor = peers[step % 4];
        if (actor !== undefined) {
          actor.client.sendCommands([
            {
              tick: 0,
              seq: 0,
              playerId: actor.client.getState().slot,
              kind: ARENA_CMD_IMPULSE,
              argA: (step % 2 === 0 ? 1 : -1) * 18,
              argB: 12,
            },
          ]);
        }
        await cluster.clock.advanceByAsync(100, 20);
      }

      const converged = await pauseAndConverge(cluster, peers, 1_500);
      expect(converged.tick).toBeGreaterThanOrEqual(80);
      expect(cluster.counters.wsS2cFrames).toBeGreaterThan(200);
      await verifyCleanBugBundleReplay(cluster, converged);
    } finally {
      await cluster.close();
    }
  });

  it('converges 4P rollback + WebRTC P2P under 40-250 ms RTT, 10-60 ms jitter, 15% P2P loss, burst stalls, and mid-match ICE failure fallback', async () => {
    const config: ArenaConfig = {
      tickHz: 30,
      playerCount: 4,
      entityCount: 48,
      gridWidth: 32,
      gridHeight: 32,
      enableSpatial: true,
    };
    const cluster = new ChaosCluster({
      roomId: 'chaos-4p-rollback-p2p',
      seed: 0x55aa33cc,
      chaosSeed: 202,
      config,
    });

    try {
      const profiles: readonly PeerLinkImpairment[] = [
        { rttMs: 40, jitterMs: 10, p2pLossRate: 0.15 },
        { rttMs: 120, jitterMs: 30, p2pLossRate: 0.15 },
        { rttMs: 190, jitterMs: 45, p2pLossRate: 0.15 },
        { rttMs: 250, jitterMs: 60, p2pLossRate: 0.15 },
      ];
      const peers: ChaosPeerHandle[] = [];
      for (let i = 0; i < 4; i += 1) {
        peers.push(
          await cluster.addPeer({
            key: `rp${i + 1}`,
            displayName: `Roll${i + 1}`,
            impairment: profiles[i] ?? { rttMs: 80, jitterMs: 20, p2pLossRate: 0.1 },
            syncMode: 'rollback',
            p2p: true,
            autoInputDelay: true,
            maxRollbackFrames: 24,
            snapshotUploadIntervalTicks: 60,
          }),
        );
      }

      // Let WebRTC offer/answer/ICE + CLOCK_PING warm up
      await cluster.clock.advanceByAsync(1_200, 20);

      const rng = new Prng(4421);
      for (let step = 0; step < 45; step += 1) {
        const actor = peers[step % 4];
        if (actor !== undefined) {
          actor.client.sendCommands([
            {
              tick: 0,
              seq: 0,
              playerId: actor.client.getState().slot,
              kind: ARENA_CMD_IMPULSE,
              argA: rng.nextRange(-50, 51),
              argB: rng.nextRange(-50, 51),
            },
          ]);
        }

        if (step === 15) {
          cluster.wsProxy.triggerBurstStall('rp2', 350);
          cluster.rtcFabric.triggerSlotStall(2, 350);
        }
        if (step === 28) {
          // Force direct P2P ICE failure between Slot 1 and Slot 4 -> seamless WS fallback
          expect(cluster.rtcFabric.failPairIce(1, 4)).toBeGreaterThan(0);
        }

        await cluster.clock.advanceByAsync(90, 20);
      }

      const converged = await pauseAndConverge(cluster, peers, 1_800);
      expect(converged.tick).toBeGreaterThanOrEqual(120);
      expect(cluster.counters.p2pFramesSent).toBeGreaterThan(20);
      expect(cluster.counters.p2pFramesDelivered).toBeGreaterThan(10);
      expect(cluster.counters.p2pFramesDropped).toBeGreaterThan(0);
      for (const peer of peers) {
        const tel = peer.host.getTelemetry();
        expect(tel?.clockMode, `peer ${peer.key} clockMode`).toBe('rollback');
        expect(tel?.rollback?.rollbackCount ?? 0, `peer ${peer.key} rollbackCount`).toBeGreaterThan(0);
        expect(tel?.rollback?.mispredictionCount ?? 0, `peer ${peer.key} mispredictionCount`).toBeGreaterThan(0);
        expect(tel?.rollback?.maxRollbackDepth ?? 0, `peer ${peer.key} maxRollbackDepth`).toBeGreaterThan(0);
      }

      await verifyCleanBugBundleReplay(cluster, converged);
    } finally {
      await cluster.close();
    }
  });

  it('hydrates late-joining player and spectator mid-match via snapshot + catchup under impaired RTT/jitter', async () => {
    const config: ArenaConfig = {
      tickHz: 20,
      playerCount: 3,
      entityCount: 64,
      gridWidth: 32,
      gridHeight: 32,
      enableSpatial: true,
    };
    const cluster = new ChaosCluster({
      roomId: 'chaos-late-join',
      seed: 0x77771111,
      chaosSeed: 303,
      config,
    });

    try {
      const p1 = await cluster.addPeer({
        key: 'lj1',
        displayName: 'Host',
        impairment: { rttMs: 40, jitterMs: 10 },
        syncMode: 'lockstep',
        snapshotUploadIntervalTicks: 40,
      });
      const p2 = await cluster.addPeer({
        key: 'lj2',
        displayName: 'Guest2',
        impairment: { rttMs: 120, jitterMs: 30 },
        syncMode: 'lockstep',
        snapshotUploadIntervalTicks: 40,
      });

      // Advance > 130 ticks (~6.5 s virtual time) so verified snapshots are persisted
      for (let i = 0; i < 35; i += 1) {
        const actor = i % 2 === 0 ? p1 : p2;
        actor.client.sendCommands([
          i % 10 === 0
            ? {
                tick: 0,
                seq: 0,
                playerId: actor.client.getState().slot,
                kind: ARENA_CMD_TOGGLE_WALL,
                argA: 5 + (i % 15),
                argB: 8 + (i % 12),
              }
            : {
                tick: 0,
                seq: 0,
                playerId: actor.client.getState().slot,
                kind: ARENA_CMD_IMPULSE,
                argA: 22,
                argB: -14,
              },
        ]);
        await cluster.clock.advanceByAsync(200, 20);
      }

      const roomCore = await cluster.server.getOrOpenRoom(cluster.roomId);
      const inspection = await roomCore.getRoomInspection();
      expect(inspection.snapshotTicks.length).toBeGreaterThanOrEqual(2);

      // Late-join active player 3 and spectator under 160 ms RTT / 40 ms jitter
      const p3 = await cluster.addPeer({
        key: 'lj3',
        displayName: 'LateGuest3',
        impairment: { rttMs: 160, jitterMs: 40 },
        syncMode: 'lockstep',
        snapshotUploadIntervalTicks: 40,
      });
      const spec = await cluster.addPeer({
        key: 'ljspec',
        displayName: 'LateSpec',
        spectator: true,
        impairment: { rttMs: 180, jitterMs: 45 },
        syncMode: 'lockstep',
      });

      expect(p3.client.getState().hydratedSnapshotTick).not.toBeNull();
      expect(spec.client.getState().hydratedSnapshotTick).not.toBeNull();
      expect(spec.client.getState().role).toBe('spectator');

      // Late joiner issues commands and everyone runs together
      for (let i = 0; i < 15; i += 1) {
        p3.client.sendCommands([
          { tick: 0, seq: 0, playerId: 3, kind: ARENA_CMD_IMPULSE, argA: -15, argB: 30 },
        ]);
        await cluster.clock.advanceByAsync(150, 20);
      }

      const converged = await pauseAndConverge(cluster, [p1, p2, p3, spec], 1_400);
      expect(converged.tick).toBeGreaterThanOrEqual(160);
      await verifyCleanBugBundleReplay(cluster, converged);
    } finally {
      await cluster.close();
    }
  });

  it('survives back-to-back majority-vote rewind storms (declined + multi-branch commits) with bit-exact convergence', async () => {
    const config: ArenaConfig = {
      tickHz: 20,
      playerCount: 3,
      entityCount: 48,
      gridWidth: 32,
      gridHeight: 32,
      enableSpatial: true,
    };
    const cluster = new ChaosCluster({
      roomId: 'chaos-rewind-storm',
      seed: 0x31415926,
      chaosSeed: 404,
      config,
    });

    try {
      const p1 = await cluster.addPeer({
        key: 'rw1',
        displayName: 'RW1',
        impairment: { rttMs: 40, jitterMs: 10 },
        syncMode: 'lockstep',
        snapshotUploadIntervalTicks: 40,
      });
      const p2 = await cluster.addPeer({
        key: 'rw2',
        displayName: 'RW2',
        impairment: { rttMs: 110, jitterMs: 25 },
        syncMode: 'lockstep',
        snapshotUploadIntervalTicks: 40,
      });
      const p3 = await cluster.addPeer({
        key: 'rw3',
        displayName: 'RW3',
        impairment: { rttMs: 180, jitterMs: 40 },
        syncMode: 'lockstep',
        snapshotUploadIntervalTicks: 40,
      });
      const peers = [p1, p2, p3] as const;

      // Run to tick ~80
      for (let i = 0; i < 20; i += 1) {
        peers[i % 3]?.client.sendCommands([
          {
            tick: 0,
            seq: 0,
            playerId: (i % 3) + 1,
            kind: ARENA_CMD_IMPULSE,
            argA: 15,
            argB: -9,
          },
        ]);
        await cluster.clock.advanceByAsync(200, 20);
      }

      // Storm 1: Propose rewind then cancel/decline -> branchId remains 0
      expect(p1.client.requestRewind(35, false, 'manual')).toBe(true);
      await cluster.clock.advanceByAsync(350, 20);
      expect(p2.client.cancelOrDeclineRewind()).toBe(true);
      await cluster.clock.advanceByAsync(400, 20);
      expect(p1.client.getState().branchId).toBe(0);

      // Storm 2: Majority vote (P1 + P2) -> branch 0 -> 1
      expect(p1.client.requestRewind(30, false, 'manual')).toBe(true);
      await cluster.clock.advanceByAsync(350, 20);
      expect(p2.client.approvePendingRewind()).toBe(true);
      await cluster.clock.advanceByAsync(700, 20);
      for (const peer of peers) {
        expect(peer.client.getState().branchId).toBe(1);
      }

      // New divergent commands on branch 1
      for (let i = 0; i < 10; i += 1) {
        p3.client.sendCommands([
          { tick: 0, seq: 0, playerId: 3, kind: ARENA_CMD_IMPULSE, argA: -32, argB: 24 },
        ]);
        await cluster.clock.advanceByAsync(180, 20);
      }

      // Storm 3: Back-to-back majority vote (P2 + P3) -> branch 1 -> 2
      expect(p2.client.requestRewind(20, false, 'manual')).toBe(true);
      await cluster.clock.advanceByAsync(400, 20);
      expect(p3.client.approvePendingRewind()).toBe(true);
      await cluster.clock.advanceByAsync(700, 20);
      for (const peer of peers) {
        expect(peer.client.getState().branchId).toBe(2);
      }

      // Storm 4: Rapid second jump (P3 + P1) -> branch 2 -> 3
      await cluster.clock.advanceByAsync(800, 20);
      expect(p3.client.requestRewind(10, false, 'manual')).toBe(true);
      await cluster.clock.advanceByAsync(400, 20);
      expect(p1.client.approvePendingRewind()).toBe(true);
      await cluster.clock.advanceByAsync(700, 20);

      // Post-storm fresh commands on branch 3
      for (let i = 0; i < 10; i += 1) {
        peers[i % 3]?.client.sendCommands([
          {
            tick: 0,
            seq: 0,
            playerId: (i % 3) + 1,
            kind: ARENA_CMD_TOGGLE_WALL,
            argA: 4 + i,
            argB: 6 + i,
          },
        ]);
        await cluster.clock.advanceByAsync(150, 20);
      }

      const converged = await pauseAndConverge(cluster, peers, 1_400);
      expect(converged.branchId).toBe(3);
      expect(converged.tick).toBeGreaterThanOrEqual(45);
      await verifyCleanBugBundleReplay(cluster, converged);
    } finally {
      await cluster.close();
    }
  });

  it('passes deterministic multi-seed chaos fuzz matrix across 20/30/60 Hz, 2-4P, lockstep/rollback, and WS/P2P', async () => {
    interface FuzzCase {
      readonly name: string;
      readonly seed: number;
      readonly tickHz: ArenaTickHz;
      readonly playerCount: number;
      readonly syncMode: LockstepSyncMode;
      readonly p2p: boolean;
      readonly maxRttMs: number;
      readonly maxJitterMs: number;
      readonly lossRate: number;
      readonly injectReconnect?: boolean;
      readonly injectIceFail?: boolean;
      readonly injectRewind?: boolean;
    }

    const cases: readonly FuzzCase[] = [
      {
        name: '2p-60hz-rollback-p2p',
        seed: 1101,
        tickHz: 60,
        playerCount: 2,
        syncMode: 'rollback',
        p2p: true,
        maxRttMs: 220,
        maxJitterMs: 50,
        lossRate: 0.15,
      },
      {
        name: '3p-30hz-rollback-ws',
        seed: 2202,
        tickHz: 30,
        playerCount: 3,
        syncMode: 'rollback',
        p2p: false,
        maxRttMs: 180,
        maxJitterMs: 60,
        lossRate: 0,
      },
      {
        name: '4p-20hz-lockstep-p2p',
        seed: 3303,
        tickHz: 20,
        playerCount: 4,
        syncMode: 'lockstep',
        p2p: true,
        maxRttMs: 140,
        maxJitterMs: 35,
        lossRate: 0.12,
      },
      {
        name: '2p-30hz-lockstep-reconnect',
        seed: 4404,
        tickHz: 30,
        playerCount: 2,
        syncMode: 'lockstep',
        p2p: false,
        maxRttMs: 250,
        maxJitterMs: 60,
        lossRate: 0,
        injectReconnect: true,
      },
      {
        name: '3p-60hz-rollback-p2p-rewind',
        seed: 5505,
        tickHz: 60,
        playerCount: 3,
        syncMode: 'rollback',
        p2p: true,
        maxRttMs: 100,
        maxJitterMs: 30,
        lossRate: 0.15,
        injectRewind: true,
      },
      {
        name: '4p-30hz-rb-p2p-icefail',
        seed: 6606,
        tickHz: 30,
        playerCount: 4,
        syncMode: 'rollback',
        p2p: true,
        maxRttMs: 200,
        maxJitterMs: 45,
        lossRate: 0.12,
        injectIceFail: true,
      },
    ];

    for (const fc of cases) {
      const rng = new Prng(fc.seed);
      const cluster = new ChaosCluster({
        roomId: `fuzz-${fc.name}`,
        seed: fc.seed * 7919,
        chaosSeed: fc.seed * 104729,
        config: {
          tickHz: fc.tickHz,
          playerCount: fc.playerCount,
          entityCount: 32,
          gridWidth: 24,
          gridHeight: 24,
          enableSpatial: true,
        },
      });

      try {
        const peers: ChaosPeerHandle[] = [];
        for (let i = 0; i < fc.playerCount; i += 1) {
          const rttMs =
            i === 0 ? 20 : rng.nextRange(30, fc.maxRttMs + 1);
          const jitterMs =
            i === 0 ? 5 : rng.nextRange(5, fc.maxJitterMs + 1);
          peers.push(
            await cluster.addPeer({
              key: `f-${fc.name}-p${i + 1}`,
              displayName: `F${i + 1}`,
              impairment: {
                rttMs,
                jitterMs,
                p2pLossRate: fc.lossRate,
              },
              syncMode: fc.syncMode,
              p2p: fc.p2p,
              autoInputDelay: true,
              maxRollbackFrames: fc.tickHz === 60 ? 32 : 24,
              snapshotUploadIntervalTicks: fc.tickHz * 2,
            }),
          );
        }

        await cluster.clock.advanceByAsync(500, 20);

        for (let step = 0; step < 18; step += 1) {
          const idx = rng.nextRange(0, peers.length);
          const actor = peers[idx];
          if (actor !== undefined) {
            actor.client.sendCommands([
              {
                tick: 0,
                seq: 0,
                playerId: actor.client.getState().slot,
                kind: ARENA_CMD_IMPULSE,
                argA: rng.nextRange(-40, 41),
                argB: rng.nextRange(-40, 41),
              },
            ]);
          }
          if (step === 6 && fc.injectReconnect === true) {
            const target = peers[peers.length - 1];
            if (target !== undefined) {
              expect(cluster.wsProxy.forceDropSocket(target.key)).toBe(true);
              await cluster.clock.advanceByAsync(350, 20);
              assertOnlyExpectedDisconnectErrors(target.errors, fc.name);
              target.errors.length = 0;
              await target.reconnect(cluster.roomId);
            }
          }
          if (step === 8 && fc.injectIceFail === true) {
            expect(cluster.rtcFabric.failPairIce(1, fc.playerCount)).toBeGreaterThan(0);
          }
          if (step === 10 && fc.injectRewind === true) {
            const p0 = peers[0];
            const p1 = peers[1];
            if (p0 !== undefined && p1 !== undefined) {
              const targetTick = Math.max(5, Math.floor(p0.client.getState().serverTick * 0.5));
              expect(p0.client.requestRewind(targetTick, false, 'manual')).toBe(true);
              await cluster.clock.advanceByAsync(300, 20);
              expect(p1.client.approvePendingRewind()).toBe(true);
              await cluster.clock.advanceByAsync(500, 20);
            }
          }
          await cluster.clock.advanceByAsync(110, 20);
        }

        const converged = await pauseAndConverge(cluster, peers, 1_500);
        expect(converged.tick, fc.name).toBeGreaterThan(20);
        if (fc.syncMode === 'rollback') {
          let impairedRollbacks = 0;
          let impairedMispreds = 0;
          let maxDepth = 0;
          for (let i = 0; i < peers.length; i += 1) {
            const peer = peers[i];
            if (peer === undefined) continue;
            const tel = peer.host.getTelemetry();
            expect(tel?.clockMode, `${fc.name} ${peer.key} clockMode`).toBe('rollback');
            if (i > 0) {
              impairedRollbacks += tel?.rollback?.rollbackCount ?? 0;
              impairedMispreds += tel?.rollback?.mispredictionCount ?? 0;
              maxDepth = Math.max(maxDepth, tel?.rollback?.maxRollbackDepth ?? 0);
            }
          }
          expect(impairedRollbacks, `${fc.name} impaired rollbackCount`).toBeGreaterThan(0);
          expect(impairedMispreds, `${fc.name} impaired mispredictionCount`).toBeGreaterThan(0);
          expect(maxDepth, `${fc.name} impaired maxRollbackDepth`).toBeGreaterThan(0);
        }
        if (fc.injectRewind === true) {
          expect(converged.branchId, `${fc.name} rewind branch`).toBe(1);
        }
        await verifyCleanBugBundleReplay(cluster, converged);
      } finally {
        await cluster.close();
      }
    }
  });

  it('pinpoints slotA_drifted, slotB_drifted, both_drifted, and client_drifted via replayBugBundle()', async () => {
    const baseConfig: ArenaConfig = {
      tickHz: 20,
      playerCount: 2,
      entityCount: 32,
      gridWidth: 24,
      gridHeight: 24,
      enableSpatial: true,
    };

    // Case 1: Slot 2 drifts in `actors` subsystem -> server desync + auto-frozen ClientDiagnosticBugBundle
    {
      const cluster = new ChaosCluster({
        roomId: 'fault-slotb',
        seed: 0x11112222,
        chaosSeed: 701,
        config: baseConfig,
      });
      try {
        const p1 = await cluster.addPeer({
          key: 'fa1',
          displayName: 'Canonical1',
          impairment: { rttMs: 40, jitterMs: 10 },
          syncMode: 'lockstep',
          heartbeatIntervalTicks: 10,
        });
        const p2 = await cluster.addPeer({
          key: 'fa2',
          displayName: 'Drifted2',
          impairment: { rttMs: 60, jitterMs: 10 },
          syncMode: 'lockstep',
          heartbeatIntervalTicks: 10,
          faultHook: (ctx) => {
            if (ctx.tick === 15) {
              ctx.posX[0] = ((ctx.posX[0] ?? 0) + 12345) | 0;
            }
          },
        });

        p1.client.sendCommands([
          { tick: 0, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 25, argB: 10 },
        ]);
        await cluster.clock.advanceByAsync(3_000, 20);

        expect(p1.client.getState().desyncAlert).not.toBeNull();
        expect(p2.client.getState().desyncAlert).not.toBeNull();

        const serverBundle = await cluster.exportServerBugBundle();
        expect(serverBundle.desync).not.toBeNull();
        const serverVerdict = replayBugBundle({
          bundle: serverBundle,
          createSim: () => new BenchmarkArenaSim(),
          decodeConfig: decodeArenaConfig,
          decodeReplayCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
          digestSlotLabels: ARENA_DIGEST_LABELS,
        });
        expect(serverVerdict.hasDrift).toBe(true);
        expect(serverVerdict.driftedSlots).toEqual([2]);
        expect(serverVerdict.driftedSubsystem).toBe('actors');
        expect(
          serverVerdict.verdict === 'slotB_drifted' ||
            serverVerdict.verdict === 'slotA_drifted',
        ).toBe(true);
        if (serverBundle.desync?.slotB === 2) {
          expect(serverVerdict.verdict).toBe('slotB_drifted');
        } else {
          expect(serverVerdict.verdict).toBe('slotA_drifted');
        }

        // Verify auto-frozen ClientDiagnosticBugBundle from drifted Peer 2
        const frozenP2 = p2.client.getFrozenDesyncBugBundle();
        expect(frozenP2).not.toBeNull();
        if (frozenP2 !== null) {
          const clientOnlyVerdict = replayBugBundle({
            bundle: {
              ...frozenP2,
              serverBundle: { ...frozenP2.serverBundle, desync: null },
            },
            createSim: () => new BenchmarkArenaSim(),
            decodeConfig: decodeArenaConfig,
            decodeReplayCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
            digestSlotLabels: ARENA_DIGEST_LABELS,
          });
          expect(clientOnlyVerdict.verdict).toBe('client_drifted');
          expect(clientOnlyVerdict.clientComparison?.matches).toBe(false);
          expect(clientOnlyVerdict.driftedSubsystem).toBe('actors');
        }
      } finally {
        await cluster.close();
      }
    }

    // Case 2: Slot 1 drifts in `scores` subsystem
    {
      const cluster = new ChaosCluster({
        roomId: 'fault-slota',
        seed: 0x33334444,
        chaosSeed: 702,
        config: baseConfig,
      });
      try {
        const p1 = await cluster.addPeer({
          key: 'fb1',
          displayName: 'Drifted1',
          impairment: { rttMs: 30, jitterMs: 5 },
          syncMode: 'lockstep',
          heartbeatIntervalTicks: 10,
          faultHook: (ctx) => {
            if (ctx.tick === 15) {
              ctx.playerScore[0] = ((ctx.playerScore[0] ?? 0) + 999) | 0;
            }
          },
        });
        await cluster.addPeer({
          key: 'fb2',
          displayName: 'Canonical2',
          impairment: { rttMs: 40, jitterMs: 5 },
          syncMode: 'lockstep',
          heartbeatIntervalTicks: 10,
        });

        p1.client.sendCommands([
          { tick: 0, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 10, argB: -5 },
        ]);
        await cluster.clock.advanceByAsync(3_000, 20);

        const serverBundle = await cluster.exportServerBugBundle();
        expect(serverBundle.desync).not.toBeNull();
        const verdict = replayBugBundle({
          bundle: serverBundle,
          createSim: () => new BenchmarkArenaSim(),
          decodeConfig: decodeArenaConfig,
          decodeReplayCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
          digestSlotLabels: ARENA_DIGEST_LABELS,
        });
        expect(verdict.driftedSlots).toEqual([1]);
        expect(verdict.driftedSubsystem).toBe('scores');
        if (serverBundle.desync?.slotA === 1) {
          expect(verdict.verdict).toBe('slotA_drifted');
        } else {
          expect(verdict.verdict).toBe('slotB_drifted');
        }
      } finally {
        await cluster.close();
      }
    }

    // Case 3: Both slots drift in distinct ways -> `both_drifted`
    {
      const cluster = new ChaosCluster({
        roomId: 'fault-both',
        seed: 0x55556666,
        chaosSeed: 703,
        config: baseConfig,
      });
      try {
        await cluster.addPeer({
          key: 'fc1',
          displayName: 'Bad1',
          impairment: { rttMs: 20, jitterMs: 5 },
          syncMode: 'lockstep',
          heartbeatIntervalTicks: 10,
          faultHook: (ctx) => {
            if (ctx.tick === 15) {
              ctx.posX[0] = ((ctx.posX[0] ?? 0) + 777) | 0;
            }
          },
        });
        await cluster.addPeer({
          key: 'fc2',
          displayName: 'Bad2',
          impairment: { rttMs: 30, jitterMs: 5 },
          syncMode: 'lockstep',
          heartbeatIntervalTicks: 10,
          faultHook: (ctx) => {
            if (ctx.tick === 15) {
              ctx.posX[0] = ((ctx.posX[0] ?? 0) - 888) | 0;
            }
          },
        });

        await cluster.clock.advanceByAsync(3_000, 20);
        const serverBundle = await cluster.exportServerBugBundle();
        expect(serverBundle.desync).not.toBeNull();
        const verdict = replayBugBundle({
          bundle: serverBundle,
          createSim: () => new BenchmarkArenaSim(),
          decodeConfig: decodeArenaConfig,
          decodeReplayCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
          digestSlotLabels: ARENA_DIGEST_LABELS,
        });
        expect(verdict.verdict).toBe('both_drifted');
        expect(verdict.driftedSlots).toEqual([1, 2]);
      } finally {
        await cluster.close();
      }
    }

    // Case 4: Rollback-mode desync verdict (confirmed heartbeat catches drift under speculative lead)
    {
      const cluster = new ChaosCluster({
        roomId: 'fault-rollback-slotb',
        seed: 0x77778888,
        chaosSeed: 704,
        config: { ...baseConfig, tickHz: 30 },
      });
      try {
        const p1 = await cluster.addPeer({
          key: 'frb1',
          displayName: 'RollClean1',
          impairment: { rttMs: 60, jitterMs: 15 },
          syncMode: 'rollback',
          heartbeatIntervalTicks: 10,
        });
        const p2 = await cluster.addPeer({
          key: 'frb2',
          displayName: 'RollDrifted2',
          impairment: { rttMs: 120, jitterMs: 25 },
          syncMode: 'rollback',
          heartbeatIntervalTicks: 10,
          faultHook: (ctx) => {
            if (ctx.tick === 15) {
              ctx.posX[0] = ((ctx.posX[0] ?? 0) + 54321) | 0;
            }
          },
        });

        p1.client.sendCommands([
          { tick: 0, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 20, argB: -12 },
        ]);
        p2.client.sendCommands([
          { tick: 0, seq: 0, playerId: 2, kind: ARENA_CMD_IMPULSE, argA: -14, argB: 18 },
        ]);
        await cluster.clock.advanceByAsync(3_500, 20);

        expect(p1.host.getTelemetry()?.clockMode).toBe('rollback');
        expect(p2.host.getTelemetry()?.clockMode).toBe('rollback');
        expect(p1.client.getState().desyncAlert).not.toBeNull();
        expect(p2.client.getState().desyncAlert).not.toBeNull();

        const serverBundle = await cluster.exportServerBugBundle();
        expect(serverBundle.desync).not.toBeNull();
        const verdict = replayBugBundle({
          bundle: serverBundle,
          createSim: () => new BenchmarkArenaSim(),
          decodeConfig: decodeArenaConfig,
          decodeReplayCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
          digestSlotLabels: ARENA_DIGEST_LABELS,
        });
        expect(verdict.hasDrift).toBe(true);
        expect(verdict.driftedSlots).toEqual([2]);
        expect(verdict.driftedSubsystem).toBe('actors');
        if (serverBundle.desync?.slotB === 2) {
          expect(verdict.verdict).toBe('slotB_drifted');
        } else {
          expect(verdict.verdict).toBe('slotA_drifted');
        }

        const frozenP2 = p2.client.getFrozenDesyncBugBundle();
        expect(frozenP2).not.toBeNull();
        if (frozenP2 !== null) {
          const clientVerdict = replayBugBundle({
            bundle: {
              ...frozenP2,
              serverBundle: { ...frozenP2.serverBundle, desync: null },
            },
            createSim: () => new BenchmarkArenaSim(),
            decodeConfig: decodeArenaConfig,
            decodeReplayCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
            digestSlotLabels: ARENA_DIGEST_LABELS,
          });
          expect(clientVerdict.verdict).toBe('client_drifted');
          expect(clientVerdict.clientComparison?.matches).toBe(false);
          expect(clientVerdict.driftedSubsystem).toBe('actors');
        }
      } finally {
        await cluster.close();
      }
    }
  });

  it('bounds Timeline snapshot bytes, heap, and RSS across a 1,200-tick 2P rollback + P2P soak', async () => {
    const config: ArenaConfig = {
      tickHz: 30,
      playerCount: 2,
      entityCount: 128,
      gridWidth: 32,
      gridHeight: 32,
      enableSpatial: true,
    };
    const maxSnapshotBudgetBytes = 16 * 1024;
    const cluster = new ChaosCluster({
      roomId: 'chaos-long-soak',
      seed: 0x80809090,
      chaosSeed: 808,
      config,
    });

    try {
      const p1 = await cluster.addPeer({
        key: 'sk1',
        displayName: 'Soak1',
        impairment: { rttMs: 70, jitterMs: 20, p2pLossRate: 0.1 },
        syncMode: 'rollback',
        p2p: true,
        autoInputDelay: true,
        maxTotalSnapshotBytes: maxSnapshotBudgetBytes,
        snapshotUploadIntervalTicks: 120,
      });
      const p2 = await cluster.addPeer({
        key: 'sk2',
        displayName: 'Soak2',
        impairment: { rttMs: 140, jitterMs: 35, p2pLossRate: 0.1 },
        syncMode: 'rollback',
        p2p: true,
        autoInputDelay: true,
        maxTotalSnapshotBytes: maxSnapshotBudgetBytes,
        snapshotUploadIntervalTicks: 120,
      });

      // Warm up 200 ticks (~6.7 s virtual) before recording baseline memory
      await cluster.clock.advanceByAsync(7_000, 40);
      const memBefore = process.memoryUsage();

      // Sustained soak: ~35 s virtual time (~1,050 additional ticks @ 30 Hz = >1,200 total ticks)
      for (let i = 0; i < 70; i += 1) {
        const actor = i % 2 === 0 ? p1 : p2;
        actor.client.sendCommands([
          {
            tick: 0,
            seq: 0,
            playerId: actor.client.getState().slot,
            kind: ARENA_CMD_IMPULSE,
            argA: (i % 5) * 12 - 24,
            argB: ((i * 3) % 5) * 10 - 20,
          },
        ]);
        await cluster.clock.advanceByAsync(500, 50);
      }

      const converged = await pauseAndConverge(cluster, [p1, p2], 1_200);
      expect(converged.tick).toBeGreaterThanOrEqual(1_200);

      // Verify rollback mode genuinely executed AND Timeline ring evicted snapshots to stay within maxTotalSnapshotBytes
      const singleSnapBytes = p1.sim.getMaxSnapshotByteLength();
      const maxRingSnapshots = Math.floor(maxSnapshotBudgetBytes / singleSnapBytes);
      expect(maxRingSnapshots).toBeGreaterThanOrEqual(2);
      for (const peer of [p1, p2]) {
        const tel = peer.host.getTelemetry();
        expect(tel?.clockMode, `${peer.key} clockMode`).toBe('rollback');
        expect(tel?.rollback?.rollbackCount ?? 0, `${peer.key} rollbackCount`).toBeGreaterThan(0);
        expect(tel?.rollback?.mispredictionCount ?? 0, `${peer.key} mispredictionCount`).toBeGreaterThan(0);
        expect(tel?.rollback?.maxRollbackDepth ?? 0, `${peer.key} maxRollbackDepth`).toBeGreaterThan(0);
        expect(tel?.snapshotCount ?? 0, `${peer.key} retained snapshots >= 2`).toBeGreaterThanOrEqual(2);
        expect(
          tel?.snapshotCount ?? 0,
          `${peer.key} retained snapshots bounded by maxTotalSnapshotBytes`,
        ).toBeLessThanOrEqual(1 + maxRingSnapshots);
        const retainedRingBytes = ((tel?.snapshotCount ?? 1) - 1) * singleSnapBytes;
        expect(retainedRingBytes).toBeLessThanOrEqual(maxSnapshotBudgetBytes);
      }

      const memAfter = process.memoryUsage();
      const heapDeltaMb = (memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024);
      const rssDeltaMb = (memAfter.rss - memBefore.rss) / (1024 * 1024);
      // Generous upper bound for V8 GC jitter while catching any real O(ticks) memory leak
      expect(heapDeltaMb).toBeLessThan(64);
      expect(rssDeltaMb).toBeLessThan(128);

      await verifyCleanBugBundleReplay(cluster, converged);
    } finally {
      await cluster.close();
    }
  });

  it('preserves aligned heartbeat and snapshot uploads when a 600 ms burst stall forces TickJitterBuffer batch draining', async () => {
    const config: ArenaConfig = {
      tickHz: 20,
      playerCount: 2,
      entityCount: 32,
      gridWidth: 24,
      gridHeight: 24,
      enableSpatial: true,
    };
    const cluster = new ChaosCluster({
      roomId: 'chaos-burst-checkpoint',
      seed: 0x2468ace0,
      chaosSeed: 909,
      config,
    });

    try {
      const p1 = await cluster.addPeer({
        key: 'bc1',
        displayName: 'Burst1',
        impairment: { rttMs: 40, jitterMs: 10 },
        syncMode: 'lockstep',
        heartbeatIntervalTicks: 20,
        snapshotUploadIntervalTicks: 40,
      });
      const p2 = await cluster.addPeer({
        key: 'bc2',
        displayName: 'Burst2',
        impairment: { rttMs: 40, jitterMs: 10 },
        syncMode: 'lockstep',
        heartbeatIntervalTicks: 20,
        snapshotUploadIntervalTicks: 40,
      });

      // Stall P1 & P2 right across the tick-40 snapshot & heartbeat boundary (~1.4 s -> 2.0 s)
      await cluster.clock.advanceByAsync(1_400, 20);
      cluster.wsProxy.triggerBurstStall('bc1', 600);
      cluster.wsProxy.triggerBurstStall('bc2', 600);
      await cluster.clock.advanceByAsync(1_800, 20);

      const roomCore = await cluster.server.getOrOpenRoom(cluster.roomId);
      const inspection = await roomCore.getRoomInspection();
      expect(inspection.snapshotTicks.length).toBeGreaterThanOrEqual(1);
      expect(inspection.snapshotTicks.includes(40)).toBe(true);

      // Catchup only serves verified=1 snapshots, proving BOTH peers' aligned tick-40 heartbeats were received & matched
      const catchupRes = await cluster.server.handleFetch(
        new Request(`${cluster.baseOrigin}/api/rooms/${cluster.roomId}/catchup`),
        '127.0.0.1',
      );
      expect(catchupRes.status).toBe(200);
      const catchup = ARENA_PROTOCOL.decodeCatchupBundle(
        new Uint8Array(await catchupRes.arrayBuffer()),
      );
      expect(catchup.snapshot).not.toBeNull();
      expect(catchup.snapshot?.tick).toBeGreaterThanOrEqual(40);

      const converged = await pauseAndConverge(cluster, [p1, p2], 1_000);
      await verifyCleanBugBundleReplay(cluster, converged);
    } finally {
      await cluster.close();
    }

    // Companion check: drift injected at tick 35 right before the tick-40 burst stall MUST still trigger aligned tick-40 desync
    const driftCluster = new ChaosCluster({
      roomId: 'chaos-burst-heartbeat-align',
      seed: 0x2468ace1,
      chaosSeed: 910,
      config,
    });
    try {
      const p1 = await driftCluster.addPeer({
        key: 'bch1',
        displayName: 'BurstHb1',
        impairment: { rttMs: 40, jitterMs: 10 },
        syncMode: 'lockstep',
        heartbeatIntervalTicks: 20,
        snapshotUploadIntervalTicks: 40,
      });
      const p2 = await driftCluster.addPeer({
        key: 'bch2',
        displayName: 'BurstHb2',
        impairment: { rttMs: 40, jitterMs: 10 },
        syncMode: 'lockstep',
        heartbeatIntervalTicks: 20,
        snapshotUploadIntervalTicks: 40,
        faultHook: (ctx) => {
          if (ctx.tick === 35) {
            ctx.posX[0] = ((ctx.posX[0] ?? 0) + 4242) | 0;
          }
        },
      });

      await driftCluster.clock.advanceByAsync(1_400, 20);
      driftCluster.wsProxy.triggerBurstStall('bch1', 600);
      driftCluster.wsProxy.triggerBurstStall('bch2', 600);
      await driftCluster.clock.advanceByAsync(1_800, 20);

      expect(p1.client.getState().desyncAlert?.tick).toBe(40);
      expect(p2.client.getState().desyncAlert?.tick).toBe(40);
    } finally {
      await driftCluster.close();
    }
  });
});
