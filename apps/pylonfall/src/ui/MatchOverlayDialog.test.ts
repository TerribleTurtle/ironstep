import { describe, expect, it } from 'vitest';
import {
  MATCH_CONFIG,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SIM_VERSION,
  STANDARD_CONFIG,
} from '../game/sim/config.ts';
import type { RoomClientState } from '../game/net/roomClient.ts';
import { formatPylonFallRunSummary } from './MatchOverlayDialog.ts';

describe('MatchOverlayDialog formatPylonFallRunSummary', () => {
  it('formats a structured Solo defeat summary with all scorecard fields', () => {
    const summary = formatPylonFallRunSummary({
      matchStatus: MATCH_STATUS_DEFEAT,
      wave: 3,
      waveCount: 5,
      phaseLabel: 'Armored',
      displayTick: 3200,
      durationTicks: MATCH_CONFIG.durationTicks,
      coreHp: 0,
      coreMaxHp: 5000,
      coreDamageTaken: 5000,
      totalKilled: 612,
      peakIncomePerSec: 46,
      buildingsDestroyed: 14,
      pylonsLost: 3,
      seed: 1337,
      isRemote: false,
      lastKnownMinTick: 0,
      coopState: undefined,
    });

    expect(summary).toContain(`Pylon Fall Run Summary (v${SIM_VERSION})`);
    expect(summary).toContain('Outcome: DEFEAT');
    expect(summary).toContain('Mode: Solo');
    expect(summary).toContain('Time Survived: 2:40 / 5:00');
    expect(summary).toContain('Wave Reached: 3 / 5 (Armored)');
    expect(summary).toContain('Enemies Defeated: 612');
    expect(summary).toContain('Peak Income/s: +46/s');
    expect(summary).toContain('Buildings / Pylons Lost: 14 / 3');
    expect(summary).toContain('Map Seed: 1337');
  });

  it('formats a Co-op victory summary with connected room player count and role', () => {
    const coopState: RoomClientState = {
      phase: 'connected',
      roomId: 'demo-room',
      slot: 1,
      role: 'host',
      playerUid: 'p1',
      connectedPlayerCount: 2,
      connectedMask: 0b11,
      uploaderSlot: 1,
      seed: 4242,
      config: { ...STANDARD_CONFIG, playerCount: 4 },
      branchId: 1,
      serverTick: 6000,
      appliedTick: 6000,
      paused: true,
      pausedBySlot: 0,
      matchStatus: MATCH_STATUS_VICTORY,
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
    };

    const summary = formatPylonFallRunSummary({
      matchStatus: MATCH_STATUS_VICTORY,
      wave: 5,
      waveCount: 5,
      phaseLabel: 'Climax',
      displayTick: 6000,
      durationTicks: 6000,
      coreHp: 4200,
      coreMaxHp: 5000,
      coreDamageTaken: 800,
      totalKilled: 2450,
      peakIncomePerSec: 84,
      buildingsDestroyed: 5,
      pylonsLost: 1,
      seed: 4242,
      isRemote: true,
      lastKnownMinTick: 0,
      coopState,
    });

    expect(summary).toContain('Outcome: VICTORY');
    expect(summary).toContain('Mode: Co-op (2/4, host)');
    expect(summary).toContain('Map Seed: 4242');
  });
});
