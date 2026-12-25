import { TextureSource } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import { FX_STRIDE_I32, UNIT_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import {
  PixiNullSwarmRenderer,
  computeSafeRenderUnitCount,
} from './pixiRenderer.ts';
import {
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_BOSS_SLAM,
  FX_KIND_CRATE_OPEN,
  FX_KIND_HIT,
  FX_KIND_IDS,
  FX_KIND_KILL,
  FX_KIND_REBOOT_EMP,
  FX_KIND_RUNNER_HIT,
  isCriticalFxKind,
} from '../sim/config.ts';
import {
  NullSwarmFxOverlay,
  allocateFxRingSlot,
  computeTraumaShakeOffset,
} from './fxOverlay.ts';
import {
  createNeonAtlasTextures,
  createPreallocatedParticlePool,
} from './atlas.ts';
import {
  ATLAS_SLOT_COUNT,
  BUILTIN_THEME_PACKS,
  CAMERA_MIN_SHORT_AXIS_TILES,
  CAMERA_ZOOM,
  DEEP_SPACE_VAULT_THEME,
  EMBER_FOUNDRY_THEME,
  FX_THEMES,
  JUICE_THEME,
  NEON_ATLAS_THEME,
  TILE_PX,
  computeResponsiveCameraZoom,
  getFxTheme,
} from './theme.ts';

function packFx(
  entries: readonly (readonly [number, number, number, number, number, number])[],
): Int32Array {
  const out = new Int32Array(entries.length * FX_STRIDE_I32);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e === undefined) continue;
    const base = i * FX_STRIDE_I32;
    out[base] = e[0];
    out[base + 1] = e[1];
    out[base + 2] = e[2];
    out[base + 3] = e[3];
    out[base + 4] = e[4];
    out[base + 5] = e[5];
  }
  return out;
}

