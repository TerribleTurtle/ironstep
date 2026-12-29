# `@terribleturtles/ironstep` — Minimal 2P Starter (`examples/minimal-2p`)

A self-contained ~500-line TypeScript starter consuming compiled `@terribleturtles/ironstep/*` subpaths (no monorepo shortcuts, zero third-party runtime dependencies) over a real `node:http` + RFC 6455 WebSocket + `node:sqlite` room server.

## What It Proves

1. **Determinism & Rollback Sync-Test Gate:** Runs `runDeterminismCheck()` with `syncTest: { fixedFrames: 4 }` to verify replay-twice, `serializeInto`/`deserializeInPlace`, and rollback hash parity.
2. **Self-Hosted `/node` Server:** Wires `NodeRoomServer`, `attachNodeHttpUpgrade`, and `openNodeSqliteRoomPort(':memory:')` onto a plain `node:http` server.
3. **2P Lockstep or Rollback Toggle:** Connects two `LockstepClient` instances over real loopback TCP HTTP + native Node 22 `WebSocket` using `createLockstepHostBridge()` and `createLockstepClientAdapter()`.
4. **Binary Replay Verification:** Calls `client.exportFullReplay()`, decodes with `ReplayCodec`, re-runs headlessly via `stepReplayTicks()`, and asserts bit-exact `StateDigest.root` equality.
5. **End-to-End Desync Triage (`--desync-demo`):** Injects an intentional digest drift on Player 2, lets `NodeRoomServer` raise a real `desyncAlert`, exports the `ClientDiagnosticBugBundle`, and runs `replayBugBundle()` to pinpoint the exact drifted player slot and subsystem.

## Local Install (Pre-Publish Checkout)

`@terribleturtles/ironstep` is not yet published to the public npm registry. From the monorepo root, build `packages/engine` first:

```bash
# Monorepo root
npm run build -w packages/engine
```

To run this starter outside the monorepo, pack and install both tarballs first:

```bash
# Monorepo root
npm pack -w packages/engine
npm pack -w packages/eslint-config-determinism

# Inside a standalone copy of examples/minimal-2p
npm install ./terribleturtles-ironstep-0.1.0.tgz
npm install -D ./terribleturtles-eslint-config-determinism-0.1.0.tgz
```

## Run & Lint

```bash
npm run build              # compiles against compiled @terribleturtles/ironstep/dist/*
npm run lint               # verifies strict TypeScript & @terribleturtles/eslint-config-determinism rules
npm run start:rollback     # 2P live match in rollback mode (default)
npm run start:lockstep     # 2P live match in lockstep mode
npm run start:desync-demo  # 2P intentional drift -> server desyncAlert -> replayBugBundle() verdict
```
