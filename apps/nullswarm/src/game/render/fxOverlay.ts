import type { BitmapText, Graphics } from 'pixi.js';
import { FX_STRIDE_I32, Q10_SCALE } from '@terribleturtles/ironstep/sim';
import {
  FX_KIND_BOSS_SLAM,
  FX_KIND_BOSS_TELEGRAPH,
  FX_KIND_HIT,
  FX_KIND_REBOOT_EMP,
  FX_KIND_RUNNER_HIT,
  isCriticalFxKind,
} from '../sim/config.ts';
import {
  FX_RENDER_CONFIG,
  JUICE_THEME,
  TILE_PX,
  getFxTheme,
  getKillPopColor,
} from './theme.ts';

/**
 * Pure priority-aware circular ring-buffer slot allocator for the transient FX pool.
 * Appends linearly until saturated; once full, evicts via `ringCursor` while skipping
 * active `critical` FX slots whenever an ambient/combat event arrives so EMP waves,
 * boss slams, and level-up rings are never clobbered by hit/kill floods.
 */
export function allocateFxRingSlot(
  activeCount: number,
  ringCursor: number,
  capacity: number,
  incomingCritical: boolean,
  criticalFlags?: Uint8Array,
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
  const start = ((ringCursor % safeCap) + safeCap) % safeCap;
  if (!incomingCritical && criticalFlags !== undefined) {
    for (let step = 0; step < safeCap; step++) {
      const cand = (start + step) % safeCap;
      if ((criticalFlags[cand] ?? 0) === 0) {
        return {
          slot: cand,
          nextActiveCount: safeCap,
          nextRingCursor: (cand + 1) % safeCap,
        };
      }
    }
  }
  return {
    slot: start,
    nextActiveCount: safeCap,
    nextRingCursor: (start + 1) % safeCap,
  };
}

/**
 * Pure lockstep-safe `trauma^2` visual shake offset in CSS pixels.
 * Applied strictly to `worldContainer.position` (never mutating logical camera coords).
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

interface BossTelegraphFrame {
  readonly xPx: number;
  readonly yPx: number;
  readonly radiusPx: number;
  readonly progress: number;
}

/**
 * Zero-allocation priority-budgeted transient combat FX ring, trauma-squared camera shake
 * accumulator, crimson danger vignette, and System Rollback scanline wave renderer.
 */
export class NullSwarmFxOverlay {
  private readonly fxKindPool = new Uint8Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxCriticalPool = new Uint8Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSrcXPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSrcYPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDstXPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDstYPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxParamPool = new Int32Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxSpawnMsPool = new Float64Array(FX_RENDER_CONFIG.maxActiveFx);
  private readonly fxDurationMsPool = new Float32Array(FX_RENDER_CONFIG.maxActiveFx);

  /** Pre-allocated zero-GC floating damage number ring buffer (`48` slots). */
  private readonly dmgXPool = new Float32Array(FX_RENDER_CONFIG.maxDamageNumbers);
  private readonly dmgYPool = new Float32Array(FX_RENDER_CONFIG.maxDamageNumbers);
  private readonly dmgValPool = new Int32Array(FX_RENDER_CONFIG.maxDamageNumbers);
  private readonly dmgBigPool = new Uint8Array(FX_RENDER_CONFIG.maxDamageNumbers);
  private readonly dmgSpawnMsPool = new Float64Array(FX_RENDER_CONFIG.maxDamageNumbers);
  private dmgActiveCount = 0;
  private dmgRingCursor = 0;

  private fxActiveCount = 0;
  private fxRingCursor = 0;
  private fxHasGeometry = false;
  private lastFxTick = -1;
  private activeBossTelegraph: BossTelegraphFrame | null = null;

  private shakeTrauma = 0;
  private shakeEnabled = true;
  private lastShakeUpdateMs = 0;
  private dangerVignetteUntilMs = 0;
  private rebootScanlineStartMs = -1;
  private screenOverlayHasGeometry = false;

  public setShakeEnabled(enabled: boolean): void {
    this.shakeEnabled = enabled;
    if (!enabled) {
      this.shakeTrauma = 0;
    }
  }

