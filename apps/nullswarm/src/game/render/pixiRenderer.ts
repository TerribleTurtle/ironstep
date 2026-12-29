import {
  Application,
  BitmapFont,
  BitmapText,
  CanvasSource,
  Container,
  Graphics,
  Texture,
  TilingSprite,
} from 'pixi.js';
import { createViewportLifecycle } from '@terribleturtles/ironstep/runtime';
import type { ViewportLifecycleHandle } from '@terribleturtles/ironstep/runtime';
import type {
  RenderFrame,
  RendererModule,
} from '@terribleturtles/ironstep/sim';
import type {
  NullSwarmHudTelemetry,
  NullSwarmWorldDelta,
} from '../sim/config.ts';
import {
  createNeonAtlasTextures,
  createPreallocatedParticlePool,
  createProceduralFloorTileCanvas,
  createProceduralNeonAtlasCanvas,
} from './atlas.ts';
import {
  EntityRenderPass,
  computeSafeRenderUnitCount,
} from './entityRenderPass.ts';
import { NullSwarmFxOverlay } from './fxOverlay.ts';
import { StageGeometryPass } from './stageGeometryPass.ts';
import {
  CAMERA_FOLLOW_RATE,
  CAMERA_ZOOM,
  DEEP_SPACE_VAULT_THEME,
  FX_RENDER_CONFIG,
  JUICE_THEME,
  MAX_RENDER_DPR,
  applyThemePackCssVars,
  computeResponsiveCameraZoom,
} from './theme.ts';
import type { NullSwarmThemePack } from './theme.ts';

const DMG_FONT_NAME = 'NullSwarmDmgFont' as const;
let dmgFontInstalled = false;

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
    if (
      typeof window !== 'undefined' &&
      typeof window.localStorage !== 'undefined'
    ) {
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
    if (
      typeof window !== 'undefined' &&
      typeof window.localStorage !== 'undefined'
    ) {
      window.localStorage.setItem(
        JUICE_THEME.shakeStorageKey,
        enabled ? '1' : '0',
      );
    }
  } catch {
    // Ignore storage access errors
  }
}

