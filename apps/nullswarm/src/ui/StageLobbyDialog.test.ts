import { describe, expect, it } from 'vitest';
import {
  buildInviteRoomUrl,
  formatLobbyCountdown,
  generateInviteRoomId,
  parseLobbyPlayerCount,
  parseStageSeed,
} from './StageLobbyDialog.ts';

describe('StageLobbyDialog helpers', () => {
  it('generates valid 4-character invite room codes and builds shareable URLs', () => {
    const id = generateInviteRoomId();
    expect(id).toMatch(/^null-[abcdefghjkmnpqrstuvwxyz23456789]{4}$/);
    expect(
      buildInviteRoomUrl('null-ab23', 'https://nullswarm.terribleturtles.dev', '/'),
    ).toBe('https://nullswarm.terribleturtles.dev/?room=null-ab23');
    expect(
      buildInviteRoomUrl('room a+b', 'https://example.com', '/play'),
    ).toBe('https://example.com/play?room=room%20a%2Bb');
  });

  it('parses valid stage seeds and falls back safely for empty/invalid inputs', () => {
    expect(parseStageSeed('42069', 1337)).toBe(42069);
    expect(parseStageSeed('  99  ', 1337)).toBe(99);
    expect(parseStageSeed('', 1337)).toBe(1337);
    expect(parseStageSeed('-5', 1337)).toBe(1337);
    expect(parseStageSeed('0', 1337)).toBe(1337);
    expect(parseStageSeed('abc', 0)).toBe(1);
  });

  it('clamps squad player count strings to 2..4 with 2P fallback', () => {
    expect(parseLobbyPlayerCount('2')).toBe(2);
    expect(parseLobbyPlayerCount('3')).toBe(3);
    expect(parseLobbyPlayerCount('4')).toBe(4);
    expect(parseLobbyPlayerCount('1')).toBe(2);
    expect(parseLobbyPlayerCount('5')).toBe(2);
    expect(parseLobbyPlayerCount('bad')).toBe(2);
  });

  it('formats lobby countdown states for active countdown, zero-remaining deploy, and idle host/guest', () => {
    expect(formatLobbyCountdown(3000, 1000, 1400, true)).toEqual({
      active: true,
      remainingSec: 3,
      text: 'Launching in 3s...',
    });
    expect(formatLobbyCountdown(3000, 1000, 4500, false)).toEqual({
      active: true,
      remainingSec: 0,
      text: 'Deploying squad...',
    });
    expect(formatLobbyCountdown(0, 0, 5000, true)).toEqual({
      active: false,
      remainingSec: 0,
      text: 'Waiting for squad · Ready up or press Deploy Now',
    });
    expect(formatLobbyCountdown(0, 0, 5000, false)).toEqual({
      active: false,
      remainingSec: 0,
      text: 'Waiting for squad · Click Ready to start countdown',
    });
  });
});
