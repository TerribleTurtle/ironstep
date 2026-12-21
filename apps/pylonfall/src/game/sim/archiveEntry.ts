/**
 * Pure headless simulation archive entrypoint bundled into immutable `dist/sim/v<semver>.js`.
 *
 * Strictly headless: contains only `@terribleturtles/ironstep/{sim,spatial}` + `src/game/sim/` deterministic logic,
 * binary codecs, and competitive replay verification. Never load into main-thread UI/renderers.
 */
export {
  MAX_COMMANDS_PER_TICK,
  MAX_REPLAY_TICK_GROUPS,
  MAX_REPLAY_TOTAL_COMMANDS,
  MAX_SWMR_FINAL_TICK,
  MAX_SWMR_REPLAY_BYTES,
  SWARM_CONFIG_BYTE_LENGTH,
  SWMR_FORMAT_VERSION,
  SWMR_MAGIC,
  SWMR_REPLAY_CODEC,
  decodeReplayCommandStream,
  decodeSwmrReplay,
  decodeTickCommands,
  encodeReplayCommandStream,
  encodeSwmrReplay,
  encodeTickCommands,
  inspectSwmrHeader,
  isValidSemver,
  readSwarmConfigLE,
  swarmConfigsEqual,
  writeSwarmConfigLE,
} from './codec.ts';
export type {
  EncodeSwmrReplayInput,
  ReplayCodec,
  SwmrReplay,
  SwmrReplayHeader,
} from './codec.ts';

export {
  LARGE_CONFIG,
  MAP_LAYOUT_CANYON,
  MAP_LAYOUT_OPEN,
  MATCH_CONFIG,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  PRESET_LARGE,
  PRESET_STANDARD,
  PRESET_STRESS,
  RULE_FLAG_ALLOW_DEBUG_COMMANDS,
  RULE_FLAG_NONE,
  SIM_VERSION,
  STANDARD_CONFIG,
  STRESS_CONFIG,
  createCompetitiveConfig,
  getPresetConfig,
  isCommandAllowedInConfig,
  validateSwarmConfig,
} from './config.ts';
export type {
  MapLayoutId,
  MatchStatus,
  PresetId,
  SwarmCommand,
  SwarmSimConfig,
} from './config.ts';

export {
  CURRENT_HEADLESS_SIM_BUNDLE,
  SCORE_WEIGHTS,
  computeCompetitiveScore,
  deriveChallengeSeed,
  exportSwmrReplayFromState,
  isHeadlessSimBundle,
  isValidChallengeId,
  normalizeHeadlessStateDigest,
  resolveChallengeDefinition,
  runHeadlessSwmrReplay,
  verifyCompetitiveReplay,
  verifyCompetitiveReplaySync,
} from './replay.ts';
export type {
  ChallengeCadence,
  ChallengeDefinition,
  CompetitiveVerifyFailureCode,
  CompetitiveVerifyResult,
  HeadlessReplaySummary,
  HeadlessSimBundle,
  HeadlessSimBundleResolver,
  HeadlessSimInstance,
  HeadlessSimStateView,
  LegacySubsystemHashes,
} from './replay.ts';

export {
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_MAGIC,
  SwarmSim,
  createSwarmSim,
  inspectSnapshotHeader,
} from './swarmSim.ts';
