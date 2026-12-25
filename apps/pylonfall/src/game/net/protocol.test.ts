import { describe, expect, it } from 'vitest';
import {
  BUILDING_PYLON,
  BUILDING_WALL,
  MAP_LAYOUT_OPEN,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_VICTORY,
  PRESET_LARGE,
  SIM_VERSION,
  STANDARD_CONFIG,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
} from '../sim/config.ts';
import { createSwarmSim } from '../sim/swarmSim.ts';
import {
  CLOSE_REASON_SUPERSEDED,
  HEX_TOKEN_RE,
  MAX_ROOM_ID_LEN,
  SNAPSHOT_MODE_INLINE_RAW,
  SNAPSHOT_MODE_NONE,
  countMaskBits,
  extractWsSessionToken,
  formatDefaultPlayerName,
  formatDisconnectSafeSpotReason,
  hasSlotInMask,
  isValidRoomId,
  parseDisconnectSafeSpotSlot,
  sanitizeDisplayName,
} from '@terribleturtles/ironstep/protocol';
import * as protocolBarrel from './protocol.ts';
import {
  CATCHUP_BUNDLE_MAGIC,
  PYLON_PROTOCOL_CODEC,
  WS_SUBPROTOCOL_V1,
  encodeClientContinueSandboxFrame,
  encodeClientCursorFrame,
  encodeClientHostResetFrame,
  encodeServerPeerCursorFrame,
  isPlainRecord,
  parseJoinRoomRequest,
} from './protocol.ts';
import { writeSwarmConfigLE } from '../sim/codec.ts';

const decodeClientWsFrame: typeof PYLON_PROTOCOL_CODEC.decodeClientWsFrame = (
  bytes,
  config,
) => PYLON_PROTOCOL_CODEC.decodeClientWsFrame(bytes, config);
const decodeServerWsFrame: typeof PYLON_PROTOCOL_CODEC.decodeServerWsFrame = (
  bytes,
  config,
) => PYLON_PROTOCOL_CODEC.decodeServerWsFrame(bytes, config);

const {
  buildClientWsProtocols,
  decodeCatchupBundle,
  encodeCatchupBundle,
  encodeClientCommandsFrame,
  encodeClientDismissSafeSpotFrame,
  encodeClientHeartbeatFrame,
  encodeClientPauseFrame,
  encodeClientRewindCancelFrame,
  encodeClientRewindVoteFrame,
  encodeClientSnapshotUploadFrame,
  encodeServerDesyncAlertFrame,
  encodeServerErrorFrame,
  encodeServerHashCheckFrame,
  encodeServerPauseStateFrame,
  encodeServerPeerRosterFrame,
  encodeServerPendingCommandsFrame,
  encodeServerPlayerDirectoryFrame,
  encodeServerRemoteBranchFrame,
  encodeServerRewindProposalFrame,
  encodeServerRoomResetFrame,
  encodeServerSafeSpotDismissedFrame,
  encodeServerSafeSpotFrame,
  encodeServerTickFrame,
  encodeServerWelcomeFrame,
  expandCatchupTickEntries,
  findFirstDivergingSubsystem,
  parseRoomBugBundle,
} = PYLON_PROTOCOL_CODEC;

const TEST_FIXTURES = {
  seed: 4242,
  branchId: 3,
  tick: 120,
  sessionToken: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
} as const;

