# Null Swarm

Browser-native `30 Hz` deterministic rollback-capable **1–4P Co-op Cyber Bullet-Heaven Survivor** (`apps/nullswarm`) built strictly on **[`@terribleturtles/ironstep`](../../packages/engine/README.md)**.

## Quick Start

Play live at **https://nullswarm.terribleturtles.dev** (deployed via `.github/workflows/ci-deploy.yml`), or run locally from the monorepo root (or inside `apps/nullswarm/`):

```bash
npm install
npm run dev -w apps/nullswarm
```

Open the local Vite URL in your browser to pick a deployment sector and seed in the unified **Stage Picker** (zero network calls in solo) and click **Deploy Run** for an instant `1P` `30 Hz` run, or click **Invite Friends** (or open a `?room=<room-code>` invite link / **Co-op Relay**) to switch that same dialog into a live `2–4` player co-op waiting room with synced Host stage/seed/squad-size controls, `60 s`/`5 s` Ready countdown, and Host **Deploy Now**.

### Verification & Build Gates

```bash
npm run verify                                                     # full monorepo verify (engine + Null Swarm + Lab + Tidebreak)
npm run test:browser -w apps/nullswarm                             # real-Chrome WebGPU CDP gate (DPR 1.0/2.0, audio, 2P co-op stage sync, ~150 ms jitter & WebRTC P2P + WS fallback, landscape + portrait touch)
npx vitest run --config vitest.unit.config.ts apps/nullswarm       # Null Swarm 30 Hz sim, neon atlas/FX, 14-voice audio, touch HUD & 40-min soak
npx vitest run --config apps/nullswarm/vitest.workers.config.ts    # isolated Cloudflare workerd RoomDO (30 Hz) & QuotaDO (80k) tests
npm run build:cf -w apps/nullswarm                                 # Cloudflare cf 1.0 Worker + Static Assets production bundle
npm run deploy:dry-run -w apps/nullswarm                           # zero-mutation Cloudflare deploy preview verifying bindings & 80k cap
npm run verify:live                                                # post-deploy HTTPS headers, CSP, CSRF & 0-.js.map smoke check (monorepo root)
```

## Controls

- **Move:** `W A S D` or Arrow keys (4-directional held bitmask normalized to Q10 `1024` cardinal / `724` diagonal)
- **Cyber Dash:** `Shift` (cooldown-gated burst with dash invulnerability frames)
- **Cyber-Mod Draft:** `1` / `2` / `3` or click a card (classic instant local pause `<dialog>` in `1P` solo; non-blocking `1`/`2`/`3` HUD draft strip with `0` combat freezes and banked levels in `2–4P` co-op)
- **Smart System Rollback / Continue Endless:** `R` or click **System Reboot [R]** (consumes `1` authoritative reboot charge to restore arena positions, HP, enemy swarm, and wave/boss clock back to a `-4..8 s` rolling or pre-surge/pre-boss checkpoint with `1.5 s` Reboot Shield + radial EMP knockback while **keeping earned Team XP, Team Level, cyber weapons/passives, and draft history**; on Climax Victory, continues into `Int32`-safe Endless mode)
- **Pause / Mute / Shake:** `Space` pauses/resumes, `M` toggles persistent zero-asset Web Audio synth mute (`aria-pressed`), and **Shake** toggles trauma-squared camera shake (auto-disabled under `prefers-reduced-motion: reduce`)
- **Mobile Touch (Landscape `844×390` & Portrait `390×844` `@3x`):** Floating leash-follow 8-way virtual stick (`@terribleturtles/ironstep/runtime` + `InputDeltaTracker` delta-only bits) + bottom-right **DASH** & **REBOOT** tactile buttons (`>= 44 px` hit targets, DPR-2 canvas clamp, first-class portrait play with no rotate nudge, 3-column landscape draft cards, `16 px` coarse inputs, and scrollable `100dvh` dialogs)
- **Co-op Waiting Room, Rollback Netcode, Opt-In P2P & `.nswm` Cyber Scorecard:** Click **Invite Friends** on the Stage Picker (or open **Co-op Relay** in the Pause Menu) to enter the unified pre-match waiting room where Host switches stage layout (`Horizontal Corridor`, `Vertical Shaft`, `Open Field`, or `Random`), seed, and squad size (`2–4P`) live across all peers, players toggle **Ready** (`60 s` first-ready / `5 s` all-ready countdown), and Host can **Deploy Now** or trigger a **Return to Lobby** rematch from the post-match scorecard. Both the Waiting Room and Pause Menu include an opt-in **Direct P2P (Low Ping)** toggle (off by default, remembered in `localStorage` `'nullswarm.net.p2p'` with `?p2p=1`/`?p2p=0` override and a peer-IP privacy notice; spectators stay clamped to `RELAY`) that establishes unordered `2–4P` WebRTC DataChannels sending redundant `K`-tick peer input hints directly into `RollbackDriver` while showing live `P2P`/`P2P · MIX`/`RELAY` status on the HUD badge and falling back automatically per link to WS relay. Active co-op matches run `30 Hz` opt-in rollback netcode (`RollbackDriver` with adaptive auto-delay, speculative vs. confirmed audio/FX gating, and server-authoritative **Lag-Shield** protection with a `30 s` per-slot cooldown on peer stalls/disconnects), plus one-click HUD desync bug bundle export. Click **Scorecard / `.nswm`** (or finish a run) to view 8 telemetry metrics, copy paste-ready stats with **Copy Run Summary** (with clipboard fallback), retry the same seed or start a new seed in solo, export a compact tick-0 `.nswm` replay, or import and headlessly verify any `.nswm` binary bit-identically across Smart System Rollbacks and Lag-Shield events.

