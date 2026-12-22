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
} from '../sim/config.ts';
import type { MatchStatus } from '../sim/config.ts';
import {
  NULLSWARM_AUDIO_CONFIG,
  NULLSWARM_SFX_CONFIG,
  getSfxCueForFxKind,
} from './sfxConfig.ts';
import type { NullSwarmSfxCueId } from './sfxConfig.ts';

export { createBrowserAudioBackend };
export type {
  AudioBackendPort,
  AudioBackendState,
  AudioNoiseBufferPort,
  StorageLike,
};

export type NullSwarmSoundEngineOptions = ProceduralSoundEngineRuntimeOptions;

/**
 * Zero-asset procedural Web Audio cyber synth adapter for Null Swarm.
 * Delegates synthesis, voice budgeting, cooldowns, mute persistence, and browser node
 * cleanup to `@terribleturtles/ironstep/runtime`.
 */
export class NullSwarmSoundEngine {
  private readonly engine: ProceduralSoundEngine<NullSwarmSfxCueId>;
  private lastMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;

  public constructor(options: NullSwarmSoundEngineOptions = {}) {
    this.engine = new ProceduralSoundEngine<NullSwarmSfxCueId>({
      ...options,
      recipes: NULLSWARM_SFX_CONFIG,
      config: NULLSWARM_AUDIO_CONFIG,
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

  public resetSession(): void {
    this.engine.resetTickWatermark();
    this.lastMatchStatus = MATCH_STATUS_ACTIVE;
  }

  /**
   * Synchronize tick & match status silently on non-live frames (`seek` / `catchup` / `init`)
   * so audio stays silent on rewinds while immediately resuming on the next live tick.
   */
  public syncWatermark(tick: number, matchStatus: MatchStatus): void {
    if (this.engine.isDisposed()) {
      return;
    }
    this.engine.syncTickWatermark(tick);
    this.lastMatchStatus = matchStatus;
  }

  /**
   * Process one Worker render-frame's transient FX & match status under strict
   * forward-only gating (`tick === lastProcessedTick + 1`).
   */
  public processSimFrame(
    tick: number,
    fxEvents: Int32Array | null | undefined,
    matchStatus: MatchStatus,
  ): number {
    if (this.engine.isDisposed()) {
      return 0;
    }

    if (!this.engine.advanceLiveTick(tick)) {
      this.lastMatchStatus = matchStatus;
      return 0;
    }

    let triggered = 0;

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

    // Schedule critical cues ahead of combat/ambient bursts on the same tick
    triggered += this.engine.dispatchFxEvents(fxEvents, getSfxCueForFxKind);

    return triggered;
  }

  public play(cueId: NullSwarmSfxCueId): boolean {
    return this.engine.play(cueId);
  }

  public sampleOutputPeak(): number {
    return this.engine.sampleOutputPeak();
  }

  public dispose(): void {
    this.engine.dispose();
  }
}
