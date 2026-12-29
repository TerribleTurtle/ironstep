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
  FX_BOMB_BLAST,
  MATCH_ACTIVE,
  MATCH_DEFEAT,
  MATCH_VICTORY,
} from '../sim/config.ts';
import type { TidebreakHudState, TidebreakMatchStatus } from '../sim/config.ts';
import {
  TIDEBREAK_AUDIO_CONFIG,
  TIDEBREAK_SFX_CONFIG,
  getTidebreakSfxCueForFxKind,
} from './sfxConfig.ts';
import type { TidebreakSfxCueId } from './sfxConfig.ts';

export { createBrowserAudioBackend };
export type {
  AudioBackendPort,
  AudioBackendState,
  AudioNoiseBufferPort,
  StorageLike,
  TidebreakSfxCueId,
};

export type TidebreakSoundEngineOptions = ProceduralSoundEngineRuntimeOptions;

export interface TidebreakFrameAudioResult {
  readonly triggered: number;
  readonly traumaPulse: number;
  readonly coreBreached: boolean;
}

interface PreviousHudSnapshot {
  readonly wallCount: number;
  readonly kills: number;
  readonly hivesAlive: number;
  readonly coreHp: number;
  readonly friendlyStructures: number;
  readonly beaconX: number;
  readonly beaconY: number;
  readonly matchStatus: TidebreakMatchStatus;
}

function captureSnapshot(hud: TidebreakHudState): PreviousHudSnapshot {
  return {
    wallCount: hud.wallCount,
    kills: hud.kills,
    hivesAlive: hud.hivesAlive,
    coreHp: hud.coreHp,
    friendlyStructures: hud.spawnerCount + hud.turretCount,
    beaconX: hud.beaconX,
    beaconY: hud.beaconY,
    matchStatus: hud.matchStatus,
  };
}

/**
 * Zero-asset procedural Web Audio synth adapter for Tidebreak.
 * Strictly forward-gated (`tick === lastProcessedTick + 1`) so late-join catch-up
 * hydration, rewinds, and paused redraws stay 100% silent while live gameplay
 * cues (wall paint, beacon, turret pulse, swarm clash, hive destroyed, core breach)
 * stay lockstep-safe.
 */
export class TidebreakSoundEngine extends ProceduralSoundEngine<TidebreakSfxCueId> {
  private prev: PreviousHudSnapshot | null = null;

  public constructor(options: TidebreakSoundEngineOptions = {}) {
    super({
      ...options,
      recipes: TIDEBREAK_SFX_CONFIG,
      config: TIDEBREAK_AUDIO_CONFIG,
    });
  }

  public resetSession(): void {
    this.resetTickWatermark();
    this.prev = null;
  }

  public syncWatermark(hud: TidebreakHudState): void {
    if (this.isDisposed()) return;
    this.syncTickWatermark(hud.tick);
    this.prev = captureSnapshot(hud);
  }

  public processSimFrame(
    hud: TidebreakHudState,
    fxEvents: Int32Array | null | undefined,
  ): TidebreakFrameAudioResult {
    if (this.isDisposed()) {
      return { triggered: 0, traumaPulse: 0, coreBreached: false };
    }
    const prev = this.prev;
    const advanced = this.advanceLiveTick(hud.tick);
    this.prev = captureSnapshot(hud);
    if (!advanced || prev === null) {
      return { triggered: 0, traumaPulse: 0, coreBreached: false };
    }

    let triggered = 0;
    let traumaPulse = 0;
    let coreBreached = false;

    if (prev.matchStatus === MATCH_ACTIVE && hud.matchStatus !== MATCH_ACTIVE) {
      if (hud.matchStatus === MATCH_VICTORY) {
        if (this.play('victory')) triggered += 1;
      } else if (hud.matchStatus === MATCH_DEFEAT) {
        if (this.play('defeat')) triggered += 1;
        traumaPulse = Math.max(traumaPulse, 0.75);
      }
    }

    if (hud.hivesAlive < prev.hivesAlive) {
      if (this.play('hive_destroyed')) triggered += 1;
      traumaPulse = Math.max(traumaPulse, 0.55);
    }

    if (hud.coreHp < prev.coreHp) {
      coreBreached = true;
      if (this.play('core_breach')) triggered += 1;
      traumaPulse = Math.max(traumaPulse, 0.45);
    }

    const currStructs = hud.spawnerCount + hud.turretCount;
    if (currStructs > prev.friendlyStructures) {
      if (this.play('build')) triggered += 1;
    }

    if (hud.beaconX !== prev.beaconX || hud.beaconY !== prev.beaconY) {
      if (this.play('beacon')) triggered += 1;
    }

    if (hud.wallCount > prev.wallCount) {
      if (this.play('wall_paint')) triggered += 1;
    } else if (hud.wallCount < prev.wallCount) {
      if (this.play('wall_erase')) triggered += 1;
    }

    if (hud.kills > prev.kills) {
      if (this.play('swarm_clash')) triggered += 1;
    }

    triggered += this.dispatchFxEvents(
      fxEvents,
      getTidebreakSfxCueForFxKind,
    );

    if (fxEvents !== null && fxEvents !== undefined) {
      for (let i = 0; i + FX_STRIDE_I32 <= fxEvents.length; i += FX_STRIDE_I32) {
        if ((fxEvents[i] ?? 0) === FX_BOMB_BLAST) {
          traumaPulse = Math.max(traumaPulse, 0.42);
          break;
        }
      }
    }

    return { triggered, traumaPulse, coreBreached };
  }

  public override dispose(): void {
    this.prev = null;
    super.dispose();
  }
}
