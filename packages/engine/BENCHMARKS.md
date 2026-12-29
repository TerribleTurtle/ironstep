# `@terribleturtles/ironstep` — Step 6c Benchmarks & Cloudflare Free-Tier Economics

> Test-verified headless Node benchmarks generated directly from `packages/engine/benchmarks/step6cBenchmarks.ts` (`npm run bench:step6c`).
>
> **Reference Environment:** Node `v22.24.0` · `win32/x64` · zero browser/GPU dependencies.
>
> **Measurement Caveats:**
> - **Desktop JIT baseline:** These timings reflect a single desktop x64 Node V8 process with no concurrent rendering workload. Mid-tier mobile browsers and power-throttled tabs commonly run `2–4x` slower, so budget desktop `step()` well below the frame ceiling.
> - **Rollback burst CPU (`(D + 1)x`):** Table 1 reports steady-state single-tick `step()` mean and p95 (`1x`). On a rollback misprediction of depth `D` (typically `2–8` frames), one render frame executes `1` `deserializeInPlace()` plus `D + 1` sequential `step()` calls (`(D + 1)x` CPU burst).
> - **Opt-in wire snapshot compression & chunking:** Stored snapshots in SQLite and `snapshotSha256` consensus always use raw uncompressed bytes. Client-to-server uploads default to raw (`WS_C2S_SNAPSHOT_UPLOAD = 0x03`) and support opt-in LZ4 (`WS_C2S_SNAPSHOT_UPLOAD_LZ4 = 0x09`) and chunked `<= 512 KiB` frames (`WS_C2S_SNAPSHOT_UPLOAD_CHUNK = 0x0a`, up to `16 MiB`). Server-to-client `GET /catchup` responses default to raw (`SNAPSHOT_MODE_INLINE_RAW = 1`) for older-client compatibility and support opt-in pure-TS LZ4-block compression (`?snapshotCompression=lz4`, `SNAPSHOT_MODE_INLINE_LZ4 = 2`, automatically falling back to raw if compression does not shrink wire bytes).

## 1. Simulation Tick CPU, Snapshot Size & 4G Catchup Matrix (`64x64` Spatial Arena)

Measures a deterministic Q10 SoA simulation (`FlowField` steering + `SpatialGrid.rebuild()` + per-entity `queryRadius()` across all active entities + `serializeInto` / same-map hot `deserializeInPlace` + 5-slot `StateDigest` hashing) across `20 / 30 / 60 Hz` and `100 -> 2,000 -> 10,000` active entities. Cold late-join or wall-mutating rewinds add one `FlowField.compute()` from Table 2.

| Cadence | Budget | Entities | `step()` Mean | `step()` p95 | Budget Used | `serializeInto` | `deserialize` (hot) | `hash()` | Raw Snapshot | LZ4 Snapshot | Gzip Snapshot | 4G 10 Mbps Raw | 4G 10 Mbps LZ4 | 4G 10 Mbps Gzip |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 20 Hz | 50.00 ms | 100 | 0.10 ms | 0.12 ms | 0.2% | 0.01 ms | 0.08 ms | 0.04 ms | 5.6 KB | 1.2 KB | 0.8 KB | 4.6 ms | 1.0 ms | 0.7 ms |
| 20 Hz | 50.00 ms | 2,000 | 0.65 ms | 0.69 ms | 1.3% | 0.14 ms | 0.01 ms | 0.04 ms | 35.3 KB | 23.1 KB | 16.1 KB | 28.9 ms | 18.9 ms | 13.2 ms |
| 20 Hz | 50.00 ms | 10,000 | 6.30 ms | 6.42 ms | 12.6% | 0.05 ms | 0.02 ms | 0.14 ms | 160.3 KB | 113.9 KB | 80.1 KB | 131.3 ms | 93.3 ms | 65.6 ms |
| 30 Hz | 33.33 ms | 100 | 0.02 ms | 0.02 ms | 0.1% | 0.00 ms | 0.08 ms | 0.02 ms | 5.6 KB | 1.3 KB | 0.9 KB | 4.6 ms | 1.0 ms | 0.7 ms |
| 30 Hz | 33.33 ms | 2,000 | 0.62 ms | 0.64 ms | 1.9% | 0.01 ms | 0.01 ms | 0.04 ms | 35.3 KB | 22.9 KB | 15.8 KB | 28.9 ms | 18.7 ms | 12.9 ms |
| 30 Hz | 33.33 ms | 10,000 | 6.07 ms | 6.32 ms | 18.2% | 0.05 ms | 0.02 ms | 0.14 ms | 160.3 KB | 112.3 KB | 77.8 KB | 131.3 ms | 92.0 ms | 63.7 ms |
| 60 Hz | 16.67 ms | 100 | 0.02 ms | 0.02 ms | 0.1% | 0.00 ms | 0.08 ms | 0.02 ms | 5.6 KB | 1.2 KB | 0.8 KB | 4.6 ms | 1.0 ms | 0.7 ms |
| 60 Hz | 16.67 ms | 2,000 | 0.60 ms | 0.62 ms | 3.6% | 0.01 ms | 0.01 ms | 0.04 ms | 35.3 KB | 22.8 KB | 15.6 KB | 28.9 ms | 18.7 ms | 12.8 ms |
| 60 Hz | 16.67 ms | 10,000 | 6.32 ms | 8.34 ms | 37.9% | 0.05 ms | 0.02 ms | 0.14 ms | 160.3 KB | 111.1 KB | 76.7 KB | 131.3 ms | 91.0 ms | 62.8 ms |

