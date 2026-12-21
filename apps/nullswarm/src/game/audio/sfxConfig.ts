import {
  FX_KIND_ARC,
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_BOSS_SLAM,
  FX_KIND_BOSS_SPAWN,
  FX_KIND_CRATE_OPEN,
  FX_KIND_BOSS_TELEGRAPH,
  FX_KIND_DASH,
  FX_KIND_HIT,
  FX_KIND_KILL,
  FX_KIND_LEVEL_UP,
  FX_KIND_PICKUP,
  FX_KIND_PULSE_FIRE,
  FX_KIND_REBOOT_EMP,
  FX_KIND_RUNNER_HIT,
} from '../sim/config.ts';
import type { FxKindId } from '../sim/config.ts';

export type NullSwarmSfxCueId =
  | 'pulse'
  | 'arc'
  | 'beam'
  | 'bomb'
  | 'dash'
  | 'hit'
  | 'kill'
  | 'pickup'
  | 'draft_pick'
  | 'runner_hit'
  | 'reboot'
  | 'boss_spawn'
  | 'boss_slam'
  | 'level_up'
  | 'victory'
  | 'defeat';

export type SfxPriority = 'critical' | 'combat' | 'ambient';
export type SfxNoiseKind = 'white' | 'pink' | 'brown';
export type SfxOscType = 'sine' | 'triangle' | 'sawtooth' | 'square';
export type SfxFilterType = 'lowpass' | 'highpass' | 'bandpass';

export interface SfxTransientLayer {
  readonly noise: SfxNoiseKind;
  readonly filterType: SfxFilterType;
  readonly filterFreqHz: number;
  readonly filterQ: number;
  readonly durationSec: number;
  readonly gain: number;
}

export interface SfxBodyLayer {
  readonly oscType: SfxOscType;
  readonly startFreqHz: number;
  readonly endFreqHz: number;
  readonly durationSec: number;
  readonly gain: number;
  readonly attackSec: number;
  readonly chordSteps?: readonly {
    readonly offsetSec: number;
    readonly freqRatio: number;
    readonly durationSec: number;
    readonly gainScale: number;
  }[];
}

export interface SfxTailLayer {
  readonly noise: SfxNoiseKind;
  readonly filterType: SfxFilterType;
  readonly startFreqHz: number;
  readonly endFreqHz: number;
  readonly filterQ: number;
  readonly durationSec: number;
  readonly gain: number;
}

export interface SfxRecipe {
  readonly id: NullSwarmSfxCueId;
  readonly priority: SfxPriority;
  readonly minIntervalMs: number;
  readonly gain: number;
  readonly detuneJitterRatio: number;
  readonly transient?: SfxTransientLayer;
  readonly body?: SfxBodyLayer;
  readonly tail?: SfxTailLayer;
}

export const NULLSWARM_AUDIO_CONFIG = {
  /** Global concurrent voice cap (`14` voices). */
  maxVoices: 14,
  /** Slots strictly reserved for `critical` cues (runner hit, reboot, boss, level-up, match end). */
  reservedCriticalVoices: 4,
  /** Strict exponentialRampToValueAtTime lower clamp (`0` throws RangeError). */
  minExpValue: 0.0001,
  /** Extra padding before calling `source.stop()` so envelopes complete cleanly. */
  stopPaddingSec: 0.01,
  /** Shared mono noise AudioBuffer duration generated once on AudioContext init. */
  noiseBufferDurationSec: 0.75,
  /** Default master bus gain before DynamicsCompressorNode. */
  masterGainDefault: 0.7,
  /** Click-free mute/unmute ramp time constant in seconds. */
  muteRampTimeConstantSec: 0.01,
  /** Persistent localStorage key for Null Swarm mute preference. */
  muteStorageKey: 'nullswarm.audio.muted',
  /** Analyser FFT size for read-only digital signal peak verification. */
  analyserFftSize: 256,
  /** Master DynamicsCompressorNode settings protecting against -1 dBTP clipping. */
  compressor: {
    threshold: -10,
    knee: 12,
    ratio: 6,
    attack: 0.003,
    release: 0.15,
  },
} as const;

