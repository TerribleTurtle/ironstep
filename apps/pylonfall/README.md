# Pylon Fall

Browser-native deterministic-lockstep **Co-op Swarm Defense** game (`apps/pylonfall`) built on **[`@terribleturtles/ironstep`](../../packages/engine/README.md)**.

## Quick Start

Play live at **https://pylonfall.terribleturtles.dev**, or run locally from the monorepo root (or inside `apps/pylonfall/`):

```bash
npm install
npm run dev
```

Open the local Vite URL in your browser to tune map setup (`Seed`, randomized on load or pinned via `?seed=<u32>`, **Randomize**, map size, and `Canyon` / `Open` layout) in the centered **Sector Ready** card with zero network calls before starting a 5-minute solo defense match (click **Start Wave Timer** or press `Space`). Click **Invite Friends** right on that same card (or open a `?room=<room-code>` link; add `&spectator=1` to watch read-only, or use **Join Room...** / **Menu**) to switch it into a live co-op waiting room with synced Host settings, `2–8` squad sizing, `60 s` first-ready / `5 s` all-ready countdown, **Ready** toggles, and Host **Launch Now**.

### Verification & Build Gates

```bash
npm run verify                   # build @terribleturtles/ironstep + strict tsc + eslint boundaries + Vitest unit/workerd + Vite build
npm run build:sim                # standalone pure headless dist/sim/v<semver>.js ES archive bundle (--freeze, --r2 [--dry-run|--local], --check-r2)
npm run build:sim:freeze:dry-run # zero-write preview of the write-once R2 sim archive freeze plan & SHA-256 digest
npm run build:sim:freeze:r2      # write-once R2 sim archive freeze into pylonfall-sim-archive (requires Cloudflare R2 credentials)
npm run build:sim:check-r2       # read-only SHA-256 integrity verification against live Cloudflare R2 (pylonfall-sim-archive)
npm run test:browser -w apps/pylonfall # real-Chrome CDP pixel-truth checks across DPR 1.0/2.0, 1440p rail layout, 192x192 map, multi-window co-op (~150 ms jitter + 3-tab WebRTC P2P, 5P clamp & WS fallback), and 844x390 @3x landscape mobile touch
npm run build:cf                 # Cloudflare cf 1.0 Worker + Static Assets + headless sim archive production bundle (deploy preview: npm run deploy:dry-run; live deploy: npm run deploy)
npm run verify:live              # post-deploy HTTPS headers, CSP, CSRF, R2 sim archive & 0-.js.map smoke check (from monorepo root)
```

## Controls

- **Pan camera:** `W A S D` (always pans), Arrow keys (when canvas is not focused), Middle-mouse drag, `Shift` + Left-drag, or 1-finger touch drag in **Pan / Inspect** mode
- **Keyboard canvas reticle:** `Tab` to focus the arena canvas (`role="application"`), `Arrow` keys step the tile reticle without panning (suppressing stale pointer hover until real mouse motion and announcing inspected tiles via `aria-live="polite"`), `Enter` places the selected structure, and `Delete` / `Backspace` erases
- **Zoom & touch controls:** Mouse wheel, trackpad pinch, or two-finger touch pinch (backed by `@terribleturtles/ironstep/runtime` touch capture with `lostpointercapture` recovery, `10 px` tap-slop, and pinch-grace deferral so finger-1 never accidentally builds before pinch); on landscape phones (`<= 500 px` height), a compact single-row top rail, horizontally scrollable `44 px` Build Deck with touch cost/role spec cue, `16 px` coarse inputs against iOS focus zoom, scrollable `100dvh` dialogs, dismissible portrait rotate nudge, `visualViewport`/`orientationchange` refit, and solo background-tab (`visibilitychange`) auto-pause keep mobile play responsive
- **Select & place buildings (`1–8`):** Left-click or Left-drag continuous placement
  - `1` Wall · `2` Relay Pylon · `3` Ore Extractor (`+6/s` basic ore, `+10/s` rich ore)
  - `4` Pulse · `5` Gatling · `6` Mortar (AoE splash) · `7` Laser (armor-piercing) · `8` Arc (chain slow)
