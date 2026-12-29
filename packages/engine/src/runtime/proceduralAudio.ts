import { FX_STRIDE_I32 } from '../sim/types.ts';
import { defaultNowMs } from './monotonicClock.ts';

export type SfxPriority = 'critical' | 'combat' | 'ambient';
export type SfxNoiseKind = 'white' | 'pink' | 'brown';
export type SfxOscType = 'sine' | 'triangle' | 'sawtooth' | 'square';
export type SfxFilterType = 'lowpass' | 'highpass' | 'bandpass';
export type AudioBackendState = 'uninitialized' | 'suspended' | 'running' | 'closed';

export const DEFAULT_MAX_PENDING_CONFIRMED_TICKS = 32 as const;

export interface SfxTransientLayer {
  readonly noise: SfxNoiseKind;
  readonly filterType: SfxFilterType;
  readonly filterFreqHz: number;
  readonly filterQ: number;
  readonly durationSec: number;
  readonly gain: number;
}

export interface SfxChordStep {
  readonly offsetSec: number;
  readonly freqRatio: number;
  readonly durationSec: number;
  readonly gainScale: number;
}

export interface SfxBodyLayer {
  readonly oscType: SfxOscType;
  readonly startFreqHz: number;
  readonly endFreqHz: number;
  readonly durationSec: number;
  readonly gain: number;
  readonly attackSec: number;
  /** Optional chord harmonic multipliers played sequentially/stacked (e.g., victory/defeat stings). */
  readonly chordSteps?: readonly SfxChordStep[];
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

export interface SfxRecipe<TCueId extends string = string> {
  readonly id: TCueId;
  readonly priority: SfxPriority;
  readonly minIntervalMs: number;
  readonly gain: number;
  /** Presentation-only pitch/rate jitter ratio (e.g. 0.04 = +/-4%). */
  readonly detuneJitterRatio: number;
  /** When true, rollback cue staging holds this cue until `confirmedTick >= tick`. */
  readonly confirmedOnly?: boolean;
  readonly transient?: SfxTransientLayer;
  readonly body?: SfxBodyLayer;
  readonly tail?: SfxTailLayer;
}

export interface AudioCompressorConfig {
  readonly threshold: number;
  readonly knee: number;
  readonly ratio: number;
  readonly attack: number;
  readonly release: number;
}

export interface ProceduralAudioConfig {
  /** Global concurrent voice cap (within 12-16 budget). */
  readonly maxVoices: number;
  /** Slots strictly reserved for `critical` alerts so combat bursts never starve them. */
  readonly reservedCriticalVoices: number;
  /** Strict exponentialRampToValueAtTime lower clamp (0 throws RangeError). */
  readonly minExpValue: number;
  /** Extra padding before calling source.stop() so envelopes complete cleanly. */
  readonly stopPaddingSec: number;
  /** Shared mono noise AudioBuffer duration generated once on AudioContext init. */
  readonly noiseBufferDurationSec: number;
  /** Default master bus gain before DynamicsCompressorNode. */
  readonly masterGainDefault: number;
  /** Click-free mute/unmute ramp time constant in seconds. */
  readonly muteRampTimeConstantSec: number;
  /** Persistent localStorage key for audio mute preference. */
  readonly muteStorageKey: string;
  /** Analyser FFT size for read-only signal peak verification. */
  readonly analyserFftSize: number;
  /** Master DynamicsCompressorNode settings protecting against -1 dBTP clipping. */
  readonly compressor: AudioCompressorConfig;
}

export const DEFAULT_PROCEDURAL_AUDIO_CONFIG = {
  maxVoices: 14,
  reservedCriticalVoices: 4,
  minExpValue: 0.0001,
  stopPaddingSec: 0.01,
  noiseBufferDurationSec: 0.75,
  masterGainDefault: 0.72,
  muteRampTimeConstantSec: 0.01,
  muteStorageKey: 'ironstep.audio.muted',
  analyserFftSize: 256,
  compressor: {
    threshold: -10,
    knee: 12,
    ratio: 6,
    attack: 0.003,
    release: 0.15,
  },
} as const satisfies ProceduralAudioConfig;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AudioNoiseBufferPort {
  readonly length: number;
  readonly sampleRate: number;
  getChannelData(channel: number): Float32Array;
}

export interface AudioOscillatorLayerParams {
  readonly type: SfxOscType;
  readonly startFreqHz: number;
  readonly endFreqHz: number;
  readonly startTime: number;
  readonly attackSec: number;
  readonly durationSec: number;
  readonly peakGain: number;
  readonly stopTime: number;
}

export interface AudioNoiseLayerParams {
  readonly buffer: AudioNoiseBufferPort;
  readonly playbackRate: number;
  readonly filterType: SfxFilterType;
  readonly startFreqHz: number;
  readonly endFreqHz: number;
  readonly filterQ: number;
  readonly startTime: number;
  readonly durationSec: number;
  readonly peakGain: number;
  readonly stopTime: number;
}

export interface AudioBackendPort {
  readonly state: 'suspended' | 'running' | 'closed';
  readonly currentTime: number;
  readonly sampleRate: number;
  resume(): Promise<void> | void;
  suspend(): Promise<void> | void;
  close(): Promise<void> | void;
  setMasterGain(targetGain: number, timeConstantSec: number): void;
  createNoiseBuffer(length: number, sampleRate: number): AudioNoiseBufferPort;
  playOscillatorLayer(params: AudioOscillatorLayerParams): void;
  playNoiseLayer(params: AudioNoiseLayerParams): void;
  sampleOutputPeak(): number;
}

export interface ProceduralSoundEngineRuntimeOptions {
  readonly storage?: StorageLike | null;
  readonly nowMs?: () => number;
  readonly random?: () => number;
  readonly isDocumentHidden?: () => boolean;
  readonly backendFactory?: () => AudioBackendPort | null;
  readonly attachVisibilityListener?: boolean;
}

export interface RollbackFxDispatchOptions<TCueId extends string> {
  /** Override predicate identifying irreversible cues held until `confirmedTick >= tick`. */
  readonly isConfirmedOnly?: (cueId: TCueId) => boolean;
  readonly fxStride?: number;
}

export interface ProceduralSoundEngineOptions<TCueId extends string>
  extends ProceduralSoundEngineRuntimeOptions {
  readonly recipes: Readonly<Record<TCueId, SfxRecipe<TCueId>>>;
  readonly config?: ProceduralAudioConfig;
  /** Maximum speculative tick lookback retained for staged confirmed-only cues (default `32`). */
  readonly maxPendingConfirmedTicks?: number;
}

interface ActiveVoiceEntry {
  readonly expiresAtSec: number;
}

function clampExp(value: number, minExpValue: number): number {
  return value < minExpValue ? minExpValue : value;
}

function invokeBackendAsyncSafe(op: () => Promise<void> | void): void {
  try {
    const res = op();
    if (res !== undefined && typeof res.catch === 'function') {
      void res.catch(() => {
        // Ignore browser autoplay / invalid-state rejections cleanly
      });
    }
  } catch {
    // Ignore synchronous AudioContext state errors cleanly
  }
}

function fillWhiteNoise(data: Float32Array, rand: () => number): void {
  for (let i = 0; i < data.length; i++) {
    data[i] = rand() * 2 - 1;
  }
}

function fillPinkNoise(data: Float32Array, rand: () => number): void {
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < data.length; i++) {
    const white = rand() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    const sample = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
    data[i] = Math.max(-1, Math.min(1, sample));
  }
}

