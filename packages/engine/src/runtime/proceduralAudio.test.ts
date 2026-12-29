import { describe, expect, it } from 'vitest';
import { FX_STRIDE_I32 } from '../sim/types.ts';
import {
  DEFAULT_MAX_PENDING_CONFIRMED_TICKS,
  DEFAULT_PROCEDURAL_AUDIO_CONFIG,
  ProceduralSoundEngine,
  createBrowserAudioBackend,
} from './proceduralAudio.ts';
import type {
  AudioBackendPort,
  AudioNoiseBufferPort,
  AudioNoiseLayerParams,
  AudioOscillatorLayerParams,
  ProceduralAudioConfig,
  SfxRecipe,
  StorageLike,
} from './proceduralAudio.ts';

type TestCueId = 'click' | 'shot' | 'boom' | 'chord' | 'alert' | 'alarm';

const TEST_RECIPES = {
  click: {
    id: 'click',
    priority: 'ambient',
    minIntervalMs: 30,
    gain: 0.2,
    detuneJitterRatio: 0,
    transient: {
      noise: 'white',
      filterType: 'highpass',
      filterFreqHz: 2000,
      filterQ: 1.2,
      durationSec: 0.02,
      gain: 0.5,
    },
  },
  shot: {
    id: 'shot',
    priority: 'combat',
    minIntervalMs: 50,
    gain: 0.3,
    detuneJitterRatio: 0.05,
    body: {
      oscType: 'triangle',
      startFreqHz: 600,
      endFreqHz: 200,
      durationSec: 0.12,
      gain: 0.8,
      attackSec: 0.004,
    },
  },
  boom: {
    id: 'boom',
    priority: 'combat',
    minIntervalMs: 60,
    gain: 0.4,
    detuneJitterRatio: 0,
    transient: {
      noise: 'pink',
      filterType: 'bandpass',
      filterFreqHz: 800,
      filterQ: 1.0,
      durationSec: 0.03,
      gain: 0.6,
    },
    body: {
      oscType: 'sine',
      startFreqHz: 180,
      endFreqHz: 50,
      durationSec: 0.2,
      gain: 0.9,
      attackSec: 0.005,
    },
    tail: {
      noise: 'brown',
      filterType: 'lowpass',
      startFreqHz: 500,
      endFreqHz: 100,
      filterQ: 1.0,
      durationSec: 0.3,
      gain: 0.5,
    },
  },
  chord: {
    id: 'chord',
    priority: 'critical',
    minIntervalMs: 100,
    gain: 0.5,
    detuneJitterRatio: 0,
    body: {
      oscType: 'triangle',
      startFreqHz: 400,
      endFreqHz: 400,
      durationSec: 0.2,
      gain: 0.8,
      attackSec: 0.01,
      chordSteps: [
        { offsetSec: 0, freqRatio: 1.0, durationSec: 0.15, gainScale: 0.7 },
        { offsetSec: 0.05, freqRatio: 1.5, durationSec: 0.25, gainScale: 0.9 },
      ],
    },
  },
  alert: {
    id: 'alert',
    priority: 'critical',
    minIntervalMs: 40,
    gain: 0.5,
    detuneJitterRatio: 0,
    body: {
      oscType: 'sawtooth',
      startFreqHz: 220,
      endFreqHz: 110,
      durationSec: 0.25,
      gain: 0.85,
      attackSec: 0.005,
    },
  },
  alarm: {
    id: 'alarm',
    priority: 'critical',
    minIntervalMs: 40,
    gain: 0.5,
    detuneJitterRatio: 0,
    body: {
      oscType: 'square',
      startFreqHz: 330,
      endFreqHz: 165,
      durationSec: 0.25,
      gain: 0.85,
      attackSec: 0.005,
    },
  },
} as const satisfies Record<TestCueId, SfxRecipe<TestCueId>>;

const SMALL_CAP_CONFIG = {
  ...DEFAULT_PROCEDURAL_AUDIO_CONFIG,
  maxVoices: 4,
  reservedCriticalVoices: 2,
  muteStorageKey: 'test.audio.muted',
} as const satisfies ProceduralAudioConfig;

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  public throwOnGet = false;
  public throwOnSet = false;

  public getItem(key: string): string | null {
    if (this.throwOnGet) throw new Error('storage blocked');
    return this.map.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    if (this.throwOnSet) throw new Error('quota exceeded');
    this.map.set(key, value);
  }
}

