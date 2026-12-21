import { describe, expect, it } from 'vitest';
import { FX_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import {
  FX_KIND_CORE_HIT,
  FX_KIND_IDS,
  FX_KIND_PULSE,
  FX_KIND_PYLON_SEVERED,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
  WAVE_SPAWN_BURSTS,
} from '../sim/config.ts';
import {
  AUDIO_ENGINE_CONFIG,
  FX_KIND_TO_SFX,
  SFX_CONFIG,
  SFX_CUE_IDS,
} from './sfxConfig.ts';
import type { SfxRecipe } from './sfxConfig.ts';
import { SoundEngine } from './soundEngine.ts';
import type {
  AudioBackendPort,
  AudioNoiseBufferPort,
  StorageLike,
} from './soundEngine.ts';

interface FakeOscCall {
  readonly startFreqHz: number;
  readonly endFreqHz: number;
  readonly startTime: number;
  readonly durationSec: number;
  readonly peakGain: number;
  readonly stopTime: number;
}

interface FakeNoiseCall {
  readonly buffer: AudioNoiseBufferPort;
  readonly startTime: number;
  readonly durationSec: number;
  readonly peakGain: number;
  readonly stopTime: number;
}

class MemoryStorage implements StorageLike {
  private readonly data = new Map<string, string>();
  public getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  public setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

class FakeAudioBackend implements AudioBackendPort {
  public state: 'suspended' | 'running' | 'closed' = 'suspended';
  public currentTime = 1.0;
  public readonly sampleRate = 48000;
  public noiseBuffersCreated = 0;
  public masterGainHistory: Array<{ targetGain: number; timeConstantSec: number }> = [];
  public oscCalls: FakeOscCall[] = [];
  public noiseCalls: FakeNoiseCall[] = [];
  public resumeCount = 0;
  public suspendCount = 0;
  public closeCount = 0;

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

  public playOscillatorLayer(params: {
    readonly type: string;
    readonly startFreqHz: number;
    readonly endFreqHz: number;
    readonly startTime: number;
    readonly attackSec: number;
    readonly durationSec: number;
    readonly peakGain: number;
    readonly stopTime: number;
  }): void {
    this.oscCalls.push({
      startFreqHz: params.startFreqHz,
      endFreqHz: params.endFreqHz,
      startTime: params.startTime,
      durationSec: params.durationSec,
      peakGain: params.peakGain,
      stopTime: params.stopTime,
    });
  }

  public playNoiseLayer(params: {
    readonly buffer: AudioNoiseBufferPort;
    readonly playbackRate: number;
    readonly filterType: string;
    readonly startFreqHz: number;
    readonly endFreqHz: number;
    readonly filterQ: number;
    readonly startTime: number;
    readonly durationSec: number;
    readonly peakGain: number;
    readonly stopTime: number;
  }): void {
    this.noiseCalls.push({
      buffer: params.buffer,
      startTime: params.startTime,
      durationSec: params.durationSec,
      peakGain: params.peakGain,
      stopTime: params.stopTime,
    });
  }

  public sampleOutputPeak(): number {
    const latest = this.masterGainHistory[this.masterGainHistory.length - 1];
    if (latest !== undefined && latest.targetGain === 0) {
      return 0;
    }
    return this.oscCalls.length > 0 || this.noiseCalls.length > 0 ? 0.25 : 0;
  }
}

function packFxList(kinds: readonly number[]): Int32Array {
  const out = new Int32Array(kinds.length * FX_STRIDE_I32);
  for (let i = 0; i < kinds.length; i++) {
    out[i * FX_STRIDE_I32] = kinds[i] ?? 0;
  }
  return out;
}

describe('Zero-asset Procedural Web Audio SoundEngine', () => {
  it('defines exhaustive SFX_CONFIG recipes and FX_KIND_TO_SFX mappings', () => {
    for (const cueId of SFX_CUE_IDS) {
      const recipe: SfxRecipe = SFX_CONFIG[cueId];
      expect(recipe.id).toBe(cueId);
      expect(recipe.gain).toBeGreaterThan(0);
      expect(recipe.minIntervalMs).toBeGreaterThanOrEqual(35);
      expect(
        recipe.transient !== undefined ||
          recipe.body !== undefined ||
          recipe.tail !== undefined,
      ).toBe(true);
    }

    for (const fxKind of FX_KIND_IDS) {
      const mapped = FX_KIND_TO_SFX[fxKind];
      expect(mapped === null || SFX_CONFIG[mapped] !== undefined).toBe(true);
    }
  });

  it('operates as a clean headless no-op in Node when AudioContext is absent', () => {
    const engine = new SoundEngine({
      storage: null,
      attachVisibilityListener: false,
    });
    expect(engine.getBackendState()).toBe('uninitialized');
    expect(engine.unlock()).toBe(false);
    expect(engine.play('place')).toBe(false);
    expect(engine.sampleOutputPeak()).toBe(0);
    expect(engine.processSimFrame(0, null, 0, MATCH_STATUS_ACTIVE)).toBe(0);
    expect(engine.processSimFrame(1, packFxList([FX_KIND_PULSE]), 0, MATCH_STATUS_ACTIVE)).toBe(0);
    engine.dispose();
  });

  it('drops pre-unlock and hidden-tab cues silently without queueing bursts, and allocates shared noise buffers once', () => {
    let clockMs = 1000;
    let hidden = false;
    const backend = new FakeAudioBackend();
    const engine = new SoundEngine({
      storage: new MemoryStorage(),
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => hidden,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });

    // Before unlock(): cues drop silently
    expect(engine.play('place')).toBe(false);
    expect(engine.play('core_hit')).toBe(false);
    expect(backend.oscCalls.length).toBe(0);

    // Unlock creates shared white/pink/brown buffers ONCE and does NOT replay dropped cues
    expect(engine.unlock()).toBe(true);
    expect(backend.noiseBuffersCreated).toBe(3);
    expect(backend.oscCalls.length).toBe(0);
    expect(backend.noiseCalls.length).toBe(0);

    // Active play triggers oscillator + shared noise buffer with scheduled stop() > startTime
    expect(engine.play('mortar')).toBe(true);
    expect(backend.noiseBuffersCreated).toBe(3);
    expect(backend.oscCalls.length).toBe(1);
    expect(backend.noiseCalls.length).toBe(2);
    const osc = backend.oscCalls[0];
    expect(osc?.stopTime).toBeGreaterThan((osc?.startTime ?? 0) + (osc?.durationSec ?? 0));
    expect(osc?.peakGain).toBeGreaterThanOrEqual(AUDIO_ENGINE_CONFIG.minExpValue);

    // While document.hidden === true, cues drop silently
    hidden = true;
    clockMs += 500;
    expect(engine.play('pulse')).toBe(false);
    expect(backend.oscCalls.length).toBe(1);

    hidden = false;
    clockMs += 500;
    expect(engine.play('pulse')).toBe(true);
    expect(backend.oscCalls.length).toBe(2);
    expect(backend.noiseBuffersCreated).toBe(3);

    engine.dispose();
    expect(backend.closeCount).toBe(1);
  });

  it('gates sim-driven cues strictly on live forward steps (tick === lastProcessedTick + 1)', () => {
    let clockMs = 2000;
    const backend = new FakeAudioBackend();
    const engine = new SoundEngine({
      storage: new MemoryStorage(),
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    const pulseFx = packFxList([FX_KIND_PULSE]);

    // Initial hydrate frame (tick 0): silent
    expect(engine.processSimFrame(0, pulseFx, 0, MATCH_STATUS_ACTIVE)).toBe(0);

    // Live forward step (0 -> 1): plays pulse
    clockMs += 100;
    expect(engine.processSimFrame(1, pulseFx, 0, MATCH_STATUS_ACTIVE)).toBe(1);

    // Paused duplicate tick (1 -> 1): silent
    clockMs += 200;
    expect(engine.processSimFrame(1, pulseFx, 0, MATCH_STATUS_ACTIVE)).toBe(0);

    // Rewind (1 -> 0): silent
    clockMs += 200;
    expect(engine.processSimFrame(0, pulseFx, 0, MATCH_STATUS_ACTIVE)).toBe(0);

    // Multi-tick jump (0 -> 250): silent
    clockMs += 200;
    expect(engine.processSimFrame(250, pulseFx, 0, MATCH_STATUS_ACTIVE)).toBe(0);

    // Next live forward step (250 -> 251): plays again
    clockMs += 200;
    expect(engine.processSimFrame(251, pulseFx, 0, MATCH_STATUS_ACTIVE)).toBe(1);

    // Telegraph window entry (first burst is tick 600, lead 300 -> tick 300 triggers horn once)
    const firstBurst = WAVE_SPAWN_BURSTS[0];
    expect(firstBurst).toBeDefined();
    const teleTick = (firstBurst?.triggerTick ?? 600) - 300;
    engine.processSimFrame(teleTick - 1, null, 0, MATCH_STATUS_ACTIVE); // jump silent
    clockMs += 500;
    expect(engine.processSimFrame(teleTick, null, 0, MATCH_STATUS_ACTIVE)).toBe(1);
    clockMs += 500;
    expect(engine.processSimFrame(teleTick + 1, null, 0, MATCH_STATUS_ACTIVE)).toBe(0);

    // Match Victory / Defeat transitions fire once on live forward step
    clockMs += 600;
    expect(engine.processSimFrame(teleTick + 2, null, -1, MATCH_STATUS_VICTORY)).toBe(1);
    clockMs += 600;
    expect(engine.processSimFrame(teleTick + 3, null, -1, MATCH_STATUS_VICTORY)).toBe(0);

    engine.resetSession();
    engine.processSimFrame(10, null, -1, MATCH_STATUS_ACTIVE);
    clockMs += 600;
    expect(engine.processSimFrame(11, null, -1, MATCH_STATUS_DEFEAT)).toBe(1);

    engine.dispose();
  });

  it('enforces per-cue minIntervalMs throttling and reserves critical voice slots under crowd saturation', () => {
    let clockMs = 5000;
    const backend = new FakeAudioBackend();
    const engine = new SoundEngine({
      storage: new MemoryStorage(),
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    // 30 same-tick pulse hits coalesce into 1 trigger via minIntervalMs
    let accepted = 0;
    for (let i = 0; i < 30; i++) {
      if (engine.play('pulse')) accepted++;
    }
    expect(accepted).toBe(1);

    // Saturate all non-critical slots (maxVoices - reservedCriticalVoices = 10)
    const nonCritCap =
      AUDIO_ENGINE_CONFIG.maxVoices - AUDIO_ENGINE_CONFIG.reservedCriticalVoices;
    const combatCues = ['gatling', 'mortar', 'laser', 'arc', 'kill', 'breach', 'place', 'erase', 'invalid'] as const;
    for (let i = 0; i < combatCues.length; i++) {
      const cue = combatCues[i];
      if (cue !== undefined) {
        expect(engine.play(cue)).toBe(true);
      }
    }
    expect(engine.getActiveVoiceCount()).toBe(nonCritCap);

    // Further non-critical cues are rejected while at non-critical cap
    clockMs += 500;
    expect(engine.play('pulse')).toBe(false);
    expect(engine.play('gatling')).toBe(false);

    // Critical alerts STILL succeed inside reserved headroom slots!
    expect(engine.play('core_hit')).toBe(true);
    expect(engine.play('pylon_sever')).toBe(true);
    expect(engine.play('wave_telegraph')).toBe(true);
    expect(engine.play('victory')).toBe(true);
    expect(engine.getActiveVoiceCount()).toBe(AUDIO_ENGINE_CONFIG.maxVoices);

    // Same-tick FX batch schedules critical alerts ahead of combat flood
    backend.currentTime += 5.0; // expire all prior voices
    clockMs += 1000;
    engine.resetSession();
    engine.processSimFrame(50, null, -1, MATCH_STATUS_ACTIVE);
    const mixedFx = packFxList([
      FX_KIND_PULSE,
      FX_KIND_PULSE,
      FX_KIND_PYLON_SEVERED,
      FX_KIND_CORE_HIT,
    ]);
    expect(engine.processSimFrame(51, mixedFx, -1, MATCH_STATUS_ACTIVE)).toBe(3);

    engine.dispose();
  });

  it('persists mute state in localStorage and applies click-free masterGain ramps', () => {
    const storage = new MemoryStorage();
    const backend1 = new FakeAudioBackend();
    const engine1 = new SoundEngine({
      storage,
      nowMs: () => 1000,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend1,
      attachVisibilityListener: false,
    });
    engine1.unlock();
    expect(engine1.isMuted()).toBe(false);
    expect(engine1.play('place')).toBe(true);
    expect(engine1.sampleOutputPeak()).toBeGreaterThan(0);

    // Toggle mute -> persisted & masterGain ramps cleanly to 0
    expect(engine1.toggleMute()).toBe(true);
    expect(storage.getItem(AUDIO_ENGINE_CONFIG.muteStorageKey)).toBe('1');
    expect(engine1.play('core_hit')).toBe(false);
    expect(engine1.sampleOutputPeak()).toBe(0);
    const lastGain = backend1.masterGainHistory[backend1.masterGainHistory.length - 1];
    expect(lastGain?.targetGain).toBe(0);
    expect(lastGain?.timeConstantSec).toBe(AUDIO_ENGINE_CONFIG.muteRampTimeConstantSec);
    engine1.dispose();

    // Reloaded SoundEngine restores persisted muted state immediately
    const backend2 = new FakeAudioBackend();
    const engine2 = new SoundEngine({
      storage,
      nowMs: () => 2000,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend2,
      attachVisibilityListener: false,
    });
    expect(engine2.isMuted()).toBe(true);
    engine2.unlock();
    expect(engine2.play('place')).toBe(false);

    // Unmute restores synthesis
    engine2.setMuted(false);
    expect(storage.getItem(AUDIO_ENGINE_CONFIG.muteStorageKey)).toBe('0');
    expect(engine2.play('place')).toBe(true);
    expect(engine2.sampleOutputPeak()).toBeGreaterThan(0);
    engine2.dispose();
  });
});