export class PixiNullSwarmRenderer
  implements RendererModule<NullSwarmWorldDelta, NullSwarmHudTelemetry>
{
  private readonly hostEl: HTMLElement;
  private readonly app: Application;
  private readonly initPromise: Promise<void>;
  private readonly stageGeometryPass = new StageGeometryPass();
  private readonly entityRenderPass = new EntityRenderPass();
  private readonly fxOverlayController = new NullSwarmFxOverlay();

  private themePack: NullSwarmThemePack = DEEP_SPACE_VAULT_THEME;
  private viewportLifecycle: ViewportLifecycleHandle | null = null;
  private activeCameraZoom: number = CAMERA_ZOOM;
  private lastZoomScreenW = 0;
  private lastZoomScreenH = 0;
  private reducedMotionQuery: MediaQueryList | null = null;
  private reducedMotionListener: ((ev: MediaQueryListEvent) => void) | null =
    null;
  private prefersReducedMotion = false;
  private ready = false;
  private disposed = false;
  private appDestroyed = false;
  private backendLabel = 'INIT';

  private floorSprite: TilingSprite | null = null;
  private floorTexture: Texture | null = null;
  private worldContainer: Container | null = null;
  private stageGraphics: Graphics | null = null;
  private runnerOverlay: Graphics | null = null;
  private fxGraphics: Graphics | null = null;
  private dmgTextPool: readonly BitmapText[] = [];
  private screenOverlay: Graphics | null = null;

  private cameraFocusSlot = 1;
  private smoothCamX = 0;
  private smoothCamY = 0;
  private hasCameraInit = false;
  private lastRenderMs = 0;

  public constructor(
    hostEl: HTMLElement,
    themePack: NullSwarmThemePack = DEEP_SPACE_VAULT_THEME,
  ) {
    this.hostEl = hostEl;
    this.themePack = themePack;
    this.app = new Application();
    this.fxOverlayController.setShakeEnabled(readPersistedShakeEnabled());
    this.prefersReducedMotion = readPrefersReducedMotion();
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function'
    ) {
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
    this.stageGeometryPass.markDirty();
    const shell = this.hostEl.parentElement;
    if (shell !== null) {
      applyThemePackCssVars(pack, shell);
    }
    if (!this.ready || this.disposed) return;
    this.app.renderer.background.color = pack.palette.bgHex;
    if (this.floorSprite !== null) {
      const prevTex = this.floorTexture;
      const floorCanvas = createProceduralFloorTileCanvas(pack);
      const nextTex = new Texture({
        source: new CanvasSource({ resource: floorCanvas }),
      });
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
    this.entityRenderPass.markRollbackCorrection();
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
    this.entityRenderPass.reset();
    this.hasCameraInit = false;
    this.stageGeometryPass.markDirty();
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
    const floorTex = new Texture({
      source: new CanvasSource({ resource: floorCanvas }),
    });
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

    // Pre-allocated ParticleContainer entity pools (pickups, enemies, projectiles, blades)
    this.entityRenderPass.mount(world);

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

  public render(
    frame: RenderFrame<NullSwarmWorldDelta, NullSwarmHudTelemetry>,
    alpha: number,
  ): void {
    if (!this.ready || this.disposed) {
      return;
    }
    const world = this.worldContainer;
    const stageGraphics = this.stageGraphics;
    const runnerOverlay = this.runnerOverlay;
    const fxGraphics = this.fxGraphics;
    const screenOverlay = this.screenOverlay;
    if (
      world === null ||
      stageGraphics === null ||
      runnerOverlay === null ||
      fxGraphics === null ||
      screenOverlay === null
    ) {
      return;
    }

    this.stageGeometryPass.syncWorldDelta(frame.meta.worldDelta);

    const nowMs =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dtSec =
      this.lastRenderMs > 0
        ? Math.max(0, Math.min(0.1, (nowMs - this.lastRenderMs) * 0.001))
        : 0.016;
    this.lastRenderMs = nowMs;

    const prefersReducedMotion = this.prefersReducedMotion;
    const pal = this.themePack.palette;
    const clampedAlpha = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;

    const entities = this.entityRenderPass.renderEntities(
      frame,
      clampedAlpha,
      dtSec,
      nowMs,
      prefersReducedMotion,
      pal,
      this.cameraFocusSlot,
      this.smoothCamX,
      this.smoothCamY,
      runnerOverlay,
    );

    // Smooth exponential camera follow (snaps cleanly on first frame or Reboot warp > 160px)
    const camJumpDist = Math.hypot(
      entities.targetCamX - this.smoothCamX,
      entities.targetCamY - this.smoothCamY,
    );
    if (!this.hasCameraInit || camJumpDist > 160 || prefersReducedMotion) {
      this.smoothCamX = entities.targetCamX;
      this.smoothCamY = entities.targetCamY;
      this.hasCameraInit = true;
    } else {
      const followAlpha = 1 - Math.exp(-CAMERA_FOLLOW_RATE * dtSec);
      this.smoothCamX += (entities.targetCamX - this.smoothCamX) * followAlpha;
      this.smoothCamY += (entities.targetCamY - this.smoothCamY) * followAlpha;
    }

    // Update scrolling walls & seeded pillars only when crossing a 16-tile chunk boundary
    this.stageGeometryPass.redrawIfNeeded(
      stageGraphics,
      this.smoothCamX,
      this.smoothCamY,
      pal,
    );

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
      entities.slowMarkerCoords,
      entities.slowMarkerCount,
      entities.telegraphMarkerCoords,
      entities.telegraphMarkerCount,
      entities.hitFlashCoords,
      entities.hitFlashCount,
      entities.eliteCoords,
      entities.eliteCount,
      entities.projTrailCoords,
      entities.projTrailCount,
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
    this.stageGeometryPass.markDirty();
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
    if (
      this.reducedMotionQuery !== null &&
      this.reducedMotionListener !== null
    ) {
      this.reducedMotionQuery.removeEventListener(
        'change',
        this.reducedMotionListener,
      );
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
    this.entityRenderPass.dispose();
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
        if (
          !this.appDestroyed &&
          this.app.renderer !== null &&
          this.app.renderer !== undefined
        ) {
          this.destroyApp();
        }
      })
      .catch(() => {
        // Initialization already failed; listeners were detached above.
      });
  }
}

export { computeSafeRenderUnitCount };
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
