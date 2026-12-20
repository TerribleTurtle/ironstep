import { FNV1A_OFFSET_BASIS, fnv1aU32 } from '../../engine/sim/hash.ts';
import type { StateDigest } from '../../engine/sim/types.ts';
import {
  MAX_SWMR_FINAL_TICK,
  decodeSwmrReplay,
  encodeSwmrReplay,
  inspectSwmrHeader,
  isValidSemver,
  swarmConfigsEqual,
} from './codec.ts';
import type { SwmrReplay, SwmrReplayHeader } from './codec.ts';
import {
  MAP_LAYOUT_CANYON,
  MATCH_CONFIG,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  PRESET_DEFS,
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
  RULE_FLAG_NONE,
  SIM_VERSION,
  createCompetitiveConfig,
} from './config.ts';
import type {
  MapLayoutId,
  MatchStatus,
  PresetId,
  SwarmCommand,
  SwarmSimConfig,
} from './config.ts';
import { createSwarmSim, inspectSnapshotHeader } from './swarmSim.ts';

const CHALLENGE_SEED_PREFIX = 'pylonfall:challenge:v1:' as const;
const DAILY_CHALLENGE_RE = /^daily-(\d{4})-(\d{2})-(\d{2})$/;
const WEEKLY_CHALLENGE_RE = /^weekly-(\d{4})-W(\d{2})$/;

export const SCORE_WEIGHTS = {
  victoryBonus: 1_000_000,
  perTickSurvived: 50,
  perRemainingCoreHp: 40,
  perEnemyKilled: 25,
  perPeakIncomePerSec: 100,
  perPylonLostPenalty: 150,
  perBuildingDestroyedPenalty: 25,
} as const;

export interface LegacySubsystemHashes {
  readonly units: number;
  readonly buildings: number;
  readonly economy: number;
  readonly rng: number;
  readonly flow: number;
  readonly root: number;
}

/**
 * Normalize either a canonical `StateDigest` or a legacy frozen R2 archive
 * `{ units, buildings, economy, rng, flow, root }` hash object (`sim/v0.2.0.js`, `sim/v0.3.0.js`)
 * into a canonical fixed-width `StateDigest`.
 */
export function normalizeHeadlessStateDigest(
  raw: StateDigest | LegacySubsystemHashes,
): StateDigest {
  if ('slots' in raw) {
    return {
      root: raw.root >>> 0,
      slots: [
        (raw.slots[0] ?? 0) >>> 0,
        (raw.slots[1] ?? 0) >>> 0,
        (raw.slots[2] ?? 0) >>> 0,
        (raw.slots[3] ?? 0) >>> 0,
        (raw.slots[4] ?? 0) >>> 0,
      ],
    };
  }
  return {
    root: raw.root >>> 0,
    slots: [
      raw.units >>> 0,
      raw.buildings >>> 0,
      raw.economy >>> 0,
      raw.rng >>> 0,
      raw.flow >>> 0,
    ],
  };
}

export interface ReplayExportStateInput {
  readonly tick: number;
  readonly branchId: number;
  readonly minReplayableTick: number;
  readonly hashes: StateDigest;
  readonly snapshot: Uint8Array;
  readonly commands?: readonly SwarmCommand[];
}

export interface HeadlessSimStateView {
  readonly tick: number;
  readonly matchStatus: MatchStatus;
  readonly matchEndTick: number;
  readonly wave: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly totalKilled: number;
  readonly totalSpawned: number;
  readonly peakIncomePerSec: number;
  readonly coreDamageTaken: number;
  readonly buildingsBuilt: number;
  readonly buildingsDestroyed: number;
  readonly pylonsLost: number;
  readonly credits: number;
}

export interface HeadlessSimInstance {
  init(seed: number, config: SwarmSimConfig): void;
  step(tick: number, commands: readonly SwarmCommand[]): void;
  hash(): StateDigest | LegacySubsystemHashes;
  getState(): HeadlessSimStateView;
}

export interface HeadlessSimBundle {
  readonly SIM_VERSION: string;
  createSwarmSim(): HeadlessSimInstance;
}

