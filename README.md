# Ironstep — Deterministic Lockstep Engine & Showcase Monorepo

Engine-first TypeScript workspace monorepo housing **[`@terribleturtles/ironstep`](packages/engine/README.md)** (a MIT-licensed, genre-agnostic deterministic-lockstep simulation and Cloudflare Durable Object multiplayer engine) and **[Pylon Fall](apps/pylonfall/README.md)** (its active co-op swarm-defense game and live proving ground at **https://pylonfall.terribleturtles.dev**).

## Monorepo Layout

```text
packages/
└── engine/           # @terribleturtles/ironstep (MIT, "files": ["dist"], zero root barrel)
    └── src/
        ├── sim/        # Pure deterministic Q10 math, PRNG, 24 B StateDigest, 20–60 Hz BaseSimConfig,
        │               # floor-pinned Timeline, and headless ReplayCodec
        ├── spatial/    # Optional deterministic octile FlowField & 0-GC SpatialGrid (/sim only)
        ├── protocol/   # Headless binary WS & Catchup v3 framing (u16 configByteLength, custom opcodes)
        ├── runtime/    # Web Worker host/runtime & 3-buffer Transferable render bridge (/sim only)
        ├── net/        # Browser LockstepClient, browserSocket, TabTokenLease, TickJitterBuffer
        └── cloudflare/ # Hibernating SQLite LockstepRoomDO (GameLockstepAdapter) & QuotaDO (0 setAlarm())
apps/
└── pylonfall/        # Co-op Swarm Defense game consuming @terribleturtles/ironstep/* by package name
    ├── cloudflare.config.ts # cf 1.0 Worker + SQLite RoomDO, LeaderboardDO, QuotaDO & R2 sim archive
    ├── vite.config.ts       # Vite 8 Rolldown build (PixiJS chunk split, 0 client .js.map leaks)
    ├── scripts/             # Headless sim/v<semver>.js archive builder & real-Chrome CDP verification gate
    ├── server/              # Pylon Fall Worker router, GameLockstepAdapter, LeaderboardDO & R2 archive host
    └── src/                 # Pure SwarmSim, PixiJS v8 WebGPU/WebGL2 renderer, procedural Web Audio & HUD
```

## Quick Start

```bash
npm install
npm run dev
```

### Verification, Packaging & Build Gates

All workspace verification commands run from the monorepo root (and app-level equivalents also run directly from `apps/pylonfall/`):

```bash
npm run build -w packages/engine       # clean dual-tsconfig (cloudflare + client) dist/ emit for @terribleturtles/ironstep
npm pack --dry-run -w packages/engine  # verify published tarball contains strictly dist/ + package metadata/docs (0 src/ or .map leaks)
npm run verify                         # build engine + strict tsc (engine + client + server) + ESLint boundaries + Vitest (unit + workerd) + Vite build
npm run build:sim                      # standalone single-chunk headless apps/pylonfall/dist/sim/v<semver>.js ES archive bundle
npm run build:sim:freeze:dry-run       # zero-write preview of the write-once R2 sim archive freeze plan & SHA-256 digest
npm run build:cf                       # Cloudflare cf 1.0 Worker + Static Assets + headless sim archive production bundle
npm run deploy:dry-run                 # zero-mutation Cloudflare deploy preview verifying Worker & Durable Object bindings
npm run test:browser                   # real-Chrome CDP WebGPU pixel-truth checks across DPR 1.0/1.5/2.0, 1440p, 4P co-op & mobile touch
```

## Six-Subpath Engine Boundaries

1. **Zero Root Barrel & Strict Subpath Isolation:** `@terribleturtles/ironstep` publishes six explicit subpaths (`/sim`, `/spatial`, `/protocol`, `/runtime`, `/net`, `/cloudflare`) with no `.` barrel. Browser and Worker builds never pull `cloudflare:workers`, and Cloudflare Durable Objects never pull DOM, PixiJS, Web Audio, or Web Worker runtime code.
2. **Scoped Source Condition for Instant DX, Compiled `dist/` for Production:** Workspace apps resolve `"@terribleturtles/source"` during `tsc` typechecking, `vite` dev HMR (`client` + `worker`), and Vitest SSR (`ssr.noExternal`), while `"prepare": "npm run build"` initializes `packages/engine/dist/` on `npm install` and `npm run verify`, `vite build`, `cf build`, `build:sim`, and `npm publish` compile and consume `./dist/**/*.js` + `./dist/**/*.d.ts` so production Workers and external npm consumers execute identical artifacts.
3. **Fail-Closed Lint & AST Guards:** `eslint.config.js` and `packages/engine/src/boundary.test.ts` enforce module boundaries, determinism purity (forbidding floating-point `Math.*`, `Date`, `performance.now`, `JSON`, and browser globals in pure sim/spatial code), zero relative engine imports from `apps/*`, zero `setAlarm()` calls in Durable Objects, and non-empty file matches across every ESLint boundary rule and Vitest project glob.

## Documentation

- **Engine Package Reference:** [`packages/engine/README.md`](packages/engine/README.md)
- **Pylon Fall Gameplay, Controls & Architecture:** [`apps/pylonfall/README.md`](apps/pylonfall/README.md)

## License

The `@terribleturtles/ironstep` engine (`packages/engine`) and monorepo root are licensed under the [MIT License](LICENSE).