class FakeBackend implements AudioBackendPort {
  public state: 'suspended' | 'running' | 'closed' = 'suspended';
  public currentTime = 1.0;
  public readonly sampleRate = 48000;
  public noiseBuffersCreated = 0;
  public resumeCount = 0;
  public suspendCount = 0;
  public closeCount = 0;
  public masterGainHistory: Array<{ targetGain: number; timeConstantSec: number }> = [];
  public oscCalls: AudioOscillatorLayerParams[] = [];
  public noiseCalls: AudioNoiseLayerParams[] = [];

  public resume(): void {
    this.resumeCount++;
    if (this.state !== 'closed') {
      this.state = 'running';
    }
  }

  public suspend(): void {
    this.suspendCount++;
    if (this.state === 'running') {
      this.state = 'suspended';
    }
  }

  public close(): void {
    this.closeCount++;
    this.state = 'closed';
  }

  public setMasterGain(targetGain: number, timeConstantSec: number): void {
    this.masterGainHistory.push({ targetGain, timeConstantSec });
  }

  public createNoiseBuffer(length: number, sampleRate: number): AudioNoiseBufferPort {
    this.noiseBuffersCreated++;
    const data = new Float32Array(length);
    return {
      length,
      sampleRate,
      getChannelData(): Float32Array {
        return data;
      },
    };
  }

  public playOscillatorLayer(params: AudioOscillatorLayerParams): void {
    this.oscCalls.push(params);
  }

  public playNoiseLayer(params: AudioNoiseLayerParams): void {
    this.noiseCalls.push(params);
  }

  public sampleOutputPeak(): number {
    const latest = this.masterGainHistory[this.masterGainHistory.length - 1];
    if (latest !== undefined && latest.targetGain === 0) return 0;
    return this.oscCalls.length > 0 || this.noiseCalls.length > 0 ? 0.35 : 0;
  }
}

interface FakeAudioParam {
  readonly values: Array<{ kind: 'set' | 'exp' | 'target' | 'cancel'; value: number; time: number }>;
  setValueAtTime(value: number, time: number): void;
  exponentialRampToValueAtTime(value: number, time: number): void;
  setTargetAtTime(value: number, time: number, tc: number): void;
  cancelScheduledValues(time: number): void;
}

function makeFakeAudioParam(): FakeAudioParam {
  const values: Array<{ kind: 'set' | 'exp' | 'target' | 'cancel'; value: number; time: number }> = [];
  return {
    values,
    setValueAtTime(value: number, time: number): void {
      values.push({ kind: 'set', value, time });
    },
    exponentialRampToValueAtTime(value: number, time: number): void {
      values.push({ kind: 'exp', value, time });
    },
    setTargetAtTime(value: number, time: number): void {
      values.push({ kind: 'target', value, time });
    },
    cancelScheduledValues(time: number): void {
      values.push({ kind: 'cancel', value: 0, time });
    },
  };
}

interface FakeNode {
  connections: unknown[];
  disconnectCount: number;
  connect(dest: unknown): void;
  disconnect(): void;
}

interface FakeGainNode extends FakeNode {
  readonly gain: FakeAudioParam;
}

interface FakeOscNode extends FakeNode {
  type: string;
  readonly frequency: FakeAudioParam;
  onended: (() => void) | null;
  startedAt: number | null;
  stoppedAt: number | null;
  start(t: number): void;
  stop(t: number): void;
}

interface FakeBufferSourceNode extends FakeNode {
  buffer: unknown;
  loop?: boolean;
  readonly playbackRate: FakeAudioParam;
  onended: (() => void) | null;
  startedAt: number | null;
  stoppedAt: number | null;
  start(t: number): void;
  stop(t: number): void;
}

interface FakeFilterNode extends FakeNode {
  type: string;
  readonly frequency: FakeAudioParam;
  readonly Q: FakeAudioParam;
}

function makeBaseNode(): FakeNode {
  const connections: unknown[] = [];
  return {
    connections,
    disconnectCount: 0,
    connect(dest: unknown): void {
      connections.push(dest);
    },
    disconnect(): void {
      this.disconnectCount++;
    },
  };
}

function packFx(kinds: readonly number[]): Int32Array {
  const arr = new Int32Array(kinds.length * FX_STRIDE_I32);
  for (let i = 0; i < kinds.length; i++) {
    arr[i * FX_STRIDE_I32] = kinds[i] ?? 0;
  }
  return arr;
}

