import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatWasmBenchmarkMarkdown,
  runWasmLargeGridBenchmarks,
} from './wasmBench.ts';

const PKG_ROOT = resolve(import.meta.dirname, '..');
const WASM_DIST_PATH = join(PKG_ROOT, 'dist', 'ironstep_wasm_sim.wasm');

describe('Large-grid JS-vs-WASM speedup benchmark (256x256 -> 512x512 / 10k-25k entities)', () => {
  it('measures JS vs. Rust/WASM speedup with bit-exact parity across all LARGE_GRID_SCALING_PROFILES', () => {
    expect(existsSync(WASM_DIST_PATH)).toBe(true);
    const wasmBytes = new Uint8Array(readFileSync(WASM_DIST_PATH));
    const report = runWasmLargeGridBenchmarks(wasmBytes);

    expect(report.rows).toHaveLength(5);
    for (const row of report.rows) {
      expect(row.parityExact).toBe(true);
      expect(row.rawSnapshotBytes).toBe(
        48 + row.entityCount * 16 + row.gridSize * row.gridSize,
      );
      expect(row.wasmStepMeanMs).toBeGreaterThan(0);
      expect(row.jsStepMeanMs).toBeGreaterThan(0);
    }

    const md = formatWasmBenchmarkMarkdown(report);
    expect(md).toContain('512x512 · 25k entities @ 20 Hz');
    expect(md).not.toContain('DRIFT');
    console.log(
      `\n[wasm-bench] Node ${report.nodeVersion} · ${report.platform}/${report.arch} · wasm=${(report.wasmBinaryBytes / 1024).toFixed(1)} KB\n${md}\n`,
    );
  }, 60_000);
});
