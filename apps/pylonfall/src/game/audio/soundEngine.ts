import {
  ProceduralSoundEngine,
  createBrowserAudioBackend,
} from '@terribleturtles/ironstep/runtime';
import type {
  AudioBackendPort,
  AudioBackendState,
  AudioNoiseBufferPort,
  ProceduralSoundEngineRuntimeOptions,
  StorageLike,
} from '@terribleturtles/ironstep/runtime';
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
import type { SfxCueId } from './sfxConfig.ts';

export { createBrowserAudioBackend };
export type {
  AudioBackendPort,
  AudioBackendState,
  AudioNoiseBufferPort,
  StorageLike,
};

export type SoundEngineOptions = ProceduralSoundEngineRuntimeOptions;

/**
 * Zero-asset procedural Web Audio synth adapter for Pylon Fall.
 * Delegates synthesis, voice budgeting, cooldowns, mute persistence, and browser node
 * cleanup to `@terribleturtles/ironstep/runtime` while adding Pylon Fall's wave-telegraph
 * horn and match-status transitions.
 */
export class SoundEngine {
  private readonly engine: ProceduralSoundEngine<SfxCueId>;
  private lastTelegraphedBurstIndex = -1;
  private lastMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;

  public constructor(options: SoundEngineOptions = {}) {
    this.engine = new ProceduralSoundEngine<SfxCueId>({
      ...options,
      recipes: SFX_CONFIG,
      config: AUDIO_ENGINE_CONFIG,
    });
  }

  public isMuted(): boolean {
    return this.engine.isMuted();
  }

  public getBackendState(): AudioBackendState {
    return this.engine.getBackendState();
  }

  public getActiveVoiceCount(): number {
    return this.engine.getActiveVoiceCount();
  }

  public unlock(): boolean {
    return this.engine.unlock();
  }

  public setMuted(muted: boolean): void {
    this.engine.setMuted(muted);
  }

  public toggleMute(): boolean {
    return this.engine.toggleMute();
  }

  /** Reset simulation tick/telegraph tracking on New Seed / Retry / Preset change. */
  public resetSession(): void {
    this.engine.resetTickWatermark();
    this.lastTelegraphedBurstIndex = -1;
    this.lastMatchStatus = MATCH_STATUS_ACTIVE;
  }

  /**
   * Synchronize tick & status watermarks silently on non-live frames (`seek` / `catchup` / `init`)
   * so audio never fires during rewinds yet resumes cleanly on the next live tick.
   */
  public syncWatermark(tick: number, matchStatus: MatchStatus): void {
    if (this.engine.isDisposed()) {
      return;
    }
    if (this.engine.syncTickWatermark(tick)) {
      this.lastTelegraphedBurstIndex = -1;
    }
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
    if (this.engine.isDisposed()) {
      return 0;
    }

    const prevTick = this.engine.getLastProcessedTick();
    if (!this.engine.advanceLiveTick(tick)) {
      if (prevTick < 0 || tick < prevTick) {
        this.lastTelegraphedBurstIndex = -1;
      }
      this.lastMatchStatus = matchStatus;
      return 0;
    }

    let triggered = 0;

    // 1. Victory / Defeat stings (critical)
    if (
      this.lastMatchStatus === MATCH_STATUS_ACTIVE &&
      matchStatus !== MATCH_STATUS_ACTIVE
    ) {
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
    triggered += this.engine.dispatchFxEvents(fxEvents, getSfxCueForFxKind);

    return triggered;
  }

  public play(cueId: SfxCueId): boolean {
    return this.engine.play(cueId);
  }

  public sampleOutputPeak(): number {
    return this.engine.sampleOutputPeak();
  }

  public dispose(): void {
    this.engine.dispose();
  }
}
