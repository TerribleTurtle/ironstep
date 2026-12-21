import {
  Application,
  CanvasSource,
  Container,
  Graphics,
  Particle,
  ParticleContainer,
  Rectangle,
  Texture,
} from 'pixi.js';
import {
  FX_STRIDE_I32,
  Q10_SCALE,
  UNIT_STRIDE_I32,
} from '@terribleturtles/ironstep/sim';
import type {
  RenderFrame,
  RendererModule,
} from '@terribleturtles/ironstep/sim';
import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  DEFAULT_MAX_ENEMIES,
  DEFAULT_MAX_PROJECTILES,
  FX_KIND_REBOOT_EMP,
  RENDER_ENTITY_ENEMY_MITE,
  RENDER_ENTITY_PROJECTILE_PULSE,
  RENDER_ENTITY_RUNNER,
  RENDER_ENTITY_SLOT_MASK,
  RENDER_ENTITY_SLOT_SHIFT,
  RENDER_ENTITY_TYPE_MASK,
  RENDER_FLAG_DASHING,
  RENDER_FLAG_DEAD,
  RENDER_FLAG_REBOOT_SHIELD,
} from '../sim/config.ts';
import type {
  NullSwarmHudTelemetry,
  NullSwarmWorldDelta,
} from '../sim/config.ts';
import { NULLSWARM_THEME, OFF_SCREEN_COORD, TILE_PX } from './theme.ts';

interface EmpRingEffect {
  xPx: number;
  yPx: number;
  maxRadiusPx: number;
  ageFrames: number;
  maxFrames: number;
}

function createCircleTexture(
  sizePx: number,
  fillStyle: string,
  strokeStyle: string,
): Texture {
  const canvas = document.createElement('canvas');
  canvas.width = sizePx;
  canvas.height = sizePx;
  const ctx = canvas.getContext('2d');
  if (ctx !== null) {
    const half = sizePx / 2;
    ctx.beginPath();
    ctx.arc(half, half, half - 2, 0, Math.PI * 2);
    ctx.fillStyle = fillStyle;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = strokeStyle;
    ctx.stroke();
  }
  const source = new CanvasSource({ resource: canvas });
  return new Texture({ source });
}

function createDiamondTexture(sizePx: number, fillStyle: string): Texture {
  const canvas = document.createElement('canvas');
  canvas.width = sizePx;
  canvas.height = sizePx;
  const ctx = canvas.getContext('2d');
  if (ctx !== null) {
    const half = sizePx / 2;
    ctx.beginPath();
    ctx.moveTo(half, 1);
    ctx.lineTo(sizePx - 1, half);
    ctx.lineTo(half, sizePx - 1);
    ctx.lineTo(1, half);
    ctx.closePath();
    ctx.fillStyle = fillStyle;
    ctx.fill();
  }
  const source = new CanvasSource({ resource: canvas });
  return new Texture({ source });
}

