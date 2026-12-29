import { describe, expect, it } from 'vitest';
import { Prng } from '../sim/prng.ts';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
} from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig, StateDigest } from '../sim/types.ts';
import { lz4MaxCompressedSize } from './lz4Block.ts';
import { sha256Bytes } from './sha256.ts';
import {
  DEFAULT_DIGEST_SLOT_LABELS,
  MAX_CONFIG_WIRE_BYTES,
  MAX_DISPLAY_NAME_BYTES,
  MAX_RTC_SIGNAL_BYTES,
  NET_TUNING,
  WS_C2S_CLOCK_PING,
  WS_C2S_COMMANDS,
  WS_C2S_DISMISS_SAFE_SPOT,
  WS_C2S_HEARTBEAT,
  WS_C2S_LOBBY_CONFIG,
  WS_C2S_LOBBY_READY,
  WS_C2S_LOBBY_START,
  WS_C2S_PAUSE,
  WS_C2S_RETURN_TO_LOBBY,
  WS_C2S_REWIND_CANCEL,
  WS_C2S_REWIND_VOTE,
  WS_C2S_RTC_SIGNAL,
  WS_C2S_SNAPSHOT_UPLOAD,
  WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
  WS_C2S_SNAPSHOT_UPLOAD_LZ4,
  WS_S2C_CLOCK_PONG,
  WS_S2C_DESYNC_ALERT,
  WS_S2C_ERROR,
  WS_S2C_HASH_CHECK,
  WS_S2C_LOBBY_CONFIG,
  WS_S2C_LOBBY_STATE,
  WS_S2C_PAUSE_STATE,
  WS_S2C_PEER_ROSTER,
  WS_S2C_PENDING_COMMANDS,
  WS_S2C_PLAYER_DIRECTORY,
  WS_S2C_REMOTE_BRANCH,
  WS_S2C_REWIND_PROPOSAL,
  WS_S2C_ROOM_RESET,
  WS_S2C_RTC_SIGNAL,
  WS_S2C_SAFE_SPOT,
  WS_S2C_SAFE_SPOT_DISMISSED,
  WS_S2C_TICK,
  WS_S2C_WELCOME,
} from './types.ts';
import type {
  RewindProposalReason,
  RoomPlayerProfile,
  RoomRole,
  RtcSignalKind,
} from './types.ts';
import {
  SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES,
  WS_SNAPSHOT_UPLOAD_HEADER_BYTES,
  WS_SNAPSHOT_UPLOAD_LZ4_HEADER_BYTES,
  materializeSingleFrameSnapshotUpload,
  peekClientSnapshotUpload,
  peekWsFrameOpcode,
} from './index.ts';
import {
  createWsFrameCodecs,
  encodeClientClockPingFrame,
  encodeClientDismissSafeSpotFrame,
  encodeClientHeartbeatFrame,
  encodeClientLobbyReadyFrame,
  encodeClientLobbyStartFrame,
  encodeClientPauseFrame,
  encodeClientReturnToLobbyFrame,
  encodeClientRewindCancelFrame,
  encodeClientRewindVoteFrame,
  encodeClientRtcSignalFrame,
  encodeClientSnapshotUploadChunkFrames,
  encodeClientSnapshotUploadFrame,
  encodeServerClockPongFrame,
  encodeServerErrorFrame,
  encodeServerHashCheckFrame,
  encodeServerLobbyStateFrame,
  encodeServerPauseStateFrame,
  encodeServerPeerRosterFrame,
  encodeServerPlayerDirectoryFrame,
  encodeServerRemoteBranchFrame,
  encodeServerRewindProposalFrame,
  encodeServerRtcSignalFrame,
  encodeServerSafeSpotDismissedFrame,
  encodeServerSafeSpotFrame,
} from './wsFrames.ts';

interface FuzzConfig extends BaseSimConfig {
  readonly tickHz: number;
  readonly playerCount: number;
  readonly modeTag: string;
}

interface FuzzCmd extends BaseSimCommand {
  readonly delta: number;
}

type FuzzSlotLabel = (typeof DEFAULT_DIGEST_SLOT_LABELS)[number];
type FuzzMatchStatus = 0 | 1 | 2;

const MAX_PLAYERS = 8;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function isFuzzMatchStatus(raw: number): raw is FuzzMatchStatus {
  return raw === 0 || raw === 1 || raw === 2;
}

function encodeFuzzConfig(cfg: FuzzConfig): Uint8Array {
  const tagBytes = UTF8_ENCODER.encode(cfg.modeTag);
  const w = new BinaryWriter(5 + tagBytes.byteLength);
  w.writeU16LE(cfg.tickHz);
  w.writeByte(cfg.playerCount);
  w.writeU16LE(tagBytes.byteLength);
  w.writeBytes(tagBytes);
  return w.toUint8Array();
}

function decodeFuzzConfig(bytes: Uint8Array): FuzzConfig {
  const r = new BinaryReader(bytes);
  const tickHz = r.readU16LE();
  const playerCount = r.readByte();
  const tagLen = r.readU16LE();
  if (tagLen > r.remaining()) {
    throw new RangeError(`Truncated FuzzConfig modeTag (${tagLen} > ${r.remaining()})`);
  }
  const modeTag = UTF8_DECODER.decode(r.readBytes(tagLen));
  if (r.remaining() !== 0) {
    throw new RangeError(`Trailing bytes in FuzzConfig: ${r.remaining()}`);
  }
  return { tickHz, playerCount, modeTag };
}

