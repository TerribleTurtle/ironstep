import { describe, expect, it, vi } from 'vitest';
import {
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
} from '../game/sim/config.ts';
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
});
