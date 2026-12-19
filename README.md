# Pylon Fall

Browser-native deterministic-lockstep **Co-op Swarm Defense** game built on a reusable, renderer-agnostic TypeScript simulation engine.

## Quick Start

```bash
npm install
npm run dev
```

Open the local Vite URL in your browser to launch the interactive swarm sandbox.

### Verification Gate

```bash
npm run verify
```

Runs strict TypeScript checking (`tsc --noEmit`), ESLint (including engine/game import boundary and deterministic-sim purity rules), Vitest unit and determinism suites, and the Vite production build.

## Sandbox Controls

- **Pan camera:** `W A S D` / Arrow keys, Middle-mouse drag, or `Shift` + Left-drag
- **Zoom:** Mouse wheel, trackpad pinch, or two-finger touch pinch
- **Paint walls:** Left-click or Left-drag (continuous line painting)
- **Erase walls:** Right-click / Right-drag, `Alt` + Left-drag, or toggle **Erase Wall**
- **Pause / Play:** `Space` (or click **Step +1** to advance a single 50 ms tick)
- **Center camera on Core:** `C`
- **Rewind & Branch:** Drag the bottom timeline scrubber to inspect any recorded tick, then click **Branch Here** (or paint a wall / spawn units) to fork a new timeline branch

## Architecture

```text
src/
├── engine/
│   ├── sim/        # 100% pure deterministic core (Q10 fixed-point, PRNG, FNV-1a hashes,
│   │               # breachable octile flow fields, 0-GC spatial grid, branching timeline)
│   └── runtime/    # Web Worker runtime (local/remote 20 Hz clocks, 3-buffer Transferable
│                   # ArrayBuffer recycling, 100x rewind seeking) & main-thread WorkerHost
├── game/
│   ├── sim/        # Swarm sandbox config, SoA state, deterministic map gen, binary snapshots
│   ├── render/     # PixiJS v8 renderer (pre-allocated Particle pool, procedural atlas,
│   │               # dirty-versioned terrain & wall layers, WebGPU -> WebGL2 fallback)
│   └── worker.ts   # Thin Web Worker bootstrap
├── ui/
│   └── DevHud.ts   # Telemetry, preset switcher (128x128 8k / 192x192 16k), spawn & scrubber
└── main.ts         # App lifecycle, RAF interpolation loop, and Vite HMR worker cleanup
```

### Core Guarantees

- **Strict module boundary:** `src/engine/` never imports `src/game/` or `pixi.js` (enforced by ESLint and automated tests).
- **Deterministic fixed-point simulation:** 20 Hz (`50 ms`) integer Q10 (`1,024` sub-units/tile) SoA buffers with no floating-point `Math.*`, wall-clock, or unordered collection iteration inside `step()`.
- **Zero-copy render bridge:** A 3-buffer Transferable `ArrayBuffer` ring (`24 bytes/unit`, packing `prevX, prevY, currX, currY, kindAndFlags, hp`) eliminates swap-remove interpolation ghosts and per-frame heap allocations.
- **Fast rewind and branching:** Periodic binary snapshots plus canonical command logs enable 100x+ rewind seeking without packing intermediate render frames, incrementing `branchId` on fork to drop stale commands cleanly.

## Roadmap

- [x] **Milestone 1:** Offline deterministic core, breachable flow-field sandbox, Web Worker render bridge, PixiJS v8 renderer, and local rewind/branch scrubber
- [ ] **Milestone 2:** 5-minute solo defense loop (Core, Ore Extractors, Relay Pylons with BFS power/supply links, Walls, Turrets, 3 enemy archetypes, and wave director)
- [ ] **Milestone 3:** Cloudflare Workers + SQLite Durable Objects command-relay co-op multiplayer with clean hibernation and disconnect Safe-Spots
- [ ] **Milestone 4:** Compact binary replays, headless leaderboard verification, and archived versioned sim bundles
