# Pylon Fall

Browser-native deterministic-lockstep **Co-op Swarm Defense** game built on a reusable, renderer-agnostic TypeScript simulation engine.

## Quick Start

Play live at **https://pylonfall.terribleturtles.dev**, or run locally:

```bash
npm install
npm run dev
```

Open the local Vite URL in your browser to tune map setup (`Seed` — randomized on load or pinned via `?seed=<u32>`, **Randomize**, map size, and `Canyon` / `Open` layout) in the centered **Sector Ready** gate before starting a 5-minute solo defense match (click **Start Wave Timer** or press `Space`), or join a live lockstep co-op room via `?room=<room-code>` (add `&spectator=1` to watch read-only, or configure **Callsign**, **Team Size** `2–8`, and **Join Co-op** in **Menu**, which pre-fills a randomized `<word>-<4char>` room ID).

### Verification & Build Gates

```bash
npm run verify                  # strict tsc (client + server), eslint boundary/purity rules, Vitest unit + workerd DO suites, Vite build (split pixi chunks, 0 public sourcemaps)
npm run build:sim               # standalone pure headless dist/sim/v<semver>.js ES archive bundle (--freeze, --r2 [--dry-run|--local], --check-r2)
npm run build:sim:freeze:dry-run # zero-write preview of the write-once R2 sim archive freeze plan & SHA-256 digest
npm run build:sim:check-r2      # read-only SHA-256 integrity verification against live Cloudflare R2 (pylonfall-sim-archive)
npm run test:browser            # real-Chrome CDP pixel-truth checks across DPR 1.0/1.5/2.0, 1440p rail layout, 128x128/192x192 maps, multi-window co-op, and 844x390 @3x landscape mobile touch
npm run build:cf                # Cloudflare cf 1.0 Worker + Static Assets + headless sim archive production bundle (deploy preview: npm run deploy:dry-run; live deploy: npm run deploy)
```

## Controls

- **Pan camera:** `W A S D` (always pans), Arrow keys (when canvas is not focused), Middle-mouse drag, `Shift` + Left-drag, or 1-finger touch drag in **Pan / Inspect** mode
- **Keyboard canvas reticle:** `Tab` to focus the arena canvas (`role="application"`), `Arrow` keys step the tile reticle without panning (suppressing stale pointer hover until real mouse motion and announcing inspected tiles via `aria-live="polite"`), `Enter` places the selected structure, and `Delete` / `Backspace` erases
- **Zoom & touch controls:** Mouse wheel, trackpad pinch, or two-finger touch pinch (with `10 px` tap-slop and pinch-grace deferral so finger-1 never accidentally builds before pinch); on landscape phones (`<= 500 px` height), a compact single-row top rail, horizontally scrollable `44 px` Build Deck with touch cost/role spec cue, scrollable `100dvh` dialogs, dismissible portrait rotate nudge, `visualViewport`/`orientationchange` refit, and solo background-tab (`visibilitychange`) auto-pause keep mobile play responsive
- **Select & place buildings (`1–8`):** Left-click or Left-drag continuous placement
  - `1` Wall · `2` Relay Pylon · `3` Ore Extractor (`+6/s` basic ore, `+10/s` rich ore)
  - `4` Pulse · `5` Gatling · `6` Mortar (AoE splash) · `7` Laser (armor-piercing) · `8` Arc (chain slow)