function fillBrownNoise(data: Float32Array, rand: () => number): void {
  let last = 0;
  for (let i = 0; i < data.length; i++) {
    const white = rand() * 2 - 1;
    last = (last + 0.02 * white) / 1.02;
    data[i] = Math.max(-1, Math.min(1, last * 3.5));
  }
}

/**
 * Native Web Audio API backend wrapping one AudioContext, one master GainNode,
 * one DynamicsCompressorNode for -1 dBTP headroom, and a read-only AnalyserNode side-tap.
 * Disconnects finished voice nodes on `onended` to prevent audio graph node leaks.
 * Returns `null` safely in headless / Node environments without `AudioContext`.
 */
export function createBrowserAudioBackend(
  config: ProceduralAudioConfig = DEFAULT_PROCEDURAL_AUDIO_CONFIG,
): AudioBackendPort | null {
  if (typeof globalThis.AudioContext !== 'function') {
    return null;
  }

  const ctx = new globalThis.AudioContext();
  const masterGain = ctx.createGain();
  masterGain.gain.setValueAtTime(config.masterGainDefault, ctx.currentTime);

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.setValueAtTime(config.compressor.threshold, ctx.currentTime);
  compressor.knee.setValueAtTime(config.compressor.knee, ctx.currentTime);
  compressor.ratio.setValueAtTime(config.compressor.ratio, ctx.currentTime);
  compressor.attack.setValueAtTime(config.compressor.attack, ctx.currentTime);
  compressor.release.setValueAtTime(config.compressor.release, ctx.currentTime);

  const analyser = ctx.createAnalyser();
  analyser.fftSize = config.analyserFftSize;
  const analyserSamples = new Float32Array(analyser.fftSize);

  masterGain.connect(compressor);
  compressor.connect(ctx.destination);
  compressor.connect(analyser);

  const bufferMap = new WeakMap<AudioNoiseBufferPort, AudioBuffer>();
  const minFloor = config.minExpValue;

  return {
    get state(): 'suspended' | 'running' | 'closed' {
      const s = ctx.state;
      if (s === 'running' || s === 'closed') {
        return s;
      }
      return 'suspended';
    },
    get currentTime(): number {
      return ctx.currentTime;
    },
    get sampleRate(): number {
      return ctx.sampleRate;
    },
    resume() {
      return ctx.resume();
    },
    suspend() {
      return ctx.suspend();
    },
    close() {
      return ctx.close();
    },
    setMasterGain(targetGain: number, timeConstantSec: number) {
      const now = ctx.currentTime;
      masterGain.gain.cancelScheduledValues(now);
      masterGain.gain.setTargetAtTime(Math.max(0, targetGain), now, timeConstantSec);
    },
    createNoiseBuffer(length: number, sampleRate: number): AudioNoiseBufferPort {
      const raw = ctx.createBuffer(1, Math.max(1, length | 0), sampleRate);
      const port: AudioNoiseBufferPort = {
        length: raw.length,
        sampleRate: raw.sampleRate,
        getChannelData(channel: number): Float32Array {
          return raw.getChannelData(channel);
        },
      };
      bufferMap.set(port, raw);
      return port;
    },
    playOscillatorLayer(params) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = params.type;

      const t0 = params.startTime;
      const dur = Math.max(0, params.durationSec);
      const tEnd = t0 + dur;
      const startFreq = clampExp(params.startFreqHz, minFloor);
      const endFreq = clampExp(params.endFreqHz, minFloor);
      osc.frequency.setValueAtTime(startFreq, t0);
      if (tEnd > t0 && Math.abs(endFreq - startFreq) > 0.01) {
        osc.frequency.exponentialRampToValueAtTime(endFreq, tEnd);
      }

      const peak = clampExp(params.peakGain, minFloor);
      const effectiveAttack = Math.max(0.001, params.attackSec);
      const attackEnd =
        dur > effectiveAttack ? t0 + effectiveAttack : t0 + dur * 0.5;
      if (attackEnd > t0 && attackEnd < tEnd) {
        gain.gain.setValueAtTime(minFloor, t0);
        gain.gain.exponentialRampToValueAtTime(peak, attackEnd);
        gain.gain.exponentialRampToValueAtTime(minFloor, tEnd);
      } else {
        gain.gain.setValueAtTime(peak, t0);
        if (tEnd > t0) {
          gain.gain.exponentialRampToValueAtTime(minFloor, tEnd);
        }
      }

      osc.connect(gain);
      gain.connect(masterGain);
      osc.onended = (): void => {
        osc.onended = null;
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(t0);
      osc.stop(Math.max(t0, params.stopTime));
    },
    playNoiseLayer(params) {
      const rawBuf = bufferMap.get(params.buffer);
      if (rawBuf === undefined) {
        return;
      }
      const src = ctx.createBufferSource();
      src.buffer = rawBuf;
      src.loop = true;
      src.playbackRate.setValueAtTime(
        clampExp(params.playbackRate, minFloor),
        params.startTime,
      );

      const filter = ctx.createBiquadFilter();
      filter.type = params.filterType;
      const t0 = params.startTime;
      const dur = Math.max(0, params.durationSec);
      const tEnd = t0 + dur;
      const startF = clampExp(params.startFreqHz, minFloor);
      const endF = clampExp(params.endFreqHz, minFloor);
      filter.frequency.setValueAtTime(startF, t0);
      if (tEnd > t0 && Math.abs(endF - startF) > 0.01) {
        filter.frequency.exponentialRampToValueAtTime(endF, tEnd);
      }
      filter.Q.setValueAtTime(Math.max(0.01, params.filterQ), t0);

      const gain = ctx.createGain();
      const peak = clampExp(params.peakGain, minFloor);
      gain.gain.setValueAtTime(peak, t0);
      if (tEnd > t0) {
        gain.gain.exponentialRampToValueAtTime(minFloor, tEnd);
      }

      src.connect(filter);
      filter.connect(gain);
      gain.connect(masterGain);
      src.onended = (): void => {
        src.onended = null;
        src.disconnect();
        filter.disconnect();
        gain.disconnect();
      };
      src.start(t0);
      src.stop(Math.max(t0, params.stopTime));
    },
    sampleOutputPeak(): number {
      analyser.getFloatTimeDomainData(analyserSamples);
      let peak = 0;
      for (let i = 0; i < analyserSamples.length; i++) {
        const sample = analyserSamples[i] ?? 0;
        if (Number.isFinite(sample)) {
          const mag = Math.abs(sample);
          if (mag > peak) peak = mag;
        }
      }
      return peak;
    },
  };
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage;
    }
  } catch {
    // Storage may be unavailable in restricted sandboxes
  }
  return null;
}

