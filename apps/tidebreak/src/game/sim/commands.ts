import {
  FX_STRIDE_I32,
  Q10_HALF,
  Q10_SCALE,
  Q10_SHIFT,
  clampInt,
  sortCommandsIfNeeded,
} from '@terribleturtles/ironstep/sim';
import { COST_IMPASSABLE, COST_OPEN, COST_WALL } from '@terribleturtles/ironstep/spatial';
import {
  CMD_DROP_BOMB,
  CMD_DROP_LURE,
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  FX_BOMB_BLAST,
  FX_LURE_DROP,
  MAX_FX_EVENTS_PER_TICK,
  MAX_STRUCTURES,
  STRUCT_LURE,
  STRUCT_SPAWNER,
  STRUCT_STRIDE_I32,
  STRUCT_TURRET,
  TEAM_ENEMY,
  TEAM_FRIENDLY,
  TIDEBREAK_TUNING,
  TILE_EMPTY,
  TILE_WALL_MAX_HP,
  UNIT_EXTRA_STRIDE_I32,
} from './config.ts';
import type { TidebreakCommand } from './config.ts';
import {
  ST_CD,
  ST_HP,
  ST_KIND_TEAM,
  ST_MAX_HP,
  ST_X,
  ST_Y,
  UE_FLASH,
  UE_HP,
  UE_META,
  UE_VX,
  UE_VY,
  addStructure,
  isWallCell,
} from './state.ts';
import type { TidebreakSimState } from './state.ts';

