import { describe, expect, it, vi } from 'vitest';
import {
  MATCH_STATUS_ACTIVE,
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
  STANDARD_CONFIG,
  createCompetitiveConfig,
} from '../game/sim/config.ts';
import {
  resolveP2pPreference,
  summarizeNetTransport,
} from '@terribleturtles/ironstep/net';
import { PYLONFALL_P2P_MAX_PLAYERS } from '../game/net/roomClient.ts';
import {
  computeLobbyCountdownRemainingMs,
  formatReadyWaveBriefing,
  parseUserSeedInput,
  resolvePresetId,
} from './PreMatchStagingCard.ts';

describe('PreMatchStagingCard helpers', () => {
  it('parses user seed input with digit stripping, u32 wrapping, and zero floor', () => {
    expect(parseUserSeedInput('')).toBeNull();
    expect(parseUserSeedInput('abc-!')).toBeNull();
    expect(parseUserSeedInput('0')).toBe(1);
    expect(parseUserSeedInput('0000')).toBe(1);
    expect(parseUserSeedInput('1337')).toBe(1337);
    expect(parseUserSeedInput('seed #42,001')).toBe(42001);
    expect(parseUserSeedInput('4294967296')).toBe(1);
  });

  it('resolves valid preset IDs and falls back to standard', () => {
    expect(resolvePresetId(PRESET_LARGE)).toBe(PRESET_LARGE);
    expect(resolvePresetId(PRESET_STRESS)).toBe(PRESET_STRESS);
    expect(resolvePresetId(PRESET_STANDARD)).toBe(PRESET_STANDARD);
    expect(resolvePresetId(999)).toBe(PRESET_STANDARD);
  });

  it('computes lobby countdown remaining milliseconds cleanly', () => {
    expect(
      computeLobbyCountdownRemainingMs({
        inLobby: false,
        readyMask: 0,
        countdownMs: 5000,
        countdownSyncedAtMs: 0,
      }),
    ).toBe(0);
    expect(
      computeLobbyCountdownRemainingMs({
        inLobby: true,
        readyMask: 0,
        countdownMs: 0,
        countdownSyncedAtMs: 1000,
      }),
    ).toBe(0);

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      expect(
        computeLobbyCountdownRemainingMs({
          inLobby: true,
          readyMask: 0b11,
          countdownMs: 5000,
          countdownSyncedAtMs: 8500,
        }),
      ).toBe(3500);
      expect(
        computeLobbyCountdownRemainingMs({
          inLobby: true,
          readyMask: 0b11,
          countdownMs: 2000,
          countdownSyncedAtMs: 5000,
        }),
      ).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('formats the Wave 1 briefing line with start guidance', () => {
    const briefing = formatReadyWaveBriefing();
    expect(briefing).toContain('Wave 1 strikes');
    expect(briefing).toContain('Start (Space)');
  });

  it('defaults P2P to off, honors ?p2p=1 override, and auto-clamps 5-8P and spectators to RELAY', () => {
    expect(resolveP2pPreference('', null)).toBe(false);
    expect(resolveP2pPreference('', '1')).toBe(true);
    expect(resolveP2pPreference('?p2p=1', '0')).toBe(true);
    expect(resolveP2pPreference('?p2p=0', '1')).toBe(false);

    const makeCoopState = (playerCount: number, role: 'host' | 'guest' | 'spectator') => ({
      phase: 'connected' as const,
      roomId: 'canyon-p2p1',
      slot: role === 'spectator' ? 0 : 1,
      role,
      playerUid: 'uid-1',
      connectedPlayerCount: 2,
      connectedMask: 0b11,
      uploaderSlot: 1,
      seed: 1337,
      config: createCompetitiveConfig(STANDARD_CONFIG, playerCount),
      branchId: 0,
      serverTick: 0,
      appliedTick: 0,
      paused: true,
      pausedBySlot: 0,
      matchStatus: MATCH_STATUS_ACTIVE,
      spectatorCount: role === 'spectator' ? 1 : 0,
      players: [],
      usedSnapshotFallback: false,
      hydratedSnapshotTick: null,
      latestSafeSpots: [],
      rewindProposal: null,
      desyncAlert: null,
      lobby: { inLobby: true, readyMask: 0, countdownMs: 0, countdownSyncedAtMs: 0 },
      lastError: null,
    });

    const p2pLinks = [
      { slot: 1, connected: true, status: 'nominal' as const, transport: 'p2p' as const, rttMs: 12, jitterMs: 2, lastConfirmedTick: 0, ticksBehind: 0 },
      { slot: 2, connected: true, status: 'nominal' as const, transport: 'p2p' as const, rttMs: 16, jitterMs: 2, lastConfirmedTick: 0, ticksBehind: 0 },
    ];
    expect(
      summarizeNetTransport(makeCoopState(4, 'host'), p2pLinks, {
        p2pEnabled: true,
        maxP2pPlayers: PYLONFALL_P2P_MAX_PLAYERS,
        playerCount: 4,
      }),
    ).toMatchObject({
      mode: 'p2p',
      label: 'P2P',
      clampedReason: null,
    });
    expect(
      summarizeNetTransport(makeCoopState(4, 'host'), p2pLinks, {
        p2pEnabled: false,
        maxP2pPlayers: PYLONFALL_P2P_MAX_PLAYERS,
        playerCount: 4,
      }),
    ).toMatchObject({
      mode: 'relay',
      label: 'RELAY',
      clampedReason: null,
    });
    expect(
      summarizeNetTransport(makeCoopState(5, 'host'), p2pLinks, {
        p2pEnabled: true,
        maxP2pPlayers: PYLONFALL_P2P_MAX_PLAYERS,
        playerCount: 5,
      }),
    ).toMatchObject({
      mode: 'relay',
      label: 'RELAY',
      clampedReason: 'team_size',
    });
    expect(
      summarizeNetTransport(makeCoopState(2, 'spectator'), p2pLinks, {
        p2pEnabled: true,
        maxP2pPlayers: PYLONFALL_P2P_MAX_PLAYERS,
        playerCount: 2,
      }),
    ).toMatchObject({
      mode: 'relay',
      label: 'RELAY',
      clampedReason: 'spectator',
    });
  });
});
