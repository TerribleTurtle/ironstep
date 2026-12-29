# `@terribleturtles/ironstep` — Cloudflare Workers + Durable Objects Starter (`examples/cloudflare-room`)

A minimal Cloudflare Worker + SQLite Durable Objects starter consuming `@terribleturtles/ironstep/{sim,protocol,cloudflare}` with `cf` 1.0 config (`cloudflare.config.ts`) and a real `workerd` Vitest smoke suite.

## What It Demonstrates

1. **Zero-Alarm Hibernating `LockstepRoomDO` (`server/roomDO.ts`):** Subclasses `LockstepRoomDO` with a minimal `RoomLockstepAdapter`, lazy SQLite schema init, and `0` `setAlarm()` calls (`0 GB-s` when idle or paused).
2. **Fail-Closed Daily `QuotaDO` (`server/quotaDO.ts`):** Subclasses `QuotaDO` with `80,000` daily billed request cap and `20` rooms/IP/day cap configured in `cloudflare.config.ts`.
3. **Edge Security & Routing (`server/index.ts`):** Wires `handleRoomEdgeRoute`, `sealUnmatchedApiRoute`, `withEdgeSecurityHeaders`, `Origin` CSRF validation, and `/api/health`.
4. **Real `workerd` Smoke Verification (`server/roomDO.test.ts`):** Exercises `/api/health`, security headers, CSRF rejection, 2P `/join` -> WebSocket upgrade -> `welcome` + authoritative `tick` broadcast + heartbeat + Catchup v3 + `QuotaDO` accounting inside `@cloudflare/vitest-plugin`.

## Local Setup (Pre-Publish Checkout)

From the monorepo root, build `@terribleturtles/ironstep` first (or pack and install tarballs in a standalone directory):

```bash
# Monorepo root
npm run build -w packages/engine
```

For a standalone copy outside the monorepo, pack and install both tarballs first:

```bash
npm install ./terribleturtles-ironstep-0.1.0.tgz
npm install -D ./terribleturtles-eslint-config-determinism-0.1.0.tgz
```

## Build, Lint & Smoke-Verify

```bash
npm run build        # strict TypeScript check (pure Cloudflare Workers types)
npm run lint         # ESLint strict TS + sim determinism + headless Cloudflare boundary rules
npm run smoke        # real workerd Vitest smoke test (RoomDO + QuotaDO + edge router)
npm run build:cf     # optional cf 1.0 Worker bundle build
```
