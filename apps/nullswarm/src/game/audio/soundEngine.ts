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
import { FX_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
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

const MAX_PENDING_CONFIRMED_TICKS = 32 as const;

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
 * Delegates synthesis, voice budgeting, cooldowns, mute persistence, and browser node
 * cleanup to `@terribleturtles/ironstep/runtime`, and adds speculative vs. confirmed
 * gating for 30 Hz rollback sessions so resimulations never double-fire audio.
 */
export class NullSwarmSoundEngine {
  private readonly engine: ProceduralSoundEngine<NullSwarmSfxCueId>;
  private lastMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  private highestSpeculativeTick = -1;
  private lastConfirmedAudioTick = -1;
  private readonly pendingConfirmedCues = new Map<number, NullSwarmSfxCueId[]>();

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
    this.highestSpeculativeTick = -1;
    this.lastConfirmedAudioTick = -1;
    this.pendingConfirmedCues.clear();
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
    this.highestSpeculativeTick = tick;
    this.lastConfirmedAudioTick = tick;
    this.pendingConfirmedCues.clear();
  }

  /**
   * Process one Worker render-frame's transient FX & match status.
   * - When `confirmedTick` is omitted (solo / classic lockstep), all cues and match-end
   *   fanfares fire immediately under strict forward-only gating (`tick === lastProcessedTick + 1`).
   * - When `confirmedTick` is provided (30 Hz rollback), speculative-safe combat cues fire
   *   only once per monotonic tick (`tick > highestSpeculativeTick`, never double-firing on
   *   rollback resimulations), while irreversible cues (`level_up`, `boss_spawn`, `crate_open`,
   *   `reboot_emp`, `victory`/`defeat`) are held until `confirmedTick >= tick`.
   */
  public processSimFrame(
    tick: number,
    fxEvents: Int32Array | null | undefined,
    matchStatus: MatchStatus,
    confirmedTick?: number,
  ): number {
    if (this.engine.isDisposed()) {
      return 0;
    }

    if (confirmedTick === undefined) {
      if (!this.engine.advanceLiveTick(tick)) {
        this.lastMatchStatus = matchStatus;
        this.highestSpeculativeTick = tick;
        this.lastConfirmedAudioTick = tick;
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
      this.highestSpeculativeTick = tick;
      this.lastConfirmedAudioTick = tick;
      triggered += this.engine.dispatchFxEvents(fxEvents, getSfxCueForFxKind);
      return triggered;
    }

    // Rollback mode: stage confirmed-only cues for `tick`, and only fire speculative cues
    // if `tick` strictly advances past `highestSpeculativeTick` (zero duplicate hit/death SFX).
    const isFreshSpeculativeTick =
      this.highestSpeculativeTick >= 0 && tick > this.highestSpeculativeTick;
    if (this.highestSpeculativeTick < 0) {
      this.highestSpeculativeTick = tick;
      this.lastConfirmedAudioTick = Math.max(this.lastConfirmedAudioTick, confirmedTick);
      this.lastMatchStatus = matchStatus;
      return 0;
    }

    let triggered = 0;
    const confirmedForTick: NullSwarmSfxCueId[] = [];

    if (fxEvents !== undefined && fxEvents !== null && fxEvents.length >= FX_STRIDE_I32) {
      for (let off = 0; off + FX_STRIDE_I32 <= fxEvents.length; off += FX_STRIDE_I32) {
        const fxKind = fxEvents[off];
        if (fxKind === undefined) continue;
        const cueId = getSfxCueForFxKind(fxKind);
        if (cueId === null) continue;
        if (isConfirmedOnlySfxCue(cueId)) {
          confirmedForTick.push(cueId);
        } else if (isFreshSpeculativeTick) {
          if (this.play(cueId)) triggered++;
        }
      }
    }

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

    triggered += this.flushConfirmedTick(confirmedTick, matchStatus, tick);
    return triggered;
  }

  /**
   * Drop any queued speculative confirmed-only cues beyond `confirmedTick` when a rollback
   * occurs so mispredicted boss/level-up/crate/reboot cues never fire after rewind.
   */
  public invalidateSpeculativeAfter(confirmedTick: number): void {
    for (const tickKey of this.pendingConfirmedCues.keys()) {
      if (tickKey > confirmedTick) {
        this.pendingConfirmedCues.delete(tickKey);
      }
    }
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
    if (this.engine.isDisposed()) {
      return 0;
    }
    let triggered = 0;

    if (confirmedTick > this.lastConfirmedAudioTick) {
      const startTick = Math.max(
        this.lastConfirmedAudioTick + 1,
        confirmedTick - MAX_PENDING_CONFIRMED_TICKS,
      );
      for (let t = startTick; t <= confirmedTick; t++) {
        const queued = this.pendingConfirmedCues.get(t);
        if (queued !== undefined) {
          this.pendingConfirmedCues.delete(t);
          for (let i = 0; i < queued.length; i++) {
            const cueId = queued[i];
            if (cueId !== undefined && this.play(cueId)) {
              triggered++;
            }
          }
        }
      }
      this.lastConfirmedAudioTick = confirmedTick;
    }

    if (confirmedTick >= latestSimTick) {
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
    }

    return triggered;
  }

  private prunePendingConfirmedCues(currentTick: number): void {
    const minKeepTick = currentTick - MAX_PENDING_CONFIRMED_TICKS;
    for (const tickKey of this.pendingConfirmedCues.keys()) {
      if (tickKey < minKeepTick || tickKey <= this.lastConfirmedAudioTick) {
        this.pendingConfirmedCues.delete(tickKey);
      }
    }
  }

  public play(cueId: NullSwarmSfxCueId): boolean {
    return this.engine.play(cueId);
  }

  public sampleOutputPeak(): number {
    return this.engine.sampleOutputPeak();
  }

  public dispose(): void {
    this.pendingConfirmedCues.clear();
    this.engine.dispose();
  }
}
