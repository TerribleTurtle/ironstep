import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { env, exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Timeline } from '../src/engine/sim/timeline.ts';
import type { SubsystemHashes } from '../src/engine/sim/types.ts';
import {
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  coerceBinaryPayload,
  encodeClientCommandsFrame,
  encodeClientHeartbeatFrame,
} from '../src/game/net/protocol.ts';
import { decodeTickCommands } from '../src/game/sim/codec.ts';
import { RoomClient } from '../src/game/net/roomClient.ts';
import type {
  CatchupTickEntry,
  JoinRoomRequest,
} from '../src/game/net/protocol.ts';
import type {
  OpenRoomSocketFn,
  RoomFetchFn,
  RoomSimExportView,
  RoomSimHost,
  RoomSimTelemetryView,
} from '../src/game/net/roomClient.ts';
import {
  BUILDING_PYLON,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_VICTORY,
  STANDARD_CONFIG,
  createClearUnitsCmd,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
} from '../src/game/sim/config.ts';
import type { SwarmCommand } from '../src/game/sim/config.ts';
import { createSwarmSim } from '../src/game/sim/swarmSim.ts';
import { RoomDO } from './roomDO.ts';

const DO_FIXTURES = {
  baseOrigin: 'http://relay.pylonfall.test',
  seed: 202612,
  snapshotIntervalTicks: 20,
} as const;

type HeadlessClientRig = {
  readonly client: RoomClient;
  readonly host: RoomSimHost;
  readonly getTick: () => number;
  readonly getBranchId: () => number;
  readonly getMinReplayableTick: () => number;
  readonly getHashes: () => SubsystemHashes;
  readonly getLastError: () => string | null;
  readonly sendRawBinary: (bytes: Uint8Array) => void;
  readonly sendRawText: (text: string) => void;
  readonly getReceivedTexts: () => readonly string[];
  readonly getReceivedSummary: () => readonly string[];
  readonly forceCloseSocket: (code?: number, reason?: string) => void;
  readonly dispose: () => void;
};

const workerFetch: RoomFetchFn = async (input, init) => {
  return workerExports.default.fetch(input, init);
};

