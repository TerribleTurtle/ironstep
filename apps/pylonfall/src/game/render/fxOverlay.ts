import type { Graphics } from 'pixi.js';
import {
  FX_STRIDE_I32,
  Q10_SCALE,
} from '@terribleturtles/ironstep/sim';
import {
  FX_KIND_BUILDING_DESTROYED,
  FX_KIND_BUILDING_HIT,
  FX_KIND_CORE_HIT,
  FX_KIND_GATLING,
  FX_KIND_KILL_POP,
  FX_KIND_MORTAR,
  FX_KIND_PULSE,
  FX_KIND_PYLON_SEVERED,
  FX_KIND_WAVE_BURST,
  SIM_TICK_MS,
} from '../sim/config.ts';
import {
  FX_RENDER_CONFIG,
  JUICE_THEME,
  TILE_PX,
  getFxTheme,
  getUnitArchetypeTheme,
  hexColorToNumber,
} from './theme.ts';

/**
 * Pure circular ring-buffer slot allocator for the transient FX pool.
 * Appends linearly until saturated, then evicts evenly via `ringCursor` instead of clobbering slot 0.
 */
export function allocateFxRingSlot(
  activeCount: number,
  ringCursor: number,
  capacity: number,
): {
  readonly slot: number;
  readonly nextActiveCount: number;
  readonly nextRingCursor: number;
} {
  const safeCap = Math.max(1, capacity | 0);
  if (activeCount < safeCap) {
    return {
      slot: activeCount,
      nextActiveCount: activeCount + 1,
      nextRingCursor: ringCursor % safeCap,
    };
  }
  const slot = ((ringCursor % safeCap) + safeCap) % safeCap;
  return {
    slot,
    nextActiveCount: safeCap,
    nextRingCursor: (slot + 1) % safeCap,
  };
}

/**
 * Pure lockstep-safe `trauma^2` visual shake offset in CSS pixels.
 * Applied strictly to `worldContainer.position` (never mutates logical `camX`/`camY`).
 */
export function computeTraumaShakeOffset(
  trauma: number,
  nowMs: number,
  enabled: boolean,
  maxOffsetPx: number = JUICE_THEME.maxShakeOffsetPx,
): { readonly dx: number; readonly dy: number } {
  if (!enabled || trauma <= 0 || maxOffsetPx <= 0) {
    return { dx: 0, dy: 0 };
  }
  const clamped = trauma > 1 ? 1 : trauma;
  const mag = clamped * clamped * maxOffsetPx;
  const dx =
    mag *
    (0.65 * Math.sin(nowMs * JUICE_THEME.shakeFreqXRadPerMs) +
      0.35 * Math.cos(nowMs * JUICE_THEME.shakeFreqX2RadPerMs));
  const dy =
    mag *
    (0.65 * Math.cos(nowMs * JUICE_THEME.shakeFreqYRadPerMs) +
      0.35 * Math.sin(nowMs * JUICE_THEME.shakeFreqY2RadPerMs));
  return { dx, dy };
}

/**
 * Zero-allocation transient combat FX pool, trauma shake accumulator, and
 * Core-hit danger vignette renderer. GPU `Graphics` objects remain owned by
 * `PixiSwarmRenderer`.
 */
export class FxOverlay {
  private readonly fxKindPool = new Uint8Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSrcXPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSrcYPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDstXPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDstYPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSplashPxPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxParamPool = new Int32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSpawnMsPool = new Float64Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDurationMsPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private fxActiveCount = 0;
  private fxRingCursor = 0;
  private fxHasGeometry = false;
  private lastFxTick = -1;

  // Render-only visual juice state (never feeds back into simulation or logical camera)
  private shakeTrauma = 0;
  private shakeEnabled = true;
  private lastShakeUpdateMs = 0;
  private coreVignetteUntilMs = 0;
  private vignetteHasGeometry = false;

