# Pylon Fall

Browser-native deterministic-lockstep **Co-op Swarm Defense** game built on a reusable, renderer-agnostic TypeScript simulation engine.

## Quick Start

```bash
npm install
npm run dev
```

Open the local Vite URL in your browser to launch the interactive swarm defense sandbox.

### Verification Gates

```bash
npm run verify        # strict tsc, eslint boundary & purity rules, Vitest suites, Vite build
npm run test:browser  # real-Chrome CDP pixel-truth checks across DPR 1.0, 1.5, and 2.0
```

## Controls

- **Pan camera:** `W A S D` / Arrow keys, Middle-mouse drag, or `Shift` + Left-drag
- **Zoom:** Mouse wheel, trackpad pinch, or two-finger touch pinch
- **Select & place buildings (`1–8`):** Left-click or Left-drag continuous placement
  - `1` Wall · `2` Relay Pylon · `3` Ore Extractor (on ore veins)
  - `4` Pulse · `5` Gatling · `6` Mortar (AoE splash) · `7` Laser (armor-piercing) · `8` Arc (chain slow)
- **Erase buildings:** Right-click / Right-drag, `Alt` + Left-drag, or `X`
- **Pause / Play:** `Space` (or click **Step +1** to advance a single 50 ms tick)
- **Center camera on Core:** `C`
- **Rewind & Branch:** Drag the bottom timeline scrubber to inspect any recorded tick, then click **Branch Here** (or issue a command) to fork a new timeline branch

## Architecture

```text
src/
├── engine/
│   ├── sim/        # 100% pure deterministic core (Q10 fixed-point, PRNG, FNV-1a hashes,
│   │               # breachable octile flow fields, 0-GC spatial grid, branching timeline)
│   └── runtime/    # Web Worker runtime (local/remote 20 Hz clocks, 3-buffer Transferable
│                   # ArrayBuffer recycling, 100x rewind seeking) & main-thread WorkerHost
├── game/
│   ├── sim/        # Data-driven BUILDING_DEFS / TURRET_DEFS / UNIT_DEFS registries, SoA state,
│   │               # BFS Relay Pylon power & capacitor drain, 0-GC turret combat, binary snapshots
│   ├── render/     # PixiJS v8 renderer (3 pre-allocated ParticleContainers sharing 1 atlas,
│   │               # compact FX side-channel, split static terrain & dirty buildings, theme/camera)
│   └── worker.ts   # Thin Web Worker bootstrap
├── ui/
│   └── DevHud.ts   # Live telemetry (FPS/sim/credits/power/core/kills/hash), build tools & scrubber
└── main.ts         # App lifecycle, RAF interpolation loop, and Vite HMR worker cleanup
```

### Core Guarantees

- **Strict module boundary:** `src/engine/` never imports `src/game/` or `pixi.js` (enforced by ESLint and automated tests).
- **Deterministic fixed-point simulation:** 20 Hz (`50 ms`) integer Q10 (`1,024` sub-units/tile) SoA buffers with no floating-point `Math.*`, wall-clock, or unordered collection iteration inside `step()`.
- **Zero-copy render bridge:** A 3-buffer Transferable `ArrayBuffer` ring (`24 bytes/unit`, packing `prevX, prevY, currX, currY, kindAndFlags, hp`) plus lightweight per-tick HUD telemetry and compact FX events avoids swap-remove ghosts and unnecessary canvas uploads.
- **Data-driven combat & logistics:** BFS power propagation from Core through Relay Pylons with local capacitor drain buffers, 5 specialized turret roles, 3 enemy archetypes (Swarmer, Armored Breaker, and Pylon-flanking Runner), and exact binary snapshot round-trip parity.
- **Fast rewind and branching:** Periodic binary snapshots plus canonical command logs enable 100x+ rewind seeking without packing intermediate render frames, incrementing `branchId` on fork to drop stale commands cleanly.

## Roadmap

- [x] **Milestone 1:** Offline deterministic core, breachable flow-field sandbox, Web Worker render bridge, PixiJS v8 renderer, HiDPI pixel-truth browser gate, and local rewind/branch scrubber
- [ ] **Milestone 2:** 5-minute solo defense loop
  - [x] Building registry, split render bridge, BFS Relay Pylon power, capacitor drain, and Ore Extractor income
  - [x] Exhaustive turret & enemy registries (5 turrets, 3 enemy archetypes), 0-GC combat, Runner pylon flanking, and 3-container shared-atlas FX renderer
  - [ ] 5-minute declarative wave director (6,000 ticks), streamlined build hotbar, and victory/defeat flow
- [ ] **Milestone 3:** Cloudflare Workers + SQLite Durable Objects command-relay co-op multiplayer with clean hibernation and disconnect Safe-Spots
- [ ] **Milestone 4:** Compact binary replays, headless leaderboard verification, and archived versioned sim bundles