- **Erase buildings:** Right-click / Right-drag, `Alt` + Left-drag, or `X`
- **Inspect tiles & structures:** Hover any tile, ore vein, portal, building, or staged blueprint to view live integrity, power state (`6–9.6s` backup battery countdown when draining), incident or projected power-link spans (hidden when idle to keep the arena clutter-free), yield/stats, and existing range rings in the rail-docked inspector; hover or focus build-deck items for anchored spec cards (`INFRA`, `TURRETS`, `TOOLS`); press `Esc` with all panels closed to cancel active drags/reticle and disarm the build brush into neutral **Inspect Mode**
- **Field Guide & Map Legend:** `L` or click **Legend** for the non-overlapping 2-column guide (auto-pauses solo live matches while reading and restores focus on close; `Esc` closes overlays in order `<dialog> -> Popover -> Hotbar Card -> Legend -> Timeline -> Dev -> disarm brush`)
- **Shortcut reference:** Click **? Controls** on the build dock
- **Start / Pause / Play:** `Space` (starts the solo Ready Gate timer on a fresh map, or pauses/resumes live matches; **Retry Same Seed** restarts live immediately while **New Seed**, layout, and preset switches open in **READY**; clicking to build while solo **READY** or **PAUSED** stages visible blueprints with soft-reserved credits and `0%`-burn right-click undo that flush cleanly on start, resume, or **Step +1**)
- **Mute audio:** `M` or click **Mute** in the top bar (persisted in `localStorage`)
- **Game Menu & Co-op Controls:** Click **Menu** in the top rail for map presets (`80×80` Standard / `128×128` Large / `192×192` Stress), **Retry Seed** / **New Seed** (Host-only atomic room reset while in co-op), co-op room setup (**Callsign**, `2–8` **Team Size**, **Join as Spectator**, **Copy Invite Link**, **Join Co-op** / **Watch Co-op** / **Leave Co-op**), **Export Replay** / **Import Replay** (`.swmr`, including full tick-0 export for mid-match co-op late joiners), camera **Shake** toggle (auto-disabled under `prefers-reduced-motion`), and **Dev Tools**. While connected to co-op, the subrail shows the slot-colored player roster & watcher count, the state pill shows `"Paused by <Name>"`, paused builds sync across all peers as hover-inspectable blueprints (`"Planned by <Name>"`) with soft-reserved credits and `0%`-burn right-click undo, and named rewind-vote (`Approve Rewind` / `Decline` / `Cancel Rewind`), Safe-Spot (`Rewind` / `Dismiss`), disconnect recovery, and desync **Export Bug Bundle** bars stay visible on the top rail even while the Menu is closed
- **Center camera on Core:** `C` (pans back onto the Core inside the HUD-safe arena while preserving your current zoom level)
- **Linear Timeline & Replays:** Click the top-right **Timeline · M:SS · Branch #N** pill to expand the player-facing linear rewind scrubber, pin local tick bookmarks (`+ Bookmark`) or click co-op Safe-Spot pins, **Branch Here** (all rewinds land paused so you can react), **Jump Live**, and **Export / Import `.swmr`** (importing auto-expands the Timeline)
- **Developer telemetry & sandbox spawners:** Press `` ` `` (Backquote) or open **Menu** -> **Dev Tools** to expand renderer backend/FPS/sim/tick/branch/units/walls/hash metrics, **Step +1**, and swarm spawners (`+1k`/`+5k`/`+10k`, disabled automatically in competitive co-op rooms)
- **Victory / Defeat scorecard:** Hold the Core for `5:00` (`6,000` ticks) to win; review full run metrics (`Time Survived`, `Wave Reached`, `Core HP Left`, `Enemies Defeated`, `Peak Income/s`, `Buildings / Pylons Lost`, `Map Seed`) and jump back in via **Retry Same Seed**, **New Seed**, **Rewind 15s & Retry**, or **Continue Sandbox**

## Architecture

```text
cloudflare.config.ts  # cf 1.0 typed Worker (pylonfall.terribleturtles.dev) + SQLite RoomDO, LeaderboardDO
                      # & QuotaDO + R2 sim archive + SPA Assets + edge rate limiters (12/min join, 60/min API)
                      # + ENABLE_LEADERBOARDS parked gate + observability sampling (0.25 logs / 0.05 traces)
vite.config.ts        # Vite 8 Rolldown client/Worker build (entriesAware pixi split, hidden Worker / disabled
                      # public client sourcemaps, headless sim archive emit hook)
public/
├── robots.txt        # Crawler policy allowing / (so noindex meta/headers are read) while disallowing /api/ & /sim/
└── _headers          # Static edge security & no-index headers (X-Robots-Tag, nosniff, DENY framing, PixiJS-safe CSP)
scripts/
├── build-sim-archive.mjs # Standalone single-chunk headless sim/v<semver>.js ES bundle builder + write-once
│                         # cf r2 objects freeze & SHA-256 verification bridge (--freeze --r2 [--dry-run|--local], --check-r2)
├── verify-browser.mjs    # Thin CLI entrypoint for zero-dep CDP real-Chrome pixel-truth, audio, a11y & heap checks
│                         # (pins ?seed=1337 by default for reproducible canyon pixel verification)
└── browser/              # Shared CDP harness (cdpHarness.mjs, pageHelpers.mjs, pixels.mjs) & 4 scenario modules
                          # (desktopScenario, large1440pScenario, coopMultiTabScenario, mobileLandscapeScenario)
