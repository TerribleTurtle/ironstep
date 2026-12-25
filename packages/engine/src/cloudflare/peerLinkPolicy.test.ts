import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  WS_S2C_PAUSE_STATE,
  WS_S2C_SAFE_SPOT,
  WS_S2C_TICK,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import { createStateDigest } from '../sim/hash.ts';
import {
  BinaryReader,
  BinaryWriter,
  MAX_COMMANDS_PER_TICK,
  createCommandStreamCodec,
} from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig, PeerLinkStatus } from '../sim/types.ts';
import { LockstepRoomDO } from './index.ts';
import type {
  LockstepRoomEnv,
  PeerLinkRoomPolicy,
  PeerLinkThresholds,
  RoomLockstepAdapter,
} from './index.ts';

interface LinkTestConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

interface LinkTestCmd extends BaseSimCommand {
  readonly code: number;
  readonly arg: number;
}

interface LinkJoinReq {
  readonly waitingRoom?: boolean;
  readonly spectator?: boolean;
  readonly playerCount?: number;
  readonly sessionToken?: string;
}

const CMD_CODEC = createCommandStreamCodec<LinkTestConfig, LinkTestCmd>({
  validateCommand() {},
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeI32LE(cmd.code);
    w.writeI32LE(cmd.arg);
    w.writeU32LE(0);
    w.writeU32LE(0);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const playerId = r.readByte();
    const kind = r.readByte();
    const code = r.readI32LE();
    const arg = r.readI32LE();
    r.readU32LE();
    r.readU32LE();
    return {
      tick,
      seq,
      playerId,
      kind,
      code,
      arg,
    };
  },
});

const LINK_PROTOCOL = createLockstepProtocolCodec<
  LinkTestConfig,
  LinkTestCmd,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1
>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is 0 | 1 => raw === 0 || raw === 1,
  encodeConfig: (cfg) => {
    const w = new BinaryWriter(2);
    w.writeByte(cfg.tickHz);
    w.writeByte(cfg.playerCount);
    return w.toUint8Array();
  },
  decodeConfig: (bytes) => {
    const r = new BinaryReader(bytes);
    const hz = r.readByte();
    if (hz !== 20) throw new RangeError(`Expected 20Hz, got ${hz}`);
    return { tickHz: 20, playerCount: r.readByte() };
  },
  encodeCommandPacket: CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: CMD_CODEC.encodeTickCommands,
  decodeTickCommands: CMD_CODEC.decodeTickCommands,
});

const {
  encodeClientClockPingFrame,
  encodeClientHeartbeatFrame,
  encodeClientLobbyReadyFrame,
  encodeClientLobbyStartFrame,
  encodeClientPauseFrame,
} = LINK_PROTOCOL;

class CapturingRoomDO extends LockstepRoomDO<
  LockstepRoomEnv,
  LinkTestConfig,
  LinkTestCmd,
  LinkJoinReq,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1
> {
  public readonly sentByWs = new Map<WebSocket, Uint8Array[]>();

  protected override sendBinarySafe(ws: WebSocket, bytes: Uint8Array): void {
    let bucket = this.sentByWs.get(ws);
    if (bucket === undefined) {
      bucket = [];
      this.sentByWs.set(ws, bucket);
    }
    bucket.push(bytes.slice());
    super.sendBinarySafe(ws, bytes);
  }

  public getSent(ws: WebSocket): Uint8Array[] {
    return this.sentByWs.get(ws) ?? [];
  }

  public clearSent(ws: WebSocket): void {
    this.sentByWs.set(ws, []);
  }
}

interface TransitionRecord {
  readonly slot: number;
  readonly nextState: PeerLinkStatus;
  readonly tick: number;
}

function createTestAdapter(options: {
  readonly nowMs: () => number;
  readonly peerLinkPolicy?: PeerLinkRoomPolicy;
  readonly peerLinkThresholds?: Partial<PeerLinkThresholds>;
  readonly onPeerDisconnect?: (slot: number) => void;
  readonly onPeerLinkTransition?: (
    slot: number,
    nextState: PeerLinkStatus,
    tick: number,
    config: LinkTestConfig,
  ) => readonly LinkTestCmd[] | null;
}): RoomLockstepAdapter<
  LinkTestConfig,
  LinkTestCmd,
  LinkJoinReq,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1,
  never,
  WebSocket
