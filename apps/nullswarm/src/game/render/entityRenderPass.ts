import { CanvasSource, TextureSource } from 'pixi.js';
import type { Container, Graphics, Texture } from 'pixi.js';
import {
  VisualErrorSmoother,
  lerpQ10ToFloat,
} from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE, UNIT_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import type { RenderFrame } from '@terribleturtles/ironstep/sim';
import {
  DEFAULT_MAX_ENEMIES,
  DEFAULT_MAX_PICKUPS,
  DEFAULT_MAX_PROJECTILES,
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_KERNEL_WARDEN,
  MAX_ORBIT_BLADES,
  MAX_PLAYER_COUNT,
  PICKUP_KIND_COUNT,
  PROJ_KIND_COUNT,
  PROJ_KIND_ENEMY_BOLT,
  PROJ_KIND_NANO_SEEKER,
  PROJ_KIND_PULSE_SHARD,
  RENDER_ENTITY_ENEMY,
  RENDER_ENTITY_ORBIT_BLADE,
  RENDER_ENTITY_PICKUP,
  RENDER_ENTITY_PROJECTILE,
  RENDER_ENTITY_RUNNER,
  RENDER_ENTITY_SLOT_MASK,
  RENDER_ENTITY_SLOT_SHIFT,
  RENDER_ENTITY_TYPE_MASK,
  RENDER_FLAG_DASHING,
  RENDER_FLAG_DEAD,
  RENDER_FLAG_ELITE,
  RENDER_FLAG_HIT_FLASH,
  RENDER_FLAG_LAG_SHIELD,
  RENDER_FLAG_REBOOT_SHIELD,
  RENDER_FLAG_SLOWED,
  RENDER_FLAG_TELEGRAPH,
} from '../sim/config.ts';
import type {
  NullSwarmHudTelemetry,
  NullSwarmWorldDelta,
} from '../sim/config.ts';
import {
  createNeonAtlasTextures,
  createPreallocatedParticlePool,
  createProceduralNeonAtlasCanvas,
} from './atlas.ts';
import type { PooledParticleLayer } from './atlas.ts';
import {
  ATLAS_SLOT,
  NEON_ATLAS_THEME,
  NON_BOSS_ENEMY_KINDS,
  OFF_SCREEN_COORD,
  TILE_PX,
} from './theme.ts';
import type { NullSwarmThemePalette } from './theme.ts';

const PARTICLE_WORLD_ORIGIN = -200_000 as const;
const PARTICLE_WORLD_SPAN = 400_000 as const;
const UNIT_BYTE_STRIDE = UNIT_STRIDE_I32 * Int32Array.BYTES_PER_ELEMENT;

/** Clamp `activeUnits` to the number of complete `UNIT_STRIDE_I32` records inside `unitBuf`. */
export function computeSafeRenderUnitCount(
  activeUnits: number,
  unitBufByteLength: number,
): number {
  if (
    !Number.isFinite(activeUnits) ||
    activeUnits <= 0 ||
    unitBufByteLength < UNIT_BYTE_STRIDE
  ) {
    return 0;
  }
  const maxUnitsInBuf = Math.floor(unitBufByteLength / UNIT_BYTE_STRIDE);
  return Math.min(Math.trunc(activeUnits), maxUnitsInBuf);
}

function parkUnusedParticles(
  layer: PooledParticleLayer,
  usedCount: number,
): void {
  const pool = layer.pool;
  for (let i = usedCount; i < layer.prevCount; i++) {
    const p = pool[i];
    if (p !== undefined) {
      p.x = OFF_SCREEN_COORD;
      p.y = OFF_SCREEN_COORD;
    }
  }
  layer.prevCount = usedCount;
  layer.container.visible = usedCount > 0;
}

