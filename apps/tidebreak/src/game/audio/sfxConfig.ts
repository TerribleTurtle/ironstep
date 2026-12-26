import type {
  ProceduralAudioConfig,
  SfxBodyLayer,
  SfxChordStep,
  SfxFilterType,
  SfxNoiseKind,
  SfxOscType,
  SfxPriority,
  SfxRecipe as EngineSfxRecipe,
  SfxTailLayer,
  SfxTransientLayer,
} from '@terribleturtles/ironstep/runtime';
import { FX_TURRET_PULSE } from '../sim/config.ts';

export type {
  SfxBodyLayer,
  SfxChordStep,
  SfxFilterType,
  SfxNoiseKind,
  SfxOscType,
  SfxPriority,
  SfxTailLayer,
  SfxTransientLayer,
};

export type TidebreakSfxCueId =
  | 'wall_paint'
  | 'wall_erase'
  | 'beacon'
  | 'build'
  | 'turret_pulse'
  | 'swarm_clash'
  | 'hive_destroyed'
  | 'core_breach'
  | 'victory'
  | 'defeat';

export type TidebreakSfxRecipe = EngineSfxRecipe<TidebreakSfxCueId>;

export const TIDEBREAK_AUDIO_CONFIG = {
  maxVoices: 14,
  reservedCriticalVoices: 4,
  minExpValue: 0.0001,
  stopPaddingSec: 0.01,
  noiseBufferDurationSec: 0.75,
  masterGainDefault: 0.7,
  muteRampTimeConstantSec: 0.01,
  muteStorageKey: 'tidebreak.audio.muted',
  analyserFftSize: 256,
  compressor: {
    threshold: -10,
    knee: 12,
    ratio: 6,
    attack: 0.003,
    release: 0.15,
  },
} as const satisfies ProceduralAudioConfig;