export const NULLSWARM_SFX_CONFIG = {
  pulse: {
    id: 'pulse',
    priority: 'combat',
    minIntervalMs: 55,
    gain: 0.2,
    detuneJitterRatio: 0.04,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 3400,
      filterQ: 2.0,
      durationSec: 0.014,
      gain: 0.35,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 880,
      endFreqHz: 310,
      durationSec: 0.072,
      gain: 0.78,
      attackSec: 0.003,
    },
  },
  arc: {
    id: 'arc',
    priority: 'combat',
    minIntervalMs: 65,
    gain: 0.24,
    detuneJitterRatio: 0.05,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 4600,
      filterQ: 3.4,
      durationSec: 0.022,
      gain: 0.78,
    },
    body: {
      oscType: 'square',
      startFreqHz: 1120,
      endFreqHz: 380,
      durationSec: 0.085,
      gain: 0.42,
      attackSec: 0.002,
    },
    tail: {
      noise: 'pink',
      filterType: 'bandpass',
      startFreqHz: 3000,
      endFreqHz: 1100,
      filterQ: 2.6,
      durationSec: 0.095,
      gain: 0.32,
    },
  },
  beam: {
    id: 'beam',
    priority: 'combat',
    minIntervalMs: 85,
    gain: 0.28,
    detuneJitterRatio: 0.03,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 3600,
      filterQ: 2.2,
      durationSec: 0.02,
      gain: 0.4,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 1320,
      endFreqHz: 440,
      durationSec: 0.16,
      gain: 0.66,
      attackSec: 0.004,
    },
    tail: {
      noise: 'pink',
      filterType: 'bandpass',
      startFreqHz: 2100,
      endFreqHz: 680,
      filterQ: 2.4,
      durationSec: 0.14,
      gain: 0.28,
    },
  },
  bomb: {
    id: 'bomb',
    priority: 'combat',
    minIntervalMs: 80,
    gain: 0.42,
    detuneJitterRatio: 0.04,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 780,
      filterQ: 1.1,
      durationSec: 0.026,
      gain: 0.55,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 185,
      endFreqHz: 46,
      durationSec: 0.19,
      gain: 0.92,
      attackSec: 0.004,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 640,
      endFreqHz: 105,
      filterQ: 1.1,
      durationSec: 0.32,
      gain: 0.65,
    },
  },
  dash: {
    id: 'dash',
    priority: 'combat',
    minIntervalMs: 75,
    gain: 0.3,
    detuneJitterRatio: 0.03,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 2400,
      filterQ: 1.5,
      durationSec: 0.025,
      gain: 0.6,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 360,
      endFreqHz: 840,
      durationSec: 0.11,
      gain: 0.65,
      attackSec: 0.004,
    },
    tail: {
      noise: 'pink',
      filterType: 'bandpass',
      startFreqHz: 1800,
      endFreqHz: 620,
      filterQ: 1.4,
      durationSec: 0.12,
      gain: 0.38,
    },
  },
  hit: {
    id: 'hit',
    priority: 'ambient',
    minIntervalMs: 45,
    gain: 0.14,
    detuneJitterRatio: 0.05,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 2800,
      filterQ: 1.4,
      durationSec: 0.012,
      gain: 0.5,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 420,
      endFreqHz: 190,
      durationSec: 0.038,
      gain: 0.6,
      attackSec: 0.002,
    },
  },
  kill: {
    id: 'kill',
    priority: 'ambient',
    minIntervalMs: 55,
    gain: 0.18,
    detuneJitterRatio: 0.05,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 3600,
      filterQ: 1.6,
      durationSec: 0.014,
      gain: 0.42,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 560,
      endFreqHz: 1020,
      durationSec: 0.055,
      gain: 0.78,
      attackSec: 0.002,
    },
  },
  pickup: {
    id: 'pickup',
    priority: 'ambient',
    minIntervalMs: 40,
    gain: 0.16,
    detuneJitterRatio: 0.04,
    body: {
      oscType: 'sine',
      startFreqHz: 740,
      endFreqHz: 1240,
      durationSec: 0.062,
      gain: 0.72,
      attackSec: 0.003,
    },
  },
  draft_pick: {
    id: 'draft_pick',
    priority: 'ambient',
    minIntervalMs: 40,
    gain: 0.34,
    detuneJitterRatio: 0.015,
    body: {
      oscType: 'triangle',
      startFreqHz: 523.25,
      endFreqHz: 523.25,
      durationSec: 0.16,
      gain: 0.8,
      attackSec: 0.004,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.1, gainScale: 0.75 },
        { offsetSec: 0.055, freqRatio: 1.5, durationSec: 0.14, gainScale: 0.85 },
      ],
    },
  },
  runner_hit: {
    id: 'runner_hit',
    priority: 'critical',
    minIntervalMs: 100,
    gain: 0.54,
    detuneJitterRatio: 0.025,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 960,
      filterQ: 1.5,
      durationSec: 0.025,
      gain: 0.6,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 165,
      endFreqHz: 48,
      durationSec: 0.22,
      gain: 0.85,
      attackSec: 0.003,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 480,
      endFreqHz: 95,
      filterQ: 1.0,
      durationSec: 0.24,
      gain: 0.5,
    },
  },
  reboot: {
    id: 'reboot',
    priority: 'critical',
    minIntervalMs: 250,
    gain: 0.56,
    detuneJitterRatio: 0.015,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 3200,
      filterQ: 2.4,
      durationSec: 0.03,
      gain: 0.7,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 220,
      endFreqHz: 660,
      durationSec: 0.36,
      gain: 0.78,
      attackSec: 0.008,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.18, gainScale: 0.85 },
        { offsetSec: 0.09, freqRatio: 1.5, durationSec: 0.24, gainScale: 0.8 },
        { offsetSec: 0.18, freqRatio: 2.0, durationSec: 0.28, gainScale: 0.9 },
      ],
    },
    tail: {
      noise: 'pink',
      filterType: 'bandpass',
      startFreqHz: 2400,
      endFreqHz: 380,
      filterQ: 2.0,
      durationSec: 0.34,
      gain: 0.45,
    },
  },
  boss_spawn: {
    id: 'boss_spawn',
    priority: 'critical',
    minIntervalMs: 400,
    gain: 0.5,
    detuneJitterRatio: 0.015,
    body: {
      oscType: 'sawtooth',
      startFreqHz: 118,
      endFreqHz: 92,
      durationSec: 0.45,
      gain: 0.72,
      attackSec: 0.025,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.45, gainScale: 0.8 },
        { offsetSec: 0.02, freqRatio: 1.414, durationSec: 0.4, gainScale: 0.45 },
      ],
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 420,
      endFreqHz: 110,
      filterQ: 1.2,
      durationSec: 0.44,
      gain: 0.4,
    },
  },
  boss_slam: {
    id: 'boss_slam',
    priority: 'critical',
    minIntervalMs: 180,
    gain: 0.56,
    detuneJitterRatio: 0.02,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 1200,
      filterQ: 1.2,
      durationSec: 0.028,
      gain: 0.65,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 145,
      endFreqHz: 38,
      durationSec: 0.28,
      gain: 0.95,
      attackSec: 0.004,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 560,
      endFreqHz: 85,
      filterQ: 1.1,
      durationSec: 0.38,
      gain: 0.68,
    },
  },
  level_up: {
    id: 'level_up',
    priority: 'critical',
    minIntervalMs: 180,
    gain: 0.44,
    detuneJitterRatio: 0,
    body: {
      oscType: 'triangle',
      startFreqHz: 440,
      endFreqHz: 440,
      durationSec: 0.34,
      gain: 0.82,
      attackSec: 0.006,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.16, gainScale: 0.72 },
        { offsetSec: 0.06, freqRatio: 1.25, durationSec: 0.18, gainScale: 0.78 },
        { offsetSec: 0.12, freqRatio: 1.5, durationSec: 0.22, gainScale: 0.85 },
      ],
    },
  },
  victory: {
    id: 'victory',
    priority: 'critical',
    minIntervalMs: 500,
    gain: 0.48,
    detuneJitterRatio: 0,
    body: {
      oscType: 'triangle',
      startFreqHz: 440,
      endFreqHz: 440,
      durationSec: 0.45,
      gain: 0.82,
      attackSec: 0.01,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.36, gainScale: 0.72 },
        { offsetSec: 0.08, freqRatio: 1.25, durationSec: 0.36, gainScale: 0.76 },
        { offsetSec: 0.16, freqRatio: 1.5, durationSec: 0.4, gainScale: 0.82 },
        { offsetSec: 0.24, freqRatio: 2.0, durationSec: 0.44, gainScale: 0.88 },
      ],
    },
  },
  defeat: {
    id: 'defeat',
    priority: 'critical',
    minIntervalMs: 500,
    gain: 0.48,
    detuneJitterRatio: 0,
    body: {
      oscType: 'sawtooth',
      startFreqHz: 293.66,
      endFreqHz: 261.63,
      durationSec: 0.45,
      gain: 0.65,
      attackSec: 0.014,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.32, gainScale: 0.75 },
        { offsetSec: 0.11, freqRatio: 0.8909, durationSec: 0.34, gainScale: 0.7 },
        { offsetSec: 0.22, freqRatio: 0.7492, durationSec: 0.42, gainScale: 0.8 },
      ],
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 340,
      endFreqHz: 80,
      filterQ: 1.1,
      durationSec: 0.42,
      gain: 0.4,
    },
  },
} as const satisfies Record<NullSwarmSfxCueId, SfxRecipe>;

