import {
  DIR8_DX,
  DIR8_DY,
  DIR8_STEP_COST,
  DIR8_VX_Q10,
  DIR8_VY_Q10,
  DIR_NONE,
} from '../sim/fixed.ts';
import {
  FNV1A_OFFSET_BASIS,
  fnv1aBytes,
  fnv1aU32,
  fnv1aU32Array,
} from '../sim/hash.ts';

export const COST_OPEN = 1 as const;
export const COST_ROUGH = 2 as const;
export const COST_OBSTACLE = 24 as const;
export const COST_WALL = 55 as const;
export const COST_IMPASSABLE = 255 as const;

/** Any tile with cost >= CORNER_BLOCK_COST blocks diagonal corner-cutting across it. */
export const CORNER_BLOCK_COST = COST_OBSTACLE;

export const INTEGRATION_UNREACHABLE = 0xffffffff as const;

/**
 * Dynamic W x H multi-goal breachable octile Dijkstra flow field.
 * Pre-allocates all typed arrays and binary min-heap storage for 0-GC rebuilds.
 */
export class FlowField {
  public readonly width: number;
  public readonly height: number;
  public readonly size: number;
  public readonly cornerBlockCost: number;
  public readonly costField: Uint8Array;
  public readonly integrationField: Uint32Array;
  public readonly flowDir: Uint8Array;

  private readonly heapCost: Uint32Array;
  private readonly heapCell: Int32Array;
  private readonly heapPos: Int32Array;
  private heapSize = 0;

  public constructor(
    width: number,
    height: number,
    cornerBlockCost: number = CORNER_BLOCK_COST,
  ) {
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new RangeError(`FlowField invalid dimensions: ${width}x${height}`);
    }
    if (
      !Number.isInteger(cornerBlockCost) ||
      cornerBlockCost < COST_OPEN ||
      cornerBlockCost > COST_IMPASSABLE
    ) {
      throw new RangeError(`FlowField invalid cornerBlockCost: ${cornerBlockCost}`);
    }
    this.width = width;
    this.height = height;
    this.size = width * height;
    this.cornerBlockCost = cornerBlockCost;
    this.costField = new Uint8Array(this.size);
    this.costField.fill(COST_OPEN);
    this.integrationField = new Uint32Array(this.size);
    this.integrationField.fill(INTEGRATION_UNREACHABLE);
    this.flowDir = new Uint8Array(this.size);
    this.flowDir.fill(DIR_NONE);

