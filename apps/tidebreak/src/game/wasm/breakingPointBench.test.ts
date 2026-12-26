import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  NET_TUNING,
  lz4CompressBlock,
  lz4DecompressBlock,
} from '@terribleturtles/ironstep/protocol';
import { Q10_SCALE, digestsEqual } from '@terribleturtles/ironstep/sim';
import { SpatialGrid } from '@terribleturtles/ironstep/spatial';
import {
  CMD_PAINT_WALL,
  DEFAULT_GRID_SIZE,
  computeTidebreakSnapshotBytes,
  createDefaultTidebreakConfig,
} from '../sim/config.ts';
import type { TidebreakCommand } from '../sim/config.ts';
import { createTidebreakSim } from '../sim/tidebreakSim.ts';
import { WasmTidebreakRuntime } from './wasmTidebreakSim.ts';

const APP_ROOT = resolve(import.meta.dirname, '../../..');
const WASM_PATH = join(APP_ROOT, 'public', 'tidebreak_sim.wasm');
const RUN_BENCH = process.env.RUN_BREAKING_POINT_BENCH === '1';

const SWEEP_COUNTS = [10_000, 25_000, 50_000, 75_000, 100_000] as const;

export interface BreakingPointRow {
  readonly units: number;
  readonly jsStepMs: number;
  readonly wasmStepMs: number | null;
  readonly jsWallFlowMs: number;
  readonly wasmWallFlowMs: number | null;
  readonly spatialRebuildMs: number;
  readonly packUnculledMs: number;
  readonly packCulledMs: number;
  readonly visibleCulled: number;
  readonly rawSnapshotBytes: number;
  readonly lz4SnapshotBytes: number;
  readonly lz4CompressMs: number;
  readonly lz4DecompressMs: number;
  readonly breaches4MiB: boolean;
  readonly parityExact: boolean;
}