function createHeadlessClientRig(options: {
  readonly jitterBufferTicks?: number;
  readonly heartbeatIntervalTicks?: number;
  readonly snapshotUploadIntervalTicks?: number;
  readonly autoUploadSnapshots?: boolean;
} = {}): HeadlessClientRig {
  const sim = createSwarmSim();
  const timeline = new Timeline<SwarmCommand>({ maxSnapshots: 64 });

  let sessionId = 0;
  let currentTick = 0;
  let maxRecordedTick = 0;
  let paused = false;
  let clockMode: 'local' | 'remote' = 'remote';
  let latestHashes: SubsystemHashes = {
    units: 0,
    buildings: 0,
    economy: 0,
    rng: 0,
    flow: 0,
    root: 0,
  };
  let lastError: string | null = null;
  let activeRawWs: WebSocket | null = null;
  const receivedTexts: string[] = [];
  const receivedSummary: string[] = [];
  let clientRef: RoomClient | null = null;

  const emitSimFrame = (): void => {
    latestHashes = sim.hash();
    clientRef?.notifySimFrame(
      sessionId,
      currentTick,
      timeline.branchId,
      latestHashes,
      MATCH_STATUS_ACTIVE,
    );
  };

  const advanceEntries = (
    branchId: number,
    entries: readonly CatchupTickEntry[],
  ): number => {
    if (!timeline.isCurrentBranch(branchId)) {
      return 0;
    }
    let advanced = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry === undefined || entry.tick <= maxRecordedTick) continue;
      for (let c = 0; c < entry.commands.length; c++) {
        const cmd = entry.commands[c];
        if (cmd !== undefined && cmd.tick > maxRecordedTick) {
          timeline.acceptCommand(branchId, cmd);
        }
      }
      while (currentTick < entry.tick) {
        const nextTick = currentTick + 1;
        const cmds = timeline.getCommandsForTick(nextTick);
        sim.step(nextTick, cmds);
        currentTick = nextTick;
        if (currentTick > maxRecordedTick) {
          maxRecordedTick = currentTick;
        }
        if (nextTick % DO_FIXTURES.snapshotIntervalTicks === 0) {
          timeline.saveSnapshot(nextTick, sim.serialize(), sim.hash());
        }
        advanced++;
      }
    }
    return advanced;
  };

  const host: RoomSimHost = {
    init(seed, config, initOpts) {
      sessionId = ((sessionId + 1) >>> 0) || 1;
      clockMode = initOpts?.clockMode ?? 'remote';
      paused = initOpts?.paused ?? false;
      currentTick = 0;
      maxRecordedTick = 0;
      timeline.clear(0);
      sim.init(seed, config);
      sim.setBranchId?.(0);
      timeline.saveSnapshot(0, sim.serialize(), sim.hash());
      emitSimFrame();
      return sessionId;
    },

    initFromSnapshot(_seed, _config, snapOpts) {
      sessionId = ((sessionId + 1) >>> 0) || 1;
      try {
        sim.deserialize(snapOpts.snapshot);
        const hashes = sim.hash();
        if ((hashes.root >>> 0) !== (snapOpts.expectedRootHash >>> 0)) {
          throw new Error(
            `Snapshot root hash mismatch at tick ${snapOpts.snapshotTick}: got 0x${hashes.root.toString(16)}, expected 0x${snapOpts.expectedRootHash.toString(16)}`,
          );
        }
        const nextBranch = (snapOpts.branchId ?? 0) >>> 0;
        sim.setBranchId?.(nextBranch);
        clockMode = snapOpts.clockMode ?? 'remote';
        paused = snapOpts.paused ?? false;
        currentTick = snapOpts.snapshotTick;
        maxRecordedTick = snapOpts.snapshotTick;
        timeline.hydrateFromSnapshot(
          snapOpts.snapshotTick,
          snapOpts.snapshot,
          hashes,
          nextBranch,
        );
        if (snapOpts.catchupTicks !== undefined && snapOpts.catchupTicks.length > 0) {
          advanceEntries(nextBranch, snapOpts.catchupTicks);
        }
        emitSimFrame();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        clientRef?.notifySimError(msg);
      }
      return sessionId;
    },

    setPaused(nextPaused) {
      paused = nextPaused;
    },

    pushRemoteTick(branchId, tick, commands) {
      if (advanceEntries(branchId, [{ tick, commands }]) > 0) {
        emitSimFrame();
      }
    },

    pushRemoteCatchup(branchId, ticks) {
      if (advanceEntries(branchId, ticks) > 0) {
        emitSimFrame();
      }
    },

    pushRemoteBranch(branchId, targetTick, nextPause) {
      const plan = timeline.branchAt(targetTick, branchId);
      if (plan.baseSnapshot !== null) {
        sim.deserialize(plan.baseSnapshot.bytes);
        currentTick = plan.baseSnapshot.tick;
      }
      while (currentTick < plan.replayToTick) {
        const nextTick = currentTick + 1;
        sim.step(nextTick, timeline.getCommandsForTick(nextTick));
        currentTick = nextTick;
      }
      sim.setBranchId?.(plan.branchId);
      maxRecordedTick = targetTick;
      if (nextPause !== undefined) {
        paused = nextPause;
      }
      emitSimFrame();
    },

    async exportState(exportOpts): Promise<RoomSimExportView> {
      return {
        sessionId,
        requestId: 1,
        tick: currentTick,
        branchId: timeline.branchId,
        minReplayableTick: timeline.minReplayableTick,
        maxRecordedTick,
        hashes: sim.hash(),
        snapshot: sim.serialize(),
        ...(exportOpts?.includeCommands === true
          ? { commands: timeline.getAllCommands() }
          : {}),
      };
    },

    getTelemetry(): RoomSimTelemetryView {
      return {
        sessionId,
        tick: currentTick,
        minReplayableTick: timeline.minReplayableTick,
        maxRecordedTick,
        branchId: timeline.branchId,
        paused,
        clockMode,
      };
    },
  };

  const openWorkerdSocket: OpenRoomSocketFn = async (wsUrl, protocols, handlers) => {
    const httpUrl = wsUrl.replace(/^ws:\/\//, 'http://').replace(/^wss:\/\//, 'https://');
    const res = await workerExports.default.fetch(httpUrl, {
      headers: {
        Upgrade: 'websocket',
        'Sec-WebSocket-Protocol': protocols.join(', '),
      },
    });
    const ws = res.webSocket;
    if (ws === null || ws === undefined) {
      throw new Error(`Expected 101 WebSocket upgrade, got status ${res.status}`);
    }
    ws.binaryType = 'arraybuffer';
    activeRawWs = ws;
    let inboundChain = Promise.resolve();

    ws.addEventListener('message', (event) => {
      const data: unknown = event.data;
      const tag = Object.prototype.toString.call(data);
      if (typeof data === 'string') {
        receivedSummary.push(`str:${data}`);
        receivedTexts.push(data);
        handlers.onMessage(data);
        return;
      }
      const binary = coerceBinaryPayload(data);
      if (binary !== null) {
        receivedSummary.push(
          `bin:0x${(binary[0] ?? 0).toString(16)}:len=${binary.byteLength}`,
        );
        handlers.onMessage(binary);
        return;
      }
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        inboundChain = inboundChain.then(async () => {
          const buf = await data.arrayBuffer();
          const bytes = new Uint8Array(buf);
          receivedSummary.push(
            `blob:0x${(bytes[0] ?? 0).toString(16)}:len=${bytes.byteLength}`,
          );
          handlers.onMessage(bytes);
        });
        return;
      }
      receivedSummary.push(`unknown:${tag}`);
    });
    ws.addEventListener('close', (event) => {
      handlers.onClose(event.code, event.reason);
    });
    ws.addEventListener('error', () => {
      handlers.onError('workerd WebSocket error');
    });

    ws.accept();
    handlers.onOpen();

    return {
      send(data) {
        ws.send(data);
      },
      close(code, reason) {
        if (code !== undefined) {
          ws.close(code, reason);
        } else {
          ws.close();
        }
      },
    };
  };

  const client = new RoomClient(host, {
    baseOrigin: DO_FIXTURES.baseOrigin,
    fetchFn: workerFetch,
    openSocketFn: openWorkerdSocket,
    jitterBufferTicks: options.jitterBufferTicks ?? 0,
    heartbeatIntervalTicks: options.heartbeatIntervalTicks ?? 10,
    snapshotUploadIntervalTicks: options.snapshotUploadIntervalTicks ?? 300,
    autoUploadSnapshots: options.autoUploadSnapshots ?? false,
    onError(msg) {
      lastError = msg;
    },
  });
  clientRef = client;

  return {
    client,
    host,
    getTick: () => currentTick,
    getBranchId: () => timeline.branchId,
    getMinReplayableTick: () => timeline.minReplayableTick,
    getHashes: () => latestHashes,
    getLastError: () => lastError,
    sendRawBinary(bytes) {
      activeRawWs?.send(bytes);
    },
    sendRawText(text) {
      activeRawWs?.send(text);
    },
    getReceivedTexts: () => receivedTexts,
    getReceivedSummary: () => receivedSummary,
    forceCloseSocket(code = 1000, reason = 'test disconnect') {
      activeRawWs?.close(code, reason);
      activeRawWs = null;
    },
    dispose() {
      client.dispose();
    },
  };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label = 'condition',
  timeoutMs = 3000,
  describeState?: () => unknown | Promise<unknown>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  const extra =
    describeState !== undefined
      ? ` — state: ${JSON.stringify(await describeState())}`
      : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for [${label}]${extra}`);
}

describe('RoomDO multi-client lockstep relay, SQLite ledger, catch-up & rewind', () => {
  it('syncs 2+ clients to identical per-tick root hashes, stamps authoritative player slots, and blocks competitive debug commands without setAlarm()', async () => {
    const roomId = 'coop-lockstep-alpha';
    const stub = env.ROOM_DO.getByName(roomId);

    const rig1 = createHeadlessClientRig();
    const rig2 = createHeadlessClientRig();

    try {
      const joinOpts: JoinRoomRequest = {
        seed: DO_FIXTURES.seed,
        playerCount: 3,
      };
      const s1 = await rig1.client.connect(roomId, joinOpts);
      const s2 = await rig2.client.connect(roomId);

      expect(s1.slot).toBe(1);
      expect(s1.role).toBe('host');
      expect(s2.slot).toBe(2);
      expect(s2.role).toBe('guest');

      // Pause immediately so we can step ticks deterministically and inspect exact SQLite rows
      rig1.client.sendPause(true);
      await waitUntil(
        async () => (await stub.getRoomInspection()).paused,
        'test1-paused',
        1500,
        async () => ({
          stubInfo: await stub.getRoomInspection(),
          statusViaHttp: await (
            await workerFetch(`${DO_FIXTURES.baseOrigin}/api/rooms/${roomId}/status`)
          ).json(),
          rig1State: rig1.client.getState(),
          rig1Err: rig1.getLastError(),
        }),
      );

      // Verify zero 20Hz setAlarm() was ever scheduled
      expect(await runDurableObjectAlarm(stub)).toBe(false);

      const baseTick = (await stub.getRoomInspection()).currentTick;

      // Both players enqueue building commands on the same closing tick (Client 2 attempts to spoof playerId=1!)
      rig2.sendRawBinary(
        encodeClientCommandsFrame({
          branchId: 0,
          tick: 0,
          commands: [createPlaceBuildingCmd(0, 0, 1, 40, 34, BUILDING_PYLON)],
        }),
      );
      rig1.client.sendTileAction('place', 41, 34, BUILDING_WALL);

      // Attempt a forbidden debug command (CMD_SPAWN_SWARM & CMD_CLEAR_UNITS) on competitive room -> rejected at ingress!
      rig2.sendRawBinary(
        encodeClientCommandsFrame(
          {
            branchId: 0,
            tick: 0,
            commands: [
              createSpawnSwarmCmd(0, 0, 2, 200),
              createClearUnitsCmd(0, 0, 2),
            ],
          },
          STANDARD_CONFIG,
        ),
      );
      await waitUntil(
        () => (rig2.getLastError() ?? '').includes('disallowed'),
        'test1-disallowed',
        1500,
        async () => ({
          rig2Err: rig2.getLastError(),
          rig1Err: rig1.getLastError(),
          rig1Msgs: rig1.getReceivedSummary(),
          rig2Msgs: rig2.getReceivedSummary(),
          stubInfo: await stub.getRoomInspection(),
        }),
      );

      // Step 8 authoritative ticks (1 non-empty tick + 7 empty ticks)
      await stub.stepAuthoritativeTicks(8);
      await waitUntil(
        () =>
          rig1.getTick() === baseTick + 8 && rig2.getTick() === baseTick + 8,
        'test1-step8',
        1500,
        async () => ({
          baseTick,
          rig1Tick: rig1.getTick(),
          rig2Tick: rig2.getTick(),
          rig1Err: rig1.getLastError(),
          rig2Err: rig2.getLastError(),
          stubInfo: await stub.getRoomInspection(),
        }),
      );

      // Both clients must match hashes bit-for-bit
      expect(rig1.getHashes().root).toBe(rig2.getHashes().root);
      expect(rig1.getHashes()).toEqual(rig2.getHashes());

      // Inspect SQLite directly: only non-empty ticks wrote rows to tick_commands,
      // and Client 2's spoofed playerId=1 was overwritten with authenticated slot=2!
      await runInDurableObject(stub, async (instance, state) => {
        expect(instance).toBeInstanceOf(RoomDO);
        const rows = state.storage.sql
          .exec<{ tick: number; commands_blob: ArrayBuffer }>(
            'SELECT tick, commands_blob FROM tick_commands WHERE tick > ? ORDER BY tick ASC',
            baseTick,
          )
          .toArray();
        expect(rows.length).toBe(1);
        const firstRow = rows[0];
        expect(firstRow?.tick).toBe(baseTick + 1);
        if (firstRow !== undefined) {
          const decoded = decodeTickCommands(
            new Uint8Array(firstRow.commands_blob),
            firstRow.tick,
            createCompetitiveConfig(STANDARD_CONFIG, 3),
          );
          expect(decoded.length).toBe(2);
          expect(decoded[0]?.playerId).toBe(2);
          expect(decoded[1]?.playerId).toBe(1);
        }
      });

      // Read-only spectator catches up to identical root hash and cannot spoof commands
      const rigSpectator = createHeadlessClientRig();
      try {
        const specState = await rigSpectator.client.connect(roomId, {
          spectator: true,
        });
        expect(specState.slot).toBe(0);
        expect(specState.role).toBe('spectator');
        expect(rigSpectator.getTick()).toBe(baseTick + 8);
        expect(rigSpectator.getHashes().root).toBe(rig1.getHashes().root);

        rigSpectator.sendRawBinary(
          encodeClientCommandsFrame({
            branchId: 0,
            tick: 0,
            commands: [createPlaceBuildingCmd(0, 0, 1, 42, 34, BUILDING_WALL)],
          }),
        );
        await waitUntil(
          () => (rigSpectator.getLastError() ?? '').includes('Spectators cannot'),
          'spectator-rejected',
        );
      } finally {
        rigSpectator.dispose();
      }
    } finally {
      rig1.dispose();
      rig2.dispose();
    }
  });

  it('pins Safe-Spots on forced disconnect, validates Snapshot v6 headers, hydrates late rejoiners via initFromSnapshot without stalling peers, and falls back to tick-0 on corrupted snapshot body', async () => {
    const roomId = 'coop-catchup-beta';
    const stub = env.ROOM_DO.getByName(roomId);

    const rig1 = createHeadlessClientRig();
    const rig2 = createHeadlessClientRig();
    const rig3 = createHeadlessClientRig();
    const rig4 = createHeadlessClientRig();

    try {
      await rig1.client.connect(roomId, {
        seed: DO_FIXTURES.seed + 1,
        playerCount: 4,
      });
      await rig2.client.connect(roomId);
      const tokenSlot2 = rig2.client.getSessionToken();
      expect(tokenSlot2).not.toBeNull();

      rig1.client.sendPause(true);
      await waitUntil(async () => (await stub.getRoomInspection()).paused);

      // Advance 15 ticks with live building commands
      rig1.client.sendTileAction('place', 40, 33, BUILDING_PYLON);
      await stub.stepAuthoritativeTicks(5);
      rig2.client.sendTileAction('place', 42, 33, BUILDING_TURRET_PULSE);
      await stub.stepAuthoritativeTicks(10);

      const preDisconnectTick = (await stub.getRoomInspection()).currentTick;
      await waitUntil(
        () =>
          rig1.getTick() === preDisconnectTick &&
          rig2.getTick() === preDisconnectTick,
      );

      // Non-designated slot #2 attempting to upload a snapshot while slot #1 is connected is rejected!
      const prematureExport = await rig2.host.exportState();
      const nonDesignatedRes = await stub.uploadSnapshot(
        tokenSlot2 ?? '',
        0,
        prematureExport.tick,
        prematureExport.hashes.root,
        prematureExport.snapshot,
      );
      expect(nonDesignatedRes.accepted).toBe(false);
      expect(nonDesignatedRes.reason).toContain('Only designated uploader slot #1');

      // Forced disconnect of Client 2 -> pins Safe-Spot at exact disconnect tick
      rig2.forceCloseSocket(1000, 'network drop');
      await waitUntil(
        async () => (await stub.getRoomInspection()).safeSpots.length === 1,
      );
      const afterDropInfo = await stub.getRoomInspection();
      expect(afterDropInfo.safeSpots[0]?.tick).toBe(preDisconnectTick);
      expect(afterDropInfo.safeSpots[0]?.reason).toBe('disconnect:slot-2');

      // Client 1 uploads a valid Snapshot v6 via exportState()
      expect(await rig1.client.uploadSnapshotNow()).toBe(true);
      await waitUntil(
        async () => (await stub.getRoomInspection()).snapshotTicks.length === 1,
      );
      const snapTick = (await stub.getRoomInspection()).snapshotTicks[0] ?? 0;
      expect(snapTick).toBe(preDisconnectTick);

      // Tampered Snapshot v6 header upload (wrong seed / truncated bytes) must be rejected by inspectSnapshotHeader!
      const hostToken = rig1.client.getSessionToken() ?? '';
      const validExport = await rig1.host.exportState();
      const wrongSeedSnap = validExport.snapshot.slice();
      // Corrupt magic header byte 0 -> inspectSnapshotHeader rejects
      wrongSeedSnap[0] = 0x00;
      const badHeaderRes = await stub.uploadSnapshot(
        hostToken,
        0,
        validExport.tick,
        validExport.hashes.root,
        wrongSeedSnap,
      );
      expect(badHeaderRes.accepted).toBe(false);
      expect(badHeaderRes.reason).toContain('Snapshot v6 header rejected');

      // Advance 6 more ticks with new commands while Client 2 is offline (Client 1 never stalls!)
      rig1.client.sendTileAction('place', 43, 33, BUILDING_WALL);
      await stub.stepAuthoritativeTicks(6);
      const targetCatchupTick = preDisconnectTick + 6;
      await waitUntil(() => rig1.getTick() === targetCatchupTick);

      // Late-join Client 3 -> hydrates from Snapshot v6 (`snapTick > 0`) + delta tick_commands!
      const s3 = await rig3.client.connect(roomId);
      expect(s3.slot).toBe(3);
      expect(s3.hydratedSnapshotTick).toBe(snapTick);
      expect(s3.usedSnapshotFallback).toBe(false);
      expect(rig3.getMinReplayableTick()).toBe(snapTick);
      expect(rig3.getTick()).toBe(targetCatchupTick);
      expect(rig3.getHashes().root).toBe(rig1.getHashes().root);

      // Rejoin Client 2 using its original sessionToken -> reclaims slot #2!
      const rig2Rejoin = createHeadlessClientRig();
      try {
        const rejoined = await rig2Rejoin.client.connect(roomId, {
          ...(tokenSlot2 !== null ? { sessionToken: tokenSlot2 } : {}),
        });
        expect(rejoined.slot).toBe(2);
        expect(rig2Rejoin.getTick()).toBe(targetCatchupTick);
        expect(rig2Rejoin.getHashes().root).toBe(rig1.getHashes().root);
      } finally {
        rig2Rejoin.dispose();
      }

      // Corrupt a deep interior terrain/building byte inside SQLite's stored snapshot
      // (keeping header valid) -> joining Client 4 detects expectedRootHash mismatch
      // and automatically falls back to trustless tick-0 tick_commands replay!
      await runInDurableObject(stub, async (_instance, state) => {
        const snapRow = state.storage.sql
          .exec<{ tick: number; state_blob: ArrayBuffer }>(
            'SELECT tick, state_blob FROM snapshots WHERE tick = ?',
            snapTick,
          )
          .one();
        const mutated = new Uint8Array(snapRow.state_blob.slice(0));
        const bodyOffset = 300;
        mutated[bodyOffset] = ((mutated[bodyOffset] ?? 0) ^ 0x01) & 0xff;
        state.storage.sql.exec(
          'UPDATE snapshots SET state_blob = ? WHERE tick = ?',
          mutated,
          snapTick,
        );
      });

      const s4 = await rig4.client.connect(roomId);
      expect(s4.slot).toBe(4);
      expect(s4.usedSnapshotFallback).toBe(true);
      expect(rig4.getMinReplayableTick()).toBe(0);
      expect(rig4.getTick()).toBe(targetCatchupTick);
      expect(rig4.getHashes().root).toBe(rig1.getHashes().root);
    } finally {
      rig1.dispose();
      rig2.dispose();
      rig3.dispose();
      rig4.dispose();
    }
  });

  it('requires majority rewind vote across connected players, truncates SQLite > K in transactionSync with 0 copied rows, and silently drops stale branchId packets', async () => {
    const roomId = 'coop-rewind-gamma';
    const stub = env.ROOM_DO.getByName(roomId);

    const rig1 = createHeadlessClientRig();
    const rig2 = createHeadlessClientRig();
    const rigLate = createHeadlessClientRig();

    try {
      await rig1.client.connect(roomId, {
        seed: DO_FIXTURES.seed + 2,
        playerCount: 2,
      });
      await rig2.client.connect(roomId);

      rig1.client.sendPause(true);
      await waitUntil(async () => (await stub.getRoomInspection()).paused);

      // Step to tick 10, record expected hash at tick 10
      rig1.client.sendTileAction('place', 38, 34, BUILDING_PYLON);
      await stub.stepAuthoritativeTicks(10);
      const rewindTargetTick = (await stub.getRoomInspection()).currentTick;
      await waitUntil(
        () =>
          rig1.getTick() === rewindTargetTick &&
          rig2.getTick() === rewindTargetTick,
      );
      const hashAtTarget = rig1.getHashes().root;

      // Step further to tick 22 with extra commands + snapshot at tick 22 (> K)
      rig2.client.sendTileAction('place', 39, 34, BUILDING_WALL);
      await stub.stepAuthoritativeTicks(12);
      const futureTick = rewindTargetTick + 12;
      await waitUntil(
        () => rig1.getTick() === futureTick && rig2.getTick() === futureTick,
      );
      expect(await rig1.client.uploadSnapshotNow()).toBe(true);
      await waitUntil(
        async () => (await stub.getRoomInspection()).snapshotTicks.includes(futureTick),
      );

      // Late-joining spectator hydrates at futureTick (minReplayableTick = futureTick > rewindTargetTick)
      const lateSpec = await rigLate.client.connect(roomId, { spectator: true });
      expect(lateSpec.hydratedSnapshotTick).toBe(futureTick);
      expect(rigLate.getMinReplayableTick()).toBe(futureTick);

      // Player 1 proposes rewind to rewindTargetTick -> 1/2 votes (proposal broadcast, not yet committed)
      rig1.client.requestRewind(rewindTargetTick, true);
      await waitUntil(() => rig2.client.getState().rewindProposal !== null);
      expect(rig2.client.getState().rewindProposal?.targetTick).toBe(
        rewindTargetTick,
      );
      expect((await stub.getRoomInspection()).branchId).toBe(0);

      // Player 2 approves -> 2/2 votes -> transactionSync bumps branchId=1 & truncates > K!
      rig2.client.approvePendingRewind();
      await waitUntil(
        () =>
          rig1.getBranchId() === 1 &&
          rig2.getBranchId() === 1 &&
          rigLate.getBranchId() === 1 &&
          rig1.getTick() === rewindTargetTick &&
          rig2.getTick() === rewindTargetTick &&
          rigLate.getTick() === rewindTargetTick,
      );

      expect(rig1.getHashes().root).toBe(hashAtTarget);
      expect(rig2.getHashes().root).toBe(hashAtTarget);
      expect(rigLate.getHashes().root).toBe(hashAtTarget);

      // Inspect SQLite tables directly: branch_id=1, current_tick=K, and ZERO rows > K remain!
      await runInDurableObject(stub, async (_instance, state) => {
        const meta = state.storage.sql
          .exec<{ branch_id: number; current_tick: number }>(
            'SELECT branch_id, current_tick FROM room_meta WHERE id = 1',
          )
          .one();
        expect(meta.branch_id).toBe(1);
        expect(meta.current_tick).toBe(rewindTargetTick);

        const futureCmds = state.storage.sql
          .exec<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM tick_commands WHERE tick > ?',
            rewindTargetTick,
          )
          .one();
        const futureSnaps = state.storage.sql
          .exec<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM snapshots WHERE tick > ?',
            rewindTargetTick,
          )
          .one();
        const futureSpots = state.storage.sql
          .exec<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM safe_spots WHERE tick > ?',
            rewindTargetTick,
          )
          .one();

        expect(futureCmds.cnt).toBe(0);
        expect(futureSnaps.cnt).toBe(0);
        expect(futureSpots.cnt).toBe(0);
      });

      // Stale command packet carrying superseded branchId=0 must be silently dropped!
      const competitive = createCompetitiveConfig(STANDARD_CONFIG, 2);
      rig1.sendRawBinary(
        encodeClientCommandsFrame(
          {
            branchId: 0,
            tick: 0,
            commands: [createRemoveBuildingCmd(0, 0, 1, 38, 34)],
          },
          competitive,
        ),
      );
      await stub.stepAuthoritativeTicks(2);
      await waitUntil(
        () =>
          rig1.getTick() === rewindTargetTick + 2 &&
          rig2.getTick() === rewindTargetTick + 2,
      );

      await runInDurableObject(stub, async (_instance, state) => {
        const postRewindCmds = state.storage.sql
          .exec<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM tick_commands WHERE tick > ?',
            rewindTargetTick,
          )
          .one();
        expect(postRewindCmds.cnt).toBe(0);
      });
    } finally {
      rig1.dispose();
      rig2.dispose();
      rigLate.dispose();
    }
  });

  it('survives DO hibernation eviction, stops the 50 ms timer on Victory/Defeat consensus or empty room, and exports desync bug bundles', async () => {
    const roomId = 'coop-hibernate-delta';
    const stub = env.ROOM_DO.getByName(roomId);

    const rig1 = createHeadlessClientRig();
    const rig2 = createHeadlessClientRig();

    try {
      await rig1.client.connect(roomId, {
        seed: DO_FIXTURES.seed + 3,
        playerCount: 2,
      });
      await rig2.client.connect(roomId);

      // Active unpaused room with connected players runs the in-memory 50 ms metronome (0 setAlarm)
      await waitUntil(async () => {
        const info = await stub.getRoomInspection();
        return info.activeTimer && info.currentTick >= 2;
      });
      expect(await runDurableObjectAlarm(stub)).toBe(false);

      // Pause -> clears 50 ms timer immediately so DO can hibernate
      rig1.client.sendPause(true);
      await waitUntil(async () => {
        const info = await stub.getRoomInspection();
        return info.paused && !info.activeTimer;
      });
      const tickBeforeEviction = (await stub.getRoomInspection()).currentTick;
      await waitUntil(
        () =>
          rig1.getTick() === tickBeforeEviction &&
          rig2.getTick() === tickBeforeEviction,
      );

      // Queue a building command while paused, then evict DO -> command must survive hibernation!
      rig1.client.sendTileAction('place', 37, 34, BUILDING_PYLON);
      await waitUntil(async () => {
        let hasPendingBlob = false;
        await runInDurableObject(stub, async (_inst, state) => {
          const row = state.storage.sql
            .exec<{ has_blob: number }>(
              'SELECT CASE WHEN pending_commands_blob IS NOT NULL THEN 1 ELSE 0 END AS has_blob FROM room_meta WHERE id = 1',
            )
            .one();
          hasPendingBlob = row.has_blob === 1;
        });
        return hasPendingBlob;
      });

      // Evict the Durable Object from memory (simulating Cloudflare WebSocket Hibernation!)
      await evictDurableObject(stub);

      // Auto-response / message after eviction wakes DO, rehydrating room_meta + pendingCommands + ws.deserializeAttachment()
      rig1.sendRawText(WS_KEEPALIVE_PING);
      await waitUntil(() => rig1.getReceivedTexts().includes(WS_KEEPALIVE_PONG));

      await stub.stepAuthoritativeTicks(1);
      await waitUntil(
        () =>
          rig1.getTick() === tickBeforeEviction + 1 &&
          rig2.getTick() === tickBeforeEviction + 1,
      );
      expect((await stub.getRoomInspection()).tickCommandRowCount).toBe(1);
      expect(rig1.getHashes().root).toBe(rig2.getHashes().root);

      rig1.client.sendPause(false);
      await waitUntil(async () => {
        const info = await stub.getRoomInspection();
        return !info.paused && info.activeTimer && info.currentTick > tickBeforeEviction + 1;
      });

      // Victory consensus across both peers -> immediately stops the 50 ms metronome!
      const victoryTick = (await stub.getRoomInspection()).currentTick;
      await waitUntil(
        () => rig1.getTick() >= victoryTick && rig2.getTick() >= victoryTick,
      );
      const consensusHashes = rig1.getHashes();

      rig1.sendRawBinary(
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: victoryTick,
          matchStatus: MATCH_STATUS_VICTORY,
          hashes: consensusHashes,
        }),
      );
      rig2.sendRawBinary(
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: victoryTick,
          matchStatus: MATCH_STATUS_VICTORY,
          hashes: consensusHashes,
        }),
      );

      await waitUntil(async () => {
        const info = await stub.getRoomInspection();
        return (
          info.matchStatus === MATCH_STATUS_VICTORY &&
          info.paused &&
          !info.activeTimer
        );
      });

      // Continue Sandbox -> pause -> evict DO -> unpause must rehydrate sandbox_continue=1 and resume 50 ms timer!
      rig1.client.sendContinueSandbox();
      await waitUntil(async () => {
        const info = await stub.getRoomInspection();
        return !info.paused && info.activeTimer;
      });
      rig1.client.sendPause(true);
      await waitUntil(async () => (await stub.getRoomInspection()).paused);
      const tickPostSandboxEvict = (await stub.getRoomInspection()).currentTick;
      await evictDurableObject(stub);
      rig1.client.sendPause(false);
      await waitUntil(async () => {
        const info = await stub.getRoomInspection();
        return !info.paused && info.activeTimer && info.currentTick > tickPostSandboxEvict;
      });
      rig1.client.sendPause(true);
      await waitUntil(async () => (await stub.getRoomInspection()).paused);

      // Inject a divergent `economy` subsystem hash at tick 1 -> detects exact diverging subsystem & exports bug bundle
      const roomIdDesync = 'coop-desync-epsilon';
      const rigA = createHeadlessClientRig();
      const rigB = createHeadlessClientRig();
      try {
        await rigA.client.connect(roomIdDesync, {
          seed: DO_FIXTURES.seed + 4,
          playerCount: 2,
        });
        await rigB.client.connect(roomIdDesync);
        rigA.client.sendPause(true);
        const desyncStub = env.ROOM_DO.getByName(roomIdDesync);
        await waitUntil(async () => (await desyncStub.getRoomInspection()).paused);

        rigA.client.sendTileAction('place', 40, 34, BUILDING_PYLON);
        await desyncStub.stepAuthoritativeTicks(3);
        const dTick = (await desyncStub.getRoomInspection()).currentTick;
        await waitUntil(() => rigA.getTick() === dTick && rigB.getTick() === dTick);

        const realH = rigA.getHashes();
        rigA.sendRawBinary(
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: dTick,
            matchStatus: MATCH_STATUS_ACTIVE,
            hashes: realH,
          }),
        );
        rigB.sendRawBinary(
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: dTick,
            matchStatus: MATCH_STATUS_ACTIVE,
            hashes: {
              ...realH,
              economy: (realH.economy ^ 0xdead0001) >>> 0,
              root: (realH.root ^ 0xdead0001) >>> 0,
            },
          }),
        );

        await waitUntil(
          () => rigA.client.getState().desyncAlert?.subsystem === 'economy',
        );

        // Evict desynced DO -> activeDesync must rehydrate from SQLite room_desync & block unpausing!
        await evictDurableObject(desyncStub);
        const bugBundle = await rigA.client.exportDesyncBugBundle();
        expect(bugBundle.desyncSubsystem).toBe('economy');
        expect(bugBundle.serverBundle.desync?.subsystem).toBe('economy');
        expect(bugBundle.serverBundle.desync?.tick).toBe(dTick);
        expect(bugBundle.serverBundle.replayStreamHex.length).toBeGreaterThan(2);

        rigA.client.sendPause(false);
        await waitUntil(() =>
          (rigA.getLastError() ?? '').includes('halted due to desync'),
        );
        expect((await desyncStub.getRoomInspection()).paused).toBe(true);
      } finally {
        rigA.dispose();
        rigB.dispose();
      }

      // Malicious designated uploader attempting to poison snapshots with a valid-header /
      // tampered-interior Snapshot v6 + self-consistent fakeRootHash is refuted by WS_S2C_HASH_CHECK
      // against honest slot #2 and evicted from SQLite before any late joiner can hydrate it!
      const roomIdPoison = 'coop-poison-zeta';
      const poisonStub = env.ROOM_DO.getByName(roomIdPoison);
      const rigMal = createHeadlessClientRig();
      const rigHonest = createHeadlessClientRig();
      try {
        const poisonConfig = createCompetitiveConfig(STANDARD_CONFIG, 2);
        await rigMal.client.connect(roomIdPoison, {
          seed: DO_FIXTURES.seed + 5,
          playerCount: 2,
        });
        await rigHonest.client.connect(roomIdPoison);
        rigMal.client.sendPause(true);
        await waitUntil(async () => (await poisonStub.getRoomInspection()).paused);

        await poisonStub.stepAuthoritativeTicks(4);
        const pTick = (await poisonStub.getRoomInspection()).currentTick;
        await waitUntil(
          () => rigMal.getTick() === pTick && rigHonest.getTick() === pTick,
        );

        // Craft a valid-header Snapshot v6 at pTick with extra building command (different state + fakeRootHash)
        const craftedSim = createSwarmSim();
        craftedSim.init(DO_FIXTURES.seed + 5, poisonConfig);
        craftedSim.step(1, [createPlaceBuildingCmd(1, 0, 1, 35, 34, BUILDING_WALL)]);
        for (let t = 2; t <= pTick; t++) {
          craftedSim.step(t, []);
        }
        const craftedBlob = craftedSim.serialize();
        const fakeRootHash = craftedSim.hash().root;
        expect(fakeRootHash).not.toBe(rigHonest.getHashes().root);

        const malToken = rigMal.client.getSessionToken() ?? '';
        const upRes = await poisonStub.uploadSnapshot(
          malToken,
          0,
          pTick,
          fakeRootHash,
          craftedBlob,
        );
        expect(upRes.accepted).toBe(true);
        // Never marked verified=1; WS_S2C_HASH_CHECK prompts honest slot #2 heartbeat,
        // which immediately deletes the poisoned snapshot and halts the room with desync!
        await waitUntil(
          async () => (await poisonStub.getRoomInspection()).desync !== null,
        );
        const poisonInfo = await poisonStub.getRoomInspection();
        expect(poisonInfo.snapshotTicks).toEqual([]);
      } finally {
        rigMal.dispose();
        rigHonest.dispose();
      }
    } finally {
      rig1.dispose();
      rig2.dispose();
    }

    // Once all clients disconnect, RoomDO has 0 open sockets and 0 active timers
    await waitUntil(async () => {
      const info = await stub.getRoomInspection();
      return info.connectedSockets === 0 && !info.activeTimer;
    });
  });
});
