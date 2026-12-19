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
  BUILDING_CORE,
  BUILDING_WALL,
  TILE_CLIFF,
  TILE_ORE,
  TILE_ROUGH,
} from '../sim/config.ts';
import type { SwarmWorldDelta } from '../sim/config.ts';
import {
  clientToTile as projectClientToTile,
  computeWorldContainerTransform,
  panCameraByClientDelta,
  zoomCameraAtClientPoint,
} from './camera.ts';
import type { CameraState, ViewportMetrics } from './camera.ts';

export const TILE_PX = 16 as const;
const OFF_SCREEN_COORD = -1_000_000 as const;
const MIN_ZOOM = 0.25 as const;
const MAX_ZOOM = 4.0 as const;
const PAN_SPEED_PX_PER_SEC = 560 as const;

export type PaintToolMode = 'place' | 'remove';

export interface PixiRendererCallbacks {
  readonly onTileAction?: (tool: PaintToolMode, tileX: number, tileY: number) => void;
  readonly onTogglePause?: () => void;
  readonly onCenterCamera?: () => void;
  readonly onHoverTileChange?: (tileX: number, tileY: number) => void;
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

function hashUint8Sample(bytes: Uint8Array): number {
  let h = 2166136261 >>> 0;
  const len = bytes.length;
  h = Math.imul(h ^ len, 16777619) >>> 0;
  // Deterministic full pass over terrain tiles (16k–36k bytes takes <0.05ms, only on worldDelta).
  for (let i = 0; i < len; i++) {
    h = Math.imul(h ^ (bytes[i] ?? 0), 16777619) >>> 0;
  }
  return h >>> 0;
}

function createProceduralUnitAtlasCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 32;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    throw new Error('Failed to create 2D context for procedural unit atlas');
  }

  // Slot 0 (0..31, 0..31): Swarmer — high-contrast ember chitin silhouette
  ctx.save();
  ctx.translate(16, 16);
  ctx.beginPath();
  ctx.arc(0, 0, 11, 0, Math.PI * 2);
  ctx.fillStyle = '#3b0d14';
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(0, -9);
  ctx.lineTo(8, 0);
  ctx.lineTo(0, 9);
  ctx.lineTo(-8, 0);
  ctx.closePath();
  ctx.fillStyle = '#f97316';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, 3.8, 0, Math.PI * 2);
  ctx.fillStyle = '#fef08a';
  ctx.fill();
  ctx.restore();

  // Slot 1 (32..63, 0..31): Breaker / accent variant sharing the exact same atlas source
  ctx.save();
  ctx.translate(48, 16);
  ctx.beginPath();
  ctx.arc(0, 0, 12, 0, Math.PI * 2);
  ctx.fillStyle = '#450a0a';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, 8.5, 0, Math.PI * 2);
  ctx.fillStyle = '#ef4444';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(0, 0, 3.5, 0, Math.PI * 2);
  ctx.fillStyle = '#fecaca';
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

/**
 * PixiJS v8 main-thread renderer for Pylon Fall.
 * - Pre-allocated Particle pool inside ParticleContainer (zero per-frame add/remove)
 * - Explicit boundsArea & minimal dynamicProperties ({ position: true })
 * - Single procedural texture atlas
 * - Dirty-versioned static terrain & dynamic wall/building layers
 * - Laptop-friendly WASD/Arrow pan, wheel & trackpad/touch pinch zoom, and drag wall painting
 */
export class PixiSwarmRenderer implements RendererModule<SwarmWorldDelta> {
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
  private wallMaxHp: number;
  private lastAppliedWorldDelta: SwarmWorldDelta | null = null;
  private lastTerrainHash = -1;
  private latestTiles: Uint8Array | null = null;
  private latestBuildings: Uint8Array | null = null;

  private camX = 128 * TILE_PX * 0.5;
  private camY = 128 * TILE_PX * 0.5;
  private zoom = 0.7;
  private hasAutoCentered = false;

  private activeTool: PaintToolMode = 'place';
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
    this.wallMaxHp = Math.max(1, options.initialWallMaxHp);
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

    this.cursorGraphics = new Graphics();

    this.atlasCanvas = createProceduralUnitAtlasCanvas();
    this.atlasSource = new CanvasSource({
      resource: this.atlasCanvas,
      scaleMode: 'linear',
    });
    this.swarmerTexture = new Texture({
      source: this.atlasSource,
      frame: new Rectangle(0, 0, 32, 32),
    });

