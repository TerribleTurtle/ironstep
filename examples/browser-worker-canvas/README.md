# `@terribleturtles/ironstep` — Browser Worker + 2D Canvas Starter (`examples/browser-worker-canvas`)

A minimal Vite + 2D Canvas + `/node` browser starter consuming compiled `@terribleturtles/ironstep/*` subpaths with zero game-engine shortcuts.

## What It Demonstrates

1. **Off-Main-Thread Simulation (`startSimWorker` + `WorkerHost`):** Runs `FieldSim` inside a dedicated ES-module Web Worker (`src/worker.ts`), leaving the main thread free for input and 60 FPS Canvas 2D rendering.
2. **3-Buffer Transferable `PresentationDriver` + `VisualErrorSmoother`:** Packs `prevX, prevY, currX, currY` (`UNIT_STRIDE_BYTES = 24 B/unit`) into an `ArrayBuffer`, interpolates positions via `lerpQ10ToFloat()`, and smooths rollback position corrections exponentially via `VisualErrorSmoother` (`src/renderer.ts`).
3. **Deterministic Spatial Steering (`FlowField` + `SpatialGrid`):** `24` autonomous drones steer toward player beacons using `FlowField` (with dirty-region `updateDirty()` on obstacle toggles) and separate via `SpatialGrid.computeSeparationQ10()` (`src/sim/fieldSim.ts`).
4. **Opt-In WebRTC P2P Toggle + Self-Hosted `/node` Server:** Wires `resolveP2pPreference()` + `summarizeNetTransport()` to a remembered **Direct P2P (Low Ping)** toggle (off by default, with automatic WS fallback) backed by `NodeRoomServer` + `startNodeRoomHttpServer` + `openNodeSqliteRoomPort(':memory:')` (`server/index.ts`).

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

## Run, Lint & Smoke-Verify

```bash
npm run build      # strict tsc (browser + server) + Vite production bundle + server emit
npm run lint       # ESLint strict TS + sim determinism + client/server subpath boundaries
npm run smoke      # determinism check + 3-buffer/smoother check + live /node 2P rollback & replay smoke
npm run server     # start local /node room server on http://127.0.0.1:8791 (add -- --serve-dist to serve dist/client)
npm run dev        # start Vite dev server (proxies /api to 127.0.0.1:8791)
```

Open two browser tabs at `http://localhost:5173/?room=canvas-demo` (add `&p2p=1` or check **Direct P2P (Low Ping)**) to test live 2P rollback with `WASD`/Arrows to move and `Space` to toggle obstacle walls.
