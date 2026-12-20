import { Q10_SHIFT } from '../sim/types.ts';
import {
  DIR8_VX_Q10,
  DIR8_VY_Q10,
  clampInt,
  distSq,
  divQ10,
  isqrt,
} from '../sim/fixed.ts';

/**
 * 0-GC uniform spatial grid built via counting sort and exclusive prefix sum.
 * Stores unit indices grouped by cell in ascending unit-ID order within each cell.
 */
export class SpatialGrid {
  public readonly width: number;
  public readonly height: number;
  public readonly cellCount: number;
  public readonly maxUnits: number;
  public readonly cellShift: number;

  public readonly unitCell: Int32Array;
  public readonly cellCounts: Int32Array;
  public readonly cellStart: Int32Array;
  public readonly cellCursor: Int32Array;
  public readonly sortedUnitIds: Int32Array;

  public constructor(
    width: number,
    height: number,
    maxUnits: number,
    cellShift: number = Q10_SHIFT,
  ) {
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new RangeError(`SpatialGrid invalid dimensions: ${width}x${height}`);
    }
    if (!Number.isInteger(maxUnits) || maxUnits <= 0) {
      throw new RangeError(`SpatialGrid invalid maxUnits: ${maxUnits}`);
    }
    if (!Number.isInteger(cellShift) || cellShift < 0 || cellShift > 24) {
      throw new RangeError(`SpatialGrid invalid cellShift: ${cellShift}`);
    }

    this.width = width;
    this.height = height;
    this.cellCount = width * height;
    this.maxUnits = maxUnits;
    this.cellShift = cellShift;

