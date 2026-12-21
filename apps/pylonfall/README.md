# Pylon Fall

Browser-native deterministic-lockstep **Co-op Swarm Defense** game (`apps/pylonfall`) built on **[`@terribleturtles/ironstep`](../../packages/engine/README.md)**.

## Quick Start

Play live at **https://pylonfall.terribleturtles.dev**, or run locally from the monorepo root (or inside `apps/pylonfall/`):

```bash
npm install
npm run dev
```

Open the local Vite URL in your browser to tune map setup (`Seed` — randomized on load or pinned via `?seed=<u32>`, **Randomize**, map size, and `Canyon` / `Open` layout) in the centered **Sector Ready** gate before starting a 5-minute solo defense match (click **Start Wave Timer** or press `Space`), or join a live lockstep co-op room via `?room=<room-code>` (add `&spectator=1` to watch read-only, or configure **Callsign**, **Team Size** `2–8`, and **Join Co-op** in **Menu**, which pre-fills a randomized `<word>-<4char>` room ID).

### Verification & Build Gates

```bash
npm run verify                   # build @terribleturtles/ironstep + strict tsc + eslint boundaries + Vitest unit/workerd + Vite build
npm run build:sim                # standalone pure headless dist/sim/v<semver>.js ES archive bundle (--freeze, --r2 [--dry-run|--local], --check-r2)
npm run build:sim:freeze:dry-run # zero-write preview of the write-once R2 sim archive freeze plan & SHA-256 digest
npm run build:sim:check-r2       # read-only SHA-256 integrity verification against live Cloudflare R2 (pylonfall-sim-archive)
npm run test:browser             # real-Chrome CDP pixel-truth checks across DPR 1.0/1.5/2.0, 1440p rail layout, 128x128/192x192 maps, multi-window co-op, and 844x390 @3x landscape mobile touch
npm run build:cf                 # Cloudflare cf 1.0 Worker + Static Assets + headless sim archive production bundle (deploy preview: npm run deploy:dry-run; live deploy: npm run deploy)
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

## App Architecture (`apps/pylonfall`)

All engine primitives are imported strictly by package subpath from `@terribleturtles/ironstep/{sim,spatial,protocol,runtime,net,cloudflare}` (`0` relative engine imports):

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
└── browser/              # Shared CDP harness (createRequire vite resolution) & 4 scenario modules
server/
├── index.ts          # Edge HTTP & WebSocket router (/sim/v<semver>.js, /api/rooms/:roomId/*, parked
│                     # /api/{challenges,leaderboards}/* behind ENABLE_LEADERBOARDS, /api/* 404 seal)
├── leaderboardDO.ts  # Per-challenge SQLite Durable Object competitive verifier & leaderboard rankings
├── quotaDO.ts        # Pylon Fall QuotaDO<Env> binding over @terribleturtles/ironstep/cloudflare
├── roomDO.ts         # Pylon Fall RoomDO + createPylonLockstepAdapter() over @terribleturtles/ironstep/cloudflare
├── roomHelpers.ts    # Pylon Fall command/bounds validators, preset config builder, and salted IP hashing
├── roomSchema.ts     # Pylon Fall SWARM_DIGEST_SLOT_LABELS wrapper over @terribleturtles/ironstep/cloudflare
└── simArchive.ts     # Immutable Workers Static Assets + R2 headless sim archive hosting & UTC challenges
src/
├── game/
│   ├── audio/        # Zero-asset procedural Web Audio synth (SFX_CONFIG, SoundEngine)
│   ├── net/          # Pylon Fall wire & overlay adapters (PYLON_PROTOCOL_CODEC, RoomClient, RoomOverlays)
│   ├── sim/          # Acyclic sim modules (SIM_VERSION = '0.4.0', SIM_TICK_HZ = 20, Snapshot v7, SWMR v1)
│   ├── render/       # PixiJS v8 renderer facade (camera, theme, canvasInput, proceduralBakers, overlays)
│   └── worker.ts     # Thin Web Worker bootstrap calling startSimWorker(createSwarmSim())
├── ui/               # External hud.css + DevHud facade delegating to 6 accessible HUD sub-modules
└── main.ts           # App composition root & lifecycle (mountApp(), Escape routing, RAF & HMR)
```