- **Erase buildings:** Right-click / Right-drag, `Alt` + Left-drag, or `X`
- **Inspect tiles & structures:** Hover any tile, ore vein, portal, building, or staged blueprint to view live integrity, power state (`6–9.6s` backup battery countdown when draining), incident or projected power-link spans (hidden when idle to keep the arena clutter-free), yield/stats, and existing range rings in the rail-docked inspector; hover or focus build-deck items for anchored spec cards (`INFRA`, `TURRETS`, `TOOLS`); press `Esc` with all panels closed to cancel active drags/reticle and disarm the build brush into neutral **Inspect Mode**
- **Field Guide & Map Legend:** `L` or click **Legend** for the non-overlapping 2-column guide (auto-pauses solo live matches while reading and restores focus on close; `Esc` closes overlays in order `<dialog> -> Popover -> Hotbar Card -> Legend -> Timeline -> Dev -> disarm brush`)
- **Shortcut reference:** Click **? Controls** on the build dock
- **Start / Pause / Play:** `Space` (starts the solo Ready Gate timer on a fresh map, or pauses/resumes live matches; **Retry Same Seed** restarts live immediately while **New Seed**, layout, and preset switches open in **READY**; clicking to build while solo **READY** or **PAUSED** stages visible blueprints with soft-reserved credits and `0%`-burn right-click undo that flush cleanly on start, resume, or **Step +1**)
- **Mute audio:** `M` or click **Mute** in the top bar (persisted in `localStorage`)
- **Game Menu & Co-op Controls:** Click **Menu** in the top rail for map presets (`80×80` Standard / `128×128` Large / `192×192` Stress), **Retry Seed** / **New Seed** (Host-only atomic room reset while in co-op), co-op room setup (**Callsign**, `2–8` **Team Size**, **Join as Spectator**, **Direct P2P (Low Ping)** opt-in toggle for `2–4P` rooms with peer-IP notice and automatic Relay clamp for `5–8P`/spectators, **Copy Invite Link**, **Join Co-op** / **Watch Co-op** / **Leave Co-op**), **Export Replay** / **Import Replay** (`.swmr`, including full tick-0 export for mid-match co-op late joiners), camera **Shake** toggle (auto-disabled under `prefers-reduced-motion`), and **Dev Tools**. While connected to co-op, the subrail shows the slot-colored player roster (with `P2P`/`RELAY` link chips) & watcher count, the state pill shows `"Paused by <Name>"`, paused builds sync across all peers as hover-inspectable blueprints (`"Planned by <Name>"`) with soft-reserved credits and `0%`-burn right-click undo, full-coverage P2P rooms route teammate cursors directly over WebRTC DataChannels (`0` WS quota) and preview early teammate placement ghosts ahead of canonical WS tick confirmation, and named rewind-vote (`Approve Rewind` / `Decline` / `Cancel Rewind`), Safe-Spot (`Rewind` / `Dismiss`), disconnect recovery, and desync **Export Bug Bundle** bars stay visible on the top rail even while the Menu is closed
- **Center camera on Core:** `C` (pans back onto the Core inside the HUD-safe arena while preserving your current zoom level)
- **Linear Timeline & Replays:** Click the top-right **Timeline · M:SS · Branch #N** pill to expand the player-facing linear rewind scrubber, pin local tick bookmarks (`+ Bookmark`) or click co-op Safe-Spot pins, **Branch Here** (all rewinds land paused so you can react), **Jump Live**, and **Export / Import `.swmr`** (importing auto-expands the Timeline)
- **Developer telemetry & sandbox spawners:** Press `` ` `` (Backquote) or open **Menu** -> **Dev Tools** to expand renderer backend/FPS/sim/tick/branch/units/walls/hash metrics, **Step +1**, and swarm spawners (`+1k`/`+5k`/`+10k`, disabled automatically in competitive co-op rooms)
- **Victory / Defeat scorecard:** Hold the Core for `5:00` (`6,000` ticks) to win; review full run metrics (`Time Survived`, `Wave Reached`, `Core HP Left`, `Enemies Defeated`, `Peak Income/s`, `Buildings / Pylons Lost`, `Map Seed`), grab paste-ready telemetry via one-click **Copy Run Summary** (with clipboard fallback), and jump back in via **Retry Same Seed**, **New Seed**, **Rewind 15s & Retry**, **Continue Sandbox**, or Host-only **Return to Lobby** in co-op

## App Architecture (`apps/pylonfall`)

All engine primitives are imported strictly by package subpath from `@terribleturtles/ironstep/{sim,spatial,protocol,runtime,net,cloudflare}` (6 of the 7 engine subpaths; `0` relative engine imports):

```text
cloudflare.config.ts  # cf 1.0 typed Worker (pylonfall.terribleturtles.dev) + SQLite RoomDO, LeaderboardDO
                      # & QuotaDO (selfWorkerRef) + R2 sim archive + SPA Assets + edge rate limiters
