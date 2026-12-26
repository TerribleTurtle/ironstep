# Tidebreak (`apps/tidebreak`)

Massive-scale 2D swarm defense game (`512x512` destructible grid, `50,000` default units pushable up to `100,000`, `20 Hz` Lockstep) built on `@terribleturtles/ironstep/*` to stress-test every engine scale frontier: bit-exact Rust/WASM vs. Pure-TS cores, frustum-culled PixiJS v8 `ParticleContainer` rendering, dirty-region `FlowField` updates, hybrid sparse/dense `SpatialGrid`, chunked `> 4 MiB` LZ4 snapshot uploads/catch-up, and local `2–4P` co-op on `@terribleturtles/ironstep/node` + SQLite.

## Commands

```bash
# 1P solo dev server (works with Pure TS out of the box; uses Rust/WASM if built)
npm run dev -w apps/tidebreak

# Optional local /node + SQLite server for 2–4P co-op (port 8790, proxied by Vite /api)
npm run server -w apps/tidebreak

# Build opt-in Rust/WASM sim core (requires Rust 1.101.0 + wasm32-unknown-unknown)
npm run build:wasm -w apps/tidebreak

# Verify Rust lint/tests, JS-vs-WASM parity, and 50,000-unit mixed JS+WASM /node co-op sync
npm run check:rust -w apps/tidebreak
npm run test:wasm -w apps/tidebreak
npm run test:coop -w apps/tidebreak

# Build static dist/ and run the fast Chrome CDP smoke gate (~6 s, solo + 2-tab mixed co-op)
npm run build:vite -w apps/tidebreak && npm run test:smoke -w apps/tidebreak

# Re-run the 512x512 10k -> 100k breaking-point benchmark matrix (see BENCHMARKS.md)
npm run bench:breaking-points -w apps/tidebreak
```

## Local 2-Tab Mixed JS + Rust/WASM Co-op

Start the local `/node` server and Vite dev server in two terminals, then open two browser tabs against the same room ID:

- **Tab 1 (Rust/WASM):** `http://localhost:5173/?mode=coop&room=demo&engine=wasm&units=50000&lz4=1`
- **Tab 2 (Pure TS over simulated 4G):** `http://localhost:5173/?mode=coop&room=demo&engine=js&units=50000&lz4=1&net=4g`

Supported query params: `mode=coop`, `room=<id>`, `engine=wasm|js`, `units=10000|25000|50000|100000`, `lz4=1|0`, `net=lan|4g|slow4g|jitter`, `seed=<u32>`, and `name=<displayName>`.

## Controls & Features

- **Core Loop:** Left-click paints/erases destructible walls (`1`/`2`), drops friendly rally beacons (`3` or right-click), or places spawners (`4`, `150` Flux) and pulse turrets (`5`, `220` Flux) to destroy all `6` enemy hives before enemies breach the center core. Pan with `WASD`/middle-drag/Shift-drag, zoom with mouse wheel, pause with `Space`, mute audio with `M`, restart with `R`, and toggle the Breaking-Point HUD with `H`.
- **Dual Bit-Exact Cores:** Runs a zero-crate Rust/WASM core (`rust/`, compiled to `public/tidebreak_sim.wasm` and loaded asynchronously via `startAsyncSimWorker()`) with automatic Pure-TS fallback when `.wasm` is absent. Both runtimes share identical `TDBK` v1 binary snapshots and 5-slot FNV-1a `StateDigest` hashes.
- **Breaking-Point HUD & 4G Impairment:** Live unit presets (`10k`/`25k`/`50k`/`100k`), `Rust/WASM` vs. `Pure TS` switch, `LZ4` toggle, step/FlowField timings, PixiJS FPS and viewport-culled %, real LZ4 snapshot sizing (`~1.06 MiB` LZ4 vs. `~2.16 MiB` raw at `50k`), measured 4G join time, and `/node` co-op room/sync telemetry.
- **Zero-Asset Procedural Audio:** Synthesizes `10` Web Audio cues (`ProceduralSoundEngine`) gated strictly to live forward ticks (`tick === prev + 1`) so late-join catch-up stays silent, paired with reduced-motion-safe camera shake.
- **Benchmarks:** See [`BENCHMARKS.md`](BENCHMARKS.md) for the full `10k -> 100k` before/after Wave 3 measurements.
