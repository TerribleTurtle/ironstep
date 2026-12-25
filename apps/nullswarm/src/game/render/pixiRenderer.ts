import {
  Application,
  BitmapFont,
  BitmapText,
  CanvasSource,
  Container,
  Graphics,
  Texture,
  TextureSource,
  TilingSprite,
} from 'pixi.js';
import {
  VisualErrorSmoother,
  createViewportLifecycle,
  lerpQ10ToFloat,
} from '@terribleturtles/ironstep/runtime';
import type { ViewportLifecycleHandle } from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE, UNIT_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import type {
  RenderFrame,
  RendererModule,
} from '@terribleturtles/ironstep/sim';
import {
  CORRIDOR_HALF_SPAN_TILES,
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
  STAGE_CHUNK_TILES,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
} from '../sim/config.ts';
import type {
  NullSwarmHudTelemetry,
  NullSwarmWorldDelta,
  ResolvedStageLayoutId,
} from '../sim/config.ts';
import { getStageChunkPillar } from '../sim/stage.ts';
import {
  createNeonAtlasTextures,
  createPreallocatedParticlePool,
  createProceduralFloorTileCanvas,
  createProceduralNeonAtlasCanvas,
} from './atlas.ts';
import type { PooledParticleLayer } from './atlas.ts';
import { NullSwarmFxOverlay } from './fxOverlay.ts';
import {
  ATLAS_SLOT,
  CAMERA_FOLLOW_RATE,
  CAMERA_ZOOM,
  DEEP_SPACE_VAULT_THEME,
  FX_RENDER_CONFIG,
  JUICE_THEME,
  MAX_RENDER_DPR,
  NEON_ATLAS_THEME,
  NON_BOSS_ENEMY_KINDS,
  OFF_SCREEN_COORD,
  TILE_PX,
  applyThemePackCssVars,
  computeResponsiveCameraZoom,
} from './theme.ts';
import type { NullSwarmThemePack } from './theme.ts';

const PARTICLE_WORLD_ORIGIN = -200_000 as const;
const PARTICLE_WORLD_SPAN = 400_000 as const;
const DMG_FONT_NAME = 'NullSwarmDmgFont' as const;
const UNIT_BYTE_STRIDE = UNIT_STRIDE_I32 * Int32Array.BYTES_PER_ELEMENT;
let dmgFontInstalled = false;

/** Clamp `activeUnits` to the number of complete `UNIT_STRIDE_I32` records inside `unitBuf`. */
export function computeSafeRenderUnitCount(
  activeUnits: number,
  unitBufByteLength: number,
): number {
  if (!Number.isFinite(activeUnits) || activeUnits <= 0 || unitBufByteLength < UNIT_BYTE_STRIDE) {
    return 0;
  }
  const maxUnitsInBuf = Math.floor(unitBufByteLength / UNIT_BYTE_STRIDE);
  return Math.min(Math.trunc(activeUnits), maxUnitsInBuf);
}

function readPrefersReducedMotion(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function readPersistedShakeEnabled(): boolean {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
      const val = window.localStorage.getItem(JUICE_THEME.shakeStorageKey);
      if (val === '0') return false;
      if (val === '1') return true;
    }
  } catch {
    // Ignore storage access errors in sandboxed iframes
  }
  return true;
}

function writePersistedShakeEnabled(enabled: boolean): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
      window.localStorage.setItem(JUICE_THEME.shakeStorageKey, enabled ? '1' : '0');
    }
  } catch {
    // Ignore storage access errors
  }
}

