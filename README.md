# Pylon Fall

Browser-native deterministic-lockstep **Co-op Swarm Defense** game built on a reusable, renderer-agnostic TypeScript simulation engine.

## Quick Start

```bash
npm install
npm run dev
```

Open the local Vite URL in your browser to start a 5-minute solo defense match.

### Verification Gates

```bash
npm run verify        # strict tsc, eslint boundary & purity rules, Vitest suites, Vite build
npm run test:browser  # real-Chrome CDP pixel-truth checks across DPR 1.0, 1.5, and 2.0
```

## Controls

- **Pan camera:** `W A S D` / Arrow keys, Middle-mouse drag, or `Shift` + Left-drag
- **Zoom:** Mouse wheel, trackpad pinch, or two-finger touch pinch
- **Select & place buildings (`1–8`):** Left-click or Left-drag continuous placement
  - `1` Wall · `2` Relay Pylon · `3` Ore Extractor (`+6/s` basic ore, `+10/s` rich ore)
  - `4` Pulse · `5` Gatling · `6` Mortar (AoE splash) · `7` Laser (armor-piercing) · `8` Arc (chain slow)
- **Erase buildings:** Right-click / Right-drag, `Alt` + Left-drag, or `X`
- **Pause / Play:** `Space`
- **Mute audio:** `M` or click **Mute** in the top bar (persisted in `localStorage`)
- **Toggle camera shake:** Click **Shake** in the top bar (auto-disabled under `prefers-reduced-motion`)
- **Center camera on Core:** `C`
- **Developer telemetry, sandbox spawners & rewind scrubber:** Press `` ` `` (Backquote) or click **Dev** to expand FPS/sim/hash metrics, **Step +1**, map presets (`80×80` Standard / `128×128` Large / `192×192` Stress), swarm spawners (`+1k`/`+5k`/`+10k`), and the timeline scrubber (**Branch Here** forks a new branch)
- **Victory / Defeat scorecard:** Hold the Core for `5:00` (`6,000` ticks) to win; review full run metrics (`Time Survived`, `Wave Reached`, `Core HP Left`, `Enemies Defeated`, `Peak Income/s`, `Buildings / Pylons Lost`, `Map Seed`) and jump back in via **Retry Same Seed**, **New Seed**, **Rewind 15s & Retry**, or **Continue Sandbox**

## Architecture

```text
src/
├── engine/
│   ├── sim/        # 100% pure deterministic core (Q10 fixed-point, PRNG, FNV-1a hashes,
│   │               # breachable octile flow fields, 0-GC spatial grid, floor-pinned timeline)
│   └── runtime/    # Web Worker runtime (local/remote 20 Hz clocks, initFromSnapshot catch-up,
│                   # remoteBranch, zero-copy exportState, 3-buffer ring, 100x rewind) & WorkerHost
├── game/
│   ├── audio/      # Zero-asset procedural Web Audio synth (SFX_CONFIG, SoundEngine with
│   │               # DynamicsCompressorNode headroom, voice priority cap, forward-tick gating)
│   ├── sim/        # Data-driven TILE_DEFS / PRESET_DEFS / BUILDING_DEFS / TURRET_DEFS /
│   │               # UNIT_DEFS / WAVE_PHASE_DEFS registries, pluggable canyon/open mapGen.ts,
│   │               # shared placement.ts oracle, codec.ts (100-byte LE config & LEB128/ZigZag
│   │               # varint command streams), SoA state, BFS Relay Pylon power, Snapshot v6
│   ├── render/     # PixiJS v8 renderer (3 pre-allocated ParticleContainers sharing 1 atlas,
│   │               # exhaustive TILE_THEMES / BUILDING_THEMES / FX_THEMES, pulsing portals,
│   │               # threat chevrons, hover ghosts + power-link previews, FX ring pool, shake)
│   └── worker.ts   # Thin Web Worker bootstrap
├── ui/
│   └── DevHud.ts   # Accessible build hotbar, directional wave forecast HUD, placement & relay
│                   # alert badges, Mute/Shake/Dev toggles, and 7-metric Victory/Defeat scorecard
└── main.ts         # App lifecycle, coalesceWorldDelta, audio unlock, RAF loop & HMR cleanup
```

### Core Guarantees

- **Strict module boundary:** `src/engine/` never imports `src/game/` or `pixi.js` (enforced by ESLint and automated tests).
- **Deterministic fixed-point simulation:** 20 Hz (`50 ms`) integer Q10 (`1,024` sub-units/tile) SoA buffers with no floating-point `Math.*`, wall-clock, or unordered collection iteration inside `step()`.
- **Zero-copy render bridge:** A 3-buffer Transferable `ArrayBuffer` ring (`24 bytes/unit`, packing `prevX, prevY, currX, currY, kindAndFlags, hp`) plus lightweight per-tick HUD telemetry and compact FX events avoids swap-remove ghosts and unnecessary canvas uploads.
- **Data-driven arena, combat juice & 5-minute match loop:** Tight `80×80` sculpted 4-lane canyon arena (`128×128` Large and `192×192` Stress presets also available), guaranteed starter ore plus outer Rich Ore pockets, cliff-to-cliff rough-terrain slow bands, BFS power propagation from Core through Relay Pylons with local capacitor drain buffers, shared pre-click placement/power-link previews and invalid-reason feedback, pulsing portal beacons with 15-second directional wave forecasts and flow-path threat chevrons, priority-budgeted combat FX (kill pops, breach sparks, Core-hit vignette, `"RELAY SEVERED!"` alerts, `trauma^2` camera shake), zero-asset procedural Web Audio synth SFX gated on live forward ticks, 5 specialized turret roles, 3 enemy archetypes (Swarmer, Armored Breaker, and Pylon-flanking Runner), portal-aware 6,000-tick waves (`0:30` Calm -> Scout -> Armored -> Two-Front Probe -> Climax), a 7-metric "One More Run" scorecard (`Retry Same Seed` / `New Seed` / `Rewind 15s & Retry` / `Continue Sandbox`), and exact `0->6000` Snapshot v6 round-trip parity.
- **Fast rewind, late-join floor pinning & compact wire codecs:** Periodic Snapshot v6 checkpoints (hashing `seed` plus all 25 `SwarmSimConfig` fields, zero-allocation header inspection, and atomic ID/HP pre-validation before state mutation) plus pinned `minReplayableTick` floor snapshots and bounded LEB128/ZigZag varint command streams (`< 20 KB` for 2,000 commands, with `rulesFlags` blocking debug commands in competitive configurations) enable 100x+ rewind seeking and single-pack remote catch-up without intermediate render-frame packs.

## Roadmap

- [x] **Milestone 1:** Offline deterministic core, breachable flow-field sandbox, Web Worker render bridge, PixiJS v8 renderer, HiDPI pixel-truth browser gate, and local rewind/branch scrubber
- [x] **Milestone 2:** 5-minute solo defense loop
  - [x] Building registry, split render bridge, BFS Relay Pylon power, capacitor drain, and Ore Extractor income
  - [x] Exhaustive turret & enemy registries (5 turrets, 3 enemy archetypes), 0-GC combat, Runner pylon flanking, and 3-container shared-atlas FX renderer
  - [x] 5-minute declarative wave director (6,000 ticks), accessible build hotbar, toggleable dev telemetry, victory/defeat flow, and `0->6000` full-match snapshot parity gate
  - [x] Pre-overhaul hardening: atomic snapshot pre-validation, seek-preview batch forking, O(1) snapshot count, property-based corpus tests, PixiJS v8 teardown & draw optimizations, WCAG/forced-colors HUD polish, and hardened CDP browser gate
  - [x] Sculpted `80×80` canyon arena, pluggable map layouts (`canyon`/`open`), exhaustive `TILE_DEFS` & `TILE_THEMES`, tiered ore (`+6/+10/s`), cliff-to-cliff rough-terrain slow, portal-aware spawning, and Snapshot v5 parity (Wave 2.2a)
  - [x] Shared placement oracle (`dist = 12` vs `13` parity), structural `portalPaths` deltas, pulsing portal beacons, flow-path threat chevrons, off-screen arrows, hover ghosts + live power-link previews, directional wave forecast HUD, and invalid-placement badge (Wave 2.2b)
  - [x] Priority-budgeted combat FX, ring-cursor FX pool, `trauma^2` camera shake, zero-asset procedural Web Audio synth (`M` mute + `Shake` toggles), and 7-metric "One More Run" scorecard (Wave 2.2c)
- [ ] **Milestone 3:** Cloudflare Workers + SQLite Durable Objects command-relay co-op multiplayer with clean hibernation and disconnect Safe-Spots
  - [x] Pre-relay hardening: Snapshot v6 (`25`-field config + seed hashing, 0-sim `inspectSnapshotHeader`, atomic Core/ID/zombie-HP pre-validation), 100-byte LE config & bounded LEB128/ZigZag varint command codecs (`< 20 KB` per 2,000 commands, competitive `rulesFlags`), pinned `minReplayableTick` floor snapshots, and `WorkerRuntime`/`WorkerHost` remote snapshot hydration & zero-copy `exportState` (Wave 3.0)
  - [ ] Hybrid active-metronome `RoomDO`, SQLite command ledger, WebSocket hibernation, headless rejoin catch-up, and truncate-on-rewind branching (Wave 3.1)
- [ ] **Milestone 4:** Compact binary replays, headless leaderboard verification, and archived versioned sim bundles
