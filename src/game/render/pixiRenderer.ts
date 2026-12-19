import {
  Application,
  CanvasSource,
  Container,
  Graphics,
  Particle,
  ParticleContainer,
  Rectangle,
  Sprite,
  Texture,
} from 'pixi.js';
import {
  Q10_SCALE,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from '../../engine/sim/types.ts';
import type {
  RenderFrame,
  RendererModule,
} from '../../engine/sim/types.ts';
import {
  BUILDING_EXTRACTOR,
  BUILDING_NONE,
  BUILDING_PYLON,
  BUILDING_TURRET,
  BUILDING_WALL,
  POWER_STATE_DRAINING,
  POWER_STATE_UNPOWERED,
  TILE_CLIFF,
  TILE_ORE,
  TILE_ROUGH,
  getBuildingDef,
} from '../sim/config.ts';
import type {
  PlaceableBuildingId,
  SwarmHudTelemetry,
  SwarmWorldDelta,
} from '../sim/config.ts';
import {
  clientToTile as projectClientToTile,
  computeWorldContainerTransform,
  panCameraByClientDelta,
  zoomCameraAtClientPoint,
} from './camera.ts';
import type { CameraState, ViewportMetrics } from './camera.ts';
import {
  CAMERA_THEME,
  CURSOR_THEME,
  OFF_SCREEN_COORD,
  POWER_OVERLAY_THEME,
  RENDER_TIMING,
  TERRAIN_THEME,
  TILE_PX,
  UNIT_ATLAS_THEME,
  getBuildingTheme,
} from './theme.ts';
import type { BuildingPalette } from './theme.ts';

export { TILE_PX };

export type PaintToolMode = 'place' | 'remove';

export interface RendererUploadStats {
  readonly terrainUploadCount: number;
  readonly buildingsUploadCount: number;
  readonly powerLinksRedrawCount: number;
}

export interface PixiRendererCallbacks {
  readonly onTileAction?: (
    tool: PaintToolMode,
    tileX: number,
    tileY: number,
    buildingId: PlaceableBuildingId,
  ) => void;
  readonly onTogglePause?: () => void;
  readonly onCenterCamera?: () => void;
  readonly onHoverTileChange?: (tileX: number, tileY: number) => void;
  readonly onSelectionChange?: (tool: PaintToolMode, buildingId: PlaceableBuildingId) => void;
}

export interface PixiRendererOptions extends PixiRendererCallbacks {
  readonly container: HTMLElement;
  readonly initialMaxUnits: number;
  readonly initialWallMaxHp: number;
}

interface ActivePointer {
  x: number;
  y: number;
}

/**
 * Pure decision helper determining whether a dirty building delta should trigger
 * an immediate canvas upload or wait for the damage-redraw throttle window.
 */
export function shouldUploadBuildingsNow(
  hasStructuralChange: boolean,
  nowMs: number,
  lastUploadMs: number,
  minIntervalMs: number = RENDER_TIMING.buildingDamageRedrawMinMs,
): boolean {
  if (hasStructuralChange || lastUploadMs < 0) {
    return true;
  }
  return nowMs - lastUploadMs >= minIntervalMs;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
    return true;
  }
  return target.isContentEditable;
}

function createProceduralUnitAtlasCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = UNIT_ATLAS_THEME.canvasWidth;
  canvas.height = UNIT_ATLAS_THEME.canvasHeight;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    throw new Error('Failed to create 2D context for procedural unit atlas');
  }

  // Slot 0 (0..31, 0..31): Swarmer — high-contrast ember chitin silhouette
  const sw = UNIT_ATLAS_THEME.swarmer;
  ctx.save();
  ctx.translate(sw.centerX, sw.centerY);
  ctx.beginPath();
  ctx.arc(0, 0, sw.outerRadius, 0, Math.PI * 2);
  ctx.fillStyle = sw.outerFill;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(0, -sw.diamondTip);
  ctx.lineTo(sw.diamondHalf, 0);
  ctx.lineTo(0, sw.diamondTip);
  ctx.lineTo(-sw.diamondHalf, 0);
  ctx.closePath();
  ctx.fillStyle = sw.bodyFill;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, sw.coreRadius, 0, Math.PI * 2);
  ctx.fillStyle = sw.coreFill;
  ctx.fill();
  ctx.restore();

  // Slot 1 (32..63, 0..31): Breaker / accent variant sharing the exact same atlas source
  const br = UNIT_ATLAS_THEME.breaker;
  ctx.save();
  ctx.translate(br.centerX, br.centerY);
  ctx.beginPath();
  ctx.arc(0, 0, br.outerRadius, 0, Math.PI * 2);
  ctx.fillStyle = br.outerFill;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, br.bodyRadius, 0, Math.PI * 2);
  ctx.fillStyle = br.bodyFill;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, br.coreRadius, 0, Math.PI * 2);
  ctx.fillStyle = br.coreFill;
  ctx.fill();
  ctx.restore();

  return canvas;
}

function createOffscreenCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  // WebGPU's GPUQueue.copyExternalImageToTexture rejects any <canvas> that has no
  // initialized rendering context, so acquire the 2D context up front.
  const ctx = canvas.getContext('2d');
  if (ctx !== null) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  return canvas;
}

/**
 * Create a PixiJS v8 ParticleContainer backed by a pre-allocated Particle pool.
 * Explicitly calls container.update() because passing `particles` to the v8
 * constructor leaves `_childrenDirty === false`, which skips uploading the static
 * vertex/UV/color buffer and causes zero particles to render.
 */
export function createPreallocatedParticleContainer(
  texture: Texture,
  capacity: number,
  worldPxW: number,
  worldPxH: number,
  unitScale: number,
): { readonly container: ParticleContainer; readonly pool: Particle[] } {
  const safeCapacity = Math.max(1, capacity | 0);
  const pool: Particle[] = new Array<Particle>(safeCapacity);
  for (let i = 0; i < safeCapacity; i++) {
    pool[i] = new Particle({
      texture,
      x: OFF_SCREEN_COORD,
      y: OFF_SCREEN_COORD,
      anchorX: 0.5,
      anchorY: 0.5,
      scaleX: unitScale,
      scaleY: unitScale,
    });
  }

  const container = new ParticleContainer({
    texture,
    particles: pool,
    boundsArea: new Rectangle(0, 0, worldPxW, worldPxH),
    dynamicProperties: {
      position: true,
      rotation: false,
      vertex: false,
      uvs: false,
      color: false,
    },
  });
  container.update();
  return { container, pool };
}