> {
  return {
    activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
    simVersion: '0.1.0-link',
    protocol: LINK_PROTOCOL,
    nowMs: options.nowMs,
    ...(options.peerLinkPolicy !== undefined
      ? { peerLinkPolicy: options.peerLinkPolicy }
      : {}),
    ...(options.peerLinkThresholds !== undefined
      ? { peerLinkThresholds: options.peerLinkThresholds }
      : {}),
    ...(options.onPeerDisconnect !== undefined
      ? {
          onPeerDisconnect: (ctx) => {
            options.onPeerDisconnect?.(ctx.slot);
          },
        }
      : {}),
    ...(options.onPeerLinkTransition !== undefined
      ? { onPeerLinkTransition: options.onPeerLinkTransition }
      : {}),
    createDefaultConfig: () => ({ tickHz: 20, playerCount: 2 }),
    createRoomConfig: (req) => ({ tickHz: 20, playerCount: req.playerCount ?? 2 }),
    configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
    getPlayerCount: (cfg) => cfg.playerCount,
    encodeReplayCommandStream: CMD_CODEC.encodeReplayCommandStream,
    inspectSnapshotHeader: () => ({
      tick: 0,
      seed: 1,
      config: { tickHz: 20, playerCount: 2 },
    }),
    stampIngressCommand: (cmd, tick, seq, playerSlot) => ({
      ...cmd,
      tick,
      seq,
      playerId: playerSlot,
    }),
  };
}

async function openRoomSocket(
  doInstance: CapturingRoomDO,
  state: DurableObjectState,
  roomId: string,
  sessionToken: string,
  expectedSlot: number,
  expectedRole?: 'host' | 'guest' | 'spectator',
): Promise<{ readonly clientWs: WebSocket | null; readonly serverWs: WebSocket }> {
  const before = new Set(state.getWebSockets());
  const res = await doInstance.fetch(
    new Request(`https://example.test/api/rooms/${roomId}/ws`, {
      headers: {
        Upgrade: 'websocket',
        'Sec-WebSocket-Protocol': LINK_PROTOCOL.buildClientWsProtocols(
          sessionToken,
        ).join(', '),
      },
    }),
  );
  expect(res.status).toBe(101);
  const serverWs = state.getWebSockets().find((ws) => {
    if (before.has(ws)) return false;
    const att: unknown = ws.deserializeAttachment();
    if (typeof att !== 'object' || att === null) return false;
    const slotMatch = 'slot' in att && att.slot === expectedSlot;
    const roleMatch =
      expectedRole === undefined || ('role' in att && att.role === expectedRole);
    return slotMatch && roleMatch;
  });
  expect(serverWs).toBeDefined();
  if (serverWs === undefined) {
    throw new Error(`Server WebSocket not found for slot ${expectedSlot}`);
  }
  return { clientWs: res.webSocket, serverWs };
}

function closeClientSocket(ws: WebSocket | null): void {
  if (ws === null) return;
  try {
    ws.accept();
  } catch {
    // Already accepted
  }
  try {
    ws.close();
  } catch {
    // Already closed
  }
}