    this.heapCost = new Uint32Array(this.size);
    this.heapCell = new Int32Array(this.size);
    this.heapPos = new Int32Array(this.size);
    this.heapPos.fill(-1);
  }

  public inBounds(x: number, y: number): boolean {
    return x >= 0 && x < this.width && y >= 0 && y < this.height;
  }

  public cellIndex(x: number, y: number): number {
    if (!this.inBounds(x, y)) {
      throw new RangeError(`FlowField cell out of bounds: (${x}, ${y})`);
    }
    return y * this.width + x;
  }

  public fillCost(cost: number): void {
    const byte = cost & 0xff;
    this.costField.fill(byte === 0 ? COST_OPEN : byte);
  }

  public setCost(x: number, y: number, cost: number): void {
    const byte = cost & 0xff;
    this.costField[this.cellIndex(x, y)] = byte === 0 ? COST_OPEN : byte;
  }

  public getCost(x: number, y: number): number {
    return this.costField[this.cellIndex(x, y)] ?? COST_IMPASSABLE;
  }

  public getIntegration(x: number, y: number): number {
    return this.integrationField[this.cellIndex(x, y)] ?? INTEGRATION_UNREACHABLE;
  }

  public getDirection(x: number, y: number): number {
    return this.flowDir[this.cellIndex(x, y)] ?? DIR_NONE;
  }

  /**
   * Write the Q10 unit steering vector for tile (x, y) into out[outOffset..outOffset+1].
   * Returns false and writes (0, 0) if the tile is a goal or unreachable.
   */
  public sampleVectorQ10(
    x: number,
    y: number,
    out: Int32Array,
    outOffset = 0,
  ): boolean {
    if (!this.inBounds(x, y)) {
      out[outOffset] = 0;
      out[outOffset + 1] = 0;
      return false;
    }
    const dir = this.flowDir[y * this.width + x] ?? DIR_NONE;
    if (dir === DIR_NONE || dir > 7) {
      out[outOffset] = 0;
      out[outOffset + 1] = 0;
      return false;
    }
    out[outOffset] = DIR8_VX_Q10[dir] ?? 0;
    out[outOffset + 1] = DIR8_VY_Q10[dir] ?? 0;
    return true;
  }

  /**
   * Recompute integrationField and flowDir from one or more goal cell indices.
   * Order of goalCells does not affect the output (strict (cost, cellIndex) tie-breaking).
   */
  public compute(goalCells: Int32Array | readonly number[]): void {
    const width = this.width;
    const height = this.height;
    const cornerBlockCost = this.cornerBlockCost;
    const costField = this.costField;
    const integration = this.integrationField;
    const flowDir = this.flowDir;

    integration.fill(INTEGRATION_UNREACHABLE);
    flowDir.fill(DIR_NONE);
    this.heapPos.fill(-1);
    this.heapSize = 0;

    for (let i = 0; i < goalCells.length; i++) {
      const cell = goalCells[i];
      if (cell === undefined) continue;
      if (cell < 0 || cell >= this.size) {
        throw new RangeError(`FlowField goal cell out of bounds: ${cell}`);
      }
      if ((costField[cell] ?? COST_IMPASSABLE) === COST_IMPASSABLE) {
        continue;
      }
      if (integration[cell] !== 0) {
        integration[cell] = 0;
        this.pushOrDecrease(cell, 0);
      }
    }

    while (this.heapSize > 0) {
      const curCell = this.popMinCell();
      const curCost = integration[curCell] ?? INTEGRATION_UNREACHABLE;
      if (curCost === INTEGRATION_UNREACHABLE) {
        continue;
      }

      const cx = curCell % width;
      const cy = (curCell - cx) / width;

      for (let dir = 0; dir < 8; dir++) {
        const dx = DIR8_DX[dir] ?? 0;
        const dy = DIR8_DY[dir] ?? 0;
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) {
          continue;
        }

        const nCell = ny * width + nx;
        const rawTileCost = costField[nCell] ?? COST_IMPASSABLE;
        if (rawTileCost === COST_IMPASSABLE) {
          continue;
        }
        const tileCost = rawTileCost === 0 ? COST_OPEN : rawTileCost;

        // Corner-cutting guard: diagonal movement requires both orthogonal flanks unobstructed.
        if (dir >= 4) {
          const flankX = costField[cy * width + nx] ?? COST_IMPASSABLE;
          const flankY = costField[ny * width + cx] ?? COST_IMPASSABLE;
          if (flankX >= cornerBlockCost || flankY >= cornerBlockCost) {
            continue;
          }
        }

        const stepWeight = DIR8_STEP_COST[dir] ?? 10;
        const edgeCost = tileCost * stepWeight;
        const nextCost = curCost + edgeCost;
        if (nextCost >= INTEGRATION_UNREACHABLE) {
          continue;
        }

        const prevBest = integration[nCell] ?? INTEGRATION_UNREACHABLE;
        if (nextCost < prevBest) {
          integration[nCell] = nextCost;
          this.pushOrDecrease(nCell, nextCost);
        }
      }
    }

    this.computeDirections();
  }

  private computeDirections(): void {
    const width = this.width;
    const height = this.height;
    const cornerBlockCost = this.cornerBlockCost;
    const costField = this.costField;
    const integration = this.integrationField;
    const flowDir = this.flowDir;

    for (let y = 0; y < height; y++) {
      const rowOffset = y * width;
      for (let x = 0; x < width; x++) {
        const cell = rowOffset + x;
        const curInt = integration[cell] ?? INTEGRATION_UNREACHABLE;
        if (
          (costField[cell] ?? COST_IMPASSABLE) === COST_IMPASSABLE ||
          curInt === INTEGRATION_UNREACHABLE ||
          curInt === 0
        ) {
          flowDir[cell] = DIR_NONE;
          continue;
        }

        let bestDir: number = DIR_NONE;
        let bestInt = curInt;

        for (let dir = 0; dir < 8; dir++) {
          const dx = DIR8_DX[dir] ?? 0;
          const dy = DIR8_DY[dir] ?? 0;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) {
            continue;
          }

          if (dir >= 4) {
            const flankX = costField[rowOffset + nx] ?? COST_IMPASSABLE;
            const flankY = costField[ny * width + x] ?? COST_IMPASSABLE;
            if (flankX >= cornerBlockCost || flankY >= cornerBlockCost) {
              continue;
            }
          }

          const nInt = integration[ny * width + nx] ?? INTEGRATION_UNREACHABLE;
          if (nInt < bestInt) {
            bestInt = nInt;
            bestDir = dir;
          }
        }

        flowDir[cell] = bestDir;
      }
    }
  }

  private pushOrDecrease(cell: number, cost: number): void {
    const existing = this.heapPos[cell] ?? -1;
    if (existing !== -1) {
      this.heapCost[existing] = cost;
      this.siftUp(existing);
      return;
    }

    const idx = this.heapSize;
    this.heapSize = idx + 1;
    this.heapCost[idx] = cost;
    this.heapCell[idx] = cell;
    this.heapPos[cell] = idx;
    this.siftUp(idx);
  }

  private popMinCell(): number {
    const minCell = this.heapCell[0] ?? 0;
    this.heapPos[minCell] = -1;

    const lastIdx = this.heapSize - 1;
    this.heapSize = lastIdx;
    if (lastIdx > 0) {
      const movedCost = this.heapCost[lastIdx] ?? 0;
      const movedCell = this.heapCell[lastIdx] ?? 0;
      this.heapCost[0] = movedCost;
      this.heapCell[0] = movedCell;
      this.heapPos[movedCell] = 0;
      this.siftDown(0);
    }

    return minCell;
  }

  private isLess(idxA: number, idxB: number): boolean {
    const costA = this.heapCost[idxA] ?? INTEGRATION_UNREACHABLE;
    const costB = this.heapCost[idxB] ?? INTEGRATION_UNREACHABLE;
    if (costA !== costB) {
      return costA < costB;
    }
    return (this.heapCell[idxA] ?? 0) < (this.heapCell[idxB] ?? 0);
  }

  private swapHeap(idxA: number, idxB: number): void {
    const costA = this.heapCost[idxA] ?? 0;
    const cellA = this.heapCell[idxA] ?? 0;
    const costB = this.heapCost[idxB] ?? 0;
    const cellB = this.heapCell[idxB] ?? 0;

    this.heapCost[idxA] = costB;
    this.heapCell[idxA] = cellB;
    this.heapPos[cellB] = idxA;

    this.heapCost[idxB] = costA;
    this.heapCell[idxB] = cellA;
    this.heapPos[cellA] = idxB;
  }

  private siftUp(startIdx: number): void {
    let idx = startIdx;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (!this.isLess(idx, parent)) {
        break;
      }
      this.swapHeap(idx, parent);
      idx = parent;
    }
  }

  private siftDown(startIdx: number): void {
    let idx = startIdx;
    const size = this.heapSize;
    for (;;) {
      const left = (idx << 1) + 1;
      if (left >= size) {
        break;
      }
      const right = left + 1;
      let smallest = left;
      if (right < size && this.isLess(right, left)) {
        smallest = right;
      }
      if (!this.isLess(smallest, idx)) {
        break;
      }
      this.swapHeap(idx, smallest);
      idx = smallest;
    }
  }

  /** Compute deterministic FNV-1a hash of the flow field layers. */
  public hash(): number {
    let h: number = FNV1A_OFFSET_BASIS;
    h = fnv1aU32(h, this.width);
    h = fnv1aU32(h, this.height);
    h = fnv1aBytes(this.costField, 0, this.size, h);
    h = fnv1aU32Array(this.integrationField, this.size, h);
    h = fnv1aBytes(this.flowDir, 0, this.size, h);
    return h;
  }
}
