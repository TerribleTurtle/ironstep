import { performance } from 'node:perf_hooks';
import { digestsEqual, tickHzToMs } from '@terribleturtles/ironstep/sim';
import {
  ARENA_CMD_IMPULSE,
  ARENA_CMD_TOGGLE_WALL,
  BenchmarkArenaSim,
  LARGE_GRID_SCALING_PROFILES,
} from '../../engine/benchmarks/chaosHarness.ts';
import type { ArenaCmd, ArenaConfig, ArenaTickHz } from '../../engine/benchmarks/chaosHarness.ts';
import { WasmArenaRuntime } from './wasmArenaSim.ts';

export interface WasmLargeGridBenchmarkRow {
  readonly label: string;
  readonly tickHz: ArenaTickHz;
  readonly budgetMs: number;
  readonly gridSize: number;
  readonly entityCount: number;
  readonly obstaclePercent: number;
  readonly jsStepMeanMs: number;
  readonly wasmStepMeanMs: number;
  readonly stepSpeedup: number;
  readonly jsStepP95Ms: number;
  readonly wasmStepP95Ms: number;
  readonly jsBudgetPct: number;
  readonly wasmBudgetPct: number;
  readonly jsFlowRebuildMs: number;
  readonly wasmFlowRebuildMs: number;
  readonly flowRebuildSpeedup: number;
  readonly jsSerializeMs: number;
  readonly wasmSerializeMs: number;
  readonly jsDeserializeHotMs: number;
  readonly wasmDeserializeHotMs: number;
  readonly jsHashMs: number;
  readonly wasmHashMs: number;
  readonly hashSpeedup: number;
  readonly rawSnapshotBytes: number;
  readonly parityExact: boolean;
}

export interface WasmLargeGridBenchmarkReport {
  readonly nodeVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly wasmBinaryBytes: number;
  readonly rows: readonly WasmLargeGridBenchmarkRow[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function computePercentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(sortedAsc.length * p) - 1),
  );
  return sortedAsc[idx] ?? 0;
}

function safeSpeedup(jsMs: number, wasmMs: number): number {
  if (wasmMs <= 0.0001) return jsMs > 0 ? 999 : 1;
  return round2(jsMs / wasmMs);
}

/**
 * Benchmark pure-TS `BenchmarkArenaSim` against compiled Rust/WASM `WasmArenaSim`
 * across all `LARGE_GRID_SCALING_PROFILES` (`256x256`–`512x512` / `10k–25k` entities),
 * asserting bit-exact `StateDigest` parity on every row.
 */
