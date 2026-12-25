import { describe, expect, it } from 'vitest';
import type { RoomBugBundle, RoomCatchupBundle } from '../protocol/index.ts';
import { createStateDigest } from '../sim/hash.ts';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
  createReplayCodec,
} from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  buildDesyncBugBundle,
  buildFullReplay,
  captureFrozenDesyncBugBundle,
} from './clientDiagnostics.ts';
import type { LockstepSimExportView } from './types.ts';

interface MiniConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly limit: number;
}

interface MiniCmd extends BaseSimCommand {
  readonly delta: number;
}

function encodeMiniConfig(cfg: MiniConfig): Uint8Array {
  const w = new BinaryWriter(5);
  w.writeByte(cfg.tickHz);
  w.writeU32LE(cfg.limit);
  return w.toUint8Array();
}

function decodeMiniConfig(bytes: Uint8Array, offset = 0): MiniConfig {
  const r = new BinaryReader(bytes, offset);
  const hz = r.readByte();
  if (hz !== 20) throw new RangeError(`Bad hz ${hz}`);
  return { tickHz: 20, limit: r.readU32LE() };
}

const MINI_CMD_CODEC = createCommandStreamCodec<MiniConfig, MiniCmd>({
  validateCommand() {
    // valid
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.delta);
  },
  readCommand(r, tick, prevSeq, _prevPlayerId, idx) {
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const playerId = r.readByte();
    const kind = r.readByte();
    const delta = r.readZigZagI32();
    return { tick, seq, playerId, kind, delta };
  },
});

const MINI_REPLAY_CODEC = createReplayCodec<MiniConfig, MiniCmd>({
  magic: 0x50524e4d,
  formatVersion: 1,
  defaultSimVersion: '1.0.0',
  label: 'MNRP',
  encodeConfig: encodeMiniConfig,
  decodeConfig: (slice) => decodeMiniConfig(slice, 0),
  configsEqual: (a, b) => a.tickHz === b.tickHz && a.limit === b.limit,
  encodeCommandStream: MINI_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: MINI_CMD_CODEC.decodeReplayCommandStream,
});

const MINI_CFG: MiniConfig = { tickHz: 20, limit: 100 };

function makeExportView(
  overrides: Partial<LockstepSimExportView<MiniCmd>> = {},
): LockstepSimExportView<MiniCmd> {
  return {
    sessionId: 1,
    requestId: 1,
    tick: 12,
    branchId: 1,
    minReplayableTick: 0,
    maxRecordedTick: 12,
    hashes: createStateDigest(10, 20, 30, 40, 50),
    snapshot: new Uint8Array([1, 2, 3]),
    commands: [],
    ...overrides,
  };
}