export type HeadlessSimBundleResolver = (
  simVersion: string,
) => Promise<HeadlessSimBundle | null> | HeadlessSimBundle | null;

export const CURRENT_HEADLESS_SIM_BUNDLE: HeadlessSimBundle = Object.freeze({
  SIM_VERSION,
  createSwarmSim: () => createSwarmSim(),
});

export interface CompetitiveScoreMetrics {
  readonly matchStatus: MatchStatus;
  readonly finalTick: number;
  readonly coreHp: number;
  readonly totalKilled: number;
  readonly peakIncomePerSec: number;
  readonly buildingsDestroyed: number;
  readonly pylonsLost: number;
}

export interface HeadlessReplaySummary {
  readonly simVersion: string;
  readonly executedSimVersion: string;
  readonly seed: number;
  readonly config: SwarmSimConfig;
  readonly branchId: number;
  readonly finalTick: number;
  readonly claimedRootHash: number;
  readonly actualHashes: StateDigest;
  readonly rootHashMatches: boolean;
  readonly matchStatus: MatchStatus;
  readonly matchEndTick: number;
  readonly wave: number;
  readonly coreHp: number;
  readonly coreMaxHp: number;
  readonly totalKilled: number;
  readonly totalSpawned: number;
  readonly peakIncomePerSec: number;
  readonly coreDamageTaken: number;
  readonly buildingsBuilt: number;
  readonly buildingsDestroyed: number;
  readonly pylonsLost: number;
  readonly credits: number;
  readonly commandCount: number;
  readonly score: number;
}

export interface RunHeadlessReplayOptions {
  readonly bundle?: HeadlessSimBundle;
  readonly maxTicks?: number;
}

export type ChallengeCadence = 'daily' | 'weekly';

export interface ChallengeDefinition {
  readonly challengeId: string;
  readonly cadence: ChallengeCadence;
  readonly periodKey: string;
  readonly simVersion: string;
  readonly seed: number;
  readonly config: SwarmSimConfig;
}

export interface ResolveChallengeOptions {
  readonly simVersion?: string;
  readonly presetId?: PresetId;
  readonly mapLayoutId?: MapLayoutId;
  readonly playerCount?: number;
}

export type CompetitiveVerifyFailureCode =
  | 'invalid_replay'
  | 'non_competitive_rules'
  | 'config_mismatch'
  | 'challenge_seed_mismatch'
  | 'sim_version_mismatch'
  | 'unsupported_sim_version'
  | 'invalid_player_slot'
  | 'invalid_tick_bounds'
  | 'match_incomplete'
  | 'root_hash_mismatch'
  | 'claimed_score_mismatch';

export type CompetitiveVerifyResult =
  | {
      readonly verified: true;
      readonly replay: SwmrReplayHeader;
      readonly summary: HeadlessReplaySummary;
      readonly score: number;
    }
  | {
      readonly verified: false;
      readonly reason: CompetitiveVerifyFailureCode;
      readonly message: string;
    };

export interface VerifyCompetitiveReplayOptions {
  readonly challenge?: ChallengeDefinition;
  readonly expectedConfig?: SwarmSimConfig;
  readonly expectedSeed?: number;
  readonly claimedScore?: number;
  readonly maxFinalTick?: number;
  readonly resolveSimBundle?: HeadlessSimBundleResolver;
}