server/
├── engine/           # Genre-agnostic Cloudflare Workers lockstep & quota core (zero ambient Env, 0 setAlarm()):
│                     # LockstepRoomDO behind GameLockstepAdapter (mergePausedCommands? & handleCustomFrame?),
│                     # QuotaDO<TEnv>, roomSchema (lazy sqlite_master init + legacy room_desync migration), & roomHelpers
├── index.ts          # Edge HTTP & WebSocket router (/sim/v<semver>.js, /api/rooms/:roomId/*, parked
│                     # /api/{challenges,leaderboards}/* behind ENABLE_LEADERBOARDS, /api/* 404 seal,
│                     # Origin/CSRF/Content-Type guards, rate limits, QuotaDO new-room gate, RPC tag strip)
├── leaderboardDO.ts  # Per-challenge SQLite Durable Object competitive verifier & leaderboard rankings
├── quotaDO.ts        # Pylon Fall QuotaDO<Env> binding (80,000 billed requests/day, 20 new rooms/IP/day;
│                     # soft-rejects new rooms with 503 while letting active matches and reconnects finish)
├── roomDO.ts         # Pylon Fall RoomDO + per-instance createPylonLockstepAdapter() (paused 0%-burn
│                     # cancel-on-undo, presetId/mapLayoutId hostReset, 90 ms cursor relay, continueSandbox)
├── roomHelpers.ts    # Pylon Fall command/bounds validators, preset config builder, and salted IP hashing
├── roomSchema.ts     # Pylon Fall SWARM_DIGEST_SLOT_LABELS wrapper over server/engine/roomSchema.ts
└── simArchive.ts     # Immutable Workers Static Assets + R2 headless sim archive hosting (atomic conditional
                      # write-once freeze, shared HEAD+GET If-None-Match 304 responses, stream cleanup) & UTC challenges