function parkUnusedParticles(layer: PooledParticleLayer, usedCount: number): void {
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

export class PixiNullSwarmRenderer
  implements RendererModule<NullSwarmWorldDelta, NullSwarmHudTelemetry>
{
  private readonly hostEl: HTMLElement;
  private readonly app: Application;
  private readonly initPromise: Promise<void>;
  private readonly fxOverlayController = new NullSwarmFxOverlay();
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
  private readonly telegraphMarkerCoords = new Float32Array(DEFAULT_MAX_ENEMIES * 2);
  private readonly hitFlashCoords = new Float32Array(DEFAULT_MAX_ENEMIES * 3);
  private readonly eliteCoords = new Float32Array(128 * 2);
  private readonly projTrailCoords = new Float32Array(DEFAULT_MAX_PROJECTILES * 5);
  private readonly pillarRectScratch = new Int32Array(4);

  private themePack: NullSwarmThemePack = DEEP_SPACE_VAULT_THEME;
  private viewportLifecycle: ViewportLifecycleHandle | null = null;
  private activeCameraZoom: number = CAMERA_ZOOM;
  private lastZoomScreenW = 0;
  private lastZoomScreenH = 0;
  private reducedMotionQuery: MediaQueryList | null = null;
  private reducedMotionListener: ((ev: MediaQueryListEvent) => void) | null = null;
  private prefersReducedMotion = false;
  private ready = false;
  private disposed = false;
  private appDestroyed = false;
  private backendLabel = 'INIT';

  private floorSprite: TilingSprite | null = null;
  private floorTexture: Texture | null = null;
  private worldContainer: Container | null = null;
  private stageGraphics: Graphics | null = null;
  private atlasSource: TextureSource | null = null;
  private atlasTextures: readonly Texture[] = [];
  private enemyLayers: readonly PooledParticleLayer[] = [];
  private projectileLayers: readonly PooledParticleLayer[] = [];
  private pickupLayers: readonly PooledParticleLayer[] = [];
  private bladeLayer: PooledParticleLayer | null = null;
  private runnerOverlay: Graphics | null = null;
  private fxGraphics: Graphics | null = null;
  private dmgTextPool: readonly BitmapText[] = [];
  private screenOverlay: Graphics | null = null;

  private readonly enemyCounts = new Int32Array(NON_BOSS_ENEMY_KINDS.length);
  private readonly projectileCounts = new Int32Array(PROJ_KIND_COUNT);
  private readonly pickupCounts = new Int32Array(PICKUP_KIND_COUNT);

  private stageSeed = 0;
  private stageLayout: ResolvedStageLayoutId = STAGE_LAYOUT_CORRIDOR_H;
  private corridorHalfSpanTiles: number = CORRIDOR_HALF_SPAN_TILES;
  private lastStageDrawChunkX = Number.NaN;
  private lastStageDrawChunkY = Number.NaN;
  private stageDirty = true;

  private cameraFocusSlot = 1;
  private smoothCamX = 0;
  private smoothCamY = 0;
  private hasCameraInit = false;
  private lastRenderMs = 0;

  public constructor(hostEl: HTMLElement, themePack: NullSwarmThemePack = DEEP_SPACE_VAULT_THEME) {
    this.hostEl = hostEl;
    this.themePack = themePack;
    this.app = new Application();
    this.fxOverlayController.setShakeEnabled(readPersistedShakeEnabled());
    this.prefersReducedMotion = readPrefersReducedMotion();
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotionQuery = mq;
      this.prefersReducedMotion = mq.matches;
      this.reducedMotionListener = (ev: MediaQueryListEvent): void => {
        this.prefersReducedMotion = ev.matches;
      };
      mq.addEventListener('change', this.reducedMotionListener);
    }
    this.initPromise = this.setup();
  }

  public getThemePack(): NullSwarmThemePack {
    return this.themePack;
  }

  /** Swap the active visual ThemePack (floor texture, walls/pillars, palette, and HUD CSS vars). */
  public setThemePack(pack: NullSwarmThemePack): void {
    this.themePack = pack;
    this.stageDirty = true;
    const shell = this.hostEl.parentElement;
    if (shell !== null) {
      applyThemePackCssVars(pack, shell);
    }
    if (!this.ready || this.disposed) return;
    this.app.renderer.background.color = pack.palette.bgHex;
    if (this.floorSprite !== null) {
      const prevTex = this.floorTexture;
      const floorCanvas = createProceduralFloorTileCanvas(pack);
      const nextTex = new Texture({ source: new CanvasSource({ resource: floorCanvas }) });
      this.floorSprite.texture = nextTex;
      this.floorTexture = nextTex;
      prevTex?.destroy(true);
    }
  }

  public setFocusSlot(slot: number): void {
    this.cameraFocusSlot = slot >= 1 && slot <= 4 ? slot : 1;
  }

  /** Flag the next render frame to exponentially smooth remote runner rollback snaps. */
  public markRollbackCorrection(): void {
    this.pendingRollbackSmooth = true;
  }

  public isShakeEnabled(): boolean {
    return this.fxOverlayController.isShakeEnabled();
  }

  public setShakeEnabled(enabled: boolean): void {
    this.fxOverlayController.setShakeEnabled(enabled);
    writePersistedShakeEnabled(enabled);
  }

  public toggleShake(): boolean {
    const next = !this.isShakeEnabled();
    this.setShakeEnabled(next);
    return next;
  }

  public getBackendLabel(): string {
    return this.backendLabel;
  }

  public getActiveCameraZoom(): number {
    return this.activeCameraZoom;
  }

  public resetVisualEffects(): void {
    this.fxOverlayController.reset(this.fxGraphics, this.screenOverlay);
    this.remoteRunnerSmoother.clear();
    this.hasLastRenderedRunner.fill(0);
    this.pendingRollbackSmooth = false;
    this.hasCameraInit = false;
    this.stageDirty = true;
    for (const txt of this.dmgTextPool) {
      txt.visible = false;
    }
  }

  public async whenReady(): Promise<void> {
    await this.initPromise;
  }

  private async setup(): Promise<void> {
    const rawDpr =
      typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
        ? window.devicePixelRatio
        : 1;
    const clampedDpr = Math.max(1, Math.min(MAX_RENDER_DPR, rawDpr));

    await this.app.init({
      preference: 'webgpu',
      background: this.themePack.palette.bgHex,
      antialias: true,
      autoDensity: true,
      resolution: clampedDpr,
      resizeTo: this.hostEl,
      autoStart: false,
      eventFeatures: {
        move: false,
        globalMove: false,
        click: false,
        wheel: false,
      },
    });

    if (this.disposed) {
      this.destroyApp();
      return;
    }

    const rType = this.app.renderer.type;
    this.backendLabel =
      rType === 2 ? 'WebGPU' : rType === 1 ? 'WebGL2' : 'Canvas';

    this.app.stage.eventMode = 'none';
    this.app.stage.interactiveChildren = false;

    const shell = this.hostEl.parentElement;
    if (shell !== null) {
      applyThemePackCssVars(this.themePack, shell);
    }

    const canvas = this.app.canvas;
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'application');
    canvas.setAttribute('aria-label', 'Null Swarm arena canvas');
    canvas.style.touchAction = 'none';
    canvas.style.userSelect = 'none';
    this.hostEl.setAttribute('data-backend', this.backendLabel);
    this.hostEl.appendChild(canvas);

    this.viewportLifecycle = createViewportLifecycle({
      element: this.hostEl,
      onResize: () => {
        this.handleViewportResize();
      },
      onOrientationSettle: () => {
        this.handleViewportResize();
      },
    });

    // Infinite scrolling metallic deck-plate floor (screen-space TilingSprite)
    const initialZoom = computeResponsiveCameraZoom(
      this.app.screen.width,
      this.app.screen.height,
    );
    this.activeCameraZoom = initialZoom;
    this.lastZoomScreenW = this.app.screen.width;
    this.lastZoomScreenH = this.app.screen.height;

    const floorCanvas = createProceduralFloorTileCanvas(this.themePack);
    const floorTex = new Texture({ source: new CanvasSource({ resource: floorCanvas }) });
    this.floorTexture = floorTex;
    const floorSprite = new TilingSprite({
      texture: floorTex,
      width: Math.max(1, this.app.screen.width),
      height: Math.max(1, this.app.screen.height),
    });
    floorSprite.tileScale.set(initialZoom);
    floorSprite.eventMode = 'none';
    this.app.stage.addChild(floorSprite);
    this.floorSprite = floorSprite;

    const world = new Container();
    world.eventMode = 'none';
    world.interactiveChildren = false;
    world.scale.set(initialZoom);
    this.app.stage.addChild(world);
    this.worldContainer = world;

    // Chunk-cached corridor walls & seeded pillars (redrawn only on chunk entry or stage change)
    const stageGraphics = new Graphics();
    world.addChild(stageGraphics);
    this.stageGraphics = stageGraphics;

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
      { slot: ATLAS_SLOT.enemyDasher, scale: NEON_ATLAS_THEME.dasherParticleScale },
      { slot: ATLAS_SLOT.enemyLeech, scale: NEON_ATLAS_THEME.leechParticleScale },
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
      { slot: ATLAS_SLOT.projSeeker, scale: NEON_ATLAS_THEME.projParticleScale * 1.08 },
      { slot: ATLAS_SLOT.projEnemyBolt, scale: NEON_ATLAS_THEME.enemyBoltParticleScale },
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

    const runnerOverlay = new Graphics();
    world.addChild(runnerOverlay);
    this.runnerOverlay = runnerOverlay;

    const fxGraphics = new Graphics();
    world.addChild(fxGraphics);
    this.fxGraphics = fxGraphics;

    // Pre-allocated BitmapText pool for crisp VS floating damage numbers (0 per-frame allocs)
    if (!dmgFontInstalled) {
      BitmapFont.install({
        name: DMG_FONT_NAME,
        style: {
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          fontSize: 15,
          fontWeight: 'bold',
          fill: 0xffffff,
          stroke: { color: 0x090a0f, width: 3 },
        },
        chars: [['0', '9'], '!', '+', '-'],
      });
      dmgFontInstalled = true;
    }
    const dmgPool: BitmapText[] = [];
    for (let i = 0; i < FX_RENDER_CONFIG.maxDamageNumbers; i++) {
      const txt = new BitmapText({
        text: '0',
        style: { fontFamily: DMG_FONT_NAME, fontSize: 14 },
      });
      txt.anchor.set(0.5);
      txt.visible = false;
      txt.eventMode = 'none';
      world.addChild(txt);
      dmgPool.push(txt);
    }
    this.dmgTextPool = dmgPool;

    // Screen-space overlay (danger vignette + System Rollback scanlines) unaffected by world shake
    const screenOverlay = new Graphics();
    this.app.stage.addChild(screenOverlay);
    this.screenOverlay = screenOverlay;

    this.ready = true;
    this.app.render();
  }

  /** Redraw visible corridor/shaft walls and seeded architectural pillars strictly on chunk change. */
  private redrawStageGeometry(camX: number, camY: number): void {
    const g = this.stageGraphics;
    if (g === null) return;

    const chunkPx = STAGE_CHUNK_TILES * TILE_PX;
    const chunkX = Math.floor(camX / chunkPx);
    const chunkY = Math.floor(camY / chunkPx);
    if (
      !this.stageDirty &&
      chunkX === this.lastStageDrawChunkX &&
      chunkY === this.lastStageDrawChunkY
    ) {
      return;
    }

    this.lastStageDrawChunkX = chunkX;
    this.lastStageDrawChunkY = chunkY;
    this.stageDirty = false;
    g.clear();

    const pal = this.themePack.palette;
    const scaleToPx = TILE_PX / Q10_SCALE;
    const halfSpanPx = this.corridorHalfSpanTiles * TILE_PX;
    const spanChunks = 3;
    const wallExtent = (spanChunks + 2) * chunkPx;

    // Solid corridor / shaft architectural walls with amber hazard trim
    if (this.stageLayout === STAGE_LAYOUT_CORRIDOR_H) {
      const minX = chunkX * chunkPx - wallExtent;
      const width = wallExtent * 2 + chunkPx;
      const wallThick = 420;
      g.rect(minX, -halfSpanPx - wallThick, width, wallThick).fill(pal.wallFillHex);
      g.rect(minX, halfSpanPx, width, wallThick).fill(pal.wallFillHex);
      g.rect(minX, -halfSpanPx - 6, width, 6).fill(pal.wallTrimHex);
      g.rect(minX, halfSpanPx, width, 6).fill(pal.wallTrimHex);
      g.moveTo(minX, -halfSpanPx).lineTo(minX + width, -halfSpanPx).stroke({
        width: 2.5,
        color: pal.wallHazardHex,
        alpha: 0.85,
      });
      g.moveTo(minX, halfSpanPx).lineTo(minX + width, halfSpanPx).stroke({
        width: 2.5,
        color: pal.wallHazardHex,
        alpha: 0.85,
      });
    } else if (this.stageLayout === STAGE_LAYOUT_CORRIDOR_V) {
      const minY = chunkY * chunkPx - wallExtent;
      const height = wallExtent * 2 + chunkPx;
      const wallThick = 420;
      g.rect(-halfSpanPx - wallThick, minY, wallThick, height).fill(pal.wallFillHex);
      g.rect(halfSpanPx, minY, wallThick, height).fill(pal.wallFillHex);
      g.rect(-halfSpanPx - 6, minY, 6, height).fill(pal.wallTrimHex);
      g.rect(halfSpanPx, minY, 6, height).fill(pal.wallTrimHex);
      g.moveTo(-halfSpanPx, minY).lineTo(-halfSpanPx, minY + height).stroke({
        width: 2.5,
        color: pal.wallHazardHex,
        alpha: 0.85,
      });
      g.moveTo(halfSpanPx, minY).lineTo(halfSpanPx, minY + height).stroke({
        width: 2.5,
        color: pal.wallHazardHex,
        alpha: 0.85,
      });
    }

    // Seeded architectural cover pillars (exact physics AABB match via stage.ts!)
    for (let dy = -spanChunks; dy <= spanChunks; dy++) {
      for (let dx = -spanChunks; dx <= spanChunks; dx++) {
        if (
          !getStageChunkPillar(
            this.stageSeed,
            this.stageLayout,
            chunkX + dx,
            chunkY + dy,
            this.pillarRectScratch,
            0,
          )
        ) {
          continue;
        }
        const x0 = (this.pillarRectScratch[0] ?? 0) * scaleToPx;
        const y0 = (this.pillarRectScratch[1] ?? 0) * scaleToPx;
        const x1 = (this.pillarRectScratch[2] ?? 0) * scaleToPx;
        const y1 = (this.pillarRectScratch[3] ?? 0) * scaleToPx;
        const pw = x1 - x0;
        const ph = y1 - y0;
        // Ground contact shadow
        g.rect(x0 + 4, y0 + 5, pw, ph).fill({ color: 0x000000, alpha: 0.42 });
        // Solid structural monolith + beveled top cap
        g.rect(x0, y0, pw, ph)
          .fill(pal.pillarFillHex)
          .stroke({ width: 2.2, color: pal.pillarBorderHex, alpha: 0.92 });
        g.rect(x0 + 6, y0 + 6, Math.max(4, pw - 12), Math.max(4, ph - 12)).stroke({
          width: 1.2,
          color: pal.wallHazardHex,
          alpha: 0.35,
        });
      }
    }
  }

  public render(
    frame: RenderFrame<NullSwarmWorldDelta, NullSwarmHudTelemetry>,
    alpha: number,
  ): void {
    if (!this.ready || this.disposed) {
      return;
    }
    const world = this.worldContainer;
    const runnerOverlay = this.runnerOverlay;
    const fxGraphics = this.fxGraphics;
    const screenOverlay = this.screenOverlay;
    if (
      world === null ||
      runnerOverlay === null ||
      fxGraphics === null ||
      screenOverlay === null
    ) {
      return;
    }

    const delta = frame.meta.worldDelta;
    if (delta !== null && delta !== undefined) {
      if (
        delta.seed !== this.stageSeed ||
        delta.stageLayout !== this.stageLayout ||
        delta.corridorHalfSpanTiles !== this.corridorHalfSpanTiles
      ) {
        this.stageSeed = delta.seed;
        this.stageLayout = delta.stageLayout;
        this.corridorHalfSpanTiles = delta.corridorHalfSpanTiles;
        this.stageDirty = true;
      }
    }

    const nowMs =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dtSec =
      this.lastRenderMs > 0
        ? Math.max(0, Math.min(0.1, (nowMs - this.lastRenderMs) * 0.001))
        : 0.016;
    this.lastRenderMs = nowMs;
    this.remoteRunnerSmoother.decay(dtSec * 1000);
    const shouldRecordRollbackSmooth = this.pendingRollbackSmooth;
    this.pendingRollbackSmooth = false;
    const prefersReducedMotion = this.prefersReducedMotion;
    const pal = this.themePack.palette;

    const clampedAlpha = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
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

    let targetCamX = this.smoothCamX;
    let targetCamY = this.smoothCamY;
    let foundFocus = false;

    runnerOverlay.clear();

    // Draw visible Time-Anchor ghosts + dotted tether lines BEFORE runners so hero stays crisp on top
    if (hud !== undefined && hud.rebootCharges > 0) {
      for (let p = 0; p < hud.runners.length; p++) {
        const rHud = hud.runners[p];
        if (rHud === undefined || rHud.anchorX === null || rHud.anchorY === null) continue;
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
          if (subKind !== this.cameraFocusSlot) {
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

        if (!foundFocus || subKind === this.cameraFocusSlot) {
          targetCamX = renderX;
          targetCamY = renderY;
          if (subKind === this.cameraFocusSlot) {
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
        if (hud !== undefined && subKind === this.cameraFocusSlot && hud.rebootCharges > 0) {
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
                xPx - r * 0.45, yPx - r,
                xPx + r * 0.45, yPx - r,
                xPx + r, yPx - r * 0.45,
                xPx + r, yPx + r * 0.45,
                xPx + r * 0.45, yPx + r,
                xPx - r * 0.45, yPx + r,
                xPx - r, yPx + r * 0.45,
                xPx - r, yPx - r * 0.45,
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

    // Smooth exponential camera follow (snaps cleanly on first frame or Reboot warp > 160px)
    const camJumpDist = Math.hypot(
      targetCamX - this.smoothCamX,
      targetCamY - this.smoothCamY,
    );
    if (!this.hasCameraInit || camJumpDist > 160 || prefersReducedMotion) {
      this.smoothCamX = targetCamX;
      this.smoothCamY = targetCamY;
      this.hasCameraInit = true;
    } else {
      const followAlpha = 1 - Math.exp(-CAMERA_FOLLOW_RATE * dtSec);
      this.smoothCamX += (targetCamX - this.smoothCamX) * followAlpha;
      this.smoothCamY += (targetCamY - this.smoothCamY) * followAlpha;
    }

    // Update scrolling walls & seeded pillars only when crossing a 16-tile chunk boundary
    this.redrawStageGeometry(this.smoothCamX, this.smoothCamY);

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

    // Ingest tick FX once per unique tick, decay trauma, render FX + floating damage numbers
    this.fxOverlayController.syncTickAndIngest(
      frame.meta.tick,
      frame.meta.fxEvents,
      nowMs,
      prefersReducedMotion,
    );
    this.fxOverlayController.decayTrauma(nowMs);
    this.fxOverlayController.renderFx(
      fxGraphics,
      nowMs,
      this.slowMarkerCoords,
      slowMarkerCount,
      this.telegraphMarkerCoords,
      telegraphMarkerCount,
      this.hitFlashCoords,
      hitFlashCount,
      this.eliteCoords,
      eliteCount,
      this.projTrailCoords,
      projTrailCount,
    );
    this.fxOverlayController.syncDamageNumberTexts(this.dmgTextPool, nowMs);

    const screenW = this.app.screen.width;
    const screenH = this.app.screen.height;
    this.syncCameraZoomForScreen(screenW, screenH);
    const activeZoom = this.activeCameraZoom;
    const shake = this.fxOverlayController.computeShakeOffset(
      nowMs,
      prefersReducedMotion,
    );

    const worldX = screenW / 2 - this.smoothCamX * activeZoom + shake.dx;
    const worldY = screenH / 2 - this.smoothCamY * activeZoom + shake.dy;
    world.position.set(worldX, worldY);

    if (this.floorSprite !== null) {
      if (
        this.floorSprite.width !== screenW ||
        this.floorSprite.height !== screenH
      ) {
        this.floorSprite.width = screenW;
        this.floorSprite.height = screenH;
      }
      this.floorSprite.tilePosition.set(worldX, worldY);
    }

    this.fxOverlayController.renderScreenOverlay(
      screenOverlay,
      nowMs,
      screenW,
      screenH,
      prefersReducedMotion,
    );

    this.app.render();
  }

  private handleViewportResize(): void {
    if (this.disposed) return;
    this.app.resize();
    this.syncCameraZoomForScreen(this.app.screen.width, this.app.screen.height);
    this.stageDirty = true;
  }

  private syncCameraZoomForScreen(screenW: number, screenH: number): void {
    if (screenW === this.lastZoomScreenW && screenH === this.lastZoomScreenH) {
      return;
    }
    this.lastZoomScreenW = screenW;
    this.lastZoomScreenH = screenH;
    const nextZoom = computeResponsiveCameraZoom(screenW, screenH);
    if (nextZoom !== this.activeCameraZoom) {
      this.activeCameraZoom = nextZoom;
      this.worldContainer?.scale.set(nextZoom);
      this.floorSprite?.tileScale.set(nextZoom);
    }
  }

  private detachReducedMotionListener(): void {
    if (this.reducedMotionQuery !== null && this.reducedMotionListener !== null) {
      this.reducedMotionQuery.removeEventListener('change', this.reducedMotionListener);
      this.reducedMotionQuery = null;
      this.reducedMotionListener = null;
    }
  }

  private destroyApp(): void {
    if (this.appDestroyed) return;
    this.appDestroyed = true;
    this.viewportLifecycle?.dispose();
    this.viewportLifecycle = null;
    this.detachReducedMotionListener();
    this.floorTexture?.destroy(true);
    this.floorTexture = null;
    for (const tex of this.atlasTextures) {
      tex.destroy(false);
    }
    this.atlasTextures = [];
    this.atlasSource?.destroy();
    this.atlasSource = null;
    this.dmgTextPool = [];
    if (dmgFontInstalled) {
      BitmapFont.uninstall(DMG_FONT_NAME);
      dmgFontInstalled = false;
    }
    this.app.destroy(
      { removeView: true, releaseGlobalResources: true },
      { children: true, texture: true, textureSource: true },
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    this.detachReducedMotionListener();
    void this.initPromise
      .then(() => {
        if (!this.appDestroyed && this.app.renderer !== null && this.app.renderer !== undefined) {
          this.destroyApp();
        }
      })
      .catch(() => {
        // Initialization already failed; listeners were detached above.
      });
  }
}

export {
  allocateFxRingSlot,
  computeTraumaShakeOffset,
} from './fxOverlay.ts';
export {
  createNeonAtlasTextures,
  createPreallocatedParticlePool,
  createProceduralFloorTileCanvas,
  createProceduralNeonAtlasCanvas,
};
