# `@terribleturtles/ironstep` — Minimal 2P Starter (`examples/minimal-2p`)

A self-contained ~440-line TypeScript starter consuming compiled `@terribleturtles/ironstep/*` subpaths (no monorepo shortcuts, zero third-party runtime dependencies) over a real `node:http` + RFC 6455 WebSocket + `node:sqlite` room server.

## What It Proves

1. **Determinism & Rollback Sync-Test Gate:** Runs `runDeterminismCheck()` with `syncTest: { fixedFrames: 4 }` to verify replay-twice, `serializeInto`/`deserializeInPlace`, and rollback hash parity.
2. **Self-Hosted `/node` Server:** Wires `NodeRoomServer`, `attachNodeHttpUpgrade`, and `openNodeSqliteRoomPort(':memory:')` onto a plain `node:http` server.
3. **2P Lockstep or Rollback Toggle:** Connects two `LockstepClient` instances over real loopback TCP HTTP + native Node 22 `WebSocket` using `createLockstepHostBridge()` and `createLockstepClientAdapter()`.
4. **Binary Replay Verification:** Calls `client.exportFullReplay()`, decodes with `ReplayCodec`, re-runs headlessly via `stepReplayTicks()`, and asserts bit-exact `StateDigest.root` equality.

## Run

```bash
npm run build            # compiles against compiled @terribleturtles/ironstep/dist/*
npm run start:rollback   # 2P live match in rollback mode (default)
npm run start:lockstep   # 2P live match in lockstep mode
```
