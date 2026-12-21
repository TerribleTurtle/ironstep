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
  DEFAULT_MAX_PICKUPS,
  DEFAULT_MAX_PROJECTILES,
  ENEMY_KIND_FIREWALL_HULK,
  ENEMY_KIND_GLITCH_DASHER,
  ENEMY_KIND_KERNEL_WARDEN,
  ENEMY_KIND_LEECH_DRONE,
  FX_KIND_ARC,
  FX_KIND_BEAM,
  FX_KIND_BOMB_BLAST,
  FX_KIND_BOSS_SLAM,
  FX_KIND_BOSS_TELEGRAPH,
  FX_KIND_REBOOT_EMP,
  PICKUP_KIND_MED_PATCH,
  PICKUP_KIND_REBOOT_CELL,
  PROJ_KIND_ENEMY_BOLT,
  PROJ_KIND_LOGIC_BOMB,
  PROJ_KIND_NANO_SEEKER,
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
  RENDER_FLAG_REBOOT_SHIELD,
  RENDER_FLAG_SLOWED,
  RENDER_FLAG_TELEGRAPH,
} from '../sim/config.ts';
import type {
  NullSwarmHudTelemetry,
  NullSwarmWorldDelta,
} from '../sim/config.ts';
import { NULLSWARM_THEME, OFF_SCREEN_COORD, TILE_PX } from './theme.ts';

interface RingEffect {
  xPx: number;
  yPx: number;
  maxRadiusPx: number;
  color: number;
  ageFrames: number;
  maxFrames: number;
}

interface LineEffect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
  color: number;
  ageFrames: number;
  maxFrames: number;
}

