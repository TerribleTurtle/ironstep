import { describe, expect, it } from 'vitest';
import {
  CLOCK_PING_COOLDOWN_MS,
  RTC_SIGNAL_RATE_LIMIT_MAX,
} from './roomFrameDispatcher.ts';
import {
  LOCKSTEP_MATCH_ACTIVE,
  WS_ERR_BAD_FRAME,
  WS_ERR_UNAUTHORIZED,
  createLockstepProtocolCodec,
} from '../protocol/index.ts';
import { createCommandStreamCodec } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import { RoomFrameDispatcher } from './roomFrameDispatcher.ts';
import type { SocketAttachment } from './roomHelpers.ts';
import { RoomSnapshotUploadManager } from './roomSnapshotUploadManager.ts';

interface MiniCfg extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

const MINI_CMD_CODEC = createCommandStreamCodec<MiniCfg, BaseSimCommand>({
  validateCommand() {},
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    return {
      tick,
      seq: idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0,
      playerId: r.readByte(),
      kind: r.readByte(),
    };
  },
});

const MINI_PROTOCOL = createLockstepProtocolCodec<
  MiniCfg,
  BaseSimCommand,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  number,
  { readonly customTag: number }
>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: (c) => new Uint8Array([c.tickHz, c.playerCount]),
  decodeConfig: (b) => ({ tickHz: 20, playerCount: b[1] ?? 2 }),
  encodeCommandPacket: MINI_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: MINI_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: MINI_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: MINI_CMD_CODEC.decodeTickCommands,
  decodeCustomClientFrame: (opcode, bytes) =>
    opcode === 0x7a ? { customTag: bytes[1] ?? 0 } : null,
});