vite.config.ts        # Vite 8 Rolldown client/Worker build (@terribleturtles/source in dev, compiled dist/
                      # in build, entriesAware pixi split, hidden Worker / disabled client sourcemaps)
public/
├── robots.txt        # Crawler policy allowing / while disallowing /api/ & /sim/
└── _headers          # Static edge security & no-index headers (X-Robots-Tag, nosniff, DENY, PixiJS-safe CSP)
scripts/
├── build-sim-archive.mjs # Standalone single-chunk headless sim/v<semver>.js ES bundle builder + write-once
│                         # cf r2 objects freeze & SHA-256 verification bridge (createRequire cf resolution)
├── verify-browser.mjs    # Thin CLI entrypoint for zero-dep CDP real-Chrome pixel-truth, audio, a11y & heap checks
└── browser/              # App wrapper over root scripts/browser/{cdpHarness,pngPixels,pageHelpers}.mjs + theme predicates & 4 scenario modules (5 scenarios)
server/
├── index.ts          # Edge HTTP & WebSocket router (/sim/v<semver>.js, /api/{challenges,leaderboards}/* behind
│                     # ENABLE_LEADERBOARDS, delegating /api/rooms/* + edge headers/404 seal to /cloudflare roomEdgeRouter)
├── leaderboardDO.ts  # Per-challenge SQLite Durable Object competitive verifier & leaderboard rankings
├── quotaDO.ts        # Pylon Fall QuotaDO<Env> binding over @terribleturtles/ironstep/cloudflare
├── roomDO.ts         # Pylon Fall RoomDO + createPylonLockstepAdapter() over @terribleturtles/ironstep/cloudflare
├── roomHelpers.ts    # Pylon Fall command/bounds validators, preset config builder, and salted IP hashing
└── simArchive.ts     # Immutable Workers Static Assets + R2 headless sim archive hosting & UTC challenges
src/
├── game/
│   ├── audio/        # Zero-asset procedural Web Audio synth (sfxConfig.ts, SoundEngine over ProceduralSoundEngine)
│   ├── net/          # Pylon Fall wire & overlay adapters (protocol.ts, RoomClient with opt-in 2–4P P2P + 0-quota cursors, RoomOverlays with early peer ghosts, blueprintPlanner.ts)
│   ├── sim/          # Acyclic sim modules (SIM_VERSION = '0.4.0', SIM_TICK_HZ = 20, Snapshot v7, SWMR v1, runDeterminismCheck)
│   ├── render/       # PixiJS v8 renderer facade (camera, theme, canvasInput, CanvasInputController, proceduralBakers, overlays)
│   └── worker.ts     # Thin Web Worker bootstrap calling startSimWorker(createInspectableSwarmSim())
├── ui/               # External hud.css + DevHud facade delegating to 9 src/ui/*.ts modules (PreMatchStagingCard, BuildDeckDock, etc.)
└── main.ts           # App composition root & lifecycle (mountApp(), PresentationDriver, Escape routing & HMR)
```

### Core Guarantees

- **Strict seven-subpath workspace boundaries:** All production `apps/pylonfall/src/**` files forbid `server/`, `cloudflare:*`, `node:*`, `/cloudflare`, `/node`, internal `/room`, and relative paths into `packages/engine/`; `@terribleturtles/ironstep/sim` (including `ReplayCodec`) stays 100% pure and map-free, `/spatial`, `/protocol` (headless, zero browser/network globals), and `/runtime` depend only on `/sim`, `/net` depends only on `{/sim,/protocol}`, and internal `room` stays runtime-free (`{/sim,/protocol}`, `0` `cloudflare:*`/`node:*`); production `apps/pylonfall/server/**` forbids `pixi.js`, UI, renderer, audio, `src/main.ts`, `@terribleturtles/ironstep/{runtime,net}`, `src/game/worker.ts`, and browser-only `src/game/net/*`, while `@terribleturtles/ironstep/cloudflare` imports strictly `cloudflare:workers` + `{/sim,/protocol,internal /room}` with `0` ambient `Env` and `0` `setAlarm()`—enforced by ESLint and TypeScript AST boundary tests with non-empty file-match assertions.
- **Static no-index & edge security headers:** `index.html` emits `<meta name="robots" content="noindex, nofollow, noarchive" />`, `public/robots.txt` allows `/` while disallowing `/api/` and `/sim/`, and `public/_headers` applies `X-Robots-Tag`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `X-Frame-Options: DENY`, `Permissions-Policy`, and a PixiJS-safe `Content-Security-Policy` (`'unsafe-eval'` + `form-action 'self'`) to static assets.
- **Deterministic fixed-point simulation:** Configurable `20–60 Hz` engine cadence (`20 Hz` / `50 ms` for Pylon Fall) over integer Q10 (`1,024` sub-units/tile) SoA buffers and fixed-width 24-byte `StateDigest` hashes (`{ root, slots: [u32×5] }`) with no floating-point `Math.*`, wall-clock, or unordered collection iteration inside `step()`.
- **Zero-copy render bridge & read-only `query()` inspection:** A 3-buffer Transferable `ArrayBuffer` ring sized dynamically via `SimModule.getRenderBufferByteLength()` (`24 bytes/unit` packing `prevX, prevY, currX, currY, kindAndFlags, hp` for Pylon Fall, or explicit no-transfer mode at `0` bytes) plus lightweight per-tick HUD telemetry and compact FX events avoids swap-remove ghosts and unnecessary canvas uploads, while hover/keyboard tile inspection routes through async `WorkerHost.query()` against live worker state (`createInspectableSwarmSim()` in `inspect.ts`) without extra main-thread sim arrays or UI strings in `swarmSim.ts` / `dist/sim/v0.4.0.js`.
- **Data-driven arena, combat juice & 5-minute match loop:** Tight `80×80` sculpted 4-lane canyon arena (`128×128` Large and `192×192` Stress presets with expanded playable space and 100% Climax reachability) across 4 seed-selected Canyon archetypes, guaranteed starter ore inside tightened 5-tile Core reach plus defended inner-choke and outer high-risk Rich Ore pockets, cliff-to-cliff rough-terrain slow bands, BFS power propagation from Core through 12-tile Relay Pylons with 6–9.6s local capacitor drain buffers, shared pre-click placement/power-link previews and invalid-reason feedback, pulsing portal beacons with 15-second `playerCount`-scaled directional wave forecasts and flow-path threat chevrons, priority-budgeted combat FX, zero-asset procedural Web Audio synth SFX gated on live forward ticks, 5 specialized turret roles, 3 enemy archetypes (Swarmer, Armored Breaker, and Pylon-flanking Runner), portal-aware 6,000-tick waves with Q10 sub-linear co-op wave scaling (`1.0x` solo up to `2.25x` at 8P) and linear co-op economy scaling, a 7-metric "One More Run" scorecard, and exact `0->6000` Snapshot v7 round-trip parity.
- **Hibernation-safe SQLite Durable Object co-op relay & opt-in `2–4P` WebRTC P2P:** `LockstepRoomDO` (`@terribleturtles/ironstep/cloudflare`) and Pylon Fall's `RoomDO` (`GameLockstepAdapter`) lazy-initialize SQLite only on the first validated room write (`0` tables created on unopened/invalid probes via a read-only `sqlite_master` wake probe, stripping internal `[ROOM_*]` RPC tags at the Worker edge), authenticate WebSocket upgrades via `Sec-WebSocket-Protocol` and Web Crypto SHA-256 `timingSafeEqual` session tokens, enforce spectator vs. player role isolation, relay authenticated slot-unicast WebRTC signaling (`64 / 5 s` cap) across lobby and active/paused matches while keeping WS as canonical commit authority, drive `20–60 Hz` ticks with an in-memory drift-corrected metronome (`0` `setAlarm()` calls) that clears immediately on pause, empty room, desync, or match-end consensus for zero-idle-cost WebSocket Hibernation, sync shared paused blueprints with `0%`-burn cancel-on-undo, corroborate peer Snapshot v7 uploads, and gate new-room creation behind `QuotaDO` (`selfWorkerRef`, `40,000` billed requests/day split with Null Swarm, `20` new rooms/IP/day). When peers opt into **Direct P2P (Low Ping)** (`localStorage` `'pylonfall.net.p2p'` + `?p2p=1` override; auto-clamped to Relay in `5–8P` and spectator rooms), `RoomClient` routes teammate cursors over `RTC_P2P_CUSTOM` (`0` WS quota) whenever `hasFullP2pCoverage()` holds and feeds early `onPeerInputHint` placement previews into `RoomOverlays`, falling back cleanly to WS relay on mixed NAT or spectator join.
- **Compact `SWMR` binary replays, immutable headless sim archives & Daily/Weekly leaderboards:** Replays (`SIM_VERSION = '0.4.0'`) embed a SemVer-checked simulation version, 32-bit map seed, 100-byte `SwarmSimConfig` header, `branchId`, `finalTick`, `claimedRootHash`, and flattened `0..finalTick` varint command stream (`~10–25 KB` per match). Pure `@terribleturtles/ironstep/{sim,spatial}` + `src/game/sim/` modules bundle into standalone single-chunk `dist/sim/v<semver>.js` ES archives hosted with immutable caching and atomic write-once conditional `onlyIf` + `sha256` R2 freezing (`0` public client/archive `.js.map` files; `9` split `pixi~*.js` chunks), while per-challenge SQLite `LeaderboardDO` instances verify competitive runs headlessly.

## Roadmap

- [x] **Milestone 1:** Offline deterministic core, breachable flow-field sandbox, Web Worker render bridge, PixiJS v8 renderer, HiDPI pixel-truth browser gate, and local rewind/branch scrubber
- [x] **Milestone 2:** 5-minute solo defense loop (`80×80` sculpted canyon & open layouts, 5 turrets, 3 enemy archetypes, BFS Relay Pylon power & capacitor drain, directional wave telegraphing, placement oracle, priority-budgeted combat FX, trauma shake, zero-asset procedural Web Audio, and 7-metric scorecard)
- [x] **Milestone 3:** Cloudflare Workers + SQLite Durable Objects command-relay co-op multiplayer (`2–8` players, spectators, WebSocket hibernation, Snapshot v7 catch-up, paused blueprints, disconnect Safe-Spots, majority-vote rewinds, and Host room reset)
- [x] **Milestone 4:** Compact `SWMR` binary replays, standalone single-chunk `dist/sim/v<semver>.js` headless ES archive builder (`--freeze` + R2 write-once bridge), and deterministic `LeaderboardDO` competitive replay verifier
- [x] **Milestone 5:** Tactical HUD & mobile polish, Vite 8 Rolldown `pixi` code-splitting (`0` client `.js.map` leaks), live `v0.2.0`/`v0.3.0`/`v0.4.0` R2 archive freezes & CI-deployed `pylonfall.terribleturtles.dev` (`40,000`/day `QuotaDO` cap, `ENABLE_LEADERBOARDS=false`), edge security headers/CSP, and hibernating `QuotaDO` daily circuit breaker
- [x] **Engine Extraction (`@terribleturtles/ironstep`):**
  - [x] Genre-agnostic core (`E1`): optional `/spatial` (`FlowField`, `SpatialGrid`), map-free `BaseSimConfig`, `SimModule.getRenderBufferByteLength()` (`0`-byte no-transfer mode), 24-byte `StateDigest` with legacy R2 hash normalization, and drift-corrected `20–60 Hz` `tickHz`
  - [x] Reusable multiplayer core (`E2`): pure `/sim` `ReplayCodec` (`u16` config length prefix + fixed-100 B `SWMR` v1 compat), headless `/protocol` (Catchup v3), browser `/net` (`LockstepClient`, `TabTokenLease`, `TickJitterBuffer`), and zero-ambient-`Env` `/cloudflare` (`LockstepRoomDO`, `QuotaDO`, `GameLockstepAdapter`)
  - [x] Workspace monorepo packaging (`packages/engine` + `apps/pylonfall`): MIT-licensed `@terribleturtles/ironstep` (`"files": ["dist"]`, zero root `.` barrel, 7 ordered `"@terribleturtles/source"` subpaths incl. `/node` & runtime-free `LockstepRoomCore`, 4-target client/room/Cloudflare/Node tsconfigs, `0` relative engine imports, `createRequire` hoisted CLI resolution, and multi-app non-empty boundary glob assertions)
  - [x] Opt-in `2–4P` WebRTC P2P (`Lockstep + P2P`): remembered **Direct P2P (Low Ping)** toggle + peer-IP notice in Waiting Room and Menu, `P2P`/`RELAY` roster chips, auto-Relay clamp for `5–8P` and spectators, `0`-quota P2P cursors under full P2P coverage, early teammate placement ghosts in `RoomOverlays`, and 3-tab Host/Guest/Spectator Chromium WebRTC P2P + 5P clamp + `.swmr` + live WS fallback verification
