import {
  FX_KIND_ARC,
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_BUILDING_HIT,
  FX_KIND_CORE_HIT,
  FX_KIND_GATLING,
  FX_KIND_KILL_POP,
  FX_KIND_LASER,
  FX_KIND_MORTAR,
  FX_KIND_PULSE,
  FX_KIND_PYLON_SEVERED,
  FX_KIND_WAVE_BURST,
} from '../sim/config.ts';
import type { FxKindId } from '../sim/config.ts';

export type SfxCueId =
  | 'place'
  | 'erase'
  | 'invalid'
  | 'pulse'
  | 'gatling'
  | 'mortar'
  | 'laser'
  | 'arc'
  | 'kill'
  | 'breach'
  | 'pylon_sever'
  | 'wave_telegraph'
  | 'core_hit'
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
  /** Optional chord harmonic multipliers played sequentially/stacked (e.g., victory/defeat stings). */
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
  readonly id: SfxCueId;
  readonly priority: SfxPriority;
  readonly minIntervalMs: number;
  readonly gain: number;
  /** Presentation-only pitch/rate jitter ratio (e.g. 0.04 = +/-4%). */
  readonly detuneJitterRatio: number;
  readonly transient?: SfxTransientLayer;
  readonly body?: SfxBodyLayer;
  readonly tail?: SfxTailLayer;
}

