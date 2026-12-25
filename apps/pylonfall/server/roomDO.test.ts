import {
  evictDurableObject,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { env, exports as workerExports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ROOM_ERR_TAG_FULL,
  ROOM_ERR_TAG_NOT_INITIALIZED,
  createRoomFullError,
  createRoomNotInitializedError,
  parseRoomRpcError,
} from '@terribleturtles/ironstep/cloudflare';
import { coerceBinaryPayload } from '@terribleturtles/ironstep/protocol';
import { Timeline } from '@terribleturtles/ironstep/sim';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import {
  PYLON_PROTOCOL_CODEC,
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  encodeClientContinueSandboxFrame,
  encodeClientCursorFrame,
  encodeClientHostResetFrame,
} from '../src/game/net/protocol.ts';
import type {
  CatchupTickEntry,
  JoinRoomRequest,
} from '../src/game/net/protocol.ts';
import { RoomClient } from '../src/game/net/roomClient.ts';
import type {
  OpenRoomSocketFn,
  RoomFetchFn,
  RoomSimExportView,
  RoomSimHost,
  RoomSimTelemetryView,
} from '../src/game/net/roomClient.ts';
import { decodeTickCommands } from '../src/game/sim/codec.ts';
import {
  BUILDING_PYLON,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_VICTORY,
  PRESET_LARGE,
  PRESET_STANDARD,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
  RULE_FLAG_NONE,
  STANDARD_CONFIG,
  createClearUnitsCmd,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
} from '../src/game/sim/config.ts';
import type { SwarmCommand } from '../src/game/sim/config.ts';
import { createSwarmSim } from '../src/game/sim/swarmSim.ts';
import {
  MAX_PENDING_COMMANDS_BLOB_BYTES,
  RoomDO,
  encodeBoundedPendingCommandsBlob,
} from './roomDO.ts';

const {
  encodeClientCommandsFrame,
  encodeClientDismissSafeSpotFrame,
  encodeClientHeartbeatFrame,
  encodeClientLobbyConfigFrame,
  encodeClientLobbyReadyFrame,
  encodeClientLobbyStartFrame,
  encodeClientPauseFrame,
  encodeClientReturnToLobbyFrame,
  encodeClientRewindCancelFrame,
  encodeClientRewindVoteFrame,
  encodeClientSnapshotUploadFrame,
} = PYLON_PROTOCOL_CODEC;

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
  readonly getHashes: () => StateDigest;
  readonly getLastError: () => string | null;
  readonly sendRawBinary: (bytes: Uint8Array) => void;
  readonly sendRawText: (text: string) => void;
  readonly getReceivedTexts: () => readonly string[];
  readonly getReceivedSummary: () => readonly string[];
  readonly forceCloseSocket: (code?: number, reason?: string) => void;
  readonly dispose: () => void;
};

let activeTestIpSeq = 0;

function activeTestClientIp(): string {
  return `198.51.100.${(activeTestIpSeq % 250) + 1}`;
}