export interface VerifyCompetitiveReplaySyncOptions {
  readonly challenge?: ChallengeDefinition;
  readonly expectedConfig?: SwarmSimConfig;
  readonly expectedSeed?: number;
  readonly claimedScore?: number;
  readonly maxFinalTick?: number;
  readonly bundle?: HeadlessSimBundle;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Runtime contract check for dynamically loaded `dist/sim/v<semver>.js` headless ES bundles.
 */
export function isHeadlessSimBundle(candidate: unknown): candidate is HeadlessSimBundle {
  if (!isObjectRecord(candidate)) {
    return false;
  }
  const simVersion = candidate['SIM_VERSION'];
  const createFn = candidate['createSwarmSim'];
  return (
    typeof simVersion === 'string' &&
    isValidSemver(simVersion) &&
    typeof createFn === 'function'
  );
}

/**
 * Compute deterministic integer leaderboard score for a completed competitive run.
 * Every Victory strictly outranks every Defeat (`victoryBonus = 1,000,000`).
 */
export function computeCompetitiveScore(metrics: CompetitiveScoreMetrics): number {
  const victoryBonus =
    metrics.matchStatus === MATCH_STATUS_VICTORY ? SCORE_WEIGHTS.victoryBonus : 0;
  const survivedScore =
    Math.max(0, Math.trunc(metrics.finalTick)) * SCORE_WEIGHTS.perTickSurvived;
  const coreScore =
    metrics.matchStatus === MATCH_STATUS_VICTORY
      ? Math.max(0, Math.trunc(metrics.coreHp)) * SCORE_WEIGHTS.perRemainingCoreHp
      : 0;
  const killScore =
    Math.max(0, Math.trunc(metrics.totalKilled)) * SCORE_WEIGHTS.perEnemyKilled;
  const incomeScore =
    Math.max(0, Math.trunc(metrics.peakIncomePerSec)) *
    SCORE_WEIGHTS.perPeakIncomePerSec;
  const lossPenalty =
    Math.max(0, Math.trunc(metrics.pylonsLost)) * SCORE_WEIGHTS.perPylonLostPenalty +
    Math.max(0, Math.trunc(metrics.buildingsDestroyed)) *
      SCORE_WEIGHTS.perBuildingDestroyedPenalty;

  const raw =
    victoryBonus + survivedScore + coreScore + killScore + incomeScore - lossPenalty;
  return raw > 0 ? raw : 0;
}

/**
 * Build an `SWMR` binary replay directly from `exportState({ includeCommands: true })`.
 * Filters commands strictly to `1..exported.tick` so backward scrubber seeks and unstepped
 * next-tick commands never pollute the `0..finalTick` replay stream.
 */
export function exportSwmrReplayFromState(
  exported: ReplayExportStateInput,
): Uint8Array {
  if (exported.minReplayableTick !== 0) {
    throw new Error(
      `Cannot export full tick-0 SWMR replay from a snapshot-hydrated session (minReplayableTick=${exported.minReplayableTick})`,
    );
  }
  if (exported.commands === undefined) {
    throw new Error(
      'exportSwmrReplayFromState requires exportState({ includeCommands: true })',
    );
  }

  const snapHeader = inspectSnapshotHeader(exported.snapshot);
  const finalTick = exported.tick >>> 0;
  if ((snapHeader.tick >>> 0) !== finalTick) {
    throw new Error(
      `Exported snapshot tick (${snapHeader.tick}) does not match exported state tick (${finalTick})`,
    );
  }

  const effectiveCommands: SwarmCommand[] = [];
  for (let i = 0; i < exported.commands.length; i++) {
    const cmd = exported.commands[i];
    if (cmd === undefined) continue;
    const t = cmd.tick >>> 0;
    if (t >= 1 && t <= finalTick) {
      effectiveCommands.push(cmd);
    }
  }

  return encodeSwmrReplay({
    simVersion: snapHeader.simVersion,
    seed: snapHeader.seed,
    config: snapHeader.config,
    branchId: exported.branchId,
    finalTick,
    claimedRootHash: exported.hashes.root,
    commands: effectiveCommands,
  });
}

const EMPTY_TICK_COMMANDS: readonly SwarmCommand[] = Object.freeze([]);

/**
 * Execute an `SWMR` replay strictly headlessly from tick `0..finalTick` using the
 * supplied (or current) `HeadlessSimBundle`, returning subsystem hashes and match stats.
 */
export function runHeadlessSwmrReplay(
  bytesOrReplay: Uint8Array | SwmrReplay,
  options: RunHeadlessReplayOptions = {},
): HeadlessReplaySummary {
  const replay =
    bytesOrReplay instanceof Uint8Array
      ? decodeSwmrReplay(bytesOrReplay)
      : bytesOrReplay;
  const maxTicks = options.maxTicks ?? MAX_SWMR_FINAL_TICK;
  if (!Number.isInteger(maxTicks) || maxTicks < 0 || replay.finalTick > maxTicks) {
    throw new RangeError(
      `SWMR replay finalTick (${replay.finalTick}) exceeds allowed maxTicks (${maxTicks})`,
    );
  }

  const bundle = options.bundle ?? CURRENT_HEADLESS_SIM_BUNDLE;
  const sim = bundle.createSwarmSim();
  sim.init(replay.seed, replay.config);

  const commands = replay.commands;
  const cmdLen = commands.length;
  let cursor = 0;

  for (let tick = 1; tick <= replay.finalTick; tick++) {
    const first = commands[cursor];
    if (first === undefined || (first.tick >>> 0) !== tick) {
      sim.step(tick, EMPTY_TICK_COMMANDS);
      continue;
    }
    const start = cursor;
    cursor++;
    while (cursor < cmdLen && ((commands[cursor]?.tick ?? 0) >>> 0) === tick) {
      cursor++;
    }
    sim.step(tick, commands.slice(start, cursor));
  }

  const actualHashes = normalizeHeadlessStateDigest(sim.hash());
  const st = sim.getState();
  const score = computeCompetitiveScore({
    matchStatus: st.matchStatus,
    finalTick: st.tick,
    coreHp: st.coreHp,
    totalKilled: st.totalKilled,
    peakIncomePerSec: st.peakIncomePerSec,
    buildingsDestroyed: st.buildingsDestroyed,
    pylonsLost: st.pylonsLost,
  });

  return {
    simVersion: replay.simVersion,
    executedSimVersion: bundle.SIM_VERSION,
    seed: replay.seed,
    config: replay.config,
    branchId: replay.branchId,
    finalTick: replay.finalTick,
    claimedRootHash: replay.claimedRootHash,
    actualHashes,
    rootHashMatches: (actualHashes.root >>> 0) === (replay.claimedRootHash >>> 0),
    matchStatus: st.matchStatus,
    matchEndTick: st.matchEndTick,
    wave: st.wave,
    coreHp: st.coreHp,
    coreMaxHp: st.coreMaxHp,
    totalKilled: st.totalKilled,
    totalSpawned: st.totalSpawned,
    peakIncomePerSec: st.peakIncomePerSec,
    coreDamageTaken: st.coreDamageTaken,
    buildingsBuilt: st.buildingsBuilt,
    buildingsDestroyed: st.buildingsDestroyed,
    pylonsLost: st.pylonsLost,
    credits: st.credits,
    commandCount: cmdLen,
    score,
  };
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Pure Sakamoto weekday for Jan 1 (`0` = Sun .. `6` = Sat) to determine 52 vs 53 ISO weeks. */
function jan1DayOfWeek(year: number): number {
  const y = year - 1;
  return (
    (1 +
      y +
      Math.floor(y / 4) -
      Math.floor(y / 100) +
      Math.floor(y / 400)) %
    7
  );
}

function isoWeeksInYear(year: number): number {
  const dow = jan1DayOfWeek(year);
  // An ISO year has 53 weeks iff Jan 1 is Thursday (4), or Wednesday (3) in a leap year.
  if (dow === 4 || (dow === 3 && isLeapYear(year))) {
    return 53;
  }
  return 52;
}

function parseChallengeIdInternal(
  challengeId: string,
): { readonly cadence: ChallengeCadence; readonly periodKey: string } | null {
  const dailyMatch = DAILY_CHALLENGE_RE.exec(challengeId);
  if (dailyMatch !== null) {
    const year = Number.parseInt(dailyMatch[1] ?? '0', 10);
    const month = Number.parseInt(dailyMatch[2] ?? '0', 10);
    const day = Number.parseInt(dailyMatch[3] ?? '0', 10);
    if (year < 2000 || year > 9999 || month < 1 || month > 12) {
      return null;
    }
    const monthDays = [
      31,
      isLeapYear(year) ? 29 : 28,
      31,
      30,
      31,
      30,
      31,
      31,
      30,
      31,
      30,
      31,
    ];
    const maxDay = monthDays[month - 1] ?? 0;
    if (day < 1 || day > maxDay) {
      return null;
    }
    return {
      cadence: 'daily',
      periodKey: `${dailyMatch[1]}-${dailyMatch[2]}-${dailyMatch[3]}`,
    };
  }

  const weeklyMatch = WEEKLY_CHALLENGE_RE.exec(challengeId);
  if (weeklyMatch !== null) {
    const year = Number.parseInt(weeklyMatch[1] ?? '0', 10);
    const week = Number.parseInt(weeklyMatch[2] ?? '0', 10);
    if (year < 2000 || year > 9999 || week < 1 || week > isoWeeksInYear(year)) {
      return null;
    }
    return {
      cadence: 'weekly',
      periodKey: `${weeklyMatch[1]}-W${weeklyMatch[2]}`,
    };
  }

  return null;
}

/**
 * Validate canonical Daily (`daily-YYYY-MM-DD`) and Weekly (`weekly-YYYY-Www`) challenge IDs.
 */
export function isValidChallengeId(challengeId: string): boolean {
  return parseChallengeIdInternal(challengeId) !== null;
}

/**
 * Derive a deterministic non-zero 32-bit map seed from a canonical `challengeId`.
 */
export function deriveChallengeSeed(challengeId: string): number {
  if (!isValidChallengeId(challengeId)) {
    throw new RangeError(
      `Invalid challengeId "${challengeId}" (expected daily-YYYY-MM-DD or weekly-YYYY-Www)`,
    );
  }
  const full = `${CHALLENGE_SEED_PREFIX}${challengeId}`;
  let h: number = FNV1A_OFFSET_BASIS;
  for (let i = 0; i < full.length; i++) {
    h = fnv1aU32(h, full.charCodeAt(i));
  }
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  const seed = (h ^ (h >>> 16)) >>> 0;
  return seed !== 0 ? seed : 0x9e3779b9;
}

/**
 * Resolve an authoritative competitive Daily or Weekly `ChallengeDefinition`
 * (`rulesFlags === RULE_FLAG_NONE`, `waveDirectorEnabled === true`).
 */
export function resolveChallengeDefinition(
  challengeId: string,
  options: ResolveChallengeOptions = {},
): ChallengeDefinition {
  const parsed = parseChallengeIdInternal(challengeId);
  if (parsed === null) {
    throw new RangeError(
      `Invalid challengeId "${challengeId}" (expected daily-YYYY-MM-DD or weekly-YYYY-Www)`,
    );
  }
  const simVersion = options.simVersion ?? SIM_VERSION;
  if (!isValidSemver(simVersion)) {
    throw new RangeError(`Invalid challenge simVersion: "${simVersion}"`);
  }

  const presetId = options.presetId ?? PRESET_STANDARD;
  const basePreset = PRESET_DEFS[presetId].config;
  const config = createCompetitiveConfig(basePreset, {
    playerCount: options.playerCount ?? 1,
    mapLayoutId: options.mapLayoutId ?? MAP_LAYOUT_CANYON,
  });

  return {
    challengeId,
    cadence: parsed.cadence,
    periodKey: parsed.periodKey,
    simVersion,
    seed: deriveChallengeSeed(challengeId),
    config,
  };
}

function lookupCanonicalPresetConfig(presetId: number): SwarmSimConfig | null {
  if (presetId === PRESET_STANDARD) return PRESET_DEFS[PRESET_STANDARD].config;
  if (presetId === PRESET_LARGE) return PRESET_DEFS[PRESET_LARGE].config;
  if (presetId === PRESET_STRESS) return PRESET_DEFS[PRESET_STRESS].config;
  return null;
}

interface PreValidatedCompetitiveReplay {
  readonly header: SwmrReplayHeader;
  readonly decoded: SwmrReplay;
  readonly maxFinalTick: number;
}

function preValidateCompetitiveReplay(
  replayBytes: Uint8Array,
  options: {
    readonly challenge?: ChallengeDefinition;
    readonly expectedConfig?: SwarmSimConfig;
    readonly expectedSeed?: number;
    readonly maxFinalTick?: number;
  },
): PreValidatedCompetitiveReplay | CompetitiveVerifyResult {
  let header: SwmrReplayHeader;
  try {
    header = inspectSwmrHeader(replayBytes);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { verified: false, reason: 'invalid_replay', message: msg };
  }

  if (header.config.rulesFlags !== RULE_FLAG_NONE) {
    return {
      verified: false,
      reason: 'non_competitive_rules',
      message: `Competitive leaderboard requires rulesFlags=0 (got 0x${header.config.rulesFlags.toString(16)})`,
    };
  }

  let authoritativeConfig: SwarmSimConfig;
  if (options.challenge !== undefined) {
    if ((header.seed >>> 0) !== (options.challenge.seed >>> 0)) {
      return {
        verified: false,
        reason: 'challenge_seed_mismatch',
        message: `Replay seed (${header.seed}) does not match challenge "${options.challenge.challengeId}" seed (${options.challenge.seed})`,
      };
    }
    authoritativeConfig = createCompetitiveConfig(options.challenge.config);
  } else if (options.expectedConfig !== undefined) {
    if (
      options.expectedSeed !== undefined &&
      (header.seed >>> 0) !== (options.expectedSeed >>> 0)
    ) {
      return {
        verified: false,
        reason: 'challenge_seed_mismatch',
        message: `Replay seed (${header.seed}) does not match expected seed (${options.expectedSeed >>> 0})`,
      };
    }
    authoritativeConfig = createCompetitiveConfig(options.expectedConfig);
  } else {
    const basePreset = lookupCanonicalPresetConfig(header.config.presetId);
    if (basePreset === null) {
      return {
        verified: false,
        reason: 'config_mismatch',
        message: `Unknown competitive presetId: ${header.config.presetId}`,
      };
    }
    authoritativeConfig = createCompetitiveConfig(basePreset, {
      playerCount: header.config.playerCount,
      mapLayoutId: header.config.mapLayoutId,
    });
  }

  if (
    !authoritativeConfig.waveDirectorEnabled ||
    !swarmConfigsEqual(header.config, authoritativeConfig)
  ) {
    return {
      verified: false,
      reason: 'config_mismatch',
      message:
        'Replay 100-byte SwarmSimConfig does not match authoritative createCompetitiveConfig()',
    };
  }

  const maxFinalTick = options.maxFinalTick ?? MATCH_CONFIG.durationTicks;
  if (header.finalTick < 1 || header.finalTick > maxFinalTick) {
    return {
      verified: false,
      reason: 'invalid_tick_bounds',
      message: `Competitive replay finalTick (${header.finalTick}) must be within 1..${maxFinalTick}`,
    };
  }

  let decoded: SwmrReplay;
  try {
    decoded = decodeSwmrReplay(replayBytes, authoritativeConfig);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const isRuleViolation = msg.includes('disallowed by rulesFlags');
    return {
      verified: false,
      reason: isRuleViolation ? 'non_competitive_rules' : 'invalid_replay',
      message: msg,
    };
  }

  for (let i = 0; i < decoded.commands.length; i++) {
    const cmd = decoded.commands[i];
    if (cmd === undefined) continue;
    if (cmd.playerId < 1 || cmd.playerId > authoritativeConfig.playerCount) {
      return {
        verified: false,
        reason: 'invalid_player_slot',
        message: `Command at tick ${cmd.tick} uses invalid playerId ${cmd.playerId} (allowed 1..${authoritativeConfig.playerCount})`,
      };
    }
  }

  return {
    header,
    decoded,
    maxFinalTick,
  };
}

function finalizeCompetitiveExecution(
  pre: PreValidatedCompetitiveReplay,
  bundle: HeadlessSimBundle,
  claimedScore?: number,
): CompetitiveVerifyResult {
  if (bundle.SIM_VERSION !== pre.header.simVersion) {
    return {
      verified: false,
      reason: 'sim_version_mismatch',
      message: `Resolved headless sim bundle version (${bundle.SIM_VERSION}) does not match replay simVersion (${pre.header.simVersion})`,
    };
  }

  let summary: HeadlessReplaySummary;
  try {
    summary = runHeadlessSwmrReplay(pre.decoded, {
      bundle,
      maxTicks: pre.maxFinalTick,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { verified: false, reason: 'invalid_replay', message: msg };
  }

  if (!summary.rootHashMatches) {
    const actualHex = (summary.actualHashes.root >>> 0)
      .toString(16)
      .padStart(8, '0');
    const claimedHex = (pre.header.claimedRootHash >>> 0)
      .toString(16)
      .padStart(8, '0');
    return {
      verified: false,
      reason: 'root_hash_mismatch',
      message: `Root hash mismatch at tick ${pre.header.finalTick}: got 0x${actualHex}, claimed 0x${claimedHex}`,
    };
  }

  const isFinished =
    summary.matchStatus === MATCH_STATUS_VICTORY ||
    summary.matchStatus === MATCH_STATUS_DEFEAT;
  if (!isFinished || summary.matchEndTick !== pre.header.finalTick) {
    return {
      verified: false,
      reason: 'match_incomplete',
      message: `Competitive replay must terminate on exact Victory/Defeat tick (status=${summary.matchStatus}, finalTick=${pre.header.finalTick}, matchEndTick=${summary.matchEndTick})`,
    };
  }

  if (claimedScore !== undefined && summary.score !== claimedScore) {
    return {
      verified: false,
      reason: 'claimed_score_mismatch',
      message: `Claimed score (${claimedScore}) does not match verified score (${summary.score})`,
    };
  }

  return {
    verified: true,
    replay: pre.header,
    summary,
    score: summary.score,
  };
}

/**
 * Synchronous competitive replay verifier using an in-memory `HeadlessSimBundle`
 * (defaults to `CURRENT_HEADLESS_SIM_BUNDLE` when `simVersion === SIM_VERSION`).
 */
export function verifyCompetitiveReplaySync(
  replayBytes: Uint8Array,
  options: VerifyCompetitiveReplaySyncOptions = {},
): CompetitiveVerifyResult {
  const pre = preValidateCompetitiveReplay(replayBytes, options);
  if ('verified' in pre) {
    return pre;
  }

  const bundle =
    options.bundle ??
    (pre.header.simVersion === SIM_VERSION ? CURRENT_HEADLESS_SIM_BUNDLE : null);
  if (bundle === null) {
    return {
      verified: false,
      reason: 'unsupported_sim_version',
      message: `No headless sim bundle loaded for archived simVersion "${pre.header.simVersion}"`,
    };
  }

  return finalizeCompetitiveExecution(pre, bundle, options.claimedScore);
}

/**
 * Async competitive leaderboard verifier supporting dynamic resolution of archived
 * `dist/sim/v<semver>.js` headless ES bundles.
 */
export async function verifyCompetitiveReplay(
  replayBytes: Uint8Array,
  options: VerifyCompetitiveReplayOptions = {},
): Promise<CompetitiveVerifyResult> {
  const pre = preValidateCompetitiveReplay(replayBytes, options);
  if ('verified' in pre) {
    return pre;
  }

  let bundle: HeadlessSimBundle | null = null;
  if (options.resolveSimBundle !== undefined) {
    const resolved = await options.resolveSimBundle(pre.header.simVersion);
    if (resolved !== null && isHeadlessSimBundle(resolved)) {
      bundle = resolved;
    }
  } else if (pre.header.simVersion === SIM_VERSION) {
    bundle = CURRENT_HEADLESS_SIM_BUNDLE;
  }

  if (bundle === null) {
    return {
      verified: false,
      reason: 'unsupported_sim_version',
      message: `No headless sim bundle available for simVersion "${pre.header.simVersion}"`,
    };
  }

  return finalizeCompetitiveExecution(pre, bundle, options.claimedScore);
}
