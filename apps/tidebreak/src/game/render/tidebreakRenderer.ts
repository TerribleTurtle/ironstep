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
import { createViewportLifecycle } from '@terribleturtles/ironstep/runtime';
import type { ViewportLifecycleHandle } from '@terribleturtles/ironstep/runtime';
import { FX_STRIDE_I32, Q10_SCALE, UNIT_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import type { RenderFrame, RendererModule } from '@terribleturtles/ironstep/sim';
import {
  DEFAULT_GRID_SIZE,
  FX_BOMB_BLAST,
  FX_LURE_DROP,
  FX_SPAWN_PULSE,
  FX_TURRET_PULSE,
  MAX_PACKED_RENDER_UNITS,
  STRUCT_HIVE,
  STRUCT_LURE,
  STRUCT_SPAWNER,
  STRUCT_STRIDE_I32,
  STRUCT_TURRET,
  TEAM_FRIENDLY,
  TIDEBREAK_TUNING,
  TILE_CORE,
  TILE_EMPTY,
  TILE_HIVE,
  TILE_WALL_MAX_HP,
  UNIT_BREACHER,
} from '../sim/config.ts';
import type { TidebreakHudState, TidebreakViewportRect, TidebreakWorldDelta } from '../sim/config.ts';

export const TILE_PX = 4 as const;
/** Camera trauma decay per second (matches legacy 0.04/frame at 60 FPS, now frame-rate independent). */
export const TRAUMA_DECAY_PER_SEC = 2.4 as const;
/** Camera shake phase advance per second (matches legacy 1.0/frame at 60 FPS). */
export const SHAKE_PHASE_RATE_PER_SEC = 60 as const;
export const MAX_TRAUMA_DT_SEC = 0.1 as const;

const OFF_SCREEN = -1_000_000 as const;
const ATLAS_SLOT_PX = 16 as const;
const PX_EMPTY = 0xff120804;
const PX_WALL = 0xff52dcff;
const PX_WALL_DMG = 0xff2c82b8;
const PX_CORE = 0xfff6d322;
const PX_HIVE = 0xff5e3ff4;

export interface CameraTraumaStep {
  readonly trauma: number;
  readonly shakePhase: number;
}

/**
 * Pure frame-rate-independent camera trauma decay & shake phase step.
 * Clamps `dtSec` to `[0, MAX_TRAUMA_DT_SEC]` so tab-switch stalls or invalid deltas
 * never produce NaN or sudden phase leaps.
 */
export function stepCameraTrauma(
  trauma: number,
  shakePhase: number,
  dtSec: number,
): CameraTraumaStep {
  if (!Number.isFinite(trauma) || trauma <= 0) {
    return { trauma: 0, shakePhase: Number.isFinite(shakePhase) ? shakePhase : 0 };
  }
  const safePhase = Number.isFinite(shakePhase) ? shakePhase : 0;
  if (!Number.isFinite(dtSec) || dtSec <= 0) {
    return { trauma: Math.min(1, trauma), shakePhase: safePhase };
  }
  const clampedDt = Math.min(MAX_TRAUMA_DT_SEC, dtSec);
  const nextTrauma = Math.max(0, Math.min(1, trauma) - clampedDt * TRAUMA_DECAY_PER_SEC);
  return {
    trauma: nextTrauma,
    shakePhase: safePhase + clampedDt * SHAKE_PHASE_RATE_PER_SEC,
  };
}

interface PulseFx {
  kind: 'turret' | 'bomb' | 'spawn' | 'lure';
  sx: number;
  sy: number;
  dx: number;
  dy: number;
  radius: number;
  ttl: number;
}

function createNeonAtlas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = ATLAS_SLOT_PX * 4;
  c.height = ATLAS_SLOT_PX;
  const ctx = c.getContext('2d');
  if (ctx === null) throw new Error('2D context unavailable');
  const dot = (slot: number, glow: string, core: string, r: number): void => {
    const cx = slot * ATLAS_SLOT_PX + ATLAS_SLOT_PX * 0.5;
    const cy = ATLAS_SLOT_PX * 0.5;
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, r + 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  };
  dot(0, 'rgba(34,211,238,0.35)', '#38bdf8', 3.4);
  dot(1, 'rgba(244,63,94,0.35)', '#fb7185', 3.4);
  dot(2, 'rgba(245,158,11,0.4)', '#fbbf24', 4.4);
  dot(3, 'rgba(255,255,255,0.55)', '#fef08a', 4.2);
  return c;
}

