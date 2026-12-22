import { TouchPointerSession } from '@terribleturtles/ironstep/runtime';
import { Graphics, Sprite, Texture, TextureSource } from 'pixi.js';
import { describe, expect, it } from 'vitest';
import {
  clientToTile,
  clientToWorld,
  computeSafeCenterCamera,
  computeSafeFitCamera,
  computeWorldContainerTransform,
  panCameraByClientDelta,
  worldToClient,
  zoomCameraAtClientPoint,
} from './camera.ts';
import type { CameraState, HudSafeInsets, ViewportMetrics } from './camera.ts';
import {
  BUILDING_CORE,
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET,
  BUILDING_TURRET_ARC,
  BUILDING_TURRET_GATLING,
  BUILDING_TURRET_LASER,
  BUILDING_TURRET_MORTAR,
  BUILDING_TURRET_PULSE,
  BUILDING_WALL,
  FX_KIND_IDS,
  MATCH_STATUS_ACTIVE,
  MATCH_STATUS_DEFEAT,
  PORTAL_FRONT_MASK_EAST,
  PORTAL_FRONT_MASK_NORTH,
  PORTAL_FRONT_MASK_SOUTH,
  PORTAL_FRONT_MASK_WEST,
  STANDARD_CONFIG,
  TILE_IDS,
  UNIT_KIND_COUNT,
  UNIT_KIND_IDS,
} from '../sim/config.ts';
import {
  applyLocalPausedBlueprint,
  computeReservedBlueprintCredits,
} from '../net/blueprintPlanner.ts';
import { formatShotsPerSec } from '../sim/inspect.ts';
import {
  TOUCH_TAP_SLOP_PX,
  classifyCanvasKeyDown,
  createInitialTouchGestureState,
  reduceTouchPointerDown,
  reduceTouchPointerEnd,
  reduceTouchPointerMove,
  shouldClearHoverOnPointerLeave,
  shouldReleasePointerHoverSuppression,
  shouldShowPlacementFeedback,
  stepKeyboardReticleTile,
} from './canvasInput.ts';
import {
  allocateFxRingSlot,
  computeTraumaShakeOffset,
} from './fxOverlay.ts';
import {
  createMultiArchetypeParticleContainers,
  createPreallocatedParticleContainer,
  syncResizedDynamicTexture,
} from './pixiRenderer.ts';
import {
  BUILDING_SHAPE_RECTS,
  computeCoreHpBarLayout,
  createArchetypeAtlasTextures,
  drawPowerLinksGraphics,
  shouldUploadBuildingsNow,
} from './proceduralBakers.ts';
import {
  computePlacementFlashEnvelope,
  computeTeammateCursorAlpha,
} from './tacticalOverlay.ts';
import {
  computeOffscreenEdgeArrow,
  resolveOpeningPreviewPortalMask,
  resolvePortalFrontMask,
  resolveTelegraphedPortalMask,
} from './telegraphOverlay.ts';
import {
  BUILDING_THEMES,
  CAMERA_THEME,
  CORE_BAR_THEME,
  CURSOR_THEME,
  FX_THEMES,
  JUICE_THEME,
  OPENING_PREVIEW_STYLE,
  PLAYER_SLOT_THEMES,
  RENDER_TIMING,
  TELEGRAPH_THEME,
  TILE_PX,
  TILE_THEMES,
  UNIT_ARCHETYPE_THEMES,
  UNIT_ATLAS_THEME,
  getBuildingTheme,
  getFxTheme,
  getPlayerSlotTheme,
  getTileTheme,
  getUnitArchetypeTheme,
  hexColorToNumber,
} from './theme.ts';

describe('PixiJS v8 ParticleContainer pool initialization', () => {
  it('marks _childrenDirty via update() so static vertex/UV/color buffers upload on first render', () => {
    const { container, pool } = createPreallocatedParticleContainer(
      Texture.WHITE,
      256,
      2048,
      2048,
      0.5,
    );

    expect(pool.length).toBe(256);
    expect(container.particleChildren.length).toBe(256);
    expect(container._childrenDirty).toBe(true);
    expect(container.boundsArea).toBeDefined();
    expect(container.boundsArea.width).toBe(2048);
    expect(container.boundsArea.height).toBe(2048);

    // Minimal dynamicProperties: only position is dynamic
    expect(container._properties['position']?.dynamic).toBe(true);
    expect(container._properties['rotation']?.dynamic).toBe(false);
    expect(container._properties['vertex']?.dynamic).toBe(false);
    expect(container._properties['uvs']?.dynamic).toBe(false);
    expect(container._properties['color']?.dynamic).toBe(false);

    container.destroy();
  });

  it('splits enemies into 3 pre-allocated ParticleContainers sharing one atlas TextureSource (3 draw calls)', () => {
    const sharedSource = new TextureSource({
      width: UNIT_ATLAS_THEME.canvasWidth,
      height: UNIT_ATLAS_THEME.canvasHeight,
      resolution: 1,
    });
    const textures = createArchetypeAtlasTextures(sharedSource);
    expect(textures.length).toBe(UNIT_KIND_COUNT);

    for (let i = 0; i < UNIT_KIND_COUNT; i++) {
      const tex = textures[i];
      expect(tex).toBeDefined();
      expect(tex?.source).toBe(sharedSource);
      expect(tex?.frame.x).toBe(i * UNIT_ATLAS_THEME.slotSize);
      expect(tex?.frame.width).toBe(UNIT_ATLAS_THEME.slotSize);
      expect(tex?.frame.height).toBe(UNIT_ATLAS_THEME.slotSize);
    }

    const { containers, pools } = createMultiArchetypeParticleContainers(
      textures,
      128,
      2048,
      2048,
    );
    expect(containers.length).toBe(UNIT_KIND_COUNT);
    expect(pools.length).toBe(UNIT_KIND_COUNT);

    for (let i = 0; i < UNIT_KIND_COUNT; i++) {
      const container = containers[i];
      const pool = pools[i];
      expect(container).toBeDefined();
      expect(pool?.length).toBe(128);
      expect(container?.particleChildren.length).toBe(128);
      expect(container?._childrenDirty).toBe(true);
      expect(container?.texture?.source).toBe(sharedSource);
      expect(container?.boundsArea.width).toBe(2048);
      expect(container?.boundsArea.height).toBe(2048);
      expect(container?._properties['position']?.dynamic).toBe(true);
      expect(container?._properties['rotation']?.dynamic).toBe(false);
      expect(container?._properties['vertex']?.dynamic).toBe(false);
      expect(container?._properties['uvs']?.dynamic).toBe(false);
      expect(container?._properties['color']?.dynamic).toBe(false);
      container?.destroy();
    }

    for (const tex of textures) {
      tex.destroy(false);
    }
    sharedSource.destroy();
  });
});