  public isShakeEnabled(): boolean {
    return this.shakeEnabled;
  }

  public getTrauma(): number {
    return this.shakeTrauma;
  }

  public getActiveDamageNumberCount(): number {
    return this.dmgActiveCount;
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

  public reset(fxGraphics?: Graphics | null, screenGraphics?: Graphics | null): void {
    this.fxActiveCount = 0;
    this.fxRingCursor = 0;
    this.dmgActiveCount = 0;
    this.dmgRingCursor = 0;
    this.lastFxTick = -1;
    this.activeBossTelegraph = null;
    this.shakeTrauma = 0;
    this.dangerVignetteUntilMs = 0;
    this.rebootScanlineStartMs = -1;
    if (this.fxHasGeometry && fxGraphics !== null && fxGraphics !== undefined) {
      fxGraphics.clear();
      this.fxHasGeometry = false;
    }
    if (
      this.screenOverlayHasGeometry &&
      screenGraphics !== null &&
      screenGraphics !== undefined
    ) {
      screenGraphics.clear();
      this.screenOverlayHasGeometry = false;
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

  public syncTickAndIngest(
    tick: number,
    fxEvents: Int32Array | null | undefined,
    nowMs: number,
    prefersReducedMotion: boolean,
  ): void {
    if (tick === this.lastFxTick) {
      return;
    }
    const isLiveForwardStep = this.lastFxTick >= 0 && tick === this.lastFxTick + 1;
    if (
      tick < this.lastFxTick ||
      (this.lastFxTick >= 0 && tick > this.lastFxTick + 1)
    ) {
      this.fxActiveCount = 0;
      this.fxRingCursor = 0;
      this.dmgActiveCount = 0;
      this.dmgRingCursor = 0;
      this.shakeTrauma = 0;
      this.dangerVignetteUntilMs = 0;
      this.rebootScanlineStartMs = -1;
    }
    this.lastFxTick = tick;
    this.activeBossTelegraph = null;

    if (
      fxEvents !== undefined &&
      fxEvents !== null &&
      fxEvents.length >= FX_STRIDE_I32
    ) {
      this.ingestFxEvents(fxEvents, nowMs, isLiveForwardStep, prefersReducedMotion);
    }
  }

  private ingestFxEvents(
    events: Int32Array,
    nowMs: number,
    isLiveForwardStep: boolean,
    prefersReducedMotion: boolean,
  ): void {
    const scaleToPx = TILE_PX / Q10_SCALE;
    const maxActive = FX_RENDER_CONFIG.maxActiveFx;
    let addedTrauma = 0;
    let sawRunnerHit = false;
    let sawRebootEmp = false;

    for (let off = 0; off + FX_STRIDE_I32 <= events.length; off += FX_STRIDE_I32) {
      const kind = events[off] ?? FX_KIND_HIT;
      const srcX = (events[off + 1] ?? 0) * scaleToPx;
      const srcY = (events[off + 2] ?? 0) * scaleToPx;
      const rawDstX = events[off + 3] ?? 0;
      const rawDstY = events[off + 4] ?? 0;
      const param = events[off + 5] ?? 0;

      if (kind === FX_KIND_BOSS_TELEGRAPH) {
        const total = Math.max(1, param);
        this.activeBossTelegraph = {
          xPx: srcX,
          yPx: srcY,
          radiusPx: rawDstX * scaleToPx,
          progress: Math.max(0, Math.min(1, 1 - rawDstY / total)),
        };
        continue;
      }

      const critical = isCriticalFxKind(kind);
      const alloc = allocateFxRingSlot(
        this.fxActiveCount,
        this.fxRingCursor,
        maxActive,
        critical,
        this.fxCriticalPool,
      );
      const slot = alloc.slot;
      this.fxActiveCount = alloc.nextActiveCount;
      this.fxRingCursor = alloc.nextRingCursor;

      const theme = getFxTheme(kind);
      this.fxKindPool[slot] = kind & 0xff;
      this.fxCriticalPool[slot] = critical ? 1 : 0;
      this.fxSrcXPool[slot] = srcX;
      this.fxSrcYPool[slot] = srcY;
      this.fxDstXPool[slot] = rawDstX * scaleToPx;
      this.fxDstYPool[slot] = rawDstY * scaleToPx;
      this.fxParamPool[slot] = param;
      this.fxSpawnMsPool[slot] = nowMs;
      this.fxDurationMsPool[slot] = theme.durationMs;

      if (kind === FX_KIND_HIT && isLiveForwardStep && param > 0) {
        const cap = FX_RENDER_CONFIG.maxDamageNumbers;
        const dSlot =
          this.dmgActiveCount < cap ? this.dmgActiveCount++ : this.dmgRingCursor;
        if (this.dmgActiveCount >= cap) {
          this.dmgRingCursor = (dSlot + 1) % cap;
        }
        // Deterministic slight horizontal jitter so overlapping hits remain readable
        const jitterX = ((dSlot % 5) - 2) * 4;
        this.dmgXPool[dSlot] = srcX + jitterX;
        this.dmgYPool[dSlot] = srcY - 10;
        this.dmgValPool[dSlot] = param;
        this.dmgBigPool[dSlot] = rawDstX > 0 || param >= 60 ? 1 : 0;
        this.dmgSpawnMsPool[dSlot] = nowMs;
      }

      if (isLiveForwardStep) {
        // Big-moment-only screen shake: runner damage, boss slams, and System Reboot
        if (kind === FX_KIND_RUNNER_HIT) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.runnerHitTrauma);
          sawRunnerHit = true;
        } else if (kind === FX_KIND_BOSS_SLAM) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.bossSlamTrauma);
        } else if (kind === FX_KIND_REBOOT_EMP) {
          addedTrauma = Math.max(addedTrauma, JUICE_THEME.rebootEmpTrauma);
          sawRebootEmp = true;
        }
      }
    }

