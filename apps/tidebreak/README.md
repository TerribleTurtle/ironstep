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

- **Core Loop & Sandbox Toys:** Left-click paints/erases smooth line-interpolated destructible seawalls (`1`/`2`, `1` Flux/tile), rallies friendly swarms into a swirling `14`-tile orbit ring (`3` or right-click), places bio-spawners (`4`, `150` Flux) and `24`-tile arc turrets (`5`, `220` Flux), detonates `30`-tile **Shock Bombs** (`6`, `60` Flux), or drops **Food Lures** (`7`, `40` Flux) that pull enemy waves within `56` tiles off course into traps. Pan with `WASD`/middle-drag/Shift-drag, zoom with mouse wheel, pause with `Space`, mute audio with `M`, restart with `R`, and toggle the Breaking-Point HUD with `H`.
- **Dual Bit-Exact Cores:** Runs a zero-crate Rust/WASM core (`rust/`, sharing `packages/ironstep-wasm-core` and compiled to `public/tidebreak_sim.wasm`, loaded asynchronously via `startAsyncSimWorker()`) with automatic Pure-TS fallback (`src/game/sim/{tidebreakSim,state,commands,units,snapshot,renderPack}.ts`) when `.wasm` is absent. Both runtimes share a single tuning manifest (`src/game/sim/tidebreakTuning.json`), identical `TDBK` v1 binary snapshots, 360-degree radial + `FlowField` obstacle steering, and 5-slot FNV-1a `StateDigest` hashes.
- **Breaking-Point HUD & 4G Impairment:** Bottom sandbox toy dock with live plain-English hints alongside the right-hand telemetry drawer (coordinated by `src/tidebreakSessionController.ts`): live unit presets (`10k`/`25k`/`50k`/`100k`), `Rust/WASM` vs. `Pure TS` switch, `LZ4` toggle, step/FlowField timings, PixiJS FPS and viewport-culled %, real LZ4 snapshot sizing (`~1.05 MiB` LZ4 vs. `~2.16 MiB` raw at `50k`, `LZ4/chunked OK` above `4 MiB` at `100k`), measured 4G join time, and `/node` co-op room/sync telemetry.
- **Zero-Asset Procedural Audio & Pixel Smoke Gate:** Synthesizes `12` Web Audio cues (`ProceduralSoundEngine`, including bomb blasts and lure chimes) gated strictly to live forward ticks (`tick === prev + 1`) so late-join catch-up stays silent, paired with reduced-motion-safe camera shake and a real-Chrome rendered-pixel visibility assertion in `smoke-tidebreak.mjs`.
- **Benchmarks:** See [`BENCHMARKS.md`](BENCHMARKS.md) for the full `10k -> 100k` before/after Wave 3 measurements.
