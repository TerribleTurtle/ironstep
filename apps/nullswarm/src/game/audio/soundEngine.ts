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
 * Irreversible / high-impact cues that MUST NOT fire on speculative rollback ticks
 * (prevents phantom boss stingers, level-up/crate fanfares, or reboot booms on misprediction).
 */
export function isConfirmedOnlySfxCue(cueId: NullSwarmSfxCueId): boolean {
  return (
    cueId === 'level_up' ||
    cueId === 'boss_spawn' ||
    cueId === 'boss_slam' ||
    cueId === 'reboot' ||
    cueId === 'victory' ||
    cueId === 'defeat'
  );
}

/**
 * Zero-asset procedural Web Audio cyber synth adapter for Null Swarm.
 * Inherits synthesis, voice budgeting, cooldowns, mute persistence, browser node cleanup,
 * and speculative/confirmed rollback cue staging from `ProceduralSoundEngine`, adding
 * Null Swarm match-end fanfare transitions.
 */
export class NullSwarmSoundEngine extends ProceduralSoundEngine<NullSwarmSfxCueId> {
  private lastMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;

  public constructor(options: NullSwarmSoundEngineOptions = {}) {
    super({
      ...options,
      recipes: NULLSWARM_SFX_CONFIG,
      config: NULLSWARM_AUDIO_CONFIG,
    });
  }

  public resetSession(): void {
    this.resetTickWatermark();
    this.lastMatchStatus = MATCH_STATUS_ACTIVE;
  }

  /**
   * Synchronize tick & match status silently on non-live frames (`seek` / `catchup` / `init`)
   * so audio stays silent on rewinds while immediately resuming on the next live tick.
   */
  public syncWatermark(tick: number, matchStatus: MatchStatus): void {
    if (this.isDisposed()) {
      return;
    }
    this.syncTickWatermark(tick);
    this.lastMatchStatus = matchStatus;
  }

  /**
   * Process one Worker render-frame's transient FX & match status.
   * - When `confirmedTick` is omitted (solo / classic lockstep), all cues and match-end
   *   fanfares fire immediately under strict forward-only gating (`tick === lastProcessedTick + 1`).
   * - When `confirmedTick` is provided (30 Hz rollback), delegates speculative-safe and
   *   confirmed-only FX staging to `ProceduralSoundEngine.processRollbackFxEvents()` and gates
   *   Victory/Defeat fanfares on `confirmedTick >= tick`.
   */
  public processSimFrame(
    tick: number,
    fxEvents: Int32Array | null | undefined,
    matchStatus: MatchStatus,
    confirmedTick?: number,
  ): number {
    if (this.isDisposed()) {
      return 0;
    }

    if (confirmedTick === undefined) {
      if (!this.advanceLiveTick(tick)) {
        this.lastMatchStatus = matchStatus;
        return 0;
      }

      let triggered = this.playMatchEndTransition(matchStatus);
      triggered += this.dispatchFxEvents(fxEvents, getSfxCueForFxKind);
      return triggered;
    }

    const hadInitialTick = this.getHighestSpeculativeTick() >= 0;
    let triggered = this.processRollbackFxEvents(
      tick,
      confirmedTick,
      fxEvents,
      getSfxCueForFxKind,
      { isConfirmedOnly: isConfirmedOnlySfxCue },
    );
    if (!hadInitialTick) {
      this.lastMatchStatus = matchStatus;
      return 0;
    }
    triggered += this.flushConfirmedTick(confirmedTick, matchStatus, tick);
    return triggered;
  }

  /**
   * Flush queued irreversible cues (`level_up`, `boss_spawn`, `crate_open`, `reboot_emp`)
   * and Victory/Defeat fanfares once `confirmedTick` advances.
   */
  public flushConfirmedTick(
    confirmedTick: number,
    matchStatus: MatchStatus,
    latestSimTick: number = confirmedTick,
  ): number {
    if (this.isDisposed()) {
      return 0;
    }
    let triggered = this.flushConfirmedCues(confirmedTick);
    if (confirmedTick >= latestSimTick) {
      triggered += this.playMatchEndTransition(matchStatus);
    }
    return triggered;
  }

  private playMatchEndTransition(matchStatus: MatchStatus): number {
    let triggered = 0;
    if (
      this.lastMatchStatus === MATCH_STATUS_ACTIVE &&
      matchStatus !== MATCH_STATUS_ACTIVE
    ) {
      if (matchStatus === MATCH_STATUS_VICTORY) {
        if (this.play('victory')) triggered += 1;
      } else if (matchStatus === MATCH_STATUS_DEFEAT) {
        if (this.play('defeat')) triggered += 1;
      }
    }
    this.lastMatchStatus = matchStatus;
    return triggered;
  }
}