describe('multiplayer wire protocol & catch-up bundle codecs', () => {
  it('validates room IDs and extracts WebSocket subprotocol tokens safely', () => {
    expect(isValidRoomId('alpha-room_01')).toBe(true);
    expect(isValidRoomId('ab')).toBe(false);
    expect(isValidRoomId('bad/room')).toBe(false);
    expect(isValidRoomId('a'.repeat(33))).toBe(false);

    const protocols = buildClientWsProtocols(TEST_FIXTURES.sessionToken);
    expect(protocols[0]).toBe(WS_SUBPROTOCOL_V1);
    const header = protocols.join(', ');
    expect(extractWsSessionToken(header)).toBe(TEST_FIXTURES.sessionToken);
    expect(extractWsSessionToken('pylonfall.v1, token.not-hex!')).toBeNull();
    expect(extractWsSessionToken(null)).toBeNull();
  });

  it('round-trips all client-to-server binary frames and blocks competitive debug commands', () => {
    const competitive = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const cmd1 = createPlaceBuildingCmd(25, 0, 1, 18, 22, BUILDING_WALL);
    const cmd2 = createRemoveBuildingCmd(25, 1, 2, 19, 22);

    const cmdBytes = encodeClientCommandsFrame(
      {
        branchId: TEST_FIXTURES.branchId,
        tick: 25,
        commands: [cmd1, cmd2],
      },
      competitive,
    );
    const decodedCmd = decodeClientWsFrame(cmdBytes, competitive);
    expect(decodedCmd).toEqual({
      type: 'commands',
      packet: {
        branchId: TEST_FIXTURES.branchId,
        tick: 25,
        commands: [cmd1, cmd2],
      },
    });

    // Debug command encoded under sandbox rules must be rejected when decoded against competitive config
    const debugPacket = encodeClientCommandsFrame(
      {
        branchId: 0,
        tick: 10,
        commands: [createSpawnSwarmCmd(10, 0, 1, 50)],
      },
      STANDARD_CONFIG,
    );
    expect(() => decodeClientWsFrame(debugPacket, competitive)).toThrow(/disallowed/);

    const hbBytes = encodeClientHeartbeatFrame({
      branchId: 2,
      tick: 80,
      matchStatus: MATCH_STATUS_VICTORY,
      hashes: {
        root: 0xabcdef01,
        slots: [
          0x11111111,
          0x22222222,
          0x33333333,
          0x44444444,
          0x55555555,
        ],
      },
    });
    expect(hbBytes.byteLength).toBe(34);
    const hbView = new DataView(hbBytes.buffer, hbBytes.byteOffset, hbBytes.byteLength);
    expect(hbView.getUint32(10, true)).toBe(0xabcdef01);
    expect(hbView.getUint32(14, true)).toBe(0x11111111);
    expect(hbView.getUint32(18, true)).toBe(0x22222222);
    expect(hbView.getUint32(22, true)).toBe(0x33333333);
    expect(hbView.getUint32(26, true)).toBe(0x44444444);
    expect(hbView.getUint32(30, true)).toBe(0x55555555);
    expect(decodeClientWsFrame(hbBytes)).toEqual({
      type: 'heartbeat',
      branchId: 2,
      tick: 80,
      matchStatus: MATCH_STATUS_VICTORY,
      hashes: {
        root: 0xabcdef01,
        slots: [
          0x11111111,
          0x22222222,
          0x33333333,
          0x44444444,
          0x55555555,
        ],
      },
    });

    const snapBlob = new Uint8Array([9, 8, 7, 6, 5]);
    const snapBytes = encodeClientSnapshotUploadFrame({
      branchId: 1,
      tick: 300,
      rootHash: 0xdeadbeef,
      stateBlob: snapBlob,
    });
    expect(decodeClientWsFrame(snapBytes)).toEqual({
      type: 'snapshotUpload',
      branchId: 1,
      tick: 300,
      rootHash: 0xdeadbeef,
      stateBlob: snapBlob,
    });

    expect(decodeClientWsFrame(encodeClientPauseFrame(4, true))).toEqual({
      type: 'pause',
      branchId: 4,
      paused: true,
    });

    expect(decodeClientWsFrame(encodeClientRewindVoteFrame(4, 90, false))).toEqual({
      type: 'rewindVote',
      branchId: 4,
      targetTick: 90,
      pause: false,
    });

    expect(decodeClientWsFrame(encodeClientRewindVoteFrame(4, 90))).toEqual({
      type: 'rewindVote',
      branchId: 4,
      targetTick: 90,
    });

    expect(decodeClientWsFrame(encodeClientContinueSandboxFrame(5))).toEqual({
      type: 'continueSandbox',
      branchId: 5,
    });
  });

  it('round-trips all server-to-client binary frames without JSON casts', () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 3);
    const cmd = createPlaceBuildingCmd(14, 0, 2, 30, 31, BUILDING_PYLON);

    const { frame: tickFrame, commandsBlob } = encodeServerTickFrame(
      2,
      14,
      [cmd],
      config,
    );
    expect(commandsBlob.byteLength).toBeGreaterThan(1);
    expect(decodeServerWsFrame(tickFrame, config)).toEqual({
      type: 'tick',
      branchId: 2,
      tick: 14,
      commands: [cmd],
    });

    const welcomeBytes = encodeServerWelcomeFrame({
      slot: 2,
      role: 'guest',
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      connectedMask: 0b0000_0011,
      uploaderSlot: 1,
      seed: TEST_FIXTURES.seed,
      branchId: 1,
      currentTick: 45,
      config,
    });
    expect(decodeServerWsFrame(welcomeBytes)).toEqual({
      type: 'welcome',
      slot: 2,
      role: 'guest',
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      connectedMask: 0b0000_0011,
      uploaderSlot: 1,
      seed: TEST_FIXTURES.seed,
      branchId: 1,
      currentTick: 45,
      config,
    });

    expect(
      decodeServerWsFrame(
        encodeServerPauseStateFrame({
          paused: true,
          matchStatus: MATCH_STATUS_ACTIVE,
          actorSlot: 1,
          branchId: 2,
          currentTick: 50,
        }),
      ),
    ).toEqual({
      type: 'pauseState',
      paused: true,
      matchStatus: MATCH_STATUS_ACTIVE,
      actorSlot: 1,
      branchId: 2,
      currentTick: 50,
    });

    expect(
      decodeServerWsFrame(
        encodeServerRewindProposalFrame({
          proposerSlot: 1,
          votesRequired: 2,
          votedMask: 0b01,
          pause: true,
          branchId: 2,
          targetTick: 40,
        }),
      ),
    ).toEqual({
      type: 'rewindProposal',
      proposerSlot: 1,
      votesRequired: 2,
      votedMask: 0b01,
      pause: true,
      branchId: 2,
      targetTick: 40,
    });

    expect(
      decodeServerWsFrame(
        encodeServerRemoteBranchFrame({
          paused: false,
          actorSlot: 2,
          branchId: 3,
          targetTick: 40,
        }),
      ),
    ).toEqual({
      type: 'remoteBranch',
      paused: false,
      actorSlot: 2,
      branchId: 3,
      targetTick: 40,
    });

    expect(decodeServerWsFrame(encodeServerHashCheckFrame(3, 144))).toEqual({
      type: 'hashCheck',
      branchId: 3,
      tick: 144,
    });

    expect(
      decodeServerWsFrame(
        encodeServerPeerRosterFrame({
          connectedMask: 0b0101,
          uploaderSlot: 1,
          playerCount: 3,
          branchId: 3,
          currentTick: 60,
        }),
      ),
    ).toEqual({
      type: 'peerRoster',
      connectedMask: 0b0101,
      uploaderSlot: 1,
      playerCount: 3,
      branchId: 3,
      currentTick: 60,
    });

    expect(
      decodeServerWsFrame(
        encodeServerSafeSpotFrame({
          disconnectedSlot: 2,
          safeSpotId: 7,
          branchId: 3,
          tick: 88,
        }),
      ),
    ).toEqual({
      type: 'safeSpot',
      disconnectedSlot: 2,
      safeSpotId: 7,
      branchId: 3,
      tick: 88,
    });

    expect(
      decodeServerWsFrame(
        encodeServerDesyncAlertFrame({
          slotA: 1,
          slotB: 2,
          subsystem: 'buildings',
          branchId: 3,
          tick: 120,
          hashA: 0x11112222,
          hashB: 0x33334444,
        }),
      ),
    ).toEqual({
      type: 'desyncAlert',
      slotA: 1,
      slotB: 2,
      subsystem: 'buildings',
      branchId: 3,
      tick: 120,
      hashA: 0x11112222,
      hashB: 0x33334444,
    });

    expect(decodeServerWsFrame(encodeServerErrorFrame(4, 'Command disallowed'))).toEqual({
      type: 'error',
      errorCode: 4,
      message: 'Command disallowed',
    });
  });

  it('round-trips binary catch-up bundles and appends trailing empty sentinel ticks', () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 2);
    const sim = createSwarmSim();
    sim.init(TEST_FIXTURES.seed, config);
    for (let t = 1; t <= 10; t++) {
      sim.step(t, []);
    }
    const snapBytes = sim.serialize();
    const rootHash = sim.hash().root;

    const cmd12 = createPlaceBuildingCmd(12, 0, 1, 35, 40, BUILDING_WALL);
    const { commandsBlob: blob12 } = encodeServerTickFrame(0, 12, [cmd12], config);

    const encoded = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: TEST_FIXTURES.seed,
      config,
      branchId: 0,
      currentTick: 20,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: {
        tick: 10,
        branchId: 0,
        rootHash,
        stateBlob: snapBytes,
      },
      tickCommands: [{ tick: 12, commandsBlob: blob12 }],
      safeSpots: [
        {
          id: 1,
          branchId: 0,
          tick: 18,
          reason: 'disconnect:slot-2',
          createdAt: 1700000000000,
        },
      ],
    });

    const decoded = decodeCatchupBundle(encoded);
    expect(decoded.simVersion).toBe(SIM_VERSION);
    expect(decoded.seed).toBe(TEST_FIXTURES.seed);
    expect(decoded.currentTick).toBe(20);
    expect(decoded.snapshot?.tick).toBe(10);
    expect(decoded.snapshot?.rootHash).toBe(rootHash);
    expect(decoded.snapshot?.stateBlob.byteLength).toBe(snapBytes.byteLength);
    expect(decoded.safeSpots).toEqual([
      {
        id: 1,
        branchId: 0,
        tick: 18,
        reason: 'disconnect:slot-2',
        createdAt: 1700000000000,
      },
    ]);

    // Expanding after snapshotTick=10 must emit tick 12 commands PLUS empty sentinel at currentTick=20
    const entries = expandCatchupTickEntries(decoded, 10);
    expect(entries).toEqual([
      { tick: 12, commands: [cmd12] },
      { tick: 20, commands: [] },
    ]);
  });

  it('pinpoints the first diverging subsystem deterministically', () => {
    const base = {
      root: 60,
      slots: [10, 20, 30, 40, 50] as const,
    };
    expect(findFirstDivergingSubsystem(base, { ...base })).toBeNull();
    expect(
      findFirstDivergingSubsystem(base, {
        root: 77,
        slots: [10, 20, 99, 40, 50],
      }),
    ).toEqual({
      name: 'economy',
      code: 3,
      hashA: 30,
      hashB: 99,
    });
  });

  it('sanitizes display names and parses Wave 5.2c JoinRoomRequest fields cleanly', () => {
    expect(sanitizeDisplayName('  Ada Lovelace \t\n')).toBe('Ada Lovelace');
    expect(sanitizeDisplayName('   \u0000\u007f  ')).toBeNull();
    expect(sanitizeDisplayName('x'.repeat(33))).toBeNull();
    expect(formatDefaultPlayerName(1)).toBe('Player 1');
    expect(formatDefaultPlayerName(0)).toBe('System');

    expect(
      parseJoinRoomRequest({
        seed: 9001,
        presetId: PRESET_LARGE,
        mapLayoutId: MAP_LAYOUT_OPEN,
        playerCount: 5,
        spectator: true,
        displayName: '  Vanguard_2 ',
      }),
    ).toEqual({
      seed: 9001,
      presetId: PRESET_LARGE,
      mapLayoutId: MAP_LAYOUT_OPEN,
      playerCount: 5,
      spectator: true,
      displayName: 'Vanguard_2',
    });

    expect(
      parseJoinRoomRequest({
        displayName: '   ',
        mapLayoutId: 'bad',
      }),
    ).toEqual({});
  });

  it('round-trips Wave 5.2c C2S/S2C frames and CatchupBundle v2 metadata while rejecting legacy v1', () => {
    const config = createCompetitiveConfig(STANDARD_CONFIG, 4);
    const cmdPlace = createPlaceBuildingCmd(31, 0, 1, 20, 24, BUILDING_PYLON);
    const cmdRemove = createRemoveBuildingCmd(31, 1, 2, 21, 24);

    expect(
      decodeClientWsFrame(encodeClientRewindVoteFrame(4, 90, true, 'safe_spot')),
    ).toEqual({
      type: 'rewindVote',
      branchId: 4,
      targetTick: 90,
      pause: true,
      reason: 'safe_spot',
    });

    expect(decodeClientWsFrame(encodeClientRewindCancelFrame(4))).toEqual({
      type: 'rewindCancel',
      branchId: 4,
    });

    expect(decodeClientWsFrame(encodeClientDismissSafeSpotFrame(4, 12))).toEqual({
      type: 'dismissSafeSpot',
      branchId: 4,
      safeSpotId: 12,
    });

    expect(
      decodeClientWsFrame(
        encodeClientHostResetFrame({
          presetId: PRESET_LARGE,
          mapLayoutId: MAP_LAYOUT_OPEN,
          paused: true,
          seed: 1337,
        }),
      ),
    ).toEqual({
      type: 'hostReset',
      presetId: PRESET_LARGE,
      mapLayoutId: MAP_LAYOUT_OPEN,
      paused: true,
      seed: 1337,
    });

    expect(
      decodeClientWsFrame(
        encodeClientCursorFrame({
          tool: 'place',
          buildingId: BUILDING_WALL,
          tileX: 42,
          tileY: 19,
        }),
      ),
    ).toEqual({
      type: 'cursor',
      tool: 'place',
      buildingId: BUILDING_WALL,
      tileX: 42,
      tileY: 19,
    });

    expect(
      decodeClientWsFrame(
        encodeClientCursorFrame({
          tool: 'inspect',
          buildingId: 0,
          tileX: -1,
          tileY: -1,
        }),
      ),
    ).toEqual({
      type: 'cursor',
      tool: 'inspect',
      buildingId: 0,
      tileX: -1,
      tileY: -1,
    });

    expect(
      decodeServerWsFrame(
        encodeServerWelcomeFrame({
          slot: 1,
          role: 'host',
          paused: true,
          pausedBySlot: 2,
          matchStatus: MATCH_STATUS_ACTIVE,
          connectedMask: 0b0011,
          uploaderSlot: 1,
          seed: TEST_FIXTURES.seed,
          branchId: 2,
          currentTick: 30,
          config,
        }),
      ),
    ).toEqual({
      type: 'welcome',
      slot: 1,
      role: 'host',
      paused: true,
      pausedBySlot: 2,
      matchStatus: MATCH_STATUS_ACTIVE,
      connectedMask: 0b0011,
      uploaderSlot: 1,
      seed: TEST_FIXTURES.seed,
      branchId: 2,
      currentTick: 30,
      config,
    });

    expect(
      decodeServerWsFrame(
        encodeServerRewindProposalFrame({
          proposerSlot: 2,
          votesRequired: 2,
          votedMask: 0b0010,
          declinedMask: 0b0100,
          pause: true,
          reason: 'manual',
          cancelled: true,
          branchId: 2,
          targetTick: 18,
        }),
      ),
    ).toEqual({
      type: 'rewindProposal',
      proposerSlot: 2,
      votesRequired: 2,
      votedMask: 0b0010,
      declinedMask: 0b0100,
      pause: true,
      reason: 'manual',
      cancelled: true,
      branchId: 2,
      targetTick: 18,
    });

    expect(
      decodeServerWsFrame(
        encodeServerPlayerDirectoryFrame({
          branchId: 2,
          playerCount: 4,
          spectatorCount: 1,
          players: [
            { slot: 1, role: 'host', displayName: 'Atlas', connected: true },
            { slot: 2, role: 'guest', displayName: 'Lyra', connected: false },
          ],
        }),
      ),
    ).toEqual({
      type: 'playerDirectory',
      branchId: 2,
      playerCount: 4,
      spectatorCount: 1,
      players: [
        { slot: 1, role: 'host', displayName: 'Atlas', connected: true },
        { slot: 2, role: 'guest', displayName: 'Lyra', connected: false },
      ],
    });

    expect(
      decodeServerWsFrame(
        encodeServerPendingCommandsFrame(
          {
            branchId: 2,
            tick: 31,
            commands: [cmdPlace, cmdRemove],
          },
          config,
        ),
        config,
      ),
    ).toEqual({
      type: 'pendingCommands',
      branchId: 2,
      tick: 31,
      commands: [cmdPlace, cmdRemove],
    });

    expect(
      decodeServerWsFrame(
        encodeServerPeerCursorFrame({
          slot: 3,
          tool: 'remove',
          buildingId: 0,
          tileX: 15,
          tileY: 63,
        }),
      ),
    ).toEqual({
      type: 'peerCursor',
      slot: 3,
      tool: 'remove',
      buildingId: 0,
      tileX: 15,
      tileY: 63,
    });

    expect(
      decodeServerWsFrame(
        encodeServerSafeSpotDismissedFrame({
          branchId: 2,
          safeSpotId: 9,
        }),
      ),
    ).toEqual({
      type: 'safeSpotDismissed',
      branchId: 2,
      safeSpotId: 9,
    });

    expect(
      decodeServerWsFrame(
        encodeServerRoomResetFrame({
          actorSlot: 1,
          paused: true,
          seed: 8888,
          branchId: 3,
          config,
        }),
      ),
    ).toEqual({
      type: 'roomReset',
      actorSlot: 1,
      paused: true,
      seed: 8888,
      branchId: 3,
      config,
    });

    const catchupV2 = decodeCatchupBundle(
      encodeCatchupBundle({
        simVersion: SIM_VERSION,
        seed: TEST_FIXTURES.seed,
        config,
        branchId: 2,
        currentTick: 30,
        paused: true,
        pausedBySlot: 2,
        matchStatus: MATCH_STATUS_ACTIVE,
        snapshot: null,
        tickCommands: [],
        safeSpots: [],
        rewindProposal: {
          proposerSlot: 1,
          votesRequired: 2,
          votedMask: 0b0001,
          declinedMask: 0b0100,
          pause: true,
          reason: 'safe_spot',
          branchId: 2,
          targetTick: 20,
        },
        pendingCommands: [cmdPlace, cmdRemove],
        players: [
          { slot: 1, role: 'host', displayName: 'Atlas', connected: true },
          { slot: 2, role: 'guest', displayName: 'Lyra', connected: true },
        ],
        spectatorCount: 2,
      }),
    );
    expect(catchupV2.pausedBySlot).toBe(2);
    expect(catchupV2.rewindProposal).toEqual({
      proposerSlot: 1,
      votesRequired: 2,
      votedMask: 0b0001,
      declinedMask: 0b0100,
      pause: true,
      reason: 'safe_spot',
      branchId: 2,
      targetTick: 20,
    });
    expect(catchupV2.pendingCommands).toEqual([cmdPlace, cmdRemove]);
    expect(catchupV2.spectatorCount).toBe(2);
    expect(catchupV2.players).toEqual([
      { slot: 1, role: 'host', displayName: 'Atlas', connected: true },
      { slot: 2, role: 'guest', displayName: 'Lyra', connected: true },
    ]);

    // Legacy v1 PFCB payload is rejected cleanly after removing v1 compat shim
    const verBytes = new TextEncoder().encode(SIM_VERSION);
    const v1Bytes = new Uint8Array(8 + verBytes.byteLength + 16 + 100 + 4 + 2);
    const v1View = new DataView(v1Bytes.buffer);
    v1View.setUint32(0, CATCHUP_BUNDLE_MAGIC, true);
    v1View.setUint16(4, 1, true);
    v1View.setUint16(6, verBytes.byteLength, true);
    v1Bytes.set(verBytes, 8);
    const hdrOff = 8 + verBytes.byteLength;
    v1View.setUint32(hdrOff, 1234, true);
    v1View.setUint32(hdrOff + 4, 1, true);
    v1View.setUint32(hdrOff + 8, 10, true);
    v1Bytes[hdrOff + 12] = 1;
    v1Bytes[hdrOff + 13] = MATCH_STATUS_ACTIVE;
    v1Bytes[hdrOff + 14] = SNAPSHOT_MODE_NONE;
    v1Bytes[hdrOff + 15] = 0;
    writeSwarmConfigLE(config, v1Bytes, hdrOff + 16);
    v1View.setUint32(hdrOff + 116, 0, true);
    v1View.setUint16(hdrOff + 120, 0, true);
    expect(() => decodeCatchupBundle(v1Bytes)).toThrow(
      /Unsupported catch-up bundle version: 1/,
    );

    // Snapshot transport mode byte encodes SNAPSHOT_MODE_NONE / SNAPSHOT_MODE_INLINE_RAW with 0 extra wire bytes
    const noSnapEncoded = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: TEST_FIXTURES.seed,
      config,
      branchId: 2,
      currentTick: 30,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });
    expect(noSnapEncoded[hdrOff + 14]).toBe(SNAPSHOT_MODE_NONE);

    const inlineSnapEncoded = encodeCatchupBundle({
      simVersion: SIM_VERSION,
      seed: TEST_FIXTURES.seed,
      config,
      branchId: 2,
      currentTick: 30,
      paused: false,
      matchStatus: MATCH_STATUS_ACTIVE,
      snapshot: {
        tick: 10,
        branchId: 2,
        rootHash: 0x12345678,
        stateBlob: new Uint8Array([1, 2, 3, 4]),
      },
      tickCommands: [],
      safeSpots: [],
    });
    expect(inlineSnapEncoded[hdrOff + 14]).toBe(SNAPSHOT_MODE_INLINE_RAW);

    const invalidModeBytes = noSnapEncoded.slice();
    invalidModeBytes[hdrOff + 14] = 2;
    expect(() => decodeCatchupBundle(invalidModeBytes)).toThrow(
      /Invalid catch-up snapshotMode: 2/,
    );
  });

  it('parses RoomBugBundle JSON safely and exposes shared protocol helpers without leaking internal codecs', () => {
    expect(() => parseRoomBugBundle(null)).toThrow(TypeError);
    expect(() => parseRoomBugBundle([])).toThrow(TypeError);

    const parsed = parseRoomBugBundle({
      roomId: 'alpha-room',
      simVersion: SIM_VERSION,
      seed: 4242,
      configHex: 'deadbeef',
      branchId: 2,
      currentTick: 120,
      replayStreamHex: '001122',
      desync: {
        branchId: 2,
        tick: 118,
        slotA: 1,
        slotB: 2,
        subsystem: 'economy',
        hashesA: {
          root: 6,
          slots: [1, 2, 3, 4, 5],
        },
        hashesB: {
          root: 77,
          slots: [1, 2, 99, 4, 5],
        },
      },
      safeSpots: [
        {
          id: 7,
          branchId: 2,
          tick: 90,
          reason: formatDisconnectSafeSpotReason(2),
          createdAt: 1700000000000,
        },
        { id: 'bad' },
      ],
    });
    expect(parsed).toEqual({
      roomId: 'alpha-room',
      simVersion: SIM_VERSION,
      seed: 4242,
      configHex: 'deadbeef',
      branchId: 2,
      currentTick: 120,
      replayStreamHex: '001122',
      desync: {
        branchId: 2,
        tick: 118,
        slotA: 1,
        slotB: 2,
        subsystem: 'economy',
        hashesA: {
          root: 6,
          slots: [1, 2, 3, 4, 5],
        },
        hashesB: {
          root: 77,
          slots: [1, 2, 99, 4, 5],
        },
      },
      safeSpots: [
        {
          id: 7,
          branchId: 2,
          tick: 90,
          reason: 'disconnect:slot-2',
          createdAt: 1700000000000,
        },
      ],
    });

    // Legacy bug-bundle JSON with named subsystem fields normalizes into StateDigest
    const parsedLegacy = parseRoomBugBundle({
      roomId: 'alpha-room',
      simVersion: SIM_VERSION,
      seed: 4242,
      configHex: 'deadbeef',
      branchId: 2,
      currentTick: 120,
      replayStreamHex: '001122',
      desync: {
        branchId: 2,
        tick: 118,
        slotA: 1,
        slotB: 2,
        subsystem: 'economy',
        hashesA: {
          units: 1,
          buildings: 2,
          economy: 3,
          rng: 4,
          flow: 5,
          root: 6,
        },
        hashesB: {
          units: 1,
          buildings: 2,
          economy: 99,
          rng: 4,
          flow: 5,
          root: 77,
        },
      },
      safeSpots: [],
    });
    expect(parsedLegacy.desync).toEqual(parsed.desync);

    // Shared protocolTypes helpers
    expect(MAX_ROOM_ID_LEN).toBe(32);
    expect(CLOSE_REASON_SUPERSEDED).toBe('Superseded by reconnect');
    expect(HEX_TOKEN_RE.test(TEST_FIXTURES.sessionToken)).toBe(true);
    expect(HEX_TOKEN_RE.test('not-hex')).toBe(false);
    expect(isPlainRecord({ ok: true })).toBe(true);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord([])).toBe(false);
    expect(countMaskBits(0)).toBe(0);
    expect(countMaskBits(0b1011)).toBe(3);
    expect(countMaskBits(0xffffffff)).toBe(32);
    expect(hasSlotInMask(0b0101, 1)).toBe(true);
    expect(hasSlotInMask(0b0101, 2)).toBe(false);
    expect(hasSlotInMask(0b0101, 3)).toBe(true);
    expect(hasSlotInMask(0xffffffff, 0)).toBe(false);
    expect(hasSlotInMask(0xffffffff, 33)).toBe(false);
    expect(formatDisconnectSafeSpotReason(3)).toBe('disconnect:slot-3');
    expect(parseDisconnectSafeSpotSlot('disconnect:slot-3')).toBe(3);
    expect(parseDisconnectSafeSpotSlot('disconnect:slot-0')).toBeNull();
    expect(parseDisconnectSafeSpotSlot('manual')).toBeNull();

    // Public barrel hygiene: internal codec helpers & dropped legacy symbols stay off protocol.ts
    expect('encodePlayerDirectoryRecords' in protocolBarrel).toBe(false);
    expect('assertU32' in protocolBarrel).toBe(false);
    expect('encodeServerTickFrameFromBlob' in protocolBarrel).toBe(false);
    expect('CATCHUP_BUNDLE_VERSION_V1' in protocolBarrel).toBe(false);
  });
});
