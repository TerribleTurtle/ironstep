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

const FLAG_DIRTY = 0x01 as const;
const FLAG_INVALID = 0x02 as const;
const FLAG_DIR_TOUCHED = 0x04 as const;
const FLAG_GOAL = 0x08 as const;
const FLAG_GOAL_SEEN = 0x10 as const;

/**
 * Dynamic W x H multi-goal breachable octile Dijkstra flow field.
 * Pre-allocates all typed arrays and binary min-heap storage for 0-GC full
 * rebuilds (`compute`) and bit-exact coalesced dirty-region repairs (`updateDirty`).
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

  private readonly dirtyCells: Int32Array;
  private readonly invalidQueue: Int32Array;
  private readonly touchedForDir: Int32Array;
  private readonly cellFlags: Uint8Array;
  private dirtyCount = 0;
  private fullDirty = false;
  private hasComputed = false;
  private lastGoals = new Int32Array(0);
  private lastGoalCount = 0;
  private lastUpdatedCellCount = 0;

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

    this.dirtyCells = new Int32Array(this.size);
    this.invalidQueue = new Int32Array(this.size);
    this.touchedForDir = new Int32Array(this.size);
    this.cellFlags = new Uint8Array(this.size);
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
    if (this.hasComputed) {
      this.fullDirty = true;
    }
  }

  public setCost(x: number, y: number, cost: number): void {
    const cell = this.cellIndex(x, y);
    const byte = cost & 0xff;
    const eff = byte === 0 ? COST_OPEN : byte;
    if ((this.costField[cell] ?? COST_OPEN) !== eff) {
      this.costField[cell] = eff;
      if (this.hasComputed) {
        this.markDirtyCell(cell);
      }
    }
  }

  /** Record a single mutated cell index for the next coalesced `updateDirty()` pass. */
  public markDirtyCell(cell: number): void {
    if (cell < 0 || cell >= this.size) {
      throw new RangeError(`FlowField dirty cell out of bounds: ${cell}`);
    }
    if (!this.hasComputed || this.fullDirty) {
      return;
    }
    const flags = this.cellFlags[cell] ?? 0;
    if ((flags & FLAG_DIRTY) === 0) {
      this.cellFlags[cell] = flags | FLAG_DIRTY;
      this.dirtyCells[this.dirtyCount] = cell;
      this.dirtyCount += 1;
    }
  }

  /** Record a mutated tile coordinate (x, y) for the next coalesced `updateDirty()` pass. */
  public markDirty(x: number, y: number): void {
    this.markDirtyCell(this.cellIndex(x, y));
  }

  /** Record an inclusive rectangular tile region for the next coalesced `updateDirty()` pass. */
  public markDirtyRect(minX: number, minY: number, maxX: number, maxY: number): void {
    if (!this.hasComputed || this.fullDirty) {
      return;
    }
    const x0 = Math.max(0, minX | 0);
    const y0 = Math.max(0, minY | 0);
    const x1 = Math.min(this.width - 1, maxX | 0);
    const y1 = Math.min(this.height - 1, maxY | 0);
    if (x0 > x1 || y0 > y1) {
      return;
    }
    const width = this.width;
    for (let y = y0; y <= y1; y++) {
      const row = y * width;
      for (let x = x0; x <= x1; x++) {
        this.markDirtyCell(row + x);
      }
    }
  }

  /** Pending deduplicated dirty cell count queued for `updateDirty()`. */
  public getDirtyCellCount(): number {
    return this.fullDirty ? this.size : this.dirtyCount;
  }

  /** Number of cells refreshed by the most recent `compute()` or `updateDirty()` call. */
  public getLastUpdatedCellCount(): number {
    return this.lastUpdatedCellCount;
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
    const costField = this.costField;
    const integration = this.integrationField;
    const flowDir = this.flowDir;
    const cellFlags = this.cellFlags;

    // Clear previous goal + dirty flags
    for (let i = 0; i < this.lastGoalCount; i++) {
      const g = this.lastGoals[i] ?? 0;
      cellFlags[g] = (cellFlags[g] ?? 0) & ~FLAG_GOAL;
    }
    for (let i = 0; i < this.dirtyCount; i++) {
      const d = this.dirtyCells[i] ?? 0;
      cellFlags[d] = (cellFlags[d] ?? 0) & ~FLAG_DIRTY;
    }
    this.dirtyCount = 0;
    this.fullDirty = false;

    integration.fill(INTEGRATION_UNREACHABLE);
    flowDir.fill(DIR_NONE);
    this.heapPos.fill(-1);
    this.heapSize = 0;

    if (this.lastGoals.length < goalCells.length) {
      this.lastGoals = new Int32Array(goalCells.length);
    }
    let uniqueGoals = 0;

    for (let i = 0; i < goalCells.length; i++) {
      const cell = goalCells[i];
      if (cell === undefined) continue;
      if (cell < 0 || cell >= this.size) {
        throw new RangeError(`FlowField goal cell out of bounds: ${cell}`);
      }
      const flags = cellFlags[cell] ?? 0;
      if ((flags & FLAG_GOAL) === 0) {
        cellFlags[cell] = flags | FLAG_GOAL;
        this.lastGoals[uniqueGoals] = cell;
        uniqueGoals += 1;
      }
      if ((costField[cell] ?? COST_IMPASSABLE) === COST_IMPASSABLE) {
        continue;
      }
      if (integration[cell] !== 0) {
        integration[cell] = 0;
        this.pushOrDecrease(cell, 0);
      }
    }
    this.lastGoalCount = uniqueGoals;

    this.runDijkstra(false);
    this.computeDirections();
    this.hasComputed = true;
    this.lastUpdatedCellCount = this.size;
  }

  /**
   * Bit-exact coalesced dirty-region repair for all pending `setCost` / `markDirty*`
   * mutations since the last `compute()` or `updateDirty()`.
   *
   * Automatically falls back to full `compute()` if the field has not been computed yet,
   * the goal set changed, `fillCost()` invalidated the grid, or >25% of cells are dirty.
   * Returns the number of cells whose flow direction was refreshed (0 on no-op).
   */
  public updateDirty(goalCells?: Int32Array | readonly number[]): number {
    if (!this.hasComputed) {
      if (goalCells === undefined) {
        return 0;
      }
      this.compute(goalCells);
      return this.lastUpdatedCellCount;
    }

    if (goalCells !== undefined && !this.goalsMatchCurrent(goalCells)) {
      this.compute(goalCells);
      return this.lastUpdatedCellCount;
    }

    if (this.fullDirty || this.dirtyCount >= (this.size >> 2)) {
      const goalsToUse =
        goalCells ?? this.lastGoals.subarray(0, this.lastGoalCount);
      this.compute(goalsToUse);
      return this.lastUpdatedCellCount;
    }

    const dirtyCount = this.dirtyCount;
    if (dirtyCount === 0) {
      this.lastUpdatedCellCount = 0;
      return 0;
    }

    const width = this.width;
    const height = this.height;
    const costField = this.costField;
    const integration = this.integrationField;
    const cellFlags = this.cellFlags;
    const dirtyCells = this.dirtyCells;
    const invalidQueue = this.invalidQueue;
    const touchedForDir = this.touchedForDir;

    let invHead = 0;
    let invTail = 0;
    let touchedDirCount = 0;

    const markDir3x3 = (cell: number): void => {
      const cx = cell % width;
      const cy = (cell - cx) / width;
      const cf = cellFlags[cell] ?? 0;
      if ((cf & FLAG_DIR_TOUCHED) === 0) {
        cellFlags[cell] = cf | FLAG_DIR_TOUCHED;
        touchedForDir[touchedDirCount] = cell;
        touchedDirCount += 1;
      }
      for (let dir = 0; dir < 8; dir++) {
        const nx = cx + (DIR8_DX[dir] ?? 0);
        const ny = cy + (DIR8_DY[dir] ?? 0);
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nCell = ny * width + nx;
        const nf = cellFlags[nCell] ?? 0;
        if ((nf & FLAG_DIR_TOUCHED) === 0) {
          cellFlags[nCell] = nf | FLAG_DIR_TOUCHED;
          touchedForDir[touchedDirCount] = nCell;
          touchedDirCount += 1;
        }
      }
    };

    // Phase 1a: Reset every mutated non-goal cell (or newly impassable goal) to UNREACHABLE.
    // Newly passable goal cells are restored to integration = 0.
    for (let i = 0; i < dirtyCount; i++) {
      const cell = dirtyCells[i] ?? 0;
      markDir3x3(cell);
      const flags = cellFlags[cell] ?? 0;
      const isGoal = (flags & FLAG_GOAL) !== 0;
      const isPassable = (costField[cell] ?? COST_IMPASSABLE) !== COST_IMPASSABLE;

      if (isGoal && isPassable) {
        integration[cell] = 0;
      } else if ((integration[cell] ?? INTEGRATION_UNREACHABLE) !== INTEGRATION_UNREACHABLE) {
        integration[cell] = INTEGRATION_UNREACHABLE;
        if ((flags & FLAG_INVALID) === 0) {
          cellFlags[cell] = flags | FLAG_INVALID;
          invalidQueue[invTail] = cell;
          invTail += 1;
        }
      }
    }

    // Phase 1b: Also inspect 8-neighbors of every dirty cell (catches diagonal flanks blocked by dirty cells, including goal cells).
    for (let i = 0; i < dirtyCount; i++) {
      const cell = dirtyCells[i] ?? 0;
      const cx = cell % width;
      const cy = (cell - cx) / width;
      for (let dir = 0; dir < 8; dir++) {
        const nx = cx + (DIR8_DX[dir] ?? 0);
        const ny = cy + (DIR8_DY[dir] ?? 0);
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nCell = ny * width + nx;
        const nInt = integration[nCell] ?? INTEGRATION_UNREACHABLE;
        if (nInt === INTEGRATION_UNREACHABLE || nInt === 0) continue;
        if (!this.hasValidSupport(nCell)) {
          integration[nCell] = INTEGRATION_UNREACHABLE;
          const nf = cellFlags[nCell] ?? 0;
          if ((nf & FLAG_INVALID) === 0) {
            cellFlags[nCell] = nf | FLAG_INVALID;
            invalidQueue[invTail] = nCell;
            invTail += 1;
          }
        }
      }
    }

    // Phase 1c: Propagate exact invalidation BFS across dependent shortest-path subtree.
    while (invHead < invTail) {
      const u = invalidQueue[invHead] ?? 0;
      invHead += 1;
      markDir3x3(u);
      const ux = u % width;
      const uy = (u - ux) / width;
      for (let dir = 0; dir < 8; dir++) {
        const nx = ux + (DIR8_DX[dir] ?? 0);
        const ny = uy + (DIR8_DY[dir] ?? 0);
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nCell = ny * width + nx;
        const nInt = integration[nCell] ?? INTEGRATION_UNREACHABLE;
        if (nInt === INTEGRATION_UNREACHABLE || nInt === 0) continue;
        if (!this.hasValidSupport(nCell)) {
          integration[nCell] = INTEGRATION_UNREACHABLE;
          const nf = cellFlags[nCell] ?? 0;
          if ((nf & FLAG_INVALID) === 0) {
            cellFlags[nCell] = nf | FLAG_INVALID;
            invalidQueue[invTail] = nCell;
            invTail += 1;
          }
        }
      }
    }

    // Phase 2: Seed local Dijkstra frontier with all finite-integration boundary neighbors
    // of dirtyCells and invalidQueue (plus passable goals in dirtyCells).
    this.heapSize = 0;
    const seedBoundary = (cell: number): void => {
      const curInt = integration[cell] ?? INTEGRATION_UNREACHABLE;
      if (curInt !== INTEGRATION_UNREACHABLE) {
        this.pushOrDecrease(cell, curInt);
      }
      const cx = cell % width;
      const cy = (cell - cx) / width;
      for (let dir = 0; dir < 8; dir++) {
        const nx = cx + (DIR8_DX[dir] ?? 0);
        const ny = cy + (DIR8_DY[dir] ?? 0);
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nCell = ny * width + nx;
        const nInt = integration[nCell] ?? INTEGRATION_UNREACHABLE;
        if (nInt !== INTEGRATION_UNREACHABLE) {
          this.pushOrDecrease(nCell, nInt);
        }
      }
    };

    for (let i = 0; i < dirtyCount; i++) {
      seedBoundary(dirtyCells[i] ?? 0);
    }
    for (let i = 0; i < invTail; i++) {
      seedBoundary(invalidQueue[i] ?? 0);
    }

    touchedDirCount = this.runDijkstra(true, touchedDirCount);

    // Phase 3: Recompute flowDir strictly for touched cells whose 3x3 neighborhood changed.
    for (let i = 0; i < touchedDirCount; i++) {
      const cell = touchedForDir[i] ?? 0;
      this.computeDirectionForCell(cell);
      cellFlags[cell] = (cellFlags[cell] ?? 0) & ~FLAG_DIR_TOUCHED;
    }

    // Sparse flag cleanup (O(dirtyCount + invTail))
    for (let i = 0; i < dirtyCount; i++) {
      const cell = dirtyCells[i] ?? 0;
      cellFlags[cell] = (cellFlags[cell] ?? 0) & ~FLAG_DIRTY;
    }
    for (let i = 0; i < invTail; i++) {
      const cell = invalidQueue[i] ?? 0;
      cellFlags[cell] = (cellFlags[cell] ?? 0) & ~FLAG_INVALID;
    }
    this.dirtyCount = 0;
    this.lastUpdatedCellCount = touchedDirCount;
    return touchedDirCount;
  }

  private goalsMatchCurrent(goalCells: Int32Array | readonly number[]): boolean {
    if (
      goalCells.length === 1 &&
      this.lastGoalCount === 1 &&
      goalCells[0] === this.lastGoals[0]
    ) {
      return true;
    }
    const cellFlags = this.cellFlags;
    let matched = 0;
    let allValid = true;
    for (let i = 0; i < goalCells.length; i++) {
      const cell = goalCells[i];
      if (cell === undefined) continue;
      if (cell < 0 || cell >= this.size) {
        for (let j = 0; j < i; j++) {
          const prev = goalCells[j];
          if (prev !== undefined && prev >= 0 && prev < this.size) {
            cellFlags[prev] = (cellFlags[prev] ?? 0) & ~FLAG_GOAL_SEEN;
          }
        }
        throw new RangeError(`FlowField goal cell out of bounds: ${cell}`);
      }
      const flags = cellFlags[cell] ?? 0;
      if ((flags & FLAG_GOAL) === 0) {
        allValid = false;
        break;
      }
      if ((flags & FLAG_GOAL_SEEN) === 0) {
        cellFlags[cell] = flags | FLAG_GOAL_SEEN;
        matched += 1;
      }
    }
    for (let i = 0; i < goalCells.length; i++) {
      const cell = goalCells[i];
      if (cell !== undefined && cell >= 0 && cell < this.size) {
        cellFlags[cell] = (cellFlags[cell] ?? 0) & ~FLAG_GOAL_SEEN;
      }
    }
    return allValid && matched === this.lastGoalCount;
  }

  private hasValidSupport(cell: number): boolean {
    const costField = this.costField;
    const rawTileCost = costField[cell] ?? COST_IMPASSABLE;
    if (rawTileCost === COST_IMPASSABLE) {
      return false;
    }
    const integration = this.integrationField;
    const curInt = integration[cell] ?? INTEGRATION_UNREACHABLE;
    if (curInt === INTEGRATION_UNREACHABLE) {
      return true;
    }
    if (curInt === 0) {
      return ((this.cellFlags[cell] ?? 0) & FLAG_GOAL) !== 0;
    }

    const width = this.width;
    const height = this.height;
    const cornerBlockCost = this.cornerBlockCost;
    const tileCost = rawTileCost === 0 ? COST_OPEN : rawTileCost;
    const cx = cell % width;
    const cy = (cell - cx) / width;
    const rowOffset = cy * width;

    for (let dir = 0; dir < 8; dir++) {
      const nx = cx + (DIR8_DX[dir] ?? 0);
      const ny = cy + (DIR8_DY[dir] ?? 0);
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
      const nCell = ny * width + nx;
      if ((costField[nCell] ?? COST_IMPASSABLE) === COST_IMPASSABLE) continue;
      const nInt = integration[nCell] ?? INTEGRATION_UNREACHABLE;
      if (nInt === INTEGRATION_UNREACHABLE || nInt >= curInt) continue;

      if (dir >= 4) {
        const flankX = costField[rowOffset + nx] ?? COST_IMPASSABLE;
        const flankY = costField[ny * width + cx] ?? COST_IMPASSABLE;
        if (flankX >= cornerBlockCost || flankY >= cornerBlockCost) {
          continue;
        }
      }

      const edgeCost = tileCost * (DIR8_STEP_COST[dir] ?? 10);
      if (nInt + edgeCost === curInt) {
        return true;
      }
    }
    return false;
  }

  private runDijkstra(trackDirTouches: boolean, initialTouchedCount = 0): number {
    const width = this.width;
    const height = this.height;
    const cornerBlockCost = this.cornerBlockCost;
    const costField = this.costField;
    const integration = this.integrationField;
    const cellFlags = this.cellFlags;
    const touchedForDir = this.touchedForDir;
    let touchedDirCount = initialTouchedCount;

    while (this.heapSize > 0) {
      const curCell = this.popMinCell();
      const curCost = integration[curCell] ?? INTEGRATION_UNREACHABLE;
      if (curCost === INTEGRATION_UNREACHABLE) {
        continue;
      }

      const cx = curCell % width;
      const cy = (curCell - cx) / width;
      const rowOffset = cy * width;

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
          const flankX = costField[rowOffset + nx] ?? COST_IMPASSABLE;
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
          if (trackDirTouches) {
            const nf = cellFlags[nCell] ?? 0;
            if ((nf & FLAG_DIR_TOUCHED) === 0) {
              cellFlags[nCell] = nf | FLAG_DIR_TOUCHED;
              touchedForDir[touchedDirCount] = nCell;
              touchedDirCount += 1;
            }
            for (let nd = 0; nd < 8; nd++) {
              const nnx = nx + (DIR8_DX[nd] ?? 0);
              const nny = ny + (DIR8_DY[nd] ?? 0);
              if (nnx < 0 || nnx >= width || nny < 0 || nny >= height) continue;
              const nnCell = nny * width + nnx;
              const nnf = cellFlags[nnCell] ?? 0;
              if ((nnf & FLAG_DIR_TOUCHED) === 0) {
                cellFlags[nnCell] = nnf | FLAG_DIR_TOUCHED;
                touchedForDir[touchedDirCount] = nnCell;
                touchedDirCount += 1;
              }
            }
          }
        }
      }
    }

    return touchedDirCount;
  }

  private computeDirectionForCell(cell: number): void {
    const width = this.width;
    const height = this.height;
    const cornerBlockCost = this.cornerBlockCost;
    const costField = this.costField;
    const integration = this.integrationField;
    const flowDir = this.flowDir;

    const curInt = integration[cell] ?? INTEGRATION_UNREACHABLE;
    if (
      (costField[cell] ?? COST_IMPASSABLE) === COST_IMPASSABLE ||
      curInt === INTEGRATION_UNREACHABLE ||
      curInt === 0
    ) {
      flowDir[cell] = DIR_NONE;
      return;
    }

    const x = cell % width;
    const y = (cell - x) / width;
    const rowOffset = y * width;
    let bestDir: number = DIR_NONE;
    let bestInt = curInt;

    for (let dir = 0; dir < 8; dir++) {
      const nx = x + (DIR8_DX[dir] ?? 0);
      const ny = y + (DIR8_DY[dir] ?? 0);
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
