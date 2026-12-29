import type { Graphics } from 'pixi.js';
import { Q10_SCALE } from '@terribleturtles/ironstep/sim';
import {
  CORRIDOR_HALF_SPAN_TILES,
  STAGE_CHUNK_TILES,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
} from '../sim/config.ts';
import type {
  NullSwarmWorldDelta,
  ResolvedStageLayoutId,
} from '../sim/config.ts';
import { getStageChunkPillar } from '../sim/stage.ts';
import { TILE_PX } from './theme.ts';
import type { NullSwarmThemePalette } from './theme.ts';

/**
 * Chunk-cached corridor/shaft walls and seeded architectural cover pillars.
 * Redraws only when crossing a 16-tile chunk boundary or when stage/theme state changes.
 */
export class StageGeometryPass {
  private readonly pillarRectScratch = new Int32Array(4);
  private stageSeed = 0;
  private stageLayout: ResolvedStageLayoutId = STAGE_LAYOUT_CORRIDOR_H;
  private corridorHalfSpanTiles: number = CORRIDOR_HALF_SPAN_TILES;
  private lastStageDrawChunkX = Number.NaN;
  private lastStageDrawChunkY = Number.NaN;
  private stageDirty = true;

  public markDirty(): void {
    this.stageDirty = true;
  }

  public syncWorldDelta(
    delta: NullSwarmWorldDelta | null | undefined,
  ): void {
    if (delta === null || delta === undefined) {
      return;
    }
    if (
      delta.seed !== this.stageSeed ||
      delta.stageLayout !== this.stageLayout ||
      delta.corridorHalfSpanTiles !== this.corridorHalfSpanTiles
    ) {
      this.stageSeed = delta.seed;
      this.stageLayout = delta.stageLayout;
      this.corridorHalfSpanTiles = delta.corridorHalfSpanTiles;
      this.stageDirty = true;
    }
  }

  public redrawIfNeeded(
    g: Graphics,
    camX: number,
    camY: number,
    pal: NullSwarmThemePalette,
  ): void {
    const chunkPx = STAGE_CHUNK_TILES * TILE_PX;
    const chunkX = Math.floor(camX / chunkPx);
    const chunkY = Math.floor(camY / chunkPx);
    if (
      !this.stageDirty &&
      chunkX === this.lastStageDrawChunkX &&
      chunkY === this.lastStageDrawChunkY
    ) {
      return;
    }

    this.lastStageDrawChunkX = chunkX;
    this.lastStageDrawChunkY = chunkY;
    this.stageDirty = false;
    g.clear();

    const scaleToPx = TILE_PX / Q10_SCALE;
    const halfSpanPx = this.corridorHalfSpanTiles * TILE_PX;
    const spanChunks = 3;
    const wallExtent = (spanChunks + 2) * chunkPx;

    // Solid corridor / shaft architectural walls with amber hazard trim
    if (this.stageLayout === STAGE_LAYOUT_CORRIDOR_H) {
      const minX = chunkX * chunkPx - wallExtent;
      const width = wallExtent * 2 + chunkPx;
      const wallThick = 420;
      g.rect(minX, -halfSpanPx - wallThick, width, wallThick).fill(pal.wallFillHex);
      g.rect(minX, halfSpanPx, width, wallThick).fill(pal.wallFillHex);
      g.rect(minX, -halfSpanPx - 6, width, 6).fill(pal.wallTrimHex);
      g.rect(minX, halfSpanPx, width, 6).fill(pal.wallTrimHex);
      g.moveTo(minX, -halfSpanPx).lineTo(minX + width, -halfSpanPx).stroke({
        width: 2.5,
        color: pal.wallHazardHex,
        alpha: 0.85,
      });
      g.moveTo(minX, halfSpanPx).lineTo(minX + width, halfSpanPx).stroke({
        width: 2.5,
        color: pal.wallHazardHex,
        alpha: 0.85,
      });
    } else if (this.stageLayout === STAGE_LAYOUT_CORRIDOR_V) {
      const minY = chunkY * chunkPx - wallExtent;
      const height = wallExtent * 2 + chunkPx;
      const wallThick = 420;
      g.rect(-halfSpanPx - wallThick, minY, wallThick, height).fill(pal.wallFillHex);
      g.rect(halfSpanPx, minY, wallThick, height).fill(pal.wallFillHex);
      g.rect(-halfSpanPx - 6, minY, 6, height).fill(pal.wallTrimHex);
      g.rect(halfSpanPx, minY, 6, height).fill(pal.wallTrimHex);
      g.moveTo(-halfSpanPx, minY).lineTo(-halfSpanPx, minY + height).stroke({
        width: 2.5,
        color: pal.wallHazardHex,
        alpha: 0.85,
      });
      g.moveTo(halfSpanPx, minY).lineTo(halfSpanPx, minY + height).stroke({
        width: 2.5,
        color: pal.wallHazardHex,
        alpha: 0.85,
      });
    }

    // Seeded architectural cover pillars (exact physics AABB match via stage.ts!)
    for (let dy = -spanChunks; dy <= spanChunks; dy++) {
      for (let dx = -spanChunks; dx <= spanChunks; dx++) {
        if (
          !getStageChunkPillar(
            this.stageSeed,
            this.stageLayout,
            chunkX + dx,
            chunkY + dy,
            this.pillarRectScratch,
            0,
          )
        ) {
          continue;
        }
        const x0 = (this.pillarRectScratch[0] ?? 0) * scaleToPx;
        const y0 = (this.pillarRectScratch[1] ?? 0) * scaleToPx;
        const x1 = (this.pillarRectScratch[2] ?? 0) * scaleToPx;
        const y1 = (this.pillarRectScratch[3] ?? 0) * scaleToPx;
        const pw = x1 - x0;
        const ph = y1 - y0;
        // Ground contact shadow
        g.rect(x0 + 4, y0 + 5, pw, ph).fill({ color: 0x000000, alpha: 0.42 });
        // Solid structural monolith + beveled top cap
        g.rect(x0, y0, pw, ph)
          .fill(pal.pillarFillHex)
          .stroke({ width: 2.2, color: pal.pillarBorderHex, alpha: 0.92 });
        g.rect(x0 + 6, y0 + 6, Math.max(4, pw - 12), Math.max(4, ph - 12)).stroke({
          width: 1.2,
          color: pal.wallHazardHex,
          alpha: 0.35,
        });
      }
    }
  }
}