export const NULLSWARM_SFX_CUE_IDS = [
  'pulse',
  'arc',
  'beam',
  'bomb',
  'dash',
  'hit',
  'kill',
  'pickup',
  'draft_pick',
  'runner_hit',
  'reboot',
  'boss_spawn',
  'boss_slam',
  'level_up',
  'victory',
  'defeat',
] as const satisfies readonly NullSwarmSfxCueId[];

export const FX_KIND_TO_SFX = {
  [FX_KIND_HIT]: 'hit',
  [FX_KIND_KILL]: 'kill',
  [FX_KIND_DASH]: 'dash',
  [FX_KIND_REBOOT_EMP]: 'reboot',
  [FX_KIND_ARC]: 'arc',
  [FX_KIND_BEAM]: 'beam',
  [FX_KIND_BOMB_BLAST]: 'bomb',
  [FX_KIND_BOSS_TELEGRAPH]: null,
  [FX_KIND_BOSS_SLAM]: 'boss_slam',
  [FX_KIND_LEVEL_UP]: 'level_up',
  [FX_KIND_RUNNER_HIT]: 'runner_hit',
  [FX_KIND_PICKUP]: 'pickup',
  [FX_KIND_PULSE_FIRE]: 'pulse',
  [FX_KIND_BOSS_SPAWN]: 'boss_spawn',
  [FX_KIND_CRATE_OPEN]: 'level_up',
} as const satisfies Record<FxKindId, NullSwarmSfxCueId | null>;

