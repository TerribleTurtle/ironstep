import { describe, expect, it } from 'vitest';
import type { ReplayBugBundleResult } from '@terribleturtles/ironstep/runtime';
import { createStateDigest } from '@terribleturtles/ironstep/sim';
import type { LabDigestSlot } from './game/net/protocol.ts';
import type { LabConfig } from './game/sim/labSim.ts';
import {
  formatBudgetWarningPlain,
  formatPlainDesyncVerdict,
  parseLabInitialQuery,
} from './labViewController.ts';

describe('labViewController pure helpers', () => {
  it('parses default query parameters into Smooth Wi-Fi sandbox settings', () => {
    const parsed = parseLabInitialQuery('', () => 'lab-test');
    expect(parsed).toEqual({
      topology: 'sandbox',
      syncMode: 'rollback',
      tickHz: 30,
      autoInputDelay: true,
      p2pEnabled: false,
      autopilot: true,
      splitView: true,
      roomId: 'lab-test',
      userCustomizedRoom: false,
      activePreset: 'wifi',
      iceTestMode: 'stun',
      customConnectTimeoutMs: undefined,
      tamperGossipOnce: false,
      profile: { rttMs: 25, jitterMs: 5, lossPct: 0 },
    });
  });

  it('parses live 2-tab WebRTC smoke query parameters and clamps invalid values', () => {
    const parsed = parseLabInitialQuery(
      '?mode=live&room=rtc-turn-a&sync=lockstep&hz=20&p2p=1&autoDelay=0&autopilot=0&iceMode=turn&rtt=999&jitter=-10&loss=50&connectTimeoutMs=1500&tamperGossip=1',
      () => 'lab-unused',
    );
    expect(parsed).toEqual({
      topology: 'live',
      syncMode: 'lockstep',
      tickHz: 20,
      autoInputDelay: false,
      p2pEnabled: true,
      autopilot: false,
      splitView: false,
      roomId: 'rtc-turn-a',
      userCustomizedRoom: true,
      activePreset: 'custom',
      iceTestMode: 'turn',
      customConnectTimeoutMs: 1500,
      tamperGossipOnce: true,
      profile: { rttMs: 300, jitterMs: 0, lossPct: 25 },
    });

    // Unsupported tickHz, iceMode, and too-small connectTimeoutMs fall back safely
    const fallback = parseLabInitialQuery(
      '?mode=live&hz=60&iceMode=bogus&connectTimeoutMs=100',
      () => 'lab-fb',
    );
    expect(fallback.tickHz).toBe(30);
    expect(fallback.iceTestMode).toBe('stun');
    expect(fallback.customConnectTimeoutMs).toBeUndefined();
    expect(fallback.profile).toEqual({ rttMs: 0, jitterMs: 0, lossPct: 0 });
  });

  it('formats budget warnings and desync replay verdicts in plain language', () => {
    expect(
      formatBudgetWarningPlain({
        code: 'step_budget_exceeded',
        severity: 'warn',
        tick: 12,
        measured: 25,
        threshold: 20,
        message: 'step took 25ms',
      }),
    ).toBe('Slow frame math: step took 25ms [step_budget_exceeded]');

    expect(
      formatBudgetWarningPlain({
        code: 'snapshot_oversized',
        severity: 'warn',
        tick: 12,
        measured: 24000,
        threshold: 16384,
        message: 'snapshot 24000B',
      }),
    ).toBe('Oversized save state: snapshot 24000B [snapshot_oversized]');

    const cleanVerdict: ReplayBugBundleResult<LabConfig, LabDigestSlot> = {
      roomId: 'lab-test',
      simVersion: '0.1.0',
      seed: 1337,
      branchId: 0,
      commandCount: 8,
      config: { tickHz: 30, playerCount: 2 },
      verdict: 'clean',
      hasDrift: false,
      driftedSlots: [],
      driftedSubsystem: null,
      replayedTick: 40,
      summary: 'all matched',
      finalHashes: createStateDigest(1, 2, 3),
      desyncComparison: null,
      clientComparison: null,
    };
    expect(formatPlainDesyncVerdict(cleanVerdict)).toBe(
      'All clear — canonical replay matched both players cleanly. [clean]',
    );

    const driftVerdict: ReplayBugBundleResult<LabConfig, LabDigestSlot> = {
      ...cleanVerdict,
      verdict: 'client_drifted',
      hasDrift: true,
      driftedSlots: [1],
      driftedSubsystem: 'players',
      summary: 'slot 1 mismatch',
    };
    expect(formatPlainDesyncVerdict(driftVerdict)).toBe(
      'Caught! Player 1 drifted out of sync in "players" at tick 40. (slot 1 mismatch) [client_drifted]',
    );
  });
});