    this.worldContainer.addChild(this.terrainSprite);
    this.worldContainer.addChild(this.buildingsSprite);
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
      background: '#0b0f17',
      antialias: false,
      autoStart: false,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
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

  public setTool(tool: PaintToolMode): void {
    this.activeTool = tool;
    this.redrawHoverCursor();
  }

  public getTool(): PaintToolMode {
    return this.activeTool;
  }

  public setSessionLimits(maxUnits: number, wallMaxHp: number): void {
    this.wallMaxHp = Math.max(1, wallMaxHp);
    if (maxUnits !== this.poolCapacity) {
      this.rebuildParticlePool(
        maxUnits,
        this.mapWidth * TILE_PX,
        this.mapHeight * TILE_PX,
      );
    }
    this.lastAppliedWorldDelta = null;
    this.lastTerrainHash = -1;
    this.hasAutoCentered = false;
  }

  public centerOnCore(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;
    this.camX = worldW * 0.5;
    this.camY = worldH * 0.5;

    const viewW = Math.max(
      320,
      this.initialized
        ? this.app.screen.width
        : this.hostElement.clientWidth || window.innerWidth,
    );
    const viewH = Math.max(
      240,
      this.initialized
        ? this.app.screen.height
        : this.hostElement.clientHeight || window.innerHeight,
    );
    const fitZoom = Math.min(viewW / worldW, viewH / worldH) * 0.92;
    this.zoom = Math.max(MIN_ZOOM, Math.min(1.1, fitZoom));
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
      const invLen = moveX !== 0 && moveY !== 0 ? 0.70710678 : 1;
      const step = (PAN_SPEED_PX_PER_SEC / this.zoom) * dtSec * invLen;
      this.camX += moveX * step;
      this.camY += moveY * step;
      this.clampCamera();
      this.applyCameraTransform();
      this.refreshHoverFromLastPointer();
      return;
    }

