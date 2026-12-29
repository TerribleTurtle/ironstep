# Ironstep — Deterministic Lockstep Engine & Showcase Monorepo

Engine-first TypeScript workspace monorepo housing **[`@terribleturtles/ironstep`](packages/engine/README.md)** (a MIT-licensed, genre-agnostic deterministic-lockstep and rollback simulation engine for browsers, Cloudflare Durable Objects, and self-hosted Node.js / Bun servers), **[Null Swarm](apps/nullswarm/README.md)** (live at **https://nullswarm.terribleturtles.dev**, currently in a **live playtest and feedback phase**), **[Tidebreak](apps/tidebreak/README.md)** (a `512x512`, `50,000`-to-`100,000`-unit extreme-scale co-op swarm defense showcase proving mixed Rust/WASM + Pure-TS sync on `/node`), and the **[Network, Rollback & Desync Lab](apps/lab/README.md)**.

## Monorepo Layout

```text
.github/
└── workflows/
    └── ci-deploy.yml # Secret-free parallel PR/push verify + Chrome CDP & lab smoke gates + serialized main deploy
packages/
├── engine/                   # @terribleturtles/ironstep (MIT, "files": ["dist"], zero root barrel)
│   ├── BENCHMARKS.md         # Reproducible Step 6c tick/snapshot/spatial/bandwidth & CF Free-Tier economics tables
│   └── src/
│       ├── sim/              # Pure deterministic Q10 math, PRNG + deriveSeed, 24 B StateDigest, 20–60 Hz BaseSimConfig,
│       │                     # SimModule.query?, u32 entityHandle, 1 B InputDeltaTracker, RollbackSnapshotRing,
│       │                     # InputPredictor, SyncTestReproBundle, DevBudgetWarning types, Timeline & ReplayCodec
│       ├── spatial/          # Optional deterministic octile FlowField (with dirty-region updateDirty()) & hybrid sparse/dense 0-GC SpatialGrid (/sim only)
│       ├── protocol/         # Headless binary WS, Catchup v3 (opt-in LZ4), LZ4/chunked >4 MiB snapshot uploads, protocolCodec & WebRTC codecs (0 DOM RTC*)
│       ├── runtime/          # Shared SimHost/SimHostCore base, WorkerHost/WorkerRuntime (TickClockPolicy, query() RPC, RuntimeBudgetAdvisor, startSimWorker/startAsyncSimWorker),
│       │                     # DirectSimHost, PresentationDriver, RollbackDriver (early peer hints) + VisualErrorSmoother,
│       │                     # ProceduralSoundEngine (rollback cue staging), desync repro/determinism kit (replayBugBundle, runDeterminismCheck),
│       │                     # 3-buffer Transferable bridge & mobile input (/sim only)
│       ├── net/              # Browser LockstepClient (ClientLifecycleMachine, ClientSessionState, ClientP2pController, ClientCheckpointCoordinator, lobby, live config sync,
│       │                     # opt-in 2–4P P2P + WS fallback, auto-frozen desync bundles, opt-in P2P budget warning), RtcPeerMesh (browserRtcAdapter),
│       │                     # PeerLink* types, RollbackClockController, FifoDelayQueue/createImpairedOpenSocketFn, createLockstepHostBridge,
│       │                     # createLockstepClientAdapter, resolveP2pPreference, summarizeNetTransport, browserSocket, TabTokenLease & TickJitterBuffer
│       ├── room/             # Internal runtime-free LockstepRoomCore (RoomPeerRegistry, RoomConsensusController, RoomSnapshotUploadManager,
│       │                     # RoomFrameDispatcher, RoomCommandQueue, RoomLobbyController, RoomSqlPort, RoomHostPort, roomHttpCore structural HTTP/WS
│       │                     # ingress checks, FrameDeliveryMode, LobbyLaunchPolicy, PeerLinkTracker, RTC signaling; 0 cloudflare:* / 0 node:*)
│       ├── cloudflare/       # Hibernating SQLite LockstepRoomDO (over LockstepRoomCore, RoomLockstepAdapter),
│       │                     # QuotaDO (0 setAlarm()) & /api/rooms/* edge router (roomEdgeRouter, 0 ambient Env)
│       └── node/             # Self-hosted Node.js / Bun adapter (NodeRoomServer, NodeRoomRegistry, startNodeRoomHttpServer, nodeHttpUtil strict Host whitelist,
│                             # attachNodeHttpUpgrade, createRfc6455WebSocketAdapter, createDirectorySqliteRoomStorage, createSqliteRoomPort,
│                             # openNodeSqliteRoomPort, NodeWebSocketLike; 0 runtime deps)
├── eslint-config-determinism/ # @terribleturtles/eslint-config-determinism (0-dep flat-config ESLint determinism preset, dogfooded by root eslint.config.js)
├── ironstep-wasm-core/       # Shared zero-dependency local Rust core crate (hash, PRNG, spatial FlowField/SpatialGrid, registry) used by wasm-sim & Tidebreak
└── wasm-sim/                 # @terribleturtles/ironstep-wasm-sim (private opt-in zero-crate Rust/WASM sim + JS-vs-WASM parity & speedup harness; 0 CI coupling)
examples/
├── minimal-2p/               # Standalone ~500-line 2P starter consuming compiled @terribleturtles/ironstep/* over /node (rollback/lockstep, --desync-demo + replay & runDeterminismCheck)
├── browser-worker-canvas/    # Vite + 2D Canvas + /node starter (startSimWorker/WorkerHost, 3-buffer PresentationDriver, VisualErrorSmoother, FlowField/SpatialGrid & P2P toggle)
└── cloudflare-room/          # Minimal Cloudflare Worker + SQLite LockstepRoomDO + QuotaDO + cloudflare.config.ts starter with real workerd smoke test
scripts/
├── browser/              # Shared zero-dep Chrome CDP, ~150 ms jitter emulation & PNG pixel-sampling harness
└── verify-live-smoke.mjs # Post-deploy HTTPS security, CSP, CSRF & 0-.js.map smoke verifier for Null Swarm
apps/
├── nullswarm/        # 30 Hz 1–4P Co-op Cyber Survivor consuming @terribleturtles/ironstep/* by package name
│   ├── cloudflare.config.ts     # cf 1.0 Worker + isolated SQLite RoomDO & QuotaDO (80k/day, rate limits '2001'/'2002')
│   ├── vite.config.ts           # Vite 8 Rolldown build (PixiJS chunk split, 0 client .js.map leaks)
│   ├── vitest.workers.config.ts # Isolated workerd Vitest project (workers:nullswarm) wired into root vitest.config.ts
│   ├── scripts/                 # Real-Chrome CDP verification wrapper (DPR 1.0/2.0, 2P co-op stage sync & ~150 ms jitter, audio, portrait + landscape touch)
│   ├── server/                  # Null Swarm Worker router (roomEdgeRouter), RoomDO adapter (30 Hz, Lag-Shield policy) & QuotaDO
│   └── src/                     # Pure 30 Hz NullSwarmSim (rollback + cold-chunk cache), PixiJS v8 neon atlas/juice,
│                                # ProceduralSoundEngine cyber synth & modular touch HUD
└── lab/              # Zero-art 2D Canvas Network, Rollback & Desync Lab consuming @terribleturtles/ironstep/*
    ├── server/                  # Local /node NodeRoomServer + :memory: SQLite + RFC 6455 WS server for 2-tab live P2P mode
    ├── scripts/                 # Fast Chrome smoke & 2-tab throttled/TURN WebRTC verification runner (smoke-lab.mjs)
    └── src/                     # Pure 20/30 Hz LabSim, FIFO VirtualLabRelay, sparklines, Dev Budget Advisor & in-page replayBugBundle() inspector
└── tidebreak/        # 20 Hz 512x512 50k–100k-unit extreme-scale swarm defense proving /node SQLite co-op & mixed JS+WASM sync
    ├── BENCHMARKS.md            # Reproducible 10k -> 100k before/after FlowField, SpatialGrid & LZ4/chunked snapshot breaking-point matrix
    ├── rust/                    # Opt-in zero-crate Rust/WASM sim mirror (bit-exact with Pure-TS fallback when .wasm is absent)
    ├── server/                  # Local /node NodeRoomServer + directory/:memory: SQLite + 8 MiB chunked snapshot co-op server
    ├── scripts/                 # WASM builder (build-wasm.mjs) & fast 6 s Chrome CDP smoke gate (smoke-tidebreak.mjs)
    └── src/                     # Pure-TS TidebreakSim, WASM bridge, PixiJS v8 ParticleContainer renderer, ProceduralSoundEngine & Breaking-Point HUD
```

## Quick Start

```bash
npm install
npm run dev                        # Null Swarm (apps/nullswarm)
npm run dev -w apps/tidebreak      # Tidebreak 50k-unit solo / co-op UI (apps/tidebreak)
npm run server -w apps/tidebreak   # Local /node + SQLite co-op server for Tidebreak (port 8790)
npm run dev -w apps/lab            # Network, Rollback & Desync Lab (apps/lab)
npm run server -w apps/lab         # Optional local /node server for 2-tab live P2P rooms
```

### Verification, Packaging & Build Gates

All workspace verification commands run from the monorepo root (and app-level equivalents also run directly inside `apps/nullswarm/`, `apps/tidebreak/`, or `apps/lab/`):

```bash
npm run build -w packages/engine       # clean 4-tsconfig (client + room + cloudflare + node) dist/ emit for @terribleturtles/ironstep
npm pack --dry-run -w packages/engine  # verify published tarball contains strictly dist/ + package metadata/docs (0 src/ or .map leaks)
npm run verify                         # build engine + strict tsc (engine + Null Swarm + Lab + Tidebreak) + ESLint boundaries + docs:sync --check + Vitest (unit + engine & Null Swarm workerd projects) + Vite builds
npm run docs:sync -- --check           # verify watched deterministic doc constants/versions match source (run npm run docs:sync to rewrite)
npm run test:chaos                     # fast deterministic Node chaos/soak & Step 6c benchmark suite
npm run build:cf                       # Null Swarm cf 1.0 Worker + Static Assets bundle (same as npm run build:cf -w apps/nullswarm)
npm run deploy:dry-run                 # zero-mutation Null Swarm deploy preview (same as npm run deploy:dry-run -w apps/nullswarm)
npm run test:browser                   # real-Chrome CDP checks across Null Swarm (4) & apps/lab fast smoke check
npm run test:smoke -w apps/lab         # fast (~3 s) Network Lab Chrome smoke check (add --webrtc to run 2-tab TURN/8 s NAT/gossip recovery)
npm run test:coop -w apps/tidebreak    # 50,000-unit mixed Rust/WASM + Pure-TS /node SQLite co-op & LZ4 late-join verification
npm run test:smoke -w apps/tidebreak   # fast (~6 s) Tidebreak Chrome CDP smoke check (solo 50k + audio peak + 2-tab mixed JS+WASM 4G co-op)
npm run verify:live                    # post-deploy HTTPS headers, CSP, CSRF & 0-.js.map smoke gate for Null Swarm
```

### CI/CD Pipeline (`.github/workflows/ci-deploy.yml`)

GitHub Actions (`https://github.com/TerribleTurtle/ironstep`, `permissions: { contents: read }`, Node `22` on `ubuntu-latest`) separates untrusted PR verification from serialized production cutovers:

- **`verify` (`pull_request`, `push` to `main`, `workflow_dispatch`; `0` secrets):** runs 2 parallel secret-free jobs (`verify-unit` for `npm run verify`, `npm pack --dry-run -w packages/engine`, and `apps/nullswarm` `npx cf build` + fail-closed `0`-`*.map` check + `npx cf deploy --prebuilt --dry-run`; and `verify-browser-nullswarm` for Null Swarm's `4` Chrome CDP scenarios plus the fast `apps/lab` smoke check using Linux CI SwiftShader WebGL2 & `--mute-audio` flags), rolled up by the lightweight `verify` aggregator (`"Verify, Browser CDP & Dry-Run Deploy"`, `0` `.cloudflare/output` artifact uploads so `'hidden'` server Worker sourcemaps never leak).
- **`deploy` (`push` to `main` only, `production` Environment, `concurrency: cloudflare-production`):** builds and dry-runs `apps/nullswarm`, deploys **https://nullswarm.terribleturtles.dev**, and runs `npm run verify:live`. `main` branch protection requires `"Verify, Browser CDP & Dry-Run Deploy"` (`strict: true`).

## Seven-Subpath Engine Boundaries

1. **Zero Root Barrel & Strict Subpath Isolation:** `@terribleturtles/ironstep` publishes seven explicit subpaths (`/sim`, `/spatial`, `/protocol`, `/runtime`, `/net`, `/cloudflare`, `/node`) backed by an internal runtime-free `room` core with no `.` barrel. Browser and Worker builds never pull `cloudflare:workers`, `node:*`, or internal `room`; Cloudflare Durable Objects never pull `node:*` or browser globals; and Node/Bun servers never pull `cloudflare:workers`, DOM, PixiJS, Web Audio, or Web Worker runtime code.
2. **Scoped Source Condition for Instant DX, Compiled `dist/` for Production:** Workspace apps resolve `"@terribleturtles/source"` during `tsc` typechecking, `vite` dev HMR (`client` + `worker`), and Vitest SSR (`ssr.noExternal`), while `npm run build -w packages/engine` (and `"prepublishOnly"`) compiles `packages/engine/dist/` with `.js` relative `.d.ts` specifiers (`scripts/rewrite-dts-extensions.mjs`), `prepack`/`postpack` strips `"@terribleturtles/source"` and internal scripts cleanly from published tarballs, and `boundary.test.ts` (fail-hard in CI when `dist/` is missing) verifies compiled `dist/` execution and external `NodeNext`/`Bundler` consumers across 4 isolated TypeScript environments (ES2022, pure Browser, pure Headless Node, and Cloudflare Workers) with zero leaked `../room/` types.
3. **Fail-Closed Lint & AST Guards:** `eslint.config.js` and `packages/engine/src/boundary.test.ts` enforce module boundaries, determinism purity (forbidding floating-point `Math.*`, `Date`, `performance.now`, `JSON`, and browser globals in pure sim/spatial code), zero DOM `RTCPeerConnection`/`RTCDataChannel`/`RTC*` types in headless modules and `.d.ts` files, zero relative engine imports from `apps/*`, zero `setAlarm()` calls in Durable Objects, and non-empty file matches across every ESLint boundary rule and Vitest project glob.

## Game-Rule to Engine-Preset Decision Table

Pick your `@terribleturtles/ironstep` preset from your simulation's rules and snapshot budget rather than guesswork (for layer-by-layer trade-offs, see [`packages/engine/README.md`](packages/engine/README.md#architecture-decision-matrix)):

| Game Rule / State Profile | Tick Rate & Sync Mode | Input, Snapshot & Spatial Preset | Transport & Host |
| :--- | :--- | :--- | :--- |
| **Immediate local feel, twitch movement (`1–4P`, raw snapshot `< 32 KB`)** | `30–60 Hz` · `syncMode: 'rollback'` + `autoInputDelay: true` (`maxRollbackFrames: 12–16`) | `InputDeltaTracker` + `EmptyInputPredictor` (sticky deltas) or `RepeatLastCommandPredictor` (per-tick axes, `stripEdges`); implement `serializeInto` / `deserializeInPlace` + `VisualErrorSmoother` | WS Relay default; opt-in `p2p: { enabled: true }` for `2–4P` low-ping sessions; `/cloudflare` for bursty rooms or `/node` for high-volume `60 Hz` |
| **Large entity counts, big grids, or heavy state (raw snapshot `> 32 KB` or `5–8P`)** | `20–30 Hz` · `syncMode: 'lockstep'` | Discrete command stream (`createCommandStreamCodec`), periodic `serialize()`, optional `FlowField` + `SpatialGrid` (`/spatial`) | WS Relay (`p2p: false`, `1–8` players + spectators); `/cloudflare` (`0 GB-s` idle) or `/node` |
| **Sparse discrete orders (turn-like, tactical, build, or draft commands)** | `20 Hz` · `syncMode: 'lockstep'` | Sparse discrete commands + `EmptyInputPredictor`; periodic `serialize()` for late-join & rewind | WS Relay (`p2p: false`); `/cloudflare` `LockstepRoomDO` + `QuotaDO` (lowest billed DO message rate) |
| **Authoritative match + high-rate ephemeral cues (`2–4P`, e.g., cursors or pings)** | `30 Hz` · `syncMode: 'rollback'` (or `'lockstep'`) | Canonical match commands on WS/tick stream; ephemeral cues via `sendCustomPeerFrame` | Opt-in `p2p: { enabled: true }` (+ `resolveIceServers()` TURN for strict NATs) with automatic `8 s` WS fallback |
| **Solo play, deterministic replays, scorecards, or headless bot sweeps** | `20–60 Hz` · `DirectSimHost` or `WorkerHost` (`clockMode: 'local'`) | `ReplayCodec` + `runDeterminismCheck()` (`snapshotBytes` + `syncTest`) + `createLocalReproBundle()` | Zero server required; attach `/cloudflare` or `/node` later with zero sim rewrites |

> **Validating your preset:** Run `runDeterminismCheck()` in CI and check `result.snapshotBytes` (`{ min, max, final }`) against your mode's ceiling (rollback sweet spot `< 16–32 KB`, default `RuntimeBudgetAdvisor` warning `256 KiB`, protocol hard cap `NET_TUNING.maxSnapshotBytes = 4 MiB`), and enable `onBudgetWarning` during development to flag step-CPU or snapshot spikes early.

## Showcase Game & Roadmap

- **[Null Swarm](apps/nullswarm/README.md)** (`apps/nullswarm` · live at **https://nullswarm.terribleturtles.dev**): `30 Hz` `1–4` player solo + co-op cyber bullet-heaven survivor built strictly on `@terribleturtles/ironstep/*`, proving `1`-byte input-delta streams, opt-in `30 Hz` rollback netcode with adaptive auto-delay and speculative vs. confirmed audio/FX, opt-in `2–4P` WebRTC P2P (**Direct P2P (Low Ping)** toggle with peer-IP notice, redundant `K`-tick early peer hints into `RollbackDriver`, `P2P`/`RELAY` HUD badge, and automatic per-link WS fallback), server-authoritative **Lag-Shield** on peer stalls/disconnects, unified solo-to-co-op Stage Picker waiting room (live Host stage/seed/squad sync and post-match Return to Lobby), `6` cyber weapons (with generational `(slot, gen)` `u32` handles), `4` enemy archetypes + *Kernel Warden* boss, Q10 magnet shards, isolated `deriveSeed` drafts (`1P` instant pause / `2–4P` non-blocking `1`/`2`/`3` strip), Snapshot v4 (`NSS4`), `Int32`-clamped endless scaling, isolated `RoomDO`/`QuotaDO` (`80,000`/day cap), cheat-proof **Smart System Rollback** (`< 96 KB` cold-chunk cached `SystemRestoreRing` with scanline/EMP FX and `1.5 s` Reboot Shield keeping XP/upgrades), procedural PixiJS v8 neon sprite atlas & trauma-squared shake, `14`-voice zero-asset Web Audio synth (`ProceduralSoundEngine`), first-class portrait and landscape mobile touch play (floating leash-follow stick), one-click Copy Run Summary + `.nswm` cyber scorecard verifier, HUD desync bug bundle export, beginner balance sweeps, and real-Chrome WebGPU CDP verification (including `~150 ms` jitter and 2-tab WebRTC P2P + WS fallback co-op).
- **[Tidebreak](apps/tidebreak/README.md)** (`apps/tidebreak`): `20 Hz` `512x512` mega-swarm defense game (`50,000` default units pushable up to `100,000`) built to hit and measure real engine scale ceilings. Runs locally in solo mode or over `@terribleturtles/ironstep/node` + SQLite (`2–4P` co-op) with dual bit-exact Rust/WASM and Pure-TS cores (`startAsyncSimWorker()`), frustum-culled PixiJS v8 `ParticleContainer` rendering, zero-asset procedural Web Audio (`ProceduralSoundEngine`), a collapsible Breaking-Point HUD with simulated 4G/RTT impairment, and a 6-second Chrome CDP smoke gate proving two-tab mixed `wasm + js` `StateDigest` sync with LZ4 catch-up (`1.06 MiB` vs. `2.16 MiB` raw).
- **[Network, Rollback & Desync Lab](apps/lab/README.md)** (`apps/lab`): Zero-art 2D Canvas + compact telemetry HUD consuming `@terribleturtles/ironstep/*` with a seeded fractional-`30 Hz` FIFO relay, interactive RTT/jitter/loss sliders, Lockstep vs. Rollback & `autoInputDelay` toggles, confirmed-state ghost rings and decaying rollback-depth sparklines, opt-in Dev Budget Advisor warnings, 1-click desync injection -> in-page `replayBugBundle()` verdict inspector, and 2-tab live P2P mode over local `/node` (including throttled TURN, `8 s` NAT fallback, and `p2pEnableTickGossip` mismatch recovery checks).
- **Next Engine Tracks:** `0.x` npm publish (`@terribleturtles/ironstep` + `@terribleturtles/eslint-config-determinism`, on hold) and remaining demand-gated scale tracks (`SAB` mailbox, R2 snapshot offload, CoW snapshots). Async WASM worker bootstrap (`startAsyncSimWorker`), opt-in LZ4 catch-up and upload compression, chunked `> 4 MiB` snapshot transfers (up to `16 MiB`), dirty-region `FlowField.updateDirty()`, hybrid sparse/dense `SpatialGrid`, and the isolated Rust/WASM blueprint (`packages/wasm-sim`) are already in-tree.

## Documentation

- **Engine Package Reference, Quick Start & Decision Matrix:** [`packages/engine/README.md`](packages/engine/README.md)
- **Step 6c Benchmarks & Cloudflare Free-Tier Economics:** [`packages/engine/BENCHMARKS.md`](packages/engine/BENCHMARKS.md)
- **Standalone Determinism ESLint Preset:** [`packages/eslint-config-determinism/README.md`](packages/eslint-config-determinism/README.md)
- **Opt-In Rust/WASM Sim & Parity Harness:** [`packages/wasm-sim/README.md`](packages/wasm-sim/README.md)
- **Minimal 2P Compiled-`dist/` Starter:** [`examples/minimal-2p/README.md`](examples/minimal-2p/README.md)
- **Browser Worker + 2D Canvas + `/node` Starter:** [`examples/browser-worker-canvas/README.md`](examples/browser-worker-canvas/README.md)
- **Cloudflare Workers + Durable Objects Starter:** [`examples/cloudflare-room/README.md`](examples/cloudflare-room/README.md)
- **Tidebreak Massive-Scale Showcase & Breaking-Point Benchmarks:** [`apps/tidebreak/README.md`](apps/tidebreak/README.md) · [`apps/tidebreak/BENCHMARKS.md`](apps/tidebreak/BENCHMARKS.md)
- **Network, Rollback & Desync Lab:** [`apps/lab/README.md`](apps/lab/README.md)
- **Null Swarm Gameplay, Controls & Architecture:** [`apps/nullswarm/README.md`](apps/nullswarm/README.md)

## License

The `@terribleturtles/ironstep` engine (`packages/engine`) and monorepo root are licensed under the [MIT License](LICENSE).
