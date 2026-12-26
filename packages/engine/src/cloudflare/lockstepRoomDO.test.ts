import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  MAX_RTC_SIGNAL_BYTES,
  NET_TUNING,
  WS_C2S_RTC_SIGNAL,
  WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
  WS_C2S_SNAPSHOT_UPLOAD_LZ4,
  WS_ERR_BAD_FRAME,
  WS_ERR_INVALID_SNAPSHOT,
  WS_ERR_UNAUTHORIZED,
  WS_S2C_RTC_SIGNAL,
  createLockstepProtocolCodec,
  sha256Bytes,
} from '../protocol/index.ts';
import { BinaryReader, BinaryWriter, createCommandStreamCodec } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import { LockstepRoomDO } from './index.ts';
import type { LockstepRoomEnv, RoomLockstepAdapter } from './index.ts';

interface RtcDoConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

interface RtcDoCmd extends BaseSimCommand {
  readonly val: number;
}

type RtcDoJoinReq = {
  readonly waitingRoom?: boolean;
  readonly spectator?: boolean;
  readonly playerCount?: number;
};

const RTC_DO_CMD_CODEC = createCommandStreamCodec<RtcDoConfig, RtcDoCmd>({
  validateCommand() {},
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.val);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    return {
      tick,
      seq,
      playerId: r.readByte(),
      kind: r.readByte(),
      val: r.readZigZagI32(),
    };
  },
});

const RTC_DO_PROTOCOL = createLockstepProtocolCodec<
  RtcDoConfig,
  RtcDoCmd,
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
  encodeCommandPacket: RTC_DO_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: RTC_DO_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: RTC_DO_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: RTC_DO_CMD_CODEC.decodeTickCommands,
});

const {
  encodeClientLobbyStartFrame,
  encodeClientPauseFrame,
  encodeClientRtcSignalFrame,
} = RTC_DO_PROTOCOL;

class CapturingRtcRoomDO extends LockstepRoomDO<
  LockstepRoomEnv,
  RtcDoConfig,
  RtcDoCmd,
  RtcDoJoinReq,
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

function createRtcDoAdapter(
  nowFn: () => number,
): RoomLockstepAdapter<
  RtcDoConfig,
  RtcDoCmd,
  RtcDoJoinReq,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1,
  never,
  WebSocket
> {
  return {
    activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
    simVersion: '0.1.0-rtc-do',
    protocol: RTC_DO_PROTOCOL,
    nowMs: nowFn,
    createDefaultConfig: () => ({ tickHz: 20, playerCount: 3 }),
    createRoomConfig: (req) => ({ tickHz: 20, playerCount: req.playerCount ?? 3 }),
    configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
    getPlayerCount: (cfg) => cfg.playerCount,
    encodeReplayCommandStream: RTC_DO_CMD_CODEC.encodeReplayCommandStream,
    inspectSnapshotHeader: () => ({
      tick: 0,
      seed: 1,
      config: { tickHz: 20, playerCount: 3 },
    }),
    stampIngressCommand: (cmd, tick, seq, playerSlot) => ({
      ...cmd,
      tick,
      seq,
      playerId: playerSlot,
    }),
  };
}

function findServerSocketBySlot(
  sockets: readonly WebSocket[],
  slot: number,
  role?: 'host' | 'guest' | 'spectator',
): WebSocket | undefined {
  return sockets.find((ws) => {
    const att: unknown = ws.deserializeAttachment();
    if (typeof att !== 'object' || att === null || !('slot' in att) || !('role' in att)) {
      return false;
    }
    return att.slot === slot && (role === undefined || att.role === role);
  });
}

