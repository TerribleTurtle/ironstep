import { describe, expect, it } from 'vitest';
import { summarizeNetTransport } from '@terribleturtles/ironstep/net';
import type { NullSwarmRoomState } from '../game/net/roomClient.ts';
import {
  MATCH_STATUS_ACTIVE,
  STAGE_LAYOUT_OPEN_FIELD,
  createDefaultNullSwarmConfig,
} from '../game/sim/config.ts';
import { formatPauseRoomInfo } from './PauseSettingsDialog.ts';

function makeRoomState(
  overrides: Partial<NullSwarmRoomState> = {},
): NullSwarmRoomState {
  return {
    phase: 'connected',
    roomId: 'null-xy78',
    slot: 1,
    role: 'host',
    playerUid: 'uid-1',
    connectedPlayerCount: 2,
    connectedMask: 0b11,
    uploaderSlot: 1,
    seed: 1337,
    config: createDefaultNullSwarmConfig({
      playerCount: 2,
      stageLayout: STAGE_LAYOUT_OPEN_FIELD,
    }),
    branchId: 1,
    serverTick: 900,
    appliedTick: 900,
    paused: false,
    pausedBySlot: 0,
    matchStatus: MATCH_STATUS_ACTIVE,
    spectatorCount: 0,
    players: [],
    usedSnapshotFallback: false,
    hydratedSnapshotTick: null,
    latestSafeSpots: [],
    rewindProposal: null,
    desyncAlert: null,
    lobby: {
      inLobby: false,
      readyMask: 0,
      countdownMs: 0,
      countdownSyncedAtMs: 0,
    },
    lastError: null,
    ...overrides,
  };
}

describe('PauseSettingsDialog formatPauseRoomInfo', () => {
  it('formats solo and connecting fallback statuses with no safe spot', () => {
    expect(formatPauseRoomInfo(null)).toEqual({
      infoText: '1P Solo · 30 Hz',
      safeSpotTick: null,
      safeSpotLabel: null,
    });
    expect(formatPauseRoomInfo(makeRoomState({ phase: 'connecting' }))).toEqual({
      infoText: 'Connecting to Co-op Relay...',
      safeSpotTick: null,
      safeSpotLabel: null,
    });
  });

  it('formats connected room telemetry and exposes the latest safe spot tick', () => {
    expect(formatPauseRoomInfo(makeRoomState())).toEqual({
      infoText: 'Room null-xy78 · P1 (2/2) · Open Field',
      safeSpotTick: null,
      safeSpotLabel: null,
    });

    const withSafeSpots = makeRoomState({
      latestSafeSpots: [
        { id: 1, tick: 300, branchId: 1, reason: 'surge-1', createdAt: 10000 },
        { id: 2, tick: 750, branchId: 1, reason: 'surge-2', createdAt: 25000 },
      ],
    });
    expect(formatPauseRoomInfo(withSafeSpots)).toEqual({
      infoText: 'Room null-xy78 · P1 (2/2) · Open Field',
      safeSpotTick: 750,
      safeSpotLabel: 'Safe-Spot @t750',
    });
  });

  it('clamps spectator and disabled P2P sessions to RELAY transport badge', () => {
    const peerLinks = [
      { slot: 1, connected: true, status: 'nominal' as const, transport: 'p2p' as const, rttMs: 10, jitterMs: 1, lastConfirmedTick: 10, ticksBehind: 0 },
      { slot: 2, connected: true, status: 'nominal' as const, transport: 'p2p' as const, rttMs: 15, jitterMs: 2, lastConfirmedTick: 10, ticksBehind: 0 },
    ];
    expect(
      summarizeNetTransport(makeRoomState(), peerLinks, { p2pEnabled: false })
        .label,
    ).toBe('RELAY');
    expect(
      summarizeNetTransport(
        makeRoomState({ role: 'spectator', slot: 0 }),
        peerLinks,
        { p2pEnabled: true },
      ).label,
    ).toBe('RELAY');
  });
});