function getDefaultDocumentHidden(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  return document.hidden === true;
}

/**
 * Generic zero-asset procedural Web Audio synth engine for lockstep browser games:
 * - Lazy gesture unlock; silently drops pre-unlock cues (never queues bursts)
 * - Suspends/drops cues when `document.hidden === true` via `visibilitychange`
 * - Persistent mute state backed by `localStorage` with click-free `masterGain` ramp
 * - Strict forward-only tick gate (`tick === lastProcessedTick + 1`) for lockstep/rewind safety
 * - Per-cue cooldown throttling + global voice budget reserving `critical` slots
 * - Pre-generated shared white/pink/brown noise buffers (`0` per-trigger buffer allocations)
 */
export class ProceduralSoundEngine<TCueId extends string> {
  private readonly recipes: Readonly<Record<TCueId, SfxRecipe<TCueId>>>;
  private readonly config: ProceduralAudioConfig;
  private readonly storage: StorageLike | null;
  private readonly nowMs: () => number;
  private readonly random: () => number;
  private readonly isDocumentHidden: () => boolean;
  private readonly backendFactory: () => AudioBackendPort | null;
  private readonly attachVisibilityListener: boolean;

  private backend: AudioBackendPort | null = null;
  private noiseBuffers: Record<SfxNoiseKind, AudioNoiseBufferPort> | null = null;
  private muted: boolean;
  private unlocked = false;
  private disposed = false;

