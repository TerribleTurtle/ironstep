# `@terribleturtles/ironstep-wasm-sim` (Opt-In Rust/WASM R&D Workspace)

Isolated, private, opt-in Rust/WASM simulation workspace proving bit-exact cross-implementation parity (`StateDigest` + snapshots) and measuring JS-vs-WASM speedup against `@terribleturtles/ironstep`'s large-grid `BenchmarkArenaSim` (`packages/engine/benchmarks/chaosHarness.ts`).

> **Zero coupling to `@terribleturtles/ironstep` or Node-only CI:** Standard `npm run verify` and `@terribleturtles/ironstep`'s pure-TS `0`-dependency build never invoke `cargo` or require a Rust toolchain. All Rust build artifacts live in gitignored `target/` and `dist/`.

## When & How to Use This

- **When to use it:** Only when a real game hits a CPU ceiling in pure TypeScript—typically `20,000+` active units, large (`256x256`–`512x512`) pathfinding grids rebuilt frequently, or `60 Hz` simulations exceeding ~50–60% of frame budget (especially on mobile). Smaller games like Null Swarm stay in pure TypeScript with zero Rust tooling.
- **How to use it:** This package is a working blueprint rather than an automatic JS-to-Rust translator. Copy its Rust crate layout and `WasmArenaSim` `SimModule` wrapper for a new heavy simulation, write your deterministic `step()`/spatial math in Rust over `WebAssembly.Memory`, keep UI/rendering/networking in TypeScript, and verify cross-runtime determinism with `runCrossSimParityCheck()`.

## Toolchain & Deterministic Privacy-Safe Build

- **Pinned toolchain (`rust-toolchain.toml`):** Rust `1.101.0`, `profile = "minimal"`, `components = ["rustfmt", "clippy"]`, `targets = ["wasm32-unknown-unknown"]`.
- **Zero external Cargo crates:** `[dependencies]` in `Cargo.toml` uses only the local zero-dependency path crate `packages/ironstep-wasm-core` (shared with `apps/tidebreak/rust`; no `wasm-bindgen`, no third-party crates).
- **Release profile (`Cargo.toml` + `scripts/build-wasm.mjs`):** `opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`, `debug = false`, plus dynamic `--remap-path-prefix` flags stripping local repo, Cargo, Rustup, and user home directories.
- **Fail-closed privacy & reproducibility:** `scripts/build-wasm.mjs` emits a `42.1 KB` (`43,132` bytes) `.wasm` binary, scans raw bytes to reject any leaked personal paths, and produces identical SHA-256 hashes across back-to-back `cargo clean` rebuilds.

## Raw `extern "C"` `WebAssembly.Memory` ABI & Linear-Memory Safety

The entire simulation step (`Q10` fixed-point integration, `xoshiro128**` PRNG, octile Dijkstra `FlowField`, 0-GC counting-sort `SpatialGrid`, FNV-1a 5-slot `StateDigest`, and binary snapshot codec) runs inside Rust behind a handle-based C ABI (`arena_abi_version`, `arena_create`, `arena_destroy`, `arena_init`, `arena_seed_obstacles`, `arena_set_branch_id`, `arena_get_tick`, `arena_max_snapshot_bytes`, `arena_cmd_buf_ptr`, `arena_step`, `arena_hash`, `arena_snap_buf_ptr`, `arena_serialize`, `arena_deserialize`).

`WasmArenaSim` (`src/wasmArenaSim.ts`) implements `@terribleturtles/ironstep/sim`'s `SimModule` contract while enforcing two linear-memory safety rules:
1. Re-acquire `memory.buffer` views after every WASM call that can allocate or trigger `WebAssembly.Memory.grow()`.
2. Always copy serialized snapshot bytes and `StateDigest` words **out** of WASM linear memory (`copyBytesFromWasmMemory` / `copyBytesFromWasmMemoryInto`) so callers never hold views that can be detached or silently overwritten by later ticks.

## Browser Web Worker Bootstrap (`startAsyncSimWorker`)

Because `WebAssembly.instantiateStreaming()` is asynchronous while `WorkerHost` sends `init` / `loadSnapshot` immediately after constructing the Worker, bootstrap WASM sims with `startAsyncSimWorker()` from `@terribleturtles/ironstep/runtime`. It attaches the `message` listener synchronously, queues early host frames in strict FIFO order until the WASM instance is ready, and degrades cleanly to a pure-TS fallback if `.wasm` is unavailable:

```ts
// src/game/worker.ts
import { startAsyncSimWorker } from '@terribleturtles/ironstep/runtime';
import { createPureTsSim } from './sim/mySim.js';
import { tryLoadWasmSim } from './wasm/wasmSim.js';

startAsyncSimWorker(async () => {
  const wasmUrl = new URL('/my_sim.wasm', self.location.href).href;
  const wasmSim = await tryLoadWasmSim(wasmUrl);
  return wasmSim ?? createPureTsSim();
});
```

## Commands

Run from the monorepo root (requires Rust `1.101.0` + `wasm32-unknown-unknown`, auto-selected via `rust-toolchain.toml`):