export const AUDIO_ENGINE_CONFIG = {
  /** Global concurrent voice cap (within 12-16 budget). */
  maxVoices: 14,
  /** Slots strictly reserved for `critical` alerts so combat bursts never starve them. */
  reservedCriticalVoices: 4,
  /** Strict exponentialRampToValueAtTime lower clamp (0 throws RangeError). */
  minExpValue: 0.0001,
  /** Extra padding before calling source.stop() so envelopes complete cleanly. */
  stopPaddingSec: 0.01,
  /** Shared mono noise AudioBuffer duration generated once on AudioContext init. */
  noiseBufferDurationSec: 0.75,
  /** Default master bus gain before DynamicsCompressorNode. */
  masterGainDefault: 0.72,
  /** Click-free mute/unmute ramp time constant in seconds. */
  muteRampTimeConstantSec: 0.01,
  /** Persistent localStorage keys for audio mute & visual camera shake preferences. */
  muteStorageKey: 'pylonfall.audio.muted',
  shakeStorageKey: 'pylonfall.visual.shakeEnabled',
  /** Analyser FFT size for read-only signal peak verification. */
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

export const SFX_CONFIG = {
  place: {
    id: 'place',
    priority: 'ambient',
    minIntervalMs: 35,
    gain: 0.34,
    detuneJitterRatio: 0.03,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 2600,
      filterQ: 1.4,
      durationSec: 0.018,
      gain: 0.45,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 320,
      endFreqHz: 680,
      durationSec: 0.075,
      gain: 0.85,
      attackSec: 0.004,
    },
  },
  erase: {
    id: 'erase',
    priority: 'ambient',
    minIntervalMs: 40,
    gain: 0.3,
    detuneJitterRatio: 0.03,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 1100,
      filterQ: 1.2,
      durationSec: 0.022,
      gain: 0.35,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 460,
      endFreqHz: 175,
      durationSec: 0.095,
      gain: 0.8,
      attackSec: 0.005,
    },
  },
  invalid: {
    id: 'invalid',
    priority: 'ambient',
    minIntervalMs: 75,
    gain: 0.36,
    detuneJitterRatio: 0.02,
    body: {
      oscType: 'sine',
      startFreqHz: 145,
      endFreqHz: 82,
      durationSec: 0.11,
      gain: 0.9,
      attackSec: 0.004,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 360,
      endFreqHz: 120,
      filterQ: 0.9,
      durationSec: 0.09,
      gain: 0.35,
    },
  },
  pulse: {
    id: 'pulse',
    priority: 'combat',
    minIntervalMs: 55,
    gain: 0.24,
    detuneJitterRatio: 0.04,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 3200,
      filterQ: 1.8,
      durationSec: 0.015,
      gain: 0.4,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 780,
      endFreqHz: 260,
      durationSec: 0.085,
      gain: 0.85,
      attackSec: 0.003,
    },
  },
  gatling: {
    id: 'gatling',
    priority: 'combat',
    minIntervalMs: 45,
    gain: 0.18,
    detuneJitterRatio: 0.05,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 2200,
      filterQ: 1.1,
      durationSec: 0.016,
      gain: 0.75,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 420,
      endFreqHz: 160,
      durationSec: 0.042,
      gain: 0.55,
      attackSec: 0.002,
    },
  },
  mortar: {
    id: 'mortar',
    priority: 'combat',
    minIntervalMs: 85,
    gain: 0.42,
    detuneJitterRatio: 0.04,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 720,
      filterQ: 1.0,
      durationSec: 0.028,
      gain: 0.55,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 175,
      endFreqHz: 48,
      durationSec: 0.18,
      gain: 0.9,
      attackSec: 0.005,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 620,
      endFreqHz: 110,
      filterQ: 1.1,
      durationSec: 0.34,
      gain: 0.65,
    },
  },
  laser: {
    id: 'laser',
    priority: 'combat',
    minIntervalMs: 70,
    gain: 0.26,
    detuneJitterRatio: 0.03,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 3800,
      filterQ: 2.0,
      durationSec: 0.018,
      gain: 0.35,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 1240,
      endFreqHz: 520,
      durationSec: 0.145,
      gain: 0.68,
      attackSec: 0.004,
    },
    tail: {
      noise: 'pink',
      filterType: 'bandpass',
      startFreqHz: 1800,
      endFreqHz: 700,
      filterQ: 2.4,
      durationSec: 0.13,
      gain: 0.26,
    },
  },
  arc: {
    id: 'arc',
    priority: 'combat',
    minIntervalMs: 65,
    gain: 0.25,
    detuneJitterRatio: 0.05,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 4200,
      filterQ: 3.2,
      durationSec: 0.024,
      gain: 0.8,
    },
    body: {
      oscType: 'square',
      startFreqHz: 960,
      endFreqHz: 340,
      durationSec: 0.09,
      gain: 0.45,
      attackSec: 0.002,
    },
    tail: {
      noise: 'pink',
      filterType: 'bandpass',
      startFreqHz: 2800,
      endFreqHz: 1200,
      filterQ: 2.5,
      durationSec: 0.1,
      gain: 0.35,
    },
  },
  kill: {
    id: 'kill',
    priority: 'ambient',
    minIntervalMs: 60,
    gain: 0.16,
    detuneJitterRatio: 0.05,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 3400,
      filterQ: 1.5,
      durationSec: 0.012,
      gain: 0.4,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 620,
      endFreqHz: 980,
      durationSec: 0.052,
      gain: 0.75,
      attackSec: 0.002,
    },
  },
  breach: {
    id: 'breach',
    priority: 'combat',
    minIntervalMs: 90,
    gain: 0.38,
    detuneJitterRatio: 0.04,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 1400,
      filterQ: 1.1,
      durationSec: 0.025,
      gain: 0.65,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 210,
      endFreqHz: 64,
      durationSec: 0.16,
      gain: 0.8,
      attackSec: 0.004,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 540,
      endFreqHz: 130,
      filterQ: 1.0,
      durationSec: 0.24,
      gain: 0.55,
    },
  },
  pylon_sever: {
    id: 'pylon_sever',
    priority: 'critical',
    minIntervalMs: 120,
    gain: 0.48,
    detuneJitterRatio: 0.03,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 3100,
      filterQ: 2.5,
      durationSec: 0.03,
      gain: 0.75,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 740,
      endFreqHz: 130,
      durationSec: 0.32,
      gain: 0.7,
      attackSec: 0.005,
    },
    tail: {
      noise: 'pink',
      filterType: 'bandpass',
      startFreqHz: 1900,
      endFreqHz: 320,
      filterQ: 2.0,
      durationSec: 0.28,
      gain: 0.4,
    },
  },
  wave_telegraph: {
    id: 'wave_telegraph',
    priority: 'critical',
    minIntervalMs: 400,
    gain: 0.44,
    detuneJitterRatio: 0.015,
    body: {
      oscType: 'sawtooth',
      startFreqHz: 138,
      endFreqHz: 112,
      durationSec: 0.42,
      gain: 0.68,
      attackSec: 0.03,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.42, gainScale: 0.75 },
        { offsetSec: 0.02, freqRatio: 1.5, durationSec: 0.38, gainScale: 0.42 },
      ],
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 380,
      endFreqHz: 140,
      filterQ: 1.2,
      durationSec: 0.42,
      gain: 0.35,
    },
  },
  core_hit: {
    id: 'core_hit',
    priority: 'critical',
    minIntervalMs: 110,
    gain: 0.56,
    detuneJitterRatio: 0.025,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 900,
      filterQ: 1.4,
      durationSec: 0.025,
      gain: 0.55,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 135,
      endFreqHz: 42,
      durationSec: 0.24,
      gain: 0.95,
      attackSec: 0.004,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.24, gainScale: 0.95 },
        { offsetSec: 0.015, freqRatio: 2.0, durationSec: 0.14, gainScale: 0.35 },
      ],
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 420,
      endFreqHz: 90,
      filterQ: 1.0,
      durationSec: 0.28,
      gain: 0.5,
    },
  },
  victory: {
    id: 'victory',
    priority: 'critical',
    minIntervalMs: 500,
    gain: 0.46,
    detuneJitterRatio: 0,
    body: {
      oscType: 'triangle',
      startFreqHz: 392,
      endFreqHz: 392,
      durationSec: 0.45,
      gain: 0.8,
      attackSec: 0.01,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.38, gainScale: 0.7 },
        { offsetSec: 0.08, freqRatio: 1.25, durationSec: 0.36, gainScale: 0.75 },
        { offsetSec: 0.16, freqRatio: 1.5, durationSec: 0.42, gainScale: 0.8 },
        { offsetSec: 0.24, freqRatio: 2.0, durationSec: 0.45, gainScale: 0.85 },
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
      endFreqHz: 277.18,
      durationSec: 0.45,
      gain: 0.65,
      attackSec: 0.015,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.34, gainScale: 0.75 },
        { offsetSec: 0.11, freqRatio: 0.8909, durationSec: 0.36, gainScale: 0.7 },
        { offsetSec: 0.22, freqRatio: 0.7492, durationSec: 0.44, gainScale: 0.8 },
      ],
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 320,
      endFreqHz: 85,
      filterQ: 1.1,
      durationSec: 0.44,
      gain: 0.4,
    },
  },
} as const satisfies Record<SfxCueId, SfxRecipe>;