    this.applyCameraTransform();
  }

  public render(frame: RenderFrame<SwarmWorldDelta>, alpha: number): void {
    if (!this.initialized || this.disposed) {
      return;
    }

    const clampedAlpha = alpha <= 0 ? 0 : alpha >= 1 ? 1 : alpha;
    const { meta, unitBuf } = frame;

    // 1. Apply dirty-versioned world/wall layers once per distinct delta object
    if (
      meta.worldDelta !== null &&
      meta.worldDelta !== this.lastAppliedWorldDelta
    ) {
      this.applyWorldDelta(meta.worldDelta);
      this.lastAppliedWorldDelta = meta.worldDelta;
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

    const unitScale = (TILE_PX * 0.78) / 32;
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

    // Keep particles above buildings and below hover cursor
    const cursorIndex = this.worldContainer.getChildIndex(this.cursorGraphics);
    this.worldContainer.addChildAt(container, cursorIndex);
  }

  private applyWorldDelta(delta: SwarmWorldDelta): void {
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
      this.lastTerrainHash = -1;
      this.hasAutoCentered = false;
    }

    this.latestTiles = delta.tiles;
    this.latestBuildings = delta.buildings;

    const terrainHash = hashUint8Sample(delta.tiles);
    if (terrainHash !== this.lastTerrainHash) {
      this.redrawTerrainLayer(delta.width, delta.height, delta.tiles);
      this.lastTerrainHash = terrainHash;
    }

    this.redrawBuildingsLayer(
      delta.width,
      delta.height,
      delta.buildings,
      delta.buildingHp,
      delta.coreHp,
      delta.coreMaxHp,
    );

    if (!this.hasAutoCentered) {
      this.hasAutoCentered = true;
      this.centerOnCore();
    }
    this.redrawHoverCursor();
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

    ctx.fillStyle = '#101620';
    ctx.fillRect(0, 0, pxW, pxH);

    // Subtle tile checkerboard + special terrain cells
    for (let ty = 0; ty < height; ty++) {
      const py = ty * TILE_PX;
      const rowOff = ty * width;
      for (let tx = 0; tx < width; tx++) {
        const px = tx * TILE_PX;
        const tile = tiles[rowOff + tx] ?? 0;

        if (tile === TILE_CLIFF) {
          ctx.fillStyle = '#252f3f';
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = '#38465d';
          ctx.fillRect(px + 1, py + 1, TILE_PX - 2, 4);
          ctx.fillStyle = '#0c1118';
          ctx.fillRect(px, py + TILE_PX - 3, TILE_PX, 3);
        } else if (tile === TILE_ORE) {
          ctx.fillStyle = '#18202c';
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = '#b47b19';
          ctx.fillRect(px + 3, py + 3, TILE_PX - 6, TILE_PX - 6);
          ctx.fillStyle = '#f5c451';
          ctx.fillRect(px + 5, py + 5, 4, 4);
          ctx.fillRect(px + 9, py + 8, 3, 3);
        } else if (tile === TILE_ROUGH) {
          ctx.fillStyle = '#18221e';
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = '#23312b';
          ctx.fillRect(px + 2, py + 2, 5, 4);
          ctx.fillRect(px + 9, py + 9, 4, 4);
        } else if (((tx + ty) & 1) === 0) {
          ctx.fillStyle = '#131b26';
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
        }
      }
    }

    // Subtle tactical border frame
    ctx.strokeStyle = '#263549';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, pxW - 2, pxH - 2);

    this.terrainSource.update();
  }

  private redrawBuildingsLayer(
    width: number,
    height: number,
    buildings: Uint8Array,
    buildingHp: Uint16Array,
    coreHp: number,
    coreMaxHp: number,
  ): void {
    const ctx = this.buildingsCanvas.getContext('2d');
    if (ctx === null) return;

    const pxW = width * TILE_PX;
    const pxH = height * TILE_PX;
    ctx.clearRect(0, 0, pxW, pxH);

    const wallMaxHp = this.wallMaxHp;
    const coreRatio = coreMaxHp > 0 ? Math.max(0, Math.min(1, coreHp / coreMaxHp)) : 1;

    for (let ty = 0; ty < height; ty++) {
      const py = ty * TILE_PX;
      const rowOff = ty * width;
      for (let tx = 0; tx < width; tx++) {
        const cell = rowOff + tx;
        const b = buildings[cell] ?? 0;
        if (b === 0) continue;

        const px = tx * TILE_PX;
        if (b === BUILDING_WALL) {
          const hp = buildingHp[cell] ?? wallMaxHp;
          const ratio = Math.max(0, Math.min(1, hp / wallMaxHp));
          let fill = '#4d7aa6';
          let topBevel = '#7eb2e0';
          let border = '#1f364d';

          if (ratio < 0.35) {
            fill = '#b91c1c';
            topBevel = '#f87171';
            border = '#450a0a';
          } else if (ratio < 0.7) {
            fill = '#c27011';
            topBevel = '#fbbf24';
            border = '#451a03';
          }

          ctx.fillStyle = border;
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = fill;
          ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
          ctx.fillStyle = topBevel;
          ctx.fillRect(px + 2, py + 2, TILE_PX - 4, 3);
        } else if (b === BUILDING_CORE) {
          ctx.fillStyle = '#082f49';
          ctx.fillRect(px, py, TILE_PX, TILE_PX);
          ctx.fillStyle = coreRatio > 0.35 ? '#0ea5e9' : '#f43f5e';
          ctx.fillRect(px + 1, py + 1, TILE_PX - 2, TILE_PX - 2);
          ctx.fillStyle = coreRatio > 0.35 ? '#bae6fd' : '#fecdd3';
          ctx.fillRect(px + 4, py + 4, TILE_PX - 8, TILE_PX - 8);
        }
      }
    }

    this.buildingsSource.update();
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
    const bld = this.latestBuildings?.[cell] ?? 0;

    let strokeColor = 0x38bdf8;
    if (this.activeTool === 'remove') {
      strokeColor = bld === BUILDING_WALL ? 0xf87171 : 0x64748b;
    } else if (tile === TILE_CLIFF || bld !== 0) {
      strokeColor = 0xf43f5e;
    }

    const px = this.hoverTileX * TILE_PX;
    const py = this.hoverTileY * TILE_PX;
    g.rect(px + 0.5, py + 0.5, TILE_PX - 1, TILE_PX - 1);
    g.stroke({ width: 1.5, color: strokeColor, alpha: 0.95 });
  }

  private clampCamera(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;
    const margin = 128;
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
    const targetRes = Math.min(window.devicePixelRatio || 1, 2);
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
      MIN_ZOOM,
      MAX_ZOOM,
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
    this.callbacks.onTileAction?.(tool, tx, ty);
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
    const sensitivity = event.ctrlKey ? 0.012 : 0.0014;
    const clampedDelta = Math.max(-240, Math.min(240, event.deltaY));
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