describe('LockstepRoomDO authenticated unicast RTC signaling & 64/5s rate limit', () => {
  it('relays WS_C2S_RTC_SIGNAL -> WS_S2C_RTC_SIGNAL in lobby, active, paused, and post-rehydration DO state with 0 alarms', async () => {
    const stub = env.ROOM_DO.getByName('engine-rtc-signal-relay-test');

    await runInDurableObject(stub, async (_instance, state) => {
      let fakeNowMs = 20_000;
      const adapter = createRtcDoAdapter(() => fakeNowMs);
      const doInstance = new CapturingRtcRoomDO(state, {}, adapter);

      const join1 = await doInstance.createOrJoinRoom('rtc-do-room', {
        playerCount: 3,
        waitingRoom: true,
      });
      const join2 = await doInstance.createOrJoinRoom('rtc-do-room', {});
      const join3 = await doInstance.createOrJoinRoom('rtc-do-room', {});
      const joinSpec = await doInstance.createOrJoinRoom('rtc-do-room', { spectator: true });

      const connectWs = async (token: string) => {
        const res = await doInstance.fetch(
          new Request('https://example.test/api/rooms/rtc-do-room/ws', {
            headers: {
              Upgrade: 'websocket',
              'Sec-WebSocket-Protocol': RTC_DO_PROTOCOL.buildClientWsProtocols(token).join(', '),
            },
          }),
        );
        expect(res.status).toBe(101);
        return res;
      };

      const res1 = await connectWs(join1.sessionToken);
      const res2 = await connectWs(join2.sessionToken);
      const res3 = await connectWs(join3.sessionToken);
      const resSpec = await connectWs(joinSpec.sessionToken);

      const serverSockets = state.getWebSockets();
      const ws1 = findServerSocketBySlot(serverSockets, 1, 'host');
      const ws2 = findServerSocketBySlot(serverSockets, 2, 'guest');
      const ws3 = findServerSocketBySlot(serverSockets, 3, 'guest');
      const wsSpec = findServerSocketBySlot(serverSockets, 0, 'spectator');
      expect(ws1).toBeDefined();
      expect(ws2).toBeDefined();
      expect(ws3).toBeDefined();
      expect(wsSpec).toBeDefined();
      if (
        ws1 === undefined ||
        ws2 === undefined ||
        ws3 === undefined ||
        wsSpec === undefined
      ) {
        return;
      }

      const clearAll = (inst: CapturingRtcRoomDO) => {
        inst.clearSent(ws1);
        inst.clearSent(ws2);
        inst.clearSent(ws3);
        inst.clearSent(wsSpec);
      };

      try {
        clearAll(doInstance);

        // 1. Waiting Room (inLobby): unicast Slot 1 -> Slot 2 only
        const offerBytes = new TextEncoder().encode('v=0\r\ns=cf-offer\r\n');
        await doInstance.webSocketMessage(
          ws1,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 2,
            signalKind: 'offer',
            payload: offerBytes,
          }).slice().buffer,
        );
        expect(
          doInstance.getSent(ws2).map((raw) => RTC_DO_PROTOCOL.decodeServerWsFrame(raw)),
        ).toEqual([
          {
            type: 'rtcSignal',
            branchId: 0,
            fromSlot: 1,
            signalKind: 'offer',
            payload: offerBytes,
          },
        ]);
        expect(doInstance.getSent(ws1)).toHaveLength(0);
        expect(doInstance.getSent(ws3)).toHaveLength(0);
        expect(doInstance.getSent(wsSpec)).toHaveLength(0);

        // 2. Spectator blocked (WS_ERR_UNAUTHORIZED); self-signal, toSlot > playerCount, oversized rejected (WS_ERR_BAD_FRAME)
        clearAll(doInstance);
        await doInstance.webSocketMessage(
          wsSpec,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 1,
            signalKind: 'ready',
            payload: new Uint8Array(0),
          }).slice().buffer,
        );
        expect(
          doInstance.getSent(wsSpec).map((raw) => RTC_DO_PROTOCOL.decodeServerWsFrame(raw)),
        ).toEqual([
          {
            type: 'error',
            errorCode: WS_ERR_UNAUTHORIZED,
            message: expect.any(String),
          },
        ]);

        await doInstance.webSocketMessage(
          ws1,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 1,
            signalKind: 'ready',
            payload: new Uint8Array(0),
          }).slice().buffer,
        );
        await doInstance.webSocketMessage(
          ws1,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 4,
            signalKind: 'ready',
            payload: new Uint8Array(0),
          }).slice().buffer,
        );
        const oversized = new Uint8Array(10 + MAX_RTC_SIGNAL_BYTES + 1);
        oversized[0] = WS_C2S_RTC_SIGNAL;
        oversized[1] = 2;
        oversized[2] = 2;
        new DataView(oversized.buffer).setUint16(8, MAX_RTC_SIGNAL_BYTES + 1, true);
        await doInstance.webSocketMessage(ws1, oversized.buffer);

        const ws1Errs = doInstance
          .getSent(ws1)
          .map((raw) => RTC_DO_PROTOCOL.decodeServerWsFrame(raw));
        expect(ws1Errs).toHaveLength(3);
        for (const frame of ws1Errs) {
          expect(frame).toEqual({
            type: 'error',
            errorCode: WS_ERR_BAD_FRAME,
            message: expect.any(String),
          });
        }

        // 3. Launch match -> active match relays; pause match -> paused match STILL relays
        await doInstance.webSocketMessage(ws1, encodeClientLobbyStartFrame(0).slice().buffer);
        clearAll(doInstance);
        const activeIce = new TextEncoder().encode('ice-active');
        await doInstance.webSocketMessage(
          ws2,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 1,
            signalKind: 'ice',
            payload: activeIce,
          }).slice().buffer,
        );
        expect(
          doInstance
            .getSent(ws1)
            .filter((b) => b[0] === WS_S2C_RTC_SIGNAL)
            .map((raw) => RTC_DO_PROTOCOL.decodeServerWsFrame(raw)),
        ).toEqual([
          {
            type: 'rtcSignal',
            branchId: 0,
            fromSlot: 2,
            signalKind: 'ice',
            payload: activeIce,
          },
        ]);

        await doInstance.webSocketMessage(ws1, encodeClientPauseFrame(0, true).slice().buffer);
        clearAll(doInstance);
        const pausedAnswer = new TextEncoder().encode('sdp-paused');
        await doInstance.webSocketMessage(
          ws3,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 1,
            signalKind: 'answer',
            payload: pausedAnswer,
          }).slice().buffer,
        );
        expect(
          doInstance.getSent(ws1).map((raw) => RTC_DO_PROTOCOL.decodeServerWsFrame(raw)),
        ).toEqual([
          {
            type: 'rtcSignal',
            branchId: 0,
            fromSlot: 3,
            signalKind: 'answer',
            payload: pausedAnswer,
          },
        ]);

        // 4. Stale branchId silently ignored
        clearAll(doInstance);
        await doInstance.webSocketMessage(
          ws1,
          encodeClientRtcSignalFrame({
            branchId: 42,
            toSlot: 2,
            signalKind: 'ice',
            payload: new Uint8Array([7]),
          }).slice().buffer,
        );
        expect(doInstance.getSent(ws1)).toHaveLength(0);
        expect(doInstance.getSent(ws2)).toHaveLength(0);

        // 5. Simulate hibernation wakeup: fresh DO instance rehydrates attachments from ctx.getWebSockets()
        const wokenDo = new CapturingRtcRoomDO(state, {}, adapter);
        await state.blockConcurrencyWhile(async () => {});
        clearAll(wokenDo);
        const postWakePayload = new TextEncoder().encode('post-wake-ice');
        await wokenDo.webSocketMessage(
          ws1,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 2,
            signalKind: 'ice',
            payload: postWakePayload,
          }).slice().buffer,
        );
        expect(
          wokenDo.getSent(ws2).map((raw) => RTC_DO_PROTOCOL.decodeServerWsFrame(raw)),
        ).toEqual([
          {
            type: 'rtcSignal',
            branchId: 0,
            fromSlot: 1,
            signalKind: 'ice',
            payload: postWakePayload,
          },
        ]);

        // 6. Rate limit: 64 signals within 5 s succeed, 65th silently dropped, window expiry allows again
        clearAll(wokenDo);
        fakeNowMs = 80_000;
        for (let i = 0; i < 64; i++) {
          await wokenDo.webSocketMessage(
            ws1,
            encodeClientRtcSignalFrame({
              branchId: 0,
              toSlot: 2,
              signalKind: 'ice',
              payload: new Uint8Array([i]),
            }).slice().buffer,
          );
        }
        expect(
          wokenDo.getSent(ws2).filter((b) => b[0] === WS_S2C_RTC_SIGNAL),
        ).toHaveLength(64);

        fakeNowMs = 84_999;
        await wokenDo.webSocketMessage(
          ws1,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 2,
            signalKind: 'ice',
            payload: new Uint8Array([99]),
          }).slice().buffer,
        );
        expect(
          wokenDo.getSent(ws2).filter((b) => b[0] === WS_S2C_RTC_SIGNAL),
        ).toHaveLength(64);

        fakeNowMs = 85_000;
        await wokenDo.webSocketMessage(
          ws1,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 2,
            signalKind: 'ice',
            payload: new Uint8Array([100]),
          }).slice().buffer,
        );
        expect(
          wokenDo.getSent(ws2).filter((b) => b[0] === WS_S2C_RTC_SIGNAL),
        ).toHaveLength(65);

        // 7. Offline target silently dropped after webSocketClose; 0 alarms scheduled
        await wokenDo.webSocketClose(ws2, 1000, 'bye', true);
        clearAll(wokenDo);
        await wokenDo.webSocketMessage(
          ws1,
          encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 2,
            signalKind: 'bye',
            payload: new Uint8Array(0),
          }).slice().buffer,
        );
        expect(wokenDo.getSent(ws1)).toHaveLength(0);
        expect(wokenDo.getSent(ws3)).toHaveLength(0);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        await doInstance.webSocketClose(ws1, 1000, 'cleanup', true);
        await doInstance.webSocketClose(ws3, 1000, 'cleanup', true);
        await doInstance.webSocketClose(wsSpec, 1000, 'cleanup', true);
        res1.webSocket?.accept();
        res1.webSocket?.close();
        res2.webSocket?.accept();
        res2.webSocket?.close();
        res3.webSocket?.accept();
        res3.webSocket?.close();
        resSpec.webSocket?.accept();
        resSpec.webSocket?.close();
      }
    });
  });

  it('enforces maxConnectedSpectators on LockstepRoomDO while permitting spectator reconnect supersede', async () => {
    const stub = env.ROOM_DO.getByName('engine-spectator-cap-do-test');

    await runInDurableObject(stub, async (_instance, state) => {
      const adapter: RoomLockstepAdapter<
        RtcDoConfig,
        RtcDoCmd,
        RtcDoJoinReq,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1,
        never,
        WebSocket
      > = {
        ...createRtcDoAdapter(() => 10_000),
        maxConnectedSpectators: 1,
      };
      const doInstance = new CapturingRtcRoomDO(state, {}, adapter);

      await doInstance.createOrJoinRoom('spec-cap-room', {
        playerCount: 2,
        waitingRoom: true,
      });
      const spec1 = await doInstance.createOrJoinRoom('spec-cap-room', {
        spectator: true,
      });
      const spec2 = await doInstance.createOrJoinRoom('spec-cap-room', {
        spectator: true,
      });

      const upgrade = (token: string) =>
        doInstance.fetch(
          new Request('https://example.test/api/rooms/spec-cap-room/ws', {
            headers: {
              Upgrade: 'websocket',
              'Sec-WebSocket-Protocol': RTC_DO_PROTOCOL.buildClientWsProtocols(token).join(', '),
            },
          }),
        );

      const res1 = await upgrade(spec1.sessionToken);
      expect(res1.status).toBe(101);

      const res2 = await upgrade(spec2.sessionToken);
      expect(res2.status).toBe(503);
      expect(res2.headers.get('Retry-After')).toBe('60');

      const res1Reconnect = await upgrade(spec1.sessionToken);
      expect(res1Reconnect.status).toBe(101);

      res1.webSocket?.accept();
      res1.webSocket?.close();
      res1Reconnect.webSocket?.accept();
      res1Reconnect.webSocket?.close();
    });
  });

  it('matches Sec-WebSocket-Protocol by exact token, supports authenticateSessionToken, and enforces QuotaDO 0/string caps + non-empty ipHash', async () => {
    const roomStub = env.ROOM_DO.getByName('engine-subproto-exact-do-test');

    await runInDurableObject(roomStub, async (_instance, state) => {
      const doInstance = new CapturingRtcRoomDO(
        state,
        {},
        createRtcDoAdapter(() => 10_000),
      );
      // Uninitialized room returns null with 0 SQLite tables created
      expect(await doInstance.authenticateSessionToken('a'.repeat(64))).toBeNull();
      expect(
        state.storage.sql
          .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_meta' LIMIT 1")
          .toArray(),
      ).toHaveLength(0);

      const joined = await doInstance.createOrJoinRoom('subproto-room', {
        playerCount: 2,
        waitingRoom: true,
      });
      expect(await doInstance.authenticateSessionToken(joined.sessionToken)).toEqual({
        slot: 1,
        playerUid: joined.playerUid,
        role: 'host',
      });

      // Substring super-rtc-do.v1-beta must NOT echo Sec-WebSocket-Protocol: rtc-do.v1
      const subRes = await doInstance.fetch(
        new Request('https://example.test/api/rooms/subproto-room/ws', {
          headers: {
            Upgrade: 'websocket',
            'Sec-WebSocket-Protocol': `super-${RTC_DO_PROTOCOL.wsSubprotocol}-beta, token.${joined.sessionToken}`,
          },
        }),
      );
      expect(subRes.status).toBe(101);
      expect(subRes.headers.get('Sec-WebSocket-Protocol')).toBeNull();
      subRes.webSocket?.accept();
      subRes.webSocket?.close();
    });

    const quotaStub = env.QUOTA_DO.getByName('engine-quota-strict-caps-test');
    const { QuotaDO } = await import('./quotaDO.ts');
    await runInDurableObject(quotaStub, async (_instance, state) => {
      // 1. Numeric string caps and 0 = hard closed (never fallback to 80_000 / 20)
      const zeroGlobal = new QuotaDO(state, {
        DAILY_BILLED_REQUEST_CAP: '0',
        DAILY_ROOMS_PER_IP_CAP: '15',
      });
      const gateGlobalZero = await zeroGlobal.tryConsumeNewRoom('ip-hash-alpha');
      expect(gateGlobalZero.allowed).toBe(false);
      expect(gateGlobalZero.reason).toBe('global_daily_budget');
      expect(gateGlobalZero.dailyBilledCap).toBe(0);
      expect(gateGlobalZero.ipDailyCap).toBe(15);

      const zeroIp = new QuotaDO(state, {
        DAILY_BILLED_REQUEST_CAP: '500',
        DAILY_ROOMS_PER_IP_CAP: 0,
      });
      const gateIpZero = await zeroIp.tryConsumeNewRoom('ip-hash-alpha');
      expect(gateIpZero.allowed).toBe(false);
      expect(gateIpZero.reason).toBe('ip_daily_limit');
      expect(gateIpZero.dailyBilledCap).toBe(500);
      expect(gateIpZero.ipDailyCap).toBe(0);

      // 2. Invalid caps reject strictly instead of failing wide open
      for (const badCap of [-1, Number.NaN, 'abc', ''] as const) {
        expect(
          () =>
            new QuotaDO(state, {
              DAILY_BILLED_REQUEST_CAP: badCap,
            }),
        ).toThrow(RangeError);
      }

      // 3. Empty or whitespace ipHash is rejected on checkNewRoomAllowed, tryConsumeNewRoom, and recordRoomCreated
      const validQuota = new QuotaDO(state, {
        DAILY_BILLED_REQUEST_CAP: 1000,
        DAILY_ROOMS_PER_IP_CAP: 5,
      });
      for (const badIpHash of ['', '   ']) {
        await expect(validQuota.checkNewRoomAllowed(badIpHash)).rejects.toThrow(RangeError);
        await expect(validQuota.tryConsumeNewRoom(badIpHash)).rejects.toThrow(RangeError);
        await expect(validQuota.recordRoomCreated(badIpHash)).rejects.toThrow(RangeError);
      }
    });
  });

  it('restarts active metronome and bumps branchId when an unpaused LockstepRoomDO wakes after quiet-tick isolate eviction', async () => {
    const stub = env.ROOM_DO.getByName('engine-unpaused-wake-do-test');

    await runInDurableObject(stub, async (_instance, state) => {
      const adapter = createRtcDoAdapter(() => Date.now());
      const do1 = new CapturingRtcRoomDO(state, {}, adapter);

      const j1 = await do1.createOrJoinRoom('unpaused-wake-do', {
        playerCount: 1,
        waitingRoom: false,
      });
      const res1 = await do1.fetch(
        new Request('https://example.test/api/rooms/unpaused-wake-do/ws', {
          headers: {
            Upgrade: 'websocket',
            'Sec-WebSocket-Protocol': RTC_DO_PROTOCOL.buildClientWsProtocols(j1.sessionToken).join(', '),
          },
        }),
      );
      expect(res1.status).toBe(101);
      const ws1 = findServerSocketBySlot(state.getWebSockets(), 1, 'host');
      expect(ws1).toBeDefined();
      if (ws1 === undefined) return;

      try {
        // Wait for at least 2 real quiet metronome ticks to fire on do1
        const startMs = Date.now();
        while ((await do1.getRoomInspection()).currentTick < 2 && Date.now() - startMs < 1500) {
          await new Promise((r) => setTimeout(r, 30));
        }
        expect((await do1.getRoomInspection()).currentTick).toBeGreaterThanOrEqual(2);

        // Simulate isolate wake on the same DurableObjectState (without calling dispose on core)
        const do2 = new CapturingRtcRoomDO(state, {}, adapter);
        await state.blockConcurrencyWhile(async () => {});

        const wokenInfo = await do2.getRoomInspection();
        expect(wokenInfo.activeTimer).toBe(true);
        expect(wokenInfo.branchId).toBe(1);

        // Confirm the woken metronome actually advances ticks autonomously
        const tickAtWake = wokenInfo.currentTick;
        const wakeMs = Date.now();
        while ((await do2.getRoomInspection()).currentTick <= tickAtWake && Date.now() - wakeMs < 1500) {
          await new Promise((r) => setTimeout(r, 30));
        }
        expect((await do2.getRoomInspection()).currentTick).toBeGreaterThan(tickAtWake);
        await do2.webSocketClose(ws1, 1000, 'cleanup', true);
      } finally {
        await do1.webSocketClose(ws1, 1000, 'cleanup', true);
        res1.webSocket?.accept();
        res1.webSocket?.close();
      }
    });
  });

  it('accepts LZ4 WS_C2S_SNAPSHOT_UPLOAD_LZ4 on LockstepRoomDO, stores canonical raw bytes with raw sha256 consensus, and rejects zip bombs', async () => {
    const stub = env.ROOM_DO.getByName('engine-lz4-snapshot-upload-do-test');

    await runInDurableObject(stub, async (_instance, state) => {
      const adapter: RoomLockstepAdapter<
        RtcDoConfig,
        RtcDoCmd,
        RtcDoJoinReq,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1,
        never,
        WebSocket
      > = {
        ...createRtcDoAdapter(() => 50_000),
        inspectSnapshotHeader: (blob) => {
          const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
          return {
            seed: dv.getUint32(0, true),
            tick: dv.getUint32(4, true),
            config: { tickHz: 20, playerCount: dv.getUint32(8, true) },
          };
        },
      };

      const doInstance = new CapturingRtcRoomDO(state, {}, adapter);
      const j1 = await doInstance.createOrJoinRoom('lz4-do-room', {
        playerCount: 2,
        waitingRoom: false,
      });
      const j2 = await doInstance.createOrJoinRoom('lz4-do-room', {});
      expect(j1.snapshotUploadCompressions).toEqual(['lz4']);
      expect(j2.snapshotUploadCompressions).toEqual(['lz4']);

      const res1 = await doInstance.fetch(
        new Request('https://example.test/api/rooms/lz4-do-room/ws', {
          headers: {
            Upgrade: 'websocket',
            'Sec-WebSocket-Protocol': RTC_DO_PROTOCOL.buildClientWsProtocols(j1.sessionToken).join(', '),
          },
        }),
      );
      const res2 = await doInstance.fetch(
        new Request('https://example.test/api/rooms/lz4-do-room/ws', {
          headers: {
            Upgrade: 'websocket',
            'Sec-WebSocket-Protocol': RTC_DO_PROTOCOL.buildClientWsProtocols(j2.sessionToken).join(', '),
          },
        }),
      );
      expect(res1.status).toBe(101);
      expect(res2.status).toBe(101);

      const ws1 = findServerSocketBySlot(state.getWebSockets(), 1, 'host');
      const ws2 = findServerSocketBySlot(state.getWebSockets(), 2, 'guest');
      expect(ws1).toBeDefined();
      expect(ws2).toBeDefined();
      if (ws1 === undefined || ws2 === undefined) return;

      try {
        await doInstance.stepAuthoritativeTicks(4);

        const rawSnap = new Uint8Array(4096);
        const snapDv = new DataView(rawSnap.buffer);
        snapDv.setUint32(0, j1.seed >>> 0, true);
        snapDv.setUint32(4, 4, true);
        snapDv.setUint32(8, 2, true);
        const rawSha = sha256Bytes(rawSnap);
        const rootHash = 0x12345678;

        const lz4UploadFrame = RTC_DO_PROTOCOL.encodeClientSnapshotUploadFrame(
          { branchId: 0, tick: 4, rootHash, stateBlob: rawSnap },
          { compression: 'lz4' },
        );
        expect(lz4UploadFrame[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD_LZ4);
        expect(lz4UploadFrame.byteLength).toBeLessThan(rawSnap.byteLength);

        // Slot 1 uploads compressed LZ4 snapshot; Slot 2 corroborates with raw sha256(rawSnap)
        await doInstance.webSocketMessage(ws1, lz4UploadFrame.buffer.slice(0));
        const hb2 = RTC_DO_PROTOCOL.encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 4,
          matchStatus: 0,
          hashes: { root: rootHash, slots: [1, 2, 3, 4, 5] },
          snapshotSha256: rawSha,
        });
        await doInstance.webSocketMessage(ws2, hb2.buffer.slice(0));

        const info = await doInstance.getRoomInspection();
        expect(info.snapshotTicks).toEqual([4]);

        const catchup = RTC_DO_PROTOCOL.decodeCatchupBundle(
          await doInstance.getCatchupBundleBytes(),
        );
        expect(catchup.snapshot?.stateBlob).toEqual(rawSnap);

        // Zip-bomb LZ4 frame is rejected with WS_ERR_BAD_FRAME
        doInstance.clearSent(ws1);
        const bomb = new Uint8Array(24);
        const bdv = new DataView(bomb.buffer);
        bomb[0] = WS_C2S_SNAPSHOT_UPLOAD_LZ4;
        bdv.setUint32(1, 0, true);
        bdv.setUint32(5, 4, true);
        bdv.setUint32(9, rootHash, true);
        bdv.setUint32(13, NET_TUNING.maxSnapshotBytes + 1, true);
        await doInstance.webSocketMessage(ws1, bomb.buffer.slice(0));
        const errFrames = doInstance
          .getSent(ws1)
          .map((f) => RTC_DO_PROTOCOL.decodeServerWsFrame(f))
          .filter((f) => f.type === 'error');
        expect(errFrames.some((f) => f.errorCode === WS_ERR_BAD_FRAME)).toBe(true);

        // Multi-chunk WS_C2S_SNAPSHOT_UPLOAD_CHUNK (0x0a) also verifies via canonical raw sha256 on LockstepRoomDO
        expect(j1.maxSnapshotBytes).toBe(NET_TUNING.maxSnapshotBytes);
        expect(j1.snapshotUploadChunkBytes).toBe(NET_TUNING.snapshotUploadChunkBytes);
        await doInstance.stepAuthoritativeTicks(4);
        const rawSnap8 = new Uint8Array(6144);
        const snapDv8 = new DataView(rawSnap8.buffer);
        snapDv8.setUint32(0, j1.seed >>> 0, true);
        snapDv8.setUint32(4, 8, true);
        snapDv8.setUint32(8, 2, true);
        for (let i = 12; i < rawSnap8.byteLength; i += 1) {
          rawSnap8[i] = (i * 131 + 17) & 0xff;
        }
        const chunkFrames = RTC_DO_PROTOCOL.encodeClientSnapshotUploadChunkFrames(
          { branchId: 0, tick: 8, rootHash: 0x87654321, stateBlob: rawSnap8 },
          { compression: 'none', chunkBytes: 2048 },
        );
        expect(chunkFrames).toHaveLength(3);
        for (const f of chunkFrames) {
          expect(f[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD_CHUNK);
          await doInstance.webSocketMessage(ws1, f.buffer.slice(0));
        }
        const hb2Tick8 = RTC_DO_PROTOCOL.encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 8,
          matchStatus: 0,
          hashes: { root: 0x87654321, slots: [1, 2, 3, 4, 5] },
          snapshotSha256: sha256Bytes(rawSnap8),
        });
        await doInstance.webSocketMessage(ws2, hb2Tick8.buffer.slice(0));
        expect((await doInstance.getRoomInspection()).snapshotTicks).toEqual([4, 8]);

        // Oversized chunk header > maxSnapshotBytes is rejected pre-decode with WS_ERR_INVALID_SNAPSHOT
        doInstance.clearSent(ws1);
        const badChunk = chunkFrames[0]!.slice();
        const bcdv = new DataView(badChunk.buffer);
        bcdv.setUint32(14, NET_TUNING.maxSnapshotBytes + 1024, true);
        bcdv.setUint32(18, NET_TUNING.maxSnapshotBytes + 1024, true);
        await doInstance.webSocketMessage(ws1, badChunk.buffer.slice(0));
        const chunkErrs = doInstance
          .getSent(ws1)
          .map((f) => RTC_DO_PROTOCOL.decodeServerWsFrame(f))
          .filter((f) => f.type === 'error');
        expect(chunkErrs.some((f) => f.errorCode === WS_ERR_INVALID_SNAPSHOT)).toBe(true);
      } finally {
        await doInstance.webSocketClose(ws1, 1000, 'cleanup', true);
        await doInstance.webSocketClose(ws2, 1000, 'cleanup', true);
        res1.webSocket?.accept();
        res1.webSocket?.close();
        res2.webSocket?.accept();
        res2.webSocket?.close();
      }
    });
  });
});