    this.unitCell = new Int32Array(maxUnits);
    this.cellCounts = new Int32Array(this.cellCount);
    this.cellStart = new Int32Array(this.cellCount + 1);
    this.cellCursor = new Int32Array(this.cellCount);
    this.sortedUnitIds = new Int32Array(maxUnits);
  }

  /** Rebuild grid buckets for active units [0 .. activeCount - 1] with zero heap allocations. */
  public rebuild(posX: Int32Array, posY: Int32Array, activeCount: number): void {
    if (activeCount < 0 || activeCount > this.maxUnits) {
      throw new RangeError(`SpatialGrid.rebuild activeCount out of range: ${activeCount}`);
    }

    const width = this.width;
    const maxCx = width - 1;
    const maxCy = this.height - 1;
    const shift = this.cellShift;
    const cellCounts = this.cellCounts;
    const unitCell = this.unitCell;
    const cellStart = this.cellStart;
    const cellCursor = this.cellCursor;
    const sortedUnitIds = this.sortedUnitIds;

    cellCounts.fill(0);

    for (let i = 0; i < activeCount; i++) {
      const cx = clampInt((posX[i] ?? 0) >> shift, 0, maxCx);
      const cy = clampInt((posY[i] ?? 0) >> shift, 0, maxCy);
      const cell = cy * width + cx;
      unitCell[i] = cell;
      cellCounts[cell] = (cellCounts[cell] ?? 0) + 1;
    }

    let running = 0;
    const totalCells = this.cellCount;
    for (let c = 0; c < totalCells; c++) {
      cellStart[c] = running;
      cellCursor[c] = running;
      running += cellCounts[c] ?? 0;
    }
    cellStart[totalCells] = running;

    for (let i = 0; i < activeCount; i++) {
      const cell = unitCell[i] ?? 0;
      const dst = cellCursor[cell] ?? 0;
      sortedUnitIds[dst] = i;
      cellCursor[cell] = dst + 1;
    }
  }

  /** Start index (inclusive) in sortedUnitIds for cell (cx, cy). */
  public getCellStart(cx: number, cy: number): number {
    return this.cellStart[cy * this.width + cx] ?? 0;
  }

  /** End index (exclusive) in sortedUnitIds for cell (cx, cy). */
  public getCellEnd(cx: number, cy: number): number {
    return this.cellStart[cy * this.width + cx + 1] ?? 0;
  }

  /**
   * Collect all units within Euclidean radius `radiusQ10` (inclusive) into `outUnitIds`.
   * Returns number of written unit indices.
   */
  public queryRadius(
    centerX: number,
    centerY: number,
    radiusQ10: number,
    posX: Int32Array,
    posY: Int32Array,
    outUnitIds: Int32Array,
    maxResults: number = outUnitIds.length,
    excludeUnitId = -1,
  ): number {
    if (radiusQ10 < 0 || maxResults <= 0) {
      return 0;
    }

    const shift = this.cellShift;
    const width = this.width;
    const minCx = clampInt((centerX - radiusQ10) >> shift, 0, width - 1);
    const maxCx = clampInt((centerX + radiusQ10) >> shift, 0, width - 1);
    const minCy = clampInt((centerY - radiusQ10) >> shift, 0, this.height - 1);
    const maxCy = clampInt((centerY + radiusQ10) >> shift, 0, this.height - 1);

    const radiusSq = radiusQ10 * radiusQ10;
    const limit = maxResults < outUnitIds.length ? maxResults : outUnitIds.length;
    const cellStart = this.cellStart;
    const sortedUnitIds = this.sortedUnitIds;
    let found = 0;

    for (let cy = minCy; cy <= maxCy; cy++) {
      const rowOffset = cy * width;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const cell = rowOffset + cx;
        const start = cellStart[cell] ?? 0;
        const end = cellStart[cell + 1] ?? 0;
        for (let k = start; k < end; k++) {
          const uid = sortedUnitIds[k] ?? 0;
          if (uid === excludeUnitId) continue;
          const dx = (posX[uid] ?? 0) - centerX;
          const dy = (posY[uid] ?? 0) - centerY;
          if (distSq(dx, dy) <= radiusSq) {
            outUnitIds[found] = uid;
            found++;
            if (found >= limit) {
              return found;
            }
          }
        }
      }
    }

    return found;
  }

  /**
   * Find the nearest unit within `maxRadiusQ10` (inclusive).
   * Deterministic tie-breaking: smallest distance squared, then lowest unit index.
   */
  public findNearest(
    centerX: number,
    centerY: number,
    maxRadiusQ10: number,
    posX: Int32Array,
    posY: Int32Array,
    excludeUnitId = -1,
    predicate?: (unitId: number) => boolean,
  ): number {
    if (maxRadiusQ10 < 0) {
      return -1;
    }

    const shift = this.cellShift;
    const width = this.width;
    const minCx = clampInt((centerX - maxRadiusQ10) >> shift, 0, width - 1);
    const maxCx = clampInt((centerX + maxRadiusQ10) >> shift, 0, width - 1);
    const minCy = clampInt((centerY - maxRadiusQ10) >> shift, 0, this.height - 1);
    const maxCy = clampInt((centerY + maxRadiusQ10) >> shift, 0, this.height - 1);

    const radiusSq = maxRadiusQ10 * maxRadiusQ10;
    const cellStart = this.cellStart;
    const sortedUnitIds = this.sortedUnitIds;

    let bestId = -1;
    let bestDistSq = radiusSq;

    for (let cy = minCy; cy <= maxCy; cy++) {
      const rowOffset = cy * width;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const cell = rowOffset + cx;
        const start = cellStart[cell] ?? 0;
        const end = cellStart[cell + 1] ?? 0;
        for (let k = start; k < end; k++) {
          const uid = sortedUnitIds[k] ?? 0;
          if (uid === excludeUnitId) continue;
          if (predicate !== undefined && !predicate(uid)) continue;

          const dx = (posX[uid] ?? 0) - centerX;
          const dy = (posY[uid] ?? 0) - centerY;
          const dSq = distSq(dx, dy);
          if (
            dSq < bestDistSq ||
            (dSq === bestDistSq && (bestId === -1 || uid < bestId))
          ) {
            bestDistSq = dSq;
            bestId = uid;
          }
        }
      }
    }

    return bestId;
  }

  /**
   * Compute integer Q10 separation steering force for `unitId` capped at `maxNeighbors`.
   * Applies an anti-symmetric index-based directional nudge when two units share exact coordinates.
   * Writes (fx, fy) to `outForce[outOffset..outOffset+1]` and returns neighbor count.
   */
  public computeSeparationQ10(
    unitId: number,
    posX: Int32Array,
    posY: Int32Array,
    sepRadiusQ10: number,
    maxNeighbors: number,
    outForce: Int32Array,
    outOffset = 0,
  ): number {
    outForce[outOffset] = 0;
    outForce[outOffset + 1] = 0;

    if (sepRadiusQ10 <= 0 || maxNeighbors <= 0) {
      return 0;
    }

    const ux = posX[unitId] ?? 0;
    const uy = posY[unitId] ?? 0;
    const shift = this.cellShift;
    const width = this.width;

    const minCx = clampInt((ux - sepRadiusQ10) >> shift, 0, width - 1);
    const maxCx = clampInt((ux + sepRadiusQ10) >> shift, 0, width - 1);
    const minCy = clampInt((uy - sepRadiusQ10) >> shift, 0, this.height - 1);
    const maxCy = clampInt((uy + sepRadiusQ10) >> shift, 0, this.height - 1);

    const radiusSq = sepRadiusQ10 * sepRadiusQ10;
    const cellStart = this.cellStart;
    const sortedUnitIds = this.sortedUnitIds;

    let fx = 0;
    let fy = 0;
    let neighbors = 0;

    for (let cy = minCy; cy <= maxCy && neighbors < maxNeighbors; cy++) {
      const rowOffset = cy * width;
      for (let cx = minCx; cx <= maxCx && neighbors < maxNeighbors; cx++) {
        const cell = rowOffset + cx;
        const start = cellStart[cell] ?? 0;
        const end = cellStart[cell + 1] ?? 0;

        for (let k = start; k < end && neighbors < maxNeighbors; k++) {
          const otherId = sortedUnitIds[k] ?? 0;
          if (otherId === unitId) continue;

          const dx = ux - (posX[otherId] ?? 0);
          const dy = uy - (posY[otherId] ?? 0);
          const dSq = distSq(dx, dy);
          if (dSq >= radiusSq) continue;

          if (dSq === 0) {
            // Exact overlap: deterministic anti-symmetric push using opposite DIR8 pairs (dir ^ 2).
            const lo = unitId < otherId ? unitId : otherId;
            const hi = unitId < otherId ? otherId : unitId;
            const baseDir = (Math.imul(lo, 3) + hi) & 7;
            const dir = unitId < otherId ? baseDir : baseDir ^ 2;
            fx = (fx + (DIR8_VX_Q10[dir] ?? 0)) | 0;
            fy = (fy + (DIR8_VY_Q10[dir] ?? 0)) | 0;
          } else {
            const dist = isqrt(dSq);
            const weight = divQ10(sepRadiusQ10 - dist, sepRadiusQ10);
            fx = (fx + (Math.trunc((dx * weight) / dist) | 0)) | 0;
            fy = (fy + (Math.trunc((dy * weight) / dist) | 0)) | 0;
          }
          neighbors++;
        }
      }
    }

    outForce[outOffset] = fx;
    outForce[outOffset + 1] = fy;
    return neighbors;
  }
}