## 1b. Large-Grid & High-Entity Scaling Matrix (`256x256 -> 512x512`, Opt-In LZ4 Catch-Up)

Measures `BenchmarkArenaSim` (`packages/engine/benchmarks/chaosHarness.ts`) across `256x256` and `512x512` grids (`12%` deterministic obstacle mask) and `10,000 -> 25,000` entities, comparing baseline raw snapshots against opt-in pure-TS LZ4-block server-to-client catch-up compression (`?snapshotCompression=lz4`) and gzip reference sizes.

| Profile | `step()` Mean | `step()` p95 | Budget Used | Raw Snapshot | LZ4 Snapshot | LZ4 Savings | LZ4 Enc / Dec | Gzip Ref | 4G 10 Mbps Raw | 4G 10 Mbps LZ4 | 4G 10 Mbps Gzip |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 256x256 · 10k entities @ 20 Hz | 2.43 ms | 2.47 ms | 4.9% | 220.3 KB | 143.4 KB | 34.9% | 1.48 / 1.62 ms | 101.2 KB | 180.5 ms | 117.4 ms | 82.9 ms |
| 256x256 · 20k entities @ 20 Hz | 5.66 ms | 5.78 ms | 11.3% | 376.5 KB | 263.2 KB | 30.1% | 3.24 / 1.84 ms | 194.9 KB | 308.5 ms | 215.6 ms | 159.6 ms |
| 512x512 · 10k entities @ 20 Hz | 2.23 ms | 2.25 ms | 4.5% | 412.3 KB | 213.0 KB | 48.3% | 2.09 / 1.70 ms | 122.2 KB | 337.8 ms | 174.5 ms | 100.1 ms |
| 512x512 · 25k entities @ 20 Hz | 6.18 ms | 6.37 ms | 12.4% | 646.7 KB | 397.1 KB | 38.6% | 3.81 / 2.96 ms | 267.4 KB | 529.8 ms | 325.3 ms | 219.0 ms |
| 512x512 · 25k entities @ 30 Hz | 6.22 ms | 6.36 ms | 18.7% | 646.7 KB | 393.4 KB | 39.2% | 3.78 / 2.88 ms | 258.2 KB | 529.8 ms | 322.3 ms | 211.5 ms |

## 2. Spatial Scaling (`FlowField` & `SpatialGrid`, `64x64 -> 512x512`)

Exact pre-allocated typed-array footprints (`0` GC during rebuilds) and rebuild times across `4,096` to `262,144` grid cells with 12% scattered obstacles.

| Grid | Cells | `FlowField` RAM | `FlowField.compute()` | `SpatialGrid` RAM (100 / 2k / 10k) | `rebuild()` 100 | `rebuild()` 2k | `rebuild()` 10k |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 64x64 | 4,096 | 124.0 KB | 1.96 ms | 49.2 / 71.4 / 142.1 KB | 0.00 ms | 0.05 ms | 0.22 ms |
| 128x128 | 16,384 | 496.0 KB | 8.03 ms | 193.2 / 215.4 / 309.2 KB | 0.00 ms | 0.05 ms | 0.24 ms |
| 256x256 | 65,536 | 1984.0 KB | 32.69 ms | 769.2 / 791.4 / 885.2 KB | 0.00 ms | 0.05 ms | 0.28 ms |
| 512x512 | 262,144 | 7936.0 KB | 131.91 ms | 3073.2 / 3095.4 / 3189.2 KB | 0.00 ms | 0.05 ms | 0.26 ms |

## 3. `LockstepRoomCore.exportBugBundle()` RAM & Latency Scaling

