import {
  VisualErrorSmoother,
  lerpQ10ToFloat,
} from '@terribleturtles/ironstep/runtime';
import { UNIT_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import type { RenderFrame } from '@terribleturtles/ironstep/sim';
import {
  GRID_H,
  GRID_W,
  MAX_UNITS,
  UNIT_KIND_PLAYER,
} from './sim/fieldSim.js';
import type { FieldHud, FieldWorldDelta } from './sim/fieldSim.js';

export class CanvasFieldRenderer {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly widthPx: number;
  private readonly heightPx: number;
  private readonly tilePx: number;
  private readonly smoother: VisualErrorSmoother;
  private readonly lastDrawX = new Float32Array(MAX_UNITS);
  private readonly lastDrawY = new Float32Array(MAX_UNITS);
  private readonly hasLastDraw = new Uint8Array(MAX_UNITS);
  private walls: Uint8Array = new Uint8Array(GRID_W * GRID_H);
  private lastTick = -1;
  private lastBranchId = -1;
  private lastRollbackCount = 0;

  public constructor(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (ctx === null) {
      throw new Error('2D Canvas context unavailable');
    }
    this.ctx = ctx;
    this.widthPx = canvas.width;
    this.heightPx = canvas.height;
    this.tilePx = Math.min(canvas.width / GRID_W, canvas.height / GRID_H);
    this.smoother = new VisualErrorSmoother({
      capacity: MAX_UNITS,
      halfLifeMs: 55,
      maxSnapDistance: this.tilePx * 4,
      epsilon: 0.25,
    });
  }

  public getActiveSmoothCount(): number {
    return this.smoother.getActiveCount();
  }

  public reset(): void {
    this.smoother.clear();
    this.hasLastDraw.fill(0);
    this.lastTick = -1;
    this.lastBranchId = -1;
    this.lastRollbackCount = 0;
  }

  public render(
    frame: RenderFrame<FieldWorldDelta, FieldHud>,
    alpha: number,
    dtMs: number,
    rollbackCount = 0,
  ): void {
    const { meta, unitBuf } = frame;
    if (meta.worldDelta !== null) {
      this.walls = meta.worldDelta.walls;
    }

    const rollbackOrBranchReset =
      this.lastTick >= 0 &&
      (rollbackCount > this.lastRollbackCount ||
        meta.branchId !== this.lastBranchId ||
        meta.tick < this.lastTick);
    const units = new Int32Array(unitBuf, 0, meta.activeUnits * UNIT_STRIDE_I32);

    if (rollbackOrBranchReset) {
      for (let i = 0; i < meta.activeUnits; i += 1) {
        if (this.hasLastDraw[i] === 0) continue;
        const base = i * UNIT_STRIDE_I32;
        const simX = lerpQ10ToFloat(units[base] ?? 0, units[base + 2] ?? 0, alpha, this.tilePx);
        const simY = lerpQ10ToFloat(units[base + 1] ?? 0, units[base + 3] ?? 0, alpha, this.tilePx);
        this.smoother.recordCorrection(
          i,
          (this.lastDrawX[i] ?? simX) - simX,
          (this.lastDrawY[i] ?? simY) - simY,
        );
      }
    }

    this.smoother.decay(dtMs);
    this.lastTick = meta.tick;
    this.lastBranchId = meta.branchId;
    this.lastRollbackCount = rollbackCount;

    const ctx = this.ctx;
    ctx.fillStyle = '#0b0f14';
    ctx.fillRect(0, 0, this.widthPx, this.heightPx);

    // Subtle tile grid and obstacles
    ctx.strokeStyle = '#18202c';
    ctx.lineWidth = 1;
    for (let x = 0; x <= GRID_W; x += 1) {
      const px = x * this.tilePx;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, GRID_H * this.tilePx);
      ctx.stroke();
    }
    for (let y = 0; y <= GRID_H; y += 1) {
      const py = y * this.tilePx;
      ctx.beginPath();
      ctx.moveTo(0, py);
      ctx.lineTo(GRID_W * this.tilePx, py);
      ctx.stroke();
    }

    ctx.fillStyle = '#334155';
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) {
        if ((this.walls[y * GRID_W + x] ?? 0) !== 0) {
          ctx.fillRect(
            x * this.tilePx + 1,
            y * this.tilePx + 1,
            this.tilePx - 2,
            this.tilePx - 2,
          );
        }
      }
    }

    // Draw interpolated, rollback-smoothed units from 3-buffer Transferable payload
    for (let i = 0; i < meta.activeUnits; i += 1) {
      const base = i * UNIT_STRIDE_I32;
      const simX = lerpQ10ToFloat(units[base] ?? 0, units[base + 2] ?? 0, alpha, this.tilePx);
      const simY = lerpQ10ToFloat(units[base + 1] ?? 0, units[base + 3] ?? 0, alpha, this.tilePx);
      const drawX = simX + this.smoother.getOffsetX(i);
      const drawY = simY + this.smoother.getOffsetY(i);
      this.lastDrawX[i] = drawX;
      this.lastDrawY[i] = drawY;
      this.hasLastDraw[i] = 1;

      const kind = units[base + 4] ?? 0;
      const slot = units[base + 5] ?? i;
      ctx.beginPath();
      if (kind === UNIT_KIND_PLAYER) {
        ctx.fillStyle = slot === 0 ? '#38bdf8' : '#f59e0b';
        ctx.arc(drawX, drawY, this.tilePx * 0.42, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = 2;
        ctx.stroke();
      } else {
        ctx.fillStyle = slot % 2 === 0 ? '#a78bfa' : '#34d399';
        ctx.arc(drawX, drawY, this.tilePx * 0.24, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}