describe('PixiJS v8 HiDPI screen dimensions & camera/pointer projection', () => {
  it('verifies PixiJS v8 TextureSource width/height are already logical CSS pixels across DPRs', () => {
    for (const resolution of [1, 1.25, 1.5, 2]) {
      const source = new TextureSource({
        width: 1280,
        height: 720,
        resolution,
      });
      const texture = new Texture({ source });

      // Regression guard: PixiJS v8 `renderer.width` delegates to `view.texture.frame.width`,
      // which is already divided by `resolution` (unlike PixiJS v7).
      expect(source.pixelWidth).toBe(Math.round(1280 * resolution));
      expect(source.pixelHeight).toBe(Math.round(720 * resolution));
      expect(texture.frame.width).toBeCloseTo(1280, 3);
      expect(texture.frame.height).toBeCloseTo(720, 3);

      const cam: CameraState = { camX: 1024, camY: 1024, zoom: 0.5 };
      const transform = computeWorldContainerTransform(
        cam,
        texture.frame.width,
        texture.frame.height,
      );
      // World center (camX, camY) must project to exact stage center (640, 360) regardless of DPR
      expect(cam.camX * transform.scale + transform.x).toBeCloseTo(640, 5);
      expect(cam.camY * transform.scale + transform.y).toBeCloseTo(360, 5);

      texture.destroy(true);
    }
  });

  it('round-trips clientToWorld and worldToClient identically across zooms, pans, offsets, and stretched rects', () => {
    const cases: Array<{ camera: CameraState; viewport: ViewportMetrics }> = [
      {
        camera: { camX: 1024, camY: 1024, zoom: 0.7 },
        viewport: {
          screenWidth: 1280,
          screenHeight: 720,
          rectLeft: 0,
          rectTop: 0,
          rectWidth: 1280,
          rectHeight: 720,
        },
      },
      {
        camera: { camX: 412.5, camY: 1580.25, zoom: 2.25 },
        viewport: {
          screenWidth: 1280,
          screenHeight: 720,
          rectLeft: 24,
          rectTop: 16,
          // Simulates fractional/mid-resize CSS rect differing from stage dimensions
          rectWidth: 1279.5,
          rectHeight: 718.25,
        },
      },
      {
        camera: { camX: 1536, camY: 1536, zoom: 0.32 },
        viewport: {
          screenWidth: 1024,
          screenHeight: 640,
          rectLeft: 0,
          rectTop: 0,
          rectWidth: 1280,
          rectHeight: 720,
        },
      },
    ];

    const tiles: readonly (readonly [number, number])[] = [
      [0, 0],
      [63, 64],
      [64, 64],
      [100, 27],
      [127, 127],
    ];

    for (const { camera, viewport } of cases) {
      for (const [tx, ty] of tiles) {
        const worldCenterX = (tx + 0.5) * TILE_PX;
        const worldCenterY = (ty + 0.5) * TILE_PX;
        const client = worldToClient(worldCenterX, worldCenterY, camera, viewport);
        const backWorld = clientToWorld(client.clientX, client.clientY, camera, viewport);

        expect(backWorld.worldX).toBeCloseTo(worldCenterX, 6);
        expect(backWorld.worldY).toBeCloseTo(worldCenterY, 6);

        const hitTile = clientToTile(
          client.clientX,
          client.clientY,
          camera,
          viewport,
          TILE_PX,
        );
        expect(hitTile).toEqual({ tx, ty });
      }
    }
  });

  it('keeps the exact world point and tile anchored under the cursor while zooming in and out', () => {
    const viewport: ViewportMetrics = {
      screenWidth: 1280,
      screenHeight: 720,
      rectLeft: 10,
      rectTop: 5,
      rectWidth: 1280,
      rectHeight: 720,
    };
    let cam: CameraState = { camX: 1024, camY: 1024, zoom: 0.55 };
    const cursorX = 812;
    const cursorY = 294;

    const beforeWorld = clientToWorld(cursorX, cursorY, cam, viewport);
    const beforeTile = clientToTile(cursorX, cursorY, cam, viewport, TILE_PX);

    for (const factor of [1.4, 1.5, 0.65, 2.0, 0.5]) {
      cam = zoomCameraAtClientPoint(cam, cursorX, cursorY, factor, 0.25, 4.0, viewport);
      const afterWorld = clientToWorld(cursorX, cursorY, cam, viewport);
      const afterTile = clientToTile(cursorX, cursorY, cam, viewport, TILE_PX);

      expect(afterWorld.worldX).toBeCloseTo(beforeWorld.worldX, 6);
      expect(afterWorld.worldY).toBeCloseTo(beforeWorld.worldY, 6);
      expect(afterTile).toEqual(beforeTile);
    }
  });

  it('tracks dragged world points accurately during pan even when CSS rect differs from stage size', () => {
    const viewport: ViewportMetrics = {
      screenWidth: 1000,
      screenHeight: 600,
      rectLeft: 0,
      rectTop: 0,
      rectWidth: 1250,
      rectHeight: 750,
    };
    const startCam: CameraState = { camX: 1024, camY: 1024, zoom: 1.25 };
    const startClient = { x: 400, y: 300 };
    const dx = 120;
    const dy = -85;

    const grabbedWorld = clientToWorld(startClient.x, startClient.y, startCam, viewport);
    const nextCam = panCameraByClientDelta(startCam, dx, dy, viewport);
    const afterClient = worldToClient(
      grabbedWorld.worldX,
      grabbedWorld.worldY,
      nextCam,
      viewport,
    );

    expect(afterClient.clientX).toBeCloseTo(startClient.x + dx, 6);
    expect(afterClient.clientY).toBeCloseTo(startClient.y + dy, 6);
  });
});