export function runWasmLargeGridBenchmarks(
  wasmBytes: Uint8Array,
): WasmLargeGridBenchmarkReport {
  const compiled = new WebAssembly.Module(Uint8Array.from(wasmBytes));
  const rows: WasmLargeGridBenchmarkRow[] = [];

  for (let idx = 0; idx < LARGE_GRID_SCALING_PROFILES.length; idx += 1) {
    const profile = LARGE_GRID_SCALING_PROFILES[idx];
    if (profile === undefined) continue;

    const budgetMs = tickHzToMs(profile.tickHz);
    const seed = (0x90000000 + idx * 977 + profile.gridSize + profile.entityCount) >>> 0;
    const cfg: ArenaConfig = {
      tickHz: profile.tickHz,
      playerCount: 4,
      entityCount: profile.entityCount,
      gridWidth: profile.gridSize,
      gridHeight: profile.gridSize,
      enableSpatial: true,
    };

    const jsSim = new BenchmarkArenaSim();
    const wasmRuntime = WasmArenaRuntime.instantiate(compiled);
    const wasmSim = wasmRuntime.createSim();

    try {
      jsSim.init(seed, cfg);
      wasmSim.init(seed, cfg);
      jsSim.seedObstacleMask(profile.obstaclePercent);
      wasmSim.seedObstacleMask(profile.obstaclePercent);

      const sampleCmds: readonly ArenaCmd[] = [
        { tick: 1, seq: 0, playerId: 1, kind: ARENA_CMD_IMPULSE, argA: 12, argB: -8 },
        { tick: 1, seq: 1, playerId: 2, kind: ARENA_CMD_IMPULSE, argA: -6, argB: 14 },
      ];

      // Warm up both engines identically
      for (let w = 1; w <= 4; w += 1) {
        jsSim.step(w, sampleCmds);
        wasmSim.step(w, sampleCmds);
      }

      const stepIters = 8;
      const jsStepTimes: number[] = [];
      const wasmStepTimes: number[] = [];
      for (let i = 0; i < stepIters; i += 1) {
        const tick = 5 + i;
        const jsStart = performance.now();
        jsSim.step(tick, sampleCmds);
        jsStepTimes.push(performance.now() - jsStart);

        const wasmStart = performance.now();
        wasmSim.step(tick, sampleCmds);
        wasmStepTimes.push(performance.now() - wasmStart);
      }

      jsStepTimes.sort((a, b) => a - b);
      wasmStepTimes.sort((a, b) => a - b);
      const jsStepMeanMs =
        jsStepTimes.reduce((acc, v) => acc + v, 0) / jsStepTimes.length;
      const wasmStepMeanMs =
        wasmStepTimes.reduce((acc, v) => acc + v, 0) / wasmStepTimes.length;
      const jsStepP95Ms = computePercentile(jsStepTimes, 0.95);
      const wasmStepP95Ms = computePercentile(wasmStepTimes, 0.95);

      // Measure FlowField rebuild cost triggered by ARENA_CMD_TOGGLE_WALL
      const flowIters = profile.gridSize >= 512 ? 3 : 5;
      let jsFlowTotal = 0;
      let wasmFlowTotal = 0;
      for (let i = 0; i < flowIters; i += 1) {
        const tick = 5 + stepIters + i;
        const toggleCmd: readonly ArenaCmd[] = [
          {
            tick,
            seq: 0,
            playerId: 1,
            kind: ARENA_CMD_TOGGLE_WALL,
            argA: 4 + i,
            argB: 4 + i,
          },
        ];
        const j0 = performance.now();
        jsSim.step(tick, toggleCmd);
        jsFlowTotal += performance.now() - j0;

        const w0 = performance.now();
        wasmSim.step(tick, toggleCmd);
        wasmFlowTotal += performance.now() - w0;
      }
      const jsFlowRebuildMs = Math.max(0, jsFlowTotal / flowIters - jsStepMeanMs);
      const wasmFlowRebuildMs = Math.max(0, wasmFlowTotal / flowIters - wasmStepMeanMs);

      const maxBytes = jsSim.getMaxSnapshotByteLength();
      const jsSnapBuf = new Uint8Array(maxBytes);
      const wasmSnapBuf = new Uint8Array(maxBytes);

      for (let w = 0; w < 3; w += 1) {
        const jLen = jsSim.serializeInto(jsSnapBuf);
        jsSim.deserializeInPlace(jsSnapBuf.subarray(0, jLen));
        jsSim.hash();

        const wLen = wasmSim.serializeInto(wasmSnapBuf);
        wasmSim.deserializeInPlace(wasmSnapBuf.subarray(0, wLen));
        wasmSim.hash();
      }

      const serIters = 5;
      let rawSnapshotBytes = 0;
      const jsSerStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        rawSnapshotBytes = jsSim.serializeInto(jsSnapBuf);
      }
      const jsSerializeMs = (performance.now() - jsSerStart) / serIters;

      let wasmSnapBytes = 0;
      const wasmSerStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        wasmSnapBytes = wasmSim.serializeInto(wasmSnapBuf);
      }
      const wasmSerializeMs = (performance.now() - wasmSerStart) / serIters;

      const jsView = jsSnapBuf.subarray(0, rawSnapshotBytes);
      const jsDeserStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        jsSim.deserializeInPlace(jsView);
      }
      const jsDeserializeHotMs = (performance.now() - jsDeserStart) / serIters;

      const wasmView = wasmSnapBuf.subarray(0, wasmSnapBytes);
      const wasmDeserStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        wasmSim.deserializeInPlace(wasmView);
      }
      const wasmDeserializeHotMs = (performance.now() - wasmDeserStart) / serIters;

      const jsHashStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        jsSim.hash();
      }
      const jsHashMs = (performance.now() - jsHashStart) / serIters;

      const wasmHashStart = performance.now();
      for (let i = 0; i < serIters; i += 1) {
        wasmSim.hash();
      }
      const wasmHashMs = (performance.now() - wasmHashStart) / serIters;

      const parityExact =
        rawSnapshotBytes === wasmSnapBytes &&
        digestsEqual(jsSim.hash(), wasmSim.hash());

      rows.push({
        label: profile.label,
        tickHz: profile.tickHz,
        budgetMs: round2(budgetMs),
        gridSize: profile.gridSize,
        entityCount: profile.entityCount,
        obstaclePercent: profile.obstaclePercent,
        jsStepMeanMs: round2(jsStepMeanMs),
        wasmStepMeanMs: round2(wasmStepMeanMs),
        stepSpeedup: safeSpeedup(jsStepMeanMs, wasmStepMeanMs),
        jsStepP95Ms: round2(jsStepP95Ms),
        wasmStepP95Ms: round2(wasmStepP95Ms),
        jsBudgetPct: round1((jsStepMeanMs / budgetMs) * 100),
        wasmBudgetPct: round1((wasmStepMeanMs / budgetMs) * 100),
        jsFlowRebuildMs: round2(jsFlowRebuildMs),
        wasmFlowRebuildMs: round2(wasmFlowRebuildMs),
        flowRebuildSpeedup: safeSpeedup(jsFlowRebuildMs, wasmFlowRebuildMs),
        jsSerializeMs: round2(jsSerializeMs),
        wasmSerializeMs: round2(wasmSerializeMs),
        jsDeserializeHotMs: round2(jsDeserializeHotMs),
        wasmDeserializeHotMs: round2(wasmDeserializeHotMs),
        jsHashMs: round2(jsHashMs),
        wasmHashMs: round2(wasmHashMs),
        hashSpeedup: safeSpeedup(jsHashMs, wasmHashMs),
        rawSnapshotBytes,
        parityExact,
      });
    } finally {
      wasmSim.dispose();
    }
  }

  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    wasmBinaryBytes: wasmBytes.byteLength,
    rows,
  };
}

