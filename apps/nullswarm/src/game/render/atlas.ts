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
  NEON_ATLAS_THEME,
  OFF_SCREEN_COORD,
} from './theme.ts';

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
 * Bake all 12 cyber-neon entity silhouettes (4 enemies, 4 projectiles, 3 pickups,
 * and Orbiting Blades) onto ONE shared procedural `<canvas>` atlas (`384x32`).
 * Guarantees every PixiJS v8 `ParticleContainer` pool shares a single GPU texture source.
 */
export function createProceduralNeonAtlasCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = NEON_ATLAS_THEME.canvasWidth;
  canvas.height = NEON_ATLAS_THEME.canvasHeight;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    throw new Error('Failed to create 2D context for Null Swarm neon atlas');
  }

  // Slot 0: Null Mite — neon rose cyber diamond with hot pink core
  drawSlot(ctx, ATLAS_SLOT.enemyMite, (c) => {
    drawGlowingHalo(c, 13, 'rgba(244, 63, 94, 0.28)');
    c.beginPath();
    c.moveTo(0, -11);
    c.lineTo(10, 0);
    c.lineTo(0, 11);
    c.lineTo(-10, 0);
    c.closePath();
    c.fillStyle = '#f43f5e';
    c.fill();
    c.lineWidth = 1.6;
    c.strokeStyle = '#fda4af';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 3.6, 0, Math.PI * 2);
    c.fillStyle = '#fff1f2';
    c.fill();
  });

  // Slot 1: Firewall Hulk — heavy chamfered orange armor octagon + steel plates
  drawSlot(ctx, ATLAS_SLOT.enemyHulk, (c) => {
    drawGlowingHalo(c, 14.5, 'rgba(249, 115, 22, 0.28)');
    const r = 12;
    const cut = 5.4;
    c.beginPath();
    c.moveTo(-cut, -r);
    c.lineTo(cut, -r);
    c.lineTo(r, -cut);
    c.lineTo(r, cut);
    c.lineTo(cut, r);
    c.lineTo(-cut, r);
    c.lineTo(-r, cut);
    c.lineTo(-r, -cut);
    c.closePath();
    c.fillStyle = '#ea580c';
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = '#fdba74';
    c.stroke();
    c.fillStyle = '#fef3c7';
    c.fillRect(-10, -3.5, 4, 7);
    c.fillRect(6, -3.5, 4, 7);
    c.beginPath();
    c.arc(0, 0, 4, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 2: Glitch Dasher — sleek magenta stealth chevron with cyan core
  drawSlot(ctx, ATLAS_SLOT.enemyDasher, (c) => {
    drawGlowingHalo(c, 13.5, 'rgba(232, 121, 249, 0.28)');
    c.beginPath();
    c.moveTo(0, -12);
    c.lineTo(11, 9);
    c.lineTo(0, 4);
    c.lineTo(-11, 9);
    c.closePath();
    c.fillStyle = '#d946ef';
    c.fill();
    c.lineWidth = 1.6;
    c.strokeStyle = '#f5d0fe';
    c.stroke();
    c.beginPath();
    c.arc(0, -2, 3.2, 0, Math.PI * 2);
    c.fillStyle = '#67e8f9';
    c.fill();
  });

  // Slot 3: Leech Drone — lime hexagonal emitter ring with toxic core
  drawSlot(ctx, ATLAS_SLOT.enemyLeech, (c) => {
    drawGlowingHalo(c, 13.5, 'rgba(132, 204, 22, 0.26)');
    c.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3 - Math.PI / 6;
      const x = Math.cos(a) * 11;
      const y = Math.sin(a) * 11;
      if (i === 0) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.closePath();
    c.fillStyle = '#65a30d';
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = '#bef264';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 5.2, 0, Math.PI * 2);
    c.fillStyle = '#0f172a';
    c.fill();
    c.beginPath();
    c.arc(0, 0, 3, 0, Math.PI * 2);
    c.fillStyle = '#ecfccb';
    c.fill();
  });

  // Slot 4: Pulse Shard — electric cyan glowing lance diamond
  drawSlot(ctx, ATLAS_SLOT.projPulse, (c) => {
    drawGlowingHalo(c, 12, 'rgba(103, 232, 249, 0.34)');
    c.beginPath();
    c.moveTo(0, -11);
    c.lineTo(7, 0);
    c.lineTo(0, 11);
    c.lineTo(-7, 0);
    c.closePath();
    c.fillStyle = '#22d3ee';
    c.fill();
    c.beginPath();
    c.arc(0, 0, 3.4, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 5: Logic Bomb — amber cyber-mine octagon with caution ring
  drawSlot(ctx, ATLAS_SLOT.projBomb, (c) => {
    drawGlowingHalo(c, 13, 'rgba(251, 191, 36, 0.32)');
    c.beginPath();
    c.arc(0, 0, 9.5, 0, Math.PI * 2);
    c.fillStyle = '#d97706';
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = '#fde68a';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 4, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 6: Nano Seeker — violet homing dart with bright tip
  drawSlot(ctx, ATLAS_SLOT.projSeeker, (c) => {
    drawGlowingHalo(c, 12, 'rgba(192, 132, 252, 0.34)');
    c.beginPath();
    c.moveTo(0, -11);
    c.lineTo(8, 7);
    c.lineTo(0, 3);
    c.lineTo(-8, 7);
    c.closePath();
    c.fillStyle = '#a855f7';
    c.fill();
    c.lineWidth = 1.4;
    c.strokeStyle = '#f3e8ff';
    c.stroke();
    c.beginPath();
    c.arc(0, -3, 2.8, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 7: Enemy Bolt — glowing crimson plasma orb
  drawSlot(ctx, ATLAS_SLOT.projEnemyBolt, (c) => {
    drawGlowingHalo(c, 12, 'rgba(251, 113, 133, 0.36)');
    c.beginPath();
    c.arc(0, 0, 7.5, 0, Math.PI * 2);
    c.fillStyle = '#f43f5e';
    c.fill();
    c.lineWidth = 1.6;
    c.strokeStyle = '#ffe4e6';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 3.2, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 8: Data Shard — teal glowing XP crystal diamond
  drawSlot(ctx, ATLAS_SLOT.pickupShard, (c) => {
    drawGlowingHalo(c, 11, 'rgba(45, 212, 191, 0.34)');
    c.beginPath();
    c.moveTo(0, -10);
    c.lineTo(7, 0);
    c.lineTo(0, 10);
    c.lineTo(-7, 0);
    c.closePath();
    c.fillStyle = '#14b8a6';
    c.fill();
    c.lineWidth = 1.4;
    c.strokeStyle = '#99f6e4';
    c.stroke();
    c.beginPath();
    c.moveTo(0, -5);
    c.lineTo(3, 0);
    c.lineTo(0, 5);
    c.lineTo(-3, 0);
    c.closePath();
    c.fillStyle = '#f0fdfa';
    c.fill();
  });

  // Slot 9: Reboot Cell — sky-blue system restore core chip
  drawSlot(ctx, ATLAS_SLOT.pickupReboot, (c) => {
    drawGlowingHalo(c, 13, 'rgba(56, 189, 248, 0.38)');
    c.fillStyle = '#0284c7';
    c.fillRect(-8, -8, 16, 16);
    c.lineWidth = 2;
    c.strokeStyle = '#bae6fd';
    c.strokeRect(-8, -8, 16, 16);
    c.beginPath();
    c.moveTo(2, -6);
    c.lineTo(-3, 1);
    c.lineTo(1, 1);
    c.lineTo(-2, 6);
    c.lineTo(4, -1);
    c.lineTo(0, -1);
    c.closePath();
    c.fillStyle = '#ffffff';
    c.fill();
  });

  // Slot 10: Med Patch — emerald repair cross
  drawSlot(ctx, ATLAS_SLOT.pickupMed, (c) => {
    drawGlowingHalo(c, 12.5, 'rgba(74, 222, 128, 0.35)');
    c.beginPath();
    c.arc(0, 0, 9.5, 0, Math.PI * 2);
    c.fillStyle = '#16a34a';
    c.fill();
    c.lineWidth = 1.6;
    c.strokeStyle = '#bbf7d0';
    c.stroke();
    c.fillStyle = '#ffffff';
    c.fillRect(-2.5, -6, 5, 12);
    c.fillRect(-6, -2.5, 12, 5);
  });

  // Slot 11: Orbit Blade — emerald/white razor diamond
  drawSlot(ctx, ATLAS_SLOT.orbitBlade, (c) => {
    drawGlowingHalo(c, 13, 'rgba(52, 211, 153, 0.34)');
    c.beginPath();
    c.moveTo(0, -12);
    c.lineTo(9, 0);
    c.lineTo(0, 12);
    c.lineTo(-9, 0);
    c.closePath();
    c.fillStyle = '#10b981';
    c.fill();
    c.lineWidth = 1.8;
    c.strokeStyle = '#ecfdf5';
    c.stroke();
    c.beginPath();
    c.arc(0, 0, 3.2, 0, Math.PI * 2);
    c.fillStyle = '#ffffff';
    c.fill();
  });

  return canvas;
}

/**
 * Slice all 12 sub-textures from ONE shared `TextureSource` so every PixiJS v8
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
 * - explicit `boundsArea`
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
): PooledParticleLayer {
  const container = new ParticleContainer<Particle>({
    texture,
    boundsArea: new Rectangle(0, 0, arenaPxW, arenaPxH),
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
