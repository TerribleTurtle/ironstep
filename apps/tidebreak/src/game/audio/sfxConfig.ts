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
import { FX_BOMB_BLAST, FX_LURE_DROP, FX_TURRET_PULSE } from '../sim/config.ts';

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
  | 'bomb_blast'
  | 'lure_drop'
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
  masterGainDefault: 0.45,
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
    minIntervalMs: 180,
    gain: 0.13,
    detuneJitterRatio: 0.045,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 2200,
      filterQ: 2.0,
      durationSec: 0.012,
      gain: 0.22,
    },
    body: {
      oscType: 'triangle',
      startFreqHz: 760,
      endFreqHz: 280,
      durationSec: 0.075,
      gain: 0.55,
      attackSec: 0.003,
    },
  },
  bomb_blast: {
    id: 'bomb_blast',
    priority: 'critical',
    minIntervalMs: 120,
    gain: 0.58,
    detuneJitterRatio: 0.03,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 920,
      filterQ: 1.1,
      durationSec: 0.03,
      gain: 0.65,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 155,
      endFreqHz: 38,
      durationSec: 0.34,
      gain: 0.92,
      attackSec: 0.003,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 520,
      endFreqHz: 65,
      filterQ: 1.0,
      durationSec: 0.42,
      gain: 0.68,
    },
  },
  lure_drop: {
    id: 'lure_drop',
    priority: 'combat',
    minIntervalMs: 100,
    gain: 0.28,
    detuneJitterRatio: 0.02,
    body: {
      oscType: 'sine',
      startFreqHz: 480,
      endFreqHz: 720,
      durationSec: 0.18,
      gain: 0.72,
      attackSec: 0.006,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.14, gainScale: 0.72 },
        { offsetSec: 0.055, freqRatio: 1.25, durationSec: 0.16, gainScale: 0.78 },
        { offsetSec: 0.11, freqRatio: 1.5, durationSec: 0.18, gainScale: 0.65 },
      ],
    },
  },
  swarm_clash: {
    id: 'swarm_clash',
    priority: 'ambient',
    minIntervalMs: 260,
    gain: 0.075,
    detuneJitterRatio: 0.05,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 1100,
      filterQ: 1.4,
      durationSec: 0.012,
      gain: 0.22,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 240,
      endFreqHz: 130,
      durationSec: 0.04,
      gain: 0.45,
      attackSec: 0.003,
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
  'bomb_blast',
  'lure_drop',
  'swarm_clash',
  'hive_destroyed',
  'core_breach',
  'victory',
  'defeat',
] as const satisfies readonly TidebreakSfxCueId[];

export function getTidebreakSfxCueForFxKind(fxKind: number): TidebreakSfxCueId | null {
  if (fxKind === FX_TURRET_PULSE) return 'turret_pulse';
  if (fxKind === FX_BOMB_BLAST) return 'bomb_blast';
  if (fxKind === FX_LURE_DROP) return 'lure_drop';
  return null;
}