export class PixiTidebreakRenderer
  implements RendererModule<TidebreakWorldDelta, TidebreakHudState>
{
  private readonly hostEl: HTMLElement;
  private readonly app = new Application();
  private readonly initPromise: Promise<void>;
  private viewportLifecycle: ViewportLifecycleHandle | null = null;
  private ready = false;
  private disposed = false;
  private appDestroyed = false;

  private readonly world = new Container();
  private terrainCanvas = document.createElement('canvas');
  private terrainCtx: CanvasRenderingContext2D | null = null;
  private terrainImg: ImageData | null = null;
  private terrainPx: Uint32Array | null = null;
  private terrainTex: Texture | null = null;
  private terrainSprite: Sprite | null = null;
  private terrainSize = 0;
  private pendingTerrainGrid: Uint8Array | null = null;
  private lastTerrainUploadMs = 0;

  private unitContainer: ParticleContainer<Particle> | null = null;
  private unitPool: Particle[] = [];
  private unitTextures: Texture[] = [];
  private prevVisible = 0;

  private readonly structsGfx = new Graphics();
  private readonly fxGfx = new Graphics();
  private readonly cursorGfx = new Graphics();
  private readonly pulses: PulseFx[] = [];
  private lastFxTick = -1;
  private pendingWorldDelta: TidebreakWorldDelta | null = null;

  private camX: number = (DEFAULT_GRID_SIZE * TILE_PX) / 2;
  private camY: number = (DEFAULT_GRID_SIZE * TILE_PX) / 2;
  private zoom = 0.72;
  private gridSize: number = DEFAULT_GRID_SIZE;
  private trauma = 0;
  private shakePhase = 0;
  private lastRenderMs = 0;
  private renderedFrameCount = 0;
  private readonly reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  public constructor(hostEl: HTMLElement) {
    this.hostEl = hostEl;
    this.initPromise = this.bootstrap();
  }

  private async bootstrap(): Promise<void> {
    await this.app.init({
      resizeTo: this.hostEl,
      background: '#060913',
      antialias: false,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      eventFeatures: { move: false, globalMove: false, click: false, wheel: false },
    });
    if (this.disposed) {
      this.destroyApp();
      return;
    }

    this.hostEl.appendChild(this.app.canvas);
    this.app.stage.addChild(this.world);
    this.ensureTerrain(DEFAULT_GRID_SIZE);

    const atlasSrc = new CanvasSource({ resource: createNeonAtlas(), scaleMode: 'linear' });
    this.unitTextures = [0, 1, 2, 3].map(
      (i) =>
        new Texture({
          source: atlasSrc,
          frame: new Rectangle(i * ATLAS_SLOT_PX, 0, ATLAS_SLOT_PX, ATLAS_SLOT_PX),
        }),
    );
    const baseTex = this.unitTextures[0]!;
    const pc = new ParticleContainer<Particle>({
      texture: baseTex,
      boundsArea: new Rectangle(-200_000, -200_000, 400_000, 400_000),
      dynamicProperties: { position: true, uvs: true },
    });
    this.unitPool = new Array<Particle>(MAX_PACKED_RENDER_UNITS);
    const chunk: Particle[] = [];
    for (let i = 0; i < MAX_PACKED_RENDER_UNITS; i += 1) {
      const p = new Particle({
        texture: baseTex,
        x: OFF_SCREEN,
        y: OFF_SCREEN,
        anchorX: 0.5,
        anchorY: 0.5,
        scaleX: 0.55,
        scaleY: 0.55,
      });
      this.unitPool[i] = p;
      chunk.push(p);
      if (chunk.length === 4_096) {
        pc.addParticle(...chunk);
        chunk.length = 0;
      }
    }
    if (chunk.length > 0) pc.addParticle(...chunk);
    pc.visible = false;
    this.unitContainer = pc;
    this.world.addChild(pc, this.structsGfx, this.fxGfx, this.cursorGfx);

    this.viewportLifecycle = createViewportLifecycle({
      element: this.hostEl,
      onResize: () => {
        this.handleViewportResize();
      },
      onOrientationSettle: () => {
        this.handleViewportResize();
      },
    });
    this.fitWholeArena();
    this.ready = true;
    if (this.pendingWorldDelta !== null) {
      const pending = this.pendingWorldDelta;
      this.pendingWorldDelta = null;
      this.applyWorldDelta(pending);
    }
  }

  private handleViewportResize(): void {
    if (this.disposed || !this.ready) return;
    this.app.resize();
    this.applyCamera();
  }

  private ensureTerrain(size: number): void {
    if (this.terrainSize === size && this.terrainSprite !== null) return;
    this.terrainSize = size;
    this.gridSize = size;
    this.terrainSprite?.destroy();
    this.terrainTex?.destroy(true);
    this.terrainCanvas = document.createElement('canvas');
    this.terrainCanvas.width = size;
    this.terrainCanvas.height = size;
    this.terrainCtx = this.terrainCanvas.getContext('2d');
    if (this.terrainCtx !== null) {
      this.terrainImg = this.terrainCtx.createImageData(size, size);
      this.terrainPx = new Uint32Array(this.terrainImg.data.buffer);
      this.terrainPx.fill(PX_EMPTY);
      this.terrainCtx.putImageData(this.terrainImg, 0, 0);
    }
    this.terrainTex = new Texture({
      source: new CanvasSource({ resource: this.terrainCanvas, scaleMode: 'nearest' }),
    });
    this.terrainSprite = new Sprite(this.terrainTex);
    this.terrainSprite.scale.set(TILE_PX, TILE_PX);
    this.world.addChildAt(this.terrainSprite, 0);
  }

  private screenSize(): { readonly w: number; readonly h: number } {
    return {
      w: this.ready ? this.app.screen.width : Math.max(800, this.hostEl.clientWidth),
      h: this.ready ? this.app.screen.height : Math.max(600, this.hostEl.clientHeight),
    };
  }

  private applyCamera(): void {
    if (this.disposed) return;
    const { w, h } = this.screenSize();
    const shakePx =
      !this.reducedMotion && this.trauma > 0
        ? 10 * this.trauma * this.trauma
        : 0;
    const offX = shakePx > 0 ? Math.sin(this.shakePhase * 3.1) * shakePx : 0;
    const offY = shakePx > 0 ? Math.cos(this.shakePhase * 2.7) * shakePx : 0;
    this.world.scale.set(this.zoom, this.zoom);
    this.world.position.set(
      w * 0.5 - this.camX * this.zoom + offX,
      h * 0.5 - this.camY * this.zoom + offY,
    );
  }

  public addTrauma(amount: number): void {
    if (this.reducedMotion || amount <= 0) return;
    this.trauma = Math.min(1, this.trauma + amount);
  }

  public hasRenderedFrame(): boolean {
    return this.ready && this.renderedFrameCount > 0;
  }

  public fitWholeArena(): void {
    const { w, h } = this.screenSize();
    const worldPx = this.gridSize * TILE_PX;
    this.camX = worldPx * 0.5;
    this.camY = worldPx * 0.5;
    this.zoom = Math.max(0.25, Math.min(2.5, (Math.min(w, h) * 0.9) / worldPx));
    this.applyCamera();
  }

  public panByScreenDelta(dxPx: number, dyPx: number): void {
    const worldPx = this.gridSize * TILE_PX;
    this.camX = Math.max(0, Math.min(worldPx, this.camX - dxPx / this.zoom));
    this.camY = Math.max(0, Math.min(worldPx, this.camY - dyPx / this.zoom));
    this.applyCamera();
  }

  public zoomAtScreenPoint(factor: number, sx: number, sy: number): void {
    const { w, h } = this.screenSize();
    const bx = this.camX + (sx - w * 0.5) / this.zoom;
    const by = this.camY + (sy - h * 0.5) / this.zoom;
    this.zoom = Math.max(0.2, Math.min(6.0, this.zoom * factor));
    const ax = this.camX + (sx - w * 0.5) / this.zoom;
    const ay = this.camY + (sy - h * 0.5) / this.zoom;
    this.camX += bx - ax;
    this.camY += by - ay;
    this.applyCamera();
  }

  public screenToTile(sx: number, sy: number): { readonly tileX: number; readonly tileY: number } {
    const { w, h } = this.screenSize();
    const wx = this.camX + (sx - w * 0.5) / this.zoom;
    const wy = this.camY + (sy - h * 0.5) / this.zoom;
    return {
      tileX: Math.max(0, Math.min(this.gridSize - 1, Math.floor(wx / TILE_PX))),
      tileY: Math.max(0, Math.min(this.gridSize - 1, Math.floor(wy / TILE_PX))),
    };
  }

  public setBrushHover(tileX: number, tileY: number, radius: number, color: number): void {
    if (this.disposed) return;
    this.cursorGfx.clear();
    if (tileX < 0 || tileY < 0) return;
    this.cursorGfx
      .circle((tileX + 0.5) * TILE_PX, (tileY + 0.5) * TILE_PX, Math.max(1, radius) * TILE_PX)
      .stroke({ width: 1.5, color, alpha: 0.85 });
  }

  public getViewportRectQ10(): TidebreakViewportRect {
    const { w, h } = this.screenSize();
    const hw = (w * 0.5) / this.zoom + TILE_PX * 8;
    const hh = (h * 0.5) / this.zoom + TILE_PX * 8;
    const k = Q10_SCALE / TILE_PX;
    const maxQ = this.gridSize * Q10_SCALE;
    return {
      minX: Math.max(0, Math.floor((this.camX - hw) * k)),
      minY: Math.max(0, Math.floor((this.camY - hh) * k)),
      maxX: Math.min(maxQ, Math.ceil((this.camX + hw) * k)),
      maxY: Math.min(maxQ, Math.ceil((this.camY + hh) * k)),
    };
  }

  private flushTerrainUpload(grid: Uint8Array): void {
    if (
      this.terrainCtx === null ||
      this.terrainImg === null ||
      this.terrainPx === null ||
      this.terrainTex === null
    ) {
      return;
    }
    const px = this.terrainPx;
    const len = Math.min(grid.length, px.length);
    const halfHp = TILE_WALL_MAX_HP >> 1;
    for (let i = 0; i < len; i += 1) {
      const v = grid[i]!;
      px[i] =
        v === TILE_EMPTY
          ? PX_EMPTY
          : v === TILE_CORE
            ? PX_CORE
            : v === TILE_HIVE
              ? PX_HIVE
              : v > halfHp
                ? PX_WALL
                : PX_WALL_DMG;
    }
    this.terrainCtx.putImageData(this.terrainImg, 0, 0);
    this.terrainTex.source.update();
    this.lastTerrainUploadMs = performance.now();
  }

  private applyWorldDelta(delta: TidebreakWorldDelta): void {
    this.ensureTerrain(delta.gridSize);
    if (delta.grid !== null) {
      const now = performance.now();
      if (this.lastTerrainUploadMs === 0 || now - this.lastTerrainUploadMs >= 150) {
        this.pendingTerrainGrid = null;
        this.flushTerrainUpload(delta.grid);
      } else {
        this.pendingTerrainGrid = delta.grid;
      }
    }

    const g = this.structsGfx;
    g.clear();
    g.rect(0, 0, delta.gridSize * TILE_PX, delta.gridSize * TILE_PX).stroke({
      width: 2,
      color: 0x1e3a5f,
      alpha: 0.7,
    });
    const cpx = (delta.gridSize >> 1) * TILE_PX;
    g.circle(cpx, cpx, TILE_PX * 3.2).fill({ color: 0x22d3ee, alpha: 0.22 });
    g.circle(cpx, cpx, TILE_PX * 2.1).stroke({ width: 2, color: 0x67e8f9 });

    const bx = (delta.beaconX + 0.5) * TILE_PX;
    const by = (delta.beaconY + 0.5) * TILE_PX;
    g.circle(bx, by, TIDEBREAK_TUNING.beaconOrbitRadiusTiles * TILE_PX)
      .fill({ color: 0x22d3ee, alpha: 0.04 })
      .stroke({ width: 1.5, color: 0x22d3ee, alpha: 0.38 });
    g.circle(bx, by, TILE_PX * 2.4).stroke({ width: 1.8, color: 0x67e8f9, alpha: 0.9 });
    g.moveTo(bx - 10, by)
      .lineTo(bx + 10, by)
      .moveTo(bx, by - 10)
      .lineTo(bx, by + 10)
      .stroke({ width: 1.5, color: 0x67e8f9 });

    const turretRangePx = (TIDEBREAK_TUNING.turretRangeQ10 / Q10_SCALE) * TILE_PX;
    const lureRangePx = TIDEBREAK_TUNING.lureRangeTiles * TILE_PX;

    for (let i = 0; i < delta.structureCount; i += 1) {
      const b = i * STRUCT_STRIDE_I32;
      const hp = delta.structures[b + 3] ?? 0;
      if (hp <= 0) continue;
      const kind = (delta.structures[b] ?? 0) & 0xff;
      const sx = ((delta.structures[b + 1] ?? 0) + 0.5) * TILE_PX;
      const sy = ((delta.structures[b + 2] ?? 0) + 0.5) * TILE_PX;
      const maxHp = Math.max(1, delta.structures[b + 4] ?? 1);
      if (kind === STRUCT_HIVE) {
        g.circle(sx, sy, TILE_PX * 3.4).fill({ color: 0xf43f5e, alpha: 0.28 });
        g.circle(sx, sy, TILE_PX * 2.1).stroke({ width: 2, color: 0xfb7185 });
        g.rect(sx - 14, sy - 18, 28 * Math.min(1, hp / maxHp), 3).fill(0xf43f5e);
      } else if (kind === STRUCT_SPAWNER) {
        g.circle(sx, sy, TILE_PX * 3.0).fill({ color: 0x10b981, alpha: 0.14 });
        g.rect(sx - 7, sy - 7, 14, 14)
          .fill({ color: 0x10b981, alpha: 0.9 })
          .stroke({ width: 1.5, color: 0xa7f3d0 });
      } else if (kind === STRUCT_TURRET) {
        g.circle(sx, sy, turretRangePx).stroke({ width: 1.2, color: 0xf59e0b, alpha: 0.22 });
        g.circle(sx, sy, 6.5).fill(0xf59e0b).stroke({ width: 1.8, color: 0xfef08a });
      } else if (kind === STRUCT_LURE) {
        g.circle(sx, sy, lureRangePx)
          .fill({ color: 0x34d399, alpha: 0.035 })
          .stroke({ width: 1.2, color: 0x34d399, alpha: 0.34 });
        g.circle(sx, sy, TILE_PX * 3.2).fill({ color: 0x34d399, alpha: 0.28 });
        g.circle(sx, sy, 6.5).fill(0x34d399).stroke({ width: 1.8, color: 0xd1fae5 });
        g.rect(sx - 12, sy - 15, 24 * Math.min(1, hp / maxHp), 3).fill(0x34d399);
      }
    }
  }

  public render(
    frame: RenderFrame<TidebreakWorldDelta, TidebreakHudState>,
    alpha: number,
    dtSec?: number,
  ): void {
    if (this.disposed) return;
    const { meta, unitBuf } = frame;
    if (!this.ready) {
      if (meta.worldDelta !== null) {
        const prevGrid = this.pendingWorldDelta?.grid ?? null;
        this.pendingWorldDelta =
          meta.worldDelta.grid !== null || prevGrid === null
            ? meta.worldDelta
            : { ...meta.worldDelta, grid: prevGrid };
      }
      return;
    }
    const nowMs = performance.now();
    const resolvedDtSec =
      dtSec !== undefined
        ? dtSec
        : this.lastRenderMs > 0
          ? (nowMs - this.lastRenderMs) * 0.001
          : 1 / 60;
    this.lastRenderMs = nowMs;

    if (meta.worldDelta !== null) this.applyWorldDelta(meta.worldDelta);
    if (
      this.pendingTerrainGrid !== null &&
      nowMs - this.lastTerrainUploadMs >= 150
    ) {
      const pending = this.pendingTerrainGrid;
      this.pendingTerrainGrid = null;
      this.flushTerrainUpload(pending);
    }
    this.renderedFrameCount += 1;
    if (this.trauma > 0) {
      const stepped = stepCameraTrauma(this.trauma, this.shakePhase, resolvedDtSec);
      this.trauma = stepped.trauma;
      this.shakePhase = stepped.shakePhase;
      this.applyCamera();
    }

    const pc = this.unitContainer;
    if (pc !== null && this.unitTextures.length >= 4) {
      const words = new Int32Array(unitBuf);
      const count = Math.min(
        meta.activeUnits,
        Math.floor(words.length / UNIT_STRIDE_I32),
        this.unitPool.length,
      );
      const texF = this.unitTextures[0]!;
      const texE = this.unitTextures[1]!;
      const texB = this.unitTextures[2]!;
      const texFl = this.unitTextures[3]!;
      const pool = this.unitPool;
      const invQ = TILE_PX / Q10_SCALE;
      for (let i = 0; i < count; i += 1) {
        const b = i * UNIT_STRIDE_I32;
        const p = pool[i]!;
        const px = words[b]!;
        const py = words[b + 1]!;
        p.x = (px + (words[b + 2]! - px) * alpha) * invQ;
        p.y = (py + (words[b + 3]! - py) * alpha) * invQ;
        const flags = words[b + 4]!;
        const nextTex =
          ((flags >>> 6) & 1) !== 0
            ? texFl
            : (flags & 0x3) === TEAM_FRIENDLY
              ? texF
              : ((flags >>> 2) & 0xf) === UNIT_BREACHER
                ? texB
                : texE;
        if (p.texture !== nextTex) p.texture = nextTex;
      }
      for (let i = count; i < this.prevVisible; i += 1) {
        const p = this.unitPool[i];
        if (p !== undefined) {
          p.x = OFF_SCREEN;
          p.y = OFF_SCREEN;
        }
      }
      this.prevVisible = count;
      pc.visible = count > 0;
    }

    if (meta.fxEvents !== null && meta.fxEvents !== undefined && meta.tick !== this.lastFxTick) {
      this.lastFxTick = meta.tick;
      const k = TILE_PX / Q10_SCALE;
      const turretRangePx = (TIDEBREAK_TUNING.turretRangeQ10 / Q10_SCALE) * TILE_PX;
      for (let i = 0; i + 5 < meta.fxEvents.length; i += FX_STRIDE_I32) {
        const fxKind = meta.fxEvents[i] ?? 0;
        if (fxKind === FX_TURRET_PULSE) {
          this.pulses.push({
            kind: 'turret',
            sx: (meta.fxEvents[i + 1] ?? 0) * k,
            sy: (meta.fxEvents[i + 2] ?? 0) * k,
            dx: (meta.fxEvents[i + 3] ?? 0) * k,
            dy: (meta.fxEvents[i + 4] ?? 0) * k,
            radius: turretRangePx,
            ttl: 1,
          });
        } else if (fxKind === FX_BOMB_BLAST) {
          this.pulses.push({
            kind: 'bomb',
            sx: (meta.fxEvents[i + 1] ?? 0) * k,
            sy: (meta.fxEvents[i + 2] ?? 0) * k,
            dx: 0,
            dy: 0,
            radius: (meta.fxEvents[i + 3] ?? 0) * k,
            ttl: 1,
          });
        } else if (fxKind === FX_SPAWN_PULSE) {
          this.pulses.push({
            kind: 'spawn',
            sx: (meta.fxEvents[i + 1] ?? 0) * k,
            sy: (meta.fxEvents[i + 2] ?? 0) * k,
            dx: 0,
            dy: 0,
            radius: TILE_PX * 10,
            ttl: 1,
          });
        } else if (fxKind === FX_LURE_DROP) {
          this.pulses.push({
            kind: 'lure',
            sx: (meta.fxEvents[i + 1] ?? 0) * k,
            sy: (meta.fxEvents[i + 2] ?? 0) * k,
            dx: 0,
            dy: 0,
            radius: (meta.fxEvents[i + 3] ?? 0) * k,
            ttl: 1,
          });
        }
      }
    }

    this.fxGfx.clear();
    for (let i = this.pulses.length - 1; i >= 0; i -= 1) {
      const fx = this.pulses[i];
      if (fx === undefined) continue;
      fx.ttl -= fx.kind === 'bomb' ? 0.045 : fx.kind === 'lure' ? 0.05 : 0.08;
      if (fx.ttl <= 0) {
        this.pulses.splice(i, 1);
        continue;
      }
      if (fx.kind === 'turret') {
        this.fxGfx
          .moveTo(fx.sx, fx.sy)
          .lineTo(fx.dx, fx.dy)
          .stroke({ width: 2.2, color: 0xfef08a, alpha: fx.ttl });
        this.fxGfx
          .circle(fx.sx, fx.sy, (1 - fx.ttl) * fx.radius)
          .stroke({ width: 1.5, color: 0xf59e0b, alpha: fx.ttl * 0.45 });
      } else if (fx.kind === 'bomb') {
        const prog = 1 - fx.ttl;
        this.fxGfx
          .circle(fx.sx, fx.sy, fx.radius * (0.18 + prog * 0.82))
          .fill({ color: 0xf97316, alpha: fx.ttl * 0.28 })
          .stroke({ width: 3.5, color: 0xfef08a, alpha: fx.ttl });
        this.fxGfx
          .circle(fx.sx, fx.sy, fx.radius * prog * 0.65)
          .stroke({ width: 2, color: 0xfb923c, alpha: fx.ttl * 0.85 });
      } else if (fx.kind === 'spawn') {
        this.fxGfx
          .circle(fx.sx, fx.sy, (1 - fx.ttl) * fx.radius)
          .stroke({ width: 1.5, color: 0x38bdf8, alpha: fx.ttl * 0.65 });
      } else {
        this.fxGfx
          .circle(fx.sx, fx.sy, (1 - fx.ttl) * fx.radius)
          .stroke({ width: 2, color: 0x34d399, alpha: fx.ttl * 0.65 });
      }
    }
  }

  private destroyApp(): void {
    if (this.appDestroyed) return;
    this.appDestroyed = true;
    this.ready = false;
    this.viewportLifecycle?.dispose();
    this.viewportLifecycle = null;
    this.terrainTex?.destroy(true);
    this.terrainTex = null;
    for (const tex of this.unitTextures) {
      tex.destroy(false);
    }
    this.unitTextures = [];
    this.app.destroy(
      { removeView: true, releaseGlobalResources: true },
      { children: true, texture: true, textureSource: true },
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingWorldDelta = null;
    this.viewportLifecycle?.dispose();
    this.viewportLifecycle = null;
    void this.initPromise
      .then(() => {
        if (!this.appDestroyed && this.ready) {
          this.destroyApp();
        }
      })
      .catch(() => {});
  }
}