export function getSfxCueForFxKind(fxKind: number): NullSwarmSfxCueId | null {
  switch (fxKind) {
    case FX_KIND_HIT:
      return FX_KIND_TO_SFX[FX_KIND_HIT];
    case FX_KIND_KILL:
      return FX_KIND_TO_SFX[FX_KIND_KILL];
    case FX_KIND_DASH:
      return FX_KIND_TO_SFX[FX_KIND_DASH];
    case FX_KIND_REBOOT_EMP:
      return FX_KIND_TO_SFX[FX_KIND_REBOOT_EMP];
    case FX_KIND_ARC:
      return FX_KIND_TO_SFX[FX_KIND_ARC];
    case FX_KIND_BEAM:
      return FX_KIND_TO_SFX[FX_KIND_BEAM];
    case FX_KIND_BOMB_BLAST:
      return FX_KIND_TO_SFX[FX_KIND_BOMB_BLAST];
    case FX_KIND_BOSS_TELEGRAPH:
      return FX_KIND_TO_SFX[FX_KIND_BOSS_TELEGRAPH];
    case FX_KIND_BOSS_SLAM:
      return FX_KIND_TO_SFX[FX_KIND_BOSS_SLAM];
    case FX_KIND_LEVEL_UP:
      return FX_KIND_TO_SFX[FX_KIND_LEVEL_UP];
    case FX_KIND_RUNNER_HIT:
      return FX_KIND_TO_SFX[FX_KIND_RUNNER_HIT];
    case FX_KIND_PICKUP:
      return FX_KIND_TO_SFX[FX_KIND_PICKUP];
    case FX_KIND_PULSE_FIRE:
      return FX_KIND_TO_SFX[FX_KIND_PULSE_FIRE];
    case FX_KIND_BOSS_SPAWN:
      return FX_KIND_TO_SFX[FX_KIND_BOSS_SPAWN];
    case FX_KIND_CRATE_OPEN:
      return FX_KIND_TO_SFX[FX_KIND_CRATE_OPEN];
    default:
      return null;
  }
}