export function formatWasmBenchmarkMarkdown(
  report: WasmLargeGridBenchmarkReport,
): string {
  const lines: string[] = [
    `| Profile | JS \`step()\` Mean (p95) | WASM \`step()\` Mean (p95) | \`step()\` Speedup | JS / WASM Budget | JS / WASM FlowField Rebuild | JS / WASM \`serializeInto\` | JS / WASM \`deserialize\` (hot) | JS / WASM \`hash()\` | Parity |`,
    `| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |`,
  ];

  for (const r of report.rows) {
    lines.push(
      `| ${r.label} | ${r.jsStepMeanMs.toFixed(2)} ms (${r.jsStepP95Ms.toFixed(2)}) | ${r.wasmStepMeanMs.toFixed(2)} ms (${r.wasmStepP95Ms.toFixed(2)}) | **${r.stepSpeedup.toFixed(2)}x** | ${r.jsBudgetPct.toFixed(1)}% -> ${r.wasmBudgetPct.toFixed(1)}% | ${r.jsFlowRebuildMs.toFixed(2)} -> ${r.wasmFlowRebuildMs.toFixed(2)} ms (${r.flowRebuildSpeedup.toFixed(2)}x) | ${r.jsSerializeMs.toFixed(2)} -> ${r.wasmSerializeMs.toFixed(2)} ms | ${r.jsDeserializeHotMs.toFixed(2)} -> ${r.wasmDeserializeHotMs.toFixed(2)} ms | ${r.jsHashMs.toFixed(2)} -> ${r.wasmHashMs.toFixed(2)} ms (${r.hashSpeedup.toFixed(2)}x) | ${r.parityExact ? 'Exact' : 'DRIFT'} |`,
    );
  }
  return lines.join('\n');
}
