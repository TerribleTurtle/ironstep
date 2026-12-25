import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  WS_ERR_UNAUTHORIZED,
  WS_S2C_CLOCK_PONG,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import { BinaryReader, BinaryWriter, createCommandStreamCodec } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import { CLOCK_PING_COOLDOWN_MS, LockstepRoomDO } from './index.ts';
import type { LockstepRoomEnv, RoomLockstepAdapter } from './index.ts';

interface PingTestConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

interface PingTestCmd extends BaseSimCommand {
  readonly val: number;
}

type PingJoinReq = {
  readonly waitingRoom?: boolean;
  readonly spectator?: boolean;
  readonly playerCount?: number;
};

const CMD_CODEC = createCommandStreamCodec<PingTestConfig, PingTestCmd>({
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

const PING_PROTOCOL = createLockstepProtocolCodec<
  PingTestConfig,
  PingTestCmd,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1
>({
  maxPlayers: 2,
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
  encodeClientLobbyStartFrame,
  encodeClientPauseFrame,
} = PING_PROTOCOL;

class CapturingRoomDO extends LockstepRoomDO<
  LockstepRoomEnv,
  PingTestConfig,
  PingTestCmd,
  PingJoinReq,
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

describe('LockstepRoomDO gated & rate-limited CLOCK_PING -> CLOCK_PONG', () => {
  it('drops CLOCK_PING when paused/lobby, enforces >=250ms per-socket cooldown via nowMs(), rejects spectators, and sets 0 alarms', async () => {
    const stub = env.ROOM_DO.getByName('engine-clock-ping-gate-test');

    await runInDurableObject(stub, async (_instance, state) => {
      let fakeNowMs = 10_000;
      const adapter: RoomLockstepAdapter<
        PingTestConfig,
        PingTestCmd,
        PingJoinReq,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1,
        never,
        WebSocket
      > = {
        activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
        simVersion: '0.1.0-ping',
        protocol: PING_PROTOCOL,
        nowMs: () => fakeNowMs,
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

      const doInstance = new CapturingRoomDO(state, {}, adapter);

      const joinHost = await doInstance.createOrJoinRoom('ping-room', {
        playerCount: 2,
        waitingRoom: true,
      });
      const joinSpec = await doInstance.createOrJoinRoom('ping-room', {
        spectator: true,
      });
      expect(joinHost.slot).toBe(1);
      expect(joinSpec.role).toBe('spectator');

      const hostRes = await doInstance.fetch(
        new Request('https://example.test/api/rooms/ping-room/ws', {
          headers: {
            Upgrade: 'websocket',
            'Sec-WebSocket-Protocol': PING_PROTOCOL.buildClientWsProtocols(
              joinHost.sessionToken,
            ).join(', '),
          },
        }),
      );
      expect(hostRes.status).toBe(101);

      const specRes = await doInstance.fetch(
        new Request('https://example.test/api/rooms/ping-room/ws', {
          headers: {
            Upgrade: 'websocket',
            'Sec-WebSocket-Protocol': PING_PROTOCOL.buildClientWsProtocols(
              joinSpec.sessionToken,
            ).join(', '),
          },
        }),
      );
      expect(specRes.status).toBe(101);

      const serverSockets = state.getWebSockets();
      const hostServerWs = serverSockets.find((s) => {
        const att: unknown = s.deserializeAttachment();
        return typeof att === 'object' && att !== null && 'slot' in att && att.slot === 1;
      });
      const specServerWs = serverSockets.find((s) => {
        const att: unknown = s.deserializeAttachment();
        return (
          typeof att === 'object' && att !== null && 'role' in att && att.role === 'spectator'
        );
      });
      expect(hostServerWs).toBeDefined();
      expect(specServerWs).toBeDefined();
      if (hostServerWs === undefined || specServerWs === undefined) {
        return;
      }

      try {
        doInstance.clearSent(hostServerWs);
        doInstance.clearSent(specServerWs);

        // Room starts in lobby -> !shouldRunMetronome() -> CLOCK_PING MUST be silently dropped
        const ping1 = encodeClientClockPingFrame({
          branchId: 0,
          seq: 1,
          clientSendMs: 1000,
        });
        await doInstance.webSocketMessage(hostServerWs, ping1.slice().buffer);
        expect(
          doInstance.getSent(hostServerWs).filter((f) => f[0] === WS_S2C_CLOCK_PONG),
        ).toHaveLength(0);

        // Host launches match from lobby -> active match -> shouldRunMetronome() is true
        await doInstance.webSocketMessage(
          hostServerWs,
          encodeClientLobbyStartFrame(0).slice().buffer,
        );
        await doInstance.stepAuthoritativeTicks(5);
        doInstance.clearSent(hostServerWs);
        doInstance.clearSent(specServerWs);

        // Spectator CLOCK_PING is rejected with WS_ERR_UNAUTHORIZED
        await doInstance.webSocketMessage(specServerWs, ping1.slice().buffer);
        const specErrFrames = doInstance
          .getSent(specServerWs)
          .map((raw) => PING_PROTOCOL.decodeServerWsFrame(raw))
          .filter((f) => f.type === 'error');
        expect(specErrFrames.length).toBe(1);
        expect(specErrFrames[0]).toEqual({
          type: 'error',
          errorCode: WS_ERR_UNAUTHORIZED,
          message: expect.any(String),
        });

        // Active player CLOCK_PING receives unicast CLOCK_PONG with current serverTick
        await doInstance.webSocketMessage(hostServerWs, ping1.slice().buffer);
        const pongs1 = doInstance
          .getSent(hostServerWs)
          .filter((f) => f[0] === WS_S2C_CLOCK_PONG)
          .map((f) => PING_PROTOCOL.decodeServerWsFrame(f));
        expect(pongs1.length).toBe(1);
        expect(pongs1[0]).toEqual({
          type: 'clockPong',
          branchId: 0,
          seq: 1,
          clientSendMs: 1000,
          serverTick: expect.any(Number),
        });
        if (pongs1[0]?.type === 'clockPong') {
          expect(pongs1[0].serverTick).toBeGreaterThanOrEqual(5);
        }

        // Immediate second ping (< CLOCK_PING_COOLDOWN_MS) MUST be dropped by per-socket cooldown
        fakeNowMs += CLOCK_PING_COOLDOWN_MS - 1;
        const ping2 = encodeClientClockPingFrame({
          branchId: 0,
          seq: 2,
          clientSendMs: 1100,
        });
        await doInstance.webSocketMessage(hostServerWs, ping2.slice().buffer);
        expect(
          doInstance.getSent(hostServerWs).filter((f) => f[0] === WS_S2C_CLOCK_PONG),
        ).toHaveLength(1);

        // Once cooldown (>= 250ms) elapses, next ping succeeds!
        fakeNowMs += 1;
        const ping3 = encodeClientClockPingFrame({
          branchId: 0,
          seq: 3,
          clientSendMs: 1250,
        });
        await doInstance.webSocketMessage(hostServerWs, ping3.slice().buffer);
        const pongs2 = doInstance
          .getSent(hostServerWs)
          .filter((f) => f[0] === WS_S2C_CLOCK_PONG)
          .map((f) => PING_PROTOCOL.decodeServerWsFrame(f));
        expect(pongs2.length).toBe(2);
        expect(pongs2[1]).toEqual({
          type: 'clockPong',
          branchId: 0,
          seq: 3,
          clientSendMs: 1250,
          serverTick: expect.any(Number),
        });

        // Pause again -> stops metronome cleanly and drops pings
        await doInstance.webSocketMessage(
          hostServerWs,
          encodeClientPauseFrame(0, true).slice().buffer,
        );
        doInstance.clearSent(hostServerWs);
        fakeNowMs += 1000;
        await doInstance.webSocketMessage(hostServerWs, ping3.slice().buffer);
        expect(
          doInstance.getSent(hostServerWs).filter((f) => f[0] === WS_S2C_CLOCK_PONG),
        ).toHaveLength(0);

        // Zero alarms ever scheduled
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        hostRes.webSocket?.accept();
        hostRes.webSocket?.close();
        specRes.webSocket?.accept();
        specRes.webSocket?.close();
      }
    });
  });
});
