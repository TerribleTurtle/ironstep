import { describe, expect, it } from 'vitest';
import { FX_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import {
  FX_KIND_BOSS_SPAWN,
  FX_KIND_IDS,
  FX_KIND_LEVEL_UP,
  FX_KIND_PULSE_FIRE,
  FX_KIND_REBOOT_EMP,
  FX_KIND_RUNNER_HIT,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  MATCH_STATUS_VICTORY,
} from '../sim/config.ts';
import {
  FX_KIND_TO_SFX,
  NULLSWARM_AUDIO_CONFIG,
  NULLSWARM_SFX_CONFIG,
  NULLSWARM_SFX_CUE_IDS,
} from './sfxConfig.ts';
import type { SfxRecipe } from './sfxConfig.ts';
import { NullSwarmSoundEngine } from './soundEngine.ts';
import type {
  AudioBackendPort,
  AudioNoiseBufferPort,
  StorageLike,
} from './soundEngine.ts';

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
  public oscCalls: Array<{
    startTime: number;
    durationSec: number;
    peakGain: number;
    stopTime: number;
  }> = [];
  public noiseCalls: Array<{
    startTime: number;
    durationSec: number;
    peakGain: number;
    stopTime: number;
  }> = [];
  public closeCount = 0;

  public resume(): void {
    if (this.state !== 'closed') {
      this.state = 'running';
    }
  }

  public suspend(): void {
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
    readonly startTime: number;
    readonly durationSec: number;
    readonly peakGain: number;
    readonly stopTime: number;
  }): void {
    this.oscCalls.push({
      startTime: params.startTime,
      durationSec: params.durationSec,
      peakGain: params.peakGain,
      stopTime: params.stopTime,
    });
  }

  public playNoiseLayer(params: {
    readonly startTime: number;
    readonly durationSec: number;
    readonly peakGain: number;
    readonly stopTime: number;
  }): void {
    this.noiseCalls.push({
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
    return this.oscCalls.length > 0 || this.noiseCalls.length > 0 ? 0.28 : 0;
  }
}

function packFxList(kinds: readonly number[]): Int32Array {
  const out = new Int32Array(kinds.length * FX_STRIDE_I32);
  for (let i = 0; i < kinds.length; i++) {
    out[i * FX_STRIDE_I32] = kinds[i] ?? 0;
  }
  return out;
}

describe('Null Swarm Zero-Asset Procedural Web Audio Cyber Synth', () => {
  it('defines exhaustive NULLSWARM_SFX_CONFIG recipes and FX_KIND_TO_SFX mappings', () => {
    for (const cueId of NULLSWARM_SFX_CUE_IDS) {
      const recipe: SfxRecipe = NULLSWARM_SFX_CONFIG[cueId];
      expect(recipe.id).toBe(cueId);
      expect(recipe.gain).toBeGreaterThan(0);
      expect(recipe.minIntervalMs).toBeGreaterThanOrEqual(40);
      expect(
        recipe.transient !== undefined ||
          recipe.body !== undefined ||
          recipe.tail !== undefined,
      ).toBe(true);
    }

    for (const fxKind of FX_KIND_IDS) {
      const mapped = FX_KIND_TO_SFX[fxKind];
      expect(mapped === null || NULLSWARM_SFX_CONFIG[mapped] !== undefined).toBe(
        true,
      );
    }
  });

  it('operates as a clean headless no-op in Node when AudioContext is absent', () => {
    const engine = new NullSwarmSoundEngine({
      storage: null,
      attachVisibilityListener: false,
    });
    expect(engine.getBackendState()).toBe('uninitialized');
    expect(engine.unlock()).toBe(false);
    expect(engine.play('pulse')).toBe(false);
    expect(engine.sampleOutputPeak()).toBe(0);
    expect(engine.processSimFrame(0, null, MATCH_STATUS_ACTIVE)).toBe(0);
    expect(
      engine.processSimFrame(
        1,
        packFxList([FX_KIND_PULSE_FIRE]),
        MATCH_STATUS_ACTIVE,
      ),
    ).toBe(0);
    engine.dispose();
  });

  it('drops pre-unlock and hidden-tab cues silently and allocates shared noise buffers once', () => {
    let clockMs = 1000;
    let hidden = false;
    const backend = new FakeAudioBackend();
    const engine = new NullSwarmSoundEngine({
      storage: new MemoryStorage(),
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => hidden,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });

    expect(engine.play('pulse')).toBe(false);
    expect(engine.play('reboot')).toBe(false);
    expect(backend.oscCalls.length).toBe(0);

    expect(engine.unlock()).toBe(true);
    expect(backend.noiseBuffersCreated).toBe(3);
    expect(backend.oscCalls.length).toBe(0);

    expect(engine.play('bomb')).toBe(true);
    expect(backend.noiseBuffersCreated).toBe(3);
    expect(backend.oscCalls.length).toBe(1);
    expect(backend.noiseCalls.length).toBe(2);
    const osc = backend.oscCalls[0];
    expect(osc?.stopTime).toBeGreaterThan((osc?.startTime ?? 0) + (osc?.durationSec ?? 0));
    expect(osc?.peakGain).toBeGreaterThanOrEqual(NULLSWARM_AUDIO_CONFIG.minExpValue);

    hidden = true;
    clockMs += 500;
    expect(engine.play('pulse')).toBe(false);

    hidden = false;
    clockMs += 500;
    expect(engine.play('pulse')).toBe(true);
    expect(backend.noiseBuffersCreated).toBe(3);

    engine.dispose();
    expect(backend.closeCount).toBe(1);
  });

  it('gates sim-driven cues strictly on live forward ticks (tick === lastProcessedTick + 1)', () => {
    let clockMs = 2000;
    const backend = new FakeAudioBackend();
    const engine = new NullSwarmSoundEngine({
      storage: new MemoryStorage(),
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    const pulseFx = packFxList([FX_KIND_PULSE_FIRE]);

    expect(engine.processSimFrame(0, pulseFx, MATCH_STATUS_ACTIVE)).toBe(0);

    clockMs += 100;
    expect(engine.processSimFrame(1, pulseFx, MATCH_STATUS_ACTIVE)).toBe(1);

    clockMs += 200;
    expect(engine.processSimFrame(1, pulseFx, MATCH_STATUS_ACTIVE)).toBe(0);

    clockMs += 200;
    expect(engine.processSimFrame(0, pulseFx, MATCH_STATUS_ACTIVE)).toBe(0);

    clockMs += 200;
    expect(engine.processSimFrame(200, pulseFx, MATCH_STATUS_ACTIVE)).toBe(0);

    clockMs += 200;
    expect(engine.processSimFrame(201, pulseFx, MATCH_STATUS_ACTIVE)).toBe(1);

    clockMs += 600;
    expect(engine.processSimFrame(202, null, MATCH_STATUS_VICTORY)).toBe(1);
    clockMs += 600;
    expect(engine.processSimFrame(203, null, MATCH_STATUS_VICTORY)).toBe(0);

    engine.resetSession();
    engine.processSimFrame(10, null, MATCH_STATUS_ACTIVE);
    clockMs += 600;
    expect(engine.processSimFrame(11, null, MATCH_STATUS_DEFEAT)).toBe(1);

    engine.dispose();
  });

  it('enforces per-cue cooldown throttling and 14-voice cap reserving 4 critical slots', () => {
    let clockMs = 5000;
    const backend = new FakeAudioBackend();
    const engine = new NullSwarmSoundEngine({
      storage: new MemoryStorage(),
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    let accepted = 0;
    for (let i = 0; i < 30; i++) {
      if (engine.play('pulse')) accepted++;
    }
    expect(accepted).toBe(1);

    const nonCritCap =
      NULLSWARM_AUDIO_CONFIG.maxVoices -
      NULLSWARM_AUDIO_CONFIG.reservedCriticalVoices;
    const nonCritCues = [
      'arc',
      'beam',
      'bomb',
      'dash',
      'hit',
      'kill',
      'pickup',
      'draft_pick',
    ] as const;
    for (const cue of nonCritCues) {
      expect(engine.play(cue)).toBe(true);
    }
    clockMs += 100;
    expect(engine.play('pulse')).toBe(true);
    expect(engine.getActiveVoiceCount()).toBe(nonCritCap);

    // Further non-critical cues blocked at 10/14
    clockMs += 200;
    expect(engine.play('arc')).toBe(false);
    expect(engine.play('kill')).toBe(false);

    // Critical alerts still succeed inside reserved 4 headroom slots -> 14/14
    expect(engine.play('runner_hit')).toBe(true);
    expect(engine.play('reboot')).toBe(true);
    expect(engine.play('boss_slam')).toBe(true);
    expect(engine.play('level_up')).toBe(true);
    expect(engine.getActiveVoiceCount()).toBe(NULLSWARM_AUDIO_CONFIG.maxVoices);

    // Same-tick mixed FX batch schedules critical cues ahead of combat flood
    backend.currentTime += 5.0;
    clockMs += 1000;
    engine.resetSession();
    engine.processSimFrame(50, null, MATCH_STATUS_ACTIVE);
    const mixedFx = packFxList([
      FX_KIND_PULSE_FIRE,
      FX_KIND_PULSE_FIRE,
      FX_KIND_REBOOT_EMP,
      FX_KIND_RUNNER_HIT,
    ]);
    expect(engine.processSimFrame(51, mixedFx, MATCH_STATUS_ACTIVE)).toBe(3);

    engine.dispose();
  });

  it('persists mute state in localStorage and applies click-free masterGain ramps', () => {
    const storage = new MemoryStorage();
    const backend1 = new FakeAudioBackend();
    const engine1 = new NullSwarmSoundEngine({
      storage,
      nowMs: () => 1000,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend1,
      attachVisibilityListener: false,
    });
    engine1.unlock();
    expect(engine1.isMuted()).toBe(false);
    expect(engine1.play('pulse')).toBe(true);
    expect(engine1.sampleOutputPeak()).toBeGreaterThan(0);

    expect(engine1.toggleMute()).toBe(true);
    expect(storage.getItem(NULLSWARM_AUDIO_CONFIG.muteStorageKey)).toBe('1');
    expect(engine1.play('reboot')).toBe(false);
    expect(engine1.sampleOutputPeak()).toBe(0);
    const lastGain =
      backend1.masterGainHistory[backend1.masterGainHistory.length - 1];
    expect(lastGain?.targetGain).toBe(0);
    expect(lastGain?.timeConstantSec).toBe(
      NULLSWARM_AUDIO_CONFIG.muteRampTimeConstantSec,
    );
    engine1.dispose();

    const backend2 = new FakeAudioBackend();
    const engine2 = new NullSwarmSoundEngine({
      storage,
      nowMs: () => 2000,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend2,
      attachVisibilityListener: false,
    });
    expect(engine2.isMuted()).toBe(true);
    engine2.unlock();
    expect(engine2.play('pulse')).toBe(false);

    engine2.setMuted(false);
    expect(storage.getItem(NULLSWARM_AUDIO_CONFIG.muteStorageKey)).toBe('0');
    expect(engine2.play('pulse')).toBe(true);
    expect(engine2.sampleOutputPeak()).toBeGreaterThan(0);
    engine2.dispose();
  });

  it('gates irreversible cues on confirmedTick and prevents duplicate speculative SFX on rollback resimulations', () => {
    let clockMs = 5000;
    const backend = new FakeAudioBackend();
    const engine = new NullSwarmSoundEngine({
      storage: new MemoryStorage(),
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    // Seed initial tick 10 at confirmedTick 10
    expect(engine.processSimFrame(10, null, MATCH_STATUS_ACTIVE, 10)).toBe(0);

    // Speculative tick 11: pulse fires immediately, but boss_spawn + level_up + reboot stay queued
    clockMs += 150;
    const tick11Fx = packFxList([
      FX_KIND_PULSE_FIRE,
      FX_KIND_BOSS_SPAWN,
      FX_KIND_LEVEL_UP,
      FX_KIND_REBOOT_EMP,
    ]);
    expect(engine.processSimFrame(11, tick11Fx, MATCH_STATUS_ACTIVE, 10)).toBe(1);

    // Rollback resimulation of tick 11 MUST NOT double-fire speculative pulse SFX
    clockMs += 150;
    expect(engine.processSimFrame(11, tick11Fx, MATCH_STATUS_ACTIVE, 10)).toBe(0);

    // Speculative tick 12 with VICTORY must NOT fire victory fanfare before confirmedTick reaches 12
    clockMs += 150;
    expect(engine.processSimFrame(12, null, MATCH_STATUS_VICTORY, 10)).toBe(0);

    // Confirming tick 11 flushes queued irreversible cues (boss_spawn + level_up + reboot), still no victory
    clockMs += 150;
    const flushed11 = engine.flushConfirmedTick(11, MATCH_STATUS_VICTORY, 12);
    expect(flushed11).toBe(3);

    // Confirming tick 12 flushes victory fanfare once
    clockMs += 150;
    const flushed12 = engine.flushConfirmedTick(12, MATCH_STATUS_VICTORY, 12);
    expect(flushed12).toBe(1);

    // Repeated confirm at tick 12 does not double-fire
    clockMs += 150;
    expect(engine.flushConfirmedTick(12, MATCH_STATUS_VICTORY, 12)).toBe(0);

    // Speculative cue invalidated by rollback MUST NOT fire when that tick is later confirmed
    engine.syncWatermark(20, MATCH_STATUS_ACTIVE);
    clockMs += 150;
    expect(
      engine.processSimFrame(21, packFxList([FX_KIND_BOSS_SPAWN]), MATCH_STATUS_ACTIVE, 20),
    ).toBe(0);
    engine.invalidateSpeculativeAfter(20);
    clockMs += 150;
    expect(engine.flushConfirmedTick(21, MATCH_STATUS_ACTIVE, 21)).toBe(0);

    engine.dispose();
  });
});