describe('ProceduralSoundEngine (@terribleturtles/ironstep/runtime)', () => {
  it('operates safely as a headless no-op when AudioContext is unavailable', () => {
    expect(createBrowserAudioBackend()).toBeNull();
    const engine = new ProceduralSoundEngine<TestCueId>({
      recipes: TEST_RECIPES,
      storage: null,
      attachVisibilityListener: false,
    });
    expect(engine.getBackendState()).toBe('uninitialized');
    expect(engine.unlock()).toBe(false);
    expect(engine.play('shot')).toBe(false);
    expect(engine.sampleOutputPeak()).toBe(0);
    expect(engine.getActiveVoiceCount()).toBe(0);
    engine.dispose();
    expect(engine.isDisposed()).toBe(true);
  });

  it('enforces voice cap, reserves critical headroom slots, prioritizes critical FX, and prunes expired voices', () => {
    let nowMs = 1000;
    const backend = new FakeBackend();
    const engine = new ProceduralSoundEngine<TestCueId>({
      recipes: TEST_RECIPES,
      config: SMALL_CAP_CONFIG,
      storage: new MemoryStorage(),
      nowMs: () => nowMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });

    expect(engine.unlock()).toBe(true);
    expect(backend.noiseBuffersCreated).toBe(3);

    // Non-critical cap is maxVoices - reservedCriticalVoices = 2
    expect(engine.play('click')).toBe(true);
    expect(engine.play('shot')).toBe(true);
    expect(engine.getActiveVoiceCount()).toBe(2);

    // Further non-critical cues are rejected while critical slots remain available
    nowMs += 200;
    expect(engine.play('boom')).toBe(false);
    expect(engine.play('click')).toBe(false);

    // Critical cues consume the 2 reserved slots up to maxVoices = 4
    expect(engine.play('alert')).toBe(true);
    expect(engine.play('alarm')).toBe(true);
    expect(engine.getActiveVoiceCount()).toBe(4);

    // Even critical cues are blocked once global maxVoices cap is reached
    nowMs += 200;
    expect(engine.play('chord')).toBe(false);

    // Advancing audio time prunes expired voices and frees slots
    backend.currentTime += 1.0;
    expect(engine.getActiveVoiceCount()).toBe(0);

    // Same-tick dispatchFxEvents schedules critical cues ahead of combat/ambient flood
    // Put 2 combat/ambient cues first, then 2 critical cues in the FX buffer.
    // Pass 0 triggers both critical cues (2/4), then pass 1 cannot exceed non-critical cap (2)
    // because activeVoices.length is already 2!
    const fxMap = (kind: number): TestCueId | null => {
      if (kind === 1) return 'click';
      if (kind === 2) return 'shot';
      if (kind === 3) return 'alert';
      if (kind === 4) return 'alarm';
      return null;
    };
    nowMs += 200;
    const count = engine.dispatchFxEvents(packFx([1, 2, 3, 4]), fxMap);
    expect(count).toBe(2);
    // Both triggered cues must be the critical ones (sawtooth + square), not click/shot
    const recentOscs = backend.oscCalls.slice(-2);
    expect(recentOscs.map((c) => c.type)).toEqual(['sawtooth', 'square']);

    engine.dispose();
  });

  it('enforces per-cue cooldowns, chord steps, and presentation-only detune jitter', () => {
    let nowMs = 5000;
    let randVal = 1.0;
    const backend = new FakeBackend();
    const engine = new ProceduralSoundEngine<TestCueId>({
      recipes: TEST_RECIPES,
      storage: null,
      nowMs: () => nowMs,
      random: () => randVal,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    // First shot plays with +5% detune jitter (rand=1.0 -> 1 + 0.05 = 1.05)
    expect(engine.play('shot')).toBe(true);
    expect(backend.oscCalls[0]?.startFreqHz).toBeCloseTo(600 * 1.05, 5);
    expect(backend.oscCalls[0]?.endFreqHz).toBeCloseTo(200 * 1.05, 5);

    // Cooldown (50 ms) blocks rapid re-triggers of the same cue, not other cues
    nowMs += 49;
    expect(engine.play('shot')).toBe(false);
    expect(engine.play('click')).toBe(true);

    // After cooldown expires, shot plays again with -5% jitter (rand=0.0 -> 0.95)
    nowMs += 1;
    randVal = 0.0;
    expect(engine.play('shot')).toBe(true);
    expect(backend.oscCalls[1]?.startFreqHz).toBeCloseTo(600 * 0.95, 5);

    // Chord steps emit one oscillator layer per step with offset and freqRatio
    expect(engine.play('chord')).toBe(true);
    const chordCalls = backend.oscCalls.slice(-2);
    expect(chordCalls.length).toBe(2);
    expect(chordCalls[0]?.startTime).toBeCloseTo(backend.currentTime, 5);
    expect(chordCalls[0]?.startFreqHz).toBeCloseTo(400, 5);
    expect(chordCalls[1]?.startTime).toBeCloseTo(backend.currentTime + 0.05, 5);
    expect(chordCalls[1]?.startFreqHz).toBeCloseTo(600, 5);

    engine.dispose();
  });

  it('gates live simulation ticks strictly on tick === lastProcessedTick + 1 and tracks watermarks', () => {
    const engine = new ProceduralSoundEngine<TestCueId>({
      recipes: TEST_RECIPES,
      storage: null,
      attachVisibilityListener: false,
    });

    // Initial tick sets watermark silently
    expect(engine.getLastProcessedTick()).toBe(-1);
    expect(engine.advanceLiveTick(0)).toBe(false);
    expect(engine.getLastProcessedTick()).toBe(0);

    // Strict forward step returns true
    expect(engine.advanceLiveTick(1)).toBe(true);
    expect(engine.advanceLiveTick(2)).toBe(true);

    // Paused duplicate tick returns false
    expect(engine.advanceLiveTick(2)).toBe(false);

    // Rewind returns false
    expect(engine.advanceLiveTick(1)).toBe(false);

    // Multi-tick jump returns false
    expect(engine.advanceLiveTick(50)).toBe(false);
    expect(engine.advanceLiveTick(51)).toBe(true);

    // syncTickWatermark reports rewind vs forward seek silently
    expect(engine.syncTickWatermark(20)).toBe(true);
    expect(engine.getLastProcessedTick()).toBe(20);
    expect(engine.advanceLiveTick(21)).toBe(true);
    expect(engine.syncTickWatermark(100)).toBe(false);
    expect(engine.advanceLiveTick(101)).toBe(true);

    // resetTickWatermark resets back to -1
    engine.resetTickWatermark();
    expect(engine.getLastProcessedTick()).toBe(-1);
    expect(engine.advanceLiveTick(10)).toBe(false);
    expect(engine.advanceLiveTick(11)).toBe(true);

    engine.dispose();
    expect(engine.advanceLiveTick(12)).toBe(false);
    expect(engine.syncTickWatermark(0)).toBe(false);
  });

  it('handles mute persistence, storage errors, pre-unlock/hidden drops, and disposal cleanly', () => {
    let hidden = false;
    const storage = new MemoryStorage();
    const backend = new FakeBackend();

    const engine = new ProceduralSoundEngine<TestCueId>({
      recipes: TEST_RECIPES,
      config: SMALL_CAP_CONFIG,
      storage,
      nowMs: () => 1000,
      random: () => 0.5,
      isDocumentHidden: () => hidden,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });

    // Pre-unlock cues drop silently (never queued)
    expect(engine.play('boom')).toBe(false);
    expect(engine.unlock()).toBe(true);
    expect(backend.oscCalls.length).toBe(0);
    expect(backend.noiseCalls.length).toBe(0);

    // Hidden tab drops cues silently
    hidden = true;
    expect(engine.play('boom')).toBe(false);
    hidden = false;
    expect(engine.play('boom')).toBe(true);
    expect(engine.sampleOutputPeak()).toBeGreaterThan(0);

    // Toggle mute persists to storage & ramps master gain to 0
    expect(engine.toggleMute()).toBe(true);
    expect(storage.getItem(SMALL_CAP_CONFIG.muteStorageKey)).toBe('1');
    expect(engine.play('alert')).toBe(false);
    expect(engine.sampleOutputPeak()).toBe(0);
    const mutedGain = backend.masterGainHistory[backend.masterGainHistory.length - 1];
    expect(mutedGain?.targetGain).toBe(0);

    // Storage write error does not crash toggleMute
    storage.throwOnSet = true;
    expect(engine.toggleMute()).toBe(false);
    expect(engine.isMuted()).toBe(false);

    // Dispose closes backend once and silences subsequent calls
    engine.dispose();
    expect(backend.closeCount).toBe(1);
    engine.dispose();
    expect(backend.closeCount).toBe(1);
    expect(engine.unlock()).toBe(false);
    expect(engine.play('alert')).toBe(false);
    expect(engine.sampleOutputPeak()).toBe(0);
    engine.setMuted(true);
    expect(engine.isMuted()).toBe(false);

    // Storage read error on construction falls back cleanly to unmuted
    storage.throwOnGet = true;
    const resilient = new ProceduralSoundEngine<TestCueId>({
      recipes: TEST_RECIPES,
      config: SMALL_CAP_CONFIG,
      storage,
      attachVisibilityListener: false,
    });
    expect(resilient.isMuted()).toBe(false);
    resilient.dispose();
  });

  it('disconnects oscillator, buffer source, filter, and gain nodes in createBrowserAudioBackend onended handlers', () => {
    const createdOscs: FakeOscNode[] = [];
    const createdSources: FakeBufferSourceNode[] = [];
    const createdFilters: FakeFilterNode[] = [];
    const createdGains: FakeGainNode[] = [];
    let analyserFill = [0.25, -0.6, Number.NaN, Number.POSITIVE_INFINITY];

    class FakeAudioContext {
      public state: 'suspended' | 'running' | 'closed' = 'running';
      public currentTime = 2.0;
      public sampleRate = 48000;
      public readonly destination = { kind: 'destination' };

      public resume(): Promise<void> {
        this.state = 'running';
        return Promise.resolve();
      }
      public suspend(): Promise<void> {
        this.state = 'suspended';
        return Promise.resolve();
      }
      public close(): Promise<void> {
        this.state = 'closed';
        return Promise.resolve();
      }
      public createGain(): FakeGainNode {
        const node: FakeGainNode = {
          ...makeBaseNode(),
          gain: makeFakeAudioParam(),
        };
        createdGains.push(node);
        return node;
      }
      public createDynamicsCompressor() {
        return {
          ...makeBaseNode(),
          threshold: makeFakeAudioParam(),
          knee: makeFakeAudioParam(),
          ratio: makeFakeAudioParam(),
          attack: makeFakeAudioParam(),
          release: makeFakeAudioParam(),
        };
      }
      public createAnalyser() {
        return {
          ...makeBaseNode(),
          fftSize: 256,
          getFloatTimeDomainData(target: Float32Array): void {
            for (let i = 0; i < target.length; i++) {
              target[i] = analyserFill[i] ?? 0;
            }
          },
        };
      }
      public createBuffer(_channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          length,
          sampleRate,
          getChannelData(): Float32Array {
            return data;
          },
        };
      }
      public createOscillator(): FakeOscNode {
        const node: FakeOscNode = {
          ...makeBaseNode(),
          type: 'sine',
          frequency: makeFakeAudioParam(),
          onended: null,
          startedAt: null,
          stoppedAt: null,
          start(t: number): void {
            this.startedAt = t;
          },
          stop(t: number): void {
            this.stoppedAt = t;
          },
        };
        createdOscs.push(node);
        return node;
      }
      public createBufferSource(): FakeBufferSourceNode {
        const node: FakeBufferSourceNode = {
          ...makeBaseNode(),
          buffer: null,
          playbackRate: makeFakeAudioParam(),
          onended: null,
          startedAt: null,
          stoppedAt: null,
          start(t: number): void {
            this.startedAt = t;
          },
          stop(t: number): void {
            this.stoppedAt = t;
          },
        };
        createdSources.push(node);
        return node;
      }
      public createBiquadFilter(): FakeFilterNode {
        const node: FakeFilterNode = {
          ...makeBaseNode(),
          type: 'lowpass',
          frequency: makeFakeAudioParam(),
          Q: makeFakeAudioParam(),
        };
        createdFilters.push(node);
        return node;
      }
    }

    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
    Object.defineProperty(globalThis, 'AudioContext', {
      value: FakeAudioContext,
      configurable: true,
      writable: true,
    });

    try {
      const backend = createBrowserAudioBackend(SMALL_CAP_CONFIG);
      expect(backend).not.toBeNull();
      if (backend === null) return;

      // index 0 is masterGain
      expect(createdGains.length).toBe(1);

      // Play oscillator layer and trigger onended -> disconnects osc + voice gain
      backend.playOscillatorLayer({
        type: 'triangle',
        startFreqHz: 0, // tests clamping to >= minExpValue
        endFreqHz: 440,
        startTime: 2.0,
        attackSec: 0.01,
        durationSec: 0.1,
        peakGain: 0.5,
        stopTime: 2.11,
      });

      expect(createdOscs.length).toBe(1);
      expect(createdGains.length).toBe(2);
      const osc = createdOscs[0];
      const oscGain = createdGains[1];
      expect(osc?.frequency.values[0]?.value).toBe(SMALL_CAP_CONFIG.minExpValue);
      expect(osc?.startedAt).toBe(2.0);
      expect(osc?.stoppedAt).toBe(2.11);
      expect(osc?.onended).not.toBeNull();
      osc?.onended?.();
      expect(osc?.disconnectCount).toBe(1);
      expect(oscGain?.disconnectCount).toBe(1);
      expect(osc?.onended).toBeNull();

      // Short duration (durationSec <= attackSec) must NOT schedule two gain ramps at the same timestamp
      backend.playOscillatorLayer({
        type: 'sine',
        startFreqHz: 440,
        endFreqHz: 440,
        startTime: 2.5,
        attackSec: 0.02,
        durationSec: 0.005,
        peakGain: 0.5,
        stopTime: 2.51,
      });
      const shortOscGain = createdGains[2];
      const rampTimes = (shortOscGain?.gain.values ?? [])
        .filter((v) => v.kind === 'exp')
        .map((v) => v.time);
      expect(rampTimes.length).toBe(2);
      expect(rampTimes[0]!).toBeGreaterThan(2.5);
      expect(rampTimes[0]!).toBeLessThan(rampTimes[1]!);
      expect(rampTimes[1]!).toBeCloseTo(2.505, 6);

      // Play noise layer with valid buffer and trigger onended -> disconnects src + filter + voice gain
      const buf = backend.createNoiseBuffer(64, 48000);
      backend.playNoiseLayer({
        buffer: buf,
        playbackRate: 1.0,
        filterType: 'bandpass',
        startFreqHz: 1200,
        endFreqHz: 400,
        filterQ: 1.5,
        startTime: 2.0,
        durationSec: 0.08,
        peakGain: 0.4,
        stopTime: 2.09,
      });

      expect(createdSources.length).toBe(1);
      expect(createdFilters.length).toBe(1);
      expect(createdGains.length).toBe(4);
      const src = createdSources[0];
      const filter = createdFilters[0];
      const noiseGain = createdGains[3];
      expect(src?.startedAt).toBe(2.0);
      expect(src?.stoppedAt).toBe(2.09);
      expect(src?.onended).not.toBeNull();
      src?.onended?.();
      expect(src?.disconnectCount).toBe(1);
      expect(filter?.disconnectCount).toBe(1);
      expect(noiseGain?.disconnectCount).toBe(1);
      expect(src?.onended).toBeNull();

      // Unknown noise buffer is ignored safely without creating nodes
      const foreignBuf: AudioNoiseBufferPort = {
        length: 8,
        sampleRate: 48000,
        getChannelData: () => new Float32Array(8),
      };
      backend.playNoiseLayer({
        buffer: foreignBuf,
        playbackRate: 1.0,
        filterType: 'lowpass',
        startFreqHz: 500,
        endFreqHz: 500,
        filterQ: 1.0,
        startTime: 2.0,
        durationSec: 0.05,
        peakGain: 0.2,
        stopTime: 2.06,
      });
      expect(createdSources.length).toBe(1);

      // sampleOutputPeak returns max finite abs sample
      expect(backend.sampleOutputPeak()).toBeCloseTo(0.6, 5);
      analyserFill = [0, 0, 0, 0];
      expect(backend.sampleOutputPeak()).toBe(0);

      void backend.suspend();
      expect(backend.state).toBe('suspended');
      void backend.resume();
      expect(backend.state).toBe('running');
      void backend.close();
      expect(backend.state).toBe('closed');
    } finally {
      if (origDesc !== undefined) {
        Object.defineProperty(globalThis, 'AudioContext', origDesc);
      } else {
        Reflect.deleteProperty(globalThis, 'AudioContext');
      }
    }
  });

  it('loops shared noise buffers, guards zero/negative duration ramps (tEnd <= t0), and catches AudioContext resume/suspend/close rejections', async () => {
    const createdOscs: FakeOscNode[] = [];
    const createdSources: FakeBufferSourceNode[] = [];
    const createdFilters: FakeFilterNode[] = [];
    const createdGains: FakeGainNode[] = [];

    function makeStrictAudioParam(): FakeAudioParam {
      const base = makeFakeAudioParam();
      return {
        values: base.values,
        setValueAtTime(value: number, time: number): void {
          base.setValueAtTime(value, time);
        },
        exponentialRampToValueAtTime(value: number, time: number): void {
          const last = base.values[base.values.length - 1];
          if (last !== undefined && time <= last.time) {
            throw new RangeError(`exponentialRampToValueAtTime endTime (${time}) <= startTime (${last.time})`);
          }
          base.exponentialRampToValueAtTime(value, time);
        },
        setTargetAtTime(value: number, time: number, tc: number): void {
          base.setTargetAtTime(value, time, tc);
        },
        cancelScheduledValues(time: number): void {
          base.cancelScheduledValues(time);
        },
      };
    }

    class StrictAudioContext {
      public state: 'suspended' | 'running' | 'closed' = 'running';
      public currentTime = 3.0;
      public sampleRate = 48000;
      public readonly destination = { kind: 'destination' };

      public resume(): Promise<void> {
        return Promise.resolve();
      }
      public suspend(): Promise<void> {
        return Promise.resolve();
      }
      public close(): Promise<void> {
        return Promise.resolve();
      }
      public createGain(): FakeGainNode {
        const node: FakeGainNode = { ...makeBaseNode(), gain: makeStrictAudioParam() };
        createdGains.push(node);
        return node;
      }
      public createDynamicsCompressor() {
        return {
          ...makeBaseNode(),
          threshold: makeStrictAudioParam(),
          knee: makeStrictAudioParam(),
          ratio: makeStrictAudioParam(),
          attack: makeStrictAudioParam(),
          release: makeStrictAudioParam(),
        };
      }
      public createAnalyser() {
        return {
          ...makeBaseNode(),
          fftSize: 256,
          getFloatTimeDomainData(): void {},
        };
      }
      public createBuffer(_c: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return { length, sampleRate, getChannelData: () => data };
      }
      public createOscillator(): FakeOscNode {
        const node: FakeOscNode = {
          ...makeBaseNode(),
          type: 'sine',
          frequency: makeStrictAudioParam(),
          onended: null,
          startedAt: null,
          stoppedAt: null,
          start(t: number): void {
            this.startedAt = t;
          },
          stop(t: number): void {
            if (this.startedAt !== null && t < this.startedAt) {
              throw new RangeError('stopTime < startTime');
            }
            this.stoppedAt = t;
          },
        };
        createdOscs.push(node);
        return node;
      }
      public createBufferSource(): FakeBufferSourceNode {
        const node: FakeBufferSourceNode = {
          ...makeBaseNode(),
          buffer: null,
          loop: false,
          playbackRate: makeStrictAudioParam(),
          onended: null,
          startedAt: null,
          stoppedAt: null,
          start(t: number): void {
            this.startedAt = t;
          },
          stop(t: number): void {
            if (this.startedAt !== null && t < this.startedAt) {
              throw new RangeError('stopTime < startTime');
            }
            this.stoppedAt = t;
          },
        };
        createdSources.push(node);
        return node;
      }
      public createBiquadFilter(): FakeFilterNode {
        const node: FakeFilterNode = {
          ...makeBaseNode(),
          type: 'lowpass',
          frequency: makeStrictAudioParam(),
          Q: makeStrictAudioParam(),
        };
        createdFilters.push(node);
        return node;
      }
    }

    const origAudioCtx = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'AudioContext', {
      value: StrictAudioContext,
      configurable: true,
      writable: true,
    });

    const docListeners = new Set<() => void>();
    let docHidden = false;
    Object.defineProperty(globalThis, 'document', {
      value: {
        get hidden() {
          return docHidden;
        },
        addEventListener(_type: string, fn: () => void) {
          docListeners.add(fn);
        },
        removeEventListener(_type: string, fn: () => void) {
          docListeners.delete(fn);
        },
      },
      configurable: true,
      writable: true,
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const backend = createBrowserAudioBackend(SMALL_CAP_CONFIG);
      expect(backend).not.toBeNull();
      if (backend === null) return;

      const noiseBuf = backend.createNoiseBuffer(64, 48000);
      // 1. Zero / negative durationSec must NOT call exponentialRampToValueAtTime with tEnd <= t0, and noise source loops
      expect(() =>
        backend.playOscillatorLayer({
          type: 'sawtooth',
          startFreqHz: 880,
          endFreqHz: 220,
          startTime: 3.0,
          attackSec: 0.01,
          durationSec: 0,
          peakGain: 0.5,
          stopTime: 2.9,
        }),
      ).not.toThrow();
      expect(() =>
        backend.playNoiseLayer({
          buffer: noiseBuf,
          playbackRate: 1.5,
          filterType: 'bandpass',
          startFreqHz: 1600,
          endFreqHz: 300,
          filterQ: 1.0,
          startTime: 3.0,
          durationSec: 0,
          peakGain: 0.5,
          stopTime: 2.9,
        }),
      ).not.toThrow();
      expect(createdSources[0]?.loop).toBe(true);

      // 2. Rejecting AudioContext resume / suspend / close promises never trigger unhandledRejection
      let rejectState: 'suspended' | 'running' | 'closed' = 'suspended';
      const rejectingBackend: AudioBackendPort = {
        get state() {
          return rejectState;
        },
        currentTime: 1.0,
        sampleRate: 48000,
        resume: () => Promise.reject(new Error('NotAllowedError')),
        suspend: () => Promise.reject(new Error('InvalidStateError: suspend')),
        close: () => Promise.reject(new Error('InvalidStateError: close')),
        setMasterGain() {},
        createNoiseBuffer(length, sampleRate) {
          const data = new Float32Array(length);
          return { length, sampleRate, getChannelData: () => data };
        },
        playOscillatorLayer() {},
        playNoiseLayer() {},
        sampleOutputPeak: () => 0,
      };

      const engine = new ProceduralSoundEngine<TestCueId>({
        recipes: TEST_RECIPES,
        storage: null,
        isDocumentHidden: () => docHidden,
        backendFactory: () => rejectingBackend,
        attachVisibilityListener: true,
      });

      engine.unlock();
      rejectState = 'running';
      docHidden = true;
      for (const fn of docListeners) fn();
      rejectState = 'suspended';
      docHidden = false;
      for (const fn of docListeners) fn();
      engine.dispose();

      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      if (origAudioCtx !== undefined) {
        Object.defineProperty(globalThis, 'AudioContext', origAudioCtx);
      } else {
        Reflect.deleteProperty(globalThis, 'AudioContext');
      }
      if (origDoc !== undefined) {
        Object.defineProperty(globalThis, 'document', origDoc);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    }
  });

  it('stages confirmed-only cues in rollback mode, prevents duplicate speculative SFX, supports invalidation and bounded flushing', () => {
    expect(DEFAULT_MAX_PENDING_CONFIRMED_TICKS).toBe(32);

    let nowMs = 5000;
    const backend = new FakeBackend();
    const engine = new ProceduralSoundEngine<TestCueId>({
      recipes: {
        ...TEST_RECIPES,
        alert: { ...TEST_RECIPES.alert, confirmedOnly: true },
        alarm: { ...TEST_RECIPES.alarm, confirmedOnly: true },
      },
      storage: null,
      nowMs: () => nowMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    const mapFx = (kind: number): TestCueId | null => {
      if (kind === 1) return 'shot';
      if (kind === 2) return 'alert';
      if (kind === 3) return 'alarm';
      return null;
    };

    // Initial tick seeds watermarks silently
    expect(engine.processRollbackFxEvents(10, 10, packFx([1, 2]), mapFx)).toBe(0);
    expect(engine.getHighestSpeculativeTick()).toBe(10);
    expect(engine.getLastConfirmedAudioTick()).toBe(10);

    // Speculative tick 11 fires speculative 'shot' once and holds 'alert' + 'alarm'
    nowMs += 100;
    expect(engine.processRollbackFxEvents(11, 10, packFx([1, 2, 3]), mapFx)).toBe(1);

    // Rollback resimulation of tick 11 must NOT double-fire speculative 'shot'
    nowMs += 100;
    expect(engine.processRollbackFxEvents(11, 10, packFx([1, 2]), mapFx)).toBe(0);

    // Confirming tick 11 flushes only the latest resimulated confirmed cue ('alert'), NOT stale 'alarm'
    nowMs += 100;
    expect(engine.flushConfirmedCues(11)).toBe(1);
    expect(engine.flushConfirmedCues(11)).toBe(0);

    // Direct stageConfirmedCue + invalidateSpeculativeAfter drops mispredicted cues
    engine.stageConfirmedCue(12, 'alarm');
    engine.invalidateSpeculativeAfter(11);
    nowMs += 100;
    expect(engine.flushConfirmedCues(12)).toBe(0);

    // syncTickWatermark clears staged cues and advances watermarks
    engine.stageConfirmedCue(13, 'alert');
    engine.syncTickWatermark(20);
    expect(engine.getHighestSpeculativeTick()).toBe(20);
    expect(engine.getLastConfirmedAudioTick()).toBe(20);
    nowMs += 100;
    expect(engine.flushConfirmedCues(25)).toBe(0);

    engine.dispose();
  });
});
