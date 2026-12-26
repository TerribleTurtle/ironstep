import { describe, expect, it } from 'vitest';
import type {
  AudioBackendPort,
  AudioNoiseBufferPort,
  AudioNoiseLayerParams,
  AudioOscillatorLayerParams,
  StorageLike,
} from '@terribleturtles/ironstep/runtime';
import { FX_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import {
  FX_TURRET_PULSE,
  MATCH_ACTIVE,
  MATCH_DEFEAT,
  MATCH_VICTORY,
} from '../sim/config.ts';
import type { TidebreakHudState } from '../sim/config.ts';
import { TIDEBREAK_AUDIO_CONFIG } from './sfxConfig.ts';
import { TidebreakSoundEngine } from './soundEngine.ts';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  public getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  public setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

class FakeAudioBackend implements AudioBackendPort {
  public state: 'suspended' | 'running' | 'closed' = 'suspended';
  public currentTime = 1.0;
  public readonly sampleRate = 48_000;
  public readonly oscCalls: AudioOscillatorLayerParams[] = [];
  public readonly noiseCalls: AudioNoiseLayerParams[] = [];
  public masterGainHistory: number[] = [];

  public resume(): void {
    if (this.state !== 'closed') this.state = 'running';
  }
  public suspend(): void {
    if (this.state === 'running') this.state = 'suspended';
  }
  public close(): void {
    this.state = 'closed';
  }
  public setMasterGain(targetGain: number): void {
    this.masterGainHistory.push(targetGain);
  }
  public createNoiseBuffer(length: number, sampleRate: number): AudioNoiseBufferPort {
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
    const latest = this.masterGainHistory.at(-1);
    if (latest !== undefined && latest === 0) return 0;
    return this.oscCalls.length > 0 || this.noiseCalls.length > 0 ? 0.35 : 0;
  }
}

function makeHud(overrides: Partial<TidebreakHudState> = {}): TidebreakHudState {
  return {
    tick: 0,
    gridSize: 512,
    maxUnits: 50_000,
    totalUnits: 50_000,
    visibleUnits: 4_000,
    friendlyUnits: 20_000,
    enemyUnits: 30_000,
    coreHp: 20_000,
    coreMaxHp: 20_000,
    resources: 600,
    wave: 1,
    kills: 0,
    hivesAlive: 6,
    hivesTotal: 6,
    spawnerCount: 4,
    turretCount: 4,
    wallCount: 40,
    matchStatus: MATCH_ACTIVE,
    beaconX: 300,
    beaconY: 200,
    rebuiltFlowThisTick: false,
    snapshotBytesEstimate: 2_260_000,
    ...overrides,
  };
}

describe('TidebreakSoundEngine procedural cues & lockstep forward gating', () => {
  it('operates cleanly as a headless no-op in Node when AudioContext is absent', () => {
    const engine = new TidebreakSoundEngine({
      storage: null,
      attachVisibilityListener: false,
    });
    expect(engine.getBackendState()).toBe('uninitialized');
    expect(engine.unlock()).toBe(false);
    expect(engine.play('wall_paint')).toBe(false);
    expect(engine.sampleOutputPeak()).toBe(0);
    expect(engine.processSimFrame(makeHud({ tick: 0 }), null).triggered).toBe(0);
    expect(engine.processSimFrame(makeHud({ tick: 1, wallCount: 45 }), null).triggered).toBe(0);
    engine.dispose();
  });

  it('triggers wall_paint, beacon, turret_pulse, swarm_clash, hive_destroyed, core_breach, and match-end cues strictly on live tick === prev + 1', () => {
    let clockMs = 1000;
    const backend = new FakeAudioBackend();
    const engine = new TidebreakSoundEngine({
      storage: new MemoryStorage(),
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    // Tick 0 establishes watermark silently
    expect(engine.processSimFrame(makeHud({ tick: 0 }), null).triggered).toBe(0);

    // Tick 1: wall paint + beacon + turret pulse + swarm clash
    clockMs += 100;
    const fx = new Int32Array(FX_STRIDE_I32);
    fx[0] = FX_TURRET_PULSE;
    const r1 = engine.processSimFrame(
      makeHud({ tick: 1, wallCount: 48, beaconX: 310, kills: 12 }),
      fx,
    );
    expect(r1.triggered).toBe(4);
    expect(r1.coreBreached).toBe(false);

    // Rewind / duplicate tick / jump > +1 MUST emit 0 sounds
    clockMs += 100;
    expect(engine.processSimFrame(makeHud({ tick: 1, coreHp: 19_000 }), null).triggered).toBe(0);
    expect(engine.processSimFrame(makeHud({ tick: 0, hivesAlive: 0 }), null).triggered).toBe(0);
    expect(engine.processSimFrame(makeHud({ tick: 10, hivesAlive: 5, coreHp: 18_000 }), null).triggered).toBe(0);

    // Next live tick (11 === 10 + 1): hive destroyed + core breach emit critical cues + trauma pulse
    clockMs += 250;
    const r11 = engine.processSimFrame(
      makeHud({ tick: 11, hivesAlive: 4, coreHp: 17_500 }),
      null,
    );
    expect(r11.triggered).toBe(2);
    expect(r11.coreBreached).toBe(true);
    expect(r11.traumaPulse).toBeGreaterThanOrEqual(0.55);

    // syncWatermark silences catch-up jumps
    engine.syncWatermark(makeHud({ tick: 50, hivesAlive: 1, coreHp: 10_000 }));
    clockMs += 600;
    const r51 = engine.processSimFrame(
      makeHud({ tick: 51, hivesAlive: 0, coreHp: 10_000, matchStatus: MATCH_VICTORY }),
      null,
    );
    expect(r51.triggered).toBe(2); // victory + hive_destroyed

    // Defeat transition after reset
    engine.syncWatermark(makeHud({ tick: 60, coreHp: 100 }));
    clockMs += 600;
    const r61 = engine.processSimFrame(
      makeHud({ tick: 61, coreHp: 0, matchStatus: MATCH_DEFEAT }),
      null,
    );
    expect(r61.triggered).toBe(2); // defeat + core_breach
    expect(r61.traumaPulse).toBeGreaterThanOrEqual(0.75);
    engine.dispose();
  });

  it('enforces cooldowns, reserves critical voice slots under crowd saturation, and persists mute state', () => {
    let clockMs = 5000;
    const storage = new MemoryStorage();
    const backend = new FakeAudioBackend();
    const engine = new TidebreakSoundEngine({
      storage,
      nowMs: () => clockMs,
      random: () => 0.5,
      isDocumentHidden: () => false,
      backendFactory: () => backend,
      attachVisibilityListener: false,
    });
    engine.unlock();

    // Per-cue cooldown rejects rapid duplicate triggers within minIntervalMs
    expect(engine.play('wall_paint')).toBe(true);
    clockMs += 10;
    expect(engine.play('wall_paint')).toBe(false);
    clockMs += 60;
    expect(engine.play('wall_paint')).toBe(true);

    // Saturate non-critical voice slots; critical core_breach still triggers!
    for (let i = 0; i < 16; i += 1) {
      clockMs += 100;
      engine.play(i % 2 === 0 ? 'swarm_clash' : 'turret_pulse');
    }
    clockMs += 200;
    expect(engine.play('core_breach')).toBe(true);
    expect(engine.sampleOutputPeak()).toBeGreaterThan(0);

    // Mute drops peak to 0 and persists across instances
    expect(engine.toggleMute()).toBe(true);
    expect(storage.getItem(TIDEBREAK_AUDIO_CONFIG.muteStorageKey)).toBe('1');
    expect(engine.sampleOutputPeak()).toBe(0);
    expect(engine.play('hive_destroyed')).toBe(false);
    engine.dispose();

    const engine2 = new TidebreakSoundEngine({
      storage,
      nowMs: () => clockMs,
      backendFactory: () => new FakeAudioBackend(),
      attachVisibilityListener: false,
    });
    expect(engine2.isMuted()).toBe(true);
    engine2.dispose();
  });
});