src/
├── engine/
│   ├── sim/        # 100% pure map-free deterministic core (Q10 fixed-point, PRNG, 24-byte StateDigest FNV-1a
│   │               # hashes, BaseSimConfig with 20–60 Hz tickHz, floor-pinned timeline, and pure headless
│   │               # replayCodec.ts with default u16 config length prefix + fixed-length SWMR v1 compat)
│   ├── spatial/    # Optional pure deterministic FlowField (parameterized breachable octile Dijkstra)
│   │               # and 0-GC SpatialGrid (depends only on engine/sim)
│   ├── protocol/   # Headless binary WebSocket & Catchup v3 framing (u16 configByteLength prefix,
│   │               # tickHz-scaled 2s/10s/15s intervals, parameterized subprotocol/ping/magic/digest labels,
│   │               # tagged custom C2S/S2C extension opcodes; zero browser globals)
│   ├── net/        # Browser-only lockstep transport & sync (LockstepClient, browserSocket, parameterized
│   │               # BroadcastChannel TabTokenLease, drift-corrected 20–60 Hz TickJitterBuffer)
│   └── runtime/    # POD workerProtocol.ts wire contracts, Web Worker runtime (20–60 Hz drift-corrected
│                   # local/remote clocks, SimModule.getRenderBufferByteLength() with 0-byte no-transfer
│                   # mode, initFromSnapshot catch-up, remoteBranch, zero-copy exportState, 3-buffer ring,
│                   # 100x rewind) & WorkerHost, verified by a 60 Hz 2P non-TD fixture
├── game/
│   ├── audio/      # Zero-asset procedural Web Audio synth (SFX_CONFIG, SoundEngine with
│   │               # DynamicsCompressorNode headroom, voice priority cap, forward-tick gating)
│   ├── net/        # Pylon Fall wire & overlay adapters: protocol.ts explicit barrel over PYLON_PROTOCOL_CODEC
│   │               # (PFCB v3, continueSandbox/hostReset/cursor custom opcodes), headless overlayTypes.ts &
│   │               # blueprintPlanner.ts, and RoomClient delegating to LockstepClient + RoomOverlays
│   ├── sim/        # Acyclic sim modules: data-driven config.ts registries (SIM_TICK_HZ = 20, TILE/PRESET/
│   │               # MAP_LAYOUT/BUILDING/TURRET/UNIT/WAVE_PHASE_DEFS, COOP_WAVE_SCALE_Q10, COOP_ECONOMY_CONFIG),
│   │               # SoA state.ts (BFS Relay Pylon power, shared FX packing), 0-GC combat.ts, waves.ts,
│   │               # pluggable 4-archetype canyon/open mapGen.ts, placement.ts oracle & staged-blueprint
│   │               # power-network projector, snapshot.ts (Snapshot v7: embedded 100-byte LE config,
│   │               # payloadFlags, static/mutable sections), swarmSim.ts facade, codec.ts (100-byte LE config &
│   │               # SWMR_REPLAY_CODEC), replay.ts (headless runner with legacy R2 hash normalization,
│   │               # Daily/Weekly challenges & verifier), archiveEntry.ts, hudFormat.ts & inspect.ts
│   ├── render/     # PixiJS v8 renderer facade (pixiRenderer.ts) delegating to camera.ts (HUD-safe
│   │               # computeSafeFitCamera & zoom-preserving computeSafeCenterCamera), theme.ts
│   │               # (exhaustive TILE/BUILDING/FX/CURSOR themes), zero-Pixi canvasInput.ts (keyboard
│   │               # reticle & spectator/modal hotkey guards, 10 px touch tap-slop & 0-build
│   │               # pinch-grace reducer, 1-finger Inspect pan), proceduralBakers.ts (unified
│   │               # BUILDING_SHAPE_RECTS tile/ghost table, Canvas2D terrain/building/atlas & vector
│   │               # backdrop/Core-bar/hover-focused power-link bakers, shared drawDashedLine), fxOverlay.ts
│   │               # (ring-cursor FX pool, trauma^2 shake, Core-hit vignette), telegraphOverlay.ts
│   │               # (pulsing portals, opening North-lane preview, starter-ore rings, threat chevrons,
│   │               # off-screen arrows), and tacticalOverlay.ts (effectiveCredits hover previews,
│   │               # neutral inspect cursor, slot-outlined paused blueprint ghosts, teammate cursors,
│   │               # placement flashes), with inline 60fps SoA loop, 3 pre-allocated shared-atlas
│   │               # ParticleContainers, dynamic symmetric 80/128/192 texture resize, and ordered GPU teardown
│   └── worker.ts   # Thin Web Worker bootstrap
├── ui/
│   ├── hud.css     # Single external HUD stylesheet linked from index.html (strict desktop /
│   │               # 1440p / coarse-touch / short-landscape / forced-colors cascade)
│   ├── icons.ts    # Theme-synced geometric SVGs for buildings, tiles, enemies, and tools
│   ├── domUtils.ts # Shared DOM/metric/button/stat-cell helpers, focus/popover utilities,
│   │               # protocol.ts-backed rewind-vote/Safe-Spot sync & replay button state
│   ├── FieldGuideDrawer.ts   # Non-colliding 2-column Field Guide deriving terrain, enemy &
│   │                         # backup-battery stats live from config.ts
│   ├── HotbarSpecCard.ts     # Anchored hover/focus build-deck spec card tooltip
│   ├── MatchOverlayDialog.ts # Native <dialog> 7-metric Victory/Defeat scorecard & rewind retry
│   ├── PlayerMenuPopover.ts  # Live Player Menu popover (presets, MAP_LAYOUT_DEFS, randomized
│   │                         # <word>-<4char> Co-op room, invite link, replays, Shake & Dev drawer toggle)
│   ├── TimelinePanel.ts      # Expandable linear Timeline pill/panel (scrubber, bookmarks,
│   │                         # Safe-Spot pins, pause-on-rewind, .swmr export/import)
│   └── DevHud.ts   # Tactical HUD facade (promoted Credits/Wave/Core, playerCount-scaled wave
│                   # forecasts, soft-reserved plan credits, GRID Ready, T-10s urgency pulse,
│                   # live COMBAT / "Paused by <Name>" pill, centered Sector Ready setup card,
│                   # subrail co-op roster, named rewind & Safe-Spot bars, grouped Build Deck,
│                   # ? Controls popover, inline hover & aria-live tile/blueprint inspector,
│                   # collapsible Dev drawer, and portrait rotate nudge)
└── main.ts         # App composition root & lifecycle (cohesive mountApp() session/pause/cursor/
                    # download helpers, randomized non-zero u32 seeds with ?seed=/?room= overrides,
                    # init-failure cleanup, editable-input & single-pass Escape routing,
                    # visualViewport/orientationchange inset sync, solo visibilitychange auto-pause),
                    # solo paused blueprints, RoomClient & SWMR replay wiring, coalesceWorldDelta, RAF & HMR