describe('Null Swarm PixiJS v8 neon atlas, ParticleContainer pools & combat juice', () => {
  it('slices all 12 neon atlas sub-textures from ONE shared TextureSource with minimal dynamicProperties', () => {
    const sharedSource = new TextureSource({
      width: NEON_ATLAS_THEME.canvasWidth,
      height: NEON_ATLAS_THEME.canvasHeight,
      resolution: 1,
    });
    const textures = createNeonAtlasTextures(sharedSource);
    expect(textures).toHaveLength(ATLAS_SLOT_COUNT);

    for (let i = 0; i < ATLAS_SLOT_COUNT; i++) {
      const tex = textures[i];
      expect(tex).toBeDefined();
      expect(tex?.source).toBe(sharedSource);
      expect(tex?.frame.x).toBe(i * NEON_ATLAS_THEME.slotSize);
      expect(tex?.frame.width).toBe(NEON_ATLAS_THEME.slotSize);
      expect(tex?.frame.height).toBe(NEON_ATLAS_THEME.slotSize);
    }

    const firstTex = textures[0];
    expect(firstTex).toBeDefined();
    if (firstTex !== undefined) {
      const layer = createPreallocatedParticlePool(firstTex, 128, 1792, 1792, 0.75);
      expect(layer.pool).toHaveLength(128);
      expect(layer.container.particleChildren).toHaveLength(128);
      expect(layer.container._childrenDirty).toBe(true);
      expect(layer.container.visible).toBe(false);
      expect(layer.container.boundsArea.width).toBe(1792);
      expect(layer.container.boundsArea.height).toBe(1792);
      expect(layer.container._properties['position']?.dynamic).toBe(true);
      expect(layer.container._properties['rotation']?.dynamic).toBe(false);
      expect(layer.container._properties['vertex']?.dynamic).toBe(false);
      expect(layer.container._properties['uvs']?.dynamic).toBe(false);
      expect(layer.container._properties['color']?.dynamic).toBe(false);
      layer.container.destroy();
    }

    for (const tex of textures) {
      tex.destroy(false);
    }
    sharedSource.destroy();
  });

  it('defines exhaustive FX_THEMES entries and preserves critical slots in the circular FX ring', () => {
    for (const fxId of FX_KIND_IDS) {
      const theme = getFxTheme(fxId);
      expect(theme).toBe(FX_THEMES[fxId]);
      expect(theme.durationMs).toBeGreaterThan(0);
      expect(theme.lineWidth).toBeGreaterThan(0);
    }

    // Priority-aware ring never clobbers critical slots with ambient hits when non-critical slots exist
    const flags = new Uint8Array([1, 0, 1, 0]);
    const alloc1 = allocateFxRingSlot(4, 0, 4, false, flags);
    expect(alloc1.slot).toBe(1);
    const alloc2 = allocateFxRingSlot(4, alloc1.nextRingCursor, 4, false, flags);
    expect(alloc2.slot).toBe(3);

    // Critical events can still advance normally across the circular ring
    const critAlloc = allocateFxRingSlot(4, 0, 4, true, flags);
    expect(critAlloc.slot).toBe(0);
    expect(isCriticalFxKind(FX_KIND_REBOOT_EMP)).toBe(true);
    expect(isCriticalFxKind(FX_KIND_BOSS_SLAM)).toBe(true);
    expect(isCriticalFxKind(FX_KIND_RUNNER_HIT)).toBe(true);
    expect(isCriticalFxKind(FX_KIND_HIT)).toBe(false);
    expect(isCriticalFxKind(FX_KIND_KILL)).toBe(false);
  });

  it('scales trauma-squared shake cleanly, zeroes under reduced-motion, and gates juice on live forward ticks', () => {
    expect(computeTraumaShakeOffset(1.0, 250, false)).toEqual({ dx: 0, dy: 0 });
    expect(computeTraumaShakeOffset(0, 250, true)).toEqual({ dx: 0, dy: 0 });

    const half = computeTraumaShakeOffset(0.5, 417, true, JUICE_THEME.maxShakeOffsetPx);
    const full = computeTraumaShakeOffset(1.0, 417, true, JUICE_THEME.maxShakeOffsetPx);
    expect(full.dx).toBeCloseTo(half.dx * 4, 5);
    expect(full.dy).toBeCloseTo(half.dy * 4, 5);
    expect(Math.abs(full.dx)).toBeLessThanOrEqual(JUICE_THEME.maxShakeOffsetPx);
    expect(Math.abs(full.dy)).toBeLessThanOrEqual(JUICE_THEME.maxShakeOffsetPx);

    const overlay = new NullSwarmFxOverlay();
    const empFx = packFx([[FX_KIND_REBOOT_EMP, 1024, 1024, 10240, 45, 0]]);

    // Initial tick (not a live forward step): zero trauma spike
    overlay.syncTickAndIngest(0, empFx, 1000, false);
    expect(overlay.getTrauma()).toBe(0);

    // Live forward step (0 -> 1): applies reboot EMP trauma
    overlay.syncTickAndIngest(1, empFx, 1033, false);
    expect(overlay.getTrauma()).toBeCloseTo(JUICE_THEME.rebootEmpTrauma, 5);

    // Rewind jump (1 -> 0): clears active trauma immediately
    overlay.syncTickAndIngest(0, empFx, 1066, false);
    expect(overlay.getTrauma()).toBe(0);

    // Multi-tick jump (0 -> 50): zero trauma spike
    overlay.syncTickAndIngest(50, empFx, 1100, false);
    expect(overlay.getTrauma()).toBe(0);

    // Reduced-motion suppresses trauma accumulation & shake offset
    overlay.syncTickAndIngest(51, empFx, 1133, true);
    expect(overlay.getTrauma()).toBe(0);
    expect(overlay.computeShakeOffset(1133, true)).toEqual({ dx: 0, dy: 0 });

    // Shake disabled clears trauma
    overlay.syncTickAndIngest(52, empFx, 1166, false);
    expect(overlay.getTrauma()).toBeGreaterThan(0);
    overlay.setShakeEnabled(false);
    expect(overlay.getTrauma()).toBe(0);
  });

  it('supports swappable ThemePacks, big-moment-only screen shake, and pooled floating damage numbers', () => {
    expect(ATLAS_SLOT_COUNT).toBe(13);
    expect(CAMERA_ZOOM).toBeGreaterThan(1.2);
    expect(BUILTIN_THEME_PACKS.length).toBeGreaterThanOrEqual(2);
    expect(DEEP_SPACE_VAULT_THEME.id).not.toBe(EMBER_FOUNDRY_THEME.id);
    expect(DEEP_SPACE_VAULT_THEME.palette.bgHex).not.toBe(
      EMBER_FOUNDRY_THEME.palette.bgHex,
    );
    expect(isCriticalFxKind(FX_KIND_CRATE_OPEN)).toBe(true);

    const overlay = new NullSwarmFxOverlay();
    overlay.syncTickAndIngest(0, null, 1000, false);

    // Routine weapons (Null Beam, Logic Bomb) must NEVER trigger screen shake
    const routineWeaponFx = packFx([
      [FX_KIND_BEAM, 0, 0, 8192, 0, 760],
      [FX_KIND_BOMB_BLAST, 1024, 1024, 3600, 0, 1],
    ]);
    overlay.syncTickAndIngest(1, routineWeaponFx, 1033, false);
    expect(overlay.getTrauma()).toBe(0);

    // Hit FX populates floating damage number pool cleanly
    const hitFx = packFx([
      [FX_KIND_HIT, 2048, 1024, 0, 0, 42],
      [FX_KIND_HIT, 3072, 1024, 1, 0, 120],
    ]);
    overlay.syncTickAndIngest(2, hitFx, 1066, false);
    expect(overlay.getActiveDamageNumberCount()).toBe(2);
    expect(overlay.getTrauma()).toBe(0);

    // Big moment (Runner Hit) DOES trigger trauma
    const hitRunnerFx = packFx([[FX_KIND_RUNNER_HIT, 0, 0, 512, 0, 12]]);
    overlay.syncTickAndIngest(3, hitRunnerFx, 1100, false);
    expect(overlay.getTrauma()).toBeCloseTo(JUICE_THEME.runnerHitTrauma, 5);
  });

  it('clamps responsive camera zoom so >= 16 tiles remain visible on 390px mobile while keeping 1.35x on desktop', () => {
    expect(computeResponsiveCameraZoom(1280, 720)).toBe(CAMERA_ZOOM);
    expect(computeResponsiveCameraZoom(820, 1180)).toBe(CAMERA_ZOOM);

    const portraitZoom = computeResponsiveCameraZoom(390, 844);
    const landscapeZoom = computeResponsiveCameraZoom(844, 390);
    expect(portraitZoom).toBeCloseTo(landscapeZoom, 6);
    expect(portraitZoom).toBeLessThan(CAMERA_ZOOM);
    // Visible tiles across 390px short axis must be >= 16
    expect(390 / (TILE_PX * portraitZoom)).toBeGreaterThanOrEqual(
      CAMERA_MIN_SHORT_AXIS_TILES - 1e-6,
    );
  });

  it('clamps renderable unit count to unitBuf capacity and handles empty/misaligned buffers', () => {
    const unitBytes = UNIT_STRIDE_I32 * Int32Array.BYTES_PER_ELEMENT;
    expect(computeSafeRenderUnitCount(10, 0)).toBe(0);
    expect(computeSafeRenderUnitCount(-3, unitBytes * 4)).toBe(0);
    expect(computeSafeRenderUnitCount(10, unitBytes * 2 + 3)).toBe(2);
    expect(computeSafeRenderUnitCount(3, unitBytes * 8)).toBe(3);
  });

  it('detaches reducedMotionQuery immediately on dispose even when app.init rejects', async () => {
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const fakeMq = {
      matches: false,
      addEventListener: (_type: string, fn: unknown) => {
        added.push(fn);
      },
      removeEventListener: (_type: string, fn: unknown) => {
        removed.push(fn);
      },
    };
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        matchMedia: () => fakeMq,
      },
    });
    try {
      const fakeHost = { parentElement: null };
      const renderer: PixiNullSwarmRenderer = Reflect.construct(
        PixiNullSwarmRenderer,
        [fakeHost],
      );
      expect(added.length).toBe(1);
      renderer.dispose();
      // Must detach immediately on dispose without waiting for initPromise resolution
      expect(removed.length).toBe(1);
      expect(removed[0]).toBe(added[0]);
      // whenReady() settles cleanly (rejects in headless Node without unhandled rejection)
      await expect(renderer.whenReady()).rejects.toThrow();
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: prevWindow,
      });
    }
  });
});