    if (isLiveForwardStep) {
      if (addedTrauma > 0 && this.shakeEnabled && !prefersReducedMotion) {
        this.shakeTrauma = Math.min(1, this.shakeTrauma + addedTrauma);
      }
      if (sawRunnerHit) {
        this.dangerVignetteUntilMs = nowMs + JUICE_THEME.dangerVignetteDurationMs;
      }
      if (sawRebootEmp) {
        this.rebootScanlineStartMs = nowMs;
      }
    }
  }

  /** Update pre-allocated `BitmapText` pool for floating VS-style damage numbers (`0` heap allocs). */
  public syncDamageNumberTexts(
    textPool: readonly BitmapText[],
    nowMs: number,
  ): void {
    const durMs = FX_RENDER_CONFIG.damageNumberDurationMs;
    const risePx = FX_RENDER_CONFIG.damageNumberRisePx;
    let i = 0;
    while (i < this.dmgActiveCount) {
      const elapsed = nowMs - (this.dmgSpawnMsPool[i] ?? 0);
      if (elapsed >= durMs || elapsed < 0) {
        const last = this.dmgActiveCount - 1;
        if (i !== last) {
          this.dmgXPool[i] = this.dmgXPool[last] ?? 0;
          this.dmgYPool[i] = this.dmgYPool[last] ?? 0;
          this.dmgValPool[i] = this.dmgValPool[last] ?? 0;
          this.dmgBigPool[i] = this.dmgBigPool[last] ?? 0;
          this.dmgSpawnMsPool[i] = this.dmgSpawnMsPool[last] ?? 0;
        }
        this.dmgActiveCount = last;
        continue;
      }
      const txt = textPool[i];
      if (txt !== undefined) {
        const t = elapsed / durMs;
        const easeOut = 1 - (1 - t) * (1 - t);
        const isBig = (this.dmgBigPool[i] ?? 0) !== 0;
        const valStr = String(this.dmgValPool[i] ?? 0);
        if (txt.text !== valStr) {
          txt.text = valStr;
        }
        txt.x = this.dmgXPool[i] ?? 0;
        txt.y = (this.dmgYPool[i] ?? 0) - risePx * easeOut;
        const scale = isBig ? 1.15 - t * 0.15 : 0.88 - t * 0.1;
        txt.scale.set(scale);
        txt.tint = isBig ? 0xfde047 : 0xf8fafc;
        txt.alpha = t > 0.65 ? Math.max(0, (1 - t) / 0.35) : 1;
        txt.visible = true;
      }
      i++;
    }

    for (let k = this.dmgActiveCount; k < textPool.length; k++) {
      const txt = textPool[k];
      if (txt !== undefined && txt.visible) {
        txt.visible = false;
      }
    }
  }

  public renderFx(
    g: Graphics,
    nowMs: number,
    slowMarkerCoords: Float32Array,
    slowMarkerCount: number,
    telegraphMarkerCoords: Float32Array,
    telegraphMarkerCount: number,
    hitFlashCoords?: Float32Array,
    hitFlashCount = 0,
    eliteCoords?: Float32Array,
    eliteCount = 0,
    projTrailCoords?: Float32Array,
    projTrailCount = 0,
  ): void {
    const hasAny =
      slowMarkerCount > 0 ||
      telegraphMarkerCount > 0 ||
      hitFlashCount > 0 ||
      eliteCount > 0 ||
      projTrailCount > 0 ||
      this.activeBossTelegraph !== null ||
      this.fxActiveCount > 0;

    if (!hasAny) {
      if (this.fxHasGeometry) {
        g.clear();
        this.fxHasGeometry = false;
      }
      return;
    }

    g.clear();
    let drewAny = false;

    // Directional projectile velocity streaks (bold & readable against dark metallic floors)
    if (projTrailCoords !== undefined && projTrailCount > 0) {
      for (let i = 0; i < projTrailCount; i++) {
        const off = i * 5;
        const x0 = projTrailCoords[off] ?? 0;
        const y0 = projTrailCoords[off + 1] ?? 0;
        const x1 = projTrailCoords[off + 2] ?? 0;
        const y1 = projTrailCoords[off + 3] ?? 0;
        const color = projTrailCoords[off + 4] ?? 0xfbbf24;
        const vx = x1 - x0;
        const vy = y1 - y0;
        if (vx * vx + vy * vy < 0.25) continue;
        g.moveTo(x1 - vx * 1.85, y1 - vy * 1.85)
          .lineTo(x1, y1)
          .stroke({ width: 3.5, color, alpha: 0.58 });
      }
      drewAny = true;
    }

    // Pulsing golden-amber aura around crate-bearing Elites & Mini-Boss
    if (eliteCoords !== undefined && eliteCount > 0) {
      const pulse = 1 + 0.09 * Math.sin(nowMs * 0.008);
      for (let i = 0; i < eliteCount; i++) {
        const off = i * 2;
        const ex = eliteCoords[off] ?? 0;
        const ey = eliteCoords[off + 1] ?? 0;
        g.circle(ex, ey, 21 * pulse)
          .fill({ color: 0xf59e0b, alpha: 0.14 })
          .stroke({ width: 2.5, color: 0xfde047, alpha: 0.92 });
      }
      drewAny = true;
    }

    // Crisp white enemy hit-flash silhouettes (VS impact feedback)
    if (hitFlashCoords !== undefined && hitFlashCount > 0) {
      for (let i = 0; i < hitFlashCount; i++) {
        const off = i * 3;
        const hx = hitFlashCoords[off] ?? 0;
        const hy = hitFlashCoords[off + 1] ?? 0;
        const hr = hitFlashCoords[off + 2] ?? 10;
        g.circle(hx, hy, hr).fill({ color: 0xffffff, alpha: 0.78 });
      }
      drewAny = true;
    }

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

    if (telegraphMarkerCount > 0) {
      const r = FX_RENDER_CONFIG.telegraphHaloRadiusPx;
      for (let i = 0; i < telegraphMarkerCount; i++) {
        const off = i * 2;
        g.circle(
          telegraphMarkerCoords[off] ?? 0,
          telegraphMarkerCoords[off + 1] ?? 0,
          r,
        );
      }
      g.stroke({
        width: FX_RENDER_CONFIG.telegraphHaloStrokeWidth,
        color: FX_RENDER_CONFIG.telegraphHaloColor,
        alpha: FX_RENDER_CONFIG.telegraphHaloAlpha,
      });
      drewAny = true;
    }

    if (this.activeBossTelegraph !== null) {
      const t = this.activeBossTelegraph;
      const style = getFxTheme(FX_KIND_BOSS_TELEGRAPH);
      g.circle(t.xPx, t.yPx, t.radiusPx).stroke({
        width: style.lineWidth,
        color: style.primaryColor,
        alpha: 0.78,
      });
      g.circle(t.xPx, t.yPx, Math.max(8, t.radiusPx * t.progress)).fill({
        color: style.primaryColor,
        alpha: 0.2,
      });
      drewAny = true;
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
          this.fxCriticalPool[i] = this.fxCriticalPool[last] ?? 0;
          this.fxSrcXPool[i] = this.fxSrcXPool[last] ?? 0;
          this.fxSrcYPool[i] = this.fxSrcYPool[last] ?? 0;
          this.fxDstXPool[i] = this.fxDstXPool[last] ?? 0;
          this.fxDstYPool[i] = this.fxDstYPool[last] ?? 0;
          this.fxParamPool[i] = this.fxParamPool[last] ?? 0;
          this.fxSpawnMsPool[i] = this.fxSpawnMsPool[last] ?? 0;
          this.fxDurationMsPool[i] = this.fxDurationMsPool[last] ?? 0;
        }
        this.fxActiveCount = last;
        continue;
      }

      const t = elapsed <= 0 ? 0 : elapsed / durMs;
      const kind = this.fxKindPool[i] ?? FX_KIND_HIT;
      const sx = this.fxSrcXPool[i] ?? 0;
      const sy = this.fxSrcYPool[i] ?? 0;
      const dx = this.fxDstXPool[i] ?? 0;
      const dy = this.fxDstYPool[i] ?? 0;
      const param = this.fxParamPool[i] ?? 0;
      const style = getFxTheme(kind);
      const fade = Math.max(0.12, 1 - t) * style.alpha;

      switch (style.renderKind) {
        case 'pop': {
          const popColor = getKillPopColor(param);
          const ringR = Math.max(4, style.radiusPx * (0.28 + 0.78 * t));
          g.circle(sx, sy, ringR).stroke({
            width: style.lineWidth * (1 - t * 0.45),
            color: popColor,
            alpha: fade,
          });
          const sparkIn = ringR * 0.52;
          const sparkOut = ringR + 6 * (1 - t * 0.3);
          const baseAngle = (i & 3) * 0.39 + 0.4;
          for (let s = 0; s < 4; s++) {
            const a = baseAngle + s * (Math.PI * 0.5);
            const ca = Math.cos(a);
            const sa = Math.sin(a);
            g.moveTo(sx + ca * sparkIn, sy + sa * sparkIn);
            g.lineTo(sx + ca * sparkOut, sy + sa * sparkOut);
          }
          g.stroke({ width: 1.5, color: style.coreColor, alpha: fade });
          break;
        }

        case 'spark': {
          const span = style.radiusPx * (0.35 + 0.65 * t);
          const baseAngle = (i & 7) * 0.78;
          for (let s = 0; s < 3; s++) {
            const a = baseAngle + s * 2.09;
            g.moveTo(sx, sy);
            g.lineTo(sx + Math.cos(a) * span, sy + Math.sin(a) * span);
          }
          g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });
          break;
        }

        case 'dash': {
          const ringR = Math.max(6, style.radiusPx * (0.4 + 0.75 * t));
          g.circle(sx, sy, ringR).stroke({
            width: style.lineWidth * (1 - t * 0.5),
            color: style.primaryColor,
            alpha: fade,
          });
          g.circle(sx, sy, ringR * 0.55).stroke({
            width: 1.4,
            color: style.coreColor,
            alpha: fade * 0.8,
          });
          break;
        }

        case 'emp': {
          const maxR = dx > 16 ? dx : style.radiusPx;
          const outerR = Math.max(16, maxR * (0.14 + 0.86 * t));
          const innerR = outerR * 0.68;
          g.circle(sx, sy, outerR).stroke({
            width: Math.max(1.5, style.lineWidth * (1 - t * 0.55)),
            color: style.primaryColor,
            alpha: fade,
          });
          g.circle(sx, sy, innerR).stroke({
            width: 2,
            color: style.coreColor,
            alpha: fade * 0.85,
          });
          // 8 radial cyber-EMP rays
          const rayIn = innerR * 0.6;
          const rayOut = outerR * 0.96;
          for (let r = 0; r < 8; r++) {
            const a = r * (Math.PI * 0.25) + t * 0.35;
            const ca = Math.cos(a);
            const sa = Math.sin(a);
            g.moveTo(sx + ca * rayIn, sy + sa * rayIn);
            g.lineTo(sx + ca * rayOut, sy + sa * rayOut);
          }
          g.stroke({ width: 1.6, color: style.coreColor, alpha: fade * 0.75 });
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
          const m2x = sx + vx * 0.67 - nx * jitter * 0.85;
          const m2y = sy + vy * 0.67 - ny * jitter * 0.85;

          g.moveTo(sx, sy).lineTo(m1x, m1y).lineTo(m2x, m2y).lineTo(dx, dy);
          g.stroke({ width: style.lineWidth, color: style.primaryColor, alpha: fade });

          g.moveTo(sx, sy).lineTo(m1x, m1y).lineTo(m2x, m2y).lineTo(dx, dy);
          g.stroke({ width: 1.4, color: style.coreColor, alpha: fade });
          break;
        }

        case 'beam': {
          const halfW = Math.max(4, (param * (TILE_PX / Q10_SCALE)) * 0.7);
          const outerW = Math.max(2, halfW * (1 - t * 0.55));
          g.moveTo(sx, sy).lineTo(dx, dy).stroke({
            width: outerW,
            color: style.primaryColor,
            alpha: fade * 0.8,
          });
          g.moveTo(sx, sy).lineTo(dx, dy).stroke({
            width: Math.max(1.5, outerW * 0.38),
            color: style.coreColor,
            alpha: fade,
          });
          break;
        }

        case 'blast':
        case 'slam':
        case 'boss_spawn': {
          const maxR = dx > 16 ? dx : style.radiusPx;
          const ringR = Math.max(12, maxR * (0.22 + 0.78 * t));
          g.circle(sx, sy, ringR).fill({ color: style.primaryColor, alpha: fade * 0.16 });
          g.circle(sx, sy, ringR).stroke({
            width: Math.max(1.5, style.lineWidth * (1 - t * 0.5)),
            color: style.primaryColor,
            alpha: fade,
          });
          g.circle(sx, sy, ringR * 0.55).stroke({
            width: 1.6,
            color: style.coreColor,
            alpha: fade * 0.8,
          });
          break;
        }

        case 'level': {
          const ringR = Math.max(12, style.radiusPx * (0.25 + 0.85 * t));
          g.circle(sx, sy, ringR).stroke({
            width: style.lineWidth * (1 - t * 0.45),
            color: style.primaryColor,
            alpha: fade,
          });
          g.circle(sx, sy, ringR * 0.65).stroke({
            width: 1.6,
            color: style.coreColor,
            alpha: fade * 0.9,
          });
          break;
        }

        case 'runner_hit': {
          const ringR = Math.max(8, style.radiusPx * (0.35 + 0.7 * t));
          g.circle(sx, sy, ringR).stroke({
            width: style.lineWidth * (1 - t * 0.5),
            color: style.primaryColor,
            alpha: fade,
          });
          g.circle(sx, sy, ringR * 0.5).fill({
            color: style.primaryColor,
            alpha: fade * 0.25,
          });
          break;
        }

        case 'pickup': {
          const ringR = Math.max(4, style.radiusPx * (0.3 + 0.75 * t));
          g.circle(dx, dy, ringR).stroke({
            width: style.lineWidth * (1 - t * 0.5),
            color: style.primaryColor,
            alpha: fade,
          });
          break;
        }

        case 'muzzle': {
          const r = Math.max(3, style.radiusPx * (1 - t * 0.55));
          g.circle(sx, sy, r).fill({ color: style.coreColor, alpha: fade * 0.7 });
          break;
        }

        case 'telegraph':
          break;
      }

      drewAny = true;
      i++;
    }

    this.fxHasGeometry = drewAny;
  }

  /**
   * Render screen-space crimson danger vignette (on runner damage) and cyber
   * System Rollback scanline wave (on `FX_KIND_REBOOT_EMP`) in logical screen coords.
   * Respects `prefers-reduced-motion: reduce` by rendering a gentle static border glow
   * instead of sweeping scanline bands.
   */
  public renderScreenOverlay(
    g: Graphics,
    nowMs: number,
    screenW: number,
    screenH: number,
    prefersReducedMotion: boolean,
  ): void {
    const dangerRem = this.dangerVignetteUntilMs - nowMs;
    const scanElapsed =
      this.rebootScanlineStartMs >= 0 ? nowMs - this.rebootScanlineStartMs : -1;
    const scanActive =
      scanElapsed >= 0 && scanElapsed < JUICE_THEME.rebootScanlineDurationMs;

    if (dangerRem <= 0 && !scanActive) {
      if (this.screenOverlayHasGeometry) {
        g.clear();
        this.screenOverlayHasGeometry = false;
      }
      this.dangerVignetteUntilMs = 0;
      this.rebootScanlineStartMs = -1;
      return;
    }

    g.clear();

    if (dangerRem > 0) {
      const ratio = Math.min(1, dangerRem / JUICE_THEME.dangerVignetteDurationMs);
      const alpha = ratio * ratio * JUICE_THEME.dangerVignetteMaxAlpha;
      const b = JUICE_THEME.dangerVignetteBorderPx;
      const color = JUICE_THEME.dangerVignetteColor;
      g.rect(0, 0, screenW, b).fill({ color, alpha: alpha * 0.72 });
      g.rect(0, screenH - b, screenW, b).fill({ color, alpha: alpha * 0.72 });
      g.rect(0, b, b, Math.max(0, screenH - b * 2)).fill({
        color,
        alpha: alpha * 0.65,
      });
      g.rect(screenW - b, b, b, Math.max(0, screenH - b * 2)).fill({
        color,
        alpha: alpha * 0.65,
      });
      g.rect(2, 2, Math.max(0, screenW - 4), Math.max(0, screenH - 4)).stroke({
        width: 4,
        color,
        alpha: Math.min(0.85, alpha * 2.0),
      });
    }

    if (scanActive) {
      const progress = scanElapsed / JUICE_THEME.rebootScanlineDurationMs;
      const fade = (1 - progress) * (1 - progress);
      const color = JUICE_THEME.rebootScanlineColor;

      // Subtle cyan frame border
      g.rect(2, 2, Math.max(0, screenW - 4), Math.max(0, screenH - 4)).stroke({
        width: 4,
        color,
        alpha: fade * 0.75,
      });

      if (!prefersReducedMotion) {
        // Smooth downward-sweeping cyber scanline bands (no rapid light-to-dark flashing)
        const count = JUICE_THEME.rebootScanlineBandCount;
        const sweepY = progress * (screenH + 80) - 40;
        for (let k = 0; k < count; k++) {
          const bandY = (sweepY + k * (screenH / count)) % (screenH + 24) - 12;
          const bandH = k % 2 === 0 ? 4 : 2;
          g.rect(0, bandY, screenW, bandH).fill({
            color,
            alpha: fade * JUICE_THEME.rebootScanlineMaxAlpha,
          });
        }
        // Main restore sweep wave bar
        g.rect(0, Math.max(0, sweepY - 6), screenW, 12).fill({
          color,
          alpha: fade * 0.22,
        });
      }
    }

    this.screenOverlayHasGeometry = true;
  }
}
