import {
  Particle,
  ParticleContainer,
  Rectangle,
  Texture,
  TextureSource,
} from 'pixi.js';
import {
  ATLAS_SLOT,
  ATLAS_SLOT_COUNT,
  DEEP_SPACE_VAULT_THEME,
  NEON_ATLAS_THEME,
  OFF_SCREEN_COORD,
} from './theme.ts';
import type { NullSwarmThemePack } from './theme.ts';

function drawGlowingHalo(
  ctx: CanvasRenderingContext2D,
  radius: number,
  color: string,
): void {
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

function drawSlot(
  ctx: CanvasRenderingContext2D,
  slotIndex: number,
  drawFn: (c: CanvasRenderingContext2D) => void,
): void {
  const s = NEON_ATLAS_THEME.slotSize;
  ctx.save();
  ctx.translate(slotIndex * s + s * 0.5, s * 0.5);
  drawFn(ctx);
  ctx.restore();
}

/**
 * Bake a seamless `112x112` (`4x4` tile) moody metallic floor deck texture driven by `themePack`.
 * Zero bright neon wireframe grids — low-frequency slate deck plates so enemies and bullets pop!
 */
export function createProceduralFloorTileCanvas(
  themePack: NullSwarmThemePack = DEEP_SPACE_VAULT_THEME,
): HTMLCanvasElement {
  const size = 112;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    throw new Error('Failed to create 2D context for Null Swarm floor tile');
  }
  const p = themePack.palette;

  ctx.fillStyle = p.floorBaseHex;
  ctx.fillRect(0, 0, size, size);

  // Subtle recessed metallic deck plates (2x2 large panels per 112px repeat)
  ctx.fillStyle = p.floorPlateHex;
  ctx.fillRect(2, 2, 52, 52);
  ctx.fillRect(58, 58, 52, 52);

  // Dark bevel seams
  ctx.strokeStyle = p.floorSeamHex;
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, size - 2, size - 2);
  ctx.beginPath();
  ctx.moveTo(56, 0);
  ctx.lineTo(56, size);
  ctx.moveTo(0, 56);
  ctx.lineTo(size, 56);
  ctx.stroke();

  // Subtle corner bolts/rivets for depth & motion cue while scrolling
  ctx.fillStyle = p.floorRivetHex;
  const bolts: readonly (readonly [number, number])[] = [
    [8, 8],
    [48, 8],
    [8, 48],
    [48, 48],
    [64, 64],
    [104, 64],
    [64, 104],
    [104, 104],
  ];
  for (const [bx, by] of bolts) {
    ctx.beginPath();
    ctx.arc(bx, by, 1.5, 0, Math.PI * 2);
    ctx.fill();
  }

  return canvas;
}

/**
 * Bake all 13 distinct role silhouettes (4 enemies, 4 projectiles, 4 pickups incl. Supply Crate,
 * and Sawblade Orbit) onto ONE shared procedural `<canvas>` atlas (`416x32`).
 * Distinct non-diamond shape language: bugs, heavy armored boxes, swept blades, round orbs,
 * chunky bright-cored bullets, and dark-outlined hostile plasma!
 */
export function createProceduralNeonAtlasCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = NEON_ATLAS_THEME.canvasWidth;
  canvas.height = NEON_ATLAS_THEME.canvasHeight;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    throw new Error('Failed to create 2D context for Null Swarm atlas');
  }

  // Slot 0: Null Mite — spiky insectoid crimson swarmer (round carapace + legs, NOT a diamond)
  drawSlot(ctx, ATLAS_SLOT.enemyMite, (c) => {
    drawGlowingHalo(c, 13, 'rgba(225, 29, 72, 0.24)');
    // Spider-like legs
    c.strokeStyle = '#9f1239';
    c.lineWidth = 2.2;
    for (const dy of [-5, 0, 5]) {
      c.beginPath();
      c.moveTo(-12, dy);
      c.lineTo(12, dy);
      c.stroke();
    }
    // Dark outline + round crimson carapace
    c.beginPath();
    c.arc(0, 0, 8.2, 0, Math.PI * 2);
    c.fillStyle = '#e11d48';
    c.fill();
    c.lineWidth = 1.8;
    c.strokeStyle = '#181016';
    c.stroke();
    // Bright predator eyes
    c.fillStyle = '#fef08a';
    c.fillRect(-4, -3.5, 2.8, 2.8);
    c.fillRect(1.2, -3.5, 2.8, 2.8);
  });

  // Slot 1: Firewall Hulk — heavy armored boxy juggernaut with iron shoulders & glowing visor
  drawSlot(ctx, ATLAS_SLOT.enemyHulk, (c) => {
    drawGlowingHalo(c, 15, 'rgba(234, 88, 12, 0.24)');
    c.fillStyle = '#c2410c';
    c.strokeStyle = '#1c120c';
    c.lineWidth = 2.2;
    c.fillRect(-12, -10, 24, 20);
    c.strokeRect(-12, -10, 24, 20);
    // Heavy steel pauldrons
    c.fillStyle = '#78716c';
    c.fillRect(-13.5, -11, 6, 22);
    c.fillRect(7.5, -11, 6, 22);
    c.strokeRect(-13.5, -11, 6, 22);
    c.strokeRect(7.5, -11, 6, 22);
    // Glowing amber slit visor
    c.fillStyle = '#fef08a';
    c.fillRect(-6, -3, 12, 5);
  });

  // Slot 2: Glitch Dasher — sharp swept-back violet delta-wing striker
  drawSlot(ctx, ATLAS_SLOT.enemyDasher, (c) => {
    drawGlowingHalo(c, 13.5, 'rgba(192, 38, 211, 0.28)');
    c.beginPath();
    c.moveTo(0, -13);
    c.lineTo(12, 10);
    c.lineTo(4, 5);
    c.lineTo(0, 11);
    c.lineTo(-4, 5);
    c.lineTo(-12, 10);
    c.closePath();
    c.fillStyle = '#c026d3';
    c.fill();
    c.lineWidth = 1.8;
    c.strokeStyle = '#f5d0fe';
    c.stroke();
    c.beginPath();
    c.arc(0, -3, 3, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 3: Leech Drone — dark hexagonal turret ring with toxic lime core
  drawSlot(ctx, ATLAS_SLOT.enemyLeech, (c) => {
    drawGlowingHalo(c, 13.5, 'rgba(101, 163, 13, 0.26)');
    c.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3 - Math.PI / 6;
      const x = Math.cos(a) * 11.5;
      const y = Math.sin(a) * 11.5;
      if (i === 0) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.closePath();
    c.fillStyle = '#365314';
    c.fill();
    c.lineWidth = 2.2;
    c.strokeStyle = '#a3e635';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 5.5, 0, Math.PI * 2);
    c.fillStyle = '#090a0f';
    c.fill();
    c.beginPath();
    c.arc(0, 0, 3.6, 0, Math.PI * 2);
    c.fillStyle = '#d9f99d';
    c.fill();
  });

  // Slot 4: Pulse Shard — bold golden-white kinetic bolt (bright core + warm amber halo, impossible to miss)
  drawSlot(ctx, ATLAS_SLOT.projPulse, (c) => {
    drawGlowingHalo(c, 13, 'rgba(251, 191, 36, 0.42)');
    c.beginPath();
    c.arc(0, 0, 8.2, 0, Math.PI * 2);
    c.fillStyle = '#f59e0b';
    c.fill();
    c.lineWidth = 1.8;
    c.strokeStyle = '#fef3c7';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 4.4, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 5: Logic Bomb — heavy iron proximity mine with caution beacon
  drawSlot(ctx, ATLAS_SLOT.projBomb, (c) => {
    drawGlowingHalo(c, 14, 'rgba(249, 115, 22, 0.36)');
    c.beginPath();
    c.arc(0, 0, 10, 0, Math.PI * 2);
    c.fillStyle = '#292524';
    c.fill();
    c.lineWidth = 2.5;
    c.strokeStyle = '#f97316';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 4.5, 0, Math.PI * 2);
    c.fillStyle = '#fef08a';
    c.fill();
  });

  // Slot 6: Nano Seeker — bright violet-white homing warhead
  drawSlot(ctx, ATLAS_SLOT.projSeeker, (c) => {
    drawGlowingHalo(c, 13, 'rgba(192, 132, 252, 0.4)');
    c.beginPath();
    c.arc(0, 0, 7.6, 0, Math.PI * 2);
    c.fillStyle = '#a855f7';
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = '#ffffff';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 3.6, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 7: Enemy Bolt — HIGH-CONTRAST DANGER ORB (thick black outline + neon magenta/red + pure white core)
  drawSlot(ctx, ATLAS_SLOT.projEnemyBolt, (c) => {
    drawGlowingHalo(c, 14.5, 'rgba(255, 42, 95, 0.45)');
    c.beginPath();
    c.arc(0, 0, 10.5, 0, Math.PI * 2);
    c.fillStyle = '#090a0f';
    c.fill();
    c.beginPath();
    c.arc(0, 0, 8.2, 0, Math.PI * 2);
    c.fillStyle = '#ff2a5f';
    c.fill();
    c.beginPath();
    c.arc(0, 0, 4.2, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 8: Data Shard — cool flat cyan XP gem (low visual weight so bullets command priority)
  drawSlot(ctx, ATLAS_SLOT.pickupShard, (c) => {
    c.beginPath();
    c.moveTo(0, -8.5);
    c.lineTo(6, 0);
    c.lineTo(0, 8.5);
    c.lineTo(-6, 0);
    c.closePath();
    c.fillStyle = '#0284c7';
    c.fill();
    c.lineWidth = 1.4;
    c.strokeStyle = '#7dd3fc';
    c.stroke();
    c.beginPath();
    c.moveTo(0, -4);
    c.lineTo(2.5, 0);
    c.lineTo(0, 4);
    c.lineTo(-2.5, 0);
    c.closePath();
    c.fillStyle = '#e0f2fe';
    c.fill();
  });

  // Slot 9: Reboot Cell — sky-blue hourglass/chrono canister
  drawSlot(ctx, ATLAS_SLOT.pickupReboot, (c) => {
    drawGlowingHalo(c, 13.5, 'rgba(56, 189, 248, 0.38)');
    c.fillStyle = '#0369a1';
    c.fillRect(-8, -9, 16, 18);
    c.lineWidth = 2;
    c.strokeStyle = '#bae6fd';
    c.strokeRect(-8, -9, 16, 18);
    c.beginPath();
    c.moveTo(-4, -5);
    c.lineTo(4, -5);
    c.lineTo(-4, 5);
    c.lineTo(4, 5);
    c.closePath();
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 10: Med Patch — crisp emerald-and-white repair medkit
  drawSlot(ctx, ATLAS_SLOT.pickupMed, (c) => {
    drawGlowingHalo(c, 13, 'rgba(34, 197, 94, 0.36)');
    c.fillStyle = '#15803d';
    c.fillRect(-9.5, -8.5, 19, 17);
    c.lineWidth = 1.8;
    c.strokeStyle = '#bbf7d0';
    c.strokeRect(-9.5, -8.5, 19, 17);
    c.fillStyle = '#ffffff';
    c.fillRect(-2.5, -6, 5, 12);
    c.fillRect(-6, -2.5, 12, 5);
  });

  // Slot 11: Orbit Blade — toothed golden metallic sawblade
  drawSlot(ctx, ATLAS_SLOT.orbitBlade, (c) => {
    drawGlowingHalo(c, 13.5, 'rgba(245, 158, 11, 0.36)');
    c.beginPath();
    for (let t = 0; t < 16; t++) {
      const a = (t * Math.PI) / 8;
      const rad = t % 2 === 0 ? 12 : 7.5;
      const x = Math.cos(a) * rad;
      const y = Math.sin(a) * rad;
      if (t === 0) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.closePath();
    c.fillStyle = '#f59e0b';
    c.fill();
    c.lineWidth = 1.4;
    c.strokeStyle = '#fef3c7';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 3.6, 0, Math.PI * 2);
    c.fillStyle = '#1e293b';
    c.fill();
  });

  // Slot 12: Supply Crate — gleaming golden-amber evolution chest with bright beacon glow
  drawSlot(ctx, ATLAS_SLOT.pickupCrate, (c) => {
    drawGlowingHalo(c, 15.5, 'rgba(251, 191, 36, 0.48)');
    c.fillStyle = '#b45309';
    c.fillRect(-10.5, -8.5, 21, 17);
    c.lineWidth = 2.2;
    c.strokeStyle = '#fef08a';
    c.strokeRect(-10.5, -8.5, 21, 17);
    // Gold latch & bands
    c.fillStyle = '#fbbf24';
    c.fillRect(-10.5, -2, 21, 4);
    c.fillStyle = '#ffffff';
    c.fillRect(-3, -4, 6, 8);
  });

  return canvas;
}

/**
 * Slice all 13 sub-textures from ONE shared `TextureSource` so every PixiJS v8
 * `ParticleContainer` pool binds the exact same GPU atlas source.
 */
export function createNeonAtlasTextures(
  atlasSource: TextureSource,
): readonly Texture[] {
  const slot = NEON_ATLAS_THEME.slotSize;
  const out: Texture[] = [];
  for (let i = 0; i < ATLAS_SLOT_COUNT; i++) {
    out.push(
      new Texture({
        source: atlasSource,
        frame: new Rectangle(i * slot, 0, slot, slot),
      }),
    );
  }
  return out;
}

export interface PooledParticleLayer {
  readonly container: ParticleContainer<Particle>;
  readonly pool: Particle[];
  prevCount: number;
}

/**
 * Create a PixiJS v8 `ParticleContainer<Particle>` with:
 * - explicit `boundsArea` covering scrolling world coordinates
 * - minimal `dynamicProperties: { position: true }` (all other flags false)
 * - pre-allocated `Particle` pool parked at `OFF_SCREEN_COORD`
 * - `addParticle(...pool)` + `container.update()` upload mark
 * - hidden by default (`visible = false`) until active count > 0
 */
export function createPreallocatedParticlePool(
  texture: Texture,
  capacity: number,
  arenaPxW: number,
  arenaPxH: number,
  scale: number,
  originX = 0,
  originY = 0,
): PooledParticleLayer {
  const container = new ParticleContainer<Particle>({
    texture,
    boundsArea: new Rectangle(originX, originY, arenaPxW, arenaPxH),
    dynamicProperties: {
      position: true,
      rotation: false,
      vertex: false,
      uvs: false,
      color: false,
    },
  });
  container.visible = false;

  const pool: Particle[] = [];
  for (let i = 0; i < capacity; i++) {
    pool.push(
      new Particle({
        texture,
        x: OFF_SCREEN_COORD,
        y: OFF_SCREEN_COORD,
        anchorX: 0.5,
        anchorY: 0.5,
        scaleX: scale,
        scaleY: scale,
      }),
    );
  }
  container.addParticle(...pool);
  container.update();

  return { container, pool, prevCount: 0 };
}