describe('clientDiagnostics export builders', () => {
  it('builds local replays, filters out-of-range ticks, and detects mid-export branch changes', async () => {
    let activeBranchId = 1;
    const exported = makeExportView({
      tick: 10,
      branchId: 1,
      minReplayableTick: 0,
      commands: [
        { tick: 0, seq: 0, playerId: 1, kind: 1, delta: 99 },
        { tick: 3, seq: 0, playerId: 1, kind: 1, delta: 5 },
        { tick: 11, seq: 0, playerId: 1, kind: 1, delta: 88 },
      ],
    });

    const local = await buildFullReplay({
      roomId: 'room-a',
      host: { exportState: async () => exported },
      replayCodec: MINI_REPLAY_CODEC,
      exportReplayFromLocalState: undefined,
      decodeTickCommands: MINI_CMD_CODEC.decodeTickCommands,
      fetchCatchupBundle: async () => {
        throw new Error('should not fetch catchup for minReplayableTick === 0');
      },
      getLiveSession: () => ({
        simVersion: '1.0.0',
        seed: 77,
        config: MINI_CFG,
        branchId: activeBranchId,
      }),
    });

    expect(local.usedCatchupHistory).toBe(false);
    expect(local.tick).toBe(10);
    expect(local.branchId).toBe(1);
    const decoded = MINI_REPLAY_CODEC.decode(local.bytes);
    expect(decoded.commands).toEqual([
      { tick: 3, seq: 0, playerId: 1, kind: 1, delta: 5 },
    ]);

    // Mid-export branch change must be rejected
    await expect(
      buildFullReplay({
        roomId: 'room-a',
        host: {
          exportState: async () => {
            activeBranchId = 2;
            return exported;
          },
        },
        replayCodec: MINI_REPLAY_CODEC,
        exportReplayFromLocalState: undefined,
        decodeTickCommands: MINI_CMD_CODEC.decodeTickCommands,
        fetchCatchupBundle: async () => {
          throw new Error('unreachable');
        },
        getLiveSession: () => ({
          simVersion: '1.0.0',
          seed: 77,
          config: MINI_CFG,
          branchId: activeBranchId,
        }),
      }),
    ).rejects.toThrow(/Room branched during replay export/);
  });

  it('reconstructs full replay from server catch-up history when minReplayableTick > 0', async () => {
    const tick2Blob = MINI_CMD_CODEC.encodeTickCommands(
      [{ tick: 2, seq: 0, playerId: 1, kind: 1, delta: -4 }],
      MINI_CFG,
    );
    const tick15Blob = MINI_CMD_CODEC.encodeTickCommands(
      [{ tick: 15, seq: 0, playerId: 1, kind: 1, delta: 9 }],
      MINI_CFG,
    );
    const bundle: RoomCatchupBundle<MiniConfig, MiniCmd, number> = {
      simVersion: '1.0.0',
      seed: 123,
      config: MINI_CFG,
      branchId: 2,
      currentTick: 15,
      paused: false,
      matchStatus: 0,
      snapshot: null,
      tickCommands: [
        { tick: 2, commandsBlob: tick2Blob },
        { tick: 15, commandsBlob: tick15Blob },
      ],
      safeSpots: [],
    };

    const result = await buildFullReplay({
      roomId: 'room-b',
      host: {
        exportState: async () =>
          makeExportView({ tick: 12, branchId: 2, minReplayableTick: 5 }),
      },
      replayCodec: MINI_REPLAY_CODEC,
      exportReplayFromLocalState: undefined,
      decodeTickCommands: MINI_CMD_CODEC.decodeTickCommands,
      fetchCatchupBundle: async (_roomId, ignoreSnapshots) => {
        expect(ignoreSnapshots).toBe(true);
        return bundle;
      },
      getLiveSession: () => ({
        simVersion: '1.0.0',
        seed: 123,
        config: MINI_CFG,
        branchId: 2,
      }),
    });

    expect(result.usedCatchupHistory).toBe(true);
    expect(result.tick).toBe(12);
    const decoded = MINI_REPLAY_CODEC.decode(result.bytes);
    expect(decoded.commands).toEqual([
      { tick: 2, seq: 0, playerId: 1, kind: 1, delta: -4 },
    ]);
  });

  it('builds desync bug bundles and falls back to latestHashes when host.exportState throws', async () => {
    const serverBundle: RoomBugBundle = {
      roomId: 'room-c',
      simVersion: '1.0.0',
      seed: 9,
      configHex: '1464000000',
      branchId: 3,
      currentTick: 40,
      replayStreamHex: '',
      desync: {
        branchId: 3,
        tick: 40,
        slotA: 1,
        slotB: 2,
        subsystem: 'slot2',
        hashesA: createStateDigest(1, 2, 3, 4, 5),
        hashesB: createStateDigest(1, 2, 9, 4, 5),
      },
      safeSpots: [],
    };

    const fallbackHashes = createStateDigest(7, 8, 9, 10, 11);
    const diagnostic = await buildDesyncBugBundle({
      roomId: 'room-c',
      baseOrigin: 'https://example.test',
      fetchFn: async () => Response.json(serverBundle),
      host: {
        exportState: async () => {
          throw new Error('worker resetting');
        },
      },
      parseRoomBugBundle: () => serverBundle,
      getLiveDiagnostics: () => ({
        slot: 2,
        branchId: 3,
        appliedTick: 39,
        latestHashes: { branchId: 3, tick: 40, hashes: fallbackHashes },
        desyncAlert: null,
      }),
      nowIso: () => '2026-01-02T03:04:05.000Z',
    });

    expect(diagnostic).toEqual({
      exportedAtIso: '2026-01-02T03:04:05.000Z',
      clientSlot: 2,
      clientTick: 40,
      clientBranchId: 3,
      clientHashes: fallbackHashes,
      desyncSubsystem: 'slot2',
      serverBundle,
    });

    // Forwards Authorization: Bearer <sessionToken> on both buildDesyncBugBundle and captureFrozenDesyncBugBundle
    const seenAuthHeaders: (string | null)[] = [];
    const token = 'c'.repeat(64);
    await buildDesyncBugBundle({
      roomId: 'room-c',
      baseOrigin: 'https://example.test',
      sessionToken: token,
      fetchFn: async (_url, init) => {
        seenAuthHeaders.push(new Headers(init?.headers).get('Authorization'));
        return Response.json(serverBundle);
      },
      host: {
        exportState: async () => makeExportView({ tick: 40, branchId: 3 }),
      },
      parseRoomBugBundle: () => serverBundle,
      getLiveDiagnostics: () => ({
        slot: 1,
        branchId: 3,
        appliedTick: 40,
        latestHashes: null,
        desyncAlert: null,
      }),
    });
    await captureFrozenDesyncBugBundle({
      roomId: 'room-c',
      baseOrigin: 'https://example.test',
      sessionToken: token,
      fetchFn: async (_url, init) => {
        seenAuthHeaders.push(new Headers(init?.headers).get('Authorization'));
        return Response.json(serverBundle);
      },
      parseRoomBugBundle: () => serverBundle,
      capturedSlot: 1,
      capturedTick: 40,
      capturedBranchId: 3,
      capturedHashes: fallbackHashes,
      desyncAlert: {
        slotA: 1,
        slotB: 2,
        subsystem: 'slot2',
        branchId: 3,
        tick: 40,
        hashA: 1,
        hashB: 2,
      },
    });
    expect(seenAuthHeaders).toEqual([`Bearer ${token}`, `Bearer ${token}`]);
  });
});
