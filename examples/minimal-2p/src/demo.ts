import { createServer } from 'node:http';
import process from 'node:process';
import {
  LockstepClient, createLockstepClientAdapter, createLockstepHostBridge,
} from '@terribleturtles/ironstep/net';
import type { LockstepSyncMode } from '@terribleturtles/ironstep/net';
import {
  NodeRoomServer, attachNodeHttpUpgrade, openNodeSqliteRoomPort,
} from '@terribleturtles/ironstep/node';
import { LOCKSTEP_MATCH_ACTIVE, parseBaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import {
  DirectSimHost, replayBugBundle, runDeterminismCheck,
} from '@terribleturtles/ironstep/runtime';
import { createStateDigest, stepReplayTicks } from '@terribleturtles/ironstep/sim';
import type { SimModule, StateDigest } from '@terribleturtles/ironstep/sim';
import { ARENA_PROTOCOL } from './protocol.js';
import {
  ARENA_CMD_CODEC, ARENA_REPLAY_CODEC, ARENA_SIM_VERSION, ARENA_TICK_HZ,
  ArenaSim, DEFAULT_ARENA_CONFIG, INPUT_DOWN, INPUT_LEFT, INPUT_RIGHT, INPUT_UP,
  createMoveCmd, decodeArenaConfig, inspectArenaSnapshotHeader,
} from './sim/arenaSim.js';
import type { ArenaCmd, ArenaConfig, ArenaHud } from './sim/arenaSim.js';

function parseSyncMode(argv: readonly string[]): LockstepSyncMode {
  return argv.includes('--lockstep') || argv.includes('--mode=lockstep') ? 'lockstep' : 'rollback';
}

function createDriftingArenaSim(driftAtTick: number): SimModule<ArenaConfig, ArenaCmd, null, ArenaHud> {
  const inner = new ArenaSim();
  const corruptHash = (digest: StateDigest): StateDigest => {
    if (inner.getTick() < driftAtTick) return digest;
    return createStateDigest(
      (digest.slots[0] ^ 0xdeadbeef) >>> 0,
      digest.slots[1],
      digest.slots[2],
      digest.slots[3],
      digest.slots[4],
    );
  };
  return {
    simVersion: inner.simVersion,
    init: (seed, config) => inner.init(seed, config),
    setBranchId: (branchId) => inner.setBranchId(branchId),
    getTick: () => inner.getTick(),
    getRenderBufferByteLength: () => inner.getRenderBufferByteLength(),
    getMaxSnapshotByteLength: () => inner.getMaxSnapshotByteLength(),
    step: (tick, commands) => inner.step(tick, commands),
    hash: () => corruptHash(inner.hash()),
    serializeInto: (target) => inner.serializeInto(target),
    serialize: () => inner.serialize(),
    deserializeInPlace: (bytes) => inner.deserializeInPlace(bytes),
    deserialize: (bytes) => inner.deserialize(bytes),
    packRenderFrame: () => {
      const frame = inner.packRenderFrame();
      return { ...frame, hashes: corruptHash(frame.hashes) };
    },
  };
}

async function waitUntil(pred: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const desyncDemo = argv.includes('--desync-demo');
  const syncMode = parseSyncMode(argv);
  const seed = 0x1337c0de;

  // 1. One-call determinism + snapshot round-trip + rollback Sync-Test gate
  const det = runDeterminismCheck({
    createSim: () => new ArenaSim(),
    seed,
    config: DEFAULT_ARENA_CONFIG,
    totalTicks: 90,
    commands: [
      createMoveCmd(1, INPUT_RIGHT, 5),
      createMoveCmd(2, INPUT_LEFT | INPUT_UP, 8),
      createMoveCmd(1, INPUT_DOWN, 35),
      createMoveCmd(2, INPUT_RIGHT, 50),
    ],
    snapshotTicks: [30, 60],
    syncTest: { fixedFrames: 4 },
  });
  console.log(
    `[determinism] ok=${det.ok} ticks=${det.totalTicks} syncTestChecks=${det.syncTestChecks} root=0x${det.finalHashes.root.toString(16)}`,
  );

  // 2. Self-hosted zero-dependency Node.js HTTP + RFC 6455 WS + SQLite room server
  const roomServer = new NodeRoomServer<ArenaConfig, ArenaCmd>({
    adapter: {
      simVersion: ARENA_SIM_VERSION,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      defaultTickHz: ARENA_TICK_HZ,
      protocol: ARENA_PROTOCOL,
      createDefaultConfig: () => DEFAULT_ARENA_CONFIG,
      createRoomConfig: (req) => ({ tickHz: ARENA_TICK_HZ, playerCount: req.playerCount ?? 2 }),
      getPlayerCount: (cfg) => cfg.playerCount,
      configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({ tick, seq, playerId: slot, kind: cmd.kind, mask: cmd.mask }),
      inspectSnapshotHeader: inspectArenaSnapshotHeader,
      encodeReplayCommandStream: ARENA_CMD_CODEC.encodeReplayCommandStream,
    },
    openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
    parseJoinRequest: parseBaseJoinRoomRequest,
  });

  const httpServer = createServer((req, res) => { void roomServer.handleNodeRequest(req, res); });
  const detachUpgrade = attachNodeHttpUpgrade(httpServer, roomServer);

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseOrigin = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`;

  // 3. Connect two real LockstepClients over loopback TCP HTTP + native WebSocket
  const clientAdapter = createLockstepClientAdapter({
    protocol: ARENA_PROTOCOL,
    replayCodec: ARENA_REPLAY_CODEC,
    simVersion: ARENA_SIM_VERSION,
    createDefaultConfig: () => DEFAULT_ARENA_CONFIG,
  });

  const makePeer = (sim: SimModule<ArenaConfig, ArenaCmd, null, ArenaHud>) => {
    const bridge = createLockstepHostBridge<ArenaHud>();
    const host = new DirectSimHost(sim, {
      tickHz: ARENA_TICK_HZ,
      onFrame: bridge.onFrame,
      onConfirmedTick: bridge.onConfirmedTick,
    });
    const client = new LockstepClient(host, clientAdapter, {
      baseOrigin,
      syncMode,
      ...(syncMode === 'rollback'
        ? { rollback: { maxRollbackFrames: 12, inputDelayTicks: 0 }, autoInputDelay: true }
        : {}),
    });
    bridge.attach(client);
    return { sim, host, bridge, client };
  };

  const p1 = makePeer(new ArenaSim());
  const p2 = makePeer(desyncDemo ? createDriftingArenaSim(25) : new ArenaSim());

  try {
    const roomId = desyncDemo ? 'arena-desync-demo' : 'arena-demo';
    await p1.client.connect(roomId, { seed, playerCount: 2, displayName: 'Alice' });
    await p2.client.connect(roomId, { displayName: 'Bob' });
    await waitUntil(
      () => p1.client.getState().connectedMask === 0b11 && p2.client.getState().connectedMask === 0b11,
      4000,
      'both players connected',
    );

    p1.client.sendCommands([createMoveCmd(1, INPUT_RIGHT | INPUT_DOWN)]);
    p2.client.sendCommands([createMoveCmd(2, INPUT_LEFT | INPUT_UP)]);

    if (desyncDemo) {
      // Wait for the periodic heartbeat check (60 ticks at 30 Hz) to detect Bob's intentional drift
      await waitUntil(
        () => p1.client.getState().desyncAlert !== null,
        6000,
        'server desync alert on drifted peer',
      );
      const bundle = await p1.client.exportDesyncBugBundle();
      const triage = replayBugBundle({
        bundle,
        createSim: () => new ArenaSim(),
        decodeConfig: (bytes) => decodeArenaConfig(bytes, 0),
        decodeReplayCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
      });
      if (!triage.hasDrift || !triage.driftedSlots.includes(2)) {
        throw new Error(
          `Expected replayBugBundle() to pinpoint drifted slot #2, got verdict=${triage.verdict}`,
        );
      }
      console.log(
        `[desync-demo] verdict=${triage.verdict} driftedSlots=[${triage.driftedSlots.join(',')}] ` +
          `tick=${triage.desyncComparison?.tick ?? triage.replayedTick} summary="${triage.summary}"`,
      );
      return;
    }

    await waitUntil(() => p1.client.getState().appliedTick >= 25 && p2.client.getState().appliedTick >= 25, 4000, 'mid-match');
    p1.client.sendCommands([createMoveCmd(1, INPUT_UP)]);
    p2.client.sendCommands([createMoveCmd(2, INPUT_DOWN)]);
    await waitUntil(() => p1.client.getState().appliedTick >= 45 && p2.client.getState().appliedTick >= 45, 4000, 'end-match');

    // 4. Export binary replay & verify bit-exact headless replay hash parity on both peers
    const exported = await p1.client.exportFullReplay();
    const decoded = ARENA_REPLAY_CODEC.decode(exported.bytes);
    const replaySim = new ArenaSim();
    stepReplayTicks(replaySim, decoded);
    const replayedRoot = replaySim.hash().root;

    if (replayedRoot !== decoded.claimedRootHash) {
      throw new Error(`Replay mismatch: 0x${decoded.claimedRootHash.toString(16)} vs 0x${replayedRoot.toString(16)}`);
    }
    if (p1.client.getState().desyncAlert !== null || p2.client.getState().desyncAlert !== null) {
      throw new Error('Unexpected desyncAlert during 2P session');
    }

    const hud = replaySim.packRenderFrame().hud;
    const rb = p1.client.getRollbackNetMetrics();
    console.log(
      `[live:${syncMode}] tick=${exported.tick} replayBytes=${exported.bytes.byteLength} ` +
        `root=0x${replayedRoot.toString(16)} p1=(${hud?.p1x},${hud?.p1y}) p2=(${hud?.p2x},${hud?.p2y})` +
        (rb !== null ? ` rollbacks=${rb.rollbackCount} delay=${rb.inputDelayTicks}` : ''),
    );
  } finally {
    for (const p of [p1, p2]) {
      p.bridge.detach();
      p.client.dispose();
      p.host.dispose();
    }
    detachUpgrade();
    httpServer.close();
    await roomServer.close();
  }
}

await main();
