import { describe, expect, it } from 'vitest';
import {
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  SIM_VERSION,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_OPEN_FIELD,
  WEAPON_PULSE_SHARD,
} from '../game/sim/config.ts';
import type { NullSwarmHudTelemetry } from '../game/sim/config.ts';
import { formatNullSwarmRunSummary } from './MatchScorecardDialog.ts';

function makeHud(overrides: Partial<NullSwarmHudTelemetry> = {}): NullSwarmHudTelemetry {
  return {
    tick: 4500,
    waveClockTicks: 4500,
    surgeWave: 5,
    matchStatus: MATCH_STATUS_DEFEAT,
    endlessMode: false,
    resolvedStageLayout: STAGE_LAYOUT_CORRIDOR_H,
    activeEnemies: 24,
    activeProjectiles: 8,
    activePickups: 12,
    totalKills: 340,
    bossDefeatedCount: 1,
    teamXp: 50,
    teamXpNext: 200,
    teamLevel: 9,
    rebootCharges: 1,
    totalReboots: 1,
    lastRebootTick: 3200,
    hasRestorePoint: true,
    latestRestoreTick: 4440,
    restoreAnchorTick: 4320,
    activeBoss: null,
    lastCrateReveal: null,
    runners: [
      {
        slot: 1,
        hp: 0,
        maxHp: 100,
        dashCooldownTicks: 0,
        rebootShieldTicks: 0,
        lagShieldTicks: 0,
        lagShieldCooldownTicks: 0,
        upgradeLevel: 9,
        pendingDrafts: 0,
        alive: false,
        facingX: 1024,
        facingY: 0,
        anchorX: 0,
        anchorY: 0,
        anchorHp: 80,
        evolvedWeaponMask: 1 << WEAPON_PULSE_SHARD,
        weaponLevels: [6, 3, 0, 0, 0, 0],
        passiveLevels: [0, 0, 0, 1],
        draftOffers: [],
      },
    ],
    ...overrides,
  };
}

describe('MatchScorecardDialog formatNullSwarmRunSummary', () => {
  it('formats a Solo defeat summary with stage, evolved arsenal, and seed', () => {
    const summary = formatNullSwarmRunSummary({
      hud: makeHud(),
      localSlot: 1,
      seed: 1337,
      isCoop: false,
    });

    expect(summary).toContain(`Null Swarm Run Summary (v${SIM_VERSION})`);
    expect(summary).toContain('Outcome: SQUAD DOWN');
    expect(summary).toContain('Mode: Solo · Horizontal Corridor');
    expect(summary).toContain('Time Survived: 02:30');
    expect(summary).toContain('Surge Reached: Surge 5');
    expect(summary).toContain('Enemies Defeated: 340');
    expect(summary).toContain('Bosses Cleared: 1');
    expect(summary).toContain('Team Level: Lvl 9');
    expect(summary).toContain('System Reboots: 1 used · 1 left');
    expect(summary).toContain('Active Arsenal: ★');
    expect(summary).toContain('Run Seed: 1337');
  });

  it('formats a Co-op Endless victory summary cleanly', () => {
    const base = makeHud({
      matchStatus: MATCH_STATUS_VICTORY,
      endlessMode: true,
      surgeWave: 11,
      resolvedStageLayout: STAGE_LAYOUT_OPEN_FIELD,
      waveClockTicks: 9000,
    });
    const firstRunner = base.runners[0];
    expect(firstRunner).toBeDefined();
    if (firstRunner === undefined) return;
    const summary = formatNullSwarmRunSummary({
      hud: {
        ...base,
        runners: [
          firstRunner,
          { ...firstRunner, slot: 2, alive: true, hp: 90 },
        ],
      },
      localSlot: 2,
      seed: 42069,
      isCoop: true,
    });

    expect(summary).toContain('Outcome: CLIMAX CLEARED');
    expect(summary).toContain('Mode: Co-op (2P) · Open Field');
    expect(summary).toContain('Time Survived: 05:00');
    expect(summary).toContain('Surge Reached: Surge 11 (ENDLESS)');
    expect(summary).toContain('Run Seed: 42069');
  });
});