  public setShakeEnabled(enabled: boolean): void {
    this.shakeEnabled = enabled;
    if (!enabled) {
      this.shakeTrauma = 0;
    }
  }

  public hasActiveTrauma(): boolean {
    return this.shakeTrauma > 0;
  }

  public computeShakeOffset(
    nowMs: number,
    prefersReducedMotion: boolean,
  ): { readonly dx: number; readonly dy: number } {
    return computeTraumaShakeOffset(
      this.shakeTrauma,
      nowMs,
      this.shakeEnabled && !prefersReducedMotion,
    );
  }

  public reset(fxGraphics: Graphics, vignetteGraphics: Graphics): void {
    this.fxActiveCount = 0;
    this.fxRingCursor = 0;
    this.lastFxTick = -1;
    this.shakeTrauma = 0;
    this.coreVignetteUntilMs = 0;
    if (this.fxHasGeometry) {
      fxGraphics.clear();
      this.fxHasGeometry = false;
    }
    if (this.vignetteHasGeometry) {
      vignetteGraphics.clear();
      this.vignetteHasGeometry = false;
    }
  }

  public syncTickAndIngest(
    tick: number,
    fxEvents: Int32Array | null | undefined,
    nowMs: number,
    prefersReducedMotion: boolean,
    onRelaySevered?: () => void,
  ): void {
    if (tick === this.lastFxTick) {
      return;
    }
    const isLiveForwardStep = this.lastFxTick >= 0 && tick === this.lastFxTick + 1;
    if (tick < this.lastFxTick || (this.lastFxTick >= 0 && tick > this.lastFxTick + 1)) {
      this.fxActiveCount = 0;
      this.fxRingCursor = 0;
      this.shakeTrauma = 0;
      this.coreVignetteUntilMs = 0;
    }
    this.lastFxTick = tick;
    if (fxEvents !== undefined && fxEvents !== null && fxEvents.length >= FX_STRIDE_I32) {
      this.ingestFxEvents(
        fxEvents,
        nowMs,
        isLiveForwardStep,
        prefersReducedMotion,
        onRelaySevered,
      );
    }
  }

  public decayTrauma(nowMs: number): void {
    if (this.lastShakeUpdateMs > 0 && this.shakeTrauma > 0) {
      const dtSec = Math.max(
        0,
        Math.min(0.1, (nowMs - this.lastShakeUpdateMs) * 0.001),
      );
      this.shakeTrauma = Math.max(
        0,
        this.shakeTrauma - dtSec * JUICE_THEME.traumaDecayPerSec,
      );
    }
    this.lastShakeUpdateMs = nowMs;
  }