export function applyTidebreakCommands(
  state: TidebreakSimState,
  commands: readonly TidebreakCommand[],
): void {
  const ordered = sortCommandsIfNeeded(commands);
  const g = state.gridSize;
  let terrainChanged = false;
  let worldChanged = false;

  for (let i = 0; i < ordered.length; i += 1) {
    const cmd = ordered[i];
    if (cmd === undefined) continue;
    const tx = clampInt(cmd.argA | 0, 1, g - 2);
    const ty = clampInt(cmd.argB | 0, 1, g - 2);
    const r = clampInt(cmd.argC | 0, 1, 6);

    if (cmd.kind === CMD_PAINT_WALL || cmd.kind === CMD_ERASE_WALL) {
      const paint = cmd.kind === CMD_PAINT_WALL;
      const rSq = r * r;
      for (let dy = -r; dy <= r; dy += 1) {
        const py = ty + dy;
        if (py <= 0 || py >= g - 1) continue;
        for (let dx = -r; dx <= r; dx += 1) {
          if (dx * dx + dy * dy > rSq) continue;
          const px = tx + dx;
          if (px <= 0 || px >= g - 1) continue;
          const cell = py * g + px;
          const cur = state.grid[cell] ?? TILE_EMPTY;
          if (paint && cur === TILE_EMPTY && state.resources >= TIDEBREAK_TUNING.wallCostPerTile) {
            state.grid[cell] = TILE_WALL_MAX_HP;
            state.enemyFlow.setCost(px, py, COST_WALL);
            state.friendlyFlow.setCost(px, py, COST_IMPASSABLE);
            state.resources -= TIDEBREAK_TUNING.wallCostPerTile;
            state.wallCount += 1;
            terrainChanged = true;
          } else if (!paint && isWallCell(cur)) {
            state.grid[cell] = TILE_EMPTY;
            state.enemyFlow.setCost(px, py, COST_OPEN);
            state.friendlyFlow.setCost(px, py, COST_OPEN);
            state.resources += TIDEBREAK_TUNING.wallRefundPerTile;
            state.wallCount -= 1;
            terrainChanged = true;
          }
        }
      }
    } else if (cmd.kind === CMD_SET_BEACON) {
      state.beaconX = tx;
      state.beaconY = ty;
      state.friendlyFlowDirty = true;
      worldChanged = true;
    } else if (cmd.kind === CMD_PLACE_SPAWNER || cmd.kind === CMD_PLACE_TURRET) {
      const isSpawner = cmd.kind === CMD_PLACE_SPAWNER;
      const cost = isSpawner ? TIDEBREAK_TUNING.spawnerCost : TIDEBREAK_TUNING.turretCost;
      if (
        state.structureCount < MAX_STRUCTURES &&
        state.resources >= cost &&
        (state.grid[ty * g + tx] ?? 0) === TILE_EMPTY
      ) {
        state.resources -= cost;
        addStructure(
          state,
          isSpawner ? STRUCT_SPAWNER : STRUCT_TURRET,
          TEAM_FRIENDLY,
          tx,
          ty,
          isSpawner ? TIDEBREAK_TUNING.spawnerMaxHp : TIDEBREAK_TUNING.turretMaxHp,
        );
        worldChanged = true;
      }
    } else if (cmd.kind === CMD_DROP_BOMB) {
      if (state.resources >= TIDEBREAK_TUNING.bombCost) {
        state.resources -= TIDEBREAK_TUNING.bombCost;
        const bxQ = (tx << Q10_SHIFT) + Q10_HALF;
        const byQ = (ty << Q10_SHIFT) + Q10_HALF;
        const pushQ = TIDEBREAK_TUNING.bombPushRadiusTiles * Q10_SCALE;
        const pushR2 =
          TIDEBREAK_TUNING.bombPushRadiusTiles * 64 * (TIDEBREAK_TUNING.bombPushRadiusTiles * 64);
        const killR2 =
          TIDEBREAK_TUNING.bombKillRadiusTiles * 64 * (TIDEBREAK_TUNING.bombKillRadiusTiles * 64);
        let blasted = 0;
        for (let u = 0; u < state.activeUnits; u += 1) {
          const ue = u * UNIT_EXTRA_STRIDE_I32;
          const uhp = state.unitExtra[ue + UE_HP] ?? 0;
          if (uhp <= 0) continue;
          const dx = (state.posX[u] ?? 0) - bxQ;
          const dy = (state.posY[u] ?? 0) - byQ;
          const adx = dx < 0 ? -dx : dx;
          const ady = dy < 0 ? -dy : dy;
          if (adx > pushQ || ady > pushQ) continue;
          const dxS = dx >> 4;
          const dyS = dy >> 4;
          const d2 = dxS * dxS + dyS * dyS;
          if (d2 > pushR2) continue;
          if (((state.unitExtra[ue + UE_META] ?? 0) & 0x3) === TEAM_ENEMY && d2 <= killR2) {
            state.unitExtra[ue + UE_HP] = uhp - TIDEBREAK_TUNING.bombDamage;
            state.unitExtra[ue + UE_FLASH] = ((state.unitExtra[ue + UE_FLASH] ?? 0) & ~0xff) | 8;
            blasted += 1;
          }
          const magX = 360 - Math.min(280, adx >> 7);
          const magY = 360 - Math.min(280, ady >> 7);
          const kx = dx > 0 ? magX : dx < 0 ? -magX : (u & 1) === 0 ? 220 : -220;
          const ky = dy > 0 ? magY : dy < 0 ? -magY : (u & 2) === 0 ? 220 : -220;
          state.unitExtra[ue + UE_VX] = clampInt((state.unitExtra[ue + UE_VX] ?? 0) + kx, -480, 480);
          state.unitExtra[ue + UE_VY] = clampInt((state.unitExtra[ue + UE_VY] ?? 0) + ky, -480, 480);
        }
        if (state.fxCount < MAX_FX_EVENTS_PER_TICK) {
          const fb = state.fxCount * FX_STRIDE_I32;
          state.fxBuf[fb] = FX_BOMB_BLAST;
          state.fxBuf[fb + 1] = bxQ;
          state.fxBuf[fb + 2] = byQ;
          state.fxBuf[fb + 3] = pushQ;
          state.fxBuf[fb + 4] = blasted;
          state.fxBuf[fb + 5] = 0;
          state.fxCount += 1;
        }
      }
    } else if (cmd.kind === CMD_DROP_LURE) {
      if (
        state.resources >= TIDEBREAK_TUNING.lureCost &&
        (state.grid[ty * g + tx] ?? 0) === TILE_EMPTY
      ) {
        let reused = -1;
        for (let s = 0; s < state.structureCount; s += 1) {
          const sb = s * STRUCT_STRIDE_I32;
          if (
            ((state.structs[sb + ST_KIND_TEAM] ?? 0) & 0xff) === STRUCT_LURE &&
            (state.structs[sb + ST_HP] ?? 0) <= 0
          ) {
            reused = s;
            break;
          }
        }
        if (reused >= 0 || state.structureCount < MAX_STRUCTURES) {
          state.resources -= TIDEBREAK_TUNING.lureCost;
          if (reused >= 0) {
            const sb = reused * STRUCT_STRIDE_I32;
            state.structs[sb + ST_KIND_TEAM] =
              (STRUCT_LURE & 0xff) | ((TEAM_FRIENDLY & 0xff) << 8);
            state.structs[sb + ST_X] = tx;
            state.structs[sb + ST_Y] = ty;
            state.structs[sb + ST_HP] = TIDEBREAK_TUNING.lureMaxHp;
            state.structs[sb + ST_MAX_HP] = TIDEBREAK_TUNING.lureMaxHp;
            state.structs[sb + ST_CD] = 0;
          } else {
            addStructure(state, STRUCT_LURE, TEAM_FRIENDLY, tx, ty, TIDEBREAK_TUNING.lureMaxHp);
          }
          if (state.fxCount < MAX_FX_EVENTS_PER_TICK) {
            const fb = state.fxCount * FX_STRIDE_I32;
            state.fxBuf[fb] = FX_LURE_DROP;
            state.fxBuf[fb + 1] = (tx << Q10_SHIFT) + Q10_HALF;
            state.fxBuf[fb + 2] = (ty << Q10_SHIFT) + Q10_HALF;
            state.fxBuf[fb + 3] = TIDEBREAK_TUNING.lureRangeTiles * Q10_SCALE;
            state.fxBuf[fb + 4] = 0;
            state.fxBuf[fb + 5] = 0;
            state.fxCount += 1;
          }
          worldChanged = true;
        }
      }
    }
  }

  if (terrainChanged) {
    state.terrainVersion = (state.terrainVersion + 1) >>> 0;
    state.enemyFlowDirty = true;
    state.friendlyFlowDirty = true;
  }
  if (worldChanged) state.worldVersion = (state.worldVersion + 1) >>> 0;
}