## App Architecture (`apps/nullswarm`)

All engine primitives are imported strictly by package subpath from `@terribleturtles/ironstep/{sim,spatial,protocol,runtime,net,cloudflare}` (6 of the 7 engine subpaths; `0` relative engine imports):

```text
cloudflare.config.ts     # cf 1.0 Worker (nullswarm.terribleturtles.dev) + selfWorkerRef SQLite RoomDO & QuotaDO (80,000/day)
                         # + edge rate limiters (namespaces '2001'/'2002') + SPA Assets
vite.config.ts           # Vite 8 Rolldown client/Worker build (@terribleturtles/source in dev, entriesAware pixi split, 0 client .js.map)
vitest.workers.config.ts # Isolated @cloudflare/vitest-plugin workerd project (workers:nullswarm) wired into root vitest.config.ts
public/
├── robots.txt           # Crawler policy allowing / while disallowing /api/
└── _headers             # Static edge security & no-index headers (X-Robots-Tag, nosniff, DENY, PixiJS-safe CSP)
scripts/
├── verify-browser.mjs   # Thin CLI entrypoint for real-Chrome WebGPU CDP gate (DPR 1.0/2.0, audio peak probe, .nswm roundtrip, 2P co-op stage sync, ~150 ms jitter & WebRTC P2P + WS fallback, landscape + portrait touch)
└── browser/             # Thin wrappers & scenarios/{desktopScenario,coopMultiTabScenario,mobileScenario}.mjs over root scripts/browser/
server/
├── index.ts             # Edge HTTP & WebSocket router (/api/health, /api/rooms/* via /cloudflare roomEdgeRouter, /api/* 404 seal)
├── quotaDO.ts           # Null Swarm QuotaDO<Env> binding over @terribleturtles/ironstep/cloudflare
└── roomDO.ts            # Null Swarm RoomDO + createNullSwarmLockstepAdapter() (30 Hz, peerLinkPolicy: 'custom' Lag-Shield, salted 'nullswarm-ip:', 0 setAlarm())
src/
├── game/
│   ├── audio/           # Zero-asset 14-voice procedural Web Audio cyber synth (sfxConfig.ts, soundEngine.ts over ProceduralSoundEngine, confirmed-tick gating)
│   ├── net/             # Headless NULLSWARM_PROTOCOL_CODEC (nullswarm.v1, NSCB catch-up) & NullSwarmRoomClient facade (rollback, opt-in P2P + WS fallback, exportDesyncBugBundle)
│   ├── sim/             # Pure 30 Hz Q10 NullSwarmSim (sim v0.2.0; entities/progression/weapons/enemies.ts), 6 weapons & 4 enemies + Kernel Warden boss,
│   │                    # isolated deriveSeed draft (draft.ts), 1 B codec + CMD_LAG_SHIELD, .nswm ReplayCodec, Snapshot v4 (NSS4, serializeInto/deserializeInPlace) & cold-chunk cached SystemRestoreRing
│   ├── render/          # PixiJS v8 WebGPU/WebGL2 renderer (pixiRenderer.ts, stageGeometryPass.ts, entityRenderPass.ts, 12-slot neon atlas, VisualErrorSmoother,
│   │                    # minimal dynamicProperties ParticleContainer pools, priority-budgeted FX ring, trauma^2 shake, danger vignette & System Rollback scanline wave)
│   └── worker.ts        # Thin Web Worker bootstrap calling startSimWorker(createNullSwarmSim())
├── ui/                  # Semantic HTML/CSS HUD (hud.css, Hud.ts, CrateRevealView.ts, DraftOverlayView.ts, StageLobbyDialog.ts, PauseSettingsDialog.ts, p2pControl.ts, TouchControls.ts, MatchScorecardDialog.ts, hudHelpers.ts)
├── inputController.ts   # Keyboard, pointer, and touch input controller over InputDeltaTracker
├── sessionController.ts # Solo/co-op lifecycle, room sync, and scorecard coordinator
└── main.ts              # Thin composition root (mountApp(), PresentationDriver, audio unlock, visibilitychange auto-pause & HMR teardown)
```

## Core Guarantees