export interface EntityPassFrameResult {
  readonly targetCamX: number;
  readonly targetCamY: number;
  readonly slowMarkerCoords: Float32Array;
  readonly slowMarkerCount: number;
  readonly telegraphMarkerCoords: Float32Array;
  readonly telegraphMarkerCount: number;
  readonly hitFlashCoords: Float32Array;
  readonly hitFlashCount: number;
  readonly eliteCoords: Float32Array;
  readonly eliteCount: number;
  readonly projTrailCoords: Float32Array;
  readonly projTrailCount: number;
}

/**
 * Owns pre-allocated PixiJS v8 `ParticleContainer` pools (pickups, enemies, projectiles,
 * orbit blades), shared atlas textures, remote-runner rollback smoothing, and the
 * per-frame unit-buffer decode + runner/boss overlay rendering pass.
 */
export class EntityRenderPass {
  private readonly remoteRunnerSmoother = new VisualErrorSmoother({
    capacity: MAX_PLAYER_COUNT,
    halfLifeMs: 55,
    maxSnapDistance: 128,
    epsilon: 0.25,
  });
  private readonly lastRenderedRunnerX = new Float32Array(MAX_PLAYER_COUNT);
  private readonly lastRenderedRunnerY = new Float32Array(MAX_PLAYER_COUNT);
  private readonly hasLastRenderedRunner = new Uint8Array(MAX_PLAYER_COUNT);
  private pendingRollbackSmooth = false;

  private readonly slowMarkerCoords = new Float32Array(DEFAULT_MAX_ENEMIES * 2);
  private readonly telegraphMarkerCoords = new Float32Array(
    DEFAULT_MAX_ENEMIES * 2,
  );
  private readonly hitFlashCoords = new Float32Array(DEFAULT_MAX_ENEMIES * 3);
  private readonly eliteCoords = new Float32Array(128 * 2);
  private readonly projTrailCoords = new Float32Array(
    DEFAULT_MAX_PROJECTILES * 5,
  );

  private readonly enemyCounts = new Int32Array(NON_BOSS_ENEMY_KINDS.length);
  private readonly projectileCounts = new Int32Array(PROJ_KIND_COUNT);
  private readonly pickupCounts = new Int32Array(PICKUP_KIND_COUNT);

  private atlasSource: TextureSource | null = null;
  private atlasTextures: readonly Texture[] = [];
  private enemyLayers: readonly PooledParticleLayer[] = [];
  private projectileLayers: readonly PooledParticleLayer[] = [];
  private pickupLayers: readonly PooledParticleLayer[] = [];
  private bladeLayer: PooledParticleLayer | null = null;