  private ingestFxEvents(
    events: Int32Array,
    nowMs: number,
    isLiveForwardStep: boolean,
    prefersReducedMotion: boolean,
    onRelaySevered?: () => void,
  ): void {
    const pxPerQ10 = TILE_PX / Q10_SCALE;
    const maxActive = FX_RENDER_CONFIG.maxActiveFx;
    const totalWords = events.length;
    let addedTrauma = 0;
    let sawCoreHit = false;
    let sawPylonSevered = false;

    for (let off = 0; off + FX_STRIDE_I32 <= totalWords; off += FX_STRIDE_I32) {
      const fxKind = events[off] ?? FX_KIND_PULSE;
      const srcX = (events[off + 1] ?? 0) * pxPerQ10;
      const srcY = (events[off + 2] ?? 0) * pxPerQ10;
      const dstX = (events[off + 3] ?? 0) * pxPerQ10;
      const dstY = (events[off + 4] ?? 0) * pxPerQ10;
      const param = events[off + 5] ?? 0;
      const lowParam = param & 0xffff;
      const splashPx = lowParam * pxPerQ10;
      const durationTicks = (param >>> 16) & 0xff;
      const theme = getFxTheme(fxKind);
      const durationMs = Math.max(durationTicks * SIM_TICK_MS, theme.durationMs);

      const alloc = allocateFxRingSlot(this.fxActiveCount, this.fxRingCursor, maxActive);
      const slot = alloc.slot;
      this.fxActiveCount = alloc.nextActiveCount;
      this.fxRingCursor = alloc.nextRingCursor;

      this.fxKindPool[slot] = fxKind & 0xff;
      this.fxSrcXPool[slot] = srcX;
      this.fxSrcYPool[slot] = srcY;
      this.fxDstXPool[slot] = dstX;
      this.fxDstYPool[slot] = dstY;
      this.fxSplashPxPool[slot] = splashPx;
      this.fxParamPool[slot] = lowParam;
      this.fxSpawnMsPool[slot] = nowMs;
      this.fxDurationMsPool[slot] = durationMs;

      if (isLiveForwardStep) {
        if (fxKind === FX_KIND_MORTAR) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.mortarTrauma);
        } else if (fxKind === FX_KIND_BUILDING_DESTROYED) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.buildingDestroyedTrauma);
        } else if (fxKind === FX_KIND_PYLON_SEVERED) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.pylonSeveredTrauma);
          sawPylonSevered = true;
        } else if (fxKind === FX_KIND_CORE_HIT) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.coreHitTrauma);
          sawCoreHit = true;
        }
      }
    }

    if (isLiveForwardStep) {
      if (addedTrauma > 0 && this.shakeEnabled && !prefersReducedMotion) {
        this.shakeTrauma = Math.min(1, this.shakeTrauma + addedTrauma);
      }
      if (sawCoreHit) {
        this.coreVignetteUntilMs = nowMs + JUICE_THEME.coreVignetteDurationMs;
      }
      if (sawPylonSevered) {
        onRelaySevered?.();
      }
    }
  }

  public renderFx(
    g: Graphics,
    nowMs: number,
    slowMarkerCoords: Float32Array,
    slowMarkerCount: number,
  ): void {
    if (slowMarkerCount === 0 && this.fxActiveCount === 0) {
      if (this.fxHasGeometry) {
        g.clear();
        this.fxHasGeometry = false;
      }
      return;
    }

    g.clear();
    let drewAny = false;

    // Draw subtle slow rings around slowed enemies (Arc turret feedback)
    if (slowMarkerCount > 0) {
      const r = FX_RENDER_CONFIG.slowHaloRadiusPx;
      for (let i = 0; i < slowMarkerCount; i++) {
        const off = i * 2;
        g.circle(slowMarkerCoords[off] ?? 0, slowMarkerCoords[off + 1] ?? 0, r);
      }
      g.stroke({
        width: FX_RENDER_CONFIG.slowHaloStrokeWidth,
        color: FX_RENDER_CONFIG.slowHaloColor,
        alpha: FX_RENDER_CONFIG.slowHaloAlpha,
      });
      drewAny = true;
    }

    if (this.fxActiveCount === 0) {
      this.fxHasGeometry = drewAny;
      return;
    }

    let i = 0;
    while (i < this.fxActiveCount) {
      const spawnMs = this.fxSpawnMsPool[i] ?? 0;
      const durMs = this.fxDurationMsPool[i] ?? 1;
      const elapsed = nowMs - spawnMs;
      if (elapsed >= durMs || durMs <= 0) {
        const last = this.fxActiveCount - 1;
        if (i !== last) {
          this.fxKindPool[i] = this.fxKindPool[last] ?? 0;
          this.fxSrcXPool[i] = this.fxSrcXPool[last] ?? 0;
          this.fxSrcYPool[i] = this.fxSrcYPool[last] ?? 0;
          this.fxDstXPool[i] = this.fxDstXPool[last] ?? 0;
          this.fxDstYPool[i] = this.fxDstYPool[last] ?? 0;
          this.fxSplashPxPool[i] = this.fxSplashPxPool[last] ?? 0;
          this.fxParamPool[i] = this.fxParamPool[last] ?? 0;
          this.fxSpawnMsPool[i] = this.fxSpawnMsPool[last] ?? 0;
          this.fxDurationMsPool[i] = this.fxDurationMsPool[last] ?? 0;
        }
        this.fxActiveCount = last;
        continue;
      }

      const t = elapsed <= 0 ? 0 : elapsed / durMs;
      const fxKind = this.fxKindPool[i] ?? FX_KIND_PULSE;
      const sx = this.fxSrcXPool[i] ?? 0;
      const sy = this.fxSrcYPool[i] ?? 0;
      const dx = this.fxDstXPool[i] ?? 0;
      const dy = this.fxDstYPool[i] ?? 0;
      const splashPx = this.fxSplashPxPool[i] ?? 0;
      const param = this.fxParamPool[i] ?? 0;
      const style = getFxTheme(fxKind);
      const fade = Math.max(0.15, 1 - t) * style.alpha;

      switch (style.renderKind) {
        case 'beam': {
          g.moveTo(sx, sy);
          g.lineTo(dx, dy);
          g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

          g.moveTo(sx, sy);
          g.lineTo(dx, dy);
          g.stroke({ width: style.coreWidth, color: style.coreColor, alpha: fade });

          g.circle(dx, dy, style.impactRadius * (1 - t * 0.4));
          g.fill({ color: style.primaryColor, alpha: fade * 0.85 });
          break;
        }

        case 'arc': {
          const vx = dx - sx;
          const vy = dy - sy;
          const len = Math.hypot(vx, vy) || 1;
          const nx = -vy / len;
          const ny = vx / len;
          const sign = (i & 1) === 0 ? 1 : -1;
          const jitter = FX_RENDER_CONFIG.arcJitterPx * sign;
          const m1x = sx + vx * 0.33 + nx * jitter;
          const m1y = sy + vy * 0.33 + ny * jitter;
          const m2x = sx + vx * 0.67 - nx * jitter * 0.8;
          const m2y = sy + vy * 0.67 - ny * jitter * 0.8;

          g.moveTo(sx, sy);
          g.lineTo(m1x, m1y);
          g.lineTo(m2x, m2y);
          g.lineTo(dx, dy);
          g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

          g.moveTo(sx, sy);
          g.lineTo(m1x, m1y);
          g.lineTo(m2x, m2y);
          g.lineTo(dx, dy);
          g.stroke({ width: style.coreWidth, color: style.coreColor, alpha: fade });

          g.circle(dx, dy, style.impactRadius * (0.6 + t * 0.4));
          g.stroke({ width: style.coreWidth, color: style.primaryColor, alpha: fade });
          break;
        }

        case 'mortar': {
          const split = FX_RENDER_CONFIG.mortarBlastSplitT;
          if (t < split) {
            const flightT = t / split;
            const dist = Math.hypot(dx - sx, dy - sy);
            const arcH = Math.max(
              FX_RENDER_CONFIG.mortarMinArcPx,
              dist * FX_RENDER_CONFIG.mortarArcHeightRatio,
            );
            const bx = sx + (dx - sx) * flightT;
            const by =
              sy + (dy - sy) * flightT - 4 * arcH * flightT * (1 - flightT);
            const prevT = Math.max(0, flightT - 0.18);
            const px = sx + (dx - sx) * prevT;
            const py =
              sy + (dy - sy) * prevT - 4 * arcH * prevT * (1 - prevT);

            g.moveTo(px, py);
            g.lineTo(bx, by);
            g.stroke({
              width: style.lineWidth,
              color: style.primaryColor,
              alpha: style.alpha,
            });

            g.circle(bx, by, style.headRadius);
            g.fill({ color: style.coreColor, alpha: style.alpha });
          } else {
            const blastT = (t - split) / (1 - split);
            const maxR = splashPx > 0 ? splashPx : style.impactRadius;
            const ringR = Math.max(3, maxR * (0.35 + 0.65 * blastT));
            const blastAlpha = Math.max(0.1, 1 - blastT) * style.alpha;
            g.circle(dx, dy, ringR);
            g.fill({ color: style.primaryColor, alpha: blastAlpha * 0.25 });
            g.stroke({
              width: style.lineWidth,
              color: style.primaryColor,
              alpha: blastAlpha,
            });

            g.circle(dx, dy, ringR * 0.45);
            g.fill({ color: style.coreColor, alpha: blastAlpha * 0.7 });
          }
          break;
        }

        case 'bolt': {
          const headT = Math.min(1, t * 1.35);
          const tailT = Math.max(0, headT - FX_RENDER_CONFIG.boltTailRatio);
          const hx = sx + (dx - sx) * headT;
          const hy = sy + (dy - sy) * headT;
          const tx = sx + (dx - sx) * tailT;
          const ty = sy + (dy - sy) * tailT;

          g.moveTo(tx, ty);
          g.lineTo(hx, hy);
          g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

          g.circle(hx, hy, style.headRadius);
          g.fill({ color: style.coreColor, alpha: fade });

          if (fxKind === FX_KIND_PULSE || fxKind === FX_KIND_GATLING) {
            g.circle(dx, dy, style.impactRadius * (1 - t * 0.5));
            g.fill({ color: style.primaryColor, alpha: fade * 0.65 });
          }
          break;
        }

        case 'ring': {
          const outerR = Math.max(4, style.impactRadius * (0.25 + 0.85 * t));
          const innerR = outerR * 0.58;
          g.circle(dx, dy, outerR);
          g.stroke({
            width: style.lineWidth * (1 - t * 0.45),
            color: style.primaryColor,
            alpha: fade,
          });

          g.circle(dx, dy, innerR);
          g.stroke({
            width: style.coreWidth,
            color: style.coreColor,
            alpha: fade * 0.85,
          });

          if (fxKind === FX_KIND_CORE_HIT) {
            g.circle(dx, dy, Math.max(2, style.headRadius * (1 - t * 0.65)));
            g.fill({ color: style.primaryColor, alpha: fade * 0.45 });
          } else if (fxKind === FX_KIND_WAVE_BURST) {
            g.circle(dx, dy, outerR * 0.28);
            g.fill({ color: style.coreColor, alpha: fade * 0.35 });
          }
          break;
        }

        case 'burst': {
          if (fxKind === FX_KIND_KILL_POP) {
            const uTheme = getUnitArchetypeTheme(param);
            const popPrimary = hexColorToNumber(uTheme.bodyFill);
            const popCore = hexColorToNumber(uTheme.coreFill);
            const ringR = Math.max(2.5, style.impactRadius * (0.28 + 0.72 * t));
            g.circle(dx, dy, ringR);
            g.stroke({
              width: style.lineWidth * (1 - t * 0.4),
              color: popPrimary,
              alpha: fade,
            });

            const sparkIn = ringR * 0.55;
            const sparkOut = ringR + 4.5 * (1 - t * 0.3);
            const baseAngle = (i & 3) * 0.39 + 0.4;
            for (let s = 0; s < 4; s++) {
              const a = baseAngle + s * (Math.PI * 0.5);
              const ca = Math.cos(a);
              const sa = Math.sin(a);
              g.moveTo(dx + ca * sparkIn, dy + sa * sparkIn);
              g.lineTo(dx + ca * sparkOut, dy + sa * sparkOut);
            }
            g.stroke({ width: style.coreWidth, color: popCore, alpha: fade });
          } else if (fxKind === FX_KIND_BUILDING_HIT) {
            const hitX = (sx + dx) * 0.5;
            const hitY = (sy + dy) * 0.5;
            const span = style.impactRadius * (0.35 + 0.65 * t);
            const baseAngle = Math.atan2(sy - dy, sx - dx);
            for (let s = 0; s < 3; s++) {
              const a = baseAngle + (s - 1) * 0.65;
              g.moveTo(hitX, hitY);
              g.lineTo(hitX + Math.cos(a) * span, hitY + Math.sin(a) * span);
            }
            g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });
            g.circle(hitX, hitY, style.headRadius * (1 - t * 0.5));
            g.fill({ color: style.coreColor, alpha: fade });
          } else if (fxKind === FX_KIND_PYLON_SEVERED) {
            const ringR = Math.max(4, style.impactRadius * (0.25 + 0.85 * t));
            g.circle(dx, dy, ringR);
            g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });
            g.circle(dx, dy, ringR * 0.6);
            g.stroke({
              width: style.coreWidth,
              color: style.coreColor,
              alpha: fade * 0.9,
            });

            // 4 jagged electric amber arc-snap rays radiating from the severed relay
            const rayLen = ringR * 1.15;
            const baseAngle = 0.35 + (i & 3) * 0.25;
            for (let s = 0; s < 4; s++) {
              const a = baseAngle + s * (Math.PI * 0.5);
              const ca = Math.cos(a);
              const sa = Math.sin(a);
              const mx = dx + ca * (rayLen * 0.52) - sa * 3.5;
              const my = dy + sa * (rayLen * 0.52) + ca * 3.5;
              g.moveTo(dx, dy);
              g.lineTo(mx, my);
              g.lineTo(dx + ca * rayLen, dy + sa * rayLen);
            }
            g.stroke({
              width: style.coreWidth + 0.4,
              color: style.coreColor,
              alpha: fade,
            });
          } else {
            // FX_KIND_BUILDING_DESTROYED: bright breach shockwave + 6 rubble shards
            const ringR = Math.max(4, style.impactRadius * (0.3 + 0.75 * t));
            g.circle(dx, dy, ringR);
            g.fill({ color: style.primaryColor, alpha: fade * 0.22 });
            g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

            const shardDist = ringR * 0.92;
            for (let s = 0; s < 6; s++) {
              const a = s * (Math.PI / 3) + 0.2;
              const rx = dx + Math.cos(a) * shardDist;
              const ry = dy + Math.sin(a) * shardDist;
              const sz = Math.max(1.2, style.headRadius * (1 - t * 0.55));
              g.rect(rx - sz * 0.5, ry - sz * 0.5, sz, sz);
            }
            g.fill({ color: style.coreColor, alpha: fade * 0.9 });
          }
          break;
        }
      }

      drewAny = true;
      i++;
    }

    this.fxHasGeometry = drewAny;
  }

  public renderVignette(
    g: Graphics,
    nowMs: number,
    screenW: number,
    screenH: number,
  ): void {
    const remaining = this.coreVignetteUntilMs - nowMs;
    if (remaining <= 0) {
      if (this.vignetteHasGeometry) {
        g.clear();
        this.vignetteHasGeometry = false;
      }
      this.coreVignetteUntilMs = 0;
      return;
    }

    const ratio = Math.min(1, remaining / JUICE_THEME.coreVignetteDurationMs);
    const alpha = ratio * ratio * JUICE_THEME.coreVignetteMaxAlpha;
    const b = JUICE_THEME.coreVignetteBorderPx;
    const color = JUICE_THEME.coreVignetteColor;

    g.clear();
    // 4 soft screen-edge danger bands (no center occlusion)
    g.rect(0, 0, screenW, b).fill({ color, alpha: alpha * 0.72 });
    g.rect(0, screenH - b, screenW, b).fill({ color, alpha: alpha * 0.72 });
    g.rect(0, b, b, Math.max(0, screenH - b * 2)).fill({ color, alpha: alpha * 0.65 });
    g.rect(screenW - b, b, b, Math.max(0, screenH - b * 2)).fill({
      color,
      alpha: alpha * 0.65,
    });
    g.rect(2, 2, Math.max(0, screenW - 4), Math.max(0, screenH - 4)).stroke({
      width: 4,
      color,
      alpha: Math.min(0.85, alpha * 2.1),
    });
    this.vignetteHasGeometry = true;
  }
}