export class PixiNullSwarmRenderer
  implements RendererModule<NullSwarmWorldDelta, NullSwarmHudTelemetry>
{
  private readonly hostEl: HTMLElement;
  private readonly app: Application;
  private readonly initPromise: Promise<void>;
  private resizeObserver: ResizeObserver | null = null;
  private ready = false;
  private disposed = false;

  private worldContainer: Container | null = null;
  private enemyContainer: ParticleContainer<Particle> | null = null;
  private projectileContainer: ParticleContainer<Particle> | null = null;
  private enemyParticles: Particle[] = [];
  private projectileParticles: Particle[] = [];
  private runnerOverlay: Graphics | null = null;
  private empOverlay: Graphics | null = null;
  private enemyTexture: Texture | null = null;
  private projectileTexture: Texture | null = null;

  private prevEnemyCount = 0;
  private prevProjectileCount = 0;
  private lastFxTick = -1;
  private readonly activeEmpRings: EmpRingEffect[] = [];

  private arenaWidthTiles: number = ARENA_WIDTH;
  private arenaHeightTiles: number = ARENA_HEIGHT;
  private cameraFocusSlot = 1;

  public constructor(hostEl: HTMLElement) {
    this.hostEl = hostEl;
    this.app = new Application();
    this.initPromise = this.setup();
  }

  public setFocusSlot(slot: number): void {
    this.cameraFocusSlot = slot >= 1 && slot <= 4 ? slot : 1;
  }

  public async whenReady(): Promise<void> {
    await this.initPromise;
  }

  private async setup(): Promise<void> {
    await this.app.init({
      preference: 'webgpu',
      background: NULLSWARM_THEME.bgHex,
      antialias: true,
      autoDensity: true,
      resolution: window.devicePixelRatio || 1,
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

    this.app.stage.eventMode = 'none';
    this.app.stage.interactiveChildren = false;
    this.hostEl.appendChild(this.app.canvas);

    this.resizeObserver = new ResizeObserver(() => {
      if (!this.disposed) {
        this.app.queueResize();
      }
    });
    this.resizeObserver.observe(this.hostEl);

    const world = new Container();
    world.eventMode = 'none';
    world.interactiveChildren = false;
    this.app.stage.addChild(world);
    this.worldContainer = world;

    const arenaPxW = this.arenaWidthTiles * TILE_PX;
    const arenaPxH = this.arenaHeightTiles * TILE_PX;

    // Static cyber grid drawn once (0 per-frame re-tessellation)
    const grid = new Graphics();
    grid.rect(0, 0, arenaPxW, arenaPxH).fill(NULLSWARM_THEME.arenaFillHex);
    for (let x = 0; x <= this.arenaWidthTiles; x++) {
      const px = x * TILE_PX;
      const isMajor = x % 4 === 0;
      grid
        .moveTo(px, 0)
        .lineTo(px, arenaPxH)
        .stroke({
          width: isMajor ? 1.5 : 1,
          color: isMajor
            ? NULLSWARM_THEME.gridMajorHex
            : NULLSWARM_THEME.gridMinorHex,
          alpha: isMajor ? 0.7 : 0.35,
        });
    }
    for (let y = 0; y <= this.arenaHeightTiles; y++) {
      const py = y * TILE_PX;
      const isMajor = y % 4 === 0;
      grid
        .moveTo(0, py)
        .lineTo(arenaPxW, py)
        .stroke({
          width: isMajor ? 1.5 : 1,
          color: isMajor
            ? NULLSWARM_THEME.gridMajorHex
            : NULLSWARM_THEME.gridMinorHex,
          alpha: isMajor ? 0.7 : 0.35,
        });
    }
    grid
      .rect(0, 0, arenaPxW, arenaPxH)
      .stroke({ width: 3, color: NULLSWARM_THEME.arenaBorderHex, alpha: 0.9 });
    world.addChild(grid);

    // Pre-allocated ParticleContainer pool for Null Mite enemies
    const enemyTex = createCircleTexture(18, '#f43f5e', '#fda4af');
    this.enemyTexture = enemyTex;
    const enemyBounds = new Rectangle(0, 0, arenaPxW, arenaPxH);
    const enemyContainer = new ParticleContainer<Particle>({
      texture: enemyTex,
      boundsArea: enemyBounds,
      dynamicProperties: { position: true },
    });
    enemyContainer.visible = false;
    const enemyPool: Particle[] = [];
    for (let i = 0; i < DEFAULT_MAX_ENEMIES; i++) {
      enemyPool.push(
        new Particle({
          texture: enemyTex,
          x: OFF_SCREEN_COORD,
          y: OFF_SCREEN_COORD,
          anchorX: 0.5,
          anchorY: 0.5,
        }),
      );
    }
    enemyContainer.addParticle(...enemyPool);
    enemyContainer.update();
    world.addChild(enemyContainer);
    this.enemyContainer = enemyContainer;
    this.enemyParticles = enemyPool;

    // Pre-allocated ParticleContainer pool for Pulse Shard projectiles
    const projTex = createDiamondTexture(12, '#67e8f9');
    this.projectileTexture = projTex;
    const projContainer = new ParticleContainer<Particle>({
      texture: projTex,
      boundsArea: enemyBounds,
      dynamicProperties: { position: true },
    });
    projContainer.visible = false;
    const projPool: Particle[] = [];
    for (let i = 0; i < DEFAULT_MAX_PROJECTILES; i++) {
      projPool.push(
        new Particle({
          texture: projTex,
          x: OFF_SCREEN_COORD,
          y: OFF_SCREEN_COORD,
          anchorX: 0.5,
          anchorY: 0.5,
        }),
      );
    }
    projContainer.addParticle(...projPool);
    projContainer.update();
    world.addChild(projContainer);
    this.projectileContainer = projContainer;
    this.projectileParticles = projPool;

    const runnerOverlay = new Graphics();
    world.addChild(runnerOverlay);
    this.runnerOverlay = runnerOverlay;

    const empOverlay = new Graphics();
    world.addChild(empOverlay);
    this.empOverlay = empOverlay;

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
    const enemyContainer = this.enemyContainer;
    const projContainer = this.projectileContainer;
    const runnerOverlay = this.runnerOverlay;
    const empOverlay = this.empOverlay;
    if (
      world === null ||
      enemyContainer === null ||
      projContainer === null ||
      runnerOverlay === null ||
      empOverlay === null
    ) {
      return;
    }

    const clampedAlpha = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
    const scaleToPx = TILE_PX / Q10_SCALE;
    const words = new Int32Array(frame.unitBuf);
    const activeCount = frame.meta.activeUnits;

    let enemyIdx = 0;
    let projIdx = 0;
    let camX = (this.arenaWidthTiles * TILE_PX) / 2;
    let camY = (this.arenaHeightTiles * TILE_PX) / 2;
    let foundFocus = false;

    runnerOverlay.clear();

    for (let i = 0; i < activeCount; i++) {
      const base = i * UNIT_STRIDE_I32;
      const prevX = words[base] ?? 0;
      const prevY = words[base + 1] ?? 0;
      const currX = words[base + 2] ?? 0;
      const currY = words[base + 3] ?? 0;
      const kindAndFlags = words[base + 4] ?? 0;
      const hpWord = words[base + 5] ?? 0;

      const xPx = (prevX + (currX - prevX) * clampedAlpha) * scaleToPx;
      const yPx = (prevY + (currY - prevY) * clampedAlpha) * scaleToPx;
      const entityType = kindAndFlags & RENDER_ENTITY_TYPE_MASK;

      if (entityType === RENDER_ENTITY_RUNNER) {
        const slot =
          (kindAndFlags >>> RENDER_ENTITY_SLOT_SHIFT) & RENDER_ENTITY_SLOT_MASK;
        const isDead = (kindAndFlags & RENDER_FLAG_DEAD) !== 0;
        const isDashing = (kindAndFlags & RENDER_FLAG_DASHING) !== 0;
        const hasShield = (kindAndFlags & RENDER_FLAG_REBOOT_SHIELD) !== 0;

        if (!foundFocus || slot === this.cameraFocusSlot) {
          camX = xPx;
          camY = yPx;
          if (slot === this.cameraFocusSlot) {
            foundFocus = true;
          }
        }

        const baseColor = isDead
          ? NULLSWARM_THEME.runnerDeadHex
          : isDashing
            ? NULLSWARM_THEME.runnerDashHex
            : (NULLSWARM_THEME.runnerColors[(slot - 1) & 3] ??
              NULLSWARM_THEME.runnerColors[0]);

        // Reboot Shield halo
        if (hasShield) {
          runnerOverlay
            .circle(xPx, yPx, 20)
            .stroke({ width: 2.5, color: NULLSWARM_THEME.rebootShieldHex, alpha: 0.9 });
        }

        // Cyber diamond runner chassis
        const r = 11;
        runnerOverlay
          .poly([xPx, yPx - r, xPx + r, yPx, xPx, yPx + r, xPx - r, yPx], true)
          .fill(baseColor)
          .stroke({ width: 2, color: 0xffffff, alpha: isDead ? 0.25 : 0.85 });

        // Compact HP bar above runner
        const hp = hpWord & 0xffff;
        const maxHp = Math.max(1, (hpWord >>> 16) & 0xffff);
        const ratio = Math.max(0, Math.min(1, hp / maxHp));
        const barW = 28;
        const barH = 4;
        const barX = xPx - barW / 2;
        const barY = yPx - 20;
        runnerOverlay.rect(barX, barY, barW, barH).fill(NULLSWARM_THEME.hpBackHex);
        if (ratio > 0) {
          runnerOverlay
            .rect(barX, barY, barW * ratio, barH)
            .fill(ratio > 0.3 ? NULLSWARM_THEME.hpFillHex : NULLSWARM_THEME.hpLowHex);
        }
      } else if (entityType === RENDER_ENTITY_ENEMY_MITE) {
        const p = this.enemyParticles[enemyIdx];
        if (p !== undefined) {
          p.x = xPx;
          p.y = yPx;
          enemyIdx++;
        }
      } else if (entityType === RENDER_ENTITY_PROJECTILE_PULSE) {
        const p = this.projectileParticles[projIdx];
        if (p !== undefined) {
          p.x = xPx;
          p.y = yPx;
          projIdx++;
        }
      }
    }

    // Park unused enemy/projectile particles off-screen (0 add/remove allocations)
    for (let i = enemyIdx; i < this.prevEnemyCount; i++) {
      const p = this.enemyParticles[i];
      if (p !== undefined) {
        p.x = OFF_SCREEN_COORD;
        p.y = OFF_SCREEN_COORD;
      }
    }
    this.prevEnemyCount = enemyIdx;
    enemyContainer.visible = enemyIdx > 0;

    for (let i = projIdx; i < this.prevProjectileCount; i++) {
      const p = this.projectileParticles[i];
      if (p !== undefined) {
        p.x = OFF_SCREEN_COORD;
        p.y = OFF_SCREEN_COORD;
      }
    }
    this.prevProjectileCount = projIdx;
    projContainer.visible = projIdx > 0;

    // Collect EMP Reboot rings once per unique sim tick
    if (frame.meta.fxEvents !== null && frame.meta.fxEvents !== undefined && frame.meta.tick !== this.lastFxTick) {
      this.lastFxTick = frame.meta.tick;
      const fx = frame.meta.fxEvents;
      const fxCount = Math.trunc(fx.length / FX_STRIDE_I32);
      for (let i = 0; i < fxCount; i++) {
        const base = i * FX_STRIDE_I32;
        if ((fx[base] ?? 0) === FX_KIND_REBOOT_EMP) {
          this.activeEmpRings.push({
            xPx: (fx[base + 1] ?? 0) * scaleToPx,
            yPx: (fx[base + 2] ?? 0) * scaleToPx,
            maxRadiusPx: (fx[base + 3] ?? 0) * scaleToPx,
            ageFrames: 0,
            maxFrames: 24,
          });
        }
      }
    }

    empOverlay.clear();
    for (let i = this.activeEmpRings.length - 1; i >= 0; i--) {
      const ring = this.activeEmpRings[i];
      if (ring === undefined) continue;
      ring.ageFrames++;
      if (ring.ageFrames > ring.maxFrames) {
        this.activeEmpRings.splice(i, 1);
        continue;
      }
      const progress = ring.ageFrames / ring.maxFrames;
      const radius = Math.max(12, ring.maxRadiusPx * progress);
      empOverlay
        .circle(ring.xPx, ring.yPx, radius)
        .stroke({
          width: 4 * (1 - progress) + 1,
          color: NULLSWARM_THEME.empWaveHex,
          alpha: 1 - progress,
        });
    }

    // Center camera smoothly on focus runner using logical app.screen dimensions
    const screenW = this.app.screen.width;
    const screenH = this.app.screen.height;
    world.position.set(screenW / 2 - camX, screenH / 2 - camY);

    this.app.render();
  }

  private destroyApp(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.enemyTexture?.destroy(true);
    this.enemyTexture = null;
    this.projectileTexture?.destroy(true);
    this.projectileTexture = null;
    this.app.destroy(
      { removeView: true, releaseGlobalResources: true },
      { children: true, texture: true, textureSource: true },
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    void this.initPromise.then(() => {
      if (this.app.renderer !== undefined) {
        this.destroyApp();
      }
    });
  }
}