```bash
npm run build:wasm -w packages/wasm-sim   # deterministic release build + path-leak check -> dist/ironstep_wasm_sim.wasm
npm run check:rust -w packages/wasm-sim   # cargo fmt --check + clippy (-D warnings, wasm32) + native cargo test
npm run typecheck -w packages/wasm-sim    # strict TypeScript check for wrapper, parity harness & tests
npm run test:wasm -w packages/wasm-sim    # build + 3,000-tick parity, memory-grow safety, and large-grid benchmark suite
npm run bench:wasm -w packages/wasm-sim   # build + standalone large-grid JS-vs-WASM speedup table
```

## Two-Sim JS-vs-WASM Parity Verification

`runCrossSimParityCheck()` (`src/parityHarness.ts`) runs a reference JS `SimModule` and a candidate WASM `SimModule` in lockstep and verifies:
- Bit-exact `StateDigest` parity at tick `0`, every `hashIntervalTicks`, every snapshot checkpoint, and `totalTicks` (tested across `3,000` ticks at `20 Hz`, plus `1,000`-tick runs at `30 Hz` and `60 Hz`, plus `256x256` and `512x512` large-grid profiles).
- Byte-exact `serialize()` and `serializeInto()` equality plus linear-memory copy-isolation (mutating and re-serializing the candidate sim must never alter previously returned snapshot buffers).
- Bidirectional cross-engine restore (`JS -> WASM` and `WASM -> JS`) via both fresh `deserialize()` and dirty-state `deserializeInPlace()`, followed by post-restore continuation parity.

## Measured JS-vs-WASM Speedup (`LARGE_GRID_SCALING_PROFILES`)

Measured standalone via `npm run bench:wasm -w packages/wasm-sim` on **Node `v22.24.0` · `win32/x64`** against `packages/engine/benchmarks/chaosHarness.ts` (`12%` deterministic obstacle mask, `42.1 KB` release `.wasm` binary):

| Profile | JS `step()` Mean (p95) | WASM `step()` Mean (p95) | `step()` Speedup | JS / WASM Budget | JS / WASM FlowField Rebuild | JS / WASM `serializeInto` | JS / WASM `deserialize` (hot) | JS / WASM `hash()` | Parity |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| 256x256 · 10k entities @ 20 Hz | 3.60 ms (3.91) | 0.93 ms (1.03) | **3.87x** | 7.2% -> 1.9% | 48.33 -> 11.85 ms (4.08x) | 0.08 -> 0.07 ms | 0.14 -> 0.17 ms | 0.59 -> 0.53 ms (1.10x) | Exact |
| 256x256 · 20k entities @ 20 Hz | 7.56 ms (10.83) | 1.82 ms (2.04) | **4.16x** | 15.1% -> 3.6% | 42.13 -> 10.09 ms (4.17x) | 0.12 -> 0.06 ms | 0.13 -> 0.22 ms | 0.58 -> 0.57 ms (1.01x) | Exact |
| 512x512 · 10k entities @ 20 Hz | 3.66 ms (3.83) | 1.01 ms (1.09) | **3.63x** | 7.3% -> 2.0% | 185.06 -> 42.36 ms (4.37x) | 0.09 -> 0.16 ms | 0.38 -> 0.31 ms | 1.68 -> 1.35 ms (1.24x) | Exact |
| 512x512 · 25k entities @ 20 Hz | 7.62 ms (8.84) | 1.83 ms (2.28) | **4.16x** | 15.2% -> 3.7% | 177.05 -> 42.31 ms (4.18x) | 0.15 -> 0.07 ms | 0.31 -> 0.36 ms | 1.62 -> 1.53 ms (1.06x) | Exact |
| 512x512 · 25k entities @ 30 Hz | 6.77 ms (6.94) | 1.53 ms (1.59) | **4.42x** | 20.3% -> 4.6% | 153.53 -> 36.34 ms (4.22x) | 0.16 -> 0.07 ms | 0.31 -> 0.36 ms | 1.54 -> 1.53 ms (1.00x) | Exact |

### Key Takeaways

- **Dense tick & pathfinding compute (`3.6x–4.4x` faster):** Keeping the full tick loop (`SpatialGrid.rebuild`, per-entity `queryRadius`, Q10 integration) and `FlowField.compute()` octile Dijkstra heap inside Rust/WASM cuts `512x512 · 25k @ 30 Hz` tick budget from `20.3%` down to `4.6%` (`4.42x` faster) and shrinks `512x512` wall-toggle `FlowField` rebuilds from `154–185 ms` down to `36–42 ms` (`4.18x–4.37x` faster).
- **Boundary-bound operations (`~1.0x–1.2x`):** Safe linear-memory copies (`220–647 KB`) dominate hot `deserializeInPlace` (`0.17–0.36 ms` vs. `0.13–0.38 ms` JS) and `hash()` (`1.00x–1.24x`), confirming why the pure-TS core stays the right default until a real game crosses the heavy-compute gate (`20k+` entities or frequent large-grid pathfinding rebuilds).
