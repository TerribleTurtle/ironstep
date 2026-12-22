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
  TextureSource,
} from 'pixi.js';
import { lerpQ10ToFloat } from '@terribleturtles/ironstep/runtime';
import type { PinchStepResult } from '@terribleturtles/ironstep/runtime';
import {
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from '@terribleturtles/ironstep/sim';
import type {
  RenderFrame,
  RendererModule,
} from '@terribleturtles/ironstep/sim';
import { computeReservedBlueprintCredits } from '../net/blueprintPlanner.ts';
import type {
  PendingBlueprint,
  PlacementFlashEvent,
  TeammateCursorState,
} from '../net/overlayTypes.ts';
import {
  BUILDING_CORE,
  BUILDING_NONE,
  MATCH_STATUS_ACTIVE,
  STANDARD_CONFIG,
  UNIT_FLAG_SLOWED,
  UNIT_KIND_COUNT,
  getBuildingDef,
} from '../sim/config.ts';
import type {
  MatchStatus,
  PlaceableBuildingId,
  SwarmHudTelemetry,
  SwarmSimConfig,
  SwarmWorldDelta,
} from '../sim/config.ts';
import type { InspectTileQueryRequest } from '../sim/inspect.ts';
import {
  evaluateBuildingPlacement,
  projectPowerNetworkWithBlueprints,
} from '../sim/placement.ts';
import type {
  PlacementEvaluation,
  ProjectedPowerNetwork,
} from '../sim/placement.ts';
import { CanvasInputController } from './CanvasInputController.ts';
import {
  clientToTile as projectClientToTile,
  computeSafeCenterCamera,
  computeSafeFitCamera,
  computeWorldContainerTransform,
  panCameraByClientDelta,
  zoomCameraAtClientPoint,
} from './camera.ts';
import type { CameraState, HudSafeInsets, ViewportMetrics } from './camera.ts';
import type {
  CanvasToolMode,
  PaintToolMode,
  PlacementFeedbackState,
  TileInspectSource,
} from './canvasInput.ts';
import { FxOverlay } from './fxOverlay.ts';
import {
  bakeBuildingsCanvas,
  bakeTerrainCanvas,
  computeCoreHpBarLayout,
  createArchetypeAtlasTextures,
  createOffscreenCanvas,
  createProceduralUnitAtlasCanvas,
  drawBackdropGraphics,
  drawCoreHpBarGraphics,
  drawPowerLinksGraphics,
  extractStarterOreCoords,
  shouldUploadBuildingsNow,
} from './proceduralBakers.ts';
import {
  MAX_ACTIVE_PLACEMENT_FLASHES,
  drawHoverCursorOverlay,
  drawPendingBlueprintsOverlay,
  drawTeammateOverlay,
} from './tacticalOverlay.ts';
import type { ActivePlacementFlash } from './tacticalOverlay.ts';
import {
  renderEdgeArrowsOverlay,
  renderTelegraphOverlay,
} from './telegraphOverlay.ts';
import {
  CAMERA_THEME,
  CURSOR_THEME,
  FX_RENDER_CONFIG,
  OFF_SCREEN_COORD,
  TILE_PX,
  UNIT_ATLAS_THEME,
  getUnitArchetypeTheme,
} from './theme.ts';

export type { CanvasToolMode, PaintToolMode };

export interface PixiRendererCallbacks {
  readonly onTileAction?: (
    tool: PaintToolMode,
    tileX: number,
    tileY: number,
    buildingId: PlaceableBuildingId,
  ) => void;
  readonly onTogglePause?: () => void;
  readonly onHoverTileChange?: (tileX: number, tileY: number) => void;
  readonly onTileInspectRequest?: (
    request: InspectTileQueryRequest | null,
    source: TileInspectSource,
  ) => void;
  readonly onSelectionChange?: (tool: CanvasToolMode, buildingId: PlaceableBuildingId) => void;
  readonly onPlacementFeedback?: (feedback: PlacementFeedbackState | null) => void;
  readonly onPlacementRejected?: () => void;
  readonly onRelaySevered?: () => void;
  readonly isReadOnly?: () => boolean;
  readonly isInputBlocked?: () => boolean;
}

export interface PixiRendererOptions extends PixiRendererCallbacks {
  readonly container: HTMLElement;
  readonly initialMaxUnits: number;
}

/**
 * Resize a dynamic PixiJS v8 `TextureSource` and synchronously expand/shrink its
 * `Texture` `orig`/`frame`/UVs so bound `Sprite`s render the full uncropped map
 * across both grow (`80 -> 128 -> 192`) and shrink (`192 -> 80`) transitions.
 */
export function syncResizedDynamicTexture(
  source: TextureSource,
  texture: Texture,
  pxW: number,
  pxH: number,
): void {
  const safeW = Math.max(1, Math.trunc(pxW));
  const safeH = Math.max(1, Math.trunc(pxH));
  source.resize(safeW, safeH, 1);
  texture.orig.x = 0;
  texture.orig.y = 0;
  texture.orig.width = safeW;
  texture.orig.height = safeH;
  texture.frame.x = 0;
  texture.frame.y = 0;
  texture.frame.width = safeW;
  texture.frame.height = safeH;
  texture.updateUvs();
  texture.update();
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
 * Create 3 pre-allocated ParticleContainers (Swarmer, Breaker, Runner) sharing one atlas
 * so all enemy sprites render in exactly 3 GPU draw calls with static UVs.
 */
export function createMultiArchetypeParticleContainers(
  textures: readonly Texture[],
  capacityPerArchetype: number,
  worldPxW: number,
  worldPxH: number,
): {
  readonly containers: readonly ParticleContainer[];
  readonly pools: readonly Particle[][];
} {
  const containers: ParticleContainer[] = [];
  const pools: Particle[][] = [];

  for (let k = 0; k < UNIT_KIND_COUNT; k++) {
    const tex = textures[k] ?? textures[0] ?? Texture.WHITE;
    const theme = getUnitArchetypeTheme(k);
    const unitScale = (TILE_PX * theme.scaleRatio) / UNIT_ATLAS_THEME.slotSize;
    const built = createPreallocatedParticleContainer(
      tex,
      capacityPerArchetype,
      worldPxW,
      worldPxH,
      unitScale,
    );
    containers.push(built.container);
    pools.push(built.pool);
  }

  return { containers, pools };
}

/**
 * PixiJS v8 main-thread renderer for Pylon Fall.
 * - 3 pre-allocated ParticleContainers (Swarmer, Breaker, Runner) sharing 1 atlas (3 draw calls)
 * - Explicit boundsArea & minimal dynamicProperties ({ position: true })
 * - Compact projectile / beam / splash / arc FX overlay styled via theme.ts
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
  private readonly backdropGraphics: Graphics;
  private readonly terrainCanvas: HTMLCanvasElement;
  private readonly terrainSource: CanvasSource;
  private readonly terrainTexture: Texture;
  private readonly terrainSprite: Sprite;

  private readonly buildingsCanvas: HTMLCanvasElement;
  private readonly buildingsSource: CanvasSource;
  private readonly buildingsTexture: Texture;
  private readonly buildingsSprite: Sprite;

  private readonly powerLinksGraphics: Graphics;
  private readonly coreHpGraphics: Graphics;
  private readonly telegraphGraphics: Graphics;
  private readonly fxGraphics: Graphics;
  private readonly pendingBlueprintsGraphics: Graphics;
  private readonly teammateOverlayGraphics: Graphics;
  private readonly cursorGraphics: Graphics;
  private readonly edgeArrowsGraphics: Graphics;
  private readonly vignetteGraphics: Graphics;

  private readonly atlasCanvas: HTMLCanvasElement;
  private readonly atlasSource: CanvasSource;
  private readonly archetypeTextures: readonly Texture[];

  private archetypeContainers: readonly ParticleContainer[] = [];
  private archetypePools: readonly Particle[][] = [];
  private readonly archetypeWriteCursors = new Int32Array(UNIT_KIND_COUNT);
  private readonly lastArchetypeCounts = new Int32Array(UNIT_KIND_COUNT);
  private poolCapacity = 0;

  private readonly fxOverlay = new FxOverlay();
  private hadActiveShakeOffset = false;

  // Pre-allocated slowed-unit halo marker coordinates [x0, y0, x1, y1, ...]
  private readonly slowMarkerCoords = new Float32Array(FX_RENDER_CONFIG.maxSlowMarkers * 2);
  private slowMarkerCount = 0;

  private readonly int32ViewCache = new WeakMap<ArrayBuffer, Int32Array>();
  private readonly input: CanvasInputController;

  private mapWidth = STANDARD_CONFIG.width;
  private mapHeight = STANDARD_CONFIG.height;
  private simConfig: SwarmSimConfig = STANDARD_CONFIG;
  private lastAppliedWorldDelta: SwarmWorldDelta | null = null;
  private pendingBuildingsDelta: SwarmWorldDelta | null = null;
  private lastBuildingsUploadMs = -1;
  private lastTerrainVersion = -1;
  private worldDeltaSeq = 0;
  private latestTiles: Uint8Array | null = null;
  private latestBuildings: Uint8Array | null = null;
  private latestBuildingPowerState: Uint8Array | null = null;
  private latestPowerLinks: Int32Array = new Int32Array(0);
  private projectedPowerNetwork: ProjectedPowerNetwork | null = null;
  private powerLinksVersion = 0;
  private lastPowerLinksRenderKey = '';
  private powerLinksHasGeometry = false;
  private latestCoreHp: number = STANDARD_CONFIG.coreMaxHp;
  private latestCoreMaxHp: number = STANDARD_CONFIG.coreMaxHp;
  private coreBarDirty = true;
  private latestCredits: number = STANDARD_CONFIG.startingCredits;
  private reservedCredits = 0;
  private latestWave = 1;
  private starterOreCoords: Int32Array = new Int32Array(0);
  private latestPortalCoords: Int32Array = new Int32Array(0);
  private latestPortalFrontMask: Uint8Array = new Uint8Array(0);
  private latestPortalPaths: Int32Array | null = null;
  private latestTick = 0;
  private latestNextBurstIndex = -1;
  private latestMatchStatus: MatchStatus = MATCH_STATUS_ACTIVE;
  private telegraphHasGeometry = false;
  private edgeArrowsHasGeometry = false;
  private rejectedFlashUntilMs = 0;
  private rejectedFeedbackUntilMs = 0;
  private rejectedFlashTileX = -1;
  private rejectedFlashTileY = -1;
  private rejectedPulseSeq = 0;
  private lastEmittedFeedbackKey = '';
  private lastEmittedInspectKey = '';
  private pendingBlueprints: readonly PendingBlueprint[] = [];
  private pendingBlueprintsHasGeometry = false;
  private teammateCursors: readonly TeammateCursorState[] = [];
  private placementFlashes: ActivePlacementFlash[] = [];
  private teammateOverlayHasGeometry = false;
  private prefersReducedMotion = false;

  private camX = STANDARD_CONFIG.width * TILE_PX * 0.5;
  private camY = STANDARD_CONFIG.height * TILE_PX * 0.5;
  private zoom: number = CAMERA_THEME.defaultZoom;
  private hudSafeInsets: HudSafeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  private hasAutoCentered = false;
  private userAdjustedCamera = false;
  private pendingResizeRecenter = false;

  private initialized = false;
  private disposed = false;

  public constructor(options: PixiRendererOptions) {
    this.hostElement = options.container;
    this.callbacks = options;
    this.app = new Application();
    this.worldContainer = new Container();
    this.worldContainer.eventMode = 'none';
    this.worldContainer.interactiveChildren = false;

    this.input = new CanvasInputController(options, {
      getMapWidth: () => this.mapWidth,
      getMapHeight: () => this.mapHeight,
      getCameraZoom: () => this.zoom,
      clientToTile: (clientX, clientY) => this.clientToTile(clientX, clientY),
      panCameraByClientDelta: (dx, dy) => this.applyCameraPanDelta(dx, dy),
      panCameraByWorldDelta: (dx, dy) => this.applyCameraWorldDelta(dx, dy),
      zoomCameraAtClientPoint: (clientX, clientY, factor) =>
        this.zoomAtClientPoint(clientX, clientY, factor),
      applyTwoFingerPinch: (pinch) => this.applyTwoFingerPinch(pinch),
      centerOnCore: () => this.centerOnCore(),
      onViewportResize: () => this.syncViewportSize(),
      isPlacementValid: (tx, ty, buildingId) => {
        const evaluation = this.evaluateHoverPlacement(tx, ty, buildingId);
        return evaluation === null || evaluation.valid;
      },
      notifyPlacementRejected: (tx, ty) => {
        const nowMs = performance.now();
        this.rejectedFlashUntilMs = nowMs + CURSOR_THEME.rejectFlashDurationMs;
        this.rejectedFeedbackUntilMs = nowMs + CURSOR_THEME.rejectFeedbackDurationMs;
        this.rejectedFlashTileX = tx;
        this.rejectedFlashTileY = ty;
        this.rejectedPulseSeq++;
        this.redrawHoverCursor(nowMs);
        this.callbacks.onPlacementRejected?.();
      },
      onHoverTileUpdated: (tx, ty) => {
        if (
          this.rejectedFeedbackUntilMs > 0 &&
          (tx !== this.rejectedFlashTileX || ty !== this.rejectedFlashTileY)
        ) {
          this.rejectedFeedbackUntilMs = 0;
        }
        this.redrawHoverCursor();
      },
      redrawHoverCursor: () => this.redrawHoverCursor(),
    });

    this.terrainCanvas = createOffscreenCanvas(
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
    this.terrainSource = new CanvasSource({
      resource: this.terrainCanvas,
      scaleMode: 'nearest',
    });
    this.terrainTexture = new Texture({
      source: this.terrainSource,
      dynamic: true,
    });
    this.terrainSprite = new Sprite(this.terrainTexture);

    this.buildingsCanvas = createOffscreenCanvas(
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
    this.buildingsSource = new CanvasSource({
      resource: this.buildingsCanvas,
      scaleMode: 'nearest',
    });
    this.buildingsTexture = new Texture({
      source: this.buildingsSource,
      dynamic: true,
    });
    this.buildingsSprite = new Sprite(this.buildingsTexture);

    this.backdropGraphics = new Graphics();
    this.powerLinksGraphics = new Graphics();
    this.coreHpGraphics = new Graphics();
    this.telegraphGraphics = new Graphics();
    this.fxGraphics = new Graphics();
    this.pendingBlueprintsGraphics = new Graphics();
    this.teammateOverlayGraphics = new Graphics();
    this.cursorGraphics = new Graphics();
    this.edgeArrowsGraphics = new Graphics();
    this.vignetteGraphics = new Graphics();

    this.atlasCanvas = createProceduralUnitAtlasCanvas();
    this.atlasSource = new CanvasSource({
      resource: this.atlasCanvas,
      scaleMode: 'linear',
    });
    this.archetypeTextures = createArchetypeAtlasTextures(this.atlasSource);

    this.worldContainer.addChild(this.backdropGraphics);
    this.worldContainer.addChild(this.terrainSprite);
    this.worldContainer.addChild(this.buildingsSprite);
    this.worldContainer.addChild(this.powerLinksGraphics);
    this.worldContainer.addChild(this.coreHpGraphics);
    this.worldContainer.addChild(this.telegraphGraphics);
    this.worldContainer.addChild(this.fxGraphics);
    this.worldContainer.addChild(this.pendingBlueprintsGraphics);
    this.worldContainer.addChild(this.teammateOverlayGraphics);
    this.worldContainer.addChild(this.cursorGraphics);

    drawBackdropGraphics(
      this.backdropGraphics,
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
    this.renderCoreHpBar();

    this.rebuildParticlePools(
      options.initialMaxUnits,
      this.mapWidth * TILE_PX,
      this.mapHeight * TILE_PX,
    );
  }

  public async init(): Promise<void> {
    if (this.initialized || this.disposed) {
      return;
    }

    const initWidth = Math.max(
      CAMERA_THEME.minViewportWidth,
      this.hostElement.clientWidth || window.innerWidth,
    );
    const initHeight = Math.max(
      CAMERA_THEME.minViewportHeight,
      this.hostElement.clientHeight || window.innerHeight,
    );

    await this.app.init({
      width: initWidth,
      height: initHeight,
      background: CAMERA_THEME.backgroundHex,
      antialias: false,
      autoStart: false,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, CAMERA_THEME.maxDevicePixelRatio),
      preference: 'webgpu',
      powerPreference: 'high-performance',
      eventMode: 'none',
      eventFeatures: {
        move: false,
        globalMove: false,
        click: false,
        wheel: false,
      },
    });

    if (this.disposed) {
      this.app.destroy({ removeView: true, releaseGlobalResources: true });
      return;
    }

    this.app.stage.eventMode = 'none';
    this.app.stage.interactiveChildren = false;
    this.app.canvas.tabIndex = 0;
    this.app.canvas.setAttribute('role', 'application');
    this.app.canvas.setAttribute('aria-label', 'Pylon Fall tactical arena');
    this.app.canvas.setAttribute(
      'aria-description',
      'Arrow keys move tile reticle, Enter places selected structure, Delete or Backspace erases, WASD pans camera.',
    );
    this.app.canvas.style.display = 'block';
    this.app.canvas.style.width = '100%';
    this.app.canvas.style.height = '100%';
    this.app.canvas.style.touchAction = 'none';
    this.app.canvas.style.userSelect = 'none';
    this.hostElement.appendChild(this.app.canvas);
    this.app.stage.addChild(this.worldContainer);
    this.app.stage.addChild(this.edgeArrowsGraphics);
    this.app.stage.addChild(this.vignetteGraphics);

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.prefersReducedMotion = window.matchMedia(
        '(prefers-reduced-motion: reduce)',
      ).matches;
    }

    this.initialized = true;
    this.input.attach(this.app.canvas, this.hostElement);
    this.fitArenaToViewport();
  }

  public getBackendName(): string {
    if (!this.initialized) return 'Init';
    const raw = this.app.renderer.name;
    if (raw === 'webgpu') return 'WebGPU';
    if (raw === 'webgl') return 'WebGL2';
    return raw.toUpperCase();
  }

  public setTool(tool: CanvasToolMode): void {
    this.input.setTool(tool);
  }

  public getTool(): CanvasToolMode {
    return this.input.getTool();
  }

  public setSelectedBuilding(buildingId: PlaceableBuildingId): void {
    this.input.setSelectedBuilding(buildingId);
  }

  public getSelectedBuilding(): PlaceableBuildingId {
    return this.input.getSelectedBuilding();
  }

  public setShakeEnabled(enabled: boolean): void {
    this.fxOverlay.setShakeEnabled(enabled);
    if (!enabled && this.initialized && this.hadActiveShakeOffset) {
      this.applyCameraTransform(performance.now());
    }
  }

  public setPendingBlueprints(blueprints: readonly PendingBlueprint[]): void {
    this.pendingBlueprints = blueprints;
    this.reservedCredits = computeReservedBlueprintCredits(
      blueprints,
      this.simConfig,
    );
    this.refreshProjectedPowerNetwork();
    this.pendingBlueprintsHasGeometry = drawPendingBlueprintsOverlay(
      this.pendingBlueprintsGraphics,
      this.pendingBlueprints,
      this.mapWidth,
      this.mapHeight,
      this.pendingBlueprintsHasGeometry,
    );
    if (this.input.hoverTileX >= 0 && this.input.hoverTileY >= 0) {
      this.redrawHoverCursor();
    }
  }

  public hasRemovableBuildingAt(tx: number, ty: number): boolean {
    if (
      this.latestBuildings === null ||
      tx < 0 ||
      ty < 0 ||
      tx >= this.mapWidth ||
      ty >= this.mapHeight
    ) {
      return false;
    }
    const bld = this.latestBuildings[ty * this.mapWidth + tx] ?? BUILDING_NONE;
    return getBuildingDef(bld).removable;
  }

  public setTeammateCursors(cursors: readonly TeammateCursorState[]): void {
    this.teammateCursors = cursors;
    this.renderTeammateOverlayLayer(performance.now());
  }

  public addPlacementFlashes(flashes: readonly PlacementFlashEvent[]): void {
    if (flashes.length === 0) return;
    const nowMs = performance.now();
    for (let i = 0; i < flashes.length; i++) {
      const f = flashes[i];
      if (f === undefined) continue;
      if (
        f.tileX < 0 ||
        f.tileY < 0 ||
        f.tileX >= this.mapWidth ||
        f.tileY >= this.mapHeight
      ) {
        continue;
      }
      this.placementFlashes.push({
        tileX: f.tileX,
        tileY: f.tileY,
        playerId: f.playerId,
        buildingId: f.buildingId,
        startMs: nowMs,
      });
    }
    if (this.placementFlashes.length > MAX_ACTIVE_PLACEMENT_FLASHES) {
      this.placementFlashes = this.placementFlashes.slice(
        this.placementFlashes.length - MAX_ACTIVE_PLACEMENT_FLASHES,
      );
    }
    this.renderTeammateOverlayLayer(nowMs);
  }

  public setHudSafeInsets(insets: HudSafeInsets): void {
    const next: HudSafeInsets = {
      top: Number.isFinite(insets.top) ? Math.max(0, insets.top) : 0,
      right: Number.isFinite(insets.right) ? Math.max(0, insets.right) : 0,
      bottom: Number.isFinite(insets.bottom) ? Math.max(0, insets.bottom) : 0,
      left: Number.isFinite(insets.left) ? Math.max(0, insets.left) : 0,
    };
    const unchanged =
      Math.abs(next.top - this.hudSafeInsets.top) < 0.5 &&
      Math.abs(next.right - this.hudSafeInsets.right) < 0.5 &&
      Math.abs(next.bottom - this.hudSafeInsets.bottom) < 0.5 &&
      Math.abs(next.left - this.hudSafeInsets.left) < 0.5;
    if (unchanged) {
      if (this.pendingResizeRecenter && !this.userAdjustedCamera) {
        this.pendingResizeRecenter = false;
      }
      return;
    }
    this.hudSafeInsets = next;
    if (
      this.initialized &&
      (!this.hasAutoCentered || !this.userAdjustedCamera)
    ) {
      this.pendingResizeRecenter = false;
      this.fitArenaToViewport();
    } else if (this.userAdjustedCamera) {
      this.pendingResizeRecenter = false;
    }
  }

  public setSessionConfig(config: SwarmSimConfig): void {
    this.simConfig = config;
    this.latestCredits = config.startingCredits;
    this.latestCoreHp = config.coreMaxHp;
    this.latestCoreMaxHp = config.coreMaxHp;
    this.coreBarDirty = true;
    this.setSessionLimits(config.maxUnits);
  }

  public setSessionLimits(maxUnits: number): void {
    if (maxUnits !== this.poolCapacity) {
      this.rebuildParticlePools(
        maxUnits,
        this.mapWidth * TILE_PX,
        this.mapHeight * TILE_PX,
      );
    }
    this.lastAppliedWorldDelta = null;
    this.pendingBuildingsDelta = null;
    this.lastBuildingsUploadMs = -1;
    this.lastTerrainVersion = -1;
    this.worldDeltaSeq = 0;
    this.lastEmittedInspectKey = '';
    this.latestBuildingPowerState = null;
    this.latestPowerLinks = new Int32Array(0);
    this.projectedPowerNetwork = null;
    this.powerLinksVersion++;
    this.lastPowerLinksRenderKey = '';
    if (this.powerLinksHasGeometry) {
      this.powerLinksGraphics.clear();
      this.powerLinksHasGeometry = false;
    }
    this.starterOreCoords = new Int32Array(0);
    this.latestPortalCoords = new Int32Array(0);
    this.latestPortalFrontMask = new Uint8Array(0);
    this.latestPortalPaths = null;
    this.latestTick = 0;
    this.latestWave = 1;
    this.latestNextBurstIndex = -1;
    this.latestMatchStatus = MATCH_STATUS_ACTIVE;
    this.coreBarDirty = true;
    this.rejectedFlashUntilMs = 0;
    this.rejectedFeedbackUntilMs = 0;
    this.rejectedFlashTileX = -1;
    this.rejectedFlashTileY = -1;
    this.slowMarkerCount = 0;
    this.fxOverlay.reset(this.fxGraphics, this.vignetteGraphics);
    if (this.telegraphHasGeometry) {
      this.telegraphGraphics.clear();
      this.telegraphHasGeometry = false;
    }
    if (this.edgeArrowsHasGeometry) {
      this.edgeArrowsGraphics.clear();
      this.edgeArrowsHasGeometry = false;
    }
    this.pendingBlueprints = [];
    this.reservedCredits = 0;
    if (this.pendingBlueprintsHasGeometry) {
      this.pendingBlueprintsGraphics.clear();
      this.pendingBlueprintsHasGeometry = false;
    }
    this.teammateCursors = [];
    this.placementFlashes = [];
    if (this.teammateOverlayHasGeometry) {
      this.teammateOverlayGraphics.clear();
      this.teammateOverlayHasGeometry = false;
    }
    if (this.initialized && this.hadActiveShakeOffset) {
      this.applyCameraTransform(performance.now());
    }
    this.emitPlacementFeedback(null);
    this.hasAutoCentered = false;
    this.userAdjustedCamera = false;
  }

  public fitArenaToViewport(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;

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
    const fit = computeSafeFitCamera(
      worldW,
      worldH,
      viewW,
      viewH,
      this.hudSafeInsets,
      CAMERA_THEME.fitZoomMargin,
      CAMERA_THEME.minZoom,
      CAMERA_THEME.fitZoomMax,
    );
    this.camX = fit.camX;
    this.camY = fit.camY;
    this.zoom = fit.zoom;
    this.userAdjustedCamera = false;
    this.pendingResizeRecenter = false;
    this.applyCameraTransform();
    this.input.refreshHoverFromLastPointer();
  }

  public centerOnCore(): void {
    const worldW = this.mapWidth * TILE_PX;
    const worldH = this.mapHeight * TILE_PX;
    const centered = computeSafeCenterCamera(
      worldW,
      worldH,
      this.hudSafeInsets,
      this.zoom,
    );
    this.camX = centered.camX;
    this.camY = centered.camY;
    this.clampCamera();
    this.applyCameraTransform();
    this.input.refreshHoverFromLastPointer();
  }

  public cancelActiveInteraction(): boolean {
    return this.input.cancelActiveInteraction();
  }

  public updateCamera(dtSec: number): void {
    if (!this.initialized || this.disposed) return;
    this.input.updateCamera(dtSec);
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

    // 0. Track live tick, credits, Core HP, wave & directional telegraph telemetry from HUD payload
    this.latestTick = meta.tick;
    let cursorNeedsRedraw = false;
    let coreHpChanged = false;
    if (meta.hud !== undefined) {
      if (meta.hud.credits !== this.latestCredits) {
        this.latestCredits = meta.hud.credits;
        cursorNeedsRedraw = true;
      }
      if (
        meta.hud.coreHp !== this.latestCoreHp ||
        meta.hud.coreMaxHp !== this.latestCoreMaxHp
      ) {
        const coreAliveChanged =
          (this.latestCoreHp > 0) !== (meta.hud.coreHp > 0);
        this.latestCoreHp = meta.hud.coreHp;
        this.latestCoreMaxHp = meta.hud.coreMaxHp;
        this.coreBarDirty = true;
        coreHpChanged = true;
        if (coreAliveChanged && this.pendingBlueprints.length > 0) {
          this.refreshProjectedPowerNetwork();
          cursorNeedsRedraw = true;
        }
      }
      this.latestWave = meta.hud.wave;
      this.latestNextBurstIndex = meta.hud.nextBurstIndex;
      this.latestMatchStatus = meta.hud.matchStatus;
    }

    // 1. Apply dirty-versioned terrain (once per map) and dirty/throttled building updates
    if (
      meta.worldDelta !== null &&
      meta.worldDelta !== this.lastAppliedWorldDelta
    ) {
      this.applyWorldDelta(meta.worldDelta, nowMs);
      this.lastAppliedWorldDelta = meta.worldDelta;
      cursorNeedsRedraw = false;
    } else if (
      this.pendingBuildingsDelta !== null &&
      shouldUploadBuildingsNow(false, nowMs, this.lastBuildingsUploadMs)
    ) {
      const pending = this.pendingBuildingsDelta;
      this.pendingBuildingsDelta = null;
      this.flushBuildingsUpload(pending, nowMs);
    }

    if (this.coreBarDirty) {
      this.renderCoreHpBar();
    }

    if (this.rejectedFlashUntilMs > 0) {
      cursorNeedsRedraw = true;
      if (nowMs >= this.rejectedFlashUntilMs) {
        this.rejectedFlashUntilMs = 0;
      }
    }
    if (this.rejectedFeedbackUntilMs > 0 && nowMs >= this.rejectedFeedbackUntilMs) {
      this.rejectedFeedbackUntilMs = 0;
      cursorNeedsRedraw = true;
    }
    if (cursorNeedsRedraw && (this.input.hoverTileX >= 0 || this.rejectedFlashTileX >= 0)) {
      this.redrawHoverCursor(nowMs);
      if (this.rejectedFlashUntilMs === 0 && this.rejectedFeedbackUntilMs === 0) {
        this.rejectedFlashTileX = -1;
        this.rejectedFlashTileY = -1;
      }
    } else if (coreHpChanged && this.input.hoverTileX >= 0) {
      this.emitTileInspection();
    }

    // 2. Ingest per-tick compact projectile/FX events (clear on rewind or timeline jump;
    //    gate trauma shake, vignette & relay alerts strictly on live forward steps)
    this.fxOverlay.syncTickAndIngest(
      meta.tick,
      meta.fxEvents,
      nowMs,
      this.prefersReducedMotion,
      this.callbacks.onRelaySevered,
    );

    // 2b. Decay camera trauma smoothly and apply visual-only shake offset when active
    this.fxOverlay.decayTrauma(nowMs);
    if (this.fxOverlay.hasActiveTrauma() || this.hadActiveShakeOffset) {
      this.applyCameraTransform(nowMs);
    }

    // 3. Interpolate active units from single prev+curr buffer into 3 archetype ParticleContainers
    const activeCount = Math.min(meta.activeUnits, this.poolCapacity);
    const requiredBytes = activeCount * UNIT_STRIDE_BYTES;
    const writeCursors = this.archetypeWriteCursors;
    writeCursors.fill(0);
    let slowCount = 0;
    const maxSlowMarkers = FX_RENDER_CONFIG.maxSlowMarkers;
    const slowCoords = this.slowMarkerCoords;

    if (activeCount > 0 && unitBuf.byteLength >= requiredBytes) {
      let view = this.int32ViewCache.get(unitBuf);
      if (view === undefined || view.buffer !== unitBuf) {
        view = new Int32Array(unitBuf);
        this.int32ViewCache.set(unitBuf, view);
      }

      const pools = this.archetypePools;

      for (let i = 0; i < activeCount; i++) {
        const base = i * UNIT_STRIDE_I32;
        const prevX = view[base] ?? 0;
        const prevY = view[base + 1] ?? 0;
        const currX = view[base + 2] ?? 0;
        const currY = view[base + 3] ?? 0;
        const kindAndFlags = view[base + 4] ?? 0;
        const rawKind = kindAndFlags & 0xff;
        const kindIdx = rawKind >= 0 && rawKind < UNIT_KIND_COUNT ? rawKind : 0;

        const pool = pools[kindIdx];
        const slot = writeCursors[kindIdx] ?? 0;
        if (pool === undefined || slot >= this.poolCapacity) {
          continue;
        }
        const p = pool[slot];
        if (p === undefined) {
          continue;
        }

        const xPx = lerpQ10ToFloat(prevX, currX, clampedAlpha, TILE_PX);
        const yPx = lerpQ10ToFloat(prevY, currY, clampedAlpha, TILE_PX);
        p.x = xPx;
        p.y = yPx;
        writeCursors[kindIdx] = slot + 1;

        if (((kindAndFlags >> 8) & UNIT_FLAG_SLOWED) !== 0 && slowCount < maxSlowMarkers) {
          const sOff = slowCount * 2;
          slowCoords[sOff] = xPx;
          slowCoords[sOff + 1] = yPx;
          slowCount++;
        }
      }
    }
    this.slowMarkerCount = slowCount;

    // Hide any retired slots per archetype without calling removeParticle()
    for (let k = 0; k < UNIT_KIND_COUNT; k++) {
      const nextCount = writeCursors[k] ?? 0;
      const prevCount = this.lastArchetypeCounts[k] ?? 0;
      if (nextCount < prevCount) {
        const pool = this.archetypePools[k];
        if (pool !== undefined) {
          for (let i = nextCount; i < prevCount; i++) {
            const p = pool[i];
            if (p !== undefined) {
              p.x = OFF_SCREEN_COORD;
              p.y = OFF_SCREEN_COORD;
            }
          }
        }
      }
      const container = this.archetypeContainers[k];
      if (container !== undefined) {
        container.visible = nextCount > 0;
      }
      this.lastArchetypeCounts[k] = nextCount;
    }

    // 4. Redraw pulsing portal beacons, animated flow-path threat chevrons & off-screen arrows
    this.telegraphHasGeometry = renderTelegraphOverlay(
      this.telegraphGraphics,
      {
        mapWidth: this.mapWidth,
        mapHeight: this.mapHeight,
        portalCoords: this.latestPortalCoords,
        portalFrontMask: this.latestPortalFrontMask,
        portalPaths: this.latestPortalPaths,
        starterOreCoords: this.starterOreCoords,
        latestBuildings: this.latestBuildings,
        latestWave: this.latestWave,
        latestTick: this.latestTick,
        latestNextBurstIndex: this.latestNextBurstIndex,
        latestMatchStatus: this.latestMatchStatus,
        prefersReducedMotion: this.prefersReducedMotion,
        nowMs,
      },
      this.telegraphHasGeometry,
    );
    this.edgeArrowsHasGeometry = renderEdgeArrowsOverlay(
      this.edgeArrowsGraphics,
      {
        mapWidth: this.mapWidth,
        mapHeight: this.mapHeight,
        portalCoords: this.latestPortalCoords,
        portalFrontMask: this.latestPortalFrontMask,
        latestTick: this.latestTick,
        latestNextBurstIndex: this.latestNextBurstIndex,
        latestMatchStatus: this.latestMatchStatus,
        camera: this.getCameraState(),
        screenWidth: this.app.screen.width,
        screenHeight: this.app.screen.height,
        hudSafeInsets: this.hudSafeInsets,
        prefersReducedMotion: this.prefersReducedMotion,
        nowMs,
      },
      this.edgeArrowsHasGeometry,
    );

    // 5. Redraw transient projectile/beam/splash/arc/combat FX, slow halos, teammate cursors/flashes & Core-hit danger vignette
    this.fxOverlay.renderFx(
      this.fxGraphics,
      nowMs,
      this.slowMarkerCoords,
      this.slowMarkerCount,
    );
    this.renderTeammateOverlayLayer(nowMs);
    this.fxOverlay.renderVignette(
      this.vignetteGraphics,
      nowMs,
      this.app.screen.width,
      this.app.screen.height,
    );

    this.app.renderer.render(this.app.stage);
  }

  /** Render current stage even before the first simulation frame arrives. */
  public renderIdle(): void {
    if (!this.initialized || this.disposed) return;
    if (
      this.teammateCursors.length > 0 ||
      this.placementFlashes.length > 0 ||
      this.teammateOverlayHasGeometry
    ) {
      this.renderTeammateOverlayLayer(performance.now());
    }
    this.app.renderer.render(this.app.stage);
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.input.detach();

    for (let i = 0; i < this.archetypeContainers.length; i++) {
      const c = this.archetypeContainers[i];
      if (c !== undefined) {
        c.destroy();
      }
    }
    this.archetypeContainers = [];
    this.archetypePools = [];

    this.backdropGraphics.destroy();
    this.powerLinksGraphics.destroy();
    this.coreHpGraphics.destroy();
    this.telegraphGraphics.destroy();
    this.fxGraphics.destroy();
    this.pendingBlueprintsGraphics.destroy();
    this.teammateOverlayGraphics.destroy();
    this.cursorGraphics.destroy();
    this.edgeArrowsGraphics.destroy();
    this.vignetteGraphics.destroy();
    this.terrainSprite.destroy();
    this.buildingsSprite.destroy();
    this.worldContainer.destroy();
    this.terrainTexture.destroy(true);
    this.buildingsTexture.destroy(true);
    for (let i = 0; i < this.archetypeTextures.length; i++) {
      this.archetypeTextures[i]?.destroy(false);
    }
    this.atlasSource.destroy();

    if (this.initialized) {
      this.app.destroy({ removeView: true, releaseGlobalResources: true });
      this.initialized = false;
    }
  }

  private rebuildParticlePools(
    maxUnits: number,
    worldPxW: number,
    worldPxH: number,
  ): void {
    const capacity = Math.max(1, maxUnits | 0);
    for (let i = 0; i < this.archetypeContainers.length; i++) {
      const c = this.archetypeContainers[i];
      if (c !== undefined) {
        this.worldContainer.removeChild(c);
        c.destroy();
      }
    }

    const { containers, pools } = createMultiArchetypeParticleContainers(
      this.archetypeTextures,
      capacity,
      worldPxW,
      worldPxH,
    );

    this.archetypeContainers = containers;
    this.archetypePools = pools;
    this.poolCapacity = capacity;
    this.lastArchetypeCounts.fill(0);

    // Keep all 3 enemy ParticleContainers above buildings/power-links and below FX & cursor
    const fxIndex = this.worldContainer.getChildIndex(this.fxGraphics);
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      if (c !== undefined) {
        c.visible = false;
        this.worldContainer.addChildAt(c, fxIndex + i);
      }
    }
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
      syncResizedDynamicTexture(this.terrainSource, this.terrainTexture, pxW, pxH);

      this.buildingsCanvas.width = pxW;
      this.buildingsCanvas.height = pxH;
      syncResizedDynamicTexture(this.buildingsSource, this.buildingsTexture, pxW, pxH);

      drawBackdropGraphics(this.backdropGraphics, pxW, pxH);
      this.coreBarDirty = true;

      for (let i = 0; i < this.archetypeContainers.length; i++) {
        const c = this.archetypeContainers[i];
        if (c !== undefined) {
          c.boundsArea = new Rectangle(0, 0, pxW, pxH);
        }
      }
      this.lastTerrainVersion = -1;
      this.lastBuildingsUploadMs = -1;
      this.hasAutoCentered = false;
      this.input.clampKeyboardReticleToMap(this.mapWidth, this.mapHeight);
    }

    const terrainVersionChanged = delta.terrainVersion !== this.lastTerrainVersion;
    if (delta.tiles !== null) {
      this.latestTiles = delta.tiles;
      if (dimensionsChanged || terrainVersionChanged) {
        if (bakeTerrainCanvas(this.terrainCanvas, delta.width, delta.height, delta.tiles)) {
          this.terrainSource.update();
        }
        this.starterOreCoords = extractStarterOreCoords(
          delta.width,
          delta.height,
          delta.tiles,
        );
        this.lastTerrainVersion = delta.terrainVersion;
      }
    }

    this.worldDeltaSeq = (this.worldDeltaSeq + 1) >>> 0;
    this.latestBuildings = delta.buildings;
    this.latestBuildingPowerState = delta.buildingPowerState;
    this.latestPowerLinks = delta.powerLinks;
    this.powerLinksVersion++;
    if (
      delta.coreHp !== this.latestCoreHp ||
      delta.coreMaxHp !== this.latestCoreMaxHp
    ) {
      this.latestCoreHp = delta.coreHp;
      this.latestCoreMaxHp = delta.coreMaxHp;
      this.coreBarDirty = true;
    }
    if (this.pendingBlueprints.length > 0) {
      this.refreshProjectedPowerNetwork();
    } else if (this.projectedPowerNetwork !== null) {
      this.projectedPowerNetwork = null;
    }
    this.latestPortalCoords = delta.portalCoords;
    if (delta.portalFrontMask !== undefined) {
      this.latestPortalFrontMask = delta.portalFrontMask;
    }
    if (delta.portalPaths !== undefined && delta.portalPaths !== null) {
      this.latestPortalPaths = delta.portalPaths;
    } else if (dimensionsChanged || terrainVersionChanged) {
      this.latestPortalPaths = null;
    }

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
      this.fitArenaToViewport();
    }
    this.redrawHoverCursor(nowMs);
  }

  private flushBuildingsUpload(delta: SwarmWorldDelta, nowMs: number): void {
    if (
      bakeBuildingsCanvas(
        this.buildingsCanvas,
        delta.width,
        delta.height,
        delta.buildings,
        delta.buildingHp,
        delta.buildingMaxHp,
        delta.buildingPowerState,
        delta.buildingCapacitor,
        delta.coreHp,
        delta.coreMaxHp,
      )
    ) {
      this.buildingsSource.update();
    }
    this.lastBuildingsUploadMs = nowMs;
  }

  private refreshProjectedPowerNetwork(): void {
    this.powerLinksVersion++;
    if (
      this.pendingBlueprints.length === 0 ||
      this.latestTiles === null ||
      this.latestBuildings === null
    ) {
      this.projectedPowerNetwork = null;
      return;
    }
    this.projectedPowerNetwork = projectPowerNetworkWithBlueprints(
      this.latestTiles,
      this.latestBuildings,
      this.mapWidth,
      this.mapHeight,
      this.mapWidth >> 1,
      this.mapHeight >> 1,
      this.latestCoreHp,
      this.pendingBlueprints,
    );
  }

  private resolvePowerLinkFocusCell(
    hoverTileX: number,
    hoverTileY: number,
    buildings: Uint8Array,
  ): number {
    if (
      hoverTileX < 0 ||
      hoverTileY < 0 ||
      hoverTileX >= this.mapWidth ||
      hoverTileY >= this.mapHeight
    ) {
      return -1;
    }
    const cell = hoverTileY * this.mapWidth + hoverTileX;
    const bld = buildings[cell] ?? BUILDING_NONE;
    if (bld === BUILDING_NONE) {
      return -1;
    }
    if (getBuildingDef(bld).isPowerSource) {
      const coreX = this.mapWidth >> 1;
      const coreY = this.mapHeight >> 1;
      return coreY * this.mapWidth + coreX;
    }
    return cell;
  }

  private redrawPowerLinks(suppressForPreview: boolean): void {
    const projected = this.projectedPowerNetwork;
    const powerLinks =
      projected !== null ? projected.powerLinks : this.latestPowerLinks;
    const buildings =
      projected !== null ? projected.buildings : this.latestBuildings;
    const focusCell =
      suppressForPreview || buildings === null || powerLinks.length < 2
        ? -1
        : this.resolvePowerLinkFocusCell(
            this.input.hoverTileX,
            this.input.hoverTileY,
            buildings,
          );
    const key =
      focusCell < 0
        ? ''
        : `${this.powerLinksVersion}|${this.mapWidth}|${focusCell}`;
    if (
      key === this.lastPowerLinksRenderKey &&
      (focusCell >= 0 || !this.powerLinksHasGeometry)
    ) {
      return;
    }
    this.lastPowerLinksRenderKey = key;
    this.powerLinksHasGeometry = drawPowerLinksGraphics(
      this.powerLinksGraphics,
      this.mapWidth,
      powerLinks,
      focusCell,
    );
  }

  private renderCoreHpBar(): void {
    this.coreBarDirty = false;
    const layout = computeCoreHpBarLayout(
      this.mapWidth,
      this.mapHeight,
      this.simConfig.coreHalfExtent,
      this.latestCoreHp,
      this.latestCoreMaxHp,
    );
    drawCoreHpBarGraphics(this.coreHpGraphics, layout);
  }

  private evaluateHoverPlacement(
    tx: number,
    ty: number,
    buildingId: PlaceableBuildingId,
  ): PlacementEvaluation | null {
    if (
      this.latestTiles === null ||
      this.latestBuildings === null ||
      this.latestBuildingPowerState === null
    ) {
      return null;
    }
    const effectiveCredits = Math.max(0, this.latestCredits - this.reservedCredits);
    return evaluateBuildingPlacement(
      this.latestTiles,
      this.latestBuildings,
      this.latestBuildingPowerState,
      this.mapWidth,
      this.mapHeight,
      this.mapWidth >> 1,
      this.mapHeight >> 1,
      this.latestCoreHp,
      effectiveCredits,
      this.simConfig,
      tx,
      ty,
      buildingId,
      this.projectedPowerNetwork ?? undefined,
    );
  }

  private findPendingBlueprintAt(
    tx: number,
    ty: number,
  ): PendingBlueprint | null {
    for (let i = this.pendingBlueprints.length - 1; i >= 0; i--) {
      const bp = this.pendingBlueprints[i];
      if (bp !== undefined && bp.tileX === tx && bp.tileY === ty) {
        return bp;
      }
    }
    return null;
  }

  private emitTileInspection(): void {
    if (this.callbacks.onTileInspectRequest === undefined) {
      return;
    }
    const hoverTileX = this.input.hoverTileX;
    const hoverTileY = this.input.hoverTileY;
    const source: TileInspectSource = this.input.isKeyboardReticleActive
      ? 'keyboard'
      : 'pointer';
    if (
      hoverTileX < 0 ||
      hoverTileY < 0 ||
      hoverTileX >= this.mapWidth ||
      hoverTileY >= this.mapHeight
    ) {
      if (this.lastEmittedInspectKey !== '') {
        this.lastEmittedInspectKey = '';
        this.callbacks.onTileInspectRequest(null, source);
      }
      return;
    }
    const hoveredBp = this.findPendingBlueprintAt(hoverTileX, hoverTileY);
    const bpKey =
      hoveredBp === null
        ? 'none'
        : `${hoveredBp.tool}:${hoveredBp.buildingId}:${hoveredBp.playerId}:${hoveredBp.plannerName}:${hoveredBp.paused ? 1 : 0}`;
    const cell = hoverTileY * this.mapWidth + hoverTileX;
    const isCoreTile =
      (this.latestBuildings?.[cell] ?? BUILDING_NONE) === BUILDING_CORE;
    const coreKey = isCoreTile
      ? `${this.latestCoreHp}|${this.latestCoreMaxHp}`
      : 'noncore';
    const key = `${source}|${hoverTileX}|${hoverTileY}|${this.worldDeltaSeq}|${coreKey}|${bpKey}`;
    if (key === this.lastEmittedInspectKey) {
      return;
    }
    this.lastEmittedInspectKey = key;
    this.callbacks.onTileInspectRequest(
      {
        kind: 'inspectTile',
        tileX: hoverTileX,
        tileY: hoverTileY,
        plannedBlueprint:
          hoveredBp === null
            ? null
            : {
                tool: hoveredBp.tool,
                buildingId: hoveredBp.buildingId,
                playerId: hoveredBp.playerId,
                plannerName: hoveredBp.plannerName,
                paused: hoveredBp.paused,
              },
      },
      source,
    );
  }

  private emitPlacementFeedback(feedback: PlacementFeedbackState | null): void {
    const key =
      feedback === null
        ? ''
        : `${feedback.tone}|${feedback.message}|${feedback.pulseSeq}`;
    if (key === this.lastEmittedFeedbackKey) {
      return;
    }
    this.lastEmittedFeedbackKey = key;
    this.callbacks.onPlacementFeedback?.(feedback);
  }

  private redrawHoverCursor(nowMs: number = performance.now()): void {
    const hoverTileX = this.input.hoverTileX;
    const hoverTileY = this.input.hoverTileY;
    const activeTool = this.input.getTool();
    const selectedBuildingId = this.input.getSelectedBuilding();
    const inBounds =
      hoverTileX >= 0 &&
      hoverTileY >= 0 &&
      hoverTileX < this.mapWidth &&
      hoverTileY < this.mapHeight;

    if (inBounds) {
      this.emitTileInspection();
    }

    const hoveredBuildingId = inBounds
      ? (this.latestBuildings?.[hoverTileY * this.mapWidth + hoverTileX] ??
        BUILDING_NONE)
      : BUILDING_NONE;
    const hasPlannedBuildAtHover =
      inBounds &&
      activeTool === 'remove' &&
      this.findPendingBlueprintAt(hoverTileX, hoverTileY)?.tool === 'place';
    const evaluation =
      inBounds && activeTool === 'place'
        ? this.evaluateHoverPlacement(hoverTileX, hoverTileY, selectedBuildingId)
        : null;
    const hasPreviewLinks =
      evaluation !== null && evaluation.previewLinks.length > 0;
    this.redrawPowerLinks(hasPreviewLinks);

    const result = drawHoverCursorOverlay(this.cursorGraphics, {
      mapWidth: this.mapWidth,
      mapHeight: this.mapHeight,
      hoverTileX,
      hoverTileY,
      activeTool,
      selectedBuildingId,
      hoveredBuildingId,
      hasPlannedBuildAtHover,
      evaluation,
      keyboardReticleActive: this.input.isKeyboardReticleActive,
      rejectedFlashUntilMs: this.rejectedFlashUntilMs,
      rejectedFeedbackUntilMs: this.rejectedFeedbackUntilMs,
      rejectedFlashTileX: this.rejectedFlashTileX,
      rejectedFlashTileY: this.rejectedFlashTileY,
      rejectedPulseSeq: this.rejectedPulseSeq,
      prefersReducedMotion: this.prefersReducedMotion,
      nowMs,
    });

    if (result.feedbackAction === 'clear') {
      this.emitPlacementFeedback(null);
    } else if (result.feedbackAction === 'set') {
      this.emitPlacementFeedback(result.feedback);
    }

    if (!inBounds) {
      this.emitTileInspection();
    }
  }

  private renderTeammateOverlayLayer(nowMs: number): void {
    this.teammateOverlayHasGeometry = drawTeammateOverlay(
      this.teammateOverlayGraphics,
      this.teammateCursors,
      this.placementFlashes,
      this.latestBuildings,
      this.mapWidth,
      this.mapHeight,
      this.prefersReducedMotion,
      nowMs,
      this.teammateOverlayHasGeometry,
    );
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
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const fallbackW = vv !== null && vv !== undefined ? Math.round(vv.width) : window.innerWidth;
    const fallbackH = vv !== null && vv !== undefined ? Math.round(vv.height) : window.innerHeight;
    const targetW = Math.max(1, Math.round(this.hostElement.clientWidth || fallbackW));
    const targetH = Math.max(1, Math.round(this.hostElement.clientHeight || fallbackH));
    const targetRes = Math.min(
      window.devicePixelRatio || 1,
      CAMERA_THEME.maxDevicePixelRatio,
    );
    let sizeChanged = false;
    if (
      Math.round(this.app.screen.width) !== targetW ||
      Math.round(this.app.screen.height) !== targetH ||
      this.app.renderer.resolution !== targetRes
    ) {
      sizeChanged = true;
      this.app.renderer.resize(targetW, targetH, targetRes);
      this.app.canvas.style.width = '100%';
      this.app.canvas.style.height = '100%';
    }
    if (sizeChanged && !this.userAdjustedCamera) {
      this.pendingResizeRecenter = true;
      this.fitArenaToViewport();
      return;
    }
    this.applyCameraTransform();
    this.input.refreshHoverFromLastPointer();
  }

  private applyCameraTransform(nowMs: number = performance.now()): void {
    // PixiJS v8 `app.screen.width/height` are already logical CSS pixels (never divide by resolution).
    const transform = computeWorldContainerTransform(
      this.getCameraState(),
      this.app.screen.width,
      this.app.screen.height,
    );
    const shake = this.fxOverlay.computeShakeOffset(nowMs, this.prefersReducedMotion);
    this.hadActiveShakeOffset = shake.dx !== 0 || shake.dy !== 0;
    this.worldContainer.scale.set(transform.scale);
    this.worldContainer.position.set(transform.x + shake.dx, transform.y + shake.dy);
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
    this.userAdjustedCamera = true;
    this.pendingResizeRecenter = false;
    this.clampCamera();
    this.applyCameraTransform();
    this.input.refreshHoverFromLastPointer();
  }

  private applyCameraWorldDelta(dxWorld: number, dyWorld: number): void {
    this.camX += dxWorld;
    this.camY += dyWorld;
    this.userAdjustedCamera = true;
    this.pendingResizeRecenter = false;
    this.clampCamera();
    this.applyCameraTransform();
    this.input.refreshHoverFromLastPointer();
  }

  private applyCameraPanDelta(dx: number, dy: number): void {
    const next = panCameraByClientDelta(
      this.getCameraState(),
      dx,
      dy,
      this.getViewportMetrics(),
    );
    this.camX = next.camX;
    this.camY = next.camY;
    this.userAdjustedCamera = true;
    this.pendingResizeRecenter = false;
    this.clampCamera();
    this.applyCameraTransform();
    this.input.refreshHoverFromLastPointer();
  }

  private applyTwoFingerPinch(pinch: PinchStepResult): void {
    const next = panCameraByClientDelta(
      this.getCameraState(),
      pinch.panDx,
      pinch.panDy,
      this.getViewportMetrics(),
    );
    this.camX = next.camX;
    this.camY = next.camY;
    this.userAdjustedCamera = true;
    this.pendingResizeRecenter = false;
    this.clampCamera();
    const prevZoom = this.zoom;
    this.zoomAtClientPoint(pinch.midX, pinch.midY, pinch.scaleFactor);
    if (this.zoom === prevZoom) {
      this.applyCameraTransform();
      this.input.refreshHoverFromLastPointer();
    }
  }
}