Measured over in-memory `node:sqlite` command logs against the Cloudflare Durable Object limits (`128 MiB` isolate RAM, `32 MiB` WS message, `8 MB` SQLite row).

| Session Profile | Commands | Tick Groups | Raw Stream | Hex String (`2x`) | JSON Bundle | Export Time | Est. DO Working Set | Headroom vs. 50 MB Gate |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| 5 min sparse (1k cmds) | 1,000 | 500 | 5.9 KB | 11.7 KB | 11.9 KB | 4.01 ms | 125.2 KB | Safe (0.12 MB) |
| 15 min active (5k cmds) | 5,000 | 2,500 | 29.3 KB | 58.6 KB | 58.8 KB | 10.83 ms | 625.2 KB | Safe (0.61 MB) |
| 30 min intense (20k cmds) | 20,000 | 10,000 | 117.2 KB | 234.4 KB | 234.6 KB | 34.38 ms | 2500.2 KB | Safe (2.44 MB) |
| 60 min peak (50k cmds) | 50,000 | 25,000 | 293.0 KB | 585.9 KB | 586.1 KB | 78.39 ms | 6250.2 KB | Safe (6.10 MB) |

## 4. Wire Bandwidth (`NodeRoomServer` + `LockstepClient`, WS-Only vs. P2P `K=6`)

Measured directly through the deterministic `PacketImpairmentProxy` + `ImpairedRtcFabric` over steady-state active play (`4 / 10 / 20 cmd/s/player` at `20 / 30 / 60 Hz`, plus heartbeats, `WS_C2S_SNAPSHOT` uploads, `CLOCK_PING`, authoritative ticks, and `K=6` redundant P2P bundles).

| Profile | Input Rate | Sync Mode | Transport | WS Up / Player | WS Down / Player | Server Egress | P2P Out / Player | Inbound WS Msg/s (All) |
| :--- | ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 Hz · 2P Lockstep (WS) | 4 cmd/s | lockstep | ws-only | 0.05 KB/s | 0.12 KB/s | 0.23 KB/s | 0.00 KB/s | 9.0 /s |
| 20 Hz · 4P Lockstep (WS) | 4 cmd/s | lockstep | ws-only | 0.05 KB/s | 0.16 KB/s | 0.63 KB/s | 0.00 KB/s | 18.0 /s |
| 20 Hz · 4P Lockstep (P2P+WS) | 4 cmd/s | lockstep | p2p+ws | 0.05 KB/s | 0.16 KB/s | 0.63 KB/s | 5.30 KB/s | 18.0 /s |
| 30 Hz · 2P Rollback (WS) | 10 cmd/s | rollback | ws-only | 0.15 KB/s | 0.28 KB/s | 0.55 KB/s | 0.00 KB/s | 27.5 /s |
| 30 Hz · 4P Rollback (WS) | 10 cmd/s | rollback | ws-only | 0.15 KB/s | 0.38 KB/s | 1.52 KB/s | 0.00 KB/s | 55.0 /s |
| 30 Hz · 4P Rollback (P2P+WS) | 10 cmd/s | rollback | p2p+ws | 0.15 KB/s | 0.38 KB/s | 1.52 KB/s | 10.17 KB/s | 55.0 /s |
| 60 Hz · 2P Rollback (WS) | 20 cmd/s | rollback | ws-only | 0.25 KB/s | 0.53 KB/s | 1.06 KB/s | 0.00 KB/s | 47.5 /s |
| 60 Hz · 4P Rollback (WS) | 20 cmd/s | rollback | ws-only | 0.25 KB/s | 0.73 KB/s | 2.94 KB/s | 0.00 KB/s | 95.0 /s |
| 60 Hz · 4P Rollback (P2P+WS) | 20 cmd/s | rollback | p2p+ws | 0.25 KB/s | 0.73 KB/s | 2.94 KB/s | 21.03 KB/s | 95.0 /s |

## 5. Cloudflare Workers + Durable Objects Free-Tier Economics

Derived from measured steady-state inbound WS message rates (`4 / 10 / 20 cmd/s/player` at `20 / 30 / 60 Hz`, including periodic `WS_C2S_SNAPSHOT` uploads) using `computeDailyBilledRequests()` (`20` inbound WS messages = `1` billed DO request; outbound DO broadcasts are unbilled) plus `RoomQuotaTracker` batch flushes to `QuotaDO` (`1` DO request per `200` inbound WS messages), `0` `setAlarm()` calls (hibernates at `0 GB-s` when paused/idle/empty), Cloudflare Free Tier (`100,000` DO requests/day, `13,000` GB-s/day @ `128 MiB` = `1,733` active room-minutes/day), single-app engine `QuotaDO` default cap (`80,000` req/day), and an optional 2-app shared-account split cap (`40,000` req/day).