function resolveBuildingPalette(
  buildingId: number,
  hpRatio: number,
  powerState: number,
): BuildingPalette {
  const theme = getBuildingTheme(buildingId);
  const def = getBuildingDef(buildingId);
  if (def.requiresPower) {
    if (powerState === POWER_STATE_UNPOWERED) {
      return theme.unpowered;
    }
    if (powerState === POWER_STATE_DRAINING) {
      return theme.draining;
    }
  }
  if (def.isPowerSource) {
    return hpRatio <= RENDER_TIMING.coreCriticalRatio ? theme.critical : theme.healthy;
  }
  if (hpRatio < RENDER_TIMING.damageCriticalRatio) {
    return theme.critical;
  }
  if (hpRatio < RENDER_TIMING.damageMidRatio) {
    return theme.damaged;
  }
  return theme.healthy;
}

function drawBuildingTile(
  ctx: CanvasRenderingContext2D,
  buildingId: number,
  px: number,
  py: number,
  hpRatio: number,
  powerState: number,
  capacitorRatio: number,
): void {
  const theme = getBuildingTheme(buildingId);
  const palette = resolveBuildingPalette(buildingId, hpRatio, powerState);
  const def = getBuildingDef(buildingId);

  switch (theme.shape) {
    case 'wall': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 2, py + 2, TILE_PX - 4, 3);
      return;
    }

    case 'core': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8);
      return;
    }

    case 'pylon': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 2, py + 2, TILE_PX - 4, TILE_PX - 4);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 6, py + 6, TILE_PX - 12, TILE_PX - 12);
      break;
    }

    case 'extractor': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 3, py + 3, TILE_PX - 6, 3);
      ctx.fillRect(px + 3, py + TILE_PX - 6, TILE_PX - 6, 3);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 5, py + 5, TILE_PX - 10, TILE_PX - 10);
      break;
    }

    case 'turret': {
      ctx.fillStyle = palette.border;
      ctx.fillRect(px, py, TILE_PX, TILE_PX);
      ctx.fillStyle = palette.fill;
      ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
      ctx.fillStyle = palette.accent;
      ctx.fillRect(px + 3, py + 3, TILE_PX - 6, TILE_PX - 6);
      ctx.fillStyle = palette.core;
      ctx.fillRect(px + 6, py + 2, 4, 7);
      break;
    }

    case 'none':
    default:
      return;
  }

  // Visual unpowered dimming overlay & offline indicator for power-requiring buildings
  if (def.requiresPower && powerState === POWER_STATE_UNPOWERED) {
    ctx.fillStyle = POWER_OVERLAY_THEME.unpoweredDimOverlay;
    ctx.fillRect(px, py, TILE_PX, TILE_PX);
    ctx.fillStyle = POWER_OVERLAY_THEME.unpoweredSlashColor;
    ctx.fillRect(px + TILE_PX - 4, py + 1, 3, 3);
  } else if (def.capacitorTicks > 0 && powerState === POWER_STATE_DRAINING) {
    const barW = Math.max(1, Math.round((TILE_PX - 4) * capacitorRatio));
    ctx.fillStyle = POWER_OVERLAY_THEME.capacitorBgFill;
    ctx.fillRect(px + 2, py + TILE_PX - 4, TILE_PX - 4, 2);
    ctx.fillStyle = POWER_OVERLAY_THEME.capacitorBarFill;
    ctx.fillRect(px + 2, py + TILE_PX - 4, barW, 2);
  }
}

/**
 * PixiJS v8 main-thread renderer for Pylon Fall.
 * - Pre-allocated Particle pool inside ParticleContainer (zero per-frame add/remove)
 * - Explicit boundsArea & minimal dynamicProperties ({ position: true })
 * - Single procedural texture atlas
 * - Split static terrain (uploaded once per map) and dirty/throttled building layer
 * - Vector BFS power-link overlay & dimmed unpowered building visuals
 * - Laptop-friendly WASD/Arrow pan, wheel & trackpad/touch pinch zoom, and drag painting
 */