  private readonly lastPlayedMs = new Map<TCueId, number>();
  private readonly activeVoices: ActiveVoiceEntry[] = [];
  private readonly maxPendingConfirmedTicks: number;
  private readonly pendingConfirmedCues = new Map<number, TCueId[]>();
  private lastProcessedTick = -1;
  private highestSpeculativeTick = -1;
  private lastConfirmedAudioTick = -1;

  public constructor(options: ProceduralSoundEngineOptions<TCueId>) {
    this.recipes = options.recipes;
    this.config = options.config ?? DEFAULT_PROCEDURAL_AUDIO_CONFIG;
    const rawMaxPending =
      options.maxPendingConfirmedTicks ?? DEFAULT_MAX_PENDING_CONFIRMED_TICKS;
    this.maxPendingConfirmedTicks =
      Number.isInteger(rawMaxPending) && rawMaxPending >= 1
        ? rawMaxPending
        : DEFAULT_MAX_PENDING_CONFIRMED_TICKS;
    this.storage =
      options.storage !== undefined ? options.storage : getDefaultStorage();
    this.nowMs = options.nowMs ?? defaultNowMs;
    this.random = options.random ?? (() => Math.random());
    this.isDocumentHidden = options.isDocumentHidden ?? getDefaultDocumentHidden;
    this.backendFactory =
      options.backendFactory ?? (() => createBrowserAudioBackend(this.config));
    this.attachVisibilityListener = options.attachVisibilityListener ?? true;

    this.muted = this.readPersistedMute();

    if (this.attachVisibilityListener && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getBackendState(): AudioBackendState {
    return this.backend === null ? 'uninitialized' : this.backend.state;
  }

  public getActiveVoiceCount(): number {
    this.pruneExpiredVoices();
    return this.activeVoices.length;
  }

  public getLastProcessedTick(): number {
    return this.lastProcessedTick;
  }

  public getHighestSpeculativeTick(): number {
    return this.highestSpeculativeTick;
  }

  public getLastConfirmedAudioTick(): number {
    return this.lastConfirmedAudioTick;
  }

  /** Lazily initialize and resume AudioContext on the first user pointer/key gesture. */
  public unlock(): boolean {
    if (this.disposed) {
      return false;
    }

    if (this.backend === null) {
      const created = this.backendFactory();
      if (created === null) {
        return false;
      }
      this.backend = created;
      this.initSharedNoiseBuffers(created);
      this.applyMasterMuteState(created);
    }

    this.unlocked = true;
    const backend = this.backend;
    if (!this.isDocumentHidden() && backend.state === 'suspended') {
      invokeBackendAsyncSafe(() => backend.resume());
    }
    return backend.state === 'running';
  }

  public setMuted(muted: boolean): void {
    if (this.disposed) {
      return;
    }
    this.muted = muted;
    this.writePersistedMute(muted);
    if (this.backend !== null) {
      this.applyMasterMuteState(this.backend);
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  /** Reset simulation tick watermarks and staged rollback cues on New Seed / Retry / Preset change. */
  public resetTickWatermark(): void {
    this.lastProcessedTick = -1;
    this.highestSpeculativeTick = -1;
    this.lastConfirmedAudioTick = -1;
    this.pendingConfirmedCues.clear();
  }

  /**
   * Synchronize tick watermarks silently on non-live frames (`seek` / `catchup` / `init`),
   * clearing any staged speculative cues.
   * Returns `true` when `tick < previousTick` (rewind detected).
   */
  public syncTickWatermark(tick: number): boolean {
    if (this.disposed) {
      return false;
    }
    const rewound = tick < this.lastProcessedTick;
    this.lastProcessedTick = tick;
    this.highestSpeculativeTick = tick;
    this.lastConfirmedAudioTick = tick;
    this.pendingConfirmedCues.clear();
    return rewound;
  }

  /**
   * Advance the strict forward-only tick gate (`tick === lastProcessedTick + 1`).
   * Updates the watermark on every non-disposed call and returns `true` ONLY on live forward steps.
   */
  public advanceLiveTick(tick: number): boolean {
    if (this.disposed) {
      return false;
    }
    if (this.lastProcessedTick < 0) {
      this.lastProcessedTick = tick;
      this.highestSpeculativeTick = tick;
      this.lastConfirmedAudioTick = tick;
      return false;
    }
    const isForwardStep = tick === this.lastProcessedTick + 1;
    this.lastProcessedTick = tick;
    this.highestSpeculativeTick = tick;
    this.lastConfirmedAudioTick = tick;
    return isForwardStep;
  }

  /** Stage an irreversible cue to fire when `flushConfirmedCues(confirmedTick)` reaches `tick`. */
  public stageConfirmedCue(tick: number, cueId: TCueId): void {
    if (this.disposed || tick <= this.lastConfirmedAudioTick) {
      return;
    }
    const existing = this.pendingConfirmedCues.get(tick);
    if (existing !== undefined) {
      existing.push(cueId);
    } else {
      this.pendingConfirmedCues.set(tick, [cueId]);
    }
    this.prunePendingConfirmedCues(tick);
  }

  /**
   * Drop any staged speculative confirmed-only cues beyond `confirmedTick` on rollback
   * so mispredicted high-impact cues never fire after rewind.
   */
  public invalidateSpeculativeAfter(confirmedTick: number): void {
    for (const tickKey of this.pendingConfirmedCues.keys()) {
      if (tickKey > confirmedTick) {
        this.pendingConfirmedCues.delete(tickKey);
      }
    }
  }

  /**
   * Process one rollback-mode FX frame:
   * - Speculative-safe cues fire at most once per monotonic tick (`tick > highestSpeculativeTick`),
   *   preventing duplicate combat SFX during rollback resimulations.
   * - Confirmed-only cues (`options.isConfirmedOnly` or `recipe.confirmedOnly`) are staged per
   *   `tick` and flushed only once `confirmedTick >= tick`.
   */
  public processRollbackFxEvents(
    tick: number,
    confirmedTick: number,
    fxEvents: Int32Array | null | undefined,
    mapFxKind: (fxKind: number) => TCueId | null,
    options?: RollbackFxDispatchOptions<TCueId>,
  ): number {
    if (this.disposed) {
      return 0;
    }
    if (this.highestSpeculativeTick < 0) {
      this.lastProcessedTick = tick;
      this.highestSpeculativeTick = tick;
      this.lastConfirmedAudioTick = Math.max(
        this.lastConfirmedAudioTick,
        confirmedTick,
      );
      return 0;
    }

    const isFreshSpeculativeTick = tick > this.highestSpeculativeTick;
    const fxStride = options?.fxStride ?? FX_STRIDE_I32;
    const isConfirmedOnly =
      options?.isConfirmedOnly ??
      ((cueId: TCueId) => this.recipes[cueId].confirmedOnly === true);

    let triggered = 0;
    const confirmedForTick: TCueId[] = [];

    if (
      fxEvents !== undefined &&
      fxEvents !== null &&
      fxStride > 0 &&
      fxEvents.length >= fxStride
    ) {
      for (let off = 0; off + fxStride <= fxEvents.length; off += fxStride) {
        const fxKind = fxEvents[off];
        if (fxKind === undefined) continue;
        const cueId = mapFxKind(fxKind);
        if (cueId === null) continue;
        if (isConfirmedOnly(cueId)) {
          confirmedForTick.push(cueId);
        } else if (isFreshSpeculativeTick) {
          if (this.play(cueId)) {
            triggered += 1;
          }
        }
      }
    }

    this.lastProcessedTick = tick;
    if (isFreshSpeculativeTick) {
      this.highestSpeculativeTick = tick;
    }

    if (tick > this.lastConfirmedAudioTick) {
      if (confirmedForTick.length > 0) {
        this.pendingConfirmedCues.set(tick, confirmedForTick);
      } else {
        this.pendingConfirmedCues.delete(tick);
      }
      this.prunePendingConfirmedCues(tick);
    }

    triggered += this.flushConfirmedCues(confirmedTick);
    return triggered;
  }

  /** Flush all staged confirmed-only cues with `tick <= confirmedTick` and advance watermark. */
  public flushConfirmedCues(confirmedTick: number): number {
    if (this.disposed || confirmedTick <= this.lastConfirmedAudioTick) {
      return 0;
    }
    let triggered = 0;
    const startTick = Math.max(
      this.lastConfirmedAudioTick + 1,
      confirmedTick - this.maxPendingConfirmedTicks,
    );
    for (let t = startTick; t <= confirmedTick; t += 1) {
      const queued = this.pendingConfirmedCues.get(t);
      if (queued === undefined) continue;
      this.pendingConfirmedCues.delete(t);
      for (let i = 0; i < queued.length; i += 1) {
        const cueId = queued[i];
        if (cueId !== undefined && this.play(cueId)) {
          triggered += 1;
        }
      }
    }
    this.lastConfirmedAudioTick = confirmedTick;
    return triggered;
  }

  /**
   * Dispatch a packed FX event array in two passes so `critical` cues are scheduled
   * ahead of `combat`/`ambient` cues on the same tick.
   */
  public dispatchFxEvents(
    fxEvents: Int32Array | null | undefined,
    mapFxKind: (fxKind: number) => TCueId | null,
    fxStride: number = FX_STRIDE_I32,
  ): number {
    if (
      this.disposed ||
      fxEvents === undefined ||
      fxEvents === null ||
      fxStride <= 0 ||
      fxEvents.length < fxStride
    ) {
      return 0;
    }

    let triggered = 0;
    for (let pass = 0; pass < 2; pass++) {
      const wantCritical = pass === 0;
      for (let off = 0; off + fxStride <= fxEvents.length; off += fxStride) {
        const fxKind = fxEvents[off] ?? -1;
        const cue = mapFxKind(fxKind);
        if (cue === null) continue;
        const isCritical = this.recipes[cue].priority === 'critical';
        if (isCritical !== wantCritical) continue;
        if (this.play(cue)) {
          triggered++;
        }
      }
    }
    return triggered;
  }

  /**
   * Synthesize a procedural cue if unlocked, visible, unmuted, past cooldown, and within voice cap.
   * Silently drops pre-unlock, hidden-tab, muted, or throttled triggers without queueing.
   */
  public play(cueId: TCueId): boolean {
    if (this.disposed || this.muted || this.isDocumentHidden()) {
      return false;
    }
    const backend = this.backend;
    if (backend === null || backend.state !== 'running') {
      return false;
    }

    const recipe = this.recipes[cueId];
    const now = this.nowMs();
    const prevMs = this.lastPlayedMs.get(cueId);
    if (prevMs !== undefined && now - prevMs < recipe.minIntervalMs) {
      return false;
    }

    this.pruneExpiredVoices();
    const maxAllowed =
      recipe.priority === 'critical'
        ? this.config.maxVoices
        : Math.max(0, this.config.maxVoices - this.config.reservedCriticalVoices);
    if (this.activeVoices.length >= maxAllowed) {
      return false;
    }

    const t0 = backend.currentTime;
    const totalDurationSec = this.synthesizeRecipe(backend, recipe, t0);
    this.lastPlayedMs.set(cueId, now);
    this.activeVoices.push({
      expiresAtSec: t0 + totalDurationSec + this.config.stopPaddingSec,
    });
    return true;
  }

  /** Sample current digital peak magnitude from the post-compressor AnalyserNode side-tap. */
  public sampleOutputPeak(): number {
    if (
      this.disposed ||
      this.backend === null ||
      this.backend.state !== 'running'
    ) {
      return 0;
    }
    return this.backend.sampleOutputPeak();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.attachVisibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.activeVoices.length = 0;
    this.lastPlayedMs.clear();
    this.pendingConfirmedCues.clear();
    if (this.backend !== null) {
      const backend = this.backend;
      this.backend = null;
      if (backend.state !== 'closed') {
        invokeBackendAsyncSafe(() => backend.close());
      }
    }
    this.noiseBuffers = null;
  }

  private readonly onVisibilityChange = (): void => {
    if (this.disposed || this.backend === null) {
      return;
    }
    const backend = this.backend;
    if (this.isDocumentHidden()) {
      if (backend.state === 'running') {
        invokeBackendAsyncSafe(() => backend.suspend());
      }
    } else if (this.unlocked && backend.state === 'suspended') {
      invokeBackendAsyncSafe(() => backend.resume());
    }
  };

  private readPersistedMute(): boolean {
    if (this.storage === null) {
      return false;
    }
    try {
      return this.storage.getItem(this.config.muteStorageKey) === '1';
    } catch {
      return false;
    }
  }

  private writePersistedMute(muted: boolean): void {
    if (this.storage === null) {
      return;
    }
    try {
      this.storage.setItem(this.config.muteStorageKey, muted ? '1' : '0');
    } catch {
      // Ignore storage quota / privacy-mode failures cleanly
    }
  }

  private applyMasterMuteState(backend: AudioBackendPort): void {
    const target = this.muted ? 0 : this.config.masterGainDefault;
    backend.setMasterGain(target, this.config.muteRampTimeConstantSec);
  }

  private initSharedNoiseBuffers(backend: AudioBackendPort): void {
    const sampleRate = Math.max(8000, backend.sampleRate | 0);
    const frameCount = Math.max(
      1,
      Math.round(sampleRate * this.config.noiseBufferDurationSec),
    );
    const white = backend.createNoiseBuffer(frameCount, sampleRate);
    fillWhiteNoise(white.getChannelData(0), this.random);

    const pink = backend.createNoiseBuffer(frameCount, sampleRate);
    fillPinkNoise(pink.getChannelData(0), this.random);

    const brown = backend.createNoiseBuffer(frameCount, sampleRate);
    fillBrownNoise(brown.getChannelData(0), this.random);

    this.noiseBuffers = { white, pink, brown };
  }

  private prunePendingConfirmedCues(currentTick: number): void {
    const minKeepTick = currentTick - this.maxPendingConfirmedTicks;
    for (const tickKey of this.pendingConfirmedCues.keys()) {
      if (tickKey < minKeepTick || tickKey <= this.lastConfirmedAudioTick) {
        this.pendingConfirmedCues.delete(tickKey);
      }
    }
  }

  private pruneExpiredVoices(): void {
    if (this.backend === null) {
      this.activeVoices.length = 0;
      return;
    }
    const nowSec = this.backend.currentTime;
    let write = 0;
    for (let i = 0; i < this.activeVoices.length; i++) {
      const entry = this.activeVoices[i];
      if (entry !== undefined && entry.expiresAtSec > nowSec) {
        this.activeVoices[write] = entry;
        write++;
      }
    }
    this.activeVoices.length = write;
  }

  private synthesizeRecipe(
    backend: AudioBackendPort,
    recipe: SfxRecipe<TCueId>,
    t0: number,
  ): number {
    const jitterSpan = recipe.detuneJitterRatio;
    const jitter =
      jitterSpan > 0 ? 1 + (this.random() * 2 - 1) * jitterSpan : 1;
    let maxDur = 0.05;
    const pad = this.config.stopPaddingSec;

    // 1. Transient layer (1-30 ms filtered noise attack)
    if (recipe.transient !== undefined && this.noiseBuffers !== null) {
      const tr = recipe.transient;
      const buf = this.noiseBuffers[tr.noise];
      backend.playNoiseLayer({
        buffer: buf,
        playbackRate: jitter,
        filterType: tr.filterType,
        startFreqHz: tr.filterFreqHz * jitter,
        endFreqHz: tr.filterFreqHz * jitter,
        filterQ: tr.filterQ,
        startTime: t0,
        durationSec: tr.durationSec,
        peakGain: recipe.gain * tr.gain,
        stopTime: t0 + tr.durationSec + pad,
      });
      if (tr.durationSec > maxDur) maxDur = tr.durationSec;
    }

    // 2. Body layer (pitched oscillator sweep or harmonic chord steps)
    if (recipe.body !== undefined) {
      const body = recipe.body;
      if (body.chordSteps !== undefined && body.chordSteps.length > 0) {
        for (let i = 0; i < body.chordSteps.length; i++) {
          const step = body.chordSteps[i];
          if (step === undefined) continue;
          const stepStart = t0 + step.offsetSec;
          backend.playOscillatorLayer({
            type: body.oscType,
            startFreqHz: body.startFreqHz * step.freqRatio * jitter,
            endFreqHz: body.endFreqHz * step.freqRatio * jitter,
            startTime: stepStart,
            attackSec: body.attackSec,
            durationSec: step.durationSec,
            peakGain: recipe.gain * body.gain * step.gainScale,
            stopTime: stepStart + step.durationSec + pad,
          });
          const endOffset = step.offsetSec + step.durationSec;
          if (endOffset > maxDur) maxDur = endOffset;
        }
      } else {
        backend.playOscillatorLayer({
          type: body.oscType,
          startFreqHz: body.startFreqHz * jitter,
          endFreqHz: body.endFreqHz * jitter,
          startTime: t0,
          attackSec: body.attackSec,
          durationSec: body.durationSec,
          peakGain: recipe.gain * body.gain,
          stopTime: t0 + body.durationSec + pad,
        });
        if (body.durationSec > maxDur) maxDur = body.durationSec;
      }
    }

    // 3. Tail layer (filtered pink/brown noise decay)
    if (recipe.tail !== undefined && this.noiseBuffers !== null) {
      const tail = recipe.tail;
      const buf = this.noiseBuffers[tail.noise];
      backend.playNoiseLayer({
        buffer: buf,
        playbackRate: jitter,
        filterType: tail.filterType,
        startFreqHz: tail.startFreqHz * jitter,
        endFreqHz: tail.endFreqHz * jitter,
        filterQ: tail.filterQ,
        startTime: t0,
        durationSec: tail.durationSec,
        peakGain: recipe.gain * tail.gain,
        stopTime: t0 + tail.durationSec + pad,
      });
      if (tail.durationSec > maxDur) maxDur = tail.durationSec;
    }

    return maxDur;
  }
}