describe('RoomFrameDispatcher (ingress routing, rate limits, and custom frame context)', () => {
  it('enforces clock-ping cooldown, RTC signaling sliding-window quota, spectator blocks, and custom frame context', () => {
    type Peer = { readonly id: string };
    const peer1: Peer = { id: 'p1' };
    const peer2: Peer = { id: 'p2' };
    const specPeer: Peer = { id: 'spec' };

    const attachments = new Map<Peer, SocketAttachment>([
      [peer1, { slot: 1, playerUid: 'uid-1', role: 'host' }],
      [peer2, { slot: 2, playerUid: 'uid-2', role: 'guest' }],
      [specPeer, { slot: 0, playerUid: 'uid-spec', role: 'spectator' }],
    ]);

    let nowMs = 10_000;
    let paused = false;
    let continueEnabled = false;
    const matchStatus = 1;
    const sentText: { peer: Peer; text: string }[] = [];
    const sentBinary: { peer: Peer; bytes: Uint8Array }[] = [];
    const recordedQuota = { ws: 0 };

    const snapshotUploads = new RoomSnapshotUploadManager(4096);
    const dispatcher = new RoomFrameDispatcher<
      MiniCfg,
      BaseSimCommand,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      number,
      { readonly customTag: number },
      Peer
    >({
      adapter: {
        simVersion: '1.0.0',
        activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
        protocol: MINI_PROTOCOL,
        createDefaultConfig: () => ({ tickHz: 20, playerCount: 2 }),
        createRoomConfig: () => ({ tickHz: 20, playerCount: 2 }),
        getPlayerCount: (c) => c.playerCount,
        configsEqual: (a, b) => a.playerCount === b.playerCount,
        stampIngressCommand: (cmd) => cmd,
        inspectSnapshotHeader: () => ({
          seed: 1,
          tick: 0,
          config: { tickHz: 20, playerCount: 2 },
        }),
        encodeReplayCommandStream: () => new Uint8Array(0),
        handleCustomFrame: (frame, ctx) => {
          if (!ctx.requirePlayerRole('Custom requires player')) {
            return;
          }
          if (frame.customTag === 1) {
            ctx.enableEndedMatchContinueSync(ctx.attachment.slot);
          }
        },
      },
      snapshotUploads,
      isAcceptingMessages: () => true,
      recordWsQuota: () => {
        recordedQuota.ws += 1;
      },
      readPeerAttachment: (p) => attachments.get(p) ?? null,
      findOpenPeerBySlot: (slot) => (slot === 1 ? peer1 : slot === 2 ? peer2 : null),
      getDesignatedUploaderSlot: () => 1,
      getConnectedPlayerMask: () => 0b11,
      sendText: (peer, text) => sentText.push({ peer, text }),
      sendBinary: (peer, bytes) => sentBinary.push({ peer, bytes }),
      broadcastBinary: () => {},
      getRoomId: () => 'room-disp',
      getSeed: () => 77,
      getConfig: () => ({ tickHz: 20, playerCount: 2 }),
      getBranchId: () => 0,
      getCurrentTick: () => 15,
      isPaused: () => paused,
      getMatchStatus: () => matchStatus,
      isEndedMatchContinueEnabled: () => continueEnabled,
      hasActiveDesync: () => false,
      isInLobby: () => false,
      shouldRunMetronome: () => true,
      resolveRoomTickHz: () => 20,
      nowMs: () => nowMs,
      onEnableEndedMatchContinueSync: (_actorSlot) => {
        continueEnabled = true;
        paused = false;
      },
      onSetPausedStateSync: (next) => {
        paused = next;
      },
      onResetRoomMatchSync: () => {},
      onCommandsFrame: () => {},
      onHeartbeatFrame: () => {},
      onStagedSnapshotReady: () => ({ accepted: true }),
      onRecordPeerLinkActivity: () => {},
      onSyncMetronome: () => {},
      isDuplicateRewindVote: () => false,
      onProcessRewindVote: () => {},
      onProcessRewindCancel: () => {},
      onDismissSafeSpot: () => {},
      onLobbyReady: () => {},
      onLobbyConfig: () => {},
      onLobbyStart: () => {},
      onReturnToLobby: () => {},
    });

    // 1. Keepalive text ping -> pong
    dispatcher.handlePeerMessage(peer1, MINI_PROTOCOL.keepalivePing);
    expect(sentText).toEqual([{ peer: peer1, text: MINI_PROTOCOL.keepalivePong }]);

    // 2. Clock ping respects 250ms cooldown
    const ping1 = MINI_PROTOCOL.encodeClientClockPingFrame({
      branchId: 0,
      seq: 1,
      clientSendMs: 100,
    });
    const ping2 = MINI_PROTOCOL.encodeClientClockPingFrame({
      branchId: 0,
      seq: 2,
      clientSendMs: 150,
    });
    dispatcher.handlePeerMessage(peer1, ping1);
    dispatcher.handlePeerMessage(peer1, ping2);
    expect(sentBinary).toHaveLength(1);
    nowMs += CLOCK_PING_COOLDOWN_MS;
    dispatcher.handlePeerMessage(peer1, ping2);
    expect(sentBinary).toHaveLength(2);

    // 3. RTC signal rate-limited at RTC_SIGNAL_RATE_LIMIT_MAX (64 / 5s)
    sentBinary.length = 0;
    const rtcFrame = MINI_PROTOCOL.encodeClientRtcSignalFrame({
      branchId: 0,
      toSlot: 2,
      signalKind: 'ready',
      payload: new Uint8Array(0),
    });
    for (let i = 0; i < RTC_SIGNAL_RATE_LIMIT_MAX + 5; i += 1) {
      dispatcher.handlePeerMessage(peer1, rtcFrame);
    }
    expect(sentBinary.filter((s) => s.peer === peer2)).toHaveLength(
      RTC_SIGNAL_RATE_LIMIT_MAX,
    );

    // 4. Custom frame blocked for spectator with WS_ERR_UNAUTHORIZED, allowed for player
    sentBinary.length = 0;
    dispatcher.handlePeerMessage(specPeer, new Uint8Array([0x7a, 1]));
    expect(
      MINI_PROTOCOL.decodeServerWsFrame(sentBinary[0]!.bytes),
    ).toEqual({
      type: 'error',
      errorCode: WS_ERR_UNAUTHORIZED,
      message: 'Custom requires player',
    });
    expect(continueEnabled).toBe(false);

    dispatcher.handlePeerMessage(peer1, new Uint8Array([0x7a, 1]));
    expect(continueEnabled).toBe(true);

    // 5. Unknown custom opcode yields WS_ERR_BAD_FRAME
    sentBinary.length = 0;
    dispatcher.handlePeerMessage(peer1, new Uint8Array([0x7b]));
    expect(
      MINI_PROTOCOL.decodeServerWsFrame(sentBinary[0]!.bytes),
    ).toMatchObject({
      type: 'error',
      errorCode: WS_ERR_BAD_FRAME,
    });
  });
});