function findExact4MiBBreachUnitCount(gridSize: number): number {
  let lo = 0;
  let hi = 200_000;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (computeTidebreakSnapshotBytes(gridSize, mid) > NET_TUNING.maxSnapshotBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

describe('Tidebreak 512x512 Breaking-Point Benchmark Matrix (10k -> 100k)', () => {
  it('computes exact entity count where 512x512 raw snapshots breach NET_TUNING.maxSnapshotBytes (4 MiB)', () => {
    const breachUnits = findExact4MiBBreachUnitCount(DEFAULT_GRID_SIZE);
    expect(breachUnits).toBe(98_225);
    expect(computeTidebreakSnapshotBytes(DEFAULT_GRID_SIZE, breachUnits - 1)).toBeLessThanOrEqual(
      NET_TUNING.maxSnapshotBytes,
    );
    expect(computeTidebreakSnapshotBytes(DEFAULT_GRID_SIZE, breachUnits)).toBeGreaterThan(
      NET_TUNING.maxSnapshotBytes,
    );
  });

  const benchIt = RUN_BENCH ? it : it.skip;

  benchIt(
    'runs deterministic 10k -> 25k -> 50k -> 75k -> 100k sweep on 512x512',
    () => {
      const hasWasm = existsSync(WASM_PATH);
      const wasmModule = hasWasm
        ? new WebAssembly.Module(Uint8Array.from(readFileSync(WASM_PATH)))
        : null;

      const rows: BreakingPointRow[] = [];

      for (const units of SWEEP_COUNTS) {
        const cfg = createDefaultTidebreakConfig(units, DEFAULT_GRID_SIZE);
        const seed = (0x20260000 + units) >>> 0;
        const jsSim = createTidebreakSim();
        const wasmRuntime =
          wasmModule !== null ? WasmTidebreakRuntime.instantiate(wasmModule) : null;
        const wasmSim = wasmRuntime !== null ? wasmRuntime.createSim() : null;

        try {
          jsSim.init(seed, cfg);
          wasmSim?.init(seed, cfg);

          // Warmup
          for (let t = 1; t <= 3; t += 1) {
            jsSim.step(t, []);
            wasmSim?.step(t, []);
          }

          // Steady-state step()
          const stepIters = 6;
          let jsStepTotal = 0;
          let wasmStepTotal = 0;
          for (let i = 0; i < stepIters; i += 1) {
            const tick = 4 + i;
            const j0 = performance.now();
            jsSim.step(tick, []);
            jsStepTotal += performance.now() - j0;

            if (wasmSim !== null) {
              const w0 = performance.now();
              wasmSim.step(tick, []);
              wasmStepTotal += performance.now() - w0;
            }
          }
          const jsStepMs = jsStepTotal / stepIters;
          const wasmStepMs = wasmSim !== null ? wasmStepTotal / stepIters : null;

          // Wall-paint FlowField rebuild spike (3 strokes across arena)
          const wallIters = 3;
          let jsWallTotal = 0;
          let wasmWallTotal = 0;
          for (let i = 0; i < wallIters; i += 1) {
            const tick = 4 + stepIters + i;
            const cmds: readonly TidebreakCommand[] = [
              {
                tick,
                seq: 0,
                playerId: 1,
                kind: CMD_PAINT_WALL,
                argA: 268 + i * 6,
                argB: 256,
                argC: 3,
              },
            ];
            const j0 = performance.now();
            jsSim.step(tick, cmds);
            jsWallTotal += performance.now() - j0;

            if (wasmSim !== null) {
              const w0 = performance.now();
              wasmSim.step(tick, cmds);
              wasmWallTotal += performance.now() - w0;
            }
          }
          const jsWallFlowMs = Math.max(0, jsWallTotal / wallIters - jsStepMs);
          const wasmWallFlowMs =
            wasmSim !== null && wasmStepMs !== null
              ? Math.max(0, wasmWallTotal / wallIters - wasmStepMs)
              : null;

          // Standalone SpatialGrid(512, 512, units).rebuild()
          const sg = new SpatialGrid(DEFAULT_GRID_SIZE, DEFAULT_GRID_SIZE, units);
          const px = new Int32Array(units);
          const py = new Int32Array(units);
          for (let i = 0; i < units; i += 1) {
            px[i] = ((i * 7919) % (DEFAULT_GRID_SIZE * Q10_SCALE)) | 0;
            py[i] = ((i * 104729) % (DEFAULT_GRID_SIZE * Q10_SCALE)) | 0;
          }
          sg.rebuild(px, py, units);
          const sgIters = 12;
          const sg0 = performance.now();
          for (let i = 0; i < sgIters; i += 1) {
            sg.rebuild(px, py, units);
          }
          const spatialRebuildMs = (performance.now() - sg0) / sgIters;

          // packRenderFrame unculled (full 512x512) vs culled (128x128 viewport around center)
          const rBuf = new ArrayBuffer(jsSim.getRenderBufferByteLength());
          jsSim.query({
            type: 'setViewport',
            viewport: {
              minX: 0,
              minY: 0,
              maxX: DEFAULT_GRID_SIZE * Q10_SCALE,
              maxY: DEFAULT_GRID_SIZE * Q10_SCALE,
            },
          });
          const p0 = performance.now();
          for (let i = 0; i < 6; i += 1) {
            jsSim.packRenderFrame(rBuf, 999, 999);
          }
          const packUnculledMs = (performance.now() - p0) / 6;

          jsSim.query({
            type: 'setViewport',
            viewport: {
              minX: 192 * Q10_SCALE,
              minY: 192 * Q10_SCALE,
              maxX: 320 * Q10_SCALE,
              maxY: 320 * Q10_SCALE,
            },
          });
          let visibleCulled = 0;
          const p1 = performance.now();
          for (let i = 0; i < 6; i += 1) {
            visibleCulled = jsSim.packRenderFrame(rBuf, 999, 999).activeUnits;
          }
          const packCulledMs = (performance.now() - p1) / 6;

          // Snapshot + LZ4 compression/decompression
          const rawSnap = jsSim.serialize();
          const c0 = performance.now();
          const lz4Snap = lz4CompressBlock(rawSnap);
          const lz4CompressMs = performance.now() - c0;

          const d0 = performance.now();
          const decSnap = lz4DecompressBlock(lz4Snap, rawSnap.byteLength, rawSnap.byteLength);
          const lz4DecompressMs = performance.now() - d0;
          expect(decSnap.byteLength).toBe(rawSnap.byteLength);

          const parityExact =
            wasmSim === null ? true : digestsEqual(jsSim.hash(), wasmSim.hash());
          expect(parityExact).toBe(true);

          rows.push({
            units,
            jsStepMs,
            wasmStepMs,
            jsWallFlowMs,
            wasmWallFlowMs,
            spatialRebuildMs,
            packUnculledMs,
            packCulledMs,
            visibleCulled,
            rawSnapshotBytes: rawSnap.byteLength,
            lz4SnapshotBytes: lz4Snap.byteLength,
            lz4CompressMs,
            lz4DecompressMs,
            breaches4MiB: rawSnap.byteLength > NET_TUNING.maxSnapshotBytes,
            parityExact,
          });
        } finally {
          wasmSim?.dispose();
        }
      }

      const lines: string[] = [
        '\n[Tidebreak 512x512 Breaking-Point Matrix]',
        `Exact 4 MiB raw breach: ${findExact4MiBBreachUnitCount(DEFAULT_GRID_SIZE).toLocaleString()} units`,
        '| Units | JS step | WASM step | JS Wall Flow | WASM Wall Flow | SpatialGrid.rebuild | Pack Unculled / Culled (vis) | Raw Snap | LZ4 Snap (ratio) | LZ4 Enc / Dec | >4 MiB | Parity |',
        '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |',
      ];
      for (const r of rows) {
        const ratio = ((r.lz4SnapshotBytes / r.rawSnapshotBytes) * 100).toFixed(1);
        lines.push(
          `| ${r.units.toLocaleString()} | ${r.jsStepMs.toFixed(2)} ms | ${r.wasmStepMs !== null ? `${r.wasmStepMs.toFixed(2)} ms` : 'n/a'} | ${r.jsWallFlowMs.toFixed(1)} ms | ${r.wasmWallFlowMs !== null ? `${r.wasmWallFlowMs.toFixed(1)} ms` : 'n/a'} | ${r.spatialRebuildMs.toFixed(2)} ms | ${r.packUnculledMs.toFixed(2)} / ${r.packCulledMs.toFixed(2)} ms (${r.visibleCulled.toLocaleString()}) | ${(r.rawSnapshotBytes / 1048576).toFixed(2)} MiB | ${(r.lz4SnapshotBytes / 1048576).toFixed(2)} MiB (${ratio}%) | ${r.lz4CompressMs.toFixed(1)} / ${r.lz4DecompressMs.toFixed(1)} ms | ${r.breaches4MiB ? 'YES' : 'no'} | ${r.parityExact ? 'EXACT' : 'DRIFT'} |`,
        );
      }
      console.log(lines.join('\n') + '\n');
    },
    180_000,
  );
});