| Profile | Match Length | Direct HTTP | Quota Flushes | Inbound WS Msgs | Billed DO Reqs | Active DO GB-s | Free-Tier Matches/Day | Binding Limit | `QuotaDO` 80k / 40k Cap | Self-Hosted `/node` Note |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | ---: | :--- |
| 20 Hz · 2P Lockstep (WS) | 15 min | 6 | 42 | 8,100 | 453 | 112.5 GB-s | 115 | GB-s duration | 115 / 88 | 0 per-msg fees (1 vCPU handles 100s of rooms) |
| 20 Hz · 4P Lockstep (WS) | 15 min | 12 | 82 | 16,200 | 904 | 112.5 GB-s | 110 | DO requests | 88 / 44 | 0 per-msg fees (1 vCPU handles 100s of rooms) |
| 20 Hz · 4P Lockstep (P2P+WS) | 15 min | 12 | 82 | 16,200 | 904 | 112.5 GB-s | 110 | DO requests | 88 / 44 | 0 per-msg fees (1 vCPU handles 100s of rooms) |
| 30 Hz · 2P Rollback (WS) | 15 min | 6 | 125 | 24,750 | 1,369 | 112.5 GB-s | 73 | DO requests | 58 / 29 | 0 per-msg fees (1 vCPU handles 100s of rooms) |
| 30 Hz · 4P Rollback (WS) | 15 min | 12 | 249 | 49,500 | 2,736 | 112.5 GB-s | 36 | DO requests | 29 / 14 | 0 per-msg fees (1 vCPU handles 100s of rooms) |
| 30 Hz · 4P Rollback (P2P+WS) | 15 min | 12 | 249 | 49,500 | 2,736 | 112.5 GB-s | 36 | DO requests | 29 / 14 | 0 per-msg fees (1 vCPU handles 100s of rooms) |
| 60 Hz · 2P Rollback (WS) | 10 min | 6 | 144 | 28,500 | 1,575 | 75.0 GB-s | 63 | DO requests | 50 / 25 | 0 per-msg fees (1 vCPU handles 100s of rooms) |
| 60 Hz · 4P Rollback (WS) | 10 min | 12 | 286 | 57,000 | 3,148 | 75.0 GB-s | 31 | DO requests | 25 / 12 | 0 per-msg fees (1 vCPU handles 100s of rooms) |
| 60 Hz · 4P Rollback (P2P+WS) | 10 min | 12 | 286 | 57,000 | 3,148 | 75.0 GB-s | 31 | DO requests | 25 / 12 | 0 per-msg fees (1 vCPU handles 100s of rooms) |

## 6. Demand-Triggered Gate Evaluation (Steps 7a–7d)

- **7b Wire Snapshot Compression Gate (`>= 512 KB` raw or `> 500 ms` on 10 Mbps 4G):** At `10,000` entities on `64x64`, raw snapshots are `160.3 KB` (`131.3 ms` on 10 Mbps 4G) — **below** the threshold, so raw inline snapshots remain the default. At large-grid scale (`512x512 · 25k entities`), raw snapshots reach `646.7 KB` (`529.8 ms` on 4G), crossing the gate; opt-in server-to-client LZ4 catch-up compression (`?snapshotCompression=lz4`) shrinks that payload to `397.1 KB` (`325.3 ms` on 4G, `38.6%` savings) with `0` runtime dependencies and full older-client compatibility.
- **7c R2 Snapshot Offload / DO RSS Gate (`> 1.5–2 MB` compressed snapshot or `> 50 MB` DO isolate RSS):** Even at `50,000` commands (`~60 min` intense play), `exportBugBundle()` estimated DO working set is `6.10 MB` — **well below** the `50 MB` DO RSS gate (`128 MiB` isolate ceiling).
- **7d Rust/WASM Core & Extreme-Scale Spatial Gate (`> 20k–25k` agents AND `step() > 60%` budget AND `> 4 MiB` snapshots):** `SpatialGrid.rebuild()` uses hybrid `O(activeCount)` sparse cell clearing when `activeCount <= cellCount / 8`, `FlowField.updateDirty()` performs bit-exact coalesced dirty-region repairs, and opt-in chunked WS snapshot uploads (`WS_C2S_SNAPSHOT_UPLOAD_CHUNK = 0x0a`, `<= 512 KiB/frame`) + opt-in `maxSnapshotBytes` (`<= 16 MiB`) handle snapshots above the `4 MiB` default ceiling while preserving raw `snapshotSha256` consensus.