const FUZZ_CMD_CODEC = createCommandStreamCodec<FuzzConfig, FuzzCmd>({
  minCommandWireBytes: 4,
  validateCommand(cmd, cfg) {
    const maxP = cfg?.playerCount ?? MAX_PLAYERS;
    if (!Number.isInteger(cmd.playerId) || cmd.playerId < 1 || cmd.playerId > maxP) {
      throw new RangeError(`Invalid playerId ${cmd.playerId}`);
    }
    if (!Number.isInteger(cmd.kind) || cmd.kind < 0 || cmd.kind > 255) {
      throw new RangeError(`Invalid kind ${cmd.kind}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeByte(cmd.kind);
    w.writeByte(cmd.playerId);
    w.writeVarintU32(seqDelta);
    w.writeZigZagI32(cmd.delta);
  },
  readCommand(r, tick, prevSeq, _prevPlayerId, idx) {
    const kind = r.readByte();
    const playerId = r.readByte();
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const delta = r.readZigZagI32();
    return { tick, seq, playerId, kind, delta };
  },
});

const WS_CODECS = createWsFrameCodecs<
  FuzzConfig,
  FuzzCmd,
  FuzzSlotLabel,
  FuzzMatchStatus
>({
  maxPlayers: MAX_PLAYERS,
  digestSlotLabels: DEFAULT_DIGEST_SLOT_LABELS,
  isValidMatchStatus: isFuzzMatchStatus,
  encodeConfig: encodeFuzzConfig,
  decodeConfig: decodeFuzzConfig,
  encodeCommandPacket: FUZZ_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: FUZZ_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: FUZZ_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: FUZZ_CMD_CODEC.decodeTickCommands,
});

const ROLES: readonly RoomRole[] = ['host', 'guest', 'spectator'];
const SIGNAL_KINDS: readonly RtcSignalKind[] = ['ready', 'offer', 'answer', 'ice', 'bye'];
const REWIND_REASONS: readonly (RewindProposalReason | undefined)[] = [
  undefined,
  'manual',
  'safe_spot',
  'desync',
];
const PAUSE_CHOICES: readonly (boolean | undefined)[] = [undefined, false, true];
const SUBSYSTEMS: readonly (FuzzSlotLabel | 'root')[] = [
  'slot0',
  'slot1',
  'slot2',
  'slot3',
  'slot4',
  'root',
];

function randomAscii(rng: Prng, minLen: number, maxLen: number): string {
  const len = rng.nextRange(minLen, maxLen);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(rng.nextRange(0x21, 0x7e));
  }
  return out;
}

function randomBytes(rng: Prng, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = rng.nextInt(256);
  }
  return out;
}

function randomCompressibleBytes(rng: Prng, len: number): Uint8Array {
  const out = new Uint8Array(len);
  const pattern = randomBytes(rng, 16);
  for (let i = 0; i < len; i++) {
    out[i] = i % 64 === 0 ? rng.nextInt(256) : (pattern[i % pattern.length] ?? 0);
  }
  return out;
}

function randomConfig(rng: Prng): FuzzConfig {
  const tickChoices = [20, 30, 60] as const;
  return {
    tickHz: tickChoices[rng.nextInt(tickChoices.length)] ?? 20,
    playerCount: rng.nextRange(1, MAX_PLAYERS),
    modeTag: randomAscii(rng, 1, 24),
  };
}

function randomCommands(
  rng: Prng,
  tick: number,
  maxPlayers: number,
  count: number,
): FuzzCmd[] {
  const cmds: FuzzCmd[] = [];
  let seq = rng.nextInt(8);
  for (let i = 0; i < count; i++) {
    seq = (seq + rng.nextRange(1, 5)) >>> 0;
    cmds.push({
      tick,
      seq,
      playerId: rng.nextRange(1, maxPlayers),
      kind: rng.nextInt(256),
      delta: rng.nextRange(-50_000, 50_000),
    });
  }
  return cmds;
}

function randomDigest(rng: Prng): StateDigest {
  return {
    root: rng.nextU32(),
    slots: [
      rng.nextU32(),
      rng.nextU32(),
      rng.nextU32(),
      rng.nextU32(),
      rng.nextU32(),
    ],
  };
}

function randomPlayers(rng: Prng, count: number): RoomPlayerProfile[] {
  const players: RoomPlayerProfile[] = [];
  for (let i = 0; i < count; i++) {
    players.push({
      slot: i + 1,
      role: i === 0 ? 'host' : 'guest',
      connected: rng.nextInt(2) === 1,
      displayName: `P${i + 1}-${randomAscii(rng, 2, 10)}`,
    });
  }
  return players;
}

function isCodecValidationError(err: unknown): boolean {
  if (err instanceof RangeError) {
    return !/Offset is outside the bounds/i.test(err.message);
  }
  if (err instanceof TypeError) {
    return /utf-8|encoded data/i.test(err.message);
  }
  return false;
}

describe('wsFrames seeded codec property & fuzzing suite', () => {
  it('round-trips all 15 C2S frame types across seeded trials', () => {
    const rng = new Prng(0x5753_c250);

    for (let trial = 0; trial < 20; trial++) {
      const cfg = randomConfig(rng);
      const branchId = rng.nextU32();
      const tick = rng.nextU32();

      // 1. WS_C2S_COMMANDS
      const cmds = randomCommands(rng, tick, cfg.playerCount, rng.nextRange(0, 6));
      const cmdFrame = WS_CODECS.encodeClientCommandsFrame({ branchId, tick, commands: cmds }, cfg);
      expect(cmdFrame[0]).toBe(WS_C2S_COMMANDS);
      expect(WS_CODECS.decodeClientWsFrame(cmdFrame, cfg)).toEqual({
        type: 'commands',
        packet: { branchId, tick, commands: cmds },
      });

      // 2. WS_C2S_HEARTBEAT (with & without snapshotSha256)
      const statusPool = [0, 1, 2] as const;
      const matchStatus: FuzzMatchStatus = statusPool[rng.nextInt(statusPool.length)] ?? 0;
      const hashes = randomDigest(rng);
      const withSha = trial % 2 === 1;
      const sha = withSha ? sha256Bytes(randomBytes(rng, 32)) : undefined;
      const hbFrame = encodeClientHeartbeatFrame(
        {
          branchId,
          tick,
          matchStatus,
          hashes,
          ...(sha !== undefined ? { snapshotSha256: sha } : {}),
        },
        isFuzzMatchStatus,
      );
      expect(hbFrame[0]).toBe(WS_C2S_HEARTBEAT);
      expect(hbFrame.byteLength).toBe(withSha ? 66 : 34);
      expect(WS_CODECS.decodeClientWsFrame(hbFrame, cfg)).toEqual({
        type: 'heartbeat',
        branchId,
        tick,
        matchStatus,
        hashes,
        ...(sha !== undefined ? { snapshotSha256: sha } : {}),
      });

      // 3. WS_C2S_SNAPSHOT_UPLOAD (raw)
      const rawBlob = randomBytes(rng, rng.nextRange(1, 256));
      const rootHash = rng.nextU32();
      const rawSnapFrame = encodeClientSnapshotUploadFrame({
        branchId,
        tick,
        rootHash,
        stateBlob: rawBlob,
      });
      expect(rawSnapFrame[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD);
      expect(WS_CODECS.decodeClientWsFrame(rawSnapFrame, cfg)).toEqual({
        type: 'snapshotUpload',
        branchId,
        tick,
        rootHash,
        stateBlob: rawBlob,
      });

      // 4. WS_C2S_SNAPSHOT_UPLOAD_LZ4 (compressible -> 0x09, incompressible -> 0x03 fallback)
      const compressibleBlob = randomCompressibleBytes(rng, rng.nextRange(128, 1024));
      const lz4SnapFrame = encodeClientSnapshotUploadFrame(
        { branchId, tick, rootHash, stateBlob: compressibleBlob },
        { compression: 'lz4' },
      );
      expect(lz4SnapFrame[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD_LZ4);
      expect(WS_CODECS.decodeClientWsFrame(lz4SnapFrame, cfg)).toEqual({
        type: 'snapshotUpload',
        branchId,
        tick,
        rootHash,
        stateBlob: compressibleBlob,
      });

      const tinyIncompressible = randomBytes(rng, 4);
      const lz4FallbackFrame = encodeClientSnapshotUploadFrame(
        { branchId, tick, rootHash, stateBlob: tinyIncompressible },
        { compression: 'lz4' },
      );
      expect(lz4FallbackFrame[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD);
      expect(WS_CODECS.decodeClientWsFrame(lz4FallbackFrame, cfg)).toEqual({
        type: 'snapshotUpload',
        branchId,
        tick,
        rootHash,
        stateBlob: tinyIncompressible,
      });

      // 5. WS_C2S_SNAPSHOT_UPLOAD_CHUNK (raw and lz4 multi-chunk)
      const chunkPayload = randomCompressibleBytes(rng, rng.nextRange(2200, 3500));
      for (const compression of ['none', 'lz4'] as const) {
        const chunkFrames = encodeClientSnapshotUploadChunkFrames(
          { branchId, tick, rootHash, stateBlob: chunkPayload },
          { compression, chunkBytes: 1024 },
        );
        expect(chunkFrames.length).toBeGreaterThanOrEqual(1);
        const reassembled: Uint8Array[] = [];
        let totalWireBytes = 0;
        let resolvedCompression: 'none' | 'lz4' = 'none';
        for (let idx = 0; idx < chunkFrames.length; idx++) {
          const cf = chunkFrames[idx];
          expect(cf).toBeDefined();
          if (cf === undefined) continue;
          expect(cf[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD_CHUNK);
          const decoded = WS_CODECS.decodeClientWsFrame(cf, cfg);
          expect(decoded.type).toBe('snapshotUploadChunk');
          if (decoded.type === 'snapshotUploadChunk') {
            expect(decoded.branchId).toBe(branchId);
            expect(decoded.tick).toBe(tick);
            expect(decoded.rootHash).toBe(rootHash);
            expect(decoded.totalRawBytes).toBe(chunkPayload.byteLength);
            expect(decoded.chunkIndex).toBe(idx);
            expect(decoded.chunkCount).toBe(chunkFrames.length);
            totalWireBytes = decoded.totalWireBytes;
            resolvedCompression = decoded.compression;
            reassembled.push(decoded.chunkData);
          }
        }
        expect(
          reassembled.reduce((acc, part) => acc + part.byteLength, 0),
        ).toBe(totalWireBytes);
        if (compression === 'none') {
          expect(resolvedCompression).toBe('none');
          expect(totalWireBytes).toBe(chunkPayload.byteLength);
        } else {
          expect(resolvedCompression).toBe('lz4');
          expect(totalWireBytes).toBeLessThan(chunkPayload.byteLength);
        }
      }

      // 6. WS_C2S_PAUSE
      const paused = rng.nextInt(2) === 1;
      const pauseFrame = encodeClientPauseFrame(branchId, paused);
      expect(pauseFrame[0]).toBe(WS_C2S_PAUSE);
      expect(WS_CODECS.decodeClientWsFrame(pauseFrame, cfg)).toEqual({
        type: 'pause',
        branchId,
        paused,
      });

      // 7. WS_C2S_REWIND_VOTE
      const pauseChoice = PAUSE_CHOICES[trial % PAUSE_CHOICES.length];
      const reasonChoice = REWIND_REASONS[trial % REWIND_REASONS.length];
      const rewindVoteFrame = encodeClientRewindVoteFrame(
        branchId,
        tick,
        pauseChoice,
        reasonChoice,
      );
      expect(rewindVoteFrame[0]).toBe(WS_C2S_REWIND_VOTE);
      expect(WS_CODECS.decodeClientWsFrame(rewindVoteFrame, cfg)).toEqual({
        type: 'rewindVote',
        branchId,
        targetTick: tick,
        ...(pauseChoice !== undefined ? { pause: pauseChoice } : {}),
        ...(reasonChoice !== undefined ? { reason: reasonChoice } : {}),
      });

      // 8. WS_C2S_REWIND_CANCEL
      const rewindCancelFrame = encodeClientRewindCancelFrame(branchId);
      expect(rewindCancelFrame[0]).toBe(WS_C2S_REWIND_CANCEL);
      expect(WS_CODECS.decodeClientWsFrame(rewindCancelFrame, cfg)).toEqual({
        type: 'rewindCancel',
        branchId,
      });

      // 9. WS_C2S_DISMISS_SAFE_SPOT
      const safeSpotId = rng.nextU32();
      const dismissFrame = encodeClientDismissSafeSpotFrame(branchId, safeSpotId);
      expect(dismissFrame[0]).toBe(WS_C2S_DISMISS_SAFE_SPOT);
      expect(WS_CODECS.decodeClientWsFrame(dismissFrame, cfg)).toEqual({
        type: 'dismissSafeSpot',
        branchId,
        safeSpotId,
      });

      // 10. WS_C2S_LOBBY_READY
      const ready = rng.nextInt(2) === 1;
      const readyFrame = encodeClientLobbyReadyFrame(branchId, ready);
      expect(readyFrame[0]).toBe(WS_C2S_LOBBY_READY);
      expect(WS_CODECS.decodeClientWsFrame(readyFrame, cfg)).toEqual({
        type: 'lobbyReady',
        branchId,
        ready,
      });

      // 11. WS_C2S_LOBBY_CONFIG
      const seed = rng.nextU32();
      const lobbyCfgFrame = WS_CODECS.encodeClientLobbyConfigFrame({
        branchId,
        seed,
        config: cfg,
      });
      expect(lobbyCfgFrame[0]).toBe(WS_C2S_LOBBY_CONFIG);
      expect(WS_CODECS.decodeClientWsFrame(lobbyCfgFrame, cfg)).toEqual({
        type: 'lobbyConfig',
        branchId,
        seed,
        config: cfg,
      });

      // 12. WS_C2S_LOBBY_START
      const startFrame = encodeClientLobbyStartFrame(branchId);
      expect(startFrame[0]).toBe(WS_C2S_LOBBY_START);
      expect(WS_CODECS.decodeClientWsFrame(startFrame, cfg)).toEqual({
        type: 'lobbyStart',
        branchId,
      });

      // 13. WS_C2S_RETURN_TO_LOBBY
      const returnFrame = encodeClientReturnToLobbyFrame(branchId);
      expect(returnFrame[0]).toBe(WS_C2S_RETURN_TO_LOBBY);
      expect(WS_CODECS.decodeClientWsFrame(returnFrame, cfg)).toEqual({
        type: 'returnToLobby',
        branchId,
      });

      // 14. WS_C2S_CLOCK_PING
      const seq = rng.nextU32();
      const clientSendMs = rng.nextU32();
      const pingFrame = encodeClientClockPingFrame({ branchId, seq, clientSendMs });
      expect(pingFrame[0]).toBe(WS_C2S_CLOCK_PING);
      expect(WS_CODECS.decodeClientWsFrame(pingFrame, cfg)).toEqual({
        type: 'clockPing',
        branchId,
        seq,
        clientSendMs,
      });

      // 15. WS_C2S_RTC_SIGNAL
      const toSlot = rng.nextRange(1, MAX_PLAYERS);
      const signalKind = SIGNAL_KINDS[trial % SIGNAL_KINDS.length] ?? 'ready';
      const signalPayload = randomBytes(rng, rng.nextRange(0, 64));
      const rtcFrame = encodeClientRtcSignalFrame(
        { branchId, toSlot, signalKind, payload: signalPayload },
        MAX_PLAYERS,
      );
      expect(rtcFrame[0]).toBe(WS_C2S_RTC_SIGNAL);
      expect(WS_CODECS.decodeClientWsFrame(rtcFrame, cfg)).toEqual({
        type: 'rtcSignal',
        branchId,
        toSlot,
        signalKind,
        payload: signalPayload,
      });
    }
  });

  it('round-trips all 18 S2C frame types across seeded trials', () => {
    const rng = new Prng(0x5753_52c0);

    for (let trial = 0; trial < 20; trial++) {
      const cfg = randomConfig(rng);
      const branchId = rng.nextU32();
      const tick = rng.nextU32();
      const seed = rng.nextU32();
      const statusPool = [0, 1, 2] as const;
      const matchStatus: FuzzMatchStatus = statusPool[rng.nextInt(statusPool.length)] ?? 0;

      // 1. WS_S2C_TICK
      const cmds = randomCommands(rng, tick, cfg.playerCount, rng.nextRange(0, 5));
      const { frame: tickFrame } = WS_CODECS.encodeServerTickFrame(
        branchId,
        tick,
        cmds,
        cfg,
      );
      expect(tickFrame[0]).toBe(WS_S2C_TICK);
      expect(WS_CODECS.decodeServerWsFrame(tickFrame, cfg)).toEqual({
        type: 'tick',
        branchId,
        tick,
        commands: cmds,
      });

      // 2. WS_S2C_WELCOME
      const role = ROLES[trial % ROLES.length] ?? 'host';
      const slot = role === 'spectator' ? 0 : rng.nextRange(1, MAX_PLAYERS);
      const paused = rng.nextInt(2) === 1;
      const pausedBySlot = trial % 2 === 0 ? 0 : rng.nextRange(1, MAX_PLAYERS);
      const connectedMask = rng.nextInt(256);
      const uploaderSlot = rng.nextRange(0, MAX_PLAYERS);
      const welcomeFrame = WS_CODECS.encodeServerWelcomeFrame({
        slot,
        role,
        paused,
        ...(pausedBySlot > 0 ? { pausedBySlot } : {}),
        matchStatus,
        connectedMask,
        uploaderSlot,
        seed,
        branchId,
        currentTick: tick,
        config: cfg,
      });
      expect(welcomeFrame[0]).toBe(WS_S2C_WELCOME);
      expect(WS_CODECS.decodeServerWsFrame(welcomeFrame, cfg)).toEqual({
        type: 'welcome',
        slot,
        role,
        paused,
        ...(pausedBySlot > 0 ? { pausedBySlot } : {}),
        matchStatus,
        connectedMask,
        uploaderSlot,
        seed,
        branchId,
        currentTick: tick,
        config: cfg,
      });

      // 3. WS_S2C_PAUSE_STATE
      const actorSlot = rng.nextRange(0, MAX_PLAYERS);
      const pauseStateFrame = encodeServerPauseStateFrame(
        {
          paused,
          matchStatus,
          actorSlot,
          branchId,
          currentTick: tick,
        },
        isFuzzMatchStatus,
      );
      expect(pauseStateFrame[0]).toBe(WS_S2C_PAUSE_STATE);
      expect(WS_CODECS.decodeServerWsFrame(pauseStateFrame, cfg)).toEqual({
        type: 'pauseState',
        paused,
        matchStatus,
        actorSlot,
        branchId,
        currentTick: tick,
      });

      // 4. WS_S2C_REWIND_PROPOSAL
      const proposerSlot = rng.nextRange(1, MAX_PLAYERS);
      const votesRequired = rng.nextRange(1, MAX_PLAYERS);
      const votedMask = rng.nextInt(256);
      const declinedMask = trial % 2 === 0 ? 0 : rng.nextRange(1, 255);
      const pauseChoice = PAUSE_CHOICES[trial % PAUSE_CHOICES.length];
      const reasonChoice = REWIND_REASONS[trial % REWIND_REASONS.length];
      const cancelled = trial % 3 === 0;
      const rewindPropFrame = encodeServerRewindProposalFrame({
        proposerSlot,
        votesRequired,
        votedMask,
        ...(declinedMask !== 0 ? { declinedMask } : {}),
        ...(pauseChoice !== undefined ? { pause: pauseChoice } : {}),
        ...(reasonChoice !== undefined ? { reason: reasonChoice } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        branchId,
        targetTick: tick,
      });
      expect(rewindPropFrame[0]).toBe(WS_S2C_REWIND_PROPOSAL);
      expect(rewindPropFrame.byteLength).toBe(declinedMask !== 0 ? 14 : 13);
      expect(WS_CODECS.decodeServerWsFrame(rewindPropFrame, cfg)).toEqual({
        type: 'rewindProposal',
        proposerSlot,
        votesRequired,
        votedMask,
        ...(declinedMask !== 0 ? { declinedMask } : {}),
        ...(pauseChoice !== undefined ? { pause: pauseChoice } : {}),
        ...(reasonChoice !== undefined ? { reason: reasonChoice } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        branchId,
        targetTick: tick,
      });

      // 5. WS_S2C_REMOTE_BRANCH
      const remoteBranchFrame = encodeServerRemoteBranchFrame({
        paused,
        actorSlot,
        branchId,
        targetTick: tick,
      });
      expect(remoteBranchFrame[0]).toBe(WS_S2C_REMOTE_BRANCH);
      expect(WS_CODECS.decodeServerWsFrame(remoteBranchFrame, cfg)).toEqual({
        type: 'remoteBranch',
        paused,
        actorSlot,
        branchId,
        targetTick: tick,
      });

      // 6. WS_S2C_PEER_ROSTER
      const peerRosterFrame = encodeServerPeerRosterFrame({
        connectedMask,
        uploaderSlot,
        playerCount: cfg.playerCount,
        branchId,
        currentTick: tick,
      });
      expect(peerRosterFrame[0]).toBe(WS_S2C_PEER_ROSTER);
      expect(WS_CODECS.decodeServerWsFrame(peerRosterFrame, cfg)).toEqual({
        type: 'peerRoster',
        connectedMask,
        uploaderSlot,
        playerCount: cfg.playerCount,
        branchId,
        currentTick: tick,
      });

      // 7. WS_S2C_SAFE_SPOT
      const safeSpotId = rng.nextU32();
      const disconnectedSlot = rng.nextRange(1, MAX_PLAYERS);
      const safeSpotFrame = encodeServerSafeSpotFrame({
        disconnectedSlot,
        safeSpotId,
        branchId,
        tick,
      });
      expect(safeSpotFrame[0]).toBe(WS_S2C_SAFE_SPOT);
      expect(WS_CODECS.decodeServerWsFrame(safeSpotFrame, cfg)).toEqual({
        type: 'safeSpot',
        disconnectedSlot,
        safeSpotId,
        branchId,
        tick,
      });

      // 8. WS_S2C_DESYNC_ALERT
      const subsystem = SUBSYSTEMS[trial % SUBSYSTEMS.length] ?? 'root';
      const slotA = rng.nextRange(1, MAX_PLAYERS);
      const slotB = rng.nextRange(1, MAX_PLAYERS);
      const hashA = rng.nextU32();
      const hashB = rng.nextU32();
      const desyncFrame = WS_CODECS.encodeServerDesyncAlertFrame({
        slotA,
        slotB,
        subsystem,
        branchId,
        tick,
        hashA,
        hashB,
      });
      expect(desyncFrame[0]).toBe(WS_S2C_DESYNC_ALERT);
      expect(WS_CODECS.decodeServerWsFrame(desyncFrame, cfg)).toEqual({
        type: 'desyncAlert',
        slotA,
        slotB,
        subsystem,
        branchId,
        tick,
        hashA,
        hashB,
      });

      // 9. WS_S2C_ERROR
      const errorCode = rng.nextInt(256);
      const message = randomAscii(rng, 0, 80);
      const errorFrame = encodeServerErrorFrame(errorCode, message);
      expect(errorFrame[0]).toBe(WS_S2C_ERROR);
      expect(WS_CODECS.decodeServerWsFrame(errorFrame, cfg)).toEqual({
        type: 'error',
        errorCode,
        message,
      });

      // 10. WS_S2C_HASH_CHECK
      const hashCheckFrame = encodeServerHashCheckFrame(branchId, tick);
      expect(hashCheckFrame[0]).toBe(WS_S2C_HASH_CHECK);
      expect(WS_CODECS.decodeServerWsFrame(hashCheckFrame, cfg)).toEqual({
        type: 'hashCheck',
        branchId,
        tick,
      });

      // 11. WS_S2C_PLAYER_DIRECTORY
      const players = randomPlayers(rng, rng.nextRange(0, cfg.playerCount));
      const spectatorCount = rng.nextInt(256);
      const dirFrame = encodeServerPlayerDirectoryFrame(
        {
          branchId,
          playerCount: cfg.playerCount,
          spectatorCount,
          players,
        },
        MAX_PLAYERS,
      );
      expect(dirFrame[0]).toBe(WS_S2C_PLAYER_DIRECTORY);
      expect(WS_CODECS.decodeServerWsFrame(dirFrame, cfg)).toEqual({
        type: 'playerDirectory',
        branchId,
        playerCount: cfg.playerCount,
        spectatorCount,
        players,
      });

      // 12. WS_S2C_PENDING_COMMANDS
      const pendingFrame = WS_CODECS.encodeServerPendingCommandsFrame(
        { branchId, tick, commands: cmds },
        cfg,
      );
      expect(pendingFrame[0]).toBe(WS_S2C_PENDING_COMMANDS);
      expect(WS_CODECS.decodeServerWsFrame(pendingFrame, cfg)).toEqual({
        type: 'pendingCommands',
        branchId,
        tick,
        commands: cmds,
      });

      // 13. WS_S2C_SAFE_SPOT_DISMISSED
      const dismissedFrame = encodeServerSafeSpotDismissedFrame({
        branchId,
        safeSpotId,
      });
      expect(dismissedFrame[0]).toBe(WS_S2C_SAFE_SPOT_DISMISSED);
      expect(WS_CODECS.decodeServerWsFrame(dismissedFrame, cfg)).toEqual({
        type: 'safeSpotDismissed',
        branchId,
        safeSpotId,
      });

      // 14. WS_S2C_ROOM_RESET
      const resetFrame = WS_CODECS.encodeServerRoomResetFrame({
        actorSlot,
        paused,
        seed,
        branchId,
        config: cfg,
      });
      expect(resetFrame[0]).toBe(WS_S2C_ROOM_RESET);
      expect(WS_CODECS.decodeServerWsFrame(resetFrame, cfg)).toEqual({
        type: 'roomReset',
        actorSlot,
        paused,
        seed,
        branchId,
        config: cfg,
      });

      // 15. WS_S2C_LOBBY_STATE
      const inLobby = rng.nextInt(2) === 1;
      const readyMask = rng.nextInt(256);
      const countdownMs = rng.nextU32();
      const lobbyStateFrame = encodeServerLobbyStateFrame({
        branchId,
        inLobby,
        readyMask,
        countdownMs,
      });
      expect(lobbyStateFrame[0]).toBe(WS_S2C_LOBBY_STATE);
      expect(WS_CODECS.decodeServerWsFrame(lobbyStateFrame, cfg)).toEqual({
        type: 'lobbyState',
        branchId,
        inLobby,
        readyMask,
        countdownMs,
      });

      // 16. WS_S2C_LOBBY_CONFIG
      const s2cLobbyCfg = WS_CODECS.encodeServerLobbyConfigFrame({
        actorSlot,
        branchId,
        seed,
        config: cfg,
      });
      expect(s2cLobbyCfg[0]).toBe(WS_S2C_LOBBY_CONFIG);
      expect(WS_CODECS.decodeServerWsFrame(s2cLobbyCfg, cfg)).toEqual({
        type: 'lobbyConfig',
        actorSlot,
        branchId,
        seed,
        config: cfg,
      });

      // 17. WS_S2C_CLOCK_PONG
      const seq = rng.nextU32();
      const clientSendMs = rng.nextU32();
      const pongFrame = encodeServerClockPongFrame({
        branchId,
        seq,
        clientSendMs,
        serverTick: tick,
      });
      expect(pongFrame[0]).toBe(WS_S2C_CLOCK_PONG);
      expect(WS_CODECS.decodeServerWsFrame(pongFrame, cfg)).toEqual({
        type: 'clockPong',
        branchId,
        seq,
        clientSendMs,
        serverTick: tick,
      });

      // 18. WS_S2C_RTC_SIGNAL
      const fromSlot = rng.nextRange(1, MAX_PLAYERS);
      const signalKind = SIGNAL_KINDS[trial % SIGNAL_KINDS.length] ?? 'ice';
      const signalPayload = randomBytes(rng, rng.nextRange(0, 64));
      const s2cRtcFrame = encodeServerRtcSignalFrame(
        { branchId, fromSlot, signalKind, payload: signalPayload },
        MAX_PLAYERS,
      );
      expect(s2cRtcFrame[0]).toBe(WS_S2C_RTC_SIGNAL);
      expect(WS_CODECS.decodeServerWsFrame(s2cRtcFrame, cfg)).toEqual({
        type: 'rtcSignal',
        branchId,
        fromSlot,
        signalKind,
        payload: signalPayload,
      });
    }
  });

  it('rejects every truncated prefix 0..len-1 across all C2S and S2C opcodes without OOB crashes', () => {
    const rng = new Prng(0x5753_7472);
    const cfg: FuzzConfig = { tickHz: 30, playerCount: 4, modeTag: 'arena-trunc' };
    const cmds = randomCommands(rng, 12, 4, 2);
    const hashes = randomDigest(rng);
    const sha = sha256Bytes(new Uint8Array([1, 2, 3, 4]));
    const players = randomPlayers(rng, 3);
    const lz4Blob = randomCompressibleBytes(rng, 256);
    const chunkFrames = encodeClientSnapshotUploadChunkFrames(
      { branchId: 1, tick: 12, rootHash: 0xabcdef01, stateBlob: randomCompressibleBytes(rng, 1200) },
      { compression: 'none', chunkBytes: 1024 },
    );

    const c2sSamples: readonly {
      readonly label: string;
      readonly bytes: Uint8Array;
      /** Lengths strictly below `bytes.byteLength` that are intentionally valid shorter frames. */
      readonly validShorterLengths?: (len: number) => boolean;
    }[] = [
      {
        label: 'c2s.commands',
        bytes: WS_CODECS.encodeClientCommandsFrame({ branchId: 1, tick: 12, commands: cmds }, cfg),
      },
      {
        label: 'c2s.heartbeat.plain',
        bytes: encodeClientHeartbeatFrame(
          { branchId: 1, tick: 12, matchStatus: 0, hashes },
          isFuzzMatchStatus,
        ),
      },
      {
        label: 'c2s.heartbeat.sha256',
        bytes: encodeClientHeartbeatFrame(
          { branchId: 1, tick: 12, matchStatus: 0, hashes, snapshotSha256: sha },
          isFuzzMatchStatus,
        ),
        validShorterLengths: (len) => len === 34,
      },
      {
        label: 'c2s.snapshotUpload.raw',
        bytes: encodeClientSnapshotUploadFrame({
          branchId: 1,
          tick: 12,
          rootHash: 0x12345678,
          stateBlob: randomBytes(rng, 24),
        }),
        validShorterLengths: (len) => len >= 14,
      },
      {
        label: 'c2s.snapshotUpload.lz4',
        bytes: encodeClientSnapshotUploadFrame(
          { branchId: 1, tick: 12, rootHash: 0x12345678, stateBlob: lz4Blob },
          { compression: 'lz4' },
        ),
      },
      {
        label: 'c2s.snapshotUploadChunk',
        bytes: chunkFrames[0] ?? new Uint8Array(0),
        validShorterLengths: (len) => len > SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES,
      },
      { label: 'c2s.pause', bytes: encodeClientPauseFrame(1, true) },
      { label: 'c2s.rewindVote', bytes: encodeClientRewindVoteFrame(1, 12, true, 'desync') },
      { label: 'c2s.rewindCancel', bytes: encodeClientRewindCancelFrame(1) },
      { label: 'c2s.dismissSafeSpot', bytes: encodeClientDismissSafeSpotFrame(1, 9) },
      { label: 'c2s.lobbyReady', bytes: encodeClientLobbyReadyFrame(1, true) },
      {
        label: 'c2s.lobbyConfig',
        bytes: WS_CODECS.encodeClientLobbyConfigFrame({ branchId: 1, seed: 42, config: cfg }),
      },
      { label: 'c2s.lobbyStart', bytes: encodeClientLobbyStartFrame(1) },
      { label: 'c2s.returnToLobby', bytes: encodeClientReturnToLobbyFrame(1) },
      {
        label: 'c2s.clockPing',
        bytes: encodeClientClockPingFrame({ branchId: 1, seq: 3, clientSendMs: 500 }),
      },
      {
        label: 'c2s.rtcSignal',
        bytes: encodeClientRtcSignalFrame(
          { branchId: 1, toSlot: 2, signalKind: 'offer', payload: randomBytes(rng, 16) },
          MAX_PLAYERS,
        ),
      },
    ];

    for (const sample of c2sSamples) {
      expect(sample.bytes.byteLength, sample.label).toBeGreaterThan(0);
      for (let len = 0; len < sample.bytes.byteLength; len++) {
        const prefix = sample.bytes.subarray(0, len);
        if (sample.validShorterLengths?.(len) === true) {
          const decoded = WS_CODECS.decodeClientWsFrame(prefix, cfg);
          expect(decoded.type, `${sample.label} valid prefix len=${len}`).toBeTypeOf('string');
        } else {
          let thrown: unknown = null;
          try {
            WS_CODECS.decodeClientWsFrame(prefix, cfg);
          } catch (err: unknown) {
            thrown = err;
          }
          expect(
            isCodecValidationError(thrown),
            `${sample.label} prefix len=${len} threw unexpected: ${String(thrown)}`,
          ).toBe(true);
        }
      }
    }

    const s2cSamples: readonly {
      readonly label: string;
      readonly bytes: Uint8Array;
      readonly validShorterLengths?: (len: number) => boolean;
    }[] = [
      {
        label: 's2c.tick',
        bytes: WS_CODECS.encodeServerTickFrame(1, 12, cmds, cfg).frame,
      },
      {
        label: 's2c.welcome',
        bytes: WS_CODECS.encodeServerWelcomeFrame({
          slot: 1,
          role: 'host',
          paused: true,
          pausedBySlot: 1,
          matchStatus: 0,
          connectedMask: 0x0f,
          uploaderSlot: 1,
          seed: 77,
          branchId: 1,
          currentTick: 12,
          config: cfg,
        }),
      },
      {
        label: 's2c.pauseState',
        bytes: encodeServerPauseStateFrame(
          { paused: true, matchStatus: 0, actorSlot: 1, branchId: 1, currentTick: 12 },
          isFuzzMatchStatus,
        ),
      },
      {
        label: 's2c.rewindProposal.noDeclined',
        bytes: encodeServerRewindProposalFrame({
          proposerSlot: 1,
          votesRequired: 2,
          votedMask: 1,
          branchId: 1,
          targetTick: 8,
        }),
      },
      {
        label: 's2c.rewindProposal.withDeclined',
        bytes: encodeServerRewindProposalFrame({
          proposerSlot: 1,
          votesRequired: 2,
          votedMask: 1,
          declinedMask: 2,
          pause: true,
          reason: 'safe_spot',
          branchId: 1,
          targetTick: 8,
        }),
      },
      {
        label: 's2c.remoteBranch',
        bytes: encodeServerRemoteBranchFrame({
          paused: false,
          actorSlot: 1,
          branchId: 2,
          targetTick: 8,
        }),
      },
      {
        label: 's2c.peerRoster',
        bytes: encodeServerPeerRosterFrame({
          connectedMask: 3,
          uploaderSlot: 1,
          playerCount: 4,
          branchId: 1,
          currentTick: 12,
        }),
      },
      {
        label: 's2c.safeSpot',
        bytes: encodeServerSafeSpotFrame({
          disconnectedSlot: 2,
          safeSpotId: 10,
          branchId: 1,
          tick: 12,
        }),
      },
      {
        label: 's2c.desyncAlert',
        bytes: WS_CODECS.encodeServerDesyncAlertFrame({
          slotA: 1,
          slotB: 2,
          subsystem: 'slot3',
          branchId: 1,
          tick: 12,
          hashA: 111,
          hashB: 222,
        }),
      },
      {
        label: 's2c.error',
        bytes: encodeServerErrorFrame(3, 'invalid command payload'),
        validShorterLengths: (len) => len >= 2,
      },
      { label: 's2c.hashCheck', bytes: encodeServerHashCheckFrame(1, 12) },
      {
        label: 's2c.playerDirectory',
        bytes: encodeServerPlayerDirectoryFrame(
          { branchId: 1, playerCount: 4, spectatorCount: 1, players },
          MAX_PLAYERS,
        ),
      },
      {
        label: 's2c.pendingCommands',
        bytes: WS_CODECS.encodeServerPendingCommandsFrame(
          { branchId: 1, tick: 12, commands: cmds },
          cfg,
        ),
      },
      {
        label: 's2c.safeSpotDismissed',
        bytes: encodeServerSafeSpotDismissedFrame({ branchId: 1, safeSpotId: 10 }),
      },
      {
        label: 's2c.roomReset',
        bytes: WS_CODECS.encodeServerRoomResetFrame({
          actorSlot: 1,
          paused: false,
          seed: 99,
          branchId: 2,
          config: cfg,
        }),
      },
      {
        label: 's2c.lobbyState',
        bytes: encodeServerLobbyStateFrame({
          branchId: 1,
          inLobby: true,
          readyMask: 0x05,
          countdownMs: 5000,
        }),
      },
      {
        label: 's2c.lobbyConfig',
        bytes: WS_CODECS.encodeServerLobbyConfigFrame({
          actorSlot: 1,
          branchId: 1,
          seed: 99,
          config: cfg,
        }),
      },
      {
        label: 's2c.clockPong',
        bytes: encodeServerClockPongFrame({
          branchId: 1,
          seq: 4,
          clientSendMs: 500,
          serverTick: 12,
        }),
      },
      {
        label: 's2c.rtcSignal',
        bytes: encodeServerRtcSignalFrame(
          { branchId: 1, fromSlot: 1, signalKind: 'answer', payload: randomBytes(rng, 16) },
          MAX_PLAYERS,
        ),
      },
    ];

    for (const sample of s2cSamples) {
      expect(sample.bytes.byteLength, sample.label).toBeGreaterThan(0);
      for (let len = 0; len < sample.bytes.byteLength; len++) {
        const prefix = sample.bytes.subarray(0, len);
        if (sample.validShorterLengths?.(len) === true) {
          const decoded = WS_CODECS.decodeServerWsFrame(prefix, cfg);
          expect(decoded.type, `${sample.label} valid prefix len=${len}`).toBeTypeOf('string');
        } else {
          let thrown: unknown = null;
          try {
            WS_CODECS.decodeServerWsFrame(prefix, cfg);
          } catch (err: unknown) {
            thrown = err;
          }
          expect(
            isCodecValidationError(thrown),
            `${sample.label} prefix len=${len} threw unexpected: ${String(thrown)}`,
          ).toBe(true);
        }
      }
    }
  });

  it('survives single-bit flips across opcode, header, length, and payload bytes without OOB or silent structural corruption', () => {
    const rng = new Prng(0x5753_666c);
    const cfg: FuzzConfig = { tickHz: 60, playerCount: 4, modeTag: 'bitflip-test' };
    const cmds = randomCommands(rng, 25, 4, 3);
    const hashes = randomDigest(rng);
    const players = randomPlayers(rng, 2);

    const c2sFrames: readonly { readonly label: string; readonly bytes: Uint8Array }[] = [
      {
        label: 'c2s.commands',
        bytes: WS_CODECS.encodeClientCommandsFrame({ branchId: 2, tick: 25, commands: cmds }, cfg),
      },
      {
        label: 'c2s.heartbeat',
        bytes: encodeClientHeartbeatFrame(
          { branchId: 2, tick: 25, matchStatus: 1, hashes, snapshotSha256: sha256Bytes(new Uint8Array([9])) },
          isFuzzMatchStatus,
        ),
      },
      {
        label: 'c2s.snapshotLz4',
        bytes: encodeClientSnapshotUploadFrame(
          { branchId: 2, tick: 25, rootHash: 0xdeadbeef, stateBlob: randomCompressibleBytes(rng, 192) },
          { compression: 'lz4' },
        ),
      },
      {
        label: 'c2s.snapshotChunk',
        bytes:
          encodeClientSnapshotUploadChunkFrames(
            { branchId: 2, tick: 25, rootHash: 0xdeadbeef, stateBlob: randomCompressibleBytes(rng, 128) },
            { compression: 'lz4', chunkBytes: 1024 },
          )[0] ?? new Uint8Array(0),
      },
      { label: 'c2s.rewindVote', bytes: encodeClientRewindVoteFrame(2, 20, false, 'manual') },
      {
        label: 'c2s.lobbyConfig',
        bytes: WS_CODECS.encodeClientLobbyConfigFrame({ branchId: 2, seed: 55, config: cfg }),
      },
      {
        label: 'c2s.rtcSignal',
        bytes: encodeClientRtcSignalFrame(
          { branchId: 2, toSlot: 3, signalKind: 'ice', payload: randomBytes(rng, 24) },
          MAX_PLAYERS,
        ),
      },
    ];

    const s2cFrames: readonly { readonly label: string; readonly bytes: Uint8Array }[] = [
      { label: 's2c.tick', bytes: WS_CODECS.encodeServerTickFrame(2, 25, cmds, cfg).frame },
      {
        label: 's2c.welcome',
        bytes: WS_CODECS.encodeServerWelcomeFrame({
          slot: 2,
          role: 'guest',
          paused: false,
          matchStatus: 0,
          connectedMask: 0x07,
          uploaderSlot: 1,
          seed: 55,
          branchId: 2,
          currentTick: 25,
          config: cfg,
        }),
      },
      {
        label: 's2c.rewindProposal',
        bytes: encodeServerRewindProposalFrame({
          proposerSlot: 1,
          votesRequired: 2,
          votedMask: 1,
          declinedMask: 4,
          pause: true,
          reason: 'desync',
          branchId: 2,
          targetTick: 10,
        }),
      },
      {
        label: 's2c.desyncAlert',
        bytes: WS_CODECS.encodeServerDesyncAlertFrame({
          slotA: 1,
          slotB: 2,
          subsystem: 'slot2',
          branchId: 2,
          tick: 25,
          hashA: 1,
          hashB: 2,
        }),
      },
      {
        label: 's2c.playerDirectory',
        bytes: encodeServerPlayerDirectoryFrame(
          { branchId: 2, playerCount: 4, spectatorCount: 2, players },
          MAX_PLAYERS,
        ),
      },
      {
        label: 's2c.pendingCommands',
        bytes: WS_CODECS.encodeServerPendingCommandsFrame(
          { branchId: 2, tick: 25, commands: cmds },
          cfg,
        ),
      },
      {
        label: 's2c.roomReset',
        bytes: WS_CODECS.encodeServerRoomResetFrame({
          actorSlot: 1,
          paused: true,
          seed: 88,
          branchId: 3,
          config: cfg,
        }),
      },
      {
        label: 's2c.lobbyConfig',
        bytes: WS_CODECS.encodeServerLobbyConfigFrame({
          actorSlot: 1,
          branchId: 2,
          seed: 88,
          config: cfg,
        }),
      },
      {
        label: 's2c.rtcSignal',
        bytes: encodeServerRtcSignalFrame(
          { branchId: 2, fromSlot: 1, signalKind: 'offer', payload: randomBytes(rng, 24) },
          MAX_PLAYERS,
        ),
      },
    ];

    for (const sample of c2sFrames) {
      for (let byteIdx = 0; byteIdx < sample.bytes.byteLength; byteIdx++) {
        const bit = 1 << rng.nextInt(8);
        const mutated = sample.bytes.slice();
        mutated[byteIdx] = (mutated[byteIdx] ?? 0) ^ bit;
        try {
          const decoded = WS_CODECS.decodeClientWsFrame(mutated, cfg);
          expect(decoded.type, `${sample.label}@${byteIdx}`).toBeTypeOf('string');
        } catch (err: unknown) {
          expect(
            isCodecValidationError(err),
            `${sample.label}@${byteIdx} bit=${bit} threw unexpected: ${String(err)}`,
          ).toBe(true);
        }
      }
    }

    for (const sample of s2cFrames) {
      for (let byteIdx = 0; byteIdx < sample.bytes.byteLength; byteIdx++) {
        const bit = 1 << rng.nextInt(8);
        const mutated = sample.bytes.slice();
        mutated[byteIdx] = (mutated[byteIdx] ?? 0) ^ bit;
        try {
          const decoded = WS_CODECS.decodeServerWsFrame(mutated, cfg);
          expect(decoded.type, `${sample.label}@${byteIdx}`).toBeTypeOf('string');
        } catch (err: unknown) {
          expect(
            isCodecValidationError(err),
            `${sample.label}@${byteIdx} bit=${bit} threw unexpected: ${String(err)}`,
          ).toBe(true);
        }
      }
    }
  });

  it('enforces boundary sizes (0, max, max+1) and malformed header/flag validation on encode and decode', () => {
    const cfg: FuzzConfig = { tickHz: 20, playerCount: 4, modeTag: 'bounds' };

    // Empty frames & unknown opcodes
    expect(() => WS_CODECS.decodeClientWsFrame(new Uint8Array(0), cfg)).toThrow(
      /Empty client binary frame/,
    );
    expect(() => WS_CODECS.decodeServerWsFrame(new Uint8Array(0), cfg)).toThrow(
      /Empty server binary frame/,
    );
    expect(() => WS_CODECS.decodeClientWsFrame(new Uint8Array([0xff]), cfg)).toThrow(
      /Unknown client binary frame opcode/,
    );
    expect(() => WS_CODECS.decodeServerWsFrame(new Uint8Array([0xff]), cfg)).toThrow(
      /Unknown server binary frame opcode/,
    );

    // Snapshot upload size 0 and maxSnapshotBytes + 1
    expect(() =>
      encodeClientSnapshotUploadFrame({
        branchId: 0,
        tick: 1,
        rootHash: 1,
        stateBlob: new Uint8Array(0),
      }),
    ).toThrow(/Invalid snapshotUpload byteLength: 0/);
    expect(() =>
      encodeClientSnapshotUploadFrame({
        branchId: 0,
        tick: 1,
        rootHash: 1,
        stateBlob: new Uint8Array(NET_TUNING.maxSnapshotBytes + 1),
      }),
    ).toThrow(/Invalid snapshotUpload byteLength/);

    // LZ4 snapshot upload forged uncompressedLen = 0 and maxSnapshotBytes + 1
    const forgedLz4 = new Uint8Array(24);
    const lz4View = new DataView(forgedLz4.buffer);
    forgedLz4[0] = WS_C2S_SNAPSHOT_UPLOAD_LZ4;
    lz4View.setUint32(13, 0, true);
    expect(() => WS_CODECS.decodeClientWsFrame(forgedLz4, cfg)).toThrow(
      /Invalid LZ4 snapshotUpload uncompressed length: 0/,
    );
    lz4View.setUint32(13, NET_TUNING.maxSnapshotBytes + 1, true);
    expect(() => WS_CODECS.decodeClientWsFrame(forgedLz4, cfg)).toThrow(
      /Invalid LZ4 snapshotUpload uncompressed length/,
    );
    // Compressed length > lz4MaxCompressedSize(uncompressedLen)
    const oversizeCompressed = new Uint8Array(17 + lz4MaxCompressedSize(4) + 1);
    oversizeCompressed[0] = WS_C2S_SNAPSHOT_UPLOAD_LZ4;
    new DataView(oversizeCompressed.buffer).setUint32(13, 4, true);
    expect(() => WS_CODECS.decodeClientWsFrame(oversizeCompressed, cfg)).toThrow(
      /Invalid LZ4 snapshotUpload compressed length/,
    );

    // Snapshot upload chunk boundaries: chunkBytes 1023 vs 1024 vs max+1, raw length 0, reserved flags
    expect(() =>
      encodeClientSnapshotUploadChunkFrames(
        { branchId: 0, tick: 1, rootHash: 1, stateBlob: new Uint8Array(0) },
        { chunkBytes: 1024 },
      ),
    ).toThrow(/Invalid snapshotUploadChunk raw byteLength: 0/);
    expect(() =>
      encodeClientSnapshotUploadChunkFrames(
        { branchId: 0, tick: 1, rootHash: 1, stateBlob: new Uint8Array(16) },
        { chunkBytes: 1023 },
      ),
    ).toThrow(/Invalid snapshotUploadChunk chunkBytes: 1023/);
    expect(() =>
      encodeClientSnapshotUploadChunkFrames(
        { branchId: 0, tick: 1, rootHash: 1, stateBlob: new Uint8Array(16) },
        { chunkBytes: NET_TUNING.snapshotUploadChunkBytes + 1 },
      ),
    ).toThrow(/Invalid snapshotUploadChunk chunkBytes/);
    expect(() =>
      encodeClientSnapshotUploadChunkFrames(
        { branchId: 0, tick: 1, rootHash: 1, stateBlob: new Uint8Array(16) },
        { maxSnapshotBytes: 0 },
      ),
    ).toThrow(/Invalid snapshotUploadChunk maxSnapshotBytes: 0/);

    const validChunk =
      encodeClientSnapshotUploadChunkFrames(
        { branchId: 0, tick: 1, rootHash: 1, stateBlob: new Uint8Array(32) },
        { chunkBytes: 1024 },
      )[0] ?? new Uint8Array(0);
    const badChunkFlags = validChunk.slice();
    badChunkFlags[1] = 0x02;
    expect(() => WS_CODECS.decodeClientWsFrame(badChunkFlags, cfg)).toThrow(
      /Invalid snapshotUploadChunk flags/,
    );
    const badChunkIndex = validChunk.slice();
    new DataView(badChunkIndex.buffer).setUint16(22, 1, true); // index 1 >= count 1
    expect(() => WS_CODECS.decodeClientWsFrame(badChunkIndex, cfg)).toThrow(
      /Invalid snapshotUploadChunk index\/count/,
    );
    const mismatchedWireRaw = validChunk.slice();
    new DataView(mismatchedWireRaw.buffer).setUint32(18, 31, true);
    expect(() => WS_CODECS.decodeClientWsFrame(mismatchedWireRaw, cfg)).toThrow(
      /Mismatched raw snapshotUploadChunk wire\/raw lengths/,
    );

    // Config length boundaries (MAX_CONFIG_WIRE_BYTES = 16384 and +1)
    const maxTagLen = MAX_CONFIG_WIRE_BYTES - 5;
    const exactMaxCfg: FuzzConfig = {
      tickHz: 20,
      playerCount: 2,
      modeTag: 'a'.repeat(maxTagLen),
    };
    const exactWelcome = WS_CODECS.encodeServerWelcomeFrame({
      slot: 1,
      role: 'host',
      paused: false,
      matchStatus: 0,
      connectedMask: 1,
      uploaderSlot: 1,
      seed: 1,
      branchId: 0,
      currentTick: 0,
      config: exactMaxCfg,
    });
    expect(WS_CODECS.decodeServerWsFrame(exactWelcome, exactMaxCfg)).toMatchObject({
      type: 'welcome',
      config: exactMaxCfg,
    });
    const overMaxCfg: FuzzConfig = {
      tickHz: 20,
      playerCount: 2,
      modeTag: 'a'.repeat(maxTagLen + 1),
    };
    expect(() =>
      WS_CODECS.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: false,
        matchStatus: 0,
        connectedMask: 1,
        uploaderSlot: 1,
        seed: 1,
        branchId: 0,
        currentTick: 0,
        config: overMaxCfg,
      }),
    ).toThrow(/Invalid welcome configByteLength/);
    expect(() =>
      WS_CODECS.encodeClientLobbyConfigFrame({
        branchId: 0,
        seed: 1,
        config: overMaxCfg,
      }),
    ).toThrow(/Invalid lobbyConfig configByteLength/);

    // WS_S2C_ERROR message bounds: 0, 256, forged 257
    const emptyErr = encodeServerErrorFrame(5, '');
    expect(WS_CODECS.decodeServerWsFrame(emptyErr, cfg)).toEqual({
      type: 'error',
      errorCode: 5,
      message: '',
    });
    const maxErr = encodeServerErrorFrame(5, 'x'.repeat(NET_TUNING.maxErrorMessageBytes));
    expect(maxErr.byteLength).toBe(2 + NET_TUNING.maxErrorMessageBytes);
    expect(WS_CODECS.decodeServerWsFrame(maxErr, cfg)).toEqual({
      type: 'error',
      errorCode: 5,
      message: 'x'.repeat(NET_TUNING.maxErrorMessageBytes),
    });
    const overErr = new Uint8Array(2 + NET_TUNING.maxErrorMessageBytes + 1);
    overErr[0] = WS_S2C_ERROR;
    overErr[1] = 5;
    overErr.fill(0x61, 2);
    expect(() => WS_CODECS.decodeServerWsFrame(overErr, cfg)).toThrow(
      /Invalid error frame length/,
    );

    // WS_S2C_PLAYER_DIRECTORY bounds: maxPlayers + 1 and nameLen > MAX_DISPLAY_NAME_BYTES
    const badDirCount = new Uint8Array(8);
    badDirCount[0] = WS_S2C_PLAYER_DIRECTORY;
    badDirCount[1] = MAX_PLAYERS + 1;
    expect(() => WS_CODECS.decodeServerWsFrame(badDirCount, cfg)).toThrow(
      /Invalid playerDirectory\.playerCount/,
    );
    const badNameLen = new Uint8Array(11 + MAX_DISPLAY_NAME_BYTES + 1);
    badNameLen[0] = WS_S2C_PLAYER_DIRECTORY;
    badNameLen[1] = 2;
    badNameLen[3] = 1;
    badNameLen[8] = 1;
    badNameLen[9] = 1;
    badNameLen[10] = MAX_DISPLAY_NAME_BYTES + 1;
    expect(() => WS_CODECS.decodeServerWsFrame(badNameLen, cfg)).toThrow(
      /Invalid playerDirectory nameLen/,
    );

    // WS_C2S_COMMANDS / WS_S2C_PENDING_COMMANDS maxCommandPacketBytes + 1 on decode
    const overCmdFrame = new Uint8Array(NET_TUNING.maxCommandPacketBytes + 1);
    overCmdFrame[0] = WS_C2S_COMMANDS;
    expect(() => WS_CODECS.decodeClientWsFrame(overCmdFrame, cfg)).toThrow(
      /exceeds maxCommandPacketBytes/,
    );
    const overPendingFrame = new Uint8Array(NET_TUNING.maxCommandPacketBytes + 1);
    overPendingFrame[0] = WS_S2C_PENDING_COMMANDS;
    expect(() => WS_CODECS.decodeServerWsFrame(overPendingFrame, cfg)).toThrow(
      /exceeds maxCommandPacketBytes/,
    );

    // WS_C2S_RTC_SIGNAL / WS_S2C_RTC_SIGNAL max + 1
    expect(() =>
      encodeClientRtcSignalFrame(
        {
          branchId: 0,
          toSlot: 1,
          signalKind: 'offer',
          payload: new Uint8Array(MAX_RTC_SIGNAL_BYTES + 1),
        },
        MAX_PLAYERS,
      ),
    ).toThrow(/Invalid rtcSignal payload byteLength/);
    expect(() =>
      encodeServerRtcSignalFrame(
        {
          branchId: 0,
          fromSlot: 1,
          signalKind: 'offer',
          payload: new Uint8Array(MAX_RTC_SIGNAL_BYTES + 1),
        },
        MAX_PLAYERS,
      ),
    ).toThrow(/Invalid rtcSignal payload byteLength/);
  });

  it('peeks snapshot upload headers zero-copy with non-zero byteOffset views and defers single-frame materialization', () => {
    expect(WS_SNAPSHOT_UPLOAD_HEADER_BYTES).toBe(13);
    expect(WS_SNAPSHOT_UPLOAD_LZ4_HEADER_BYTES).toBe(17);
    expect(SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES).toBe(26);

    expect(peekWsFrameOpcode(new Uint8Array(0))).toBeNull();
    const pauseFrame = encodeClientPauseFrame(7, true);
    expect(peekWsFrameOpcode(pauseFrame)).toBe(WS_C2S_PAUSE);
    expect(peekClientSnapshotUpload(new Uint8Array(0))).toBeNull();
    expect(peekClientSnapshotUpload(pauseFrame)).toBeNull();

    // High-bit u32 values inside a non-zero byteOffset subarray view
    const rawBlob = new Uint8Array(256);
    for (let i = 0; i < rawBlob.byteLength; i += 1) {
      rawBlob[i] = (i & 3) === 0 ? 0x5a : 0x11;
    }
    const rawFrame = encodeClientSnapshotUploadFrame({
      branchId: 0x80000001,
      tick: 0xf00d1234,
      rootHash: 0xdeadbeef,
      stateBlob: rawBlob,
    });
    const paddedRaw = new Uint8Array(rawFrame.byteLength + 10);
    paddedRaw.set(rawFrame, 5);
    const offsetRawView = paddedRaw.subarray(5, 5 + rawFrame.byteLength);

    expect(peekWsFrameOpcode(offsetRawView)).toBe(WS_C2S_SNAPSHOT_UPLOAD);
    const peekedRaw = peekClientSnapshotUpload(offsetRawView);
    expect(peekedRaw).not.toBeNull();
    expect(peekedRaw?.kind).toBe('single');
    if (peekedRaw === null || peekedRaw.kind !== 'single') {
      throw new Error('Expected single peeked raw upload');
    }
    expect(peekedRaw.compression).toBe('none');
    expect(peekedRaw.branchId).toBe(0x80000001);
    expect(peekedRaw.tick).toBe(0xf00d1234);
    expect(peekedRaw.rootHash).toBe(0xdeadbeef);
    expect(peekedRaw.uncompressedByteLength).toBe(rawBlob.byteLength);
    // Zero-copy view over underlying ArrayBuffer
    expect(peekedRaw.wirePayload.buffer).toBe(paddedRaw.buffer);
    expect(peekedRaw.wirePayload.byteOffset).toBe(5 + WS_SNAPSHOT_UPLOAD_HEADER_BYTES);

    // Materializing creates an owned detached copy and enforces custom maxUncompressedBytes
    expect(() => materializeSingleFrameSnapshotUpload(peekedRaw, 128)).toThrow(
      /exceeds maxUncompressedBytes/,
    );
    const materializedRaw = materializeSingleFrameSnapshotUpload(peekedRaw);
    expect(materializedRaw.stateBlob.buffer).not.toBe(paddedRaw.buffer);
    expect(materializedRaw.stateBlob).toEqual(rawBlob);

    // LZ4 single-frame peek does NOT decompress until materializeSingleFrameSnapshotUpload is called
    const lz4Frame = encodeClientSnapshotUploadFrame(
      {
        branchId: 0x90000002,
        tick: 42,
        rootHash: 0xcafebabe,
        stateBlob: rawBlob,
      },
      { compression: 'lz4' },
    );
    expect(lz4Frame[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD_LZ4);
    const paddedLz4 = new Uint8Array(lz4Frame.byteLength + 6);
    paddedLz4.set(lz4Frame, 3);
    const offsetLz4View = paddedLz4.subarray(3, 3 + lz4Frame.byteLength);

    const peekedLz4 = peekClientSnapshotUpload(offsetLz4View);
    if (peekedLz4 === null || peekedLz4.kind !== 'single') {
      throw new Error('Expected single peeked LZ4 upload');
    }
    expect(peekedLz4.compression).toBe('lz4');
    expect(peekedLz4.branchId).toBe(0x90000002);
    expect(peekedLz4.tick).toBe(42);
    expect(peekedLz4.rootHash).toBe(0xcafebabe);
    expect(peekedLz4.uncompressedByteLength).toBe(rawBlob.byteLength);
    expect(peekedLz4.wirePayload.buffer).toBe(paddedLz4.buffer);
    expect(peekedLz4.wirePayload.byteOffset).toBe(
      3 + WS_SNAPSHOT_UPLOAD_LZ4_HEADER_BYTES,
    );
    expect(() => materializeSingleFrameSnapshotUpload(peekedLz4, 64)).toThrow(
      /exceeds maxUncompressedBytes/,
    );
    const materializedLz4 = materializeSingleFrameSnapshotUpload(peekedLz4);
    expect(materializedLz4.stateBlob).toEqual(rawBlob);

    // Corrupting LZ4 compressed stream still allows header peek (zero decompression!) and throws only on materialize
    const corruptedLz4 = lz4Frame.slice();
    corruptedLz4.fill(0xff, WS_SNAPSHOT_UPLOAD_LZ4_HEADER_BYTES);
    const peekedCorrupt = peekClientSnapshotUpload(corruptedLz4);
    if (peekedCorrupt === null || peekedCorrupt.kind !== 'single') {
      throw new Error('Expected header peek to succeed before LZ4 decompression');
    }
    expect(peekedCorrupt.tick).toBe(42);
    expect(() => materializeSingleFrameSnapshotUpload(peekedCorrupt)).toThrow(
      RangeError,
    );

    // Chunked snapshot upload peek returns zero-copy chunkData view
    const chunkBlob = new Uint8Array(2500);
    for (let i = 0; i < chunkBlob.byteLength; i += 1) {
      chunkBlob[i] = (i * 19) & 0xff;
    }
    const chunks = encodeClientSnapshotUploadChunkFrames(
      {
        branchId: 0xabcdef01,
        tick: 99,
        rootHash: 0x13572468,
        stateBlob: chunkBlob,
      },
      { chunkBytes: 1024, compression: 'none' },
    );
    expect(chunks).toHaveLength(3);
    const c1 = chunks[1]!;
    const paddedChunk = new Uint8Array(c1.byteLength + 8);
    paddedChunk.set(c1, 4);
    const offsetChunkView = paddedChunk.subarray(4, 4 + c1.byteLength);
    const peekedChunk = peekClientSnapshotUpload(offsetChunkView);
    if (peekedChunk === null || peekedChunk.kind !== 'chunk') {
      throw new Error('Expected chunk peeked upload');
    }
    expect(peekedChunk.branchId).toBe(0xabcdef01);
    expect(peekedChunk.tick).toBe(99);
    expect(peekedChunk.rootHash).toBe(0x13572468);
    expect(peekedChunk.chunkIndex).toBe(1);
    expect(peekedChunk.chunkCount).toBe(3);
    expect(peekedChunk.totalRawBytes).toBe(2500);
    expect(peekedChunk.totalWireBytes).toBe(2500);
    expect(peekedChunk.chunkData.buffer).toBe(paddedChunk.buffer);
    expect(peekedChunk.chunkData.byteOffset).toBe(
      4 + SNAPSHOT_UPLOAD_CHUNK_HEADER_BYTES,
    );
  });
});
