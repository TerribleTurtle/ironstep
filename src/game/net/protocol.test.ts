import { describe, expect, it } from 'vitest';
import {
  BUILDING_PYLON,
  BUILDING_WALL,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_VICTORY,
  SIM_VERSION,
  STANDARD_CONFIG,
  createCompetitiveConfig,
  createPlaceBuildingCmd,
  createRemoveBuildingCmd,
  createSpawnSwarmCmd,
} from '../sim/config.ts';
import { createSwarmSim } from '../sim/swarmSim.ts';
import {
  WS_SUBPROTOCOL_V1,
  buildClientWsProtocols,
  decodeCatchupBundle,
  decodeClientWsFrame,
  decodeServerWsFrame,
  encodeCatchupBundle,
  encodeClientCommandsFrame,
  encodeClientContinueSandboxFrame,
  encodeClientHeartbeatFrame,
  encodeClientPauseFrame,
  encodeClientRewindVoteFrame,
  encodeClientSnapshotUploadFrame,
  encodeServerDesyncAlertFrame,
  encodeServerErrorFrame,
  encodeServerHashCheckFrame,
  encodeServerPauseStateFrame,
  encodeServerPeerRosterFrame,
  encodeServerRemoteBranchFrame,
  encodeServerRewindProposalFrame,
  encodeServerSafeSpotFrame,
  encodeServerTickFrame,
  encodeServerWelcomeFrame,
  expandCatchupTickEntries,
  extractWsSessionToken,
  findFirstDivergingSubsystem,
  isValidRoomId,
} from './protocol.ts';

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
        units: 0x11111111,
        buildings: 0x22222222,
        economy: 0x33333333,
        rng: 0x44444444,
        flow: 0x55555555,
        root: 0xabcdef01,
      },
    });
    expect(decodeClientWsFrame(hbBytes)).toEqual({
      type: 'heartbeat',
      branchId: 2,
      tick: 80,
      matchStatus: MATCH_STATUS_VICTORY,
      hashes: {
        units: 0x11111111,
        buildings: 0x22222222,
        economy: 0x33333333,
        rng: 0x44444444,
        flow: 0x55555555,
        root: 0xabcdef01,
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
      units: 10,
      buildings: 20,
      economy: 30,
      rng: 40,
      flow: 50,
      root: 60,
    };
    expect(findFirstDivergingSubsystem(base, { ...base })).toBeNull();
    expect(
      findFirstDivergingSubsystem(base, { ...base, economy: 99, root: 77 }),
    ).toEqual({
      name: 'economy',
      code: 3,
      hashA: 30,
      hashB: 99,
    });
  });
});
