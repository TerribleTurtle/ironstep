import { FX_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import {
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  WAVE_SPAWN_BURSTS,
} from '../sim/config.ts';
import type { MatchStatus } from '../sim/config.ts';
import { isWaveBurstTelegraphed } from '../sim/hudFormat.ts';
import {
  AUDIO_ENGINE_CONFIG,
  SFX_CONFIG,
  getSfxCueForFxKind,
} from './sfxConfig.ts';
import type {
  SfxCueId,
  SfxFilterType,
  SfxNoiseKind,
  SfxOscType,
  SfxPriority,
  SfxRecipe,
} from './sfxConfig.ts';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AudioNoiseBufferPort {
  readonly length: number;
  readonly sampleRate: number;
  getChannelData(channel: number): Float32Array;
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
  playOscillatorLayer(params: {
    readonly type: SfxOscType;
    readonly startFreqHz: number;
    readonly endFreqHz: number;
    readonly startTime: number;
    readonly attackSec: number;
    readonly durationSec: number;
    readonly peakGain: number;
    readonly stopTime: number;
  }): void;
  playNoiseLayer(params: {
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
  }): void;
  sampleOutputPeak(): number;
}

export interface SoundEngineOptions {
  readonly storage?: StorageLike | null;
  readonly nowMs?: () => number;
  readonly random?: () => number;
  readonly isDocumentHidden?: () => boolean;
  readonly backendFactory?: () => AudioBackendPort | null;
  readonly attachVisibilityListener?: boolean;
}

interface ActiveVoiceEntry {
  readonly expiresAtSec: number;
  readonly priority: SfxPriority;
}

function clampExp(value: number): number {
  return value < AUDIO_ENGINE_CONFIG.minExpValue
    ? AUDIO_ENGINE_CONFIG.minExpValue
    : value;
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
 * Returns `null` safely in headless / Node environments without `AudioContext`.
 */
export function createBrowserAudioBackend(): AudioBackendPort | null {
  if (typeof globalThis.AudioContext !== 'function') {
    return null;
  }

  const ctx = new globalThis.AudioContext();
  const masterGain = ctx.createGain();
  masterGain.gain.setValueAtTime(AUDIO_ENGINE_CONFIG.masterGainDefault, ctx.currentTime);

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.setValueAtTime(
    AUDIO_ENGINE_CONFIG.compressor.threshold,
    ctx.currentTime,
  );
  compressor.knee.setValueAtTime(AUDIO_ENGINE_CONFIG.compressor.knee, ctx.currentTime);
  compressor.ratio.setValueAtTime(AUDIO_ENGINE_CONFIG.compressor.ratio, ctx.currentTime);
  compressor.attack.setValueAtTime(
    AUDIO_ENGINE_CONFIG.compressor.attack,
    ctx.currentTime,
  );
  compressor.release.setValueAtTime(
    AUDIO_ENGINE_CONFIG.compressor.release,
    ctx.currentTime,
  );

  const analyser = ctx.createAnalyser();
  analyser.fftSize = AUDIO_ENGINE_CONFIG.analyserFftSize;
  const analyserSamples = new Float32Array(analyser.fftSize);

  masterGain.connect(compressor);
  compressor.connect(ctx.destination);
  compressor.connect(analyser);

  const bufferMap = new WeakMap<AudioNoiseBufferPort, AudioBuffer>();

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
      const tEnd = t0 + params.durationSec;
      const startFreq = clampExp(params.startFreqHz);
      const endFreq = clampExp(params.endFreqHz);
      osc.frequency.setValueAtTime(startFreq, t0);
      if (Math.abs(endFreq - startFreq) > 0.01) {
        osc.frequency.exponentialRampToValueAtTime(endFreq, tEnd);
      }

      const peak = clampExp(params.peakGain);
      const minFloor = AUDIO_ENGINE_CONFIG.minExpValue;
      const attackEnd = Math.min(tEnd, t0 + Math.max(0.001, params.attackSec));
      gain.gain.setValueAtTime(minFloor, t0);
      gain.gain.exponentialRampToValueAtTime(peak, attackEnd);
      gain.gain.exponentialRampToValueAtTime(minFloor, tEnd);

      osc.connect(gain);
      gain.connect(masterGain);
      osc.start(t0);
      osc.stop(params.stopTime);
    },
    playNoiseLayer(params) {
      const rawBuf = bufferMap.get(params.buffer);
      if (rawBuf === undefined) {
        return;
      }
      const src = ctx.createBufferSource();
      src.buffer = rawBuf;
      src.playbackRate.setValueAtTime(clampExp(params.playbackRate), params.startTime);

      const filter = ctx.createBiquadFilter();
      filter.type = params.filterType;
      const t0 = params.startTime;
      const tEnd = t0 + params.durationSec;
      const startF = clampExp(params.startFreqHz);
      const endF = clampExp(params.endFreqHz);
      filter.frequency.setValueAtTime(startF, t0);
      if (Math.abs(endF - startF) > 0.01) {
        filter.frequency.exponentialRampToValueAtTime(endF, tEnd);
      }
      filter.Q.setValueAtTime(Math.max(0.01, params.filterQ), t0);

      const gain = ctx.createGain();
      const peak = clampExp(params.peakGain);
      gain.gain.setValueAtTime(peak, t0);
      gain.gain.exponentialRampToValueAtTime(AUDIO_ENGINE_CONFIG.minExpValue, tEnd);

      src.connect(filter);
      filter.connect(gain);
      gain.connect(masterGain);
      src.start(t0);
      src.stop(params.stopTime);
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
 * Zero-asset procedural Web Audio synth engine for Pylon Fall.
 * - Lazy gesture unlock; silently drops pre-unlock cues (never queues bursts)
 * - Suspends/drops cues when `document.hidden === true`
 * - Persistent mute state backed by `localStorage` with click-free masterGain ramp
 * - Strict forward-only tick gate (`tick === lastProcessedTick + 1`) for lockstep rewind safety
 * - Per-cue cooldown throttling + 14-voice global budget reserving 4 `critical` slots
 * - Pre-generated shared white/pink/brown noise buffers (zero per-trigger buffer allocations)
 */
export class SoundEngine {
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

  private readonly lastPlayedMs = new Map<SfxCueId, number>();
  private readonly activeVoices: ActiveVoiceEntry[] = [];

  private lastProcessedTick = -1;
  private lastTelegraphedBurstIndex = -1;
  private lastMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;

  public constructor(options: SoundEngineOptions = {}) {
    this.storage =
      options.storage !== undefined ? options.storage : getDefaultStorage();
    this.nowMs =
      options.nowMs ??
      (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.random = options.random ?? (() => Math.random());
    this.isDocumentHidden = options.isDocumentHidden ?? getDefaultDocumentHidden;
    this.backendFactory = options.backendFactory ?? createBrowserAudioBackend;
    this.attachVisibilityListener = options.attachVisibilityListener ?? true;

    this.muted = this.readPersistedMute();

    if (this.attachVisibilityListener && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public getBackendState(): 'uninitialized' | 'suspended' | 'running' | 'closed' {
    return this.backend === null ? 'uninitialized' : this.backend.state;
  }

  public getActiveVoiceCount(): number {
    this.pruneExpiredVoices();
    return this.activeVoices.length;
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
    if (!this.isDocumentHidden() && this.backend.state === 'suspended') {
      void this.backend.resume();
    }
    return this.backend.state === 'running';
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

  /** Reset simulation tick/telegraph tracking on New Seed / Retry / Preset change. */
  public resetSession(): void {
    this.lastProcessedTick = -1;
    this.lastTelegraphedBurstIndex = -1;
    this.lastMatchStatus = MATCH_STATUS_ACTIVE;
  }

  /**
   * Synchronize tick & status watermarks silently on non-live frames (`seek` / `catchup` / `init`)
   * so audio never fires during rewinds yet resumes cleanly on the next live tick.
   */
  public syncWatermark(tick: number, matchStatus: MatchStatus): void {
    if (this.disposed) {
      return;
    }
    if (tick < this.lastProcessedTick) {
      this.lastTelegraphedBurstIndex = -1;
    }
    this.lastProcessedTick = tick;
    this.lastMatchStatus = matchStatus;
  }

  /**
   * Process one Worker render-frame's transient FX & HUD events under strict forward-only gating.
   * Fires zero sounds on initial frame, paused redraws, rewind scrubs, or multi-tick jumps.
   */
  public processSimFrame(
    tick: number,
    fxEvents: Int32Array | null | undefined,
    nextBurstIndex: number,
    matchStatus: MatchStatus,
  ): number {
    if (this.disposed) {
      return 0;
    }

    if (this.lastProcessedTick < 0) {
      this.lastProcessedTick = tick;
      this.lastMatchStatus = matchStatus;
      this.lastTelegraphedBurstIndex = -1;
      return 0;
    }

    if (tick !== this.lastProcessedTick + 1) {
      if (tick < this.lastProcessedTick) {
        this.lastTelegraphedBurstIndex = -1;
      }
      this.lastProcessedTick = tick;
      this.lastMatchStatus = matchStatus;
      return 0;
    }

    this.lastProcessedTick = tick;
    let triggered = 0;

    // 1. Victory / Defeat stings (critical)
    if (this.lastMatchStatus === MATCH_STATUS_ACTIVE && matchStatus !== MATCH_STATUS_ACTIVE) {
      if (matchStatus === MATCH_STATUS_VICTORY) {
        if (this.play('victory')) triggered++;
      } else if (matchStatus === MATCH_STATUS_DEFEAT) {
        if (this.play('defeat')) triggered++;
      }
    }
    this.lastMatchStatus = matchStatus;

    // 2. Pre-burst directional wave telegraph horn (once per entering burst)
    if (
      matchStatus === MATCH_STATUS_ACTIVE &&
      nextBurstIndex >= 0 &&
      nextBurstIndex !== this.lastTelegraphedBurstIndex
    ) {
      const burst = WAVE_SPAWN_BURSTS[nextBurstIndex];
      if (burst !== undefined && isWaveBurstTelegraphed(burst, tick)) {
        this.lastTelegraphedBurstIndex = nextBurstIndex;
        if (this.play('wave_telegraph')) triggered++;
      }
    }

    // 3. Process transient FX events: schedule critical cues before combat/ambient cues
    if (fxEvents !== undefined && fxEvents !== null && fxEvents.length >= FX_STRIDE_I32) {
      for (let pass = 0; pass < 2; pass++) {
        const wantCritical = pass === 0;
        for (let off = 0; off + FX_STRIDE_I32 <= fxEvents.length; off += FX_STRIDE_I32) {
          const fxKind = fxEvents[off] ?? -1;
          const cue = getSfxCueForFxKind(fxKind);
          if (cue === null) continue;
          const isCritical = SFX_CONFIG[cue].priority === 'critical';
          if (isCritical !== wantCritical) continue;
          if (this.play(cue)) {
            triggered++;
          }
        }
      }
    }

    return triggered;
  }

  /**
   * Synthesize a procedural cue if unlocked, visible, unmuted, past cooldown, and within voice cap.
   * Silently drops pre-unlock, hidden-tab, muted, or throttled triggers without queueing.
   */
  public play(cueId: SfxCueId): boolean {
    if (this.disposed || this.muted || this.isDocumentHidden()) {
      return false;
    }
    const backend = this.backend;
    if (backend === null || backend.state !== 'running') {
      return false;
    }

    const recipe = SFX_CONFIG[cueId];
    const now = this.nowMs();
    const prevMs = this.lastPlayedMs.get(cueId);
    if (prevMs !== undefined && now - prevMs < recipe.minIntervalMs) {
      return false;
    }

    this.pruneExpiredVoices();
    const maxAllowed =
      recipe.priority === 'critical'
        ? AUDIO_ENGINE_CONFIG.maxVoices
        : AUDIO_ENGINE_CONFIG.maxVoices - AUDIO_ENGINE_CONFIG.reservedCriticalVoices;
    if (this.activeVoices.length >= maxAllowed) {
      return false;
    }

    const t0 = backend.currentTime;
    const totalDurationSec = this.synthesizeRecipe(backend, recipe, t0);
    this.lastPlayedMs.set(cueId, now);
    this.activeVoices.push({
      expiresAtSec: t0 + totalDurationSec + AUDIO_ENGINE_CONFIG.stopPaddingSec,
      priority: recipe.priority,
    });
    return true;
  }

  /** Sample current digital peak magnitude from the post-compressor AnalyserNode side-tap. */
  public sampleOutputPeak(): number {
    if (this.disposed || this.backend === null || this.backend.state !== 'running') {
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
    if (this.backend !== null) {
      if (this.backend.state !== 'closed') {
        void this.backend.close();
      }
      this.backend = null;
    }
    this.noiseBuffers = null;
  }

  private readonly onVisibilityChange = (): void => {
    if (this.disposed || this.backend === null) {
      return;
    }
    if (this.isDocumentHidden()) {
      if (this.backend.state === 'running') {
        void this.backend.suspend();
      }
    } else if (this.unlocked && this.backend.state === 'suspended') {
      void this.backend.resume();
    }
  };

  private readPersistedMute(): boolean {
    if (this.storage === null) {
      return false;
    }
    try {
      return this.storage.getItem(AUDIO_ENGINE_CONFIG.muteStorageKey) === '1';
    } catch {
      return false;
    }
  }

  private writePersistedMute(muted: boolean): void {
    if (this.storage === null) {
      return;
    }
    try {
      this.storage.setItem(AUDIO_ENGINE_CONFIG.muteStorageKey, muted ? '1' : '0');
    } catch {
      // Ignore storage quota / privacy-mode failures cleanly
    }
  }

  private applyMasterMuteState(backend: AudioBackendPort): void {
    const target = this.muted ? 0 : AUDIO_ENGINE_CONFIG.masterGainDefault;
    backend.setMasterGain(target, AUDIO_ENGINE_CONFIG.muteRampTimeConstantSec);
  }

  private initSharedNoiseBuffers(backend: AudioBackendPort): void {
    const sampleRate = Math.max(8000, backend.sampleRate | 0);
    const frameCount = Math.max(
      1,
      Math.round(sampleRate * AUDIO_ENGINE_CONFIG.noiseBufferDurationSec),
    );
    const white = backend.createNoiseBuffer(frameCount, sampleRate);
    fillWhiteNoise(white.getChannelData(0), this.random);

    const pink = backend.createNoiseBuffer(frameCount, sampleRate);
    fillPinkNoise(pink.getChannelData(0), this.random);

    const brown = backend.createNoiseBuffer(frameCount, sampleRate);
    fillBrownNoise(brown.getChannelData(0), this.random);

    this.noiseBuffers = { white, pink, brown };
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
    recipe: SfxRecipe,
    t0: number,
  ): number {
    const jitterSpan = recipe.detuneJitterRatio;
    const jitter =
      jitterSpan > 0 ? 1 + (this.random() * 2 - 1) * jitterSpan : 1;
    let maxDur = 0.05;
    const pad = AUDIO_ENGINE_CONFIG.stopPaddingSec;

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