describe('LockstepRoomDO server peer-link tracking and declarative room policies', () => {
  it('default continue policy preserves active ticking, onPeerDisconnect, and Safe-Spot emission with zero alarms', async () => {
    const stub = env.ROOM_DO.getByName('engine-peer-link-continue-test');

    await runInDurableObject(stub, async (_instance, state) => {
      let fakeNowMs = 10_000;
      const disconnectedSlots: number[] = [];
      const transitions: TransitionRecord[] = [];
      const adapter = createTestAdapter({
        nowMs: () => fakeNowMs,
        peerLinkThresholds: {
          degradedAfterMs: 1_000,
          stalledAfterMs: 2_000,
        },
        onPeerDisconnect: (slot) => disconnectedSlots.push(slot),
        onPeerLinkTransition: (slot, nextState, tick) => {
          transitions.push({ slot, nextState, tick });
          return null;
        },
      });

      const room = new CapturingRoomDO(state, {}, adapter);
      const join1 = await room.createOrJoinRoom('continue-room', { playerCount: 2 });
      const join2 = await room.createOrJoinRoom('continue-room', { playerCount: 2 });
      const s1 = await openRoomSocket(room, state, 'continue-room', join1.sessionToken, 1);
      const s2 = await openRoomSocket(room, state, 'continue-room', join2.sessionToken, 2);

      try {
        expect(transitions).toEqual([]);
        room.clearSent(s1.serverWs);

        // Slot 1 stays alive with clockPing while slot 2 goes silent past stalledAfterMs
        fakeNowMs += 1_100;
        await room.webSocketMessage(
          s1.serverWs,
          encodeClientClockPingFrame({ branchId: 0, seq: 1, clientSendMs: fakeNowMs }).slice()
            .buffer,
        );
        await room.stepAuthoritativeTicks(1);
        expect(transitions).toEqual([{ slot: 2, nextState: 'degraded', tick: 1 }]);

        fakeNowMs += 1_000;
        await room.webSocketMessage(
          s1.serverWs,
          encodeClientClockPingFrame({ branchId: 0, seq: 2, clientSendMs: fakeNowMs }).slice()
            .buffer,
        );
        await room.stepAuthoritativeTicks(1);
        expect(transitions).toEqual([
          { slot: 2, nextState: 'degraded', tick: 1 },
          { slot: 2, nextState: 'stalled', tick: 2 },
        ]);

        // Under default 'continue' policy, room stays unpaused and continues ticking
        const inspectStalled = await room.getRoomInspection();
        expect(inspectStalled.paused).toBe(false);
        expect(inspectStalled.peerLinkStatuses).toEqual({ 1: 'nominal', 2: 'stalled' });

        // Slot 2 disconnects -> fires onPeerDisconnect, Safe-Spot, and peerLinkTransition without auto-pausing
        await room.webSocketClose(s2.serverWs, 1006, 'drop', false);
        expect(disconnectedSlots).toEqual([2]);
        expect(transitions[transitions.length - 1]).toEqual({
          slot: 2,
          nextState: 'disconnected',
          tick: 2,
        });

        const safeSpotFrames = room
          .getSent(s1.serverWs)
          .filter((raw) => raw[0] === WS_S2C_SAFE_SPOT);
        expect(safeSpotFrames.length).toBe(1);
        expect((await room.getRoomInspection()).paused).toBe(false);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        await room.webSocketMessage(
          s1.serverWs,
          encodeClientPauseFrame(0, true).slice().buffer,
        );
        closeClientSocket(s1.clientWs);
        closeClientSocket(s2.clientWs);
      }
    });
  });

  it('pause policy auto-pauses with actorSlot=0 on stall (silence or lag) and disconnect, stopping metronome and preserving pause clocks', async () => {
    const stub = env.ROOM_DO.getByName('engine-peer-link-pause-test');

    await runInDurableObject(stub, async (_instance, state) => {
      let fakeNowMs = 20_000;
      const adapter = createTestAdapter({
        nowMs: () => fakeNowMs,
        peerLinkPolicy: 'pause',
        peerLinkThresholds: {
          degradedAfterMs: 1_000,
          stalledAfterMs: 2_000,
          degradedLagTicks: 10,
          stalledLagTicks: 25,
        },
      });

      const room = new CapturingRoomDO(state, {}, adapter);
      const join1 = await room.createOrJoinRoom('pause-room', { playerCount: 2 });
      const join2 = await room.createOrJoinRoom('pause-room', { playerCount: 2 });
      const joinSpec = await room.createOrJoinRoom('pause-room', { spectator: true });
      const s1 = await openRoomSocket(room, state, 'pause-room', join1.sessionToken, 1);
      const s2 = await openRoomSocket(room, state, 'pause-room', join2.sessionToken, 2);
      const spec = await openRoomSocket(
        room,
        state,
        'pause-room',
        joinSpec.sessionToken,
        0,
        'spectator',
      );

      try {
        room.clearSent(s1.serverWs);
        room.clearSent(s2.serverWs);

        // Spectator disconnect MUST NOT pause the room or affect peerLinkStatuses
        await room.webSocketClose(spec.serverWs, 1000, 'bye', true);
        expect((await room.getRoomInspection()).paused).toBe(false);

        // Slot 1 stays active; slot 2 goes silent past stalledAfterMs -> auto-pauses (actorSlot = 0)
        fakeNowMs += 2_100;
        await room.webSocketMessage(
          s1.serverWs,
          encodeClientClockPingFrame({ branchId: 0, seq: 1, clientSendMs: fakeNowMs }).slice()
            .buffer,
        );
        await room.stepAuthoritativeTicks(1);

        const afterStall = await room.getRoomInspection();
        expect(afterStall.paused).toBe(true);
        expect(afterStall.activeTimer).toBe(false);
        expect(afterStall.peerLinkStatuses).toEqual({ 1: 'nominal', 2: 'stalled' });

        const pauseFrames1 = room
          .getSent(s1.serverWs)
          .filter((raw) => raw[0] === WS_S2C_PAUSE_STATE)
          .map((raw) => LINK_PROTOCOL.decodeServerWsFrame(raw));
        expect(pauseFrames1).toHaveLength(1);
        expect(pauseFrames1[0]).toEqual({
          type: 'pauseState',
          paused: true,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          actorSlot: 0,
          branchId: 0,
          currentTick: 1,
        });

        // Wait 5 minutes while paused, then slot 1 manually unpauses -> slot 1 MUST NOT false-stall,
        // and slot 2 remains stalled without immediately re-pausing in a loop
        fakeNowMs += 300_000;
        room.clearSent(s1.serverWs);
        await room.webSocketMessage(
          s1.serverWs,
          encodeClientPauseFrame(0, false).slice().buffer,
        );
        await room.stepAuthoritativeTicks(30);
        const afterUnpause = await room.getRoomInspection();
        expect(afterUnpause.paused).toBe(false);
        expect(afterUnpause.peerLinkStatuses).toEqual({ 1: 'nominal', 2: 'stalled' });

        // Slot 2 catches up with a current heartbeat -> recovers to nominal
        const currentTick = afterUnpause.currentTick;
        await room.webSocketMessage(
          s2.serverWs,
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: currentTick,
            hashes: createStateDigest(1, 2, 3, 4, 5),
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
          }).slice().buffer,
        );
        expect((await room.getRoomInspection()).peerLinkStatuses).toEqual({
          1: 'nominal',
          2: 'nominal',
        });

        // Lagging heartbeat (>= stalledLagTicks behind) immediately stalls & auto-pauses
        room.clearSent(s1.serverWs);
        await room.webSocketMessage(
          s2.serverWs,
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: Math.max(0, currentTick - 26),
            hashes: createStateDigest(1, 2, 3, 4, 5),
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
          }).slice().buffer,
        );
        const afterLag = await room.getRoomInspection();
        expect(afterLag.paused).toBe(true);
        expect(afterLag.activeTimer).toBe(false);
        expect(afterLag.peerLinkStatuses[2]).toBe('stalled');

        // Unpause, recover slot 2, then close slot 2 -> disconnect auto-pauses (actorSlot = 0)
        await room.webSocketMessage(
          s1.serverWs,
          encodeClientPauseFrame(0, false).slice().buffer,
        );
        await room.webSocketMessage(
          s2.serverWs,
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: (await room.getRoomInspection()).currentTick,
            hashes: createStateDigest(1, 2, 3, 4, 5),
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
          }).slice().buffer,
        );
        room.clearSent(s1.serverWs);
        await room.webSocketClose(s2.serverWs, 1006, 'net_lost', false);

        const afterDc = await room.getRoomInspection();
        expect(afterDc.paused).toBe(true);
        expect(afterDc.activeTimer).toBe(false);
        expect(afterDc.peerLinkStatuses).toEqual({ 1: 'nominal', 2: 'disconnected' });
        const dcPauseFrames = room
          .getSent(s1.serverWs)
          .filter((raw) => raw[0] === WS_S2C_PAUSE_STATE)
          .map((raw) => LINK_PROTOCOL.decodeServerWsFrame(raw));
        expect(dcPauseFrames).toHaveLength(1);
        expect(dcPauseFrames[0]?.type === 'pauseState' && dcPauseFrames[0].actorSlot).toBe(0);

        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        await room.webSocketMessage(
          s1.serverWs,
          encodeClientPauseFrame(0, true).slice().buffer,
        );
        closeClientSocket(s1.clientWs);
        closeClientSocket(s2.clientWs);
        closeClientSocket(spec.clientWs);
      }
    });
  });

  it('custom policy stamps deterministic commands into next tick, persists them in SQLite/bug-bundle, and safely enforces command bounds', async () => {
    const stub = env.ROOM_DO.getByName('engine-peer-link-custom-test');

    await runInDurableObject(stub, async (_instance, state) => {
      let fakeNowMs = 30_000;
      let emitOverflowKind: 'none' | 'count' | 'bytes' = 'none';
      const transitions: TransitionRecord[] = [];
      const adapter = createTestAdapter({
        nowMs: () => fakeNowMs,
        peerLinkPolicy: 'custom',
        peerLinkThresholds: {
          degradedAfterMs: 1_000,
          stalledAfterMs: 2_000,
        },
        onPeerLinkTransition: (slot, nextState, tick) => {
          transitions.push({ slot, nextState, tick });
          if (emitOverflowKind === 'count') {
            emitOverflowKind = 'none';
            return Array.from({ length: MAX_COMMANDS_PER_TICK + 1 }, (_, i) => ({
              tick: 0,
              seq: i,
              playerId: 99,
              kind: 7,
              code: 1,
              arg: i,
            }));
          }
          if (emitOverflowKind === 'bytes') {
            emitOverflowKind = 'none';
            // 4,096 commands with 5-byte ZigZag ints (~14+ bytes each = ~57 KB > 16 KB pending blob cap)
            return Array.from({ length: MAX_COMMANDS_PER_TICK }, (_, i) => ({
              tick: 0,
              seq: i,
              playerId: 99,
              kind: 7,
              code: 0x3fff_ffff,
              arg: -0x3fff_ffff,
            }));
          }
          if (nextState === 'stalled' || nextState === 'disconnected') {
            return [{ tick: 0, seq: 0, playerId: 99, kind: 7, code: 1, arg: slot }];
          }
          if (nextState === 'nominal') {
            return [{ tick: 0, seq: 0, playerId: 99, kind: 7, code: 0, arg: slot }];
          }
          return null;
        },
      });

      const room = new CapturingRoomDO(state, {}, adapter);
      const join1 = await room.createOrJoinRoom('custom-room', { playerCount: 2 });
      const join2 = await room.createOrJoinRoom('custom-room', { playerCount: 2 });
      const s1 = await openRoomSocket(room, state, 'custom-room', join1.sessionToken, 1);
      const s2 = await openRoomSocket(room, state, 'custom-room', join2.sessionToken, 2);

      try {
        room.clearSent(s1.serverWs);

        // Slot 2 stalls on tick 1 -> hook returns command -> stamped with playerId=2 & broadcast on tick 2
        fakeNowMs += 2_100;
        await room.webSocketMessage(
          s1.serverWs,
          encodeClientClockPingFrame({ branchId: 0, seq: 1, clientSendMs: fakeNowMs }).slice()
            .buffer,
        );
        await room.stepAuthoritativeTicks(2);

        const tickFrames = room
          .getSent(s1.serverWs)
          .filter((raw) => raw[0] === WS_S2C_TICK)
          .map((raw) => LINK_PROTOCOL.decodeServerWsFrame(raw));
        expect(tickFrames).toHaveLength(2);
        expect(tickFrames[1]).toEqual({
          type: 'tick',
          branchId: 0,
          tick: 2,
          commands: [{ tick: 2, seq: 0, playerId: 2, kind: 7, code: 1, arg: 2 }],
        });

        // Slot 2 recovers via heartbeat -> hook emits recovery command -> broadcast on tick 3
        room.clearSent(s1.serverWs);
        await room.webSocketMessage(
          s2.serverWs,
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: 2,
            hashes: createStateDigest(10, 20, 30, 40, 50),
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
          }).slice().buffer,
        );
        await room.stepAuthoritativeTicks(1);
        const recoveryFrames = room
          .getSent(s1.serverWs)
          .filter((raw) => raw[0] === WS_S2C_TICK)
          .map((raw) => LINK_PROTOCOL.decodeServerWsFrame(raw));
        expect(recoveryFrames[0]).toEqual({
          type: 'tick',
          branchId: 0,
          tick: 3,
          commands: [{ tick: 3, seq: 0, playerId: 2, kind: 7, code: 0, arg: 2 }],
        });

        // Overflow batch exceeding MAX_COMMANDS_PER_TICK is rejected atomically without bricking the room
        emitOverflowKind = 'count';
        room.clearSent(s1.serverWs);
        await room.webSocketClose(s2.serverWs, 1006, 'drop', false);
        await room.stepAuthoritativeTicks(1);
        const afterOverflowFrames = room
          .getSent(s1.serverWs)
          .filter((raw) => raw[0] === WS_S2C_TICK)
          .map((raw) => LINK_PROTOCOL.decodeServerWsFrame(raw));
        expect(afterOverflowFrames[0]).toEqual({
          type: 'tick',
          branchId: 0,
          tick: 4,
          commands: [],
        });

        // Overflow batch exceeding MAX_PENDING_COMMANDS_BLOB_BYTES is also rejected atomically
        emitOverflowKind = 'bytes';
        room.clearSent(s1.serverWs);
        const s2Reconnect = await openRoomSocket(
          room,
          state,
          'custom-room',
          join2.sessionToken,
          2,
        );
        await room.stepAuthoritativeTicks(1);
        const afterBytesOverflow = room
          .getSent(s1.serverWs)
          .filter((raw) => raw[0] === WS_S2C_TICK)
          .map((raw) => LINK_PROTOCOL.decodeServerWsFrame(raw));
        expect(afterBytesOverflow[0]).toEqual({
          type: 'tick',
          branchId: 0,
          tick: 5,
          commands: [],
        });
        closeClientSocket(s2Reconnect.clientWs);

        // Catchup bundle contains both persisted tick command rows (ticks 2 and 3)
        const catchupBytes = await room.getCatchupBundleBytes();
        const catchup = LINK_PROTOCOL.decodeCatchupBundle(catchupBytes);
        expect(catchup.tickCommands.map((r) => r.tick)).toEqual([2, 3]);

        // Superseded reconnect of slot 1 MUST NOT fire disconnected transition
        const countBeforeSupersede = transitions.length;
        const s1Replacement = await openRoomSocket(
          room,
          state,
          'custom-room',
          join1.sessionToken,
          1,
        );
        await room.webSocketClose(s1.serverWs, 1000, 'Superseded by reconnect', true);
        expect(transitions.length).toBe(countBeforeSupersede);
        expect((await room.getRoomInspection()).peerLinkStatuses[1]).toBe('nominal');

        await room.webSocketMessage(
          s1Replacement.serverWs,
          encodeClientPauseFrame(0, true).slice().buffer,
        );
        closeClientSocket(s1Replacement.clientWs);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        closeClientSocket(s1.clientWs);
        closeClientSocket(s2.clientWs);
      }
    });
  });

  it('skips gameplay transitions in lobby and rehydrates cleanly across DO hibernation with zero alarms or stray timers', async () => {
    const stub = env.ROOM_DO.getByName('engine-peer-link-hibernation-test');

    await runInDurableObject(stub, async (_instance, state) => {
      let fakeNowMs = 40_000;
      const transitions: TransitionRecord[] = [];
      const makeAdapter = () =>
        createTestAdapter({
          nowMs: () => fakeNowMs,
          peerLinkPolicy: 'custom',
          peerLinkThresholds: {
            degradedAfterMs: 1_000,
            stalledAfterMs: 2_000,
          },
          onPeerLinkTransition: (slot, nextState, tick) => {
            transitions.push({ slot, nextState, tick });
            return null;
          },
        });

      const room1 = new CapturingRoomDO(state, {}, makeAdapter());
      const join1 = await room1.createOrJoinRoom('hib-room', {
        playerCount: 2,
        waitingRoom: true,
      });
      const join2 = await room1.createOrJoinRoom('hib-room', {
        playerCount: 2,
        waitingRoom: true,
      });

      const s1 = await openRoomSocket(room1, state, 'hib-room', join1.sessionToken, 1);
      const s2 = await openRoomSocket(room1, state, 'hib-room', join2.sessionToken, 2);
      let s2Reconnect: { readonly clientWs: WebSocket | null; readonly serverWs: WebSocket } | null =
        null;

      try {
        // Disconnect & reconnect inside waiting room MUST emit 0 gameplay transitions
        await room1.webSocketClose(s2.serverWs, 1000, 'lobby_dc', true);
        expect(transitions).toEqual([]);
        s2Reconnect = await openRoomSocket(room1, state, 'hib-room', join2.sessionToken, 2);
        expect(transitions).toEqual([]);

        // Ready both players and launch match from lobby -> advance 5 ticks -> disconnect slot 2 -> pause room
        await room1.webSocketMessage(
          s1.serverWs,
          encodeClientLobbyReadyFrame(0, true).slice().buffer,
        );
        await room1.webSocketMessage(
          s2Reconnect.serverWs,
          encodeClientLobbyReadyFrame(0, true).slice().buffer,
        );
        await room1.webSocketMessage(
          s1.serverWs,
          encodeClientLobbyStartFrame(0).slice().buffer,
        );
        expect((await room1.getRoomInspection()).inLobby).toBe(false);
        await room1.stepAuthoritativeTicks(5);
        await room1.webSocketClose(s2Reconnect.serverWs, 1006, 'mid_match_dc', false);
        expect(transitions).toEqual([{ slot: 2, nextState: 'disconnected', tick: 5 }]);

        await room1.webSocketMessage(
          s1.serverWs,
          encodeClientPauseFrame(0, true).slice().buffer,
        );
        expect((await room1.getRoomInspection()).activeTimer).toBe(false);

        // Simulate DO eviction & wake 15 minutes later over persisted SQLite + open slot 1 WebSocket
        fakeNowMs += 900_000;
        const wakeTransitions: TransitionRecord[] = [];
        const room2 = new CapturingRoomDO(
          state,
          {},
          createTestAdapter({
            nowMs: () => fakeNowMs,
            peerLinkPolicy: 'custom',
            peerLinkThresholds: {
              degradedAfterMs: 1_000,
              stalledAfterMs: 2_000,
            },
            onPeerLinkTransition: (slot, nextState, tick) => {
              wakeTransitions.push({ slot, nextState, tick });
              return null;
            },
          }),
        );

        // Constructor rehydration must fire 0 spurious transitions, 0 timers, and 0 alarms
        await state.blockConcurrencyWhile(async () => {});
        const wakeInspect = await room2.getRoomInspection();
        expect(wakeTransitions).toEqual([]);
        expect(wakeInspect.activeTimer).toBe(false);
        expect(wakeInspect.paused).toBe(true);
        expect(wakeInspect.peerLinkStatuses).toEqual({
          1: 'nominal',
          2: 'disconnected',
        });
        expect(await state.storage.getAlarm()).toBeNull();

        // Slot 2 reconnects after hibernation -> cleanly fires disconnected -> nominal
        const s2PostWake = await openRoomSocket(
          room2,
          state,
          'hib-room',
          join2.sessionToken,
          2,
        );
        try {
          expect(wakeTransitions).toEqual([{ slot: 2, nextState: 'nominal', tick: 5 }]);
          expect((await room2.getRoomInspection()).peerLinkStatuses).toEqual({
            1: 'nominal',
            2: 'nominal',
          });
          expect(await state.storage.getAlarm()).toBeNull();
        } finally {
          closeClientSocket(s2PostWake.clientWs);
        }
      } finally {
        closeClientSocket(s1.clientWs);
        closeClientSocket(s2.clientWs);
        if (s2Reconnect !== null) {
          closeClientSocket(s2Reconnect.clientWs);
        }
      }
    });
  });
});