describe('Theme registry & throttled building canvas upload guard', () => {
  it('defines exhaustive BUILDING_THEMES palettes for every BuildingId', () => {
    const ids = [
      BUILDING_NONE,
      BUILDING_CORE,
      BUILDING_WALL,
      BUILDING_PYLON,
      BUILDING_EXTRACTOR,
      BUILDING_TURRET,
      BUILDING_TURRET_PULSE,
      BUILDING_TURRET_GATLING,
      BUILDING_TURRET_MORTAR,
      BUILDING_TURRET_LASER,
      BUILDING_TURRET_ARC,
    ] as const;

    for (const id of ids) {
      const theme = getBuildingTheme(id);
      expect(theme).toBe(BUILDING_THEMES[id]);
      expect(theme.healthy.fill).toMatch(/^#[0-9a-f]{6}$/i);
      expect(theme.unpowered.fill).toMatch(/^#[0-9a-f]{6}$/i);
      expect(theme.draining.fill).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it('defines exhaustive UNIT_ARCHETYPE_THEMES and FX_THEMES registries', () => {
    for (const kindId of UNIT_KIND_IDS) {
      const uTheme = getUnitArchetypeTheme(kindId);
      expect(uTheme).toBe(UNIT_ARCHETYPE_THEMES[kindId]);
      expect(uTheme.bodyFill).toMatch(/^#[0-9a-f]{6}$/i);
      expect(uTheme.scaleRatio).toBeGreaterThan(0);
    }

    for (const fxId of FX_KIND_IDS) {
      const fxTheme = getFxTheme(fxId);
      expect(fxTheme).toBe(FX_THEMES[fxId]);
      expect(fxTheme.durationMs).toBeGreaterThan(0);
      expect(fxTheme.lineWidth).toBeGreaterThan(0);
    }

    for (const tileId of TILE_IDS) {
      const tTheme = getTileTheme(tileId);
      expect(tTheme).toBe(TILE_THEMES[tileId]);
      expect(tTheme.baseFill).toMatch(/^#[0-9a-f]{6}$/i);
      expect(tTheme.accentFill).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it('uploads structural building changes immediately while throttling non-structural damage redraws', () => {
    const minMs = RENDER_TIMING.buildingDamageRedrawMinMs;
    // Initial upload (lastUploadMs < 0) always runs
    expect(shouldUploadBuildingsNow(false, 100, -1, minMs)).toBe(true);
    // Structural change (place/remove/power state) bypasses throttle
    expect(shouldUploadBuildingsNow(true, 105, 100, minMs)).toBe(true);
    // Non-structural damage update inside throttle window is deferred (prevents 20Hz GPU re-uploads)
    expect(shouldUploadBuildingsNow(false, 100 + minMs - 1, 100, minMs)).toBe(false);
    // Once throttle window elapses, pending damage redraw flushes cleanly
    expect(shouldUploadBuildingsNow(false, 100 + minMs, 100, minMs)).toBe(true);
  });

  it('resolves telegraphed portal masks inside the 15s lead window and projects off-screen edge arrows cleanly', () => {
    // Burst 0 is tick 600, NORTH front, 300-tick (15s) telegraph lead
    expect(resolveTelegraphedPortalMask(0, 299, MATCH_STATUS_ACTIVE)).toBe(0);
    expect(resolveTelegraphedPortalMask(0, 300, MATCH_STATUS_ACTIVE)).toBe(
      PORTAL_FRONT_MASK_NORTH,
    );
    expect(resolveTelegraphedPortalMask(0, 599, MATCH_STATUS_ACTIVE)).toBe(
      PORTAL_FRONT_MASK_NORTH,
    );
    expect(resolveTelegraphedPortalMask(0, 500, MATCH_STATUS_DEFEAT)).toBe(0);
    expect(resolveTelegraphedPortalMask(-1, 500, MATCH_STATUS_ACTIVE)).toBe(0);

    // Render-only opening North Portal preview covers ticks 0..299 without altering the 15s telegraph window
    expect(resolveOpeningPreviewPortalMask(0, 0, MATCH_STATUS_ACTIVE)).toBe(
      PORTAL_FRONT_MASK_NORTH,
    );
    expect(resolveOpeningPreviewPortalMask(0, 299, MATCH_STATUS_ACTIVE)).toBe(
      PORTAL_FRONT_MASK_NORTH,
    );
    expect(resolveOpeningPreviewPortalMask(0, 300, MATCH_STATUS_ACTIVE)).toBe(0);
    expect(resolveOpeningPreviewPortalMask(1, 700, MATCH_STATUS_ACTIVE)).toBe(0);
    expect(resolveOpeningPreviewPortalMask(0, 100, MATCH_STATUS_DEFEAT)).toBe(0);

    // Camera zoomed in at map center (640, 640) on 1280x720 viewport
    const cam: CameraState = { camX: 640, camY: 640, zoom: 2.0 };
    // On-screen point returns null (no edge arrow needed)
    expect(computeOffscreenEdgeArrow(640, 640, cam, 1280, 720)).toBeNull();

    // Off-screen North portal at (640, 64) clamps to top inset margin pointing up (-PI/2)
    const northArrow = computeOffscreenEdgeArrow(640, 64, cam, 1280, 720);
    expect(northArrow).not.toBeNull();
    expect(northArrow?.x).toBeCloseTo(640, 3);
    expect(northArrow?.y).toBeCloseTo(TELEGRAPH_THEME.edgeArrowMarginTop, 3);
    expect(northArrow?.angleRad).toBeCloseTo(-Math.PI / 2, 4);

    // Off-screen East portal at (1216, 640) clamps to right inset margin pointing right (0)
    const eastArrow = computeOffscreenEdgeArrow(1216, 640, cam, 1280, 720);
    expect(eastArrow).not.toBeNull();
    expect(eastArrow?.x).toBeCloseTo(1280 - TELEGRAPH_THEME.edgeArrowMarginX, 3);
    expect(eastArrow?.y).toBeCloseTo(360, 3);
    expect(eastArrow?.angleRad).toBeCloseTo(0, 4);

    // Theme color helper & Wave 2.2b cursor constants sanity
    expect(hexColorToNumber('#38bdf8')).toBe(0x38bdf8);
    expect(CURSOR_THEME.placeUnpoweredColor).toBe(0xf59e0b);
    expect(TELEGRAPH_THEME.activeRingColor).toBe(0xf43f5e);
  });

  it('allocates saturated FX slots via a circular ring cursor and computes trauma^2 shake cleanly', () => {
    const validRenderKinds = new Set(['bolt', 'beam', 'arc', 'mortar', 'ring', 'burst']);
    for (const fxId of FX_KIND_IDS) {
      expect(validRenderKinds.has(FX_THEMES[fxId].renderKind)).toBe(true);
    }

    // Linear fill up to capacity, then circular round-robin eviction (never stuck on slot 0)
    let active = 0;
    let cursor = 0;
    const cap = 4;
    const slots: number[] = [];
    for (let i = 0; i < 10; i++) {
      const alloc = allocateFxRingSlot(active, cursor, cap);
      slots.push(alloc.slot);
      active = alloc.nextActiveCount;
      cursor = alloc.nextRingCursor;
    }
    expect(slots).toEqual([0, 1, 2, 3, 0, 1, 2, 3, 0, 1]);
    expect(active).toBe(cap);

    // Trauma shake respects enabled=false (reduced-motion / toggle) and quadratic trauma^2 scaling
    expect(computeTraumaShakeOffset(1.0, 123, false)).toEqual({ dx: 0, dy: 0 });
    expect(computeTraumaShakeOffset(0, 123, true)).toEqual({ dx: 0, dy: 0 });

    const half = computeTraumaShakeOffset(0.5, 417, true, JUICE_THEME.maxShakeOffsetPx);
    const full = computeTraumaShakeOffset(1.0, 417, true, JUICE_THEME.maxShakeOffsetPx);
    expect(full.dx).toBeCloseTo(half.dx * 4, 5);
    expect(full.dy).toBeCloseTo(half.dy * 4, 5);
    expect(Math.abs(full.dx)).toBeLessThanOrEqual(JUICE_THEME.maxShakeOffsetPx);
    expect(Math.abs(full.dy)).toBeLessThanOrEqual(JUICE_THEME.maxShakeOffsetPx);
  });

  it('frames all 4 portals cleanly inside HUD-safe rects via computeSafeFitCamera and preserves pointer round-trip', () => {
    const worldW = 80 * TILE_PX;
    const worldH = 80 * TILE_PX;
    const viewports: ReadonlyArray<{
      readonly width: number;
      readonly height: number;
      readonly insets: HudSafeInsets;
    }> = [
      { width: 1920, height: 1080, insets: { top: 56, right: 0, bottom: 72, left: 0 } },
      { width: 1280, height: 720, insets: { top: 56, right: 0, bottom: 72, left: 0 } },
      { width: 1024, height: 640, insets: { top: 96, right: 0, bottom: 60, left: 0 } },
    ];

    const portalPoints: readonly (readonly [number, number])[] = [
      [40.5 * TILE_PX, 4.5 * TILE_PX], // North portal
      [75.5 * TILE_PX, 40.5 * TILE_PX], // East portal
      [40.5 * TILE_PX, 75.5 * TILE_PX], // South portal
      [4.5 * TILE_PX, 40.5 * TILE_PX], // West portal
    ];

    for (const vp of viewports) {
      const cam = computeSafeFitCamera(
        worldW,
        worldH,
        vp.width,
        vp.height,
        vp.insets,
        CAMERA_THEME.fitZoomMargin,
        CAMERA_THEME.minZoom,
        CAMERA_THEME.fitZoomMax,
      );
      const transform = computeWorldContainerTransform(cam, vp.width, vp.height);
      const safeCenterY =
        vp.insets.top + (vp.height - vp.insets.top - vp.insets.bottom) * 0.5;
      expect(worldW * 0.5 * transform.scale + transform.x).toBeCloseTo(vp.width * 0.5, 5);
      expect(worldH * 0.5 * transform.scale + transform.y).toBeCloseTo(safeCenterY, 5);

      const metrics: ViewportMetrics = {
        screenWidth: vp.width,
        screenHeight: vp.height,
        rectLeft: 0,
        rectTop: 0,
        rectWidth: vp.width,
        rectHeight: vp.height,
      };
      for (const [wx, wy] of portalPoints) {
        const pt = worldToClient(wx, wy, cam, metrics);
        expect(pt.clientX).toBeGreaterThan(vp.insets.left);
        expect(pt.clientX).toBeLessThan(vp.width - vp.insets.right);
        expect(pt.clientY).toBeGreaterThan(vp.insets.top);
        expect(pt.clientY).toBeLessThan(vp.height - vp.insets.bottom);

        const back = clientToWorld(pt.clientX, pt.clientY, cam, metrics);
        expect(back.worldX).toBeCloseTo(wx, 5);
        expect(back.worldY).toBeCloseTo(wy, 5);
      }
    }

    // 4K viewport uses raised fitZoomMax (2.2) instead of capping at 1.1
    const cam4k = computeSafeFitCamera(
      worldW,
      worldH,
      3840,
      2160,
      { top: 64, right: 0, bottom: 72, left: 0 },
      CAMERA_THEME.fitZoomMargin,
      CAMERA_THEME.minZoom,
      CAMERA_THEME.fitZoomMax,
    );
    expect(cam4k.zoom).toBeGreaterThan(1.4);
    expect(cam4k.zoom).toBeLessThanOrEqual(CAMERA_THEME.fitZoomMax);

    // Off-screen edge arrow treats a portal tucked behind the top HUD inset as off-screen
    const zoomedCam: CameraState = { camX: 640, camY: 640, zoom: 1.0 };
    const insets: HudSafeInsets = { top: 96, right: 0, bottom: 64, left: 0 };
    // At zoom=1.0 on 1280x720, worldY=320 lands at sy=40 (< top inset 96)
    const behindHudArrow = computeOffscreenEdgeArrow(
      640,
      320,
      zoomedCam,
      1280,
      720,
      TELEGRAPH_THEME.edgeArrowMarginX,
      TELEGRAPH_THEME.edgeArrowMarginTop,
      TELEGRAPH_THEME.edgeArrowMarginBottom,
      insets,
    );
    expect(behindHudArrow).not.toBeNull();
    expect(behindHudArrow?.y).toBeCloseTo(
      insets.top + TELEGRAPH_THEME.edgeArrowHudPadding,
      3,
    );
  });

  it('positions the vector Core HP rim bar cleanly above the 3x3 Core and click-gates Tile Occupied', () => {
    const fullBar = computeCoreHpBarLayout(80, 80, 1, 5000, 5000);
    // Core spans tiles 39..41 (px 624..672); center tile is 640..656
    expect(fullBar.coreLeft).toBe(39 * TILE_PX);
    expect(fullBar.coreTop).toBe(39 * TILE_PX);
    expect(fullBar.y + fullBar.height).toBeLessThan(fullBar.coreTop);
    expect(fullBar.tone).toBe('healthy');
    expect(fullBar.ratio).toBe(1);
    expect(fullBar.fillWidth).toBeCloseTo(fullBar.width - 2, 5);

    const warnBar = computeCoreHpBarLayout(80, 80, 1, 2500, 5000);
    expect(warnBar.tone).toBe('warn');
    expect(warnBar.fillWidth).toBeLessThan(fullBar.fillWidth);

    const critBar = computeCoreHpBarLayout(80, 80, 1, 1000, 5000);
    expect(critBar.tone).toBe('critical');
    expect(critBar.ratio).toBeCloseTo(0.2, 5);

    const zeroBar = computeCoreHpBarLayout(80, 80, 1, 0, 5000);
    expect(zeroBar.tone).toBe('critical');
    expect(zeroBar.fillWidth).toBe(0);
    expect(CORE_BAR_THEME.heightPx).toBeGreaterThan(0);

    // Passive hover suppresses "Tile Occupied" while keeping Needs Ore Vein & Out of Power Range active
    expect(shouldShowPlacementFeedback('occupied', 'error', false)).toBe(false);
    expect(shouldShowPlacementFeedback('occupied', 'error', true)).toBe(true);
    expect(shouldShowPlacementFeedback('needs_ore', 'error', false)).toBe(true);
    expect(shouldShowPlacementFeedback('none', 'warn', false)).toBe(true);
    expect(shouldShowPlacementFeedback('none', 'none', false)).toBe(false);
  });

  it('steps keyboard canvas reticle cleanly within bounds and suppresses pointer hover until real pointermove', () => {
    // Off-map reticle initializes at Core (40, 40) before stepping
    expect(stepKeyboardReticleTile(-1, -1, 'ArrowRight', 80, 80)).toEqual({ tx: 41, ty: 40 });
    expect(stepKeyboardReticleTile(-1, -1, 'ArrowUp', 80, 80)).toEqual({ tx: 40, ty: 39 });

    // Steps inside map bounds
    expect(stepKeyboardReticleTile(40, 40, 'ArrowLeft', 80, 80)).toEqual({ tx: 39, ty: 40 });
    expect(stepKeyboardReticleTile(40, 40, 'ArrowDown', 80, 80)).toEqual({ tx: 40, ty: 41 });

    // Clamps cleanly at edges
    expect(stepKeyboardReticleTile(0, 0, 'ArrowLeft', 80, 80)).toEqual({ tx: 0, ty: 0 });
    expect(stepKeyboardReticleTile(0, 0, 'ArrowUp', 80, 80)).toEqual({ tx: 0, ty: 0 });
    expect(stepKeyboardReticleTile(79, 79, 'ArrowRight', 80, 80)).toEqual({ tx: 79, ty: 79 });
    expect(stepKeyboardReticleTile(79, 79, 'ArrowDown', 80, 80)).toEqual({ tx: 79, ty: 79 });

    // Non-arrow keys and empty maps return null
    expect(stepKeyboardReticleTile(40, 40, 'KeyD', 80, 80)).toBeNull();
    expect(stepKeyboardReticleTile(40, 40, 'Enter', 80, 80)).toBeNull();
    expect(stepKeyboardReticleTile(0, 0, 'ArrowRight', 0, 80)).toBeNull();

    // Pointer hover suppression holds on synthetic/stationary pointermove and releases on real motion
    expect(shouldReleasePointerHoverSuppression(false, true, 100, 100, 100, 100)).toBe(true);
    expect(shouldReleasePointerHoverSuppression(true, false, 100, 100, 100, 100)).toBe(true);
    expect(shouldReleasePointerHoverSuppression(true, true, 100, 100, 100, 100)).toBe(false);
    expect(shouldReleasePointerHoverSuppression(true, true, 100, 100, 100.2, 100.1)).toBe(false);
    expect(shouldReleasePointerHoverSuppression(true, true, 100, 100, 101, 100)).toBe(true);
    expect(shouldReleasePointerHoverSuppression(true, true, 100, 100, 100, 102)).toBe(true);
  });

  it('resizes dynamic terrain/buildings textures symmetrically across 80x80 -> 128x128 -> 192x192 -> 80x80 without cropping', () => {
    const source = new TextureSource({
      width: 80 * TILE_PX,
      height: 80 * TILE_PX,
      resolution: 1,
    });
    const texture = new Texture({ source, dynamic: true });
    const sprite = new Sprite(texture);

    const sequence: readonly (readonly [number, number])[] = [
      [80 * TILE_PX, 80 * TILE_PX],
      [128 * TILE_PX, 128 * TILE_PX],
      [192 * TILE_PX, 192 * TILE_PX],
      [128 * TILE_PX, 128 * TILE_PX],
      [80 * TILE_PX, 80 * TILE_PX],
    ];

    for (const [pxW, pxH] of sequence) {
      syncResizedDynamicTexture(source, texture, pxW, pxH);
      expect(source.width).toBe(pxW);
      expect(source.height).toBe(pxH);
      expect(texture.orig.width).toBe(pxW);
      expect(texture.orig.height).toBe(pxH);
      expect(texture.frame.x).toBe(0);
      expect(texture.frame.y).toBe(0);
      expect(texture.frame.width).toBe(pxW);
      expect(texture.frame.height).toBe(pxH);
      expect(texture.width).toBe(pxW);
      expect(texture.height).toBe(pxH);
      expect(sprite.width).toBe(pxW);
      expect(sprite.height).toBe(pxH);
      expect(texture.uvs.x0).toBeCloseTo(0, 6);
      expect(texture.uvs.y0).toBeCloseTo(0, 6);
      expect(texture.uvs.x2).toBeCloseTo(1, 6);
      expect(texture.uvs.y2).toBeCloseTo(1, 6);
    }

    sprite.destroy();
    texture.destroy(true);
  });

  it('preserves player zoom on manual Center (computeSafeCenterCamera) and fits 192x192 Stress maps with lowered minZoom', () => {
    const worldW = 80 * TILE_PX;
    const worldH = 80 * TILE_PX;
    const insets: HudSafeInsets = { top: 64, right: 0, bottom: 112, left: 0 };

    for (const playerZoom of [0.35, 1.45, 2.8]) {
      const centered = computeSafeCenterCamera(worldW, worldH, insets, playerZoom);
      expect(centered.zoom).toBe(playerZoom);

      const metrics: ViewportMetrics = {
        screenWidth: 1280,
        screenHeight: 720,
        rectLeft: 0,
        rectTop: 0,
        rectWidth: 1280,
        rectHeight: 720,
      };
      const coreScreen = worldToClient(worldW * 0.5, worldH * 0.5, centered, metrics);
      const safeCenterY = insets.top + (720 - insets.top - insets.bottom) * 0.5;
      expect(coreScreen.clientX).toBeCloseTo(640, 5);
      expect(coreScreen.clientY).toBeCloseTo(safeCenterY, 5);
    }

    // 192x192 Stress arena (3072x3072px) must fit cleanly inside 1280x720 HUD-safe rect using minZoom=0.16
    expect(CAMERA_THEME.minZoom).toBeLessThanOrEqual(0.16);
    const stressW = 192 * TILE_PX;
    const stressH = 192 * TILE_PX;
    const stressFit = computeSafeFitCamera(
      stressW,
      stressH,
      1280,
      720,
      insets,
      CAMERA_THEME.fitZoomMargin,
      CAMERA_THEME.minZoom,
      CAMERA_THEME.fitZoomMax,
    );
    expect(stressFit.zoom).toBeLessThan(0.25);
    expect(stressFit.zoom).toBeGreaterThanOrEqual(CAMERA_THEME.minZoom);
    const stressMetrics: ViewportMetrics = {
      screenWidth: 1280,
      screenHeight: 720,
      rectLeft: 0,
      rectTop: 0,
      rectWidth: 1280,
      rectHeight: 720,
    };
    const northEdge = worldToClient(stressW * 0.5, 0, stressFit, stressMetrics);
    const southEdge = worldToClient(stressW * 0.5, stressH, stressFit, stressMetrics);
    expect(northEdge.clientY).toBeGreaterThanOrEqual(insets.top);
    expect(southEdge.clientY).toBeLessThanOrEqual(720 - insets.bottom);
  });

  it('provides 8 distinct deterministic co-op player slot colors, smooth cursor idle-fade, and ~1s placement flash decay', () => {
    expect(PLAYER_SLOT_THEMES).toHaveLength(8);
    const hexes = new Set(PLAYER_SLOT_THEMES.map((t) => t.hex));
    expect(hexes.size).toBe(8);
    for (let slot = 1; slot <= 8; slot++) {
      const theme = getPlayerSlotTheme(slot);
      expect(theme.slot).toBe(slot);
      expect(theme.color).toBe(hexColorToNumber(theme.hex));
    }
    expect(getPlayerSlotTheme(9).slot).toBe(1);

    // Teammate cursor holds full alpha, fades smoothly across idle window, then hits 0
    expect(computeTeammateCursorAlpha(0, 3200, 1200)).toBe(1);
    expect(computeTeammateCursorAlpha(3200, 3200, 1200)).toBe(1);
    expect(computeTeammateCursorAlpha(3800, 3200, 1200)).toBeCloseTo(0.5, 5);
    expect(computeTeammateCursorAlpha(4400, 3200, 1200)).toBe(0);

    // Placement flash decays smoothly over ~1s and respects prefers-reduced-motion
    const startEnv = computePlacementFlashEnvelope(0, false, 1000, 4);
    expect(startEnv?.alpha).toBeCloseTo(1, 5);
    expect(startEnv?.expandPx).toBeCloseTo(0.75, 5);
    const midEnv = computePlacementFlashEnvelope(500, false, 1000, 4);
    expect(midEnv?.alpha).toBeCloseTo(0.25, 5);
    expect(midEnv?.expandPx).toBeCloseTo(2.75, 5);
    const reducedEnv = computePlacementFlashEnvelope(500, true, 1000, 4);
    expect(reducedEnv?.expandPx).toBe(1.5);
    expect(computePlacementFlashEnvelope(1000, false, 1000, 4)).toBeNull();
  });

  it('blocks canvas hotkeys behind an open modal dialog and blocks mutating hotkeys in spectator mode', () => {
    const base = {
      repeat: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      canvasFocused: true,
      isEditable: false,
      isInputBlocked: false,
      isReadOnly: false,
      hasBuildingHotkey: false,
    };

    // Open Victory/Defeat <dialog> blocks ALL canvas hotkeys (including Escape, Space, C, 1-8, X, WASD, Arrows, Enter, Delete)
    for (const [code, hasBuildingHotkey] of [
      ['Digit1', true],
      ['KeyX', false],
      ['Space', false],
      ['KeyC', false],
      ['KeyW', false],
      ['ArrowRight', false],
      ['Enter', false],
      ['Delete', false],
      ['Backspace', false],
      ['Escape', false],
    ] as const) {
      expect(
        classifyCanvasKeyDown({
          ...base,
          code,
          hasBuildingHotkey,
          isInputBlocked: true,
        }),
      ).toBe('ignore');
    }

    // Spectator mode blocks build/erase/pause hotkeys while permitting camera pan, Center (C), Arrow reticle & Escape
    expect(
      classifyCanvasKeyDown({
        ...base,
        code: 'Digit1',
        hasBuildingHotkey: true,
        isReadOnly: true,
      }),
    ).toBe('ignore');
    expect(classifyCanvasKeyDown({ ...base, code: 'KeyX', isReadOnly: true })).toBe('ignore');
    expect(classifyCanvasKeyDown({ ...base, code: 'Space', isReadOnly: true })).toBe('ignore');
    expect(classifyCanvasKeyDown({ ...base, code: 'Enter', isReadOnly: true })).toBe('ignore');
    expect(classifyCanvasKeyDown({ ...base, code: 'Delete', isReadOnly: true })).toBe('ignore');
    expect(classifyCanvasKeyDown({ ...base, code: 'Backspace', isReadOnly: true })).toBe('ignore');
    expect(classifyCanvasKeyDown({ ...base, code: 'KeyC', isReadOnly: true })).toBe(
      'center_camera',
    );
    expect(classifyCanvasKeyDown({ ...base, code: 'KeyW', isReadOnly: true })).toBe('pan_key');
    expect(classifyCanvasKeyDown({ ...base, code: 'ArrowRight', isReadOnly: true })).toBe(
      'reticle_step',
    );
    expect(classifyCanvasKeyDown({ ...base, code: 'Escape', isReadOnly: true })).toBe('cancel');

    // Active player mode resolves every hotkey cleanly
    expect(
      classifyCanvasKeyDown({
        ...base,
        code: 'Digit2',
        hasBuildingHotkey: true,
      }),
    ).toBe('select_building');
    expect(classifyCanvasKeyDown({ ...base, code: 'KeyX' })).toBe('select_remove');
    expect(classifyCanvasKeyDown({ ...base, code: 'Space' })).toBe('toggle_pause');
    expect(classifyCanvasKeyDown({ ...base, code: 'Enter' })).toBe('reticle_place_or_remove');
    expect(classifyCanvasKeyDown({ ...base, code: 'Delete' })).toBe('reticle_remove');
    expect(classifyCanvasKeyDown({ ...base, code: 'KeyW', isEditable: true })).toBe('ignore');
    expect(classifyCanvasKeyDown({ ...base, code: 'Escape', isEditable: true })).toBe('ignore');
  });

  it('stages solo paused blueprints with config-aware reserved credits and 0%-burn same-tile cancel', () => {
    const customConfig = {
      ...STANDARD_CONFIG,
      wallBuildCost: 25,
    };

    // Stage Wall at (42, 40) -> reserves config-overridden wallBuildCost (25)
    const step1 = applyLocalPausedBlueprint([], {
      tool: 'place',
      tileX: 42,
      tileY: 40,
      buildingId: BUILDING_WALL,
      playerId: 1,
      plannerName: 'You',
      currentTick: 0,
      canQueueRemove: false,
    });
    expect(step1.changed).toBe(true);
    expect(step1.blueprints).toHaveLength(1);
    expect(computeReservedBlueprintCredits(step1.blueprints, STANDARD_CONFIG)).toBe(
      STANDARD_CONFIG.wallBuildCost,
    );
    expect(computeReservedBlueprintCredits(step1.blueprints, customConfig)).toBe(25);

    // Clicking the same tile with the same building is a no-op
    const stepDup = applyLocalPausedBlueprint(step1.blueprints, {
      tool: 'place',
      tileX: 42,
      tileY: 40,
      buildingId: BUILDING_WALL,
      playerId: 1,
      plannerName: 'You',
      currentTick: 0,
      canQueueRemove: false,
    });
    expect(stepDup.changed).toBe(false);
    expect(stepDup.blueprints).toHaveLength(1);

    // Replacing same tile with Pulse Turret updates blueprint & reserved credits
    const stepReplace = applyLocalPausedBlueprint(step1.blueprints, {
      tool: 'place',
      tileX: 42,
      tileY: 40,
      buildingId: BUILDING_TURRET_PULSE,
      playerId: 1,
      plannerName: 'You',
      currentTick: 0,
      canQueueRemove: false,
    });
    expect(stepReplace.changed).toBe(true);
    expect(stepReplace.blueprints).toHaveLength(1);
    expect(stepReplace.blueprints[0]?.buildingId).toBe(BUILDING_TURRET_PULSE);
    expect(computeReservedBlueprintCredits(stepReplace.blueprints, STANDARD_CONFIG)).toBeGreaterThan(
      STANDARD_CONFIG.wallBuildCost,
    );

    // Right-click / remove on same tile cancels staged build with 0%-burn
    const stepCancel = applyLocalPausedBlueprint(stepReplace.blueprints, {
      tool: 'remove',
      tileX: 42,
      tileY: 40,
      buildingId: BUILDING_WALL,
      playerId: 1,
      plannerName: 'You',
      currentTick: 0,
      canQueueRemove: false,
    });
    expect(stepCancel.changed).toBe(true);
    expect(stepCancel.blueprints).toHaveLength(0);
    expect(computeReservedBlueprintCredits(stepCancel.blueprints, STANDARD_CONFIG)).toBe(0);

    // Removing an empty tile (canQueueRemove=false) is a no-op; removing a real building stages once
    const stepEmptyRemove = applyLocalPausedBlueprint([], {
      tool: 'remove',
      tileX: 45,
      tileY: 40,
      buildingId: BUILDING_WALL,
      playerId: 1,
      plannerName: 'You',
      currentTick: 10,
      canQueueRemove: false,
    });
    expect(stepEmptyRemove.changed).toBe(false);
    expect(stepEmptyRemove.blueprints).toHaveLength(0);

    const stepRealRemove = applyLocalPausedBlueprint([], {
      tool: 'remove',
      tileX: 45,
      tileY: 40,
      buildingId: BUILDING_WALL,
      playerId: 1,
      plannerName: 'You',
      currentTick: 10,
      canQueueRemove: true,
    });
    expect(stepRealRemove.changed).toBe(true);
    expect(stepRealRemove.blueprints).toHaveLength(1);
    expect(stepRealRemove.blueprints[0]?.tool).toBe('remove');
    expect(computeReservedBlueprintCredits(stepRealRemove.blueprints, STANDARD_CONFIG)).toBe(0);

    const stepDupRemove = applyLocalPausedBlueprint(stepRealRemove.blueprints, {
      tool: 'remove',
      tileX: 45,
      tileY: 40,
      buildingId: BUILDING_WALL,
      playerId: 1,
      plannerName: 'You',
      currentTick: 10,
      canQueueRemove: true,
    });
    expect(stepDupRemove.changed).toBe(false);
    expect(stepDupRemove.blueprints).toHaveLength(1);

    // Shared theme & inspect exports remain canonical
    expect(OPENING_PREVIEW_STYLE.chevronCountPerPortal).toBeGreaterThan(0);
    expect(formatShotsPerSec(10)).toBe('2.0/s');
    expect(formatShotsPerSec(4)).toBe('5.0/s');
    expect(formatShotsPerSec(0)).toBe('0.0/s');
  });

  it('defers touch paint until pointerup within 8-10px slop, emits 0 builds on pinch, and supports 1-finger inspect pan', () => {
    expect(TOUCH_TAP_SLOP_PX).toBeGreaterThanOrEqual(8);
    expect(TOUCH_TAP_SLOP_PX).toBeLessThanOrEqual(10);

    // 1. Single-finger tap in place mode defers on down, tolerates < slop jitter, and commits on up
    let st = createInitialTouchGestureState();
    let res = reduceTouchPointerDown(st, {
      pointerId: 1,
      x: 200,
      y: 160,
      tileX: 42,
      tileY: 40,
      activeTouchCount: 1,
      activeTool: 'place',
      readOnly: false,
    });
    st = res.state;
    expect(st.phase).toBe('pending_paint');
    expect(res.effect.kind).toBe('none');

    res = reduceTouchPointerMove(st, {
      pointerId: 1,
      x: 204,
      y: 163, // 5px < TOUCH_TAP_SLOP_PX
      activeTouchCount: 1,
    });
    st = res.state;
    expect(st.movedBeyondSlop).toBe(false);
    expect(res.effect.kind).toBe('none');

    res = reduceTouchPointerEnd(st, {
      pointerId: 1,
      x: 204,
      y: 163,
      tileX: 42,
      tileY: 40,
      activeTouchCountAfterDelete: 0,
      isCancel: false,
      isInputBlocked: false,
      readOnly: false,
    });
    st = res.state;
    expect(st.phase).toBe('idle');
    expect(res.effect).toEqual({
      kind: 'commit_paint',
      tool: 'place',
      tileX: 42,
      tileY: 40,
    });

    // 2. Exceeding tap slop latches movedBeyondSlop so sliding back before up still emits 0 builds
    st = createInitialTouchGestureState();
    st = reduceTouchPointerDown(st, {
      pointerId: 2,
      x: 200,
      y: 160,
      tileX: 42,
      tileY: 40,
      activeTouchCount: 1,
      activeTool: 'place',
      readOnly: false,
    }).state;
    st = reduceTouchPointerMove(st, {
      pointerId: 2,
      x: 216,
      y: 160, // 16px >= slop
      activeTouchCount: 1,
    }).state;
    expect(st.movedBeyondSlop).toBe(true);
    res = reduceTouchPointerEnd(st, {
      pointerId: 2,
      x: 201,
      y: 160,
      tileX: 42,
      tileY: 40,
      activeTouchCountAfterDelete: 0,
      isCancel: false,
      isInputBlocked: false,
      readOnly: false,
    });
    expect(res.effect.kind).toBe('none');
    expect(res.state.phase).toBe('idle');

    // 3. Pinch-grace deferral: finger-1 in place mode + finger-2 arrives -> 0 builds on entry, move, or staggered lift
    st = createInitialTouchGestureState();
    const pinchEffects: string[] = [];
    res = reduceTouchPointerDown(st, {
      pointerId: 10,
      x: 360,
      y: 200,
      tileX: 38,
      tileY: 40,
      activeTouchCount: 1,
      activeTool: 'place',
      readOnly: false,
    });
    st = res.state;
    pinchEffects.push(res.effect.kind);

    res = reduceTouchPointerDown(st, {
      pointerId: 11,
      x: 460,
      y: 200,
      tileX: 44,
      tileY: 40,
      activeTouchCount: 2,
      activeTool: 'place',
      readOnly: false,
    });
    st = res.state;
    pinchEffects.push(res.effect.kind);

    res = reduceTouchPointerMove(st, {
      pointerId: 11,
      x: 500,
      y: 200,
      activeTouchCount: 2,
    });
    st = res.state;
    pinchEffects.push(res.effect.kind);

    // Lift finger 2 first, then finger 1
    res = reduceTouchPointerEnd(st, {
      pointerId: 11,
      x: 500,
      y: 200,
      tileX: 45,
      tileY: 40,
      activeTouchCountAfterDelete: 1,
      isCancel: false,
      isInputBlocked: false,
      readOnly: false,
    });
    st = res.state;
    pinchEffects.push(res.effect.kind);

    res = reduceTouchPointerEnd(st, {
      pointerId: 10,
      x: 360,
      y: 200,
      tileX: 38,
      tileY: 40,
      activeTouchCountAfterDelete: 0,
      isCancel: false,
      isInputBlocked: false,
      readOnly: false,
    });
    st = res.state;
    pinchEffects.push(res.effect.kind);

    expect(pinchEffects).toEqual(['none', 'enter_pinch', 'pinch_move', 'none', 'none']);
    expect(st.phase).toBe('idle');

    // 4. pointercancel and blocked modal state never commit pending paint
    st = reduceTouchPointerDown(createInitialTouchGestureState(), {
      pointerId: 12,
      x: 200,
      y: 160,
      tileX: 42,
      tileY: 40,
      activeTouchCount: 1,
      activeTool: 'remove',
      readOnly: false,
    }).state;
    expect(
      reduceTouchPointerEnd(st, {
        pointerId: 12,
        x: 200,
        y: 160,
        tileX: 42,
        tileY: 40,
        activeTouchCountAfterDelete: 0,
        isCancel: true,
        isInputBlocked: false,
        readOnly: false,
      }).effect.kind,
    ).toBe('none');
    expect(
      reduceTouchPointerEnd(st, {
        pointerId: 12,
        x: 200,
        y: 160,
        tileX: 42,
        tileY: 40,
        activeTouchCountAfterDelete: 0,
        isCancel: false,
        isInputBlocked: true,
        readOnly: false,
      }).effect.kind,
    ).toBe('none');

    // 5. Inspect mode distinguishes tap-to-inspect (< 10px) from 1-finger drag-to-pan (>= 10px)
    st = reduceTouchPointerDown(createInitialTouchGestureState(), {
      pointerId: 20,
      x: 420,
      y: 195,
      tileX: 40,
      tileY: 40,
      activeTouchCount: 1,
      activeTool: 'inspect',
      readOnly: false,
    }).state;
    expect(st.phase).toBe('pending_inspect');
    res = reduceTouchPointerEnd(st, {
      pointerId: 20,
      x: 424,
      y: 197,
      tileX: 40,
      tileY: 40,
      activeTouchCountAfterDelete: 0,
      isCancel: false,
      isInputBlocked: false,
      readOnly: false,
    });
    expect(res.effect).toEqual({ kind: 'commit_inspect', tileX: 40, tileY: 40 });

    st = reduceTouchPointerDown(createInitialTouchGestureState(), {
      pointerId: 21,
      x: 420,
      y: 195,
      tileX: 40,
      tileY: 40,
      activeTouchCount: 1,
      activeTool: 'inspect',
      readOnly: false,
    }).state;
    res = reduceTouchPointerMove(st, {
      pointerId: 21,
      x: 425,
      y: 195, // 5px < slop
      activeTouchCount: 1,
    });
    st = res.state;
    expect(st.phase).toBe('pending_inspect');
    expect(res.effect.kind).toBe('none');

    res = reduceTouchPointerMove(st, {
      pointerId: 21,
      x: 455,
      y: 215, // >= slop -> starts 1-finger camera pan
      activeTouchCount: 1,
    });
    st = res.state;
    expect(st.phase).toBe('inspect_pan');
    expect(res.effect).toEqual({ kind: 'pan_delta', dx: 35, dy: 20 });

    res = reduceTouchPointerMove(st, {
      pointerId: 21,
      x: 485,
      y: 225,
      activeTouchCount: 1,
    });
    st = res.state;
    expect(res.effect).toEqual({ kind: 'pan_delta', dx: 30, dy: 10 });

    res = reduceTouchPointerEnd(st, {
      pointerId: 21,
      x: 485,
      y: 225,
      tileX: 44,
      tileY: 42,
      activeTouchCountAfterDelete: 0,
      isCancel: false,
      isInputBlocked: false,
      readOnly: false,
    });
    expect(res.effect.kind).toBe('none');
    expect(res.state.phase).toBe('idle');

    // 6. Spectator (readOnly) touch uses inspect/pan even if activeTool is 'place'
    st = reduceTouchPointerDown(createInitialTouchGestureState(), {
      pointerId: 30,
      x: 300,
      y: 180,
      tileX: 39,
      tileY: 39,
      activeTouchCount: 1,
      activeTool: 'place',
      readOnly: true,
    }).state;
    expect(st.phase).toBe('pending_inspect');

    // Touch pointerleave preserves pinned inspection card in inspect/spectator mode, while mouse clears it
    expect(shouldClearHoverOnPointerLeave('touch', 'inspect', false, false, false)).toBe(false);
    expect(shouldClearHoverOnPointerLeave('touch', 'place', true, false, false)).toBe(false);
    expect(shouldClearHoverOnPointerLeave('touch', 'place', false, false, false)).toBe(true);
    expect(shouldClearHoverOnPointerLeave('mouse', 'inspect', false, false, false)).toBe(true);
    expect(shouldClearHoverOnPointerLeave('mouse', 'place', false, true, false)).toBe(false);
    expect(shouldClearHoverOnPointerLeave('mouse', 'place', false, false, true)).toBe(false);

    // 7. Landscape phone 844x390 frames all 4 portals inside compact HUD-safe rect
    const phoneCam = computeSafeFitCamera(
      80 * TILE_PX,
      80 * TILE_PX,
      844,
      390,
      { top: 52, right: 0, bottom: 84, left: 0 },
      CAMERA_THEME.fitZoomMargin,
      CAMERA_THEME.minZoom,
      CAMERA_THEME.fitZoomMax,
    );
    expect(phoneCam.zoom).toBeGreaterThanOrEqual(CAMERA_THEME.minZoom);
    const phoneMetrics: ViewportMetrics = {
      screenWidth: 844,
      screenHeight: 390,
      rectLeft: 0,
      rectTop: 0,
      rectWidth: 844,
      rectHeight: 390,
    };
    for (const [wx, wy] of [
      [40.5 * TILE_PX, 4.5 * TILE_PX],
      [75.5 * TILE_PX, 40.5 * TILE_PX],
      [40.5 * TILE_PX, 75.5 * TILE_PX],
      [4.5 * TILE_PX, 40.5 * TILE_PX],
    ] as const) {
      const pt = worldToClient(wx, wy, phoneCam, phoneMetrics);
      expect(pt.clientY).toBeGreaterThan(52);
      expect(pt.clientY).toBeLessThan(390 - 84);
    }
  });

  it('unifies building tile and ghost geometry via BUILDING_SHAPE_RECTS, uses named portal masks, and themes keyboard reticle color', () => {
    // Every building shape has rects with outer border skipped on ghosts; turret_mortar preserves inner (4,4,8,8) pit & (6,6,4,4) core
    const mortarRects = BUILDING_SHAPE_RECTS.turret_mortar;
    expect(mortarRects[0]).toEqual({
      x: 0,
      y: 0,
      w: TILE_PX,
      h: TILE_PX,
      role: 'border',
      ghost: false,
    });
    expect(mortarRects).toContainEqual({
      x: 4,
      y: 4,
      w: 8,
      h: 8,
      role: 'border',
      ghost: true,
    });
    expect(mortarRects).toContainEqual({
      x: 6,
      y: 6,
      w: 4,
      h: 4,
      role: 'core',
      ghost: true,
    });

    // Every non-empty shape keeps its first outer border excluded from ghosts
    for (const [shape, rects] of Object.entries(BUILDING_SHAPE_RECTS)) {
      if (shape === 'none') {
        expect(rects).toHaveLength(0);
      } else {
        expect(rects[0]?.role).toBe('border');
        expect(rects[0]?.ghost).toBe(false);
        expect(rects.some((r) => r.ghost)).toBe(true);
      }
    }

    // Fallback portal front mask maps cardinal positions to PORTAL_FRONT_MASK_* constants
    const emptyMask = new Uint8Array(0);
    expect(resolvePortalFrontMask(emptyMask, 0, 40, 4, 80, 80)).toBe(PORTAL_FRONT_MASK_NORTH);
    expect(resolvePortalFrontMask(emptyMask, 1, 75, 40, 80, 80)).toBe(PORTAL_FRONT_MASK_EAST);
    expect(resolvePortalFrontMask(emptyMask, 2, 40, 75, 80, 80)).toBe(PORTAL_FRONT_MASK_SOUTH);
    expect(resolvePortalFrontMask(emptyMask, 3, 4, 40, 80, 80)).toBe(PORTAL_FRONT_MASK_WEST);

    // Keyboard reticle color is centralized in CURSOR_THEME
    expect(CURSOR_THEME.keyboardReticleColor).toBe(0xf8fafc);
  });

  it('draws power links only for the hovered focusCell and stays empty when idle or disconnected', () => {
    const g = new Graphics();
    const width = 20;
    const core = 10 * width + 10;
    const pylon = 10 * width + 14;
    const turret = 10 * width + 18;
    const unconnected = 2 * width + 2;
    const links = new Int32Array([core, pylon, pylon, turret]);

    // Idle (focusCell = -1) draws nothing
    expect(drawPowerLinksGraphics(g, width, links, -1)).toBe(false);
    expect(g.bounds.isPositive).toBe(false);

    // Unconnected cell draws nothing
    expect(drawPowerLinksGraphics(g, width, links, unconnected)).toBe(false);
    expect(g.bounds.isPositive).toBe(false);

    // Hovering a leaf turret draws only its direct pylon -> turret span (4 tiles wide)
    expect(drawPowerLinksGraphics(g, width, links, turret)).toBe(true);
    const turretSpanPx = g.bounds.maxX - g.bounds.minX;
    expect(turretSpanPx).toBeGreaterThan(3 * TILE_PX);
    expect(turretSpanPx).toBeLessThan(5 * TILE_PX);

    // Hovering a relay pylon draws both inbound and outbound spans (8 tiles wide)
    expect(drawPowerLinksGraphics(g, width, links, pylon)).toBe(true);
    const pylonSpanPx = g.bounds.maxX - g.bounds.minX;
    expect(pylonSpanPx).toBeGreaterThan(7 * TILE_PX);
    expect(pylonSpanPx).toBeLessThan(9 * TILE_PX);

    // Clearing back to idle empties geometry again
    expect(drawPowerLinksGraphics(g, width, links, -1)).toBe(false);
    expect(g.bounds.isPositive).toBe(false);

    g.destroy();
  });

  it('recovers immediately from lostpointercapture without stranding zombie touch IDs', () => {
    const session = new TouchPointerSession();
    expect(session.onPointerDown(41, 200, 160, 'suppress_on_slop')).toEqual({ kind: 'none' });
    expect(session.activeCount).toBe(1);

    // Capture eviction cancels pointer 41 cleanly instead of leaving it active
    expect(session.onLostPointerCapture(41)).toEqual({ kind: 'none' });
    expect(session.activeCount).toBe(0);
    expect(session.gestureState.phase).toBe('idle');

    // Subsequent single-finger tap commits cleanly
    expect(session.onPointerDown(42, 220, 180, 'suppress_on_slop')).toEqual({ kind: 'none' });
    expect(session.onPointerEnd(42, 222, 181)).toEqual({
      kind: 'tap_commit',
      startX: 220,
      startY: 180,
      endX: 222,
      endY: 181,
    });
  });
});