interface BossTelegraphFrame {
  xPx: number;
  yPx: number;
  radiusPx: number;
  progress: number;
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

function resolveEnemyTint(kind: number, slowed: boolean): number {
  if (slowed) return NULLSWARM_THEME.enemySlowedHex;
  switch (kind) {
    case ENEMY_KIND_FIREWALL_HULK:
      return NULLSWARM_THEME.enemyHulkHex;
    case ENEMY_KIND_GLITCH_DASHER:
      return NULLSWARM_THEME.enemyDasherHex;
    case ENEMY_KIND_LEECH_DRONE:
      return NULLSWARM_THEME.enemyLeechHex;
    default:
      return NULLSWARM_THEME.enemyMiteHex;
  }
}

function resolveProjectileTint(kind: number): number {
  switch (kind) {
    case PROJ_KIND_LOGIC_BOMB:
      return NULLSWARM_THEME.logicBombHex;
    case PROJ_KIND_NANO_SEEKER:
      return NULLSWARM_THEME.nanoSeekerHex;
    case PROJ_KIND_ENEMY_BOLT:
      return NULLSWARM_THEME.enemyBoltHex;
    default:
      return NULLSWARM_THEME.pulseShardHex;
  }
}

function resolvePickupTint(kind: number): number {
  switch (kind) {
    case PICKUP_KIND_REBOOT_CELL:
      return NULLSWARM_THEME.pickupRebootHex;
    case PICKUP_KIND_MED_PATCH:
      return NULLSWARM_THEME.pickupMedHex;
    default:
      return NULLSWARM_THEME.pickupShardHex;
  }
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
  private pickupContainer: ParticleContainer<Particle> | null = null;
  private enemyContainer: ParticleContainer<Particle> | null = null;
  private projectileContainer: ParticleContainer<Particle> | null = null;
  private pickupParticles: Particle[] = [];
  private enemyParticles: Particle[] = [];
  private projectileParticles: Particle[] = [];
  private runnerOverlay: Graphics | null = null;
  private fxOverlay: Graphics | null = null;
  private pickupTexture: Texture | null = null;
  private enemyTexture: Texture | null = null;
  private projectileTexture: Texture | null = null;

  private prevPickupCount = 0;
  private prevEnemyCount = 0;
  private prevProjectileCount = 0;
  private lastFxTick = -1;
  private readonly activeRings: RingEffect[] = [];
  private readonly activeLines: LineEffect[] = [];
  private activeBossTelegraph: BossTelegraphFrame | null = null;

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
    const arenaBounds = new Rectangle(0, 0, arenaPxW, arenaPxH);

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

    // Pre-allocated ParticleContainer pool for data-shard pickups
    const pickupTex = createDiamondTexture(10, '#ffffff');
    this.pickupTexture = pickupTex;
    const pickupContainer = new ParticleContainer<Particle>({
      texture: pickupTex,
      boundsArea: arenaBounds,
      dynamicProperties: { position: true, color: true },
    });
    pickupContainer.visible = false;
    const pickupPool: Particle[] = [];
    for (let i = 0; i < DEFAULT_MAX_PICKUPS; i++) {
      pickupPool.push(
        new Particle({
          texture: pickupTex,
          x: OFF_SCREEN_COORD,
          y: OFF_SCREEN_COORD,
          anchorX: 0.5,
          anchorY: 0.5,
        }),
      );
    }
    pickupContainer.addParticle(...pickupPool);
    pickupContainer.update();
    world.addChild(pickupContainer);
    this.pickupContainer = pickupContainer;
    this.pickupParticles = pickupPool;

    // Pre-allocated ParticleContainer pool for swarm enemies (white base tinted by archetype)
    const enemyTex = createCircleTexture(18, '#ffffff', '#e2e8f0');
    this.enemyTexture = enemyTex;
    const enemyContainer = new ParticleContainer<Particle>({
      texture: enemyTex,
      boundsArea: arenaBounds,
      dynamicProperties: { position: true, color: true },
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

    // Pre-allocated ParticleContainer pool for projectiles
    const projTex = createDiamondTexture(12, '#ffffff');
    this.projectileTexture = projTex;
    const projContainer = new ParticleContainer<Particle>({
      texture: projTex,
      boundsArea: arenaBounds,
      dynamicProperties: { position: true, color: true },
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

    const fxOverlay = new Graphics();
    world.addChild(fxOverlay);
    this.fxOverlay = fxOverlay;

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
    const pickupContainer = this.pickupContainer;
    const enemyContainer = this.enemyContainer;
    const projContainer = this.projectileContainer;
    const runnerOverlay = this.runnerOverlay;
    const fxOverlay = this.fxOverlay;
    if (
      world === null ||
      pickupContainer === null ||
      enemyContainer === null ||
      projContainer === null ||
      runnerOverlay === null ||
      fxOverlay === null
    ) {
      return;
    }

    const clampedAlpha = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
    const scaleToPx = TILE_PX / Q10_SCALE;
    const words = new Int32Array(frame.unitBuf);
    const activeCount = frame.meta.activeUnits;

    let pickupIdx = 0;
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
      const subKind =
        (kindAndFlags >>> RENDER_ENTITY_SLOT_SHIFT) & RENDER_ENTITY_SLOT_MASK;

      if (entityType === RENDER_ENTITY_RUNNER) {
        const isDead = (kindAndFlags & RENDER_FLAG_DEAD) !== 0;
        const isDashing = (kindAndFlags & RENDER_FLAG_DASHING) !== 0;
        const hasShield = (kindAndFlags & RENDER_FLAG_REBOOT_SHIELD) !== 0;

        if (!foundFocus || subKind === this.cameraFocusSlot) {
          camX = xPx;
          camY = yPx;
          if (subKind === this.cameraFocusSlot) {
            foundFocus = true;
          }
        }

        const baseColor = isDead
          ? NULLSWARM_THEME.runnerDeadHex
          : isDashing
            ? NULLSWARM_THEME.runnerDashHex
            : (NULLSWARM_THEME.runnerColors[(subKind - 1) & 3] ??
              NULLSWARM_THEME.runnerColors[0]);

        if (hasShield) {
          runnerOverlay
            .circle(xPx, yPx, 20)
            .stroke({ width: 2.5, color: NULLSWARM_THEME.rebootShieldHex, alpha: 0.9 });
        }

        const r = 11;
        runnerOverlay
          .poly([xPx, yPx - r, xPx + r, yPx, xPx, yPx + r, xPx - r, yPx], true)
          .fill(baseColor)
          .stroke({ width: 2, color: 0xffffff, alpha: isDead ? 0.25 : 0.85 });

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
      } else if (entityType === RENDER_ENTITY_ENEMY) {
        const slowed = (kindAndFlags & RENDER_FLAG_SLOWED) !== 0;
        const telegraph = (kindAndFlags & RENDER_FLAG_TELEGRAPH) !== 0;

        if (subKind === ENEMY_KIND_KERNEL_WARDEN) {
          // Render Kernel Warden boss as distinct large cyber octagon chassis + HP bar
          const r = 24;
          const fill = telegraph
            ? 0xfef08a
            : slowed
              ? NULLSWARM_THEME.enemySlowedHex
              : NULLSWARM_THEME.enemyWardenHex;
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
            .stroke({ width: 3, color: 0xffffff, alpha: 0.95 });

          const hp = hpWord & 0xffff;
          const maxHp = Math.max(1, (hpWord >>> 16) & 0xffff);
          const ratio = Math.max(0, Math.min(1, hp / maxHp));
          const barW = 54;
          const barH = 6;
          runnerOverlay
            .rect(xPx - barW / 2, yPx - 34, barW, barH)
            .fill(NULLSWARM_THEME.hpBackHex);
          if (ratio > 0) {
            runnerOverlay
              .rect(xPx - barW / 2, yPx - 34, barW * ratio, barH)
              .fill(NULLSWARM_THEME.enemyWardenHex);
          }
        } else {
          const p = this.enemyParticles[enemyIdx];
          if (p !== undefined) {
            p.x = xPx;
            p.y = yPx;
            p.tint = telegraph ? 0xfef08a : resolveEnemyTint(subKind, slowed);
            enemyIdx++;
          }
        }
      } else if (entityType === RENDER_ENTITY_PROJECTILE) {
        const p = this.projectileParticles[projIdx];
        if (p !== undefined) {
          p.x = xPx;
          p.y = yPx;
          p.tint = resolveProjectileTint(subKind);
          projIdx++;
        }
      } else if (entityType === RENDER_ENTITY_PICKUP) {
        const p = this.pickupParticles[pickupIdx];
        if (p !== undefined) {
          p.x = xPx;
          p.y = yPx;
          p.tint = resolvePickupTint(subKind);
          pickupIdx++;
        }
      } else if (entityType === RENDER_ENTITY_ORBIT_BLADE) {
        const r = 7;
        runnerOverlay
          .poly([xPx, yPx - r, xPx + r, yPx, xPx, yPx + r, xPx - r, yPx], true)
          .fill(NULLSWARM_THEME.orbitBladeHex)
          .stroke({ width: 1.5, color: 0xffffff, alpha: 0.9 });
      }
    }

    // Park unused pooled particles off-screen (0 add/remove allocations)
    for (let i = pickupIdx; i < this.prevPickupCount; i++) {
      const p = this.pickupParticles[i];
      if (p !== undefined) {
        p.x = OFF_SCREEN_COORD;
        p.y = OFF_SCREEN_COORD;
      }
    }
    this.prevPickupCount = pickupIdx;
    pickupContainer.visible = pickupIdx > 0;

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

    // Collect combat & boss FX once per unique sim tick
    if (frame.meta.tick !== this.lastFxTick) {
      this.lastFxTick = frame.meta.tick;
      this.activeBossTelegraph = null;
      const fx = frame.meta.fxEvents;
      if (fx !== null && fx !== undefined) {
        const fxCount = Math.trunc(fx.length / FX_STRIDE_I32);
        for (let i = 0; i < fxCount; i++) {
          const base = i * FX_STRIDE_I32;
          const kind = fx[base] ?? 0;
          if (kind === FX_KIND_REBOOT_EMP) {
            this.activeRings.push({
              xPx: (fx[base + 1] ?? 0) * scaleToPx,
              yPx: (fx[base + 2] ?? 0) * scaleToPx,
              maxRadiusPx: (fx[base + 3] ?? 0) * scaleToPx,
              color: NULLSWARM_THEME.empWaveHex,
              ageFrames: 0,
              maxFrames: 24,
            });
          } else if (kind === FX_KIND_BOMB_BLAST) {
            this.activeRings.push({
              xPx: (fx[base + 1] ?? 0) * scaleToPx,
              yPx: (fx[base + 2] ?? 0) * scaleToPx,
              maxRadiusPx: (fx[base + 3] ?? 0) * scaleToPx,
              color: NULLSWARM_THEME.logicBombHex,
              ageFrames: 0,
              maxFrames: 16,
            });
          } else if (kind === FX_KIND_BOSS_SLAM) {
            this.activeRings.push({
              xPx: (fx[base + 1] ?? 0) * scaleToPx,
              yPx: (fx[base + 2] ?? 0) * scaleToPx,
              maxRadiusPx: (fx[base + 3] ?? 0) * scaleToPx,
              color: NULLSWARM_THEME.bossTelegraphHex,
              ageFrames: 0,
              maxFrames: 20,
            });
          } else if (kind === FX_KIND_ARC) {
            this.activeLines.push({
              x1: (fx[base + 1] ?? 0) * scaleToPx,
              y1: (fx[base + 2] ?? 0) * scaleToPx,
              x2: (fx[base + 3] ?? 0) * scaleToPx,
              y2: (fx[base + 4] ?? 0) * scaleToPx,
              width: 2.5,
              color: NULLSWARM_THEME.arcBoltHex,
              ageFrames: 0,
              maxFrames: 10,
            });
          } else if (kind === FX_KIND_BEAM) {
            this.activeLines.push({
              x1: (fx[base + 1] ?? 0) * scaleToPx,
              y1: (fx[base + 2] ?? 0) * scaleToPx,
              x2: (fx[base + 3] ?? 0) * scaleToPx,
              y2: (fx[base + 4] ?? 0) * scaleToPx,
              width: Math.max(4, (fx[base + 5] ?? 760) * scaleToPx * 0.7),
              color: NULLSWARM_THEME.nullBeamHex,
              ageFrames: 0,
              maxFrames: 12,
            });
          } else if (kind === FX_KIND_BOSS_TELEGRAPH) {
            const rem = fx[base + 4] ?? 0;
            const total = Math.max(1, fx[base + 5] ?? 45);
            this.activeBossTelegraph = {
              xPx: (fx[base + 1] ?? 0) * scaleToPx,
              yPx: (fx[base + 2] ?? 0) * scaleToPx,
              radiusPx: (fx[base + 3] ?? 0) * scaleToPx,
              progress: Math.max(0, Math.min(1, 1 - rem / total)),
            };
          }
        }
      }
    }

    fxOverlay.clear();

    if (this.activeBossTelegraph !== null) {
      const t = this.activeBossTelegraph;
      fxOverlay
        .circle(t.xPx, t.yPx, t.radiusPx)
        .stroke({ width: 2.5, color: NULLSWARM_THEME.bossTelegraphHex, alpha: 0.75 });
      fxOverlay
        .circle(t.xPx, t.yPx, Math.max(8, t.radiusPx * t.progress))
        .fill({ color: NULLSWARM_THEME.bossTelegraphHex, alpha: 0.18 });
    }

    for (let i = this.activeRings.length - 1; i >= 0; i--) {
      const ring = this.activeRings[i];
      if (ring === undefined) continue;
      ring.ageFrames++;
      if (ring.ageFrames > ring.maxFrames) {
        this.activeRings.splice(i, 1);
        continue;
      }
      const progress = ring.ageFrames / ring.maxFrames;
      const radius = Math.max(12, ring.maxRadiusPx * progress);
      fxOverlay
        .circle(ring.xPx, ring.yPx, radius)
        .stroke({
          width: 4 * (1 - progress) + 1,
          color: ring.color,
          alpha: 1 - progress,
        });
    }

    for (let i = this.activeLines.length - 1; i >= 0; i--) {
      const line = this.activeLines[i];
      if (line === undefined) continue;
      line.ageFrames++;
      if (line.ageFrames > line.maxFrames) {
        this.activeLines.splice(i, 1);
        continue;
      }
      const alphaLine = 1 - line.ageFrames / line.maxFrames;
      fxOverlay
        .moveTo(line.x1, line.y1)
        .lineTo(line.x2, line.y2)
        .stroke({
          width: Math.max(1.5, line.width * alphaLine),
          color: line.color,
          alpha: alphaLine,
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
    this.pickupTexture?.destroy(true);
    this.pickupTexture = null;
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