  public mount(world: Container): void {
    // Build ONE procedural silhouette atlas shared by all ParticleContainers
    const atlasCanvas = createProceduralNeonAtlasCanvas();
    const atlasSource = new CanvasSource({ resource: atlasCanvas });
    const atlasTextures = createNeonAtlasTextures(atlasSource);
    this.atlasSource = atlasSource;
    this.atlasTextures = atlasTextures;

    // Pre-allocated ParticleContainer pools for Pickups (4 kinds incl. Golden Supply Crate)
    const pickupSlots = [
      ATLAS_SLOT.pickupShard,
      ATLAS_SLOT.pickupReboot,
      ATLAS_SLOT.pickupMed,
      ATLAS_SLOT.pickupCrate,
    ] as const;
    const pickupScales = [
      NEON_ATLAS_THEME.pickupParticleScale,
      NEON_ATLAS_THEME.pickupParticleScale * 1.25,
      NEON_ATLAS_THEME.pickupParticleScale * 1.25,
      NEON_ATLAS_THEME.crateParticleScale,
    ] as const;
    const pickupLayers: PooledParticleLayer[] = [];
    for (let k = 0; k < PICKUP_KIND_COUNT; k++) {
      const tex = atlasTextures[pickupSlots[k] ?? ATLAS_SLOT.pickupShard];
      if (tex === undefined) continue;
      const cap = k === 0 ? DEFAULT_MAX_PICKUPS : 64;
      const layer = createPreallocatedParticlePool(
        tex,
        cap,
        PARTICLE_WORLD_SPAN,
        PARTICLE_WORLD_SPAN,
        pickupScales[k] ?? NEON_ATLAS_THEME.pickupParticleScale,
        PARTICLE_WORLD_ORIGIN,
        PARTICLE_WORLD_ORIGIN,
      );
      world.addChild(layer.container);
      pickupLayers.push(layer);
    }
    this.pickupLayers = pickupLayers;

    // Pre-allocated ParticleContainer pools for 4 non-boss enemy archetypes
    const enemyConfigs = [
      { slot: ATLAS_SLOT.enemyMite, scale: NEON_ATLAS_THEME.enemyParticleScale },
      { slot: ATLAS_SLOT.enemyHulk, scale: NEON_ATLAS_THEME.hulkParticleScale },
      {
        slot: ATLAS_SLOT.enemyDasher,
        scale: NEON_ATLAS_THEME.dasherParticleScale,
      },
      {
        slot: ATLAS_SLOT.enemyLeech,
        scale: NEON_ATLAS_THEME.leechParticleScale,
      },
    ] as const;
    const enemyLayers: PooledParticleLayer[] = [];
    for (let k = 0; k < enemyConfigs.length; k++) {
      const cfg = enemyConfigs[k];
      if (cfg === undefined) continue;
      const tex = atlasTextures[cfg.slot];
      if (tex === undefined) continue;
      const layer = createPreallocatedParticlePool(
        tex,
        DEFAULT_MAX_ENEMIES,
        PARTICLE_WORLD_SPAN,
        PARTICLE_WORLD_SPAN,
        cfg.scale,
        PARTICLE_WORLD_ORIGIN,
        PARTICLE_WORLD_ORIGIN,
      );
      world.addChild(layer.container);
      enemyLayers.push(layer);
    }
    this.enemyLayers = enemyLayers;

    // Pre-allocated ParticleContainer pools for 4 projectile kinds (high-contrast hostile orb on top)
    const projConfigs = [
      { slot: ATLAS_SLOT.projPulse, scale: NEON_ATLAS_THEME.projParticleScale },
      { slot: ATLAS_SLOT.projBomb, scale: NEON_ATLAS_THEME.bombParticleScale },
      {
        slot: ATLAS_SLOT.projSeeker,
        scale: NEON_ATLAS_THEME.projParticleScale * 1.08,
      },
      {
        slot: ATLAS_SLOT.projEnemyBolt,
        scale: NEON_ATLAS_THEME.enemyBoltParticleScale,
      },
    ] as const;
    const projectileLayers: PooledParticleLayer[] = [];
    for (let k = 0; k < PROJ_KIND_COUNT; k++) {
      const cfg = projConfigs[k];
      if (cfg === undefined) continue;
      const tex = atlasTextures[cfg.slot];
      if (tex === undefined) continue;
      const layer = createPreallocatedParticlePool(
        tex,
        DEFAULT_MAX_PROJECTILES,
        PARTICLE_WORLD_SPAN,
        PARTICLE_WORLD_SPAN,
        cfg.scale,
        PARTICLE_WORLD_ORIGIN,
        PARTICLE_WORLD_ORIGIN,
      );
      world.addChild(layer.container);
      projectileLayers.push(layer);
    }
    this.projectileLayers = projectileLayers;

    // Pre-allocated ParticleContainer pool for Orbiting Sawblades
    const bladeTex = atlasTextures[ATLAS_SLOT.orbitBlade];
    if (bladeTex !== undefined) {
      const bladeLayer = createPreallocatedParticlePool(
        bladeTex,
        MAX_PLAYER_COUNT * MAX_ORBIT_BLADES,
        PARTICLE_WORLD_SPAN,
        PARTICLE_WORLD_SPAN,
        NEON_ATLAS_THEME.bladeParticleScale,
        PARTICLE_WORLD_ORIGIN,
        PARTICLE_WORLD_ORIGIN,
      );
      world.addChild(bladeLayer.container);
      this.bladeLayer = bladeLayer;
    }
  }