const workerFetch: RoomFetchFn = async (input, init) => {
  const headers = new Headers(init?.headers);
  if (!headers.has('CF-Connecting-IP')) {
    headers.set('CF-Connecting-IP', activeTestClientIp());
  }
  return workerExports.default.fetch(input, { ...init, headers });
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
  let latestHashes: StateDigest = {
    root: 0,
    slots: [0, 0, 0, 0, 0],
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
        Origin: DO_FIXTURES.baseOrigin,
        Upgrade: 'websocket',
        'Sec-WebSocket-Protocol': protocols.join(', '),
        'CF-Connecting-IP': activeTestClientIp(),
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
  timeoutMs = 8000,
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
  beforeEach(() => {
    activeTestIpSeq++;
  });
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

      // Client 1 uploads a valid Snapshot v6 via exportState(), corroborated by connected Client 2 (>= 2 peer quorum!)
      expect(await rig1.client.uploadSnapshotNow()).toBe(true);
      await waitUntil(
        async () => (await stub.getRoomInspection()).snapshotTicks.length === 1,
      );
      const snapTick = (await stub.getRoomInspection()).snapshotTicks[0] ?? 0;
      expect(snapTick).toBe(preDisconnectTick);

      // Forced disconnect of Client 2 -> pins Safe-Spot at exact disconnect tick
      rig2.forceCloseSocket(1000, 'network drop');
      await waitUntil(
        async () => (await stub.getRoomInspection()).safeSpots.length === 1,
      );
      const afterDropInfo = await stub.getRoomInspection();
      expect(afterDropInfo.safeSpots[0]?.tick).toBe(preDisconnectTick);
      expect(afterDropInfo.safeSpots[0]?.reason).toBe('disconnect:slot-2');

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
      expect(badHeaderRes.reason).toContain('Snapshot header rejected');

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
              root: (realH.root ^ 0xdead0001) >>> 0,
              slots: [
                realH.slots[0],
                realH.slots[1],
                (realH.slots[2] ^ 0xdead0001) >>> 0,
                realH.slots[3],
                realH.slots[4],
              ],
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

  it('rejects first-join spectators with 404, sizes rooms 2..8 with mapLayoutId & displayNames, tracks live spectatorCount, and relays ephemeral teammate cursors with 0 setAlarm()', async () => {
    const roomId = 'coop-wave52c-roster';
    const stub = env.ROOM_DO.getByName(roomId);

    // 1. First-join spectator on an uninitialized room must fail with 404 before creating room_meta
    const prematureSpecRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${roomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ spectator: true }),
      },
    );
    expect(prematureSpecRes.status).toBe(404);
    const prematureSpecErr: unknown = await prematureSpecRes.json();
    expect(prematureSpecErr).toEqual({
      error: `Room "${roomId}" has not been initialized yet; a player must create it first`,
    });
    expect((await stub.getRoomInspection()).initialized).toBe(false);
    await runInDurableObject(stub, async (_inst, state) => {
      const roomTables = state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
        )
        .toArray();
      expect(roomTables).toEqual([]);
    });

    const rigHost = createHeadlessClientRig();
    const rigGuest = createHeadlessClientRig();
    const rigSpec = createHeadlessClientRig();

    try {
      const hostState = await rigHost.client.connect(roomId, {
        seed: DO_FIXTURES.seed + 10,
        playerCount: 6,
        mapLayoutId: MAP_LAYOUT_OPEN,
        displayName: '  Commander Ada  ',
      });
      expect(hostState.slot).toBe(1);
      expect(hostState.role).toBe('host');
      expect(hostState.config.playerCount).toBe(6);
      expect(hostState.config.mapLayoutId).toBe(MAP_LAYOUT_OPEN);

      const guestState = await rigGuest.client.connect(roomId, {
        displayName: 'Orion',
      });
      expect(guestState.slot).toBe(2);
      expect(guestState.role).toBe('guest');

      const specState = await rigSpec.client.connect(roomId, {
        spectator: true,
      });
      expect(specState.role).toBe('spectator');
      expect(specState.slot).toBe(0);

      await waitUntil(
        () =>
          rigHost.client.getState().players.length === 2 &&
          rigHost.client.getState().spectatorCount === 1 &&
          rigGuest.client.getState().spectatorCount === 1,
        'player-directory-sync',
      );
      expect(rigHost.client.getState().players).toEqual([
        { slot: 1, role: 'host', displayName: 'Commander Ada', connected: true },
        { slot: 2, role: 'guest', displayName: 'Orion', connected: true },
      ]);

      // Ephemeral teammate cursor relay (0 SQLite tables/alarms)
      expect(
        rigHost.client.sendCursorHover(22, 31, 'place', BUILDING_PYLON),
      ).toBe(true);
      await waitUntil(
        () => rigGuest.client.getTeammateCursors().length === 1,
        'peer-cursor-relay',
      );
      expect(rigGuest.client.getTeammateCursors()[0]).toMatchObject({
        slot: 1,
        displayName: 'Commander Ada',
        tool: 'place',
        buildingId: BUILDING_PYLON,
        tileX: 22,
        tileY: 31,
      });
      expect(await runDurableObjectAlarm(stub)).toBe(false);

      // Pointer leave (-1, -1) clears teammate cursor immediately
      expect(rigHost.client.sendCursorHover(-1, -1, 'inspect', 0)).toBe(true);
      await waitUntil(
        () => rigGuest.client.getTeammateCursors().length === 0,
        'peer-cursor-leave',
      );

      // Spectator disconnect decrements live spectatorCount without pinning a player Safe-Spot
      rigSpec.dispose();
      await waitUntil(
        () => rigHost.client.getState().spectatorCount === 0,
        'spectator-count-drop',
      );
      expect((await stub.getRoomInspection()).safeSpots).toEqual([]);
    } finally {
      rigHost.dispose();
      rigGuest.dispose();
      rigSpec.dispose();
    }
  });

  it('syncs paused blueprints with 0%-burn cancel-on-undo, persists pausedBySlot & rewindProposal across hibernation, orders disconnect auto-commit before Safe-Spot, dismisses Safe-Spots, and executes atomic hostReset', async () => {
    const roomId = 'coop-wave52c-hardening';
    const stub = env.ROOM_DO.getByName(roomId);

    const rig1 = createHeadlessClientRig();
    const rig2 = createHeadlessClientRig();
    const rig3 = createHeadlessClientRig();
    const rig4 = createHeadlessClientRig();
    const rigSpec = createHeadlessClientRig();

    try {
      await rig1.client.connect(roomId, {
        seed: DO_FIXTURES.seed + 20,
        playerCount: 4,
        displayName: 'HostOne',
      });
      await rig2.client.connect(roomId, { displayName: 'GuestTwo' });

      // GuestTwo pauses -> pausedBySlot=2 synced & persisted across DO hibernation
      expect(rig2.client.sendPause(true)).toBe(true);
      await waitUntil(
        () =>
          rig1.client.getState().paused &&
          rig1.client.getState().pausedBySlot === 2 &&
          rig2.client.getState().pausedBySlot === 2,
        'paused-by-slot-2',
      );

      await evictDurableObject(stub);

      // Slot #3 joins after eviction -> hydrates pausedBySlot=2 from SQLite catch-up/welcome
      const s3 = await rig3.client.connect(roomId, { displayName: 'GuestThree' });
      expect(s3.slot).toBe(3);
      expect(s3.paused).toBe(true);
      expect(s3.pausedBySlot).toBe(2);

      const baseTick = (await stub.getRoomInspection()).currentTick;
      await waitUntil(
        () =>
          rig1.getTick() === baseTick &&
          rig2.getTick() === baseTick &&
          rig3.getTick() === baseTick,
      );

      // Compute reference hash for 1 untouched tick after baseTick (0 credits spent)
      const untouchedSim = createSwarmSim();
      untouchedSim.init(
        DO_FIXTURES.seed + 20,
        createCompetitiveConfig(STANDARD_CONFIG, 4),
      );
      for (let t = 1; t <= baseTick + 1; t++) {
        untouchedSim.step(t, []);
      }
      const expectedZeroBurnHash = untouchedSim.hash();

      // Paused blueprint live broadcast + same-tile cancel-on-undo (0% credit burn!)
      expect(
        rig1.client.sendTileAction('place', 40, 34, BUILDING_PYLON),
      ).toBe(true);
      await waitUntil(
        () =>
          rig2.client.getPendingBlueprints().length === 1 &&
          rig3.client.getPendingBlueprints().length === 1,
        'paused-blueprint-broadcast',
      );
      expect(rig2.client.getPendingBlueprints()[0]).toMatchObject({
        tileX: 40,
        tileY: 34,
        tool: 'place',
        buildingId: BUILDING_PYLON,
        playerId: 1,
        plannerName: 'HostOne',
        paused: true,
      });

      // Undo on the same tile while still paused -> cancels queued build cleanly (0 commands executed)
      expect(
        rig1.client.sendTileAction('remove', 40, 34, BUILDING_WALL),
      ).toBe(true);
      await waitUntil(
        () =>
          rig1.client.getPendingBlueprints().length === 0 &&
          rig2.client.getPendingBlueprints().length === 0 &&
          rig3.client.getPendingBlueprints().length === 0,
        'paused-blueprint-undo',
      );

      await stub.stepAuthoritativeTicks(1);
      await waitUntil(() => rig1.getTick() === baseTick + 1);
      expect(rig1.getHashes().slots[2]).toBe(expectedZeroBurnHash.slots[2]);
      expect(rig1.getHashes().root).toBe(expectedZeroBurnHash.root);

      // Step to checkpointTick with a real building, then step 6 more ticks
      rig1.client.sendTileAction('place', 40, 34, BUILDING_PYLON);
      await stub.stepAuthoritativeTicks(4);
      const checkpointTick = (await stub.getRoomInspection()).currentTick;
      await waitUntil(() => rig1.getTick() === checkpointTick);
      const hashAtCheckpoint = rig1.getHashes().root;

      rig2.client.sendTileAction('place', 41, 34, BUILDING_WALL);
      await stub.stepAuthoritativeTicks(6);
      const aheadTick = checkpointTick + 6;
      await waitUntil(
        () =>
          rig1.getTick() === aheadTick &&
          rig2.getTick() === aheadTick &&
          rig3.getTick() === aheadTick,
      );

      // Propose rewind in 3-player room (1/3 votes, votesRequired=2), evict DO, and join Slot #4 + Spectator
      expect(
        rig1.client.requestRewind(checkpointTick, true, 'manual'),
      ).toBe(true);
      await waitUntil(
        () => rig2.client.getState().rewindProposal?.targetTick === checkpointTick,
        'rewind-proposal-1',
      );
      expect(rig2.client.getState().rewindProposal?.reason).toBe('manual');

      await evictDurableObject(stub);

      const s4 = await rig4.client.connect(roomId, { displayName: 'GuestFour' });
      await rigSpec.client.connect(roomId, { spectator: true });
      expect(s4.slot).toBe(4);
      // Persisted rewindProposal hydrated across hibernation!
      expect(s4.rewindProposal?.targetTick).toBe(checkpointTick);
      expect(s4.rewindProposal?.proposerSlot).toBe(1);
      expect(s4.rewindProposal?.reason).toBe('manual');

      // Proposer cancels rewind -> clears across all 4 players
      expect(rig1.client.cancelOrDeclineRewind()).toBe(true);
      await waitUntil(
        () =>
          rig1.client.getState().rewindProposal === null &&
          rig2.client.getState().rewindProposal === null &&
          rig4.client.getState().rewindProposal === null,
        'proposer-cancelled',
      );

      // Re-propose in 4-player room (votesRequired = floor(4/2)+1 = 3); two peers decline -> cancels once majority impossible (4 - 2 < 3)
      expect(
        rig1.client.requestRewind(checkpointTick, true, 'manual'),
      ).toBe(true);
      await waitUntil(() => rig2.client.getState().rewindProposal !== null);
      expect(rig2.client.cancelOrDeclineRewind()).toBe(true);
      await waitUntil(
        () => (rig1.client.getState().rewindProposal?.declinedMask ?? 0) !== 0,
        'first-decline-recorded',
      );
      expect(rig3.client.cancelOrDeclineRewind()).toBe(true);
      await waitUntil(
        () =>
          rig1.client.getState().rewindProposal === null &&
          rig4.client.getState().rewindProposal === null,
        'majority-impossible-cancel',
      );

      // 4-player room disconnect ordering test:
      // Slot 1 & Slot 2 vote Yes (2/3 votes needed while 4 connected -> not yet committed).
      // Non-voter Slot 4 disconnects -> remaining=3, votesRequired=2 -> auto-commits rewind to checkpointTick (branchId=1)
      // FIRST, and THEN inserts Slot 4's disconnect Safe-Spot on surviving (branchId=1, tick=checkpointTick)!
      expect(
        rig1.client.requestRewind(checkpointTick, true, 'safe_spot'),
      ).toBe(true);
      await waitUntil(() => rig2.client.getState().rewindProposal !== null);
      expect(rig2.client.approvePendingRewind()).toBe(true);
      await waitUntil(
        () => rig3.client.getState().rewindProposal?.votedMask === 0b0011,
        'two-of-three-votes',
      );
      expect((await stub.getRoomInspection()).branchId).toBe(0);

      rig4.forceCloseSocket(1000, 'slot4 drop');
      await waitUntil(
        () =>
          rig1.getBranchId() === 1 &&
          rig2.getBranchId() === 1 &&
          rig3.getBranchId() === 1 &&
          rig1.getTick() === checkpointTick &&
          rig1.client.getState().latestSafeSpots.length === 1,
        'disconnect-autocommit-and-safespot',
      );
      expect(rig1.getHashes().root).toBe(hashAtCheckpoint);
      expect(rig1.client.getState().paused).toBe(true);
      const survivingSpot = rig1.client.getState().latestSafeSpots[0];
      expect(survivingSpot?.branchId).toBe(1);
      expect(survivingSpot?.tick).toBe(checkpointTick);
      expect(survivingSpot?.reason).toBe('disconnect:slot-4');

      // Safe-Spot Dismiss deletes row in SQLite and broadcasts dismissal to all peers
      expect(rig2.client.dismissSafeSpot(survivingSpot?.id ?? 0)).toBe(true);
      await waitUntil(
        () =>
          rig1.client.getState().latestSafeSpots.length === 0 &&
          rig3.client.getState().latestSafeSpots.length === 0,
        'safespot-dismissed',
      );
      expect((await stub.getRoomInspection()).safeSpots).toEqual([]);

      // Exact-tick Safe-Spot cleanup on rewind: step 3 ticks, disconnect Slot 3 at tick K2, rewind to exact tick K2 -> 0 stale Safe-Spots remain!
      await stub.stepAuthoritativeTicks(3);
      const k2Tick = checkpointTick + 3;
      await waitUntil(() => rig1.getTick() === k2Tick && rig3.getTick() === k2Tick);
      rig3.forceCloseSocket(1000, 'slot3 drop at k2');
      await waitUntil(
        () => rig1.client.getState().latestSafeSpots.length === 1,
        'slot3-safespot-at-k2',
      );
      expect(rig1.client.getState().latestSafeSpots[0]?.tick).toBe(k2Tick);

      // Now 2 connected players (Slot 1 & Slot 2) -> both vote to rewind to exact tick k2
      rig1.client.requestRewind(k2Tick, true, 'safe_spot');
      await waitUntil(() => rig2.client.getState().rewindProposal !== null);
      rig2.client.approvePendingRewind();
      await waitUntil(() => rig1.getBranchId() === 2 && rig2.getBranchId() === 2);
      expect(rig1.client.getState().latestSafeSpots).toEqual([]);
      expect((await stub.getRoomInspection()).safeSpots).toEqual([]);

      // Host-only Reset: Guest (Slot 2) spoofed WS_C2S_HOST_RESET is rejected; Host (Slot 1) resets atomically preserving players & spectators!
      rig2.sendRawBinary(
        encodeClientHostResetFrame({
          presetId: PRESET_LARGE,
          mapLayoutId: MAP_LAYOUT_OPEN,
          paused: true,
          seed: 77777,
        }),
      );
      await waitUntil(
        () => (rig2.getLastError() ?? '').includes('Only the room host'),
        'guest-reset-rejected',
      );

      expect(
        rig1.client.sendHostReset({
          presetId: PRESET_LARGE,
          mapLayoutId: MAP_LAYOUT_OPEN,
          paused: true,
          seed: 88888,
        }),
      ).toBe(true);
      await waitUntil(
        () =>
          rig1.getBranchId() === 3 &&
          rig2.getBranchId() === 3 &&
          rigSpec.getBranchId() === 3 &&
          rig1.getTick() === 0 &&
          rig2.getTick() === 0 &&
          rigSpec.getTick() === 0,
        'host-reset-applied',
      );
      expect(rig1.client.getState().seed).toBe(88888);
      expect(rig2.client.getState().config.width).toBe(128);
      expect(rig2.client.getState().config.mapLayoutId).toBe(MAP_LAYOUT_OPEN);
      expect(rig2.client.getState().config.playerCount).toBe(4);
      expect(rig2.client.getState().paused).toBe(true);
      expect(rig2.client.getState().pausedBySlot).toBe(1);
      expect(rig1.getHashes().root).toBe(rig2.getHashes().root);
      expect(rig1.getHashes().root).toBe(rigSpec.getHashes().root);

      // Verify post-reset ticks step cleanly on branchId=3 and room_players/room_spectators survived intact
      await stub.stepAuthoritativeTicks(3);
      await waitUntil(
        () =>
          rig1.getTick() === 3 &&
          rig2.getTick() === 3 &&
          rigSpec.getTick() === 3,
        'post-reset-step3',
      );
      expect(rig1.getHashes().root).toBe(rig2.getHashes().root);
      await runInDurableObject(stub, async (_inst, state) => {
        const pCnt = state.storage.sql
          .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM room_players')
          .one();
        const sCnt = state.storage.sql
          .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM room_spectators')
          .one();
        expect(pCnt.cnt).toBe(4);
        expect(sCnt.cnt).toBe(1);
      });
    } finally {
      rig1.dispose();
      rig2.dispose();
      rig3.dispose();
      rig4.dispose();
      rigSpec.dispose();
    }
  });

  it('prevents spectator <-> player sessionToken role collision when switching join roles', async () => {
    const roomId = 'coop-role-switch-guard';
    const stub = env.ROOM_DO.getByName(roomId);

    const hostJoin = await stub.createOrJoinRoom(roomId, {
      seed: DO_FIXTURES.seed + 71,
      playerCount: 3,
      displayName: 'Atlas',
    });
    expect(hostJoin.slot).toBe(1);
    expect(hostJoin.role).toBe('host');

    // Sending Host's token with spectator: true MUST allocate a read-only spectator instead of bypassing into Host
    const downgradedSpec = await stub.createOrJoinRoom(roomId, {
      sessionToken: hostJoin.sessionToken,
      spectator: true,
    });
    expect(downgradedSpec.role).toBe('spectator');
    expect(downgradedSpec.slot).toBe(0);
    expect(downgradedSpec.sessionToken).not.toBe(hostJoin.sessionToken);

    // Sending a spectator token without spectator: true MUST allocate an open player slot instead of trapping in spectator
    const upgradedGuest = await stub.createOrJoinRoom(roomId, {
      sessionToken: downgradedSpec.sessionToken,
      displayName: 'Nova',
    });
    expect(upgradedGuest.role).toBe('guest');
    expect(upgradedGuest.slot).toBe(2);
    expect(upgradedGuest.sessionToken).not.toBe(downgradedSpec.sessionToken);

    // Matching role reconnect still reclaims the exact seat
    const hostRejoin = await stub.createOrJoinRoom(roomId, {
      sessionToken: hostJoin.sessionToken,
    });
    expect(hostRejoin.slot).toBe(1);
    expect(hostRejoin.role).toBe('host');
    expect(hostRejoin.playerUid).toBe(hostJoin.playerUid);
  });

  it('enforces cumulative command caps and tile/building bounds atomically at ingress without bricking /catchup', async () => {
    const roomId = 'coop-wave52c1a-cmd-bounds';
    const stub = env.ROOM_DO.getByName(roomId);
    const rig1 = createHeadlessClientRig();
    const rig2 = createHeadlessClientRig();

    try {
      await rig1.client.connect(roomId, {
        seed: DO_FIXTURES.seed + 81,
        playerCount: 2,
      });
      await rig2.client.connect(roomId);

      rig1.client.sendPause(true);
      await waitUntil(async () => (await stub.getRoomInspection()).paused);

      // Enqueue 1 valid paused blueprint command first
      expect(rig1.client.sendTileAction('place', 40, 34, BUILDING_PYLON)).toBe(true);
      await waitUntil(() => rig2.client.getPendingBlueprints().length === 1);

      // 1. Multi-frame 5-byte ZigZag coordinate/arg byte-inflation attack (< 65,536 B per frame, > 65,536 B across 2 frames)
      const inflatedBatch: SwarmCommand[] = [];
      for (let i = 0; i < 1600; i++) {
        inflatedBatch.push({
          tick: 0,
          seq: i,
          playerId: 2,
          kind: 1,
          tileX: 0x3fffffff,
          tileY: 0x3fffffff,
          arg0: 0x3fffffff,
          arg1: 0x3fffffff,
        });
      }
      const inflatedFrame = encodeClientCommandsFrame({
        branchId: 0,
        tick: 0,
        commands: inflatedBatch,
      });
      rig2.sendRawBinary(inflatedFrame);
      rig2.sendRawBinary(inflatedFrame);

      await waitUntil(
        () => rig2.getLastError() !== null,
        'inflated-cmd-rejected',
      );

      // /catchup must still return 200 OK and the original valid blueprint must remain untouched!
      const catchupAfterInflated = await workerFetch(
        `${DO_FIXTURES.baseOrigin}/api/rooms/${roomId}/catchup`,
      );
      expect(catchupAfterInflated.status).toBe(200);
      expect(rig2.client.getPendingBlueprints()).toHaveLength(1);
      expect(rig2.client.getPendingBlueprints()[0]).toMatchObject({
        tileX: 40,
        tileY: 34,
        buildingId: BUILDING_PYLON,
      });

      // 2. Mixed valid + out-of-bounds / bad-buildingId / non-zero-arg packet must reject atomically (0 partial mutations!)
      const beforeSummaryLen = rig1.getReceivedSummary().length;
      const invalidCases: readonly SwarmCommand[][] = [
        [
          createPlaceBuildingCmd(0, 0, 1, 41, 34, BUILDING_WALL),
          createPlaceBuildingCmd(0, 1, 1, 80, 34, BUILDING_WALL),
        ],
        [createPlaceBuildingCmd(0, 0, 1, -1, 10, BUILDING_WALL)],
        [{ tick: 0, seq: 0, playerId: 1, kind: 1, tileX: 12, tileY: 12, arg0: 1, arg1: 0 }],
        [{ tick: 0, seq: 0, playerId: 1, kind: 1, tileX: 12, tileY: 12, arg0: 99, arg1: 0 }],
        [
          {
            tick: 0,
            seq: 0,
            playerId: 1,
            kind: 1,
            tileX: 12,
            tileY: 12,
            arg0: BUILDING_WALL,
            arg1: 7,
          },
        ],
        [{ tick: 0, seq: 0, playerId: 1, kind: 2, tileX: 12, tileY: 12, arg0: 3, arg1: 0 }],
      ];

      for (const badCmds of invalidCases) {
        const errCountBefore = rig1
          .getReceivedSummary()
          .filter((s) => s.startsWith('bin:0x19:')).length;
        rig1.sendRawBinary(
          encodeClientCommandsFrame({
            branchId: 0,
            tick: 0,
            commands: badCmds,
          }),
        );
        await waitUntil(
          () =>
            rig1
              .getReceivedSummary()
              .filter((s) => s.startsWith('bin:0x19:')).length > errCountBefore,
          'atomic-invalid-cmd-rejected',
        );
      }
      expect(rig1.getReceivedSummary().length).toBeGreaterThan(beforeSummaryLen);
      expect(rig2.client.getPendingBlueprints()).toHaveLength(1);
      expect(rig2.client.getPendingBlueprints()[0]?.tileX).toBe(40);

      // 3. Multi-frame valid commands exceeding MAX_COMMANDS_PER_TICK (2500 + 2000 > 4096) on distinct tiles
      //    must reject the overflow frame atomically without dropping/mutating Frame 1 or breaking /catchup!
      await stub.stepAuthoritativeTicks(1);
      const valid2500: SwarmCommand[] = [];
      for (let i = 0; i < 2500; i++) {
        valid2500.push(
          createPlaceBuildingCmd(0, i, 1, i % 80, Math.floor(i / 80), BUILDING_WALL),
        );
      }
      const valid2000: SwarmCommand[] = [];
      for (let i = 0; i < 2000; i++) {
        const cell = 2500 + i;
        valid2000.push(
          createPlaceBuildingCmd(
            0,
            i,
            2,
            cell % 80,
            Math.floor(cell / 80),
            BUILDING_PYLON,
          ),
        );
      }
      const rig2ErrsBefore = rig2
        .getReceivedSummary()
        .filter((s) => s.startsWith('bin:0x19:')).length;
      rig1.sendRawBinary(
        encodeClientCommandsFrame({ branchId: 0, tick: 0, commands: valid2500 }),
      );
      rig2.sendRawBinary(
        encodeClientCommandsFrame({ branchId: 0, tick: 0, commands: valid2000 }),
      );
      await waitUntil(
        () =>
          rig2
            .getReceivedSummary()
            .filter((s) => s.startsWith('bin:0x19:')).length > rig2ErrsBefore,
        'overflow-tick-commands-rejected',
      );
      const catchupAfterOverflow = await workerFetch(
        `${DO_FIXTURES.baseOrigin}/api/rooms/${roomId}/catchup`,
      );
      expect(catchupAfterOverflow.status).toBe(200);

      // 4. Direct byte-budget boundary verification on encodeBoundedPendingCommandsBlob (<= maxCommandPacketBytes - 16)
      expect(MAX_PENDING_COMMANDS_BLOB_BYTES).toBe(65536 - 16);
      const smallCanonical = [
        createPlaceBuildingCmd(1, 0, 1, 10, 10, BUILDING_WALL),
        createPlaceBuildingCmd(1, 1, 2, 11, 10, BUILDING_PYLON),
      ];
      const exactBlob = encodeBoundedPendingCommandsBlob(
        smallCanonical,
        STANDARD_CONFIG,
      );
      expect(
        encodeBoundedPendingCommandsBlob(
          smallCanonical,
          STANDARD_CONFIG,
          exactBlob.byteLength,
        ),
      ).toEqual(exactBlob);
      expect(() =>
        encodeBoundedPendingCommandsBlob(
          smallCanonical,
          STANDARD_CONFIG,
          exactBlob.byteLength - 1,
        ),
      ).toThrow(/exceed max byte budget/);
    } finally {
      rig1.dispose();
      rig2.dispose();
    }
  });

  it('clears ws attachments on supersede/error-close, caps and indexes room_spectators, guards post-match pause(false) & premature continueSandbox, throttles cursor-leave spam, and rejects spectators on all 10 WS opcodes', async () => {
    const roomId = 'coop-wave52c1a-guards';
    const stub = env.ROOM_DO.getByName(roomId);

    const rigHost = createHeadlessClientRig();
    const rigGuest = createHeadlessClientRig();
    const rigSpec = createHeadlessClientRig();

    try {
      await rigHost.client.connect(roomId, {
        seed: DO_FIXTURES.seed + 91,
        playerCount: 3,
      });
      await rigGuest.client.connect(roomId);
      const guestToken = rigGuest.client.getSessionToken() ?? '';

      rigHost.client.sendPause(true);
      await waitUntil(
        async () => (await stub.getRoomInspection()).paused,
        'guards-initial-pause',
      );

      // 1. Premature WS_C2S_CONTINUE_SANDBOX while match is still active must NOT set sandbox_continue=1 or unpause!
      rigHost.sendRawBinary(encodeClientContinueSandboxFrame(0));
      await waitUntil(
        () =>
          rigHost
            .getReceivedSummary()
            .some((s) => s.startsWith('bin:0x19:')),
        'premature-sandbox-rejected',
      );
      expect((await stub.getRoomInspection()).paused).toBe(true);
      await runInDurableObject(stub, async (_inst, state) => {
        const row = state.storage.sql
          .exec<{ sandbox_continue: number }>(
            'SELECT sandbox_continue FROM room_meta WHERE id = 1',
          )
          .one();
        expect(row.sandbox_continue).toBe(0);
      });

      // 2. Cursor-leave (-1, -1) alternating flood must NOT wipe the 90 ms rate limit!
      const guestSummaryBeforeCursor = rigGuest.getReceivedSummary().length;
      for (let i = 0; i < 6; i++) {
        rigHost.sendRawBinary(
          encodeClientCursorFrame({
            tool: 'place',
            buildingId: BUILDING_WALL,
            tileX: 15 + i,
            tileY: 20,
          }),
        );
        rigHost.sendRawBinary(
          encodeClientCursorFrame({
            tool: 'inspect',
            buildingId: 0,
            tileX: -1,
            tileY: -1,
          }),
        );
      }
      const hostPongsBeforeCursor = rigHost
        .getReceivedTexts()
        .filter((t) => t === WS_KEEPALIVE_PONG).length;
      rigHost.sendRawText(WS_KEEPALIVE_PING);
      await waitUntil(
        () =>
          rigHost
            .getReceivedTexts()
            .filter((t) => t === WS_KEEPALIVE_PONG).length >
          hostPongsBeforeCursor,
        'host cursor-leave flood pong barrier',
      );
      const guestPongsBeforeBarrier = rigGuest
        .getReceivedTexts()
        .filter((t) => t === WS_KEEPALIVE_PONG).length;
      rigGuest.sendRawText(WS_KEEPALIVE_PING);
      await waitUntil(
        () =>
          rigGuest
            .getReceivedTexts()
            .filter((t) => t === WS_KEEPALIVE_PONG).length >
          guestPongsBeforeBarrier,
        'guest cursor-leave flood FIFO drain barrier',
      );
      const relayedCursors = rigGuest
        .getReceivedSummary()
        .slice(guestSummaryBeforeCursor)
        .filter((s) => s.startsWith('bin:0x1d:'));
      expect(relayedCursors.length).toBeGreaterThanOrEqual(1);
      expect(relayedCursors.length).toBeLessThanOrEqual(2);

      // 3. webSocketError followed by webSocketClose on the same player socket must create ONLY 1 Safe-Spot (attachment cleared!)
      const steppedTick = await stub.stepAuthoritativeTicks(2);
      await waitUntil(
        () =>
          rigHost.getTick() === steppedTick &&
          rigGuest.getTick() === steppedTick,
        'guards-step-2-ticks',
        8000,
        () => ({
          steppedTick,
          hostTick: rigHost.getTick(),
          guestTick: rigGuest.getTick(),
        }),
      );
      await runInDurableObject(stub, async (instance, state) => {
        const sockets = state.getWebSockets();
        const guestServerWs = sockets.find((ws) => {
          const att: unknown = ws.deserializeAttachment();
          return (
            typeof att === 'object' &&
            att !== null &&
            Reflect.get(att, 'slot') === 2
          );
        });
        expect(guestServerWs).toBeDefined();
        if (guestServerWs !== undefined) {
          await instance.webSocketError(guestServerWs, new Error('simulated drop'));
          await instance.webSocketClose(guestServerWs, 1006, 'abnormal close', false);
        }
      });
      const spotsAfterErrClose = (await stub.getRoomInspection()).safeSpots;
      expect(spotsAfterErrClose).toHaveLength(1);
      const safeSpotId = spotsAfterErrClose[0]?.id ?? 0;

      // Rejoin Guest on slot #2 using saved sessionToken, upload a snapshot & propose a rewind so all state surfaces exist
      const rigGuestRejoined = createHeadlessClientRig();
      try {
        const rejoined = await rigGuestRejoined.client.connect(roomId, {
          sessionToken: guestToken,
        });
        expect(rejoined.slot).toBe(2);
        expect((await stub.getRoomInspection()).safeSpots).toHaveLength(1);

        const rewindTargetTick = steppedTick - 1;
        expect(await rigHost.client.uploadSnapshotNow()).toBe(true);
        expect(
          rigHost.client.requestRewind(rewindTargetTick, true, 'manual'),
        ).toBe(true);
        await waitUntil(
          () => rigGuestRejoined.client.getState().rewindProposal !== null,
          'guards-rewind-proposal',
        );

        // 4. Spectator rejection across ALL 10 C2S WebSocket opcodes (0x01 .. 0x0a)
        await rigSpec.client.connect(roomId, { spectator: true });
        const hostExport = await rigHost.host.exportState();
        const allTenSpectatorFrames: readonly Uint8Array[] = [
          encodeClientCommandsFrame({
            branchId: 0,
            tick: 0,
            commands: [createPlaceBuildingCmd(0, 0, 1, 30, 30, BUILDING_WALL)],
          }),
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: steppedTick,
            matchStatus: MATCH_STATUS_VICTORY,
            hashes: {
              root: 0xdeadbeef,
              slots: [0xdeadbeef, 0xdeadbeef, 0xdeadbeef, 0xdeadbeef, 0xdeadbeef],
            },
          }),
          encodeClientSnapshotUploadFrame({
            branchId: 0,
            tick: hostExport.tick,
            rootHash: hostExport.hashes.root,
            stateBlob: hostExport.snapshot,
          }),
          encodeClientPauseFrame(0, false),
          encodeClientRewindVoteFrame(0, rewindTargetTick, true, 'manual'),
          encodeClientContinueSandboxFrame(0),
          encodeClientRewindCancelFrame(0),
          encodeClientDismissSafeSpotFrame(0, safeSpotId),
          encodeClientHostResetFrame({
            presetId: PRESET_LARGE,
            mapLayoutId: MAP_LAYOUT_OPEN,
            paused: true,
            seed: 12345,
          }),
          encodeClientCursorFrame({
            tool: 'place',
            buildingId: BUILDING_PYLON,
            tileX: 25,
            tileY: 25,
          }),
        ];

        for (let idx = 0; idx < allTenSpectatorFrames.length; idx++) {
          const frame = allTenSpectatorFrames[idx];
          if (frame === undefined) continue;
          const prevErrCount = rigSpec
            .getReceivedSummary()
            .filter((s) => s.startsWith('bin:0x19:')).length;
          rigSpec.sendRawBinary(frame);
          await waitUntil(
            () =>
              rigSpec
                .getReceivedSummary()
                .filter((s) => s.startsWith('bin:0x19:')).length > prevErrCount,
            `spectator-opcode-${idx + 1}-rejected`,
          );
        }

        const postSpecInspect = await stub.getRoomInspection();
        expect(postSpecInspect.paused).toBe(true);
        expect(postSpecInspect.branchId).toBe(0);
        expect(postSpecInspect.desync).toBeNull();
        expect(postSpecInspect.safeSpots).toHaveLength(1);
        expect(rigHost.client.getState().rewindProposal?.targetTick).toBe(
          rewindTargetTick,
        );
        expect(rigHost.client.getTeammateCursors()).toEqual([]);

        // Cancel rewind proposal, then reach Victory consensus and verify post-match pause(false) is blocked!
        expect(rigHost.client.cancelOrDeclineRewind()).toBe(true);
        await waitUntil(
          () => rigHost.client.getState().rewindProposal === null,
          'guards-rewind-cancelled',
        );

        const consensusH = rigHost.getHashes();
        rigHost.sendRawBinary(
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: steppedTick,
            matchStatus: MATCH_STATUS_VICTORY,
            hashes: consensusH,
          }),
        );
        rigGuestRejoined.sendRawBinary(
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: steppedTick,
            matchStatus: MATCH_STATUS_VICTORY,
            hashes: consensusH,
          }),
        );
        await waitUntil(
          async () =>
            (await stub.getRoomInspection()).matchStatus === MATCH_STATUS_VICTORY,
          'guards-victory-consensus',
        );

        const hostErrBeforeUnpause = rigHost
          .getReceivedSummary()
          .filter((s) => s.startsWith('bin:0x19:')).length;
        rigHost.client.sendPause(false);
        await waitUntil(
          () =>
            rigHost
              .getReceivedSummary()
              .filter((s) => s.startsWith('bin:0x19:')).length > hostErrBeforeUnpause,
          'post-match-unpause-rejected',
        );
        const postVictoryInspect = await stub.getRoomInspection();
        expect(postVictoryInspect.paused).toBe(true);
        expect(postVictoryInspect.activeTimer).toBe(false);
        expect(rigHost.client.getState().paused).toBe(true);

        // 5. room_spectators table is indexed on token_sha256 and capped at <= 64 rows under spectator join bursts
        const firstSpecJoin = await stub.createOrJoinRoom(roomId, { spectator: true });
        let latestSpecToken = firstSpecJoin.sessionToken;
        for (let i = 0; i < 68; i++) {
          const joinedSpec = await stub.createOrJoinRoom(roomId, { spectator: true });
          latestSpecToken = joinedSpec.sessionToken;
        }
        await runInDurableObject(stub, async (_inst, state) => {
          const cntRow = state.storage.sql
            .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM room_spectators')
            .one();
          expect(cntRow.cnt).toBeLessThanOrEqual(64);
          const idxRows = state.storage.sql
            .exec<{ name: string }>(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'room_spectators'",
            )
            .toArray();
          expect(
            idxRows.some((r) => r.name === 'idx_room_spectators_token'),
          ).toBe(true);
        });

        // Evicted oldest spectator token fails WS upgrade with 401, while newest spectator token upgrades with 101
        const evictedWsRes = await workerFetch(
          `${DO_FIXTURES.baseOrigin}/api/rooms/${roomId}/ws`,
          {
            headers: {
              Origin: DO_FIXTURES.baseOrigin,
              Upgrade: 'websocket',
              Authorization: `Bearer ${firstSpecJoin.sessionToken}`,
            },
          },
        );
        expect(evictedWsRes.status).toBe(401);

        const latestWsRes = await workerFetch(
          `${DO_FIXTURES.baseOrigin}/api/rooms/${roomId}/ws`,
          {
            headers: {
              Origin: DO_FIXTURES.baseOrigin,
              Upgrade: 'websocket',
              Authorization: `Bearer ${latestSpecToken}`,
            },
          },
        );
        expect(latestWsRes.status).toBe(101);
        latestWsRes.webSocket?.accept();
        latestWsRes.webSocket?.close(1000, 'done');
      } finally {
        rigGuestRejoined.dispose();
      }
    } finally {
      rigHost.dispose();
      rigGuest.dispose();
      rigSpec.dispose();
    }
  });

  it('keeps sqlite_master at 0 room tables on uninitialized probes, strips RPC error tags on 404 /catchup & /bug-bundle and 409 full-room joins, and preserves reconnects on full rooms', async () => {
    // 1. Direct tag-stripping unit contract
    const fullParsed = parseRoomRpcError(createRoomFullError('alpha-room', 2));
    expect(fullParsed).toEqual({
      code: 'ROOM_FULL',
      status: 409,
      message: 'Room "alpha-room" is full (2/2 player slots claimed)',
    });
    const uninitParsed = parseRoomRpcError(createRoomNotInitializedError());
    expect(uninitParsed).toEqual({
      code: 'ROOM_NOT_INITIALIZED',
      status: 404,
      message: 'RoomDO has not been initialized',
    });

    // 2. Uninitialized room HTTP probes (/status, /catchup, /bug-bundle, invalid /join with stale token)
    const uninitRoomId = 'coop-r5b-uninitialized';
    const uninitStub = env.ROOM_DO.getByName(uninitRoomId);

    const statusRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${uninitRoomId}/status`,
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      initialized: false,
      tickCommandRowCount: 0,
      snapshotTicks: [],
      safeSpots: [],
      desync: null,
    });

    const catchupRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${uninitRoomId}/catchup`,
    );
    expect(catchupRes.status).toBe(404);
    const catchupJson: { error: string } = await catchupRes.json();
    expect(catchupJson.error).toBe('RoomDO has not been initialized');
    expect(catchupJson.error).not.toContain(ROOM_ERR_TAG_NOT_INITIALIZED);

    const bugBundleRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${uninitRoomId}/bug-bundle`,
    );
    expect(bugBundleRes.status).toBe(404);
    const bugBundleJson: { error: string } = await bugBundleRes.json();
    expect(bugBundleJson.error).toBe('RoomDO has not been initialized');
    expect(bugBundleJson.error).not.toContain(ROOM_ERR_TAG_NOT_INITIALIZED);

    const invalidCreateRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${uninitRoomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionToken: 'a'.repeat(64),
          mapLayoutId: 99,
        }),
      },
    );
    expect(invalidCreateRes.status).toBe(400);

    await runInDurableObject(uninitStub, async (_inst, state) => {
      const roomTables = state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
        )
        .toArray();
      expect(roomTables).toEqual([]);
    });

    // 3. Full 2-player room returns 409 with [ROOM_FULL] stripped, while reconnects & spectators still pass
    const fullRoomId = 'coop-r5b-full-room';
    const hostJoinRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${fullRoomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seed: DO_FIXTURES.seed + 105,
          playerCount: 2,
          sessionToken: 'b'.repeat(64),
          displayName: 'Host',
        }),
      },
    );
    expect(hostJoinRes.status).toBe(200);
    const hostJoin: { slot: number; sessionToken: string } = await hostJoinRes.json();
    expect(hostJoin.slot).toBe(1);

    const guestJoinRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${fullRoomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Guest' }),
      },
    );
    expect(guestJoinRes.status).toBe(200);
    const guestJoin: { slot: number } = await guestJoinRes.json();
    expect(guestJoin.slot).toBe(2);

    const overflowJoinRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${fullRoomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'ThirdPlayer' }),
      },
    );
    expect(overflowJoinRes.status).toBe(409);
    const overflowJson: { error: string } = await overflowJoinRes.json();
    expect(overflowJson.error).toBe(
      `Room "${fullRoomId}" is full (2/2 player slots claimed)`,
    );
    expect(overflowJson.error).not.toContain(ROOM_ERR_TAG_FULL);

    const hostReconnectRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${fullRoomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionToken: hostJoin.sessionToken }),
      },
    );
    expect(hostReconnectRes.status).toBe(200);
    const hostReconnect: { slot: number; role: string } = await hostReconnectRes.json();
    expect(hostReconnect.slot).toBe(1);
    expect(hostReconnect.role).toBe('host');

    const fullRoomSpecRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${fullRoomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ spectator: true }),
      },
    );
    expect(fullRoomSpecRes.status).toBe(200);
    const fullRoomSpec: { slot: number; role: string } = await fullRoomSpecRes.json();
    expect(fullRoomSpec.slot).toBe(0);
    expect(fullRoomSpec.role).toBe('spectator');
  });

  it('enforces Worker edge Origin/CSRF/Content-Type/token pre-checks before waking RoomDO, wraps non-101 HTTP responses with X-Robots-Tag & nosniff (skipping 101 WS upgrades), sets Cache-Control: no-store, and seals unmatched /api/* routes with 404 JSON', async () => {
    const edgeRoomId = 'coop-wave2-edge-guard';
    const beforeRoomDoIds = new Set(
      (await listDurableObjectIds(env.ROOM_DO)).map((id) => id.toString()),
    );
    const expectEdgeSecurityHeaders = (
      res: Response,
      expectNoStore = true,
    ): void => {
      expect(res.headers.get('X-Robots-Tag')).toBe(
        'noindex, nofollow, noarchive',
      );
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      if (expectNoStore) {
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      }
    };

    // 1. /ws pre-checks at Worker edge: missing/cross-origin/null Origin (403) and missing/malformed token (401)
    const fakeHexToken = 'c'.repeat(64);
    const wsMissingOrigin = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/ws`,
      {
        headers: {
          Upgrade: 'websocket',
          'Sec-WebSocket-Protocol': `pylonfall.v1, token.${fakeHexToken}`,
        },
      },
    );
    expect(wsMissingOrigin.status).toBe(403);
    expectEdgeSecurityHeaders(wsMissingOrigin);

    const wsCrossOrigin = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/ws`,
      {
        headers: {
          Origin: 'https://evil.example',
          Upgrade: 'websocket',
          'Sec-WebSocket-Protocol': `pylonfall.v1, token.${fakeHexToken}`,
        },
      },
    );
    expect(wsCrossOrigin.status).toBe(403);
    expectEdgeSecurityHeaders(wsCrossOrigin);

    const wsNullOrigin = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/ws`,
      {
        headers: {
          Origin: 'null',
          Upgrade: 'websocket',
          'Sec-WebSocket-Protocol': `pylonfall.v1, token.${fakeHexToken}`,
        },
      },
    );
    expect(wsNullOrigin.status).toBe(403);
    expectEdgeSecurityHeaders(wsNullOrigin);

    const wsMissingToken = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/ws`,
      {
        headers: {
          Origin: DO_FIXTURES.baseOrigin,
          Upgrade: 'websocket',
          'Sec-WebSocket-Protocol': 'pylonfall.v1',
        },
      },
    );
    expect(wsMissingToken.status).toBe(401);
    expectEdgeSecurityHeaders(wsMissingToken);

    const wsMalformedSubprotoToken = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/ws`,
      {
        headers: {
          Origin: DO_FIXTURES.baseOrigin,
          Upgrade: 'websocket',
          'Sec-WebSocket-Protocol': 'pylonfall.v1, token.not-a-hex-token',
        },
      },
    );
    expect(wsMalformedSubprotoToken.status).toBe(401);
    expectEdgeSecurityHeaders(wsMalformedSubprotoToken);

    const wsMalformedBearerToken = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/ws`,
      {
        headers: {
          Origin: DO_FIXTURES.baseOrigin,
          Upgrade: 'websocket',
          Authorization: 'Bearer not-valid-64-hex',
        },
      },
    );
    expect(wsMalformedBearerToken.status).toBe(401);
    expectEdgeSecurityHeaders(wsMalformedBearerToken);

    // 2. POST /join pre-checks at Worker edge: Content-Type (415) and Origin / Sec-Fetch-Site CSRF (403)
    const joinNoContentType = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/join`,
      {
        method: 'POST',
      },
    );
    expect(joinNoContentType.status).toBe(415);
    expectEdgeSecurityHeaders(joinNoContentType);

    const joinTextPlain = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ playerCount: 2 }),
      },
    );
    expect(joinTextPlain.status).toBe(415);
    expectEdgeSecurityHeaders(joinTextPlain);

    const joinFormEncoded = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'playerCount=2',
      },
    );
    expect(joinFormEncoded.status).toBe(415);
    expectEdgeSecurityHeaders(joinFormEncoded);

    const joinCrossOrigin = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/join`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ playerCount: 2 }),
      },
    );
    expect(joinCrossOrigin.status).toBe(403);
    expectEdgeSecurityHeaders(joinCrossOrigin);

    const joinNullOrigin = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/join`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'null',
        },
        body: JSON.stringify({ playerCount: 2 }),
      },
    );
    expect(joinNullOrigin.status).toBe(403);
    expectEdgeSecurityHeaders(joinNullOrigin);

    const joinCrossSite = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/join`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ playerCount: 2 }),
      },
    );
    expect(joinCrossSite.status).toBe(403);
    expectEdgeSecurityHeaders(joinCrossSite);

    const joinSameSiteCrossSubdomain = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/join`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'same-site',
        },
        body: JSON.stringify({ playerCount: 2 }),
      },
    );
    expect(joinSameSiteCrossSubdomain.status).toBe(403);
    expectEdgeSecurityHeaders(joinSameSiteCrossSubdomain);

    // Zero RoomDO instances were woken or created across all rejected edge requests
    const afterRejectIds = (await listDurableObjectIds(env.ROOM_DO))
      .map((id) => id.toString())
      .filter((id) => !beforeRoomDoIds.has(id));
    expect(afterRejectIds).toEqual([]);

    // 3. Valid same-origin browser POST /join (with charset parameter), 101 /ws skip-wrap, /status, /api/health, and /api/* 404 seal
    const validJoinRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/join`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          Origin: DO_FIXTURES.baseOrigin,
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({
          seed: DO_FIXTURES.seed + 220,
          playerCount: 2,
          displayName: 'EdgeHost',
        }),
      },
    );
    expect(validJoinRes.status).toBe(200);
    expectEdgeSecurityHeaders(validJoinRes);
    const joined: { sessionToken: string; slot: number } =
      await validJoinRes.json();
    expect(joined.slot).toBe(1);

    const validWsRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/ws`,
      {
        headers: {
          Origin: DO_FIXTURES.baseOrigin,
          Upgrade: 'websocket',
          'Sec-WebSocket-Protocol': `pylonfall.v1, token.${joined.sessionToken}`,
        },
      },
    );
    expect(validWsRes.status).toBe(101);
    expect(validWsRes.webSocket).toBeDefined();
    validWsRes.webSocket?.accept();
    validWsRes.webSocket?.close(1000, 'edge-guard-verified');

    const statusRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/rooms/${edgeRoomId}/status`,
    );
    expect(statusRes.status).toBe(200);
    expectEdgeSecurityHeaders(statusRes);

    const healthRes = await workerFetch(
      `${DO_FIXTURES.baseOrigin}/api/health`,
    );
    expect(healthRes.status).toBe(200);
    expectEdgeSecurityHeaders(healthRes);
    expect(await healthRes.json()).toEqual({
      ok: true,
      service: 'pylonfall-relay',
    });

    const sealedProbes: readonly (readonly [string, RequestInit?])[] = [
      [`${DO_FIXTURES.baseOrigin}/api`],
      [`${DO_FIXTURES.baseOrigin}/api/`],
      [`${DO_FIXTURES.baseOrigin}/api/unknown`],
      [`${DO_FIXTURES.baseOrigin}/api/health`, { method: 'POST' }],
    ];
    for (const [probeUrl, probeInit] of sealedProbes) {
      const sealedRes = await workerFetch(probeUrl, probeInit);
      expect(sealedRes.status).toBe(404);
      expect(sealedRes.headers.get('Content-Type')).toContain(
        'application/json',
      );
      expectEdgeSecurityHeaders(sealedRes);
      expect(await sealedRes.json()).toEqual({ error: 'Not Found' });
    }
  });

  it('runs full Pre-Match Waiting Room lifecycle: live canonical lobbyConfig sync, 60s/5s countdown, hibernation persistence, pre-match disconnect skip-Safe-Spot, spectator rejection (0x0b..0x0e), host launch, and returnToLobby', async () => {
    const roomId = 'coop-waiting-room-step1b';
    const stub = env.ROOM_DO.getByName(roomId);
    const rigHost = createHeadlessClientRig({ jitterBufferTicks: 0 });
    const rigGuest = createHeadlessClientRig({ jitterBufferTicks: 0 });
    const rigSpec = createHeadlessClientRig({ jitterBufferTicks: 0 });

    try {
      // 1. Host creates room with waitingRoom: true -> inLobby=true, paused=true, activeTimer=false, 0 alarms
      const hostInitial = await rigHost.client.connect(roomId, {
        seed: DO_FIXTURES.seed + 501,
        presetId: PRESET_STANDARD,
        mapLayoutId: MAP_LAYOUT_CANYON,
        playerCount: 3,
        displayName: 'Atlas',
        waitingRoom: true,
      });
      expect(hostInitial.lobby.inLobby).toBe(true);
      expect(hostInitial.paused).toBe(true);

      const initialInspect = await stub.getRoomInspection();
      expect(initialInspect.inLobby).toBe(true);
      expect(initialInspect.paused).toBe(true);
      expect(initialInspect.activeTimer).toBe(false);
      expect(initialInspect.currentTick).toBe(0);
      expect(initialInspect.lobbyReadyMask).toBe(0);
      expect(initialInspect.lobbyCountdownMs).toBe(0);
      expect(await runDurableObjectAlarm(stub)).toBe(false);

      // 2. Guest & Spectator join while in lobby
      const guestInitial = await rigGuest.client.connect(roomId, {
        displayName: 'Lyra',
      });
      expect(guestInitial.slot).toBe(2);
      expect(guestInitial.lobby.inLobby).toBe(true);
      expect(guestInitial.paused).toBe(true);

      const specInitial = await rigSpec.client.connect(roomId, {
        spectator: true,
      });
      expect(specInitial.role).toBe('spectator');
      expect(specInitial.lobby.inLobby).toBe(true);

      // 3. Commands and pause frames are rejected while in lobby (0x19 error frame)
      const hostErrBeforeCmd = rigHost
        .getReceivedSummary()
        .filter((s) => s.startsWith('bin:0x19:')).length;
      rigHost.sendRawBinary(
        encodeClientCommandsFrame({
          branchId: 0,
          tick: 0,
          commands: [createPlaceBuildingCmd(0, 0, 1, 30, 30, BUILDING_WALL)],
        }),
      );
      await waitUntil(
        () =>
          rigHost.getReceivedSummary().filter((s) => s.startsWith('bin:0x19:'))
            .length > hostErrBeforeCmd,
        'lobby-commands-rejected',
      );
      const hostErrBeforePause = rigHost
        .getReceivedSummary()
        .filter((s) => s.startsWith('bin:0x19:')).length;
      rigHost.sendRawBinary(encodeClientPauseFrame(0, false));
      await waitUntil(
        () =>
          rigHost.getReceivedSummary().filter((s) => s.startsWith('bin:0x19:'))
            .length > hostErrBeforePause,
        'lobby-pause-rejected',
      );
      expect((await stub.getRoomInspection()).inLobby).toBe(true);
      expect((await stub.getRoomInspection()).paused).toBe(true);

      // 4. Live lobbyConfig updates preset/mapLayout/seed/playerCount while preserving rulesFlags (cannot smuggle debug flags or altered scalars!)
      const smuggledConfig = Object.freeze({
        ...createCompetitiveConfig(STANDARD_CONFIG, {
          playerCount: 4,
          mapLayoutId: MAP_LAYOUT_OPEN,
        }),
        presetId: PRESET_LARGE,
        startingCredits: 99_999,
        rulesFlags: RULE_FLAG_ALLOW_DEBUG_COMMANDS,
      });
      rigHost.sendRawBinary(
        encodeClientLobbyConfigFrame({
          branchId: 0,
          seed: DO_FIXTURES.seed + 777,
          config: smuggledConfig,
        }),
      );
      await waitUntil(
        () =>
          rigGuest.client.getState().config.presetId === PRESET_LARGE &&
          rigGuest.client.getState().config.mapLayoutId === MAP_LAYOUT_OPEN &&
          rigGuest.client.getState().config.playerCount === 4 &&
          rigGuest.client.getState().seed === DO_FIXTURES.seed + 777,
        'guest-receives-canonical-lobby-config',
      );
      // Verify server rebuilt canonical config via buildRoomSimConfig (preserving RULE_FLAG_NONE & canonical 4P credits = 1250)
      expect(rigGuest.client.getState().config.rulesFlags).toBe(RULE_FLAG_NONE);
      expect(rigGuest.client.getState().config.startingCredits).toBe(1250);
      expect(rigHost.client.getState().config.startingCredits).toBe(1250);
      expect(rigSpec.client.getState().config.playerCount).toBe(4);

      // Shrinking playerCount below max claimed slot (slot #2) is rejected with WS_ERR_INVALID_LOBBY
      const hostErrBeforeShrink = rigHost
        .getReceivedSummary()
        .filter((s) => s.startsWith('bin:0x19:')).length;
      rigHost.sendRawBinary(
        encodeClientLobbyConfigFrame({
          branchId: 0,
          seed: DO_FIXTURES.seed + 777,
          config: createCompetitiveConfig(STANDARD_CONFIG, {
            playerCount: 1,
            mapLayoutId: MAP_LAYOUT_OPEN,
          }),
        }),
      );
      await waitUntil(
        () =>
          rigHost.getReceivedSummary().filter((s) => s.startsWith('bin:0x19:'))
            .length > hostErrBeforeShrink,
        'lobby-shrink-below-claimed-rejected',
      );
      expect(rigHost.client.getState().config.playerCount).toBe(4);

      // 5. Spectator rejected on all 4 lobby C2S opcodes (0x0b..0x0e)
      const spectatorLobbyFrames: readonly Uint8Array[] = [
        encodeClientLobbyReadyFrame(0, true),
        encodeClientLobbyConfigFrame({
          branchId: 0,
          seed: 999,
          config: createCompetitiveConfig(STANDARD_CONFIG, {
            playerCount: 4,
            mapLayoutId: MAP_LAYOUT_CANYON,
          }),
        }),
        encodeClientLobbyStartFrame(0),
        encodeClientReturnToLobbyFrame(0),
      ];
      for (let i = 0; i < spectatorLobbyFrames.length; i++) {
        const frame = spectatorLobbyFrames[i];
        if (frame === undefined) continue;
        const prevSpecErrs = rigSpec
          .getReceivedSummary()
          .filter((s) => s.startsWith('bin:0x19:')).length;
        rigSpec.sendRawBinary(frame);
        await waitUntil(
          () =>
            rigSpec.getReceivedSummary().filter((s) => s.startsWith('bin:0x19:'))
              .length > prevSpecErrs,
          `spectator-lobby-opcode-${i}-rejected`,
        );
      }

      // 6. Guest Ready starts 60s countdown; Host Ready snaps countdown to <= 5s
      expect(rigGuest.client.sendLobbyReady(true)).toBe(true);
      await waitUntil(
        () =>
          rigHost.client.getState().lobby.readyMask === 0b10 &&
          rigHost.client.getState().lobby.countdownMs > 50_000,
        'guest-ready-60s-countdown',
      );
      expect(rigGuest.client.getState().lobby.countdownMs).toBeGreaterThan(50_000);

      expect(rigHost.client.sendLobbyReady(true)).toBe(true);
      await waitUntil(
        () =>
          rigGuest.client.getState().lobby.readyMask === 0b11 &&
          rigGuest.client.getState().lobby.countdownMs > 0 &&
          rigGuest.client.getState().lobby.countdownMs <= 5_000,
        'host-ready-5s-fast-countdown',
      );

      // 7. Verify SQLite persistence of in_lobby / lobby_ready_mask / lobby_launch_at_ms and DO hibernation rehydration (0 alarms)
      await runInDurableObject(stub, async (_inst, state) => {
        const metaRow = state.storage.sql
          .exec<{
            in_lobby: number;
            lobby_ready_mask: number;
            lobby_launch_at_ms: number;
          }>(
            'SELECT in_lobby, lobby_ready_mask, lobby_launch_at_ms FROM room_meta WHERE id = 1',
          )
          .one();
        expect(metaRow.in_lobby).toBe(1);
        expect(metaRow.lobby_ready_mask).toBe(0b11);
        expect(metaRow.lobby_launch_at_ms).toBeGreaterThan(Date.now());
        expect(metaRow.lobby_launch_at_ms).toBeLessThanOrEqual(Date.now() + 5_500);
      });
      // Pause in-memory countdown timer so workerd evictDurableObject can evict cleanly, then restore persisted ready+deadline row to prove cold constructor rehydration
      expect(rigHost.client.sendLobbyReady(false)).toBe(true);
      expect(rigGuest.client.sendLobbyReady(false)).toBe(true);
      await waitUntil(
        async () => {
          const info = await stub.getRoomInspection();
          return info.lobbyReadyMask === 0 && !info.activeTimer;
        },
        'lobby-timers-quiesced-for-eviction',
      );
      const persistedDeadlineMs = Date.now() + 45_000;
      await runInDurableObject(stub, async (_inst, state) => {
        state.storage.sql.exec(
          'UPDATE room_meta SET lobby_ready_mask = ?, lobby_launch_at_ms = ? WHERE id = 1',
          0b11,
          persistedDeadlineMs,
        );
      });
      await evictDurableObject(stub);
      const afterEvictInspect = await stub.getRoomInspection();
      expect(afterEvictInspect.inLobby).toBe(true);
      expect(afterEvictInspect.lobbyReadyMask).toBe(0b11);
      expect(afterEvictInspect.lobbyCountdownMs).toBeGreaterThan(30_000);
      expect(afterEvictInspect.lobbyCountdownMs).toBeLessThanOrEqual(45_000);
      expect(afterEvictInspect.activeTimer).toBe(true);
      expect(await runDurableObjectAlarm(stub)).toBe(false);

      // 8. Pre-match disconnect skips Safe-Spot creation and clears Guest's ready bit
      rigGuest.forceCloseSocket(4000, 'lobby-drop');
      await waitUntil(
        async () => {
          const info = await stub.getRoomInspection();
          return info.lobbyReadyMask === 0b01 && info.connectedPlayerMask === 0b01;
        },
        'pre-match-disconnect-clears-ready-bit',
      );
      const afterDropInspect = await stub.getRoomInspection();
      expect(afterDropInspect.safeSpots).toEqual([]);
      expect(rigHost.client.getState().latestSafeSpots).toEqual([]);

      // Reconnect Guest back into the waiting room before launch
      const rigGuestRejoined = createHeadlessClientRig({ jitterBufferTicks: 0 });
      try {
        const guestToken = rigGuest.client.getSessionToken();
        expect(guestToken).not.toBeNull();
        const guestBack = await rigGuestRejoined.client.connect(roomId, {
          ...(guestToken !== null ? { sessionToken: guestToken } : {}),
          displayName: 'Lyra',
        });
        expect(guestBack.slot).toBe(2);
        expect(guestBack.lobby.inLobby).toBe(true);

        // 8b. Pre-launch heartbeat & snapshotUpload (WS + RPC) are rejected while inLobby
        const hostToken = rigHost.client.getSessionToken();
        const hostSnap = await rigHost.host.exportState();
        const snapRpcRes = await stub.uploadSnapshot(
          hostToken ?? '',
          0,
          0,
          hostSnap.hashes.root,
          hostSnap.snapshot,
        );
        expect(snapRpcRes.accepted).toBe(false);
        expect(rigHost.client.sendCommands([createPlaceBuildingCmd(0, 0, 1, 30, 30, BUILDING_WALL)])).toBe(false);
        const preHbErrs = rigHost
          .getReceivedSummary()
          .filter((s) => s.startsWith('bin:0x19:')).length;
        rigHost.sendRawBinary(
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: 0,
            matchStatus: MATCH_STATUS_VICTORY,
            hashes: hostSnap.hashes,
          }),
        );
        await waitUntil(
          () =>
            rigHost
              .getReceivedSummary()
              .filter((s) => s.startsWith('bin:0x19:')).length > preHbErrs,
          'pre-launch-heartbeat-rejected',
        );
        expect((await stub.getRoomInspection()).matchStatus).toBe(MATCH_STATUS_ACTIVE);

        // 9. Host lobbyStart launches match at tick 0 -> inLobby=false, paused=false, ticks advance
        expect(rigHost.client.sendLobbyStart()).toBe(true);
        await waitUntil(
          async () => {
            const info = await stub.getRoomInspection();
            return (
              !info.inLobby &&
              !info.paused &&
              info.currentTick >= 2 &&
              rigHost.getTick() >= 2 &&
              rigGuestRejoined.getTick() >= 2
            );
          },
          'host-lobby-start-advances-ticks',
        );
        expect(rigHost.client.getState().lobby.inLobby).toBe(false);
        expect(rigGuestRejoined.client.getState().lobby.inLobby).toBe(false);
        expect(rigSpec.client.getState().lobby.inLobby).toBe(false);

        // 10. Host returnToLobby resets to tick 0, branchId + 1, inLobby=true preserving players & spectators
        const prevBranch = (await stub.getRoomInspection()).branchId;
        expect(rigHost.client.sendReturnToLobby()).toBe(true);
        await waitUntil(
          async () => {
            const info = await stub.getRoomInspection();
            return (
              info.inLobby &&
              info.paused &&
              info.currentTick === 0 &&
              info.branchId === prevBranch + 1 &&
              rigHost.client.getState().lobby.inLobby &&
              rigGuestRejoined.client.getState().lobby.inLobby &&
              rigSpec.client.getState().lobby.inLobby
            );
          },
          'host-return-to-lobby',
        );
        const postReturnInspect = await stub.getRoomInspection();
        expect(postReturnInspect.activeTimer).toBe(false);
        expect(postReturnInspect.connectedSockets).toBe(3);
        expect(postReturnInspect.connectedPlayerMask).toBe(0b11);
        expect(rigHost.client.getState().branchId).toBe(prevBranch + 1);
        expect(rigGuestRejoined.client.getState().branchId).toBe(prevBranch + 1);
        expect(rigSpec.client.getState().branchId).toBe(prevBranch + 1);
        expect(await runDurableObjectAlarm(stub)).toBe(false);
      } finally {
        rigGuestRejoined.dispose();
      }
    } finally {
      rigHost.dispose();
      rigGuest.dispose();
      rigSpec.dispose();
    }
  });
});