export const TIDEBREAK_SFX_CONFIG = {
  wall_paint: {
    id: 'wall_paint',
    priority: 'ambient',
    minIntervalMs: 45,
    gain: 0.22,
    detuneJitterRatio: 0.04,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 1850,
      filterQ: 1.8,
      durationSec: 0.016,
      gain: 0.45,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 260,
      endFreqHz: 155,
      durationSec: 0.055,
      gain: 0.72,
      attackSec: 0.002,
    },
  },
  wall_erase: {
    id: 'wall_erase',
    priority: 'ambient',
    minIntervalMs: 55,
    gain: 0.18,
    detuneJitterRatio: 0.04,
    transient: {
      noise: 'pink',
      filterType: 'highpass',
      filterFreqHz: 1400,
      filterQ: 1.2,
      durationSec: 0.02,
      gain: 0.5,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 320,
      endFreqHz: 125,
      durationSec: 0.065,
      gain: 0.52,
      attackSec: 0.003,
    },
  },
  beacon: {
    id: 'beacon',
    priority: 'combat',
    minIntervalMs: 90,
    gain: 0.3,
    detuneJitterRatio: 0.02,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 3400,
      filterQ: 2.5,
      durationSec: 0.014,
      gain: 0.32,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 620,
      endFreqHz: 1180,
      durationSec: 0.14,
      gain: 0.78,
      attackSec: 0.004,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.1, gainScale: 0.72 },
        { offsetSec: 0.045, freqRatio: 1.5, durationSec: 0.12, gainScale: 0.8 },
      ],
    },
  },
  build: {
    id: 'build',
    priority: 'combat',
    minIntervalMs: 90,
    gain: 0.34,
    detuneJitterRatio: 0.02,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 2400,
      filterQ: 2.0,
      durationSec: 0.02,
      gain: 0.48,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 330,
      endFreqHz: 660,
      durationSec: 0.15,
      gain: 0.8,
      attackSec: 0.004,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.11, gainScale: 0.75 },
        { offsetSec: 0.05, freqRatio: 1.25, durationSec: 0.13, gainScale: 0.85 },
      ],
    },
    tail: {
      noise: 'pink',
      filterType: 'lowpass',
      startFreqHz: 920,
      endFreqHz: 260,
      filterQ: 1.1,
      durationSec: 0.14,
      gain: 0.3,
    },
  },
  turret_pulse: {
    id: 'turret_pulse',
    priority: 'combat',
    minIntervalMs: 65,
    gain: 0.22,
    detuneJitterRatio: 0.045,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 3900,
      filterQ: 2.4,
      durationSec: 0.015,
      gain: 0.42,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 940,
      endFreqHz: 320,
      durationSec: 0.08,
      gain: 0.62,
      attackSec: 0.002,
    },
  },
  swarm_clash: {
    id: 'swarm_clash',
    priority: 'ambient',
    minIntervalMs: 60,
    gain: 0.16,
    detuneJitterRatio: 0.05,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 2600,
      filterQ: 1.5,
      durationSec: 0.014,
      gain: 0.48,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 390,
      endFreqHz: 180,
      durationSec: 0.042,
      gain: 0.56,
      attackSec: 0.002,
    },
  },
  hive_destroyed: {
    id: 'hive_destroyed',
    priority: 'critical',
    minIntervalMs: 220,
    gain: 0.56,
    detuneJitterRatio: 0.015,
    transient: {
      noise: 'white',
      filterType: 'bandpass',
      filterFreqHz: 1450,
      filterQ: 1.3,
      durationSec: 0.028,
      gain: 0.68,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 195,
      endFreqHz: 52,
      durationSec: 0.32,
      gain: 0.88,
      attackSec: 0.004,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.24, gainScale: 0.85 },
        { offsetSec: 0.08, freqRatio: 1.5, durationSec: 0.26, gainScale: 0.72 },
      ],
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 680,
      endFreqHz: 90,
      filterQ: 1.2,
      durationSec: 0.4,
      gain: 0.68,
    },
  },
  core_breach: {
    id: 'core_breach',
    priority: 'critical',
    minIntervalMs: 140,
    gain: 0.54,
    detuneJitterRatio: 0.02,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 880,
      filterQ: 1.6,
      durationSec: 0.024,
      gain: 0.62,
    },
    body: {
      oscType: 'sawtooth',
      startFreqHz: 165,
      endFreqHz: 54,
      durationSec: 0.24,
      gain: 0.86,
      attackSec: 0.003,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 460,
      endFreqHz: 88,
      filterQ: 1.1,
      durationSec: 0.26,
      gain: 0.54,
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
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.34, gainScale: 0.72 },
        { offsetSec: 0.08, freqRatio: 1.25, durationSec: 0.36, gainScale: 0.78 },
        { offsetSec: 0.16, freqRatio: 1.5, durationSec: 0.4, gainScale: 0.84 },
        { offsetSec: 0.24, freqRatio: 2.0, durationSec: 0.44, gainScale: 0.9 },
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
      endFreqHz: 220,
      durationSec: 0.45,
      gain: 0.68,
      attackSec: 0.012,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.3, gainScale: 0.75 },
        { offsetSec: 0.11, freqRatio: 0.8909, durationSec: 0.34, gainScale: 0.7 },
        { offsetSec: 0.22, freqRatio: 0.7492, durationSec: 0.42, gainScale: 0.8 },
      ],
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 360,
      endFreqHz: 75,
      filterQ: 1.1,
      durationSec: 0.42,
      gain: 0.42,
    },
  },
} as const satisfies Record<TidebreakSfxCueId, TidebreakSfxRecipe>;

export const TIDEBREAK_SFX_CUE_IDS = [
  'wall_paint',
  'wall_erase',
  'beacon',
  'build',
  'turret_pulse',
  'swarm_clash',
  'hive_destroyed',
  'core_breach',
  'victory',
  'defeat',
] as const satisfies readonly TidebreakSfxCueId[];

export function getTidebreakSfxCueForFxKind(fxKind: number): TidebreakSfxCueId | null {
  return fxKind === FX_TURRET_PULSE ? 'turret_pulse' : null;
}