export class PixiSwarmRenderer
  implements RendererModule<SwarmWorldDelta, SwarmHudTelemetry>
{
  private readonly hostElement: HTMLElement;
  private readonly callbacks: PixiRendererCallbacks;
  private readonly app: Application;

  private readonly worldContainer: Container;
  private readonly terrainCanvas: HTMLCanvasElement;
  private readonly terrainSource: CanvasSource;
  private readonly terrainTexture: Texture;
  private readonly terrainSprite: Sprite;

  private readonly buildingsCanvas: HTMLCanvasElement;
  private readonly buildingsSource: CanvasSource;
  private readonly buildingsTexture: Texture;
  private readonly buildingsSprite: Sprite;

  private readonly powerLinksGraphics: Graphics;
  private readonly cursorGraphics: Graphics;

  private readonly atlasCanvas: HTMLCanvasElement;
  private readonly atlasSource: CanvasSource;
  private readonly swarmerTexture: Texture;

  private particleContainer: ParticleContainer | null = null;
  private particlePool: Particle[] = [];
  private poolCapacity = 0;
  private lastActiveUnits = 0;

  private readonly int32ViewCache = new WeakMap<ArrayBuffer, Int32Array>();

  private mapWidth = 128;
  private mapHeight = 128;
  private lastAppliedWorldDelta: SwarmWorldDelta | null = null;
  private pendingBuildingsDelta: SwarmWorldDelta | null = null;
  private lastBuildingsUploadMs = -1;
  private lastTerrainVersion = -1;
  private latestTiles: Uint8Array | null = null;
  private latestBuildings: Uint8Array | null = null;

  private terrainUploadCount = 0;
  private buildingsUploadCount = 0;
  private powerLinksRedrawCount = 0;

  private camX = 128 * TILE_PX * 0.5;
  private camY = 128 * TILE_PX * 0.5;
  private zoom: number = CAMERA_THEME.defaultZoom;
  private hasAutoCentered = false;

  private activeTool: PaintToolMode = 'place';
  private selectedBuildingId: PlaceableBuildingId = BUILDING_WALL;
  private hoverTileX = -1;
  private hoverTileY = -1;
  private lastPointerClientX = 0;
  private lastPointerClientY = 0;
  private hasPointerInCanvas = false;
  private resizeObserver: ResizeObserver | null = null;

  private readonly heldKeys = new Set<string>();
  private readonly touchPointers = new Map<number, ActivePointer>();
  private prevPinchDistance = 0;
  private prevPinchMidX = 0;
  private prevPinchMidY = 0;

  private dragMode: 'none' | 'pan' | 'place' | 'remove' = 'none';
  private activeDragPointerId = -1;
  private lastPanClientX = 0;
  private lastPanClientY = 0;
  private lastPaintTileX = -1;
  private lastPaintTileY = -1;

  private initialized = false;
  private disposed = false;

  public constructor(options: PixiRendererOptions) {
    this.hostElement = options.container;
    this.callbacks = options;
    this.app = new Application();
    this.worldContainer = new Container();

    this.terrainCanvas = createOffscreenCanvas(
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
    this.terrainSource = new CanvasSource({
      resource: this.terrainCanvas,
      scaleMode: 'nearest',
    });
    this.terrainTexture = new Texture({ source: this.terrainSource });
    this.terrainSprite = new Sprite(this.terrainTexture);

    this.buildingsCanvas = createOffscreenCanvas(
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
    this.buildingsSource = new CanvasSource({
      resource: this.buildingsCanvas,
      scaleMode: 'nearest',
    });
    this.buildingsTexture = new Texture({ source: this.buildingsSource });
    this.buildingsSprite = new Sprite(this.buildingsTexture);

    this.powerLinksGraphics = new Graphics();
    this.cursorGraphics = new Graphics();

    this.atlasCanvas = createProceduralUnitAtlasCanvas();
    this.atlasSource = new CanvasSource({
      resource: this.atlasCanvas,
      scaleMode: 'linear',
    });
    this.swarmerTexture = new Texture({
      source: this.atlasSource,
      frame: new Rectangle(0, 0, UNIT_ATLAS_THEME.slotSize, UNIT_ATLAS_THEME.slotSize),
    });

    this.worldContainer.addChild(this.terrainSprite);
    this.worldContainer.addChild(this.buildingsSprite);
    this.worldContainer.addChild(this.powerLinksGraphics);
    this.worldContainer.addChild(this.cursorGraphics);

    this.rebuildParticlePool(
      options.initialMaxUnits,
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
  }

  public async init(): Promise<void> {
    if (this.initialized || this.disposed) {
      return;
    }

    const commonInit = {
      background: CAMERA_THEME.backgroundHex,
      antialias: false,
      autoStart: false,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, CAMERA_THEME.maxDevicePixelRatio),
      resizeTo: this.hostElement,
      powerPreference: 'high-performance' as const,
    };

    try {
      await this.app.init({
        ...commonInit,
        preference: ['webgpu', 'webgl'],
      });
    } catch {
      await this.app.init(commonInit);
    }

    if (this.disposed) {
      this.app.destroy({ removeView: true });
      return;
    }

    this.app.canvas.style.display = 'block';
    this.app.canvas.style.width = '100%';
    this.app.canvas.style.height = '100%';
    this.app.canvas.style.touchAction = 'none';
    this.hostElement.appendChild(this.app.canvas);
    this.app.stage.addChild(this.worldContainer);

    this.bindInputListeners();
    this.centerOnCore();
    this.initialized = true;
  }

  public getBackendName(): string {
    if (!this.initialized) return 'Init';
    const raw = this.app.renderer.name;
    if (raw === 'webgpu') return 'WebGPU';
    if (raw === 'webgl') return 'WebGL2';
    return raw.toUpperCase();
  }

  public getUploadStats(): RendererUploadStats {
    return {
      terrainUploadCount: this.terrainUploadCount,
      buildingsUploadCount: this.buildingsUploadCount,
      powerLinksRedrawCount: this.powerLinksRedrawCount,
    };
  }

  public setTool(tool: PaintToolMode): void {
    this.activeTool = tool;
    this.redrawHoverCursor();
  }

  public getTool(): PaintToolMode {
    return this.activeTool;
  }

  public setSelectedBuilding(buildingId: PlaceableBuildingId): void {
    this.selectedBuildingId = buildingId;
    this.activeTool = 'place';
    this.redrawHoverCursor();
  }

  public getSelectedBuilding(): PlaceableBuildingId {
    return this.selectedBuildingId;
  }

  public setSessionLimits(maxUnits: number, _wallMaxHp?: number): void {
    if (maxUnits !== this.poolCapacity) {
      this.rebuildParticlePool(
        maxUnits,
        this.mapWidth * TILE_PX,
        this.mapHeight * TILE_PX,
      );
    }
    this.lastAppliedWorldDelta = null;
    this.pendingBuildingsDelta = null;
    this.lastBuildingsUploadMs = -1;
    this.lastTerrainVersion = -1;
    this.hasAutoCentered = false;
  }

  public centerOnCore(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;
    this.camX = worldW * 0.5;
    this.camY = worldH * 0.5;

    const viewW = Math.max(
      CAMERA_THEME.minViewportWidth,
      this.initialized
        ? this.app.screen.width
        : this.hostElement.clientWidth || window.innerWidth,
    );
    const viewH = Math.max(
      CAMERA_THEME.minViewportHeight,
      this.initialized
        ? this.app.screen.height
        : this.hostElement.clientHeight || window.innerHeight,
    );
    const fitZoom =
      Math.min(viewW / worldW, viewH / worldH) * CAMERA_THEME.fitZoomMargin;
    this.zoom = Math.max(
      CAMERA_THEME.minZoom,
      Math.min(CAMERA_THEME.fitZoomMax, fitZoom),
    );
    this.applyCameraTransform();
    this.refreshHoverFromLastPointer();
  }

  public updateCamera(dtSec: number): void {
    if (!this.initialized || this.disposed) return;

    let moveX = 0;
    let moveY = 0;
    if (this.heldKeys.has('KeyW') || this.heldKeys.has('ArrowUp')) moveY -= 1;
    if (this.heldKeys.has('KeyS') || this.heldKeys.has('ArrowDown')) moveY += 1;
    if (this.heldKeys.has('KeyA') || this.heldKeys.has('ArrowLeft')) moveX -= 1;
    if (this.heldKeys.has('KeyD') || this.heldKeys.has('ArrowRight')) moveX += 1;

    if (moveX !== 0 || moveY !== 0) {
      const invLen =
        moveX !== 0 && moveY !== 0 ? CAMERA_THEME.diagonalNormFactor : 1;
      const step = (CAMERA_THEME.panSpeedPxPerSec / this.zoom) * dtSec * invLen;
      this.camX += moveX * step;
      this.camY += moveY * step;
      this.clampCamera();
      this.applyCameraTransform();
      this.refreshHoverFromLastPointer();
      return;
    }

    this.applyCameraTransform();
  }

  public render(
    frame: RenderFrame<SwarmWorldDelta, SwarmHudTelemetry>,
    alpha: number,
  ): void {
    if (!this.initialized || this.disposed) {
      return;
    }

    const clampedAlpha = alpha <= 0 ? 0 : alpha >= 1 ? 1 : alpha;
    const { meta, unitBuf } = frame;
    const nowMs = performance.now();

    // 1. Apply dirty-versioned terrain (once per map) and dirty/throttled building updates
    if (
      meta.worldDelta !== null &&
      meta.worldDelta !== this.lastAppliedWorldDelta
    ) {
      this.applyWorldDelta(meta.worldDelta, nowMs);
      this.lastAppliedWorldDelta = meta.worldDelta;
    } else if (
      this.pendingBuildingsDelta !== null &&
      shouldUploadBuildingsNow(false, nowMs, this.lastBuildingsUploadMs)
    ) {
      const pending = this.pendingBuildingsDelta;
      this.pendingBuildingsDelta = null;
      this.flushBuildingsUpload(pending, nowMs);
    }

    // 2. Interpolate active units from single prev+curr buffer into pre-allocated Particle pool
    const activeCount = Math.min(meta.activeUnits, this.poolCapacity);
    const requiredBytes = activeCount * UNIT_STRIDE_BYTES;

    if (activeCount > 0 && unitBuf.byteLength >= requiredBytes) {
      let view = this.int32ViewCache.get(unitBuf);
      if (view === undefined || view.buffer !== unitBuf) {
        view = new Int32Array(unitBuf);
        this.int32ViewCache.set(unitBuf, view);
      }

      const pool = this.particlePool;
      const pxPerQ10 = TILE_PX / Q10_SCALE;

      for (let i = 0; i < activeCount; i++) {
        const p = pool[i];
        if (p === undefined) break;
        const base = i * UNIT_STRIDE_I32;
        const prevX = view[base] ?? 0;
        const prevY = view[base + 1] ?? 0;
        const currX = view[base + 2] ?? 0;
        const currY = view[base + 3] ?? 0;

        p.x = (prevX + (currX - prevX) * clampedAlpha) * pxPerQ10;
        p.y = (prevY + (currY - prevY) * clampedAlpha) * pxPerQ10;
      }
    }

    // Hide any retired slots without calling removeParticle()
    if (activeCount < this.lastActiveUnits) {
      const pool = this.particlePool;
      for (let i = activeCount; i < this.lastActiveUnits; i++) {
        const p = pool[i];
        if (p !== undefined) {
          p.x = OFF_SCREEN_COORD;
          p.y = OFF_SCREEN_COORD;
        }
      }
    }
    this.lastActiveUnits = activeCount;

    this.applyCameraTransform();
    this.app.renderer.render(this.app.stage);
  }

  /** Render current stage even before the first simulation frame arrives. */
  public renderIdle(): void {
    if (!this.initialized || this.disposed) return;
    this.applyCameraTransform();
    this.app.renderer.render(this.app.stage);
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unbindInputListeners();
    this.heldKeys.clear();
    this.touchPointers.clear();

    if (this.particleContainer !== null) {
      this.particleContainer.destroy();
      this.particleContainer = null;
    }
    this.particlePool.length = 0;

    this.powerLinksGraphics.destroy();
    this.cursorGraphics.destroy();
    this.terrainSprite.destroy();
    this.buildingsSprite.destroy();
    this.terrainTexture.destroy(true);
    this.buildingsTexture.destroy(true);
    this.swarmerTexture.destroy(false);
    this.atlasSource.destroy();

    if (this.initialized) {
      this.app.destroy({ removeView: true });
      this.initialized = false;
    }
  }

  private rebuildParticlePool(
    maxUnits: number,
    worldPxW: number,
    worldPxH: number,
  ): void {
    const capacity = Math.max(1, maxUnits | 0);
    if (this.particleContainer !== null) {
      this.worldContainer.removeChild(this.particleContainer);
      this.particleContainer.destroy();
      this.particleContainer = null;
    }

    const unitScale =
      (TILE_PX * UNIT_ATLAS_THEME.unitScaleRatio) / UNIT_ATLAS_THEME.slotSize;
    const { container, pool } = createPreallocatedParticleContainer(
      this.swarmerTexture,
      capacity,
      worldPxW,
      worldPxH,
      unitScale,
    );

    this.particleContainer = container;
    this.particlePool = pool;
    this.poolCapacity = capacity;
    this.lastActiveUnits = 0;

    // Keep particles above buildings/power-links and below hover cursor
    const cursorIndex = this.worldContainer.getChildIndex(this.cursorGraphics);
    this.worldContainer.addChildAt(container, cursorIndex);
  }

  private applyWorldDelta(delta: SwarmWorldDelta, nowMs: number): void {
    const dimensionsChanged =
      delta.width !== this.mapWidth || delta.height !== this.mapHeight;

    if (dimensionsChanged) {
      this.mapWidth = delta.width;
      this.mapHeight = delta.height;
      const pxW = this.mapWidth * TILE_PX;
      const pxH = this.mapHeight * TILE_PX;

      this.terrainCanvas.width = pxW;
      this.terrainCanvas.height = pxH;
      this.terrainSource.resize(pxW, pxH, 1);

      this.buildingsCanvas.width = pxW;
      this.buildingsCanvas.height = pxH;
      this.buildingsSource.resize(pxW, pxH, 1);

      if (this.particleContainer !== null) {
        this.particleContainer.boundsArea = new Rectangle(0, 0, pxW, pxH);
      }
      this.lastTerrainVersion = -1;
      this.lastBuildingsUploadMs = -1;
      this.hasAutoCentered = false;
    }

    if (delta.tiles !== null) {
      this.latestTiles = delta.tiles;
      if (dimensionsChanged || delta.terrainVersion !== this.lastTerrainVersion) {
        this.redrawTerrainLayer(delta.width, delta.height, delta.tiles);
        this.lastTerrainVersion = delta.terrainVersion;
      }
    }

    this.latestBuildings = delta.buildings;

    if (
      shouldUploadBuildingsNow(
        delta.hasStructuralChange || dimensionsChanged,
        nowMs,
        this.lastBuildingsUploadMs,
      )
    ) {
      this.pendingBuildingsDelta = null;
      this.flushBuildingsUpload(delta, nowMs);
    } else {
      this.pendingBuildingsDelta = delta;
    }

    if (!this.hasAutoCentered) {
      this.hasAutoCentered = true;
      this.centerOnCore();
    }
    this.redrawHoverCursor();
  }

  private flushBuildingsUpload(delta: SwarmWorldDelta, nowMs: number): void {
    this.redrawBuildingsLayer(
      delta.width,
      delta.height,
      delta.buildings,
      delta.buildingHp,
      delta.buildingMaxHp,
      delta.buildingPowerState,
      delta.buildingCapacitor,
      delta.coreHp,
      delta.coreMaxHp,
    );
    this.redrawPowerLinks(delta.width, delta.powerLinks);
    this.lastBuildingsUploadMs = nowMs;
  }

  private redrawTerrainLayer(
    width: number,
    height: number,
    tiles: Uint8Array,
  ): void {
    const ctx = this.terrainCanvas.getContext('2d');
    if (ctx === null) return;

    const pxW = width * TILE_PX;
    const pxH = height * TILE_PX;

    ctx.fillStyle = TERRAIN_THEME.openOddFill;
    ctx.fillRect(0, 0, pxW, pxH);

    const cliff = TERRAIN_THEME.cliff;
    const ore = TERRAIN_THEME.ore;
    const rough = TERRAIN_THEME.rough;

    for (let ty = 0; ty < height; ty++) {
      const py = ty * TILE_PX;
      const rowOff = ty * width;
      for (let tx = 0; tx < width; tx++) {
        const px = tx * TILE_PX;
        const tile = tiles[rowOff + tx] ?? 0;

        if (tile === TILE_CLIFF) {
          ctx.fillStyle = cliff.baseFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = cliff.topHighlight;
          ctx.fillRect(px + 1, py + 1, TILE_PX - 2, cliff.topHeightPx);
          ctx.fillStyle = cliff.bottomShadow;
          ctx.fillRect(
            px,
            py + TILE_PX - cliff.bottomHeightPx,
            TILE_PX,
            cliff.bottomHeightPx,
          );
        } else if (tile === TILE_ORE) {
          ctx.fillStyle = ore.baseFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = ore.veinFill;
          ctx.fillRect(
            px + ore.veinInsetPx,
            py + ore.veinInsetPx,
            TILE_PX - ore.veinInsetPx * 2,
            TILE_PX - ore.veinInsetPx * 2,
          );
          ctx.fillStyle = ore.glintFill;
          ctx.fillRect(px + 5, py + 5, 4, 4);
          ctx.fillRect(px + 9, py + 8, 3, 3);
        } else if (tile === TILE_ROUGH) {
          ctx.fillStyle = rough.baseFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = rough.patchFill;
          ctx.fillRect(px + 2, py + 2, 5, 4);
          ctx.fillRect(px + 9, py + 9, 4, 4);
        } else if (((tx + ty) & 1) === 0) {
          ctx.fillStyle = TERRAIN_THEME.openEvenFill;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
        }
      }
    }

    ctx.strokeStyle = TERRAIN_THEME.borderStroke;
    ctx.lineWidth = TERRAIN_THEME.borderWidth;
    ctx.strokeRect(1, 1, pxW - 2, pxH - 2);

    this.terrainSource.update();
    this.terrainUploadCount++;
  }

  private redrawBuildingsLayer(
    width: number,
    height: number,
    buildings: Uint8Array,
    buildingHp: Uint16Array,
    buildingMaxHp: Uint16Array,
    buildingPowerState: Uint8Array,
    buildingCapacitor: Uint16Array,
    coreHp: number,
    coreMaxHp: number,
  ): void {
    const ctx = this.buildingsCanvas.getContext('2d');
    if (ctx === null) return;

    const pxW = width * TILE_PX;
    const pxH = height * TILE_PX;
    ctx.clearRect(0, 0, pxW, pxH);

    const coreRatio =
      coreMaxHp > 0 ? Math.max(0, Math.min(1, coreHp / coreMaxHp)) : 1;

    for (let ty = 0; ty < height; ty++) {
      const py = ty * TILE_PX;
      const rowOff = ty * width;
      for (let tx = 0; tx < width; tx++) {
        const cell = rowOff + tx;
        const b = buildings[cell] ?? BUILDING_NONE;
        if (b === BUILDING_NONE) continue;

        const def = getBuildingDef(b);
        const px = tx * TILE_PX;
        let hpRatio: number;
        if (def.isPowerSource) {
          hpRatio = coreRatio;
        } else {
          const maxHp = buildingMaxHp[cell] ?? def.maxHp;
          const hp = buildingHp[cell] ?? maxHp;
          hpRatio = maxHp > 0 ? Math.max(0, Math.min(1, hp / maxHp)) : 1;
        }

        const powerState = buildingPowerState[cell] ?? 0;
        const capMax = def.capacitorTicks;
        const capVal = buildingCapacitor[cell] ?? 0;
        const capRatio = capMax > 0 ? Math.max(0, Math.min(1, capVal / capMax)) : 0;

        drawBuildingTile(ctx, b, px, py, hpRatio, powerState, capRatio);
      }
    }

    this.buildingsSource.update();
    this.buildingsUploadCount++;
  }

  private redrawPowerLinks(width: number, powerLinks: Int32Array): void {
    const g = this.powerLinksGraphics;
    g.clear();
    const pairLen = powerLinks.length;
    if (pairLen < 2 || width <= 0) {
      this.powerLinksRedrawCount++;
      return;
    }

    const halfTile = TILE_PX * 0.5;
    for (let i = 0; i + 1 < pairLen; i += 2) {
      const fromCell = powerLinks[i] ?? 0;
      const toCell = powerLinks[i + 1] ?? 0;
      const fx = (fromCell % width) * TILE_PX + halfTile;
      const fy = Math.trunc(fromCell / width) * TILE_PX + halfTile;
      const tx = (toCell % width) * TILE_PX + halfTile;
      const ty = Math.trunc(toCell / width) * TILE_PX + halfTile;
      g.moveTo(fx, fy);
      g.lineTo(tx, ty);
    }
    g.stroke({
      width: POWER_OVERLAY_THEME.linkWidth,
      color: POWER_OVERLAY_THEME.linkColor,
      alpha: POWER_OVERLAY_THEME.linkAlpha,
    });

    for (let i = 0; i + 1 < pairLen; i += 2) {
      const toCell = powerLinks[i + 1] ?? 0;
      const tx = (toCell % width) * TILE_PX + halfTile;
      const ty = Math.trunc(toCell / width) * TILE_PX + halfTile;
      g.circle(tx, ty, POWER_OVERLAY_THEME.nodeDotRadius);
    }
    g.fill({
      color: POWER_OVERLAY_THEME.nodeDotColor,
      alpha: POWER_OVERLAY_THEME.nodeDotAlpha,
    });
    this.powerLinksRedrawCount++;
  }

  private redrawHoverCursor(): void {
    const g = this.cursorGraphics;
    g.clear();
    if (
      this.hoverTileX < 0 ||
      this.hoverTileY < 0 ||
      this.hoverTileX >= this.mapWidth ||
      this.hoverTileY >= this.mapHeight
    ) {
      return;
    }

    const cell = this.hoverTileY * this.mapWidth + this.hoverTileX;
    const tile = this.latestTiles?.[cell] ?? 0;
    const bld = this.latestBuildings?.[cell] ?? BUILDING_NONE;

    let strokeColor: number;
    if (this.activeTool === 'remove') {
      strokeColor = getBuildingDef(bld).removable
        ? CURSOR_THEME.removeValidColor
        : CURSOR_THEME.removeInvalidColor;
    } else {
      const placeDef = getBuildingDef(this.selectedBuildingId);
      const invalidTile =
        tile === TILE_CLIFF ||
        bld !== BUILDING_NONE ||
        (placeDef.requiresOreTile && tile !== TILE_ORE);
      strokeColor = invalidTile
        ? CURSOR_THEME.placeInvalidColor
        : CURSOR_THEME.placeValidColor;

      if (placeDef.relayRangeTiles > 0) {
        const cx = (this.hoverTileX + 0.5) * TILE_PX;
        const cy = (this.hoverTileY + 0.5) * TILE_PX;
        g.circle(cx, cy, placeDef.relayRangeTiles * TILE_PX);
        g.stroke({
          width: POWER_OVERLAY_THEME.rangeRingWidth,
          color: POWER_OVERLAY_THEME.rangeRingColor,
          alpha: POWER_OVERLAY_THEME.rangeRingAlpha,
        });
      }
    }

    const px = this.hoverTileX * TILE_PX;
    const py = this.hoverTileY * TILE_PX;
    g.rect(px + 0.5, py + 0.5, TILE_PX - 1, TILE_PX - 1);
    g.stroke({
      width: CURSOR_THEME.strokeWidth,
      color: strokeColor,
      alpha: CURSOR_THEME.strokeAlpha,
    });
  }

  private clampCamera(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;
    const margin = CAMERA_THEME.clampMarginPx;
    this.camX = Math.max(-margin, Math.min(worldW + margin, this.camX));
    this.camY = Math.max(-margin, Math.min(worldH + margin, this.camY));
  }

  private getCameraState(): CameraState {
    return {
      camX: this.camX,
      camY: this.camY,
      zoom: this.zoom,
    };
  }

  private getViewportMetrics(): ViewportMetrics {
    const rect = this.app.canvas.getBoundingClientRect();
    return {
      screenWidth: this.app.screen.width,
      screenHeight: this.app.screen.height,
      rectLeft: rect.left,
      rectTop: rect.top,
      rectWidth: rect.width,
      rectHeight: rect.height,
    };
  }

  private syncViewportSize(): void {
    if (!this.initialized || this.disposed) return;
    const targetW = Math.max(1, this.hostElement.clientWidth || window.innerWidth);
    const targetH = Math.max(1, this.hostElement.clientHeight || window.innerHeight);
    const targetRes = Math.min(
      window.devicePixelRatio || 1,
      CAMERA_THEME.maxDevicePixelRatio,
    );
    if (
      Math.round(this.app.screen.width) !== targetW ||
      Math.round(this.app.screen.height) !== targetH ||
      this.app.renderer.resolution !== targetRes
    ) {
      this.app.renderer.resize(targetW, targetH, targetRes);
      this.app.canvas.style.width = '100%';
      this.app.canvas.style.height = '100%';
    }
    this.applyCameraTransform();
    this.refreshHoverFromLastPointer();
  }

  private applyCameraTransform(): void {
    // PixiJS v8 `app.screen.width/height` are already logical CSS pixels (never divide by resolution).
    const transform = computeWorldContainerTransform(
      this.getCameraState(),
      this.app.screen.width,
      this.app.screen.height,
    );
    this.worldContainer.scale.set(transform.scale);
    this.worldContainer.position.set(transform.x, transform.y);
  }

  private clientToTile(clientX: number, clientY: number): { tx: number; ty: number } {
    return projectClientToTile(
      clientX,
      clientY,
      this.getCameraState(),
      this.getViewportMetrics(),
      TILE_PX,
    );
  }

  private updateHoverTile(tx: number, ty: number): void {
    if (tx !== this.hoverTileX || ty !== this.hoverTileY) {
      this.hoverTileX = tx;
      this.hoverTileY = ty;
      this.redrawHoverCursor();
      this.callbacks.onHoverTileChange?.(tx, ty);
    }
  }

  private refreshHoverFromLastPointer(): void {
    if (!this.initialized || !this.hasPointerInCanvas) {
      return;
    }
    const { tx, ty } = this.clientToTile(
      this.lastPointerClientX,
      this.lastPointerClientY,
    );
    this.updateHoverTile(tx, ty);
  }

  private zoomAtClientPoint(
    clientX: number,
    clientY: number,
    factor: number,
  ): void {
    const next = zoomCameraAtClientPoint(
      this.getCameraState(),
      clientX,
      clientY,
      factor,
      CAMERA_THEME.minZoom,
      CAMERA_THEME.maxZoom,
      this.getViewportMetrics(),
    );
    if (next.zoom === this.zoom) return;
    this.camX = next.camX;
    this.camY = next.camY;
    this.zoom = next.zoom;
    this.clampCamera();
    this.applyCameraTransform();
    this.refreshHoverFromLastPointer();
  }

  private emitTileStroke(tool: PaintToolMode, toTx: number, toTy: number): void {
    if (this.lastPaintTileX === -1 || this.lastPaintTileY === -1) {
      this.emitSingleTile(tool, toTx, toTy);
      this.lastPaintTileX = toTx;
      this.lastPaintTileY = toTy;
      return;
    }

    // Bresenham line interpolation so rapid wall-drags never leave diagonal gaps
    let x0 = this.lastPaintTileX;
    let y0 = this.lastPaintTileY;
    const dx = Math.abs(toTx - x0);
    const dy = Math.abs(toTy - y0);
    const sx = x0 < toTx ? 1 : -1;
    const sy = y0 < toTy ? 1 : -1;
    let err = dx - dy;

    while (true) {
      this.emitSingleTile(tool, x0, y0);
      if (x0 === toTx && y0 === toTy) break;
      const e2 = err * 2;
      if (e2 > -dy) {
        err -= dy;
        x0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        y0 += sy;
      }
    }

    this.lastPaintTileX = toTx;
    this.lastPaintTileY = toTy;
  }

  private emitSingleTile(tool: PaintToolMode, tx: number, ty: number): void {
    if (tx < 0 || ty < 0 || tx >= this.mapWidth || ty >= this.mapHeight) {
      return;
    }
    this.callbacks.onTileAction?.(tool, tx, ty, this.selectedBuildingId);
  }

  private selectBuildingHotkey(buildingId: PlaceableBuildingId): void {
    this.setSelectedBuilding(buildingId);
    this.callbacks.onSelectionChange?.(this.activeTool, this.selectedBuildingId);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (isEditableElement(event.target)) {
      return;
    }
    if (event.code === 'Space') {
      event.preventDefault();
      if (!event.repeat) {
        this.callbacks.onTogglePause?.();
      }
      return;
    }
    if (event.code === 'KeyC' && !event.repeat && !event.ctrlKey && !event.metaKey) {
      this.centerOnCore();
      this.callbacks.onCenterCamera?.();
      return;
    }
    if (!event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.code === 'Digit1') {
        this.selectBuildingHotkey(BUILDING_WALL);
        return;
      }
      if (event.code === 'Digit2') {
        this.selectBuildingHotkey(BUILDING_PYLON);
        return;
      }
      if (event.code === 'Digit3') {
        this.selectBuildingHotkey(BUILDING_EXTRACTOR);
        return;
      }
      if (event.code === 'Digit4') {
        this.selectBuildingHotkey(BUILDING_TURRET);
        return;
      }
      if (event.code === 'KeyX') {
        this.setTool('remove');
        this.callbacks.onSelectionChange?.(this.activeTool, this.selectedBuildingId);
        return;
      }
    }
    if (
      event.code === 'KeyW' ||
      event.code === 'KeyA' ||
      event.code === 'KeyS' ||
      event.code === 'KeyD' ||
      event.code === 'ArrowUp' ||
      event.code === 'ArrowDown' ||
      event.code === 'ArrowLeft' ||
      event.code === 'ArrowRight'
    ) {
      this.heldKeys.add(event.code);
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.heldKeys.delete(event.code);
  };

  private readonly onWindowBlur = (): void => {
    this.heldKeys.clear();
    this.dragMode = 'none';
    this.activeDragPointerId = -1;
    this.touchPointers.clear();
  };

  private readonly onContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private readonly onWindowResize = (): void => {
    this.syncViewportSize();
  };

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;
    // Trackpad pinch gestures report ctrlKey=true with smaller deltaY values.
    const sensitivity = event.ctrlKey
      ? CAMERA_THEME.wheelSensitivityPinch
      : CAMERA_THEME.wheelSensitivityMouse;
    const clampedDelta = Math.max(
      -CAMERA_THEME.wheelDeltaClamp,
      Math.min(CAMERA_THEME.wheelDeltaClamp, event.deltaY),
    );
    const factor = Math.exp(-clampedDelta * sensitivity);
    this.zoomAtClientPoint(event.clientX, event.clientY, factor);
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    this.app.canvas.setPointerCapture(event.pointerId);
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;

    if (event.pointerType === 'touch') {
      this.touchPointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
      if (this.touchPointers.size === 2) {
        this.dragMode = 'none';
        this.activeDragPointerId = -1;
        this.resetPinchBaseline();
        return;
      }
    }

    if (event.button === 1 || (event.button === 0 && event.shiftKey)) {
      this.dragMode = 'pan';
      this.activeDragPointerId = event.pointerId;
      this.lastPanClientX = event.clientX;
      this.lastPanClientY = event.clientY;
      return;
    }

    if (event.button === 2) {
      this.dragMode = 'remove';
      this.activeDragPointerId = event.pointerId;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
      const { tx, ty } = this.clientToTile(event.clientX, event.clientY);
      this.updateHoverTile(tx, ty);
      this.emitTileStroke('remove', tx, ty);
      return;
    }

    if (event.button === 0) {
      const tool: PaintToolMode = event.altKey ? 'remove' : this.activeTool;
      this.dragMode = tool;
      this.activeDragPointerId = event.pointerId;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
      const { tx, ty } = this.clientToTile(event.clientX, event.clientY);
      this.updateHoverTile(tx, ty);
      this.emitTileStroke(tool, tx, ty);
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    this.lastPointerClientX = event.clientX;
    this.lastPointerClientY = event.clientY;
    this.hasPointerInCanvas = true;

    if (event.pointerType === 'touch' && this.touchPointers.has(event.pointerId)) {
      this.touchPointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
      if (this.touchPointers.size === 2) {
        this.handleTwoFingerPinch();
        return;
      }
    }

    const { tx, ty } = this.clientToTile(event.clientX, event.clientY);
    this.updateHoverTile(tx, ty);

    if (event.pointerId !== this.activeDragPointerId) {
      return;
    }

    if (this.dragMode === 'pan') {
      const dx = event.clientX - this.lastPanClientX;
      const dy = event.clientY - this.lastPanClientY;
      this.lastPanClientX = event.clientX;
      this.lastPanClientY = event.clientY;
      const next = panCameraByClientDelta(
        this.getCameraState(),
        dx,
        dy,
        this.getViewportMetrics(),
      );
      this.camX = next.camX;
      this.camY = next.camY;
      this.clampCamera();
      this.applyCameraTransform();
      this.refreshHoverFromLastPointer();
      return;
    }

    if (
      (this.dragMode === 'place' || this.dragMode === 'remove') &&
      (tx !== this.lastPaintTileX || ty !== this.lastPaintTileY)
    ) {
      this.emitTileStroke(this.dragMode, tx, ty);
    }
  };

  private readonly onPointerUpOrCancel = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') {
      this.touchPointers.delete(event.pointerId);
      if (this.touchPointers.size < 2) {
        this.prevPinchDistance = 0;
      }
    }
    if (event.pointerId === this.activeDragPointerId) {
      this.dragMode = 'none';
      this.activeDragPointerId = -1;
      this.lastPaintTileX = -1;
      this.lastPaintTileY = -1;
    }
    if (this.app.canvas.hasPointerCapture(event.pointerId)) {
      this.app.canvas.releasePointerCapture(event.pointerId);
    }
  };

  private readonly onPointerLeave = (): void => {
    this.hasPointerInCanvas = false;
    if (this.dragMode === 'none') {
      this.hoverTileX = -1;
      this.hoverTileY = -1;
      this.redrawHoverCursor();
    }
  };

  private resetPinchBaseline(): void {
    const pts = Array.from(this.touchPointers.values());
    const a = pts[0];
    const b = pts[1];
    if (a === undefined || b === undefined) return;
    this.prevPinchDistance = Math.hypot(b.x - a.x, b.y - a.y);
    this.prevPinchMidX = (a.x + b.x) * 0.5;
    this.prevPinchMidY = (a.y + b.y) * 0.5;
  }

  private handleTwoFingerPinch(): void {
    const pts = Array.from(this.touchPointers.values());
    const a = pts[0];
    const b = pts[1];
    if (a === undefined || b === undefined) return;

    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const midX = (a.x + b.x) * 0.5;
    const midY = (a.y + b.y) * 0.5;

    if (this.prevPinchDistance > 0 && dist > 0) {
      const panDx = midX - this.prevPinchMidX;
      const panDy = midY - this.prevPinchMidY;
      const next = panCameraByClientDelta(
        this.getCameraState(),
        panDx,
        panDy,
        this.getViewportMetrics(),
      );
      this.camX = next.camX;
      this.camY = next.camY;
      this.clampCamera();
      this.zoomAtClientPoint(midX, midY, dist / this.prevPinchDistance);
    }

    this.prevPinchDistance = dist;
    this.prevPinchMidX = midX;
    this.prevPinchMidY = midY;
  }

  private bindInputListeners(): void {
    const canvas = this.app.canvas;
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onWindowBlur);
    window.addEventListener('resize', this.onWindowResize);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncViewportSize();
      });
      this.resizeObserver.observe(this.hostElement);
    }
    canvas.addEventListener('contextmenu', this.onContextMenu);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUpOrCancel);
    canvas.addEventListener('pointercancel', this.onPointerUpOrCancel);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
  }

  private unbindInputListeners(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowBlur);
    window.removeEventListener('resize', this.onWindowResize);
    if (this.resizeObserver !== null) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (!this.initialized) return;
    const canvas = this.app.canvas;
    canvas.removeEventListener('contextmenu', this.onContextMenu);
    canvas.removeEventListener('wheel', this.onWheel);
    canvas.removeEventListener('pointerdown', this.onPointerDown);
    canvas.removeEventListener('pointermove', this.onPointerMove);
    canvas.removeEventListener('pointerup', this.onPointerUpOrCancel);
    canvas.removeEventListener('pointercancel', this.onPointerUpOrCancel);
    canvas.removeEventListener('pointerleave', this.onPointerLeave);
  }
}
