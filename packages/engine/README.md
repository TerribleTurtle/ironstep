# `@terribleturtles/ironstep`

Genre-agnostic, renderer-agnostic deterministic lockstep simulation and multiplayer engine for TypeScript web games (`20–60 Hz`) and Cloudflare Workers + SQLite Durable Objects.

## Subpath Exports (Zero Root Barrel)

`@terribleturtles/ironstep` intentionally exposes **no root `.` barrel** so `cloudflare:workers` runtime modules never leak into browser or headless Node bundles, and DOM/Web Worker globals never leak into Cloudflare Workers.

| Subpath | Runtime Target | Contents & Allowed Dependencies |
| :--- | :--- | :--- |
| `@terribleturtles/ironstep/sim` | Pure / Any JS | Q10 fixed-point math, `xoshiro128**` `Prng` + `deriveSeed`, generational `u32` `entityHandle`, `1 B` `InputDeltaTracker`, 24-byte `StateDigest` FNV-1a hashing, `BaseSimConfig` (`tickHz: 20..60`), `SimModule` (with optional read-only `query?`), `Timeline`, and pure headless `ReplayCodec` (`0` dependencies) |
| `@terribleturtles/ironstep/spatial` | Pure / Any JS | Optional deterministic octile Dijkstra `FlowField` and 0-GC counting-sort `SpatialGrid` (depends only on `/sim`) |
| `@terribleturtles/ironstep/protocol` | Headless Client & Server | Binary WebSocket & Catchup v3 framing (`u16 configByteLength`), `tickHz`-scaled intervals, parameterized subprotocol/ping/magic/digest labels, and custom opcode hooks (depends only on `/sim`; `0` browser globals) |
| `@terribleturtles/ironstep/runtime` | Browser & Web Worker | Shared `SimHost`, `WorkerRuntime`, `WorkerHost` (session/dispose-safe async `query()` RPC & `frameKind` / `onLiveTick` presentation guards), same-thread zero-Worker `DirectSimHost`, `PresentationDriver` + `lerpQ10ToFloat`, `startSimWorker`, 3-buffer Transferable `ArrayBuffer` render bridge with `0`-byte no-transfer support, plus headless-safe `virtualStick`, `touchGesture`, `viewportLifecycle`, and `HapticController` primitives (depends only on `/sim`) |
| `@terribleturtles/ironstep/net` | Browser Client | `LockstepClient`, `browserSocket`, `TabTokenLease` (`BroadcastChannel`), and drift-corrected `TickJitterBuffer` (depends only on `/sim` and `/protocol`) |
| `@terribleturtles/ironstep/cloudflare` | Cloudflare Workers | Hibernating SQLite `LockstepRoomDO` behind `GameLockstepAdapter`, daily free-tier `QuotaDO`, `roomEdgeRouter` (`/api/rooms/*` edge routing, CSRF/Origin/token guards, security headers, `/api/*` 404 seal), `roomSchema`, and `roomHelpers` (`cloudflare:workers` + `/sim` + `/protocol`; `0` ambient `Env`, `0` `setAlarm()`) |

## Core Capabilities

- **Pure Fixed-Point Simulation (`/sim`, `/spatial`):** Integer `Q10` (`1,024` sub-units/tile) math and trig LUTs, seeded `xoshiro128**` `Prng` with domain-isolated `deriveSeed`, generational `u32` entity handles (`packEntityHandle` / `isHandleAlive`), zero-GC `1`-byte `u8` `InputDeltaTracker`, 5-slot `24`-byte `StateDigest` FNV-1a subsystem hashing, floor-pinned `Timeline` rewind/branching, pure headless `ReplayCodec` (`u16` length-prefixed config default + fixed-length legacy compatibility), and optional octile `FlowField` + 0-GC `SpatialGrid`.
- **Configurable `20–60 Hz` Cadence, Zero-Copy Worker Bridge, `DirectSimHost` & Touch/Viewport Runtime (`/runtime`, `/net`):** Drift-corrected unrounded `(anchorMs + (stepCount * 1000) / tickHz)` stepping across `WorkerRuntime`, shared `SimHost` implemented by both Web Worker `WorkerHost` and zero-Worker same-thread `DirectSimHost` (both compatible with `PresentationDriver` and `LockstepClient`, exposing `frameKind: 'live' | 'seek' | 'catchup'`, `onLiveTick` guards, and session/dispose-safe read-only `query()` RPC), and `TickJitterBuffer`, backed by a 3-buffer Transferable `ArrayBuffer` pool sized via `SimModule.getRenderBufferByteLength()` (`0` bytes enables allocation-free no-transfer mode), alongside headless-safe virtual stick quantization, multi-touch gesture/pointer-capture tracking, settled viewport lifecycle observation, and cooldown-gated haptics.
- **Hibernating Cloudflare Durable Object Relay & Edge Router (`/protocol`, `/cloudflare`):** Headless Catchup v3 & binary WebSocket codecs (`createLockstepProtocolCodec`) paired with `roomEdgeRouter` (`handleRoomEdgeRoute`, `withEdgeSecurityHeaders`, bounded body reads, rate-limit hooks, `[ROOM_*]` error tag stripping, `/api/*` `404` seal), SQLite-backed `LockstepRoomDO` (`GameLockstepAdapter`, Web Crypto SHA-256 session tokens, peer snapshot corroboration, majority-vote rewinds, disconnect Safe-Spots, `0` `setAlarm()` calls), and per-Worker `QuotaDO` daily Free-tier circuit breakers.

## Build & Packaging

- **Dual TypeScript emission (`dist/`):** `tsconfig.client.json` (`ES2022` + `DOM` + `WebWorker`) compiles `/sim`, `/spatial`, `/protocol`, `/runtime`, and `/net`, while `tsconfig.cloudflare.json` (`ES2022` + `@cloudflare/workers-types`) compiles `/cloudflare`—both emitting `.js` and `.d.ts` via `rewriteRelativeImportExtensions` with zero sourcemaps.
- **Scoped workspace source condition & fresh-checkout build:** Monorepo apps enable `"@terribleturtles/source"` in `tsconfig.json` `customConditions`, Vite dev (`client` + `worker`) `resolve.conditions`, and Vitest SSR (`ssr.noExternal` / `server.deps.inline`) for instant HMR and live-source testing. `"prepare": "npm run build"` compiles `dist/` automatically on `npm install`, while production builds (`vite build`, `cf build`, `build:sim`) and external npm consumers resolve compiled `./dist/*/index.js` and `./dist/*/index.d.ts`.

## Contract & Hygiene Guardrails

- **Public API surface lock (`api-surface.txt`):** `src/boundary.test.ts` snapshots every exported symbol and signature across all 6 subpaths using the TypeScript Compiler API so accidental breaking changes fail `npm run verify`. Regenerate intentionally with `UPDATE_API_SURFACE=1 npx vitest run --config vitest.unit.config.ts packages/engine/src/boundary.test.ts` (excluded from published npm tarballs).
- **Genre-agnostic terminology gate:** `src/boundary.test.ts` scans all production source files under `src/` and this README to block game-specific or genre-specific terms from leaking into the core engine.

## License

MIT