export const SFX_CUE_IDS = [
  'place',
  'erase',
  'invalid',
  'pulse',
  'gatling',
  'mortar',
  'laser',
  'arc',
  'kill',
  'breach',
  'pylon_sever',
  'wave_telegraph',
  'core_hit',
  'victory',
  'defeat',
] as const satisfies readonly SfxCueId[];

export const FX_KIND_TO_SFX = {
  [FX_KIND_PULSE]: 'pulse',
  [FX_KIND_GATLING]: 'gatling',
  [FX_KIND_MORTAR]: 'mortar',
  [FX_KIND_LASER]: 'laser',
  [FX_KIND_ARC]: 'arc',
  [FX_KIND_KILL_POP]: 'kill',
  [FX_KIND_BUILDING_HIT]: null,
  [FX_KIND_BUILDING_DESTROYED]: 'breach',
  [FX_KIND_CORE_HIT]: 'core_hit',
  [FX_KIND_PYLON_SEVERED]: 'pylon_sever',
  [FX_KIND_WAVE_BURST]: 'wave_telegraph',
} as const satisfies Record<FxKindId, SfxCueId | null>;

const FX_KIND_TO_SFX_BY_ID: readonly (SfxCueId | null)[] = [
  FX_KIND_TO_SFX[FX_KIND_PULSE],
  FX_KIND_TO_SFX[FX_KIND_GATLING],
  FX_KIND_TO_SFX[FX_KIND_MORTAR],
  FX_KIND_TO_SFX[FX_KIND_LASER],
  FX_KIND_TO_SFX[FX_KIND_ARC],
  FX_KIND_TO_SFX[FX_KIND_KILL_POP],
  FX_KIND_TO_SFX[FX_KIND_BUILDING_HIT],
  FX_KIND_TO_SFX[FX_KIND_BUILDING_DESTROYED],
  FX_KIND_TO_SFX[FX_KIND_CORE_HIT],
  FX_KIND_TO_SFX[FX_KIND_PYLON_SEVERED],
  FX_KIND_TO_SFX[FX_KIND_WAVE_BURST],
];

export function getSfxCueForFxKind(fxKind: number): SfxCueId | null {
  return FX_KIND_TO_SFX_BY_ID[fxKind] ?? null;
}
