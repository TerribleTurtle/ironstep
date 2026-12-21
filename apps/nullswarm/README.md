# Null Swarm

Browser-native `30 Hz` deterministic-lockstep **1–4P Co-op Cyber Bullet-Heaven Survivor** (`apps/nullswarm`) built strictly on **[`@terribleturtles/ironstep`](../../packages/engine/README.md)**.

## Quick Start

Run locally from the monorepo root (or inside `apps/nullswarm/`):

```bash
npm install
npm run dev -w apps/nullswarm
```

Open the local Vite URL in your browser to start an instant `1P` solo `30 Hz` run, or expand **Co-op Relay (2–4P Lockstep)** to create or join a `2–4` player online room.

### Verification & Build Gates

```bash
npm run verify                                                     # full monorepo verify (engine + Pylon Fall + Null Swarm)
npx vitest run --config vitest.unit.config.ts apps/nullswarm       # Null Swarm 30 Hz sim, Snapshot v1, .nswm replay & Rollback tests
npx vitest run --config apps/nullswarm/vitest.workers.config.ts    # isolated Cloudflare workerd RoomDO (30 Hz) & QuotaDO (40k) tests
npm run build:cf -w apps/nullswarm                                 # Cloudflare cf 1.0 Worker + Static Assets production bundle
npm run deploy:dry-run -w apps/nullswarm                           # zero-mutation Cloudflare deploy preview verifying bindings & 40k cap
```

## Controls

- **Move:** `W A S D` or Arrow keys (4-directional held bitmask normalized to Q10 `1024` cardinal / `724` diagonal)
- **Cyber Dash:** `Shift` (cooldown-gated burst with dash invulnerability frames)
- **Smart System Rollback / Continue Endless:** `R` or click **System Reboot [R]** (consumes `1` authoritative reboot charge to restore arena positions, HP, enemy swarm, and wave clock back to a `-4..8 s` rolling or pre-surge checkpoint with `1.5 s` Reboot Shield + radial EMP knockback while **keeping earned Team XP, Team Level, upgrades, and draft history**; on `5:00` Victory, continues into `Int32`-safe Endless mode)
- **Pause / Resume:** `Space` or click **Pause**
- **Co-op Relay & `.nswm` Replays:** Expand **Co-op Relay (2–4P Lockstep)** to create/join/leave a room or trigger a Safe-Spot rewind; click **Export `.nswm`** for a compact tick-0 binary replay verified bit-identically across Smart System Rollbacks

## App Architecture (`apps/nullswarm`)

All engine primitives are imported strictly by package subpath from `@terribleturtles/ironstep/{sim,spatial,protocol,runtime,net,cloudflare}` (`0` relative engine imports):

```text
cloudflare.config.ts     # cf 1.0 Worker (nullswarm.terribleturtles.dev) + selfWorkerRef SQLite RoomDO & QuotaDO (40,000/day)
                         # + edge rate limiters (namespaces '2001'/'2002') + SPA Assets
vite.config.ts           # Vite 8 Rolldown client/Worker build (@terribleturtles/source in dev, entriesAware pixi split, 0 client .js.map)
vitest.workers.config.ts # Isolated @cloudflare/vitest-plugin workerd project (workers:nullswarm) wired into root vitest.config.ts
public/
├── robots.txt           # Crawler policy allowing / while disallowing /api/
└── _headers             # Static edge security & no-index headers (X-Robots-Tag, nosniff, DENY, PixiJS-safe CSP)
server/
├── index.ts             # Edge HTTP & WebSocket router (/api/health, /api/rooms/* via /cloudflare roomEdgeRouter, /api/* 404 seal)
├── quotaDO.ts           # Null Swarm QuotaDO<Env> binding over @terribleturtles/ironstep/cloudflare
└── roomDO.ts            # Null Swarm RoomDO + createNullSwarmLockstepAdapter() (30 Hz, salted 'nullswarm-ip:', 0 setAlarm())
src/
├── game/
│   ├── net/             # Headless NULLSWARM_PROTOCOL_CODEC (nullswarm.v1, NSCB catch-up) & NullSwarmRoomClient facade
│   ├── sim/             # Pure 30 Hz Q10 NullSwarmSim, 1 B inputByte codec, .nswm ReplayCodec, Snapshot v1 (NSS1), < 96 KB SystemRestoreRing
│   ├── render/          # PixiJS v8 WebGPU/WebGL2 renderer (pre-allocated ParticleContainer pools, static grid, EMP ring FX)
│   └── worker.ts        # Thin Web Worker bootstrap calling startSimWorker(createNullSwarmSim())
├── ui/                  # Accessible semantic HTML/CSS HUD (hud.css, Hud.ts)
└── main.ts              # Composition root (mountApp(), InputDeltaTracker keyboard loop, RAF & HMR teardown)
```

## Core Guarantees

- **30 Hz Q10 Fixed-Point & `1 B` Input-Delta Wire Codec:** Unrounded `30 Hz` (`33.333... ms`) cadence over a `64×64` Q10 arena (`0..65535`) with `SpatialGrid` targeting/separation, `Int32`-clamped (`<= 1,000,000,000`) endless stat scaling, and `InputDeltaTracker` emitting `1`-byte `u8` commands only on direction changes or one-shot edges.
- **Cheat-Proof Smart System Rollback:** Authoritative `0`-GC `SystemRestoreRing` (`3` rolling `4 s` ping-pong slots + `1` pre-surge pin, strictly `< 96 KB` static typed arrays) triggered via `bit 7` (`ACTION_SYSTEM_REBOOT`) guarantees `100%` bit-identical tick-0 `.nswm` replay verification while preserving XP, levels, upgrades, and draft history.
- **Zero-Leak Packaging & Isolated Free-Tier Quota:** Client builds emit `9` split `pixi~*.js` chunks with `0` `.js.map` files, while `QuotaDO` caps daily billed requests at `40,000`/day (`40k` Null Swarm + `40k` Pylon Fall `<= 100k` account budget) with `0` `setAlarm()` calls.

## Roadmap

- [x] **Core Slice:** `40k/40k` `QuotaDO` split, `apps/nullswarm` scaffold, `30 Hz` `1–4P` Q10 core sim (*Pulse Shard* + *Null Mite*), `< 96 KB` `SystemRestoreRing` Smart System Rollback, Snapshot v1 + `.nswm` replay codec, `RoomDO` Worker, and minimal playable PixiJS v8 HUD
- [ ] **Cyber Arsenal, Threat Roster & Co-op Draft:** `6` cyber weapons, `4` enemy archetypes + *Kernel Warden* `5:00` boss, shared Team XP + isolated `deriveSeed` upgrade draft (`1P` pause / `2–4P` non-blocking `1`/`2`/`3` HUD strip), Snapshot v2, and endless soak tests
- [ ] **Neon Polish, Procedural Audio & Chrome CDP Gate:** Procedural sprite atlas & particle juice, zero-asset procedural Web Audio synth (`14`-voice cap), responsive mobile touch HUD, and real-Chrome CDP verification wired into root `npm run test:browser`
