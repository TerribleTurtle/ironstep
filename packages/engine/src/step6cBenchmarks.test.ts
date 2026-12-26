import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CF_FREE_DO_GB_SECONDS_PER_DAY,
  CF_FREE_DO_REQUESTS_PER_DAY,
  computeCloudflareFreeTierEconomics,
  computeFlowFieldRamBytes,
  computeSpatialGridRamBytes,
  formatStep6cMarkdownReport,
  runAllStep6cBenchmarks,
} from '../benchmarks/step6cBenchmarks.ts';

const ENGINE_PKG_ROOT = resolve(import.meta.dirname, '..');
const BENCHMARKS_MD_PATH = join(ENGINE_PKG_ROOT, 'BENCHMARKS.md');

describe('Phase 2 Step 6c Quantitative Benchmarks & Cloudflare Free-Tier Economics', () => {
  it('measures exportBugBundle RAM scaling, 20/30/60 Hz sim/snapshot matrix, 64x64->512x512 spatial scaling, bandwidth, and CF Free-Tier economics', async () => {
    const report = await runAllStep6cBenchmarks();

    // 1. exportBugBundle() scaling invariants
    expect(report.bugBundleScaling).toHaveLength(4);
    for (let i = 1; i < report.bugBundleScaling.length; i += 1) {
      const prev = report.bugBundleScaling[i - 1];
      const curr = report.bugBundleScaling[i];
      if (prev === undefined || curr === undefined) continue;
      expect(curr.replayStreamBytes).toBeGreaterThan(prev.replayStreamBytes);
      expect(curr.replayStreamHexBytes).toBe(curr.replayStreamBytes * 2);
      expect(curr.bundleJsonBytes).toBeGreaterThan(curr.replayStreamHexBytes);
      // Must stay well under the 50 MB Step 7c DO RSS gate even at 50k commands
      expect(curr.estimatedDoWorkingSetKb / 1024).toBeLessThan(20);
    }

    // 2. 20/30/60 Hz x 100/2k/10k sim & snapshot invariants
    expect(report.simAndSnapshots).toHaveLength(9);
    const snap10k = report.simAndSnapshots.find(
      (r) => r.tickHz === 60 && r.entityCount === 10_000,
    );
    expect(snap10k).toBeDefined();
    if (snap10k !== undefined) {
      // Exact deterministic snapshot size: 48 header + 10000*16 entities + 64*64 walls = 164,144 B
      expect(snap10k.rawSnapshotBytes).toBe(48 + 10_000 * 16 + 64 * 64);
      expect(snap10k.lz4SnapshotBytes).toBeLessThan(snap10k.rawSnapshotBytes);
      expect(snap10k.gzipSnapshotBytes).toBeLessThan(snap10k.rawSnapshotBytes);
      expect(snap10k.rawCatchup4gMs).toBeLessThan(500);
    }

    // 2b. Large-grid (256x256 -> 512x512) & high-entity (10k -> 25k) scaling + opt-in LZ4 catch-up compression
    expect(report.largeGridScaling).toHaveLength(5);
    for (const row of report.largeGridScaling) {
      expect(row.rawSnapshotBytes).toBe(
        48 + row.entityCount * 16 + row.gridSize * row.gridSize,
      );
      expect(row.lz4SnapshotBytes).toBeLessThan(row.rawSnapshotBytes);
      expect(row.lz4Catchup4gMs).toBeLessThan(row.rawCatchup4gMs);
      expect(row.lz4SavingsPct).toBeGreaterThan(0);
    }
    const peakLarge = report.largeGridScaling.find(
      (r) => r.gridSize === 512 && r.entityCount === 25_000 && r.tickHz === 20,
    );
    expect(peakLarge).toBeDefined();
    if (peakLarge !== undefined) {
      expect(peakLarge.rawSnapshotBytes).toBe(48 + 25_000 * 16 + 512 * 512);
      expect(peakLarge.rawSnapshotBytes).toBeGreaterThanOrEqual(512 * 1024);
      expect(peakLarge.lz4SnapshotBytes).toBeLessThan(peakLarge.rawSnapshotBytes);
    }

    // 3. 64x64 -> 512x512 FlowField / SpatialGrid RAM formulas & monotonic growth
    expect(report.spatialScaling).toHaveLength(4);
    expect(computeFlowFieldRamBytes(64)).toBe(64 * 64 * 31);
    expect(computeFlowFieldRamBytes(512)).toBe(512 * 512 * 31);
    expect(computeSpatialGridRamBytes(512, 10_000)).toBe(
      10_000 * 8 + (512 * 512 * 3 + 1 + 10_000) * 4,
    );
    for (let i = 1; i < report.spatialScaling.length; i += 1) {
      const prev = report.spatialScaling[i - 1];
      const curr = report.spatialScaling[i];
      if (prev === undefined || curr === undefined) continue;
      expect(curr.flowFieldRamKb).toBeGreaterThan(prev.flowFieldRamKb);
      expect(curr.spatialGridRam10kKb).toBeGreaterThan(prev.spatialGridRam10kKb);
    }

    // 4. Bandwidth & Cloudflare Free-Tier economics accuracy
    expect(report.bandwidth).toHaveLength(9);
    expect(report.cloudflareEconomics).toHaveLength(9);
    for (let i = 0; i < report.bandwidth.length; i += 1) {
      const bw = report.bandwidth[i];
      const econ = report.cloudflareEconomics[i];
      if (bw === undefined || econ === undefined) continue;
      expect(bw.wsC2sKbPerSecPerPlayer).toBeGreaterThan(0);
      expect(bw.wsS2cKbPerSecPerPlayer).toBeGreaterThan(0);
      if (bw.transport === 'p2p+ws') {
        expect(bw.p2pKbPerSecPerPlayer).toBeGreaterThan(0);
      } else {
        expect(bw.p2pKbPerSecPerPlayer).toBe(0);
      }
      expect(econ.doGbSecondsPerMatch).toBeCloseTo(econ.matchMinutes * 60 * 0.125, 1);
      expect(econ.maxMatchesByGbSeconds).toBe(
        Math.floor(CF_FREE_DO_GB_SECONDS_PER_DAY / econ.doGbSecondsPerMatch),
      );
      expect(econ.maxMatchesByRequests).toBe(
        Math.floor(CF_FREE_DO_REQUESTS_PER_DAY / econ.billedRequestsPerMatch),
      );
      expect(econ.maxMatchesFreeTierPerDay).toBe(
        Math.min(econ.maxMatchesByGbSeconds, econ.maxMatchesByRequests),
      );
      expect(econ.maxMatchesFreeTierPerDay).toBeGreaterThan(0);
    }

    // Pure formula re-check
    expect(computeCloudflareFreeTierEconomics(report.bandwidth)).toEqual(
      report.cloudflareEconomics,
    );

    const markdown = formatStep6cMarkdownReport(report);
    if (process.env.WRITE_BENCHMARKS === '1') {
      writeFileSync(BENCHMARKS_MD_PATH, markdown, 'utf8');
    }

    expect(existsSync(BENCHMARKS_MD_PATH)).toBe(true);
    const committed = readFileSync(BENCHMARKS_MD_PATH, 'utf8').replace(/\r\n/g, '\n');
    expect(committed).toContain(
      '## 1. Simulation Tick CPU, Snapshot Size & 4G Catchup Matrix',
    );
    expect(committed).toContain(
      '## 1b. Large-Grid & High-Entity Scaling Matrix (`256x256 -> 512x512`, Opt-In LZ4 Catch-Up)',
    );
    expect(committed).toContain(
      '## 2. Spatial Scaling (`FlowField` & `SpatialGrid`, `64x64 -> 512x512`)',
    );
    expect(committed).toContain(
      '## 3. `LockstepRoomCore.exportBugBundle()` RAM & Latency Scaling',
    );
    expect(committed).toContain(
      '## 4. Wire Bandwidth (`NodeRoomServer` + `LockstepClient`, WS-Only vs. P2P `K=6`)',
    );
    expect(committed).toContain(
      '## 5. Cloudflare Workers + Durable Objects Free-Tier Economics',
    );
    // Deterministic snapshot size & FlowField RAM figures must match committed doc verbatim
    expect(committed).toContain('160.3 KB');
    expect(committed).toContain('646.7 KB');
    expect(committed).toContain('7936.0 KB');
  }, 30_000);
});
