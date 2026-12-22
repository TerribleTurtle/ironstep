export const DEFAULT_VISUAL_SMOOTH_CAPACITY = 256 as const;
export const DEFAULT_VISUAL_SMOOTH_HALF_LIFE_MS = 50 as const;
export const DEFAULT_VISUAL_SMOOTH_MAX_SNAP = 128 as const;
export const DEFAULT_VISUAL_SMOOTH_EPSILON = 0.25 as const;

export interface VisualErrorSmootherOptions {
  /** Number of pre-allocated entity slots (`>= 1`, defaults to `256`). */
  readonly capacity?: number;
  /** Exponential decay half-life in milliseconds (`> 0`, defaults to `50`). */
  readonly halfLifeMs?: number;
  /** Maximum correction distance before snapping directly to zero (`> 0`, defaults to `128`). */
  readonly maxSnapDistance?: number;
  /** Residual error magnitude below which offsets snap to zero (`>= 0`, defaults to `0.25`). */
  readonly epsilon?: number;
}

/**
 * Pre-allocated, zero-GC 2D visual error smoother for hiding small rollback
 * position corrections over a short exponential decay window while snapping
 * intentional large teleports immediately.
 */
export class VisualErrorSmoother {
  private readonly capacity: number;
  private readonly halfLifeMs: number;
  private readonly maxSnapSq: number;
  private readonly epsilonSq: number;
  private readonly errX: Float32Array;
  private readonly errY: Float32Array;
  private readonly active: Uint8Array;
  private activeCount = 0;

  public constructor(options: VisualErrorSmootherOptions = {}) {
    const capacity = options.capacity ?? DEFAULT_VISUAL_SMOOTH_CAPACITY;
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(
        `VisualErrorSmoother capacity must be an integer >= 1, got ${capacity}`,
      );
    }

    const halfLifeMs = options.halfLifeMs ?? DEFAULT_VISUAL_SMOOTH_HALF_LIFE_MS;
    if (!Number.isFinite(halfLifeMs) || halfLifeMs <= 0) {
      throw new RangeError(
        `VisualErrorSmoother halfLifeMs must be a finite number > 0, got ${halfLifeMs}`,
      );
    }

    const maxSnapDistance =
      options.maxSnapDistance ?? DEFAULT_VISUAL_SMOOTH_MAX_SNAP;
    if (!Number.isFinite(maxSnapDistance) || maxSnapDistance <= 0) {
      throw new RangeError(
        `VisualErrorSmoother maxSnapDistance must be a finite number > 0, got ${maxSnapDistance}`,
      );
    }

    const epsilon = options.epsilon ?? DEFAULT_VISUAL_SMOOTH_EPSILON;
    if (!Number.isFinite(epsilon) || epsilon < 0) {
      throw new RangeError(
        `VisualErrorSmoother epsilon must be a finite number >= 0, got ${epsilon}`,
      );
    }

    this.capacity = capacity;
    this.halfLifeMs = halfLifeMs;
    this.maxSnapSq = maxSnapDistance * maxSnapDistance;
    this.epsilonSq = epsilon * epsilon;
    this.errX = new Float32Array(capacity);
    this.errY = new Float32Array(capacity);
    this.active = new Uint8Array(capacity);
  }

  public getCapacity(): number {
    return this.capacity;
  }

  public getActiveCount(): number {
    return this.activeCount;
  }

  /**
   * Accumulate a visual rollback delta (`oldRenderPos - newSimPos`) on `slot`.
   * If the resulting error magnitude exceeds `maxSnapDistance`, clears the slot immediately.
   */
  public recordCorrection(slot: number, deltaX: number, deltaY: number): void {
    if (
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= this.capacity ||
      !Number.isFinite(deltaX) ||
      !Number.isFinite(deltaY)
    ) {
      return;
    }

    const nextX = (this.errX[slot] ?? 0) + deltaX;
    const nextY = (this.errY[slot] ?? 0) + deltaY;
    const distSq = nextX * nextX + nextY * nextY;

    if (distSq > this.maxSnapSq || distSq <= this.epsilonSq) {
      this.clearSlot(slot);
      return;
    }

    this.errX[slot] = nextX;
    this.errY[slot] = nextY;
    if (this.active[slot] === 0) {
      this.active[slot] = 1;
      this.activeCount += 1;
    }
  }

  /** Advance exponential decay by `dtMs` milliseconds and return remaining active slot count. */
  public decay(dtMs: number): number {
    if (this.activeCount === 0 || !Number.isFinite(dtMs) || dtMs <= 0) {
      return this.activeCount;
    }

    const factor = Math.pow(0.5, dtMs / this.halfLifeMs);
    const errX = this.errX;
    const errY = this.errY;
    const active = this.active;
    const epsSq = this.epsilonSq;

    for (let i = 0; i < this.capacity; i += 1) {
      if (active[i] === 0) continue;
      const nx = (errX[i] ?? 0) * factor;
      const ny = (errY[i] ?? 0) * factor;
      if (nx * nx + ny * ny <= epsSq) {
        errX[i] = 0;
        errY[i] = 0;
        active[i] = 0;
        this.activeCount -= 1;
      } else {
        errX[i] = nx;
        errY[i] = ny;
      }
    }
    return this.activeCount;
  }

  public getOffsetX(slot: number): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.capacity) {
      return 0;
    }
    return this.errX[slot] ?? 0;
  }

  public getOffsetY(slot: number): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.capacity) {
      return 0;
    }
    return this.errY[slot] ?? 0;
  }

  public clearSlot(slot: number): void {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.capacity) {
      return;
    }
    if (this.active[slot] === 1) {
      this.active[slot] = 0;
      this.activeCount -= 1;
    }
    this.errX[slot] = 0;
    this.errY[slot] = 0;
  }

  public clear(): void {
    if (this.activeCount === 0) {
      return;
    }
    this.errX.fill(0);
    this.errY.fill(0);
    this.active.fill(0);
    this.activeCount = 0;
  }
}