  public markRollbackCorrection(): void {
    this.pendingRollbackSmooth = true;
  }

  public reset(): void {
    this.remoteRunnerSmoother.clear();
    this.hasLastRenderedRunner.fill(0);
    this.pendingRollbackSmooth = false;
  }

  public renderEntities(
    frame: RenderFrame<NullSwarmWorldDelta, NullSwarmHudTelemetry>,
    clampedAlpha: number,
    dtSec: number,
    nowMs: number,
    prefersReducedMotion: boolean,
    pal: NullSwarmThemePalette,
    cameraFocusSlot: number,
    fallbackCamX: number,
    fallbackCamY: number,
    runnerOverlay: Graphics,
  ): EntityPassFrameResult {
    this.remoteRunnerSmoother.decay(dtSec * 1000);
    const shouldRecordRollbackSmooth = this.pendingRollbackSmooth;
    this.pendingRollbackSmooth = false;

    const scaleToPx = TILE_PX / Q10_SCALE;
    const activeCount = computeSafeRenderUnitCount(
      frame.meta.activeUnits,
      frame.unitBuf.byteLength,
    );
    const words = new Int32Array(
      frame.unitBuf,
      0,
      activeCount * UNIT_STRIDE_I32,
    );
    const hud = frame.meta.hud;

    this.enemyCounts.fill(0);
    this.projectileCounts.fill(0);
    this.pickupCounts.fill(0);
    let bladeCount = 0;
    let slowMarkerCount = 0;
    let telegraphMarkerCount = 0;
    let hitFlashCount = 0;
    let eliteCount = 0;
    let projTrailCount = 0;

    let targetCamX = fallbackCamX;
    let targetCamY = fallbackCamY;
    let foundFocus = false;

    runnerOverlay.clear();

    // Draw visible Time-Anchor ghosts + dotted tether lines BEFORE runners so hero stays crisp on top
    if (hud !== undefined && hud.rebootCharges > 0) {
      for (let p = 0; p < hud.runners.length; p++) {
        const rHud = hud.runners[p];
        if (
          rHud === undefined ||
          rHud.anchorX === null ||
          rHud.anchorY === null
        ) {
          continue;
        }
        const ax = rHud.anchorX * scaleToPx;
        const ay = rHud.anchorY * scaleToPx;
        const pulse = 1 + 0.08 * Math.sin(nowMs * 0.007 + p);
        // Translucent chrono-ring + ghost silhouette showing exact rewind landing spot
        runnerOverlay
          .circle(ax, ay, 15 * pulse)
          .fill({ color: pal.anchorGhostHex, alpha: 0.14 })
          .stroke({ width: 1.8, color: pal.anchorGhostHex, alpha: 0.68 });
        runnerOverlay
          .circle(ax, ay, 7)
          .fill({ color: pal.anchorGhostHex, alpha: 0.42 })
          .stroke({ width: 1.4, color: 0xe0f2fe, alpha: 0.78 });
      }
    }

    for (let i = 0; i < activeCount; i++) {
      const base = i * UNIT_STRIDE_I32;
      const prevX = words[base] ?? 0;
      const prevY = words[base + 1] ?? 0;
      const currX = words[base + 2] ?? 0;
      const currY = words[base + 3] ?? 0;
      const kindAndFlags = words[base + 4] ?? 0;
      const hpWord = words[base + 5] ?? 0;

      const xPx = lerpQ10ToFloat(prevX, currX, clampedAlpha, TILE_PX);
      const yPx = lerpQ10ToFloat(prevY, currY, clampedAlpha, TILE_PX);
      const entityType = kindAndFlags & RENDER_ENTITY_TYPE_MASK;
      const subKind =
        (kindAndFlags >>> RENDER_ENTITY_SLOT_SHIFT) & RENDER_ENTITY_SLOT_MASK;

      if (entityType === RENDER_ENTITY_RUNNER) {
        const isDead = (kindAndFlags & RENDER_FLAG_DEAD) !== 0;
        const isDashing = (kindAndFlags & RENDER_FLAG_DASHING) !== 0;
        const hasShield = (kindAndFlags & RENDER_FLAG_REBOOT_SHIELD) !== 0;
        const hasLagShield = (kindAndFlags & RENDER_FLAG_LAG_SHIELD) !== 0;
        const runnerHud = hud?.runners[subKind - 1];
        const slotIdx = subKind - 1;
        let renderX = xPx;
        let renderY = yPx;

        if (slotIdx >= 0 && slotIdx < MAX_PLAYER_COUNT) {
          if (subKind !== cameraFocusSlot) {
            if (
              shouldRecordRollbackSmooth &&
              this.hasLastRenderedRunner[slotIdx] === 1
            ) {
              this.remoteRunnerSmoother.recordCorrection(
                slotIdx,
                (this.lastRenderedRunnerX[slotIdx] ?? xPx) - xPx,
                (this.lastRenderedRunnerY[slotIdx] ?? yPx) - yPx,
              );
            }
            renderX = xPx + this.remoteRunnerSmoother.getOffsetX(slotIdx);
            renderY = yPx + this.remoteRunnerSmoother.getOffsetY(slotIdx);
          }
          this.lastRenderedRunnerX[slotIdx] = renderX;
          this.lastRenderedRunnerY[slotIdx] = renderY;
          this.hasLastRenderedRunner[slotIdx] = 1;
        }

        if (!foundFocus || subKind === cameraFocusSlot) {
          targetCamX = renderX;
          targetCamY = renderY;
          if (subKind === cameraFocusSlot) {
            foundFocus = true;
          }
        }

        // Subtle dotted tether connecting runner -> their Time-Anchor ghost
        if (
          hud !== undefined &&
          hud.rebootCharges > 0 &&
          runnerHud !== undefined &&
          runnerHud.anchorX !== null &&
          runnerHud.anchorY !== null
        ) {
          const ax = runnerHud.anchorX * scaleToPx;
          const ay = runnerHud.anchorY * scaleToPx;
          const dx = ax - xPx;
          const dy = ay - yPx;
          const dist = Math.hypot(dx, dy);
          if (dist > 22) {
            const dots = Math.min(12, Math.max(3, Math.floor(dist / 22)));
            for (let d = 1; d < dots; d++) {
              const frac = d / dots;
              runnerOverlay
                .circle(xPx + dx * frac, yPx + dy * frac, 1.6)
                .fill({ color: pal.anchorGhostHex, alpha: 0.36 });
            }
          }
        }

        const baseColor = isDead
          ? pal.runnerDeadHex
          : isDashing
            ? pal.runnerDashHex
            : (pal.runnerColors[(subKind - 1) & 3] ?? pal.runnerColors[0]);

        // Subtle walk bob when moving
        const moved = Math.abs(currX - prevX) + Math.abs(currY - prevY) > 10;
        const bobY =
          !isDead && moved && !prefersReducedMotion
            ? Math.sin(nowMs * 0.022) * 1.8
            : 0;
        const drawY = renderY + bobY;

        // Soft ground shadow anchoring the character
        runnerOverlay
          .ellipse(renderX, renderY + 10, 11, 5)
          .fill({ color: 0x000000, alpha: 0.45 });

        if (hasShield) {
          runnerOverlay
            .circle(renderX, drawY, 21)
            .fill({ color: pal.rebootShieldHex, alpha: 0.16 })
            .stroke({ width: 2.5, color: pal.rebootShieldHex, alpha: 0.94 });
        }

        if (hasLagShield) {
          runnerOverlay
            .circle(renderX, drawY, 23)
            .fill({ color: 0x38bdf8, alpha: 0.14 })
            .stroke({ width: 2.2, color: 0x38bdf8, alpha: 0.9 });
        }

        if (isDashing) {
          runnerOverlay
            .circle(renderX, drawY, 16)
            .stroke({ width: 2.2, color: pal.runnerDashHex, alpha: 0.78 });
        }

        // Distinct Space-Hunter silhouette: armored chassis + shoulder pads + directional visor
        const fx = (runnerHud?.facingX ?? Q10_SCALE) / Q10_SCALE;
        const fy = (runnerHud?.facingY ?? 0) / Q10_SCALE;
        const flen = Math.hypot(fx, fy) || 1;
        const ux = fx / flen;
        const uy = fy / flen;

        // Outer dark contrast outline + rounded armored body
        runnerOverlay
          .circle(renderX, drawY, 11)
          .fill(baseColor)
          .stroke({ width: 2.4, color: 0x090a0f, alpha: 0.95 });
        // Directional visor pointing along runnerFacing
        if (!isDead) {
          runnerOverlay
            .circle(renderX + ux * 5.2, drawY + uy * 5.2, 4.4)
            .fill(0xf59e0b)
            .stroke({ width: 1.2, color: 0xffffff, alpha: 0.95 });
        }

        // Diegetic HP bar + Reboot charge pips tucked cleanly below the hero's feet
        const hp = hpWord & 0xffff;
        const maxHp = Math.max(1, (hpWord >>> 16) & 0xffff);
        const ratio = Math.max(0, Math.min(1, hp / maxHp));
        const barW = 30;
        const barH = 4;
        const barX = renderX - barW / 2;
        const barY = renderY + 17;
        runnerOverlay
          .rect(barX - 1, barY - 1, barW + 2, barH + 2)
          .fill({ color: 0x000000, alpha: 0.75 });
        runnerOverlay.rect(barX, barY, barW, barH).fill(pal.hpBackHex);
        if (ratio > 0) {
          runnerOverlay
            .rect(barX, barY, barW * ratio, barH)
            .fill(ratio > 0.3 ? pal.hpFillHex : pal.hpLowHex);
        }

        // Tiny sky-blue Reboot charge pips right under the HP bar for the focused hero
        if (
          hud !== undefined &&
          subKind === cameraFocusSlot &&
          hud.rebootCharges > 0
        ) {
          const pips = Math.min(5, hud.rebootCharges);
          const pipGap = 6;
          const startPipX = renderX - ((pips - 1) * pipGap) / 2;
          for (let c = 0; c < pips; c++) {
            runnerOverlay
              .circle(startPipX + c * pipGap, barY + 8, 2.2)
              .fill({ color: pal.anchorGhostHex, alpha: 0.92 });
          }
        }
      } else if (entityType === RENDER_ENTITY_ENEMY) {
        const slowed = (kindAndFlags & RENDER_FLAG_SLOWED) !== 0;
        const telegraph = (kindAndFlags & RENDER_FLAG_TELEGRAPH) !== 0;
        const hitFlash = (kindAndFlags & RENDER_FLAG_HIT_FLASH) !== 0;
        const isElite = (kindAndFlags & RENDER_FLAG_ELITE) !== 0;

        if (subKind === ENEMY_KIND_KERNEL_WARDEN) {
          const r = 26;
          const fill = hitFlash
            ? 0xffffff
            : telegraph
              ? pal.enemyTelegraphHex
              : slowed
                ? pal.enemySlowedHex
                : pal.enemyWardenHex;
          runnerOverlay
            .ellipse(xPx, yPx + r + 2, r * 0.9, 9)
            .fill({ color: 0x000000, alpha: 0.5 });
          runnerOverlay
            .circle(xPx, yPx, r + 7)
            .fill({ color: fill, alpha: 0.16 });
          runnerOverlay
            .poly(
              [
                xPx - r * 0.45,
                yPx - r,
                xPx + r * 0.45,
                yPx - r,
                xPx + r,
                yPx - r * 0.45,
                xPx + r,
                yPx + r * 0.45,
                xPx + r * 0.45,
                yPx + r,
                xPx - r * 0.45,
                yPx + r,
                xPx - r,
                yPx + r * 0.45,
                xPx - r,
                yPx - r * 0.45,
              ],
              true,
            )
            .fill(fill)
            .stroke({ width: 3, color: 0x090a0f, alpha: 0.95 });
          runnerOverlay
            .circle(xPx, yPx, 8.5)
            .fill({ color: 0x090a0f, alpha: 0.9 })
            .stroke({ width: 2.2, color: 0xfef08a, alpha: 0.95 });

          const hp = hpWord & 0xffff;
          const maxHp = Math.max(1, (hpWord >>> 16) & 0xffff);
          const ratio = Math.max(0, Math.min(1, hp / maxHp));
          const barW = 62;
          const barH = 6;
          runnerOverlay
            .rect(xPx - barW / 2 - 1, yPx - 39, barW + 2, barH + 2)
            .fill({ color: 0x000000, alpha: 0.8 });
          runnerOverlay
            .rect(xPx - barW / 2, yPx - 38, barW, barH)
            .fill(pal.hpBackHex);
          if (ratio > 0) {
            runnerOverlay
              .rect(xPx - barW / 2, yPx - 38, barW * ratio, barH)
              .fill(pal.enemyWardenHex);
          }
        } else {
          const layerIdx =
            subKind >= 0 && subKind < this.enemyLayers.length ? subKind : 0;
          const layer = this.enemyLayers[layerIdx];
          const idx = this.enemyCounts[layerIdx] ?? 0;
          const p = layer?.pool[idx];
          if (p !== undefined) {
            p.x = xPx;
            p.y = yPx;
            this.enemyCounts[layerIdx] = idx + 1;
          }
          if (slowed && slowMarkerCount < DEFAULT_MAX_ENEMIES) {
            this.slowMarkerCoords[slowMarkerCount * 2] = xPx;
            this.slowMarkerCoords[slowMarkerCount * 2 + 1] = yPx;
            slowMarkerCount++;
          }
          if (telegraph && telegraphMarkerCount < DEFAULT_MAX_ENEMIES) {
            this.telegraphMarkerCoords[telegraphMarkerCount * 2] = xPx;
            this.telegraphMarkerCoords[telegraphMarkerCount * 2 + 1] = yPx;
            telegraphMarkerCount++;
          }
          if (hitFlash && hitFlashCount < DEFAULT_MAX_ENEMIES) {
            const off = hitFlashCount * 3;
            this.hitFlashCoords[off] = xPx;
            this.hitFlashCoords[off + 1] = yPx;
            this.hitFlashCoords[off + 2] =
              subKind === ENEMY_KIND_FIREWALL_HULK ? 14 : 9.5;
            hitFlashCount++;
          }
          if (isElite && eliteCount < 128) {
            this.eliteCoords[eliteCount * 2] = xPx;
            this.eliteCoords[eliteCount * 2 + 1] = yPx;
            eliteCount++;
            // Mini HP bar above crate-bearing Elite / Mini-Boss
            const hp = hpWord & 0xffff;
            const maxHp = Math.max(1, (hpWord >>> 16) & 0xffff);
            const ratio = Math.max(0, Math.min(1, hp / maxHp));
            const barW = 36;
            runnerOverlay
              .rect(xPx - barW / 2, yPx - 25, barW, 4)
              .fill(pal.hpBackHex);
            if (ratio > 0) {
              runnerOverlay
                .rect(xPx - barW / 2, yPx - 25, barW * ratio, 4)
                .fill(pal.enemyEliteAuraHex);
            }
          }
        }
      } else if (entityType === RENDER_ENTITY_PROJECTILE) {
        const layerIdx =
          subKind >= 0 && subKind < this.projectileLayers.length ? subKind : 0;
        const layer = this.projectileLayers[layerIdx];
        const idx = this.projectileCounts[layerIdx] ?? 0;
        const p = layer?.pool[idx];
        if (p !== undefined) {
          p.x = xPx;
          p.y = yPx;
          this.projectileCounts[layerIdx] = idx + 1;
        }
        if (
          (subKind === PROJ_KIND_PULSE_SHARD ||
            subKind === PROJ_KIND_NANO_SEEKER ||
            subKind === PROJ_KIND_ENEMY_BOLT) &&
          projTrailCount < DEFAULT_MAX_PROJECTILES
        ) {
          const off = projTrailCount * 5;
          this.projTrailCoords[off] = prevX * scaleToPx;
          this.projTrailCoords[off + 1] = prevY * scaleToPx;
          this.projTrailCoords[off + 2] = xPx;
          this.projTrailCoords[off + 3] = yPx;
          this.projTrailCoords[off + 4] =
            subKind === PROJ_KIND_ENEMY_BOLT
              ? pal.enemyBoltHex
              : subKind === PROJ_KIND_NANO_SEEKER
                ? pal.nanoSeekerHex
                : pal.pulseShardHex;
          projTrailCount++;
        }
      } else if (entityType === RENDER_ENTITY_PICKUP) {
        const layerIdx =
          subKind >= 0 && subKind < this.pickupLayers.length ? subKind : 0;
        const layer = this.pickupLayers[layerIdx];
        const idx = this.pickupCounts[layerIdx] ?? 0;
        const p = layer?.pool[idx];
        if (p !== undefined) {
          p.x = xPx;
          p.y = yPx;
          this.pickupCounts[layerIdx] = idx + 1;
        }
      } else if (entityType === RENDER_ENTITY_ORBIT_BLADE) {
        const p = this.bladeLayer?.pool[bladeCount];
        if (p !== undefined) {
          p.x = xPx;
          p.y = yPx;
          bladeCount++;
        }
      }
    }

    // Park unused pooled particles off-screen and hide empty containers
    for (let k = 0; k < this.pickupLayers.length; k++) {
      const layer = this.pickupLayers[k];
      if (layer !== undefined) {
        parkUnusedParticles(layer, this.pickupCounts[k] ?? 0);
      }
    }
    for (let k = 0; k < this.enemyLayers.length; k++) {
      const layer = this.enemyLayers[k];
      if (layer !== undefined) {
        parkUnusedParticles(layer, this.enemyCounts[k] ?? 0);
      }
    }
    for (let k = 0; k < this.projectileLayers.length; k++) {
      const layer = this.projectileLayers[k];
      if (layer !== undefined) {
        parkUnusedParticles(layer, this.projectileCounts[k] ?? 0);
      }
    }
    if (this.bladeLayer !== null) {
      parkUnusedParticles(this.bladeLayer, bladeCount);
    }

    return {
      targetCamX,
      targetCamY,
      slowMarkerCoords: this.slowMarkerCoords,
      slowMarkerCount,
      telegraphMarkerCoords: this.telegraphMarkerCoords,
      telegraphMarkerCount,
      hitFlashCoords: this.hitFlashCoords,
      hitFlashCount,
      eliteCoords: this.eliteCoords,
      eliteCount,
      projTrailCoords: this.projTrailCoords,
      projTrailCount,
    };
  }

  public dispose(): void {
    for (const tex of this.atlasTextures) {
      tex.destroy(false);
    }
    this.atlasTextures = [];
    this.atlasSource?.destroy();
    this.atlasSource = null;
    this.enemyLayers = [];
    this.projectileLayers = [];
    this.pickupLayers = [];
    this.bladeLayer = null;
  }
}