- **30 Hz Q10 Fixed-Point & `1 B` Input-Delta Wire Codec:** Unrounded `30 Hz` (`33.333... ms`) cadence over a `64×64` Q10 arena (`0..65535`) with `SpatialGrid` targeting/separation, generational `(slot, gen)` `u32` enemy handles for homing *Nano Seekers*, `Int32`-clamped (`<= 1,000,000,000`) endless stat scaling, and `InputDeltaTracker` emitting `1`-byte `u8` commands only on direction changes or one-shot edges.
- **6 Cyber Weapons, 4 Enemies + *Kernel Warden* & Isolated `deriveSeed` Drafts:** Data-driven arsenal (*Pulse Shard*, *Arc Conduit* chain slow, *Orbiting Blades* `SIN/COS_LUT_Q10`, *Null Beam* piercing rail, *Logic Bomb* AoE mine, *Nano Seeker* homing missile), 4 surge-unlocked enemy archetypes (*Null Mite*, *Firewall Hulk*, *Glitch Dasher*, *Leech Drone*) + climax/endless *Kernel Warden* boss (radial telegraph slam + bonus `rebootCharge` drop), Q10 magnet shards, isolated `deriveSeed` upgrade substreams, and Snapshot v4 (`NSS4`).
- **Cheat-Proof Smart System Rollback & Cold-Chunk Cache:** Authoritative `0`-GC `SystemRestoreRing` (`3` rolling `4 s` ping-pong slots + `1` pre-surge/pre-boss pin, `90,336 B < 96 KB` static typed arrays with per-slot cold-chunk byte caches for fast `serializeInto` / `deserializeInPlace` rollback frames) triggered via `bit 7` (`ACTION_SYSTEM_REBOOT`) guarantees `100%` bit-identical tick-0 `.nswm` replay verification while preserving XP, levels, weapons/passives, and draft history (`ENEMY_FLAG_REVERTED` blocks XP, loot, and boss-charge re-farming).
- **Zero-Leak Packaging & Isolated Free-Tier Quota:** Client builds emit `9` split `pixi~*.js` chunks with `0` `.js.map` files, while `QuotaDO` caps daily billed requests at `80,000`/day (full single-app free-tier budget `<= 100k` account ceiling) with `0` `setAlarm()` calls.

## Roadmap

- [x] **Core Slice:** `40k/40k` `QuotaDO` split, `apps/nullswarm` scaffold, `30 Hz` `1–4P` Q10 core sim (*Pulse Shard* + *Null Mite*), `< 96 KB` `SystemRestoreRing` Smart System Rollback, Snapshot v1 + `.nswm` replay codec, `RoomDO` Worker, and minimal playable PixiJS v8 HUD
- [x] **Cyber Arsenal, Threat Roster & Co-op Draft:** `6` cyber weapons (incl. generational-handle *Nano Seeker*), `4` enemy archetypes + *Kernel Warden* climax/endless boss, Q10 magnet data shards, shared Team XP + isolated `deriveSeed` upgrade draft (`1P` instant pause `<dialog>` / `2–4P` non-blocking `1`/`2`/`3` HUD strip), Snapshot v2 (`NSS2`), and headless endless `Int32` soak tests
- [x] **Neon Polish, Procedural Audio & Chrome CDP Gate:** 12-slot procedural cyber-neon sprite atlas & `ParticleContainer` pools (`dynamicProperties: { position: true }`, DPR-2 clamp, `releaseGlobalResources: true`), System Rollback scanline/EMP FX, trauma-squared camera shake, priority-budgeted FX ring, `14`-voice zero-asset procedural Web Audio cyber synth (`M` mute), responsive `844×390 @3x` landscape-mobile touch HUD + "One More Run" `.nswm` cyber scorecard verifier, and real-Chrome WebGPU CDP gate wired into root `npm run test:browser`
- [x] **Live Deployment, Mobile Overhaul & Playtest Proxies:** Automated GitHub Actions CI/CD deployment to **https://nullswarm.terribleturtles.dev** (`80,000`/day `QuotaDO` cap, `0` `.js.map` leaks, `verify:live` green), unified solo-to-co-op Stage Picker waiting room synced across `RoomDO`, floating-stick portrait/landscape mobile play, beginner balance sweeps, `~150 ms` jitter co-op CDP checks, and one-click Copy Run Summary
- [x] **30 Hz Rollback Netcode, Lag-Shield & Determinism Kit:** Opt-in `30 Hz` rollback adoption (`RollbackDriver`, adaptive auto-delay, `VisualErrorSmoother`, speculative vs. confirmed audio/FX), cold-chunk cached `SystemRestoreRing` (`serializeInto` / `deserializeInPlace`), server-authoritative **Lag-Shield** (`5 s` protection, `30 s` cooldown), HUD `exportDesyncBugBundle()`, and automated `runDeterminismCheck()` + co-op/bot repro-bundle failure dumps
- [x] **Opt-In WebRTC P2P & Redundant Input Bundles (Playtest & Feedback Phase):** Remembered **Direct P2P (Low Ping)** toggle (`localStorage` `'nullswarm.net.p2p'` + `?p2p=1` override, peer-IP notice, spectator `RELAY` clamp) across Waiting Room and Pause dialogs, live `P2P`/`P2P · MIX`/`RELAY` HUD badge, `2–4P` unordered DataChannels feeding redundant `K`-tick peer hints into `RollbackDriver` with automatic WS fallback, and 2-tab Chromium WebRTC + `.nswm` + live fallback verification
