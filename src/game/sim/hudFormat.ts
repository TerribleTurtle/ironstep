import { SIM_TICK_HZ } from '../../engine/sim/types.ts';
import {
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MIN_PLAYER_COUNT,
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
  SPAWN_FRONT_ALL,
  SPAWN_FRONT_EAST,
  SPAWN_FRONT_EAST_WEST,
  SPAWN_FRONT_NORTH,
  SPAWN_FRONT_NORTH_SOUTH,
  SPAWN_FRONT_SOUTH,
  SPAWN_FRONT_WEST,
  TELEGRAPH_CONFIG,
  WAVE_PHASE_COUNT,
  WAVE_SPAWN_BURSTS,
  getUnitDef,
  scaleWaveGroupCount,
} from './config.ts';
import type {
  PresetId,
  SpawnFrontId,
  SwarmHudTelemetry,
  SwarmSimConfig,
  WaveBurstDef,
} from './config.ts';

/** Human-readable directional labels for HUD wave forecast chips. */
export const SPAWN_FRONT_LABELS = {
  [SPAWN_FRONT_ALL]: 'ALL FRONTS',
  [SPAWN_FRONT_NORTH]: 'NORTH',
  [SPAWN_FRONT_EAST]: 'EAST',
  [SPAWN_FRONT_SOUTH]: 'SOUTH',
  [SPAWN_FRONT_WEST]: 'WEST',
  [SPAWN_FRONT_EAST_WEST]: 'EAST + WEST',
  [SPAWN_FRONT_NORTH_SOUTH]: 'NORTH + SOUTH',
} as const satisfies Record<SpawnFrontId, string>;

export const PRESET_DISPLAY_ORDER = [
  PRESET_STANDARD,
  PRESET_LARGE,
  PRESET_STRESS,
] as const satisfies readonly PresetId[];

/** Deterministic integer MM:SS clock formatter for 20 Hz simulation ticks. */
export function formatMatchClock(ticks: number): string {
  const safeTicks = ticks > 0 ? ticks : 0;
  const totalSeconds = Math.trunc(safeTicks / SIM_TICK_HZ);
  const minutes = Math.trunc(totalSeconds / MATCH_CONFIG.secondsPerMinute);
  const seconds = totalSeconds % MATCH_CONFIG.secondsPerMinute;
  const secStr =
    seconds < MATCH_CONFIG.doubleDigitThreshold ? `0${seconds}` : String(seconds);
  return `${minutes}:${secStr}`;
}

/** Check whether a scheduled burst lies inside the active pre-burst telegraph lead window. */
export function isWaveBurstTelegraphed(
  burst: WaveBurstDef,
  currentTick: number,
): boolean {
  const remaining = burst.triggerTick - currentTick;
  return remaining >= 0 && remaining <= TELEGRAPH_CONFIG.leadTicks;
}

/**
 * Format an arbitrary scheduled wave burst into a concise directional HUD forecast string,
 * e.g. `IN 0:15 · NORTH · 32 Swarmers` or `IN 0:12 · EAST · 44 Swarmers + 8 Runners`.
 * Scales group counts deterministically via `scaleWaveGroupCount` for co-op `playerCount` (`1..8`).
 */
export function formatWaveBurstForecast(
  burst: WaveBurstDef,
  ticksRemaining: number,
  playerCount: number = MIN_PLAYER_COUNT,
): string {
  const safeRemaining = ticksRemaining > 0 ? ticksRemaining : 0;
  const frontLabel = SPAWN_FRONT_LABELS[burst.front];
  const groupParts: string[] = [];
  for (let i = 0; i < burst.groups.length; i++) {
    const g = burst.groups[i];
    if (g === undefined || g.count <= 0) continue;
    const scaledCount = scaleWaveGroupCount(g.count, playerCount);
    if (scaledCount <= 0) continue;
    const def = getUnitDef(g.unitKind);
    groupParts.push(`${scaledCount} ${scaledCount === 1 ? def.label : def.pluralLabel}`);
  }
  const summary = groupParts.length > 0 ? groupParts.join(' + ') : 'Swarm';
  return `IN ${formatMatchClock(safeRemaining)} · ${frontLabel} · ${summary}`;
}

export function createInitialHudTelemetry(config: SwarmSimConfig): SwarmHudTelemetry {
  const hasBurst = config.waveDirectorEnabled && WAVE_SPAWN_BURSTS.length > 0;
  return {
    credits: config.startingCredits,
    incomePerSec: config.passiveIncomePerSec,
    coreHp: config.coreMaxHp,
    coreMaxHp: config.coreMaxHp,
    poweredBuildings: 0,
    drainingBuildings: 0,
    unpoweredBuildings: 0,
    activeExtractors: 0,
    wave: 1,
    waveCount: WAVE_PHASE_COUNT,
    matchStatus: MATCH_STATUS_ACTIVE,
    matchEndTick: 0,
    matchDurationTicks: MATCH_CONFIG.durationTicks,
    nextBurstIndex: hasBurst ? 0 : -1,
    totalSpawned: 0,
    totalKilled: 0,
    buildingsBuilt: 0,
    buildingsDestroyed: 0,
    wallsBuilt: 0,
    wallsDestroyed: 0,
    peakIncomePerSec: config.passiveIncomePerSec,
    coreDamageTaken: 0,
    pylonsLost: 0,
  };
}
