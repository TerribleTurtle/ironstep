# Tidebreak — `512x512` Extreme-Scale Breaking-Point Matrix (`10k -> 100k`)

> Deterministic Node `v22.24.0` (`win32/x64`) sweep from [`breakingPointBench.test.ts`](src/game/wasm/breakingPointBench.test.ts) (`npm run bench:breaking-points -w apps/tidebreak`) at `20 Hz` (`50.00 ms` tick budget) on Tidebreak's `512x512` (`262,144`-cell) destructible arena.

## 1. Before Wave 3 Upgrades (Baseline: Dense `SpatialGrid` + Full `FlowField.compute()` + Single-Frame `4 MiB` Cap)

| Units | JS `step()` | WASM `step()` | JS Wall Flow (2 fields) | WASM Wall Flow (2 fields) | `SpatialGrid.rebuild()` | Pack Unculled / Culled (vis) | Raw Snap | LZ4 Snap (ratio) | LZ4 Enc / Dec | `> 4 MiB` | Parity |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| 10,000 | 5.92 ms | 0.64 ms | 283.6 ms | 74.2 ms | 0.63 ms | 5.57 / 3.39 ms (3,913) | 0.63 MiB | 0.19 MiB (30.5%) | 15.1 / 6.7 ms | no | EXACT |
| 25,000 | 12.04 ms | 1.47 ms | 275.2 ms | 74.3 ms | 0.96 ms | 4.72 / 3.88 ms (9,795) | 1.21 MiB | 0.51 MiB (41.9%) | 12.4 / 6.7 ms | no | EXACT |
| 50,000 | 24.42 ms | 3.06 ms | 274.7 ms | 73.7 ms | 1.49 ms | 5.98 / 5.03 ms (19,587) | 2.16 MiB | 1.05 MiB (48.8%) | 24.8 / 11.8 ms | no | EXACT |
| 75,000 | 38.10 ms | 4.86 ms | 279.6 ms | 75.7 ms | 2.05 ms | 7.28 / 6.25 ms (29,377) | 3.11 MiB | 1.61 MiB (51.8%) | 18.6 / 8.5 ms | no | EXACT |
| 100,000 | 55.85 ms | 7.03 ms | 282.8 ms | 75.4 ms | 2.60 ms | 8.06 / 7.38 ms (39,151) | 4.07 MiB | 2.17 MiB (53.4%) | 24.6 / 12.6 ms | **YES** | EXACT |

### Exact Breaking Points Discovered
1. **Wall-Paint `FlowField` Hitch (`512x512`):** Full rebuilds spiked **274.7–283.6 ms in JS** (`5.6x` over the `50 ms` frame budget) and **73.7–75.7 ms in WASM** (`1.5x` over budget) on every wall stroke.
2. **JS CPU `20 Hz` Ceiling:** Pure-TS `step()` breached the `50.00 ms` `20 Hz` budget between `75k` (`38.10 ms`) and `100k` (`55.85 ms`), while Rust/WASM stayed at `7.03 ms` (`14.1%` budget, `~8x` faster).
3. **`SpatialGrid.rebuild()` Sparse Overhead:** Dense `O(cellCount)` clearing/prefix-sum scanned all `262,144` cells every tick (`0.28–0.53 ms` even for `100–10k` units).
4. **Raw `4 MiB` Snapshot Ceiling (`NET_TUNING.maxSnapshotBytes = 4,194,304 B`):** Breached at exactly **`98,225` units** (`4,194,320 B`), reaching **`4.07 MiB`** (`4,265,320 B`) at `100,000` units (`2.17 MiB` LZ4).

---

## 2. After Wave 3 Upgrades (Bit-Exact `FlowField.updateDirty()` + Hybrid Sparse/Dense `SpatialGrid` + Chunked `> 4 MiB` Snapshots)

| Units | JS `step()` | WASM `step()` | JS Wall Flow (2 fields) | WASM Wall Flow (2 fields) | `SpatialGrid.rebuild()` | Pack Unculled / Culled (vis) | Raw Snap | LZ4 Snap (ratio) | LZ4 Enc / Dec | `> 4 MiB` Seam | Parity |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| 10,000 | 6.33 ms | 0.57 ms | **10.9 ms** (`26x`) | **1.5 ms** (`49x`) | **0.30 ms** (`2.1x`) | 5.79 / 3.41 ms (3,913) | 0.63 MiB | 0.19 MiB (30.5%) | 15.3 / 7.0 ms | single-frame | EXACT |
| 25,000 | 11.55 ms | 1.33 ms | **9.4 ms** (`29x`) | **1.2 ms** (`62x`) | **0.86 ms** (`1.1x`) | 4.75 / 3.89 ms (9,795) | 1.21 MiB | 0.51 MiB (41.9%) | 12.6 / 6.4 ms | chunked (`<= 512 KiB`) | EXACT |
| 50,000 | 24.11 ms | 2.83 ms | **8.3 ms** (`33x`) | **1.2 ms** (`61x`) | 1.67 ms (dense) | 6.04 / 5.06 ms (19,587) | 2.16 MiB | 1.05 MiB (48.8%) | 24.5 / 11.8 ms | chunked (`<= 512 KiB`) | EXACT |
| 75,000 | 37.76 ms | 4.56 ms | **8.5 ms** (`33x`) | **1.1 ms** (`69x`) | 2.24 ms (dense) | 7.17 / 6.14 ms (29,377) | 3.11 MiB | 1.61 MiB (51.8%) | 18.8 / 8.4 ms | chunked (`<= 512 KiB`) | EXACT |
| 100,000 | 50.79 ms | **6.22 ms** | **9.5 ms** (`30x`) | **1.1 ms** (`69x`) | 2.88 ms (dense) | 8.04 / 7.33 ms (39,151) | 4.07 MiB | 2.17 MiB (53.4%) | 24.3 / 12.3 ms | **chunked `0x0a` (`<= 16 MiB`)** | EXACT |

### Sparse `SpatialGrid.rebuild()` Scaling on `512x512` (`packages/engine/BENCHMARKS.md` Table 2)

| Active Units on `512x512` | Before (`O(cellCount)`) | After (Hybrid Sparse/Dense) | Speedup |
| ---: | ---: | ---: | ---: |
| 100 | 0.28 ms | **0.00 ms** | `> 50x` |
| 2,000 | 0.44 ms | **0.05 ms** | **`8.8x`** |
| 10,000 | 0.53 ms | **0.27 ms** | **`2.0x`** |