```

### Core Guarantees

- **Four-way engine & app module boundaries:** All production `src/**` files forbid `server/` and `cloudflare:*`; `src/engine/` never imports `src/game/`, `src/ui/`, `src/main.ts`, or `pixi.js`; core `src/engine/sim/` (including `replayCodec.ts`) stays 100% pure and map-free, `src/engine/spatial/`, `src/engine/protocol/` (headless, zero browser/network globals), and `src/engine/runtime/` depend only on `src/engine/sim/`, and `src/engine/net/` depends only on `{sim,protocol}`; production `server/` forbids `pixi.js`, UI, renderer, audio, `src/main.ts`, `src/engine/{runtime,net}/`, `src/game/worker.ts`, and browser-only `src/game/net/*`, while `server/engine/` imports strictly `cloudflare:workers` + `src/engine/{sim,protocol}/` with `0` ambient `Env` and `0` `setAlarm()`—enforced by ESLint and TypeScript AST boundary tests.
- **Static no-index & edge security headers:** `index.html` emits `<meta name="robots" content="noindex, nofollow, noarchive" />`, `public/robots.txt` allows `/` while disallowing `/api/` and `/sim/`, and `public/_headers` applies `X-Robots-Tag`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `X-Frame-Options: DENY`, `Permissions-Policy`, and a PixiJS-safe `Content-Security-Policy` (`'unsafe-eval'` + `form-action 'self'`) to static assets.
- **Deterministic fixed-point simulation:** Configurable `20–60 Hz` engine cadence (`20 Hz` / `50 ms` for Pylon Fall) over integer Q10 (`1,024` sub-units/tile) SoA buffers and fixed-width 24-byte `StateDigest` hashes (`{ root, slots: [u32×5] }`) with no floating-point `Math.*`, wall-clock, or unordered collection iteration inside `step()`.
- **Zero-copy render bridge:** A 3-buffer Transferable `ArrayBuffer` ring sized dynamically via `SimModule.getRenderBufferByteLength()` (`24 bytes/unit` packing `prevX, prevY, currX, currY, kindAndFlags, hp` for Pylon Fall, or explicit no-transfer mode at `0` bytes) plus lightweight per-tick HUD telemetry and compact FX events avoids swap-remove ghosts and unnecessary canvas uploads.
- **Data-driven arena, combat juice & 5-minute match loop:** Tight `80×80` sculpted 4-lane canyon arena (`128×128` Large and `192×192` Stress presets with expanded playable space and 100% Climax reachability) across 4 seed-selected Canyon archetypes (`Asymmetric Cross + Cross-Connectors`, `Diagonal X-Canyon`, `Forked Twin-Choke`, and `Outer Ring-Road Atoll`), guaranteed starter ore inside tightened 5-tile Core reach plus 2 defended inner-choke and 1–2 outer high-risk Rich Ore pockets, cliff-to-cliff rough-terrain slow bands, BFS power propagation from Core through 12-tile Relay Pylons with 6–9.6s local capacitor drain buffers, shared pre-click placement/power-link previews and invalid-reason feedback, pulsing portal beacons with 15-second `playerCount`-scaled directional wave forecasts and flow-path threat chevrons, priority-budgeted combat FX (kill pops, breach sparks, Core-hit vignette, `"RELAY SEVERED!"` alerts, `trauma^2` camera shake), zero-asset procedural Web Audio synth SFX gated on live forward ticks, 5 specialized turret roles, 3 enemy archetypes (Swarmer, Armored Breaker, and Pylon-flanking Runner), portal-aware 6,000-tick waves (`0:30` Calm -> Scout -> Armored -> Two-Front Probe -> Climax) with pure Q10 sub-linear co-op wave scaling (`1.0x` solo identity up to `2.25x` at 8 players under the `8,192` unit cap) and linear co-op team economy scaling (`650 + 200*(P-1)` starting credits, `6 + 3*(P-1)` passive/s), a 7-metric "One More Run" scorecard, and exact `0->6000` Snapshot v7 round-trip parity.
- **Fast rewind, late-join floor pinning & compact wire codecs:** Periodic Snapshot v7 checkpoints (embedding the canonical 100-byte `SwarmSimConfig` block, reserved `payloadFlags`, separated static/mutable sections, `seed` plus 25-field config hashing, zero-allocation header inspection, and atomic ID/HP pre-validation before state mutation) plus pinned `minReplayableTick` floor snapshots and bounded LEB128/ZigZag varint command streams (`< 20 KB` for 2,000 commands, `<= 65,520 B` cumulative per-tick budget, strict map/building argument bounds, and `rulesFlags` blocking debug commands in competitive configurations) enable 100x+ rewind seeking and single-pack remote catch-up without intermediate render-frame packs.
- **Hibernation-safe SQLite Durable Object co-op relay:** `LockstepRoomDO` (`server/engine/`) and Pylon Fall's `RoomDO` (`GameLockstepAdapter`) lazy-initialize SQLite only on the first validated room write (`0` tables created on unopened/invalid probes via a read-only `sqlite_master` wake probe, isolating all `snapshots` and `room_desync` SQL I/O in `roomSchema.ts` and stripping internal `[ROOM_*]` RPC tags at the Worker edge). They authenticate WebSocket upgrades via `Sec-WebSocket-Protocol` and Web Crypto SHA-256 `timingSafeEqual` session tokens (short-circuiting uninitialized rooms before hashing and enforcing spectator vs. player role isolation plus an indexed, 64-row FIFO-capped spectator ledger), size rooms `2–8` with map layout & display names, reject read-only spectators across all mutating/telemetry WebSocket opcodes, and stage player commands on a copy-on-write buffer before mutating memory or SQLite. `LockstepRoomDO` drives `20–60 Hz` ticks (`20 Hz` / `50 ms` for Pylon Fall) with an in-memory drift-corrected metronome (`0` `setAlarm()` calls) that clears immediately on pause, empty room, desync, or match-end consensus for zero-idle-cost WebSocket Hibernation (persisting `paused_by_slot`, `display_name`, and active rewind proposals in SQLite while clearing socket attachments on supersede/close). `RoomDO` and `RoomClient` (`LockstepClient` + `RoomOverlays`) broadcast shared paused blueprints with `0%`-burn same-tile cancel-on-undo, throttle ephemeral teammate cursors across hover and pointer-leave, pin & deduplicate disconnect Safe-Spots, corroborate peer Snapshot v7 `rootHash` uploads via `(branchId, tick)`-tagged Worker hash checks (with automatic tick-0 replay fallback on mismatch), and execute `transactionSync` tick closes, majority-vote rewinds, and Host-only room resets paired with epoch-guarded client reconnects and a `tickHz`-aware 2-tick jitter buffer.
- **Compact `SWMR` binary replays, immutable headless sim archives & Daily/Weekly leaderboards:** Replays embed a SemVer-checked simulation version, 32-bit map seed, full 100-byte `SwarmSimConfig` header, `branchId`, `finalTick`, `claimedRootHash`, and flattened `0..finalTick` varint command stream (`~10–25 KB` per match). Pure `src/engine/sim/` + `src/game/sim/` modules bundle into standalone single-chunk `dist/sim/v<semver>.js` ES archives hosted with immutable caching (`If-None-Match` `304`, unconsumed stream cleanup, and atomic write-once conditional `onlyIf` + `sha256` R2 freezing backed by the local `cf r2 objects` `--dry-run` / `--check-r2` freeze bridge; strictly isolated from main-thread UI and renderers), client builds split `pixi.js` via Vite 8 Rolldown with lazy renderer backends and zero publicly uploaded client sourcemaps (keeping `'hidden'` sourcemaps on the private Worker bundle only), and per-challenge SQLite `LeaderboardDO` instances enforce `createCompetitiveConfig()` (`rulesFlags === 0`), reject tampered tuning scalars or debug commands, verify `0..finalTick` `rootHash` and score headlessly, archive winning `.swmr` runs in R2 under content-addressed keys, and rank best scores atomically.

## Roadmap

- [x] **Milestone 1:** Offline deterministic core, breachable flow-field sandbox, Web Worker render bridge, PixiJS v8 renderer, HiDPI pixel-truth browser gate, and local rewind/branch scrubber
- [x] **Milestone 2:** 5-minute solo defense loop
  - [x] Building registry, split render bridge, BFS Relay Pylon power, capacitor drain, and Ore Extractor income
  - [x] Exhaustive turret & enemy registries (5 turrets, 3 enemy archetypes), 0-GC combat, Runner pylon flanking, and 3-container shared-atlas FX renderer
  - [x] 5-minute declarative wave director (6,000 ticks), accessible build hotbar, toggleable dev telemetry, victory/defeat flow, and `0->6000` full-match snapshot parity gate
  - [x] Pre-overhaul hardening: atomic snapshot pre-validation, seek-preview batch forking, O(1) snapshot count, property-based corpus tests, PixiJS v8 teardown & draw optimizations, WCAG/forced-colors HUD polish, and hardened CDP browser gate
  - [x] Sculpted `80×80` canyon arena, pluggable map layouts (`canyon`/`open`), exhaustive `TILE_DEFS` & `TILE_THEMES`, tiered starter & Rich Ore veins, cliff-to-cliff rough-terrain slow, portal-aware spawning, and Snapshot v5 parity (Wave 2.2a)
  - [x] Shared placement oracle (`dist = 12` vs `13` parity), structural `portalPaths` deltas, pulsing portal beacons, flow-path threat chevrons, off-screen arrows, hover ghosts + live power-link previews, directional wave forecast HUD, and invalid-placement badge (Wave 2.2b)
  - [x] Priority-budgeted combat FX, ring-cursor FX pool, `trauma^2` camera shake, zero-asset procedural Web Audio synth (`M` mute + `Shake` toggles), and 7-metric "One More Run" scorecard (Wave 2.2c)
- [x] **Milestone 3:** Cloudflare Workers + SQLite Durable Objects command-relay co-op multiplayer with clean hibernation and disconnect Safe-Spots
  - [x] Pre-relay hardening: Snapshot v6 (`25`-field config + seed hashing, 0-sim `inspectSnapshotHeader`, atomic Core/ID/zombie-HP pre-validation), 100-byte LE config & bounded LEB128/ZigZag varint command codecs (`< 20 KB` per 2,000 commands, competitive `rulesFlags`), pinned `minReplayableTick` floor snapshots, and `WorkerRuntime`/`WorkerHost` remote snapshot hydration & zero-copy `exportState` (Wave 3.0)
  - [x] Quantitative multi-archetype Monte Carlo balance tuning (`78.1%` combined-arms target on `80×80` & `128×128`, powered-only pylon flow targeting, and `32/32` Climax Core reachability invariants) (Wave 3.0b)
  - [x] Hybrid active-metronome `RoomDO`, SQLite command ledger, WebSocket hibernation, peer-corroborated headless rejoin catch-up, pending blueprint ghosts, and `transactionSync` truncate-on-rewind branching (Wave 3.1)
- [x] **Milestone 4:** Compact binary replays, headless leaderboard verification, and archived versioned sim bundles
  - [x] `SWMR` binary replay export/import (`exportState` + Dev Drawer timeline controls), standalone single-chunk `dist/sim/v<semver>.js` headless ES archive builder (`--freeze` + Workers Static Assets & R2 immutable hosting), and deterministic Daily/Weekly `LeaderboardDO` competitive replay verifier (Wave 4.1)
- [x] **Milestone 5:** Tactical presentation, playtest polish, co-op ergonomics & production deploy
  - [x] HUD-safe arena framing (`computeSafeFitCamera` + live chrome insets), static basalt backdrop, edge-only cliff bevels, world-scaled canvas Core HP rim bar, Wave 1 starter-ore rings, hover tile/building inspector, Field Guide, `? Controls` popover, and click-gated `"Tile Occupied"` feedback
  - [x] Tactical top rail (promoted `CREDITS`/`WAVE`/`CORE`, `GRID Ready`), fluid `clamp()` scale (`>=12px`), live Player `Menu` popover with always-visible co-op alerts, grouped `INFRA`/`TURRETS`/`TOOLS` Build Deck with Selected Blueprint Spec Strip, and `44px` coarse touch targets
  - [x] Solo Pre-Match Ready Gate (`Sector Ready` at tick `0`, `Start Wave Timer`, `Retry Same Seed` live vs. `New Seed` ready), render-only North Portal opening-lane preview, `T-10s` urgency ramp & live `COMBAT` status pill, non-colliding 2-column Field Guide with solo auto-pause & focus restore, and neutral `'inspect'` brush disarm (`Esc`)
  - [x] Keyboard canvas reticle (`<canvas tabIndex="0">`, `Arrow` stepping, `WASD` pan suppression, `Enter`/`Delete`/`Backspace`, `aria-live="polite"` inspection) and Web Interface Guidelines polish (ARIA affordability on build buttons, `Intl.NumberFormat` counters with raw `Seed`, `<meta name="theme-color">`, `overscroll-behavior`, `translate="no"`, curly quotes, forced-colors power dots, and zero-reflow Web Animations pulse)
  - [x] Duplicate-tab `BroadcastChannel` session isolation, co-op disconnect recovery, uncropped `128×128`/`192×192` map rendering, zoom-preserving `Center (C)`, 1440p HUD & `1680px` rail alignment, centered Ready-Up setup (`Seed`/`Randomize`/Size/`Canyon`–`Open`), promoted linear Timeline pill with bookmarks & pause-on-rewind, anchored hotbar spec cards, and late-joiner tick-0 `.swmr` export
  - [x] Co-op room sizing (`2–8`), read-only spectators (`?spectator=1`), atomic Host room reset, rewind/Safe-Spot hardening (named vote/cancel/dismiss bars, hibernation persistence, exact-tick cleanup), shared paused blueprints with `0%`-burn undo & `"Planned by <Name>"` hover inspection, ephemeral teammate cursors, placement flashes, and slot-colored player roster (Wave 5.2c)
  - [x] Co-op relay & lockstep hardening: atomic `65,520 B` cumulative command budget & map/building ingress bounds, `transactionSync` tick closes, `ws.serializeAttachment(null)` supersede/close hygiene, indexed/capped `room_spectators` & all-opcode spectator guards, `(branchId, tick)`-tagged Worker hash verification, and epoch-safe client reconnects (Wave 5.2c.1a)
  - [x] UI, input & browser-gate polish: spectator & open `<dialog>` canvas hotkey guards, solo `READY`/`PAUSED` blueprints with `0%`-burn cancel & config-aware `effectiveCredits` previews, `Escape` propagation isolation, `mountApp()` init-failure cleanup, safe pointer capture & replay-import error handling, and hardened CDP assertions (Wave 5.2c.1b)
  - [x] Deterministic co-op team wave scaling (`1..8` Q10 sub-linear table, `1.0x` solo identity, `<= 2.25x` 8P cap shared by `stepWaveDirector` & HUD forecasts, archived `v0.2.0` parity) and closed import-boundary guards (`src/engine/`, `src/game/sim/`, headless `server/`, and dynamic `import()` scanning) (Wave 5.2d)
  - [x] Landscape mobile compact HUD (`max-height: 500px`), coarse `pan-x` 44 px Build Deck with touch spec cue & `Pan / Inspect` toggle, `100dvh` scrollable dialogs, dismissible portrait rotate nudge, `10 px` tap-slop & 0-build pinch-grace deferral, 1-finger Inspect pan & touch-pinned inspection, `visualViewport`/`orientationchange` refit, solo `visibilitychange` auto-pause, and `844×390` `@3x` mobile browser gate (Wave 5.2m)
  - [x] Local bundle split & deploy config prep: Vite 8 Rolldown entry-aware `pixi` chunk splitting (`index` `373.01 kB`, lazy `WebGPU`/`WebGL`/`Canvas` renderers, `0` chunk warnings), private `'hidden'` Worker sourcemaps (`0` public client `.js.map` assets), tuned Cloudflare observability sampling (`0.25` logs / `0.05` traces), atomic conditional R2 freeze + `If-None-Match` `304` hosting, and local write-once `cf r2 objects` freeze bridge with `--dry-run` / `--check-r2` (Wave 5.2e.1)
  - [x] Live `v0.2.0` R2 archive freeze (`pylonfall-sim-archive/sim/v0.2.0.js`, `sha256=0e8ed6113e3b`), `pylonfall.terribleturtles.dev` custom domain attachment & production Cloudflare deploy (Wave 5.2e.2)
  - [x] Gameplay rebalance, co-op economy scaling, 4 seed-selected Canyon archetypes, expanded `128×128`/`192×192` playable arenas with 100% Climax reachability, anchored defended + outer Rich Ore pockets, and randomized default seeds & co-op room IDs (`?seed=`/`?room=` preserved) (Wave G1)
  - [x] Live `v0.3.0` R2 archive freeze (`pylonfall-sim-archive/sim/v0.3.0.js`, `sha256=07096e84d14d`) & production Cloudflare deploy (`pylonfall.terribleturtles.dev`)
  - [x] Edge security & free-tier quota hardening: static no-index/CSP `_headers` & `robots.txt`, parked `/api/{challenges,leaderboards}/*` gate (`ENABLE_LEADERBOARDS: false`), `/api/*` `404` seal, Worker `Origin`/CSRF/`Content-Type` guards, per-IP rate limits (`12/min` join, `60/min` API), and hibernating SQLite `QuotaDO` daily circuit breaker (`80,000` billed requests/day, `20` new rooms/IP/day)
  - [x] Genre-agnostic engine core (`E1`): optional `src/engine/spatial/` (`FlowField`, `SpatialGrid`), map-free `BaseSimConfig`, `SimModule.getRenderBufferByteLength()` (`0`-byte no-transfer mode), 24-byte `StateDigest` with legacy R2 bundle hash normalization, drift-corrected `20–60 Hz` `tickHz` across `WorkerRuntime`/`WorkerHost`/`TickJitterBuffer`/`RoomClient`/`RoomDO`, and a `60 Hz` 2P non-TD lockstep test fixture
  - [x] Hover-focused power-link overlays & staged-blueprint BFS power projection (`projectPowerNetworkWithBlueprints`, clutter-free idle arena, chained ghost relay & queued removal placement previews)
  - [x] Reusable multiplayer engine core (`E2`): pure headless `src/engine/sim/replayCodec.ts` (`u16` config length prefix + fixed-100 B `SWMR` v1 compat), headless `src/engine/protocol/` (Catchup v3 `u16 configByteLength`, `tickHz`-scaled intervals, parameterized subprotocol/ping/magic/digest labels & custom opcode hooks), browser-only `src/engine/net/` (`LockstepClient`, `TabTokenLease`, `TickJitterBuffer`), zero-ambient-`Env` `server/engine/` (`LockstepRoomDO`, `QuotaDO`, `GameLockstepAdapter`, legacy `room_desync` auto-migration), and AST-enforced 4-way boundaries
