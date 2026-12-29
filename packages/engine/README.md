# `@terribleturtles/ironstep`

Genre-agnostic, renderer-agnostic deterministic lockstep and opt-in rollback simulation engine for TypeScript web apps (`20–60 Hz`), optional `2–4P` WebRTC P2P DataChannels with redundant input bundles and automatic WS fallback, Cloudflare Workers + SQLite Durable Objects, and self-hosted Node.js / Bun servers.

- **Zero runtime dependencies** (`0` entries in `dependencies`; optional `@cloudflare/workers-types` and `@types/node` peers)
- **Seven explicit subpaths, zero root `.` barrel** so server runtimes never leak into browser bundles and DOM globals never leak into servers
- **Runnable starters:** [`examples/minimal-2p`](https://github.com/TerribleTurtle/ironstep/tree/main/examples/minimal-2p) (`runDeterminismCheck()`, `/node` HTTP+WS+SQLite server, `--rollback` / `--lockstep` / `--desync-demo` with `replayBugBundle()`), [`examples/browser-worker-canvas`](https://github.com/TerribleTurtle/ironstep/tree/main/examples/browser-worker-canvas) (Vite + 2D Canvas + `/node` + `startSimWorker`/`WorkerHost` + 3-buffer `PresentationDriver` + `VisualErrorSmoother` + `FlowField`/`SpatialGrid` + P2P toggle), and [`examples/cloudflare-room`](https://github.com/TerribleTurtle/ironstep/tree/main/examples/cloudflare-room) (Cloudflare Worker + SQLite `LockstepRoomDO` + `QuotaDO` + `cloudflare.config.ts` + `workerd` smoke test)
- **Interactive browser lab:** [`apps/lab`](https://github.com/TerribleTurtle/ironstep/tree/main/apps/lab) (zero-art 2D Canvas sandbox with RTT/jitter/loss sliders, Rollback/Lockstep & `autoInputDelay` toggles, live sparklines, Dev Budget Advisor, in-page `replayBugBundle()` inspector, and 2-tab `/node` P2P mode)
- **Extreme-scale co-op showcase:** [`apps/tidebreak`](https://github.com/TerribleTurtle/ironstep/tree/main/apps/tidebreak) (`512x512` grid, `50,000–100,000` units, `20 Hz` Lockstep proving `/node` + SQLite `2–4P` co-op, mixed Rust/WASM + Pure-TS sync, dirty-region `FlowField`, and chunked LZ4 snapshots)
- **Standalone determinism linter:** [`@terribleturtles/eslint-config-determinism`](https://github.com/TerribleTurtle/ironstep/tree/main/packages/eslint-config-determinism) (0-dep ESLint flat-config preset)

## Install

> **Pre-publish status:** `@terribleturtles/ironstep` and `@terribleturtles/eslint-config-determinism` are **not yet published to the public npm registry**. Until the initial `0.x` npm release, consume them from a local checkout or packed tarball:

```bash
# Local monorepo checkout (build dist/ and pack an installable tarball)
npm run build -w packages/engine
npm pack -w packages/engine
npm pack -w packages/eslint-config-determinism

# Install the packed tarballs in an external project
npm install ./terribleturtles-ironstep-0.1.0.tgz
npm install -D ./terribleturtles-eslint-config-determinism-0.1.0.tgz
```

Once published to npm (upcoming):

```bash
npm install @terribleturtles/ironstep
npm install -D @terribleturtles/eslint-config-determinism
```

**Requirements:** Node `>= 22.13.0` (for built-in `node:sqlite` in `/node`; browser and Cloudflare targets work anywhere ES2022 + Web Crypto run) and TypeScript `>= 5.4`.

---

## 5-Minute Quick Start

A complete runnable 2-player project lives in [`examples/minimal-2p`](https://github.com/TerribleTurtle/ironstep/tree/main/examples/minimal-2p). The four self-contained snippets below show the full end-to-end flow:

### 1. Write a Pure Fixed-Point `SimModule` + Codecs (`/sim` + `/protocol`)

```ts
// sim/arenaSim.ts (pure /sim only — zero browser, Node, or /protocol imports)
import {
  FNV1A_OFFSET_BASIS, Prng, Q10_SCALE, clampInt, createCommandStreamCodec,
  createReplayCodec, createStateDigest, deriveSeed, fnv1aI32Array, fnv1aU32,
} from '@terribleturtles/ironstep/sim';
import type { BaseSimCommand, BaseSimConfig, SimModule, StateDigest } from '@terribleturtles/ironstep/sim';

export interface ArenaConfig extends BaseSimConfig { readonly tickHz: 30; readonly playerCount: number; }
export interface ArenaCmd extends BaseSimCommand { readonly mask: number; }
export const DEFAULT_ARENA_CONFIG: ArenaConfig = { tickHz: 30, playerCount: 2 };
const SNAPSHOT_BYTES = 42; // seed(4) + tick(4) + cfg(2) + pos(4*4) + rng(4*4)

export function encodeArenaConfig(cfg: ArenaConfig): Uint8Array {
  return new Uint8Array([cfg.tickHz, cfg.playerCount]);
}
export function decodeArenaConfig(bytes: Uint8Array, offset = 0): ArenaConfig {
  const tickHz = bytes[offset];
  const playerCount = bytes[offset + 1];
  if (tickHz !== 30 || playerCount === undefined || playerCount < 1 || playerCount > 2) {
    throw new RangeError('Invalid arena config');
  }
  return { tickHz: 30, playerCount };
}

export const ARENA_CMD_CODEC = createCommandStreamCodec<ArenaConfig, ArenaCmd>({
  validateCommand(cmd, cfg) {
    const maxP = cfg?.playerCount ?? 2;
    if (!Number.isInteger(cmd.playerId) || cmd.playerId < 1 || cmd.playerId > maxP || cmd.kind !== 1) {
      throw new RangeError('Invalid command');
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta); w.writeByte(cmd.playerId); w.writeByte(cmd.kind); w.writeByte(cmd.mask & 0x0f);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const d = r.readVarintU32();
    return { tick, seq: idx === 0 ? d : (prevSeq + d) >>> 0, playerId: r.readByte(), kind: r.readByte(), mask: r.readByte() };
  },
});

export const ARENA_REPLAY_CODEC = createReplayCodec<ArenaConfig, ArenaCmd>({
  encodeConfig: encodeArenaConfig,
  decodeConfig: decodeArenaConfig,
  fixedConfigByteLength: 2,
  configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
  encodeCommandStream: ARENA_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: ARENA_CMD_CODEC.decodeReplayCommandStream,
});

export function inspectArenaSnapshotHeader(blob: Uint8Array) {
  if (blob.byteLength !== SNAPSHOT_BYTES) throw new RangeError('Invalid snapshot length');
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  return { seed: view.getUint32(0, true), tick: view.getUint32(4, true), config: decodeArenaConfig(blob, 8) };
}

export class ArenaSim implements SimModule<ArenaConfig, ArenaCmd, null, undefined> {
  public readonly simVersion = '0.1.0';
  private seed = 1;
  private cfg: ArenaConfig = DEFAULT_ARENA_CONFIG;
  private tick = 0;
  private readonly pos = new Int32Array(4); // [p1x, p1y, p2x, p2y] in Q10
  private rng = new Prng(1);

  public init(seed: number, config: ArenaConfig): void {
    this.seed = seed >>> 0;
    this.cfg = { tickHz: 30, playerCount: config.playerCount };
    this.tick = 0;
    this.pos.set([6 * Q10_SCALE, 16 * Q10_SCALE, 26 * Q10_SCALE, 16 * Q10_SCALE]);
    this.rng = new Prng(deriveSeed(this.seed, 'arena'));
  }
  public setBranchId(): void {}
  public getTick(): number { return this.tick; }
  public getRenderBufferByteLength(): number { return 0; }
  public getMaxSnapshotByteLength(): number { return SNAPSHOT_BYTES; }

  public step(tick: number, commands: readonly ArenaCmd[]): void {
    this.tick = tick >>> 0;
    for (const cmd of commands) {
      const i = (cmd.playerId - 1) * 2;
      const dx = ((cmd.mask & 8) !== 0 ? 1 : 0) - ((cmd.mask & 4) !== 0 ? 1 : 0);
      this.pos[i] = clampInt((this.pos[i] ?? 0) + dx * 192, 0, 31 * Q10_SCALE);
    }
  }
  public hash(): StateDigest {
    const h0 = fnv1aI32Array(this.pos, 4, fnv1aU32(FNV1A_OFFSET_BASIS, this.tick));
    return createStateDigest(h0, 0, this.rng.hash(), 0, 0);
  }
  public serializeInto(target: Uint8Array): number {
    const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
    view.setUint32(0, this.seed, true);
    view.setUint32(4, this.tick, true);
    target[8] = this.cfg.tickHz;
    target[9] = this.cfg.playerCount;
    for (let i = 0; i < 4; i++) view.setInt32(10 + i * 4, this.pos[i] ?? 0, true);
    const rngState = this.rng.getState();
    for (let i = 0; i < 4; i++) view.setUint32(26 + i * 4, rngState[i] ?? 0, true);
    return SNAPSHOT_BYTES;
  }
  public serialize(): Uint8Array {
    const out = new Uint8Array(SNAPSHOT_BYTES);
    this.serializeInto(out);
    return out;
  }
  public deserializeInPlace(bytes: Uint8Array): void {
    const hdr = inspectArenaSnapshotHeader(bytes);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.seed = hdr.seed;
    this.tick = hdr.tick;
    this.cfg = hdr.config;
    for (let i = 0; i < 4; i++) this.pos[i] = view.getInt32(10 + i * 4, true);
    this.rng.setState(
      view.getUint32(26, true), view.getUint32(30, true),
      view.getUint32(34, true), view.getUint32(38, true),
    );
  }
  public deserialize(bytes: Uint8Array): void { this.deserializeInPlace(bytes); }
  public packRenderFrame() {
    return { tick: this.tick, branchId: 0, activeUnits: this.cfg.playerCount, worldVersion: 0, worldDelta: null, hashes: this.hash() };
  }
}
```

```ts
// protocol.ts (shared by client and server)
import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';
import { ARENA_CMD_CODEC, decodeArenaConfig, encodeArenaConfig } from './sim/arenaSim.js';
import type { ArenaCmd, ArenaConfig } from './sim/arenaSim.js';

export const ARENA_PROTOCOL = createLockstepProtocolCodec<ArenaConfig, ArenaCmd>({
  maxPlayers: 2,
  wsSubprotocol: 'arena.v1',
  isValidMatchStatus: (raw): raw is number => raw === 0 || raw === 1,
  encodeConfig: encodeArenaConfig,
  decodeConfig: (bytes) => decodeArenaConfig(bytes, 0),
  encodeCommandPacket: ARENA_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: ARENA_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: ARENA_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: ARENA_CMD_CODEC.decodeTickCommands,
});
```

### 2. Verify Determinism & Rollback Parity in 1 Call (`/runtime`)

```ts
import { runDeterminismCheck } from '@terribleturtles/ironstep/runtime';
import { ArenaSim, DEFAULT_ARENA_CONFIG } from './sim/arenaSim.js';

runDeterminismCheck({
  createSim: () => new ArenaSim(),
  seed: 0x1337c0de,
  config: DEFAULT_ARENA_CONFIG,
  totalTicks: 90,
  commands: [{ tick: 5, seq: 0, playerId: 1, kind: 1, mask: 8 }],
  snapshotTicks: [30, 60],
  syncTest: { fixedFrames: 4 }, // proves rollback resimulation matches forward execution
});
```

### 3. Host a Zero-Dependency Room Server (`/node` or `/cloudflare`)

```ts
import { createServer } from 'node:http';
import { NodeRoomServer, attachNodeHttpUpgrade, openNodeSqliteRoomPort } from '@terribleturtles/ironstep/node';
import { LOCKSTEP_MATCH_ACTIVE, parseBaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import { ARENA_PROTOCOL } from './protocol.js';
import {
  ARENA_CMD_CODEC, DEFAULT_ARENA_CONFIG, inspectArenaSnapshotHeader,
} from './sim/arenaSim.js';
import type { ArenaCmd, ArenaConfig } from './sim/arenaSim.js';

const roomServer = new NodeRoomServer<ArenaConfig, ArenaCmd>({
  adapter: {
    simVersion: '0.1.0',
    activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
    defaultTickHz: 30,
    protocol: ARENA_PROTOCOL,
    createDefaultConfig: () => DEFAULT_ARENA_CONFIG,
    createRoomConfig: (req) => ({ tickHz: 30, playerCount: req.playerCount ?? 2 }),
    getPlayerCount: (cfg) => cfg.playerCount,
    configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
    stampIngressCommand: (cmd, tick, seq, slot) => ({ tick, seq, playerId: slot, kind: cmd.kind, mask: cmd.mask }),
    inspectSnapshotHeader: inspectArenaSnapshotHeader,
    encodeReplayCommandStream: ARENA_CMD_CODEC.encodeReplayCommandStream,
  },
  openRoomSql: () => openNodeSqliteRoomPort(':memory:'), // or ...createDirectorySqliteRoomStorage('./data/rooms')
  parseJoinRequest: parseBaseJoinRoomRequest,
});
const httpServer = createServer((req, res) => { void roomServer.handleNodeRequest(req, res); });
attachNodeHttpUpgrade(httpServer, roomServer);
httpServer.listen(8787, '127.0.0.1');
```

### 4. Connect Clients with Lockstep or Rollback (`/net` + `/runtime`)

```ts
import { LockstepClient, createLockstepClientAdapter, createLockstepHostBridge } from '@terribleturtles/ironstep/net';
import { DirectSimHost } from '@terribleturtles/ironstep/runtime';
import { ARENA_PROTOCOL } from './protocol.js';
import { ARENA_REPLAY_CODEC, ArenaSim, DEFAULT_ARENA_CONFIG } from './sim/arenaSim.js';

const bridge = createLockstepHostBridge();
const host = new DirectSimHost(new ArenaSim(), {
  tickHz: 30,
  onFrame: bridge.onFrame,
  onConfirmedTick: bridge.onConfirmedTick,
});
const client = new LockstepClient(
  host,
  createLockstepClientAdapter({
    protocol: ARENA_PROTOCOL,
    replayCodec: ARENA_REPLAY_CODEC,
    simVersion: '0.1.0',
    createDefaultConfig: () => DEFAULT_ARENA_CONFIG,
  }),
  { baseOrigin: 'http://127.0.0.1:8787', syncMode: 'rollback', rollback: { maxRollbackFrames: 12 }, autoInputDelay: true },
);
bridge.attach(client);
await client.connect('room-1', { playerCount: 2, displayName: 'Alice' });
```

---

## Integration & Production Guides

### Browser Web Worker & Rendering (`startSimWorker`, `WorkerHost`, `PresentationDriver`)

In real browser games, run `SimModule` inside a dedicated Web Worker so simulation ticks and rollback resimulation never block UI input or `requestAnimationFrame`:

```ts
// src/game/worker.ts
import { startSimWorker } from '@terribleturtles/ironstep/runtime';
import { ArenaSim } from './sim/arenaSim.js';

startSimWorker(new ArenaSim());
```

```ts
// src/main.ts
import { PresentationDriver, WorkerHost } from '@terribleturtles/ironstep/runtime';

const worker = new Worker(new URL('./game/worker.ts', import.meta.url), { type: 'module' });
const host = new WorkerHost(worker, {
  tickHz: 30,
  onFrame: (frame, tel) => bridge.onFrame(frame, tel),
  onConfirmedTick: (ev, tel) => bridge.onConfirmedTick(ev, tel),
  onLiveTick: (frame) => {
    // Trigger speculative audio/FX only on live forward steps (never during catchup/rewind/resim)
  },
  onError: (msg) => {
    if (!client.notifySimError(msg)) showErrorBanner(msg);
  },
});

const driver = new PresentationDriver({
  source: host,
  onRender: (frame, alpha) => renderer.render(frame, alpha),
  onRenderError: (err) => showErrorBanner(String(err)),
});
driver.start();
```

In rollback mode, smooth remote-entity visual corrections with `VisualErrorSmoother` (from `/runtime`) and gate irreversible UX (scorecards, supply-crate modals, heavy haptics) on confirmed ticks (`onConfirmedTick`).

### Choosing an `InputPredictor` (Rollback Mode)

Pass `rollback.inputPredictor` to `DirectSimHost` or `inputPredictor` to `startSimWorker` (`WorkerRuntimeOptions`) to match how your game encodes player input:

- **Default (`EmptyInputPredictor`):** Assumes remote peers emit zero new commands on unconfirmed ticks. Best for discrete commands (RTS build orders, clicks) **and** sticky change-only input streams like `InputDeltaTracker` (where the sim remembers each player's held bitmask until the next delta byte arrives).
- **`RepeatLastCommandPredictor`:** Best for per-tick continuous-input games that send an input frame every tick. Pass `stripEdges` to clear one-shot button edges (dash/jump/fire) before repeating held axes, and set `maxRepeatTicks` to stop repeating if a remote peer stalls.

### Cloudflare Workers & SQLite Durable Objects (`/cloudflare`)

Reuse the exact same `RoomLockstepAdapter` on Cloudflare Workers without changing your sim or client:

```ts
import {
  LockstepRoomDO, QuotaDO as EngineQuotaDO, handleRoomEdgeRoute,
  sealUnmatchedApiRoute, withEdgeSecurityHeaders,
} from '@terribleturtles/ironstep/cloudflare';
import { parseBaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';

export class QuotaDO extends EngineQuotaDO<Env> {}
export class RoomDO extends LockstepRoomDO<Env, ArenaConfig, ArenaCmd> {
  public constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, createArenaRoomAdapter());
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const roomRes = await handleRoomEdgeRoute(request, url, {
      getRoomStub: (roomId) => env.ROOM_DO.getByName(roomId),
      parseJoinRequest: parseBaseJoinRoomRequest,
      ipHashSaltPrefix: 'my-game-ip:',
      joinRateLimiter: env.JOIN_RATE_LIMITER,
      roomApiRateLimiter: env.ROOM_API_RATE_LIMITER,
      requireAuthOnRead: false, // set true to require Bearer token on /status, /catchup, /bug-bundle
    });
    return withEdgeSecurityHeaders(roomRes ?? sealUnmatchedApiRoute(url.pathname) ?? new Response('Not Found', { status: 404 }));
  },
};
```

`LockstepRoomDO` uses WebSocket Hibernation with zero `setAlarm()` calls (hibernating at `0 GB-s` when idle or paused) and reports usage to `QuotaDO` in batches (`200` WS messages per flush) so daily billing caps fail closed before overages.

### WebRTC TURN Traversal (`resolveIceServers()`)

When `p2p` is opted in (`p2p: { enabled: true, ... }`), `RtcPeerMesh` uses public STUN servers by default and falls back automatically to the authoritative WebSocket relay after `8 s` if ICE fails. For strict symmetric NATs or corporate firewalls, supply an async `resolveIceServers()` callback that fetches short-lived TURN credentials from your backend (for example, Cloudflare Calls TURN):

```ts
p2p: {
  enabled: true,
  resolveIceServers: async () => {
    const res = await fetch('/api/turn-credentials', { method: 'POST' });
    return (await res.json()).iceServers;
  },
}
```

If `resolveIceServers()` rejects or times out, Ironstep degrades gracefully to STUN / WebSocket Relay without interrupting the match.

### Self-Hosted `/node` Production Ops Checklist

When deploying `NodeRoomServer` + `attachNodeHttpUpgrade` outside localhost:

1. **Disk-backed room storage:** Spread `createDirectorySqliteRoomStorage('./data/rooms')` (`openRoomSql` + `roomExists`) instead of `:memory:` so unauthenticated 404 probes never create SQLite files on disk and filenames stay hex-encoded and collision-safe.
2. **TLS reverse proxy & origin checks:** Terminate TLS in front of Node (Caddy/nginx/Fly/Cloudflare), pass explicit `allowedOrigins: ['https://game.example.com']` on `NodeRoomServer`, pass `expectedOrigin: 'https://game.example.com'` (or `trustProxyHeaders: true` + exact `trustedProxyHops`) on `attachNodeHttpUpgrade`, and enable `trustProxyHeaders: true` + `trustedProxyHops` on `NodeRoomServer` so client IP rate limiting hashes the real client IP rather than the proxy IP.
3. **Abuse & resource bounds:** Configure `checkRateLimit`, `maxRooms` (default `256`), `maxConnectedSpectators`, and `requireAuthOnRead: true` for private rooms; periodically call `roomServer.evictIdleRooms()` with `idleEvictMs` to reclaim closed/inactive room handles.
4. **Graceful shutdown:** On `SIGTERM`/`SIGINT`, call `detachUpgrade()`, `httpServer.close()`, and `await roomServer.close()` so active SQLite WAL handles flush and close cleanly.

---

## Architecture Decision Matrix

Never conflate the three independent layers of deterministic multiplayer: **(1) Deterministic Foundation** (always required), **(2) Sync Mode** (Lockstep vs. Rollback), and **(3) Delivery & Hosting** (WS Relay vs. WebRTC P2P, Cloudflare DO vs. Self-Hosted `/node`).

### Sync Mode: Lockstep vs. Rollback

| Dimension | Input-Delay Lockstep (`syncMode: 'lockstep'`) | Speculative Rollback (`syncMode: 'rollback'`) |
| :--- | :--- | :--- |
| **Best fit** | RTS, tactics, large-army sims (`20–30 Hz`), large snapshots (`> 32 KB`), `2–8+` players | Fast action, arena brawlers, co-op shooters, fighters (`30–60 Hz`), compact snapshots (`< 16 KB`) |
| **Local input feel** | Waits one server RTT + jitter buffer before execution | Instant (`0`-frame local feel, or `1–3` adaptive frames on cross-ocean RTT via `autoInputDelay: true`) |
| **CPU cost** | `1x` simulation CPU (no resimulation) | `1x` steady-state; bursts `2–8x` ticks on remote input misprediction |
| **Snapshot requirement** | Periodic (`1–3 s`) for late-join & rewind | Every tick inside pre-allocated `RollbackSnapshotRing` (`serializeInto` / `deserializeInPlace` strongly recommended) |
| **Presentation coupling** | Standard `PresentationDriver` interpolation | Gate audio/FX on `frameKind === 'live'` / `onLiveTick`, smooth visual snaps with `VisualErrorSmoother` |
| **Spectators** | Zero rollback, follows authoritative stream | Automatically stays zero-rollback on authoritative stream |

### Transport: WS Relay vs. Opt-In WebRTC P2P (`p2p: true`)

| Dimension | WebSocket Relay (`p2p: false`, default) | Opt-In WebRTC P2P + WS Authority (`p2p: true`) |
| :--- | :--- | :--- |
| **Player count** | `1–8+` players + unlimited spectators | `2–4` active players (auto-clamps `5+` players and spectators to WS Relay) |
| **Latency path** | Client -> Server -> Client | Direct peer-to-peer unordered DataChannels (`K`-tick redundant bundles) feed early hints while WS remains canonical commit/replay authority |
| **Privacy / IP visibility** | Client IPs stay hidden behind server | Exposes peer public IPs during ICE negotiation — expose behind an explicit opt-in toggle for friends/lobbies, or configure TURN via `resolveIceServers()` |
| **NAT traversal** | Works behind any HTTP/HTTPS firewall | Uses public STUN by default, supports ephemeral TURN via `resolveIceServers()`, and falls back per-link to WS Relay after `8 s` |
| **Server billing impact** | Standard WS message count | Ephemeral high-rate cues (`sendCustomPeerFrame`) bypass the relay server (`0` server messages) |

### Server Hosting: Cloudflare Durable Objects (`/cloudflare`) vs. Self-Hosted `/node`

| Dimension | Cloudflare Workers + SQLite DO (`/cloudflare`) | Self-Hosted Node.js / Bun (`/node`) |
| :--- | :--- | :--- |
| **Ops & global edge** | Zero servers to patch; rooms spin up near players automatically | You manage VPS/containers, TLS, and regional placement |
| **Idle & paused cost** | `0 GB-s` via WebSocket Hibernation (`0` `setAlarm()` calls) | Fixed VPS/container cost regardless of idle rooms |
| **High-traffic economics** | Free Tier covers `31–115` matches/day (see table below); Paid `$5/mo` scales smoothly; built-in `QuotaDO` cap protection | `0` per-message fees; a single vCPU handles hundreds of concurrent rooms |
| **Storage & limits** | Embedded DO SQLite (`8 MB` row, `32 MiB` WS frame, `128 MiB` isolate RAM) | Local SQLite via `createDirectorySqliteRoomStorage` (`node:sqlite`, `better-sqlite3`, or `bun:sqlite`) |
| **Protocol parity** | Shares 100% of `LockstepRoomCore` logic with `/node` | Shares 100% of `LockstepRoomCore` logic with `/cloudflare` — switch hosts with zero client or sim rewrite |

---

## Determinism & Desync Guide

Every peer runs the same `SimModule.step(tick, commands)` on the same seed, config, and canonically sorted commands. Any divergence in even one bit eventually cascades across frames.

### The Golden Rules of Pure `sim/` Code

1. **Use integer Q10 fixed-point math, never floating-point `Math.*`:** Transcendentals (`Math.sin`, `Math.cos`, `Math.atan2`, `Math.pow`, `Math.sqrt`, `Math.log`) differ by 1 ULP across OS `libm` implementations and CPU architectures. Use `mulQ10`, `divQ10`, `sinQ10`, `cosQ10`, `isqrt`, `distQ10`, and `scaleVecQ10` from `@terribleturtles/ironstep/sim` (`1,024` sub-units/tile in `Int32Array` SoA). Integer `Math.*` (`Math.imul`, `Math.min`, `Math.max`, `Math.abs`, `Math.trunc`, `Math.clz32`) is safe. Avoid `Float32Array` / `Float64Array` in simulation state.
2. **Use seeded `Prng` + `deriveSeed`, never `Math.random()` or `crypto.randomUUID()`:** Split independent subsystems into isolated PRNG substreams with `deriveSeed(masterSeed, domainTag)` so one subsystem consuming extra rolls never perturbs another. Serialize all 4 `u32` words of every `Prng` in snapshots and include `rng.hash()` in `StateDigest`.
3. **Use `tick` counters, never `Date.now()`, `new Date()`, or `performance.now()`:** Time in the simulation is strictly `tick / tickHz`. Keep simulation modules strictly synchronous (`0` `async`, `Promise`, `setTimeout`, `setInterval`, `queueMicrotask`, or `requestAnimationFrame`).
4. **Sort canonically with explicit comparators and avoid `for..in`:** Never call bare `arr.sort()` or `arr.toSorted()`. Always pass a deterministic tie-broken comparator (e.g. `compareCommands` sorts by `(tick, seq, playerId)`). Avoid `for..in`, `Intl`, `toLocale*`, and `localeCompare`.
5. **Serialize binary little-endian, never `JSON`:** Use `BinaryWriter`/`BinaryReader` or direct `DataView` typed-array writes. Recompute derived caches (like `FlowField`) inside `deserialize()` / `deserializeInPlace()` so restored peers match continuous peers bit-for-bit. Also rebuild dirty `FlowField` regions before the end of any `step()` that mutates grid costs—otherwise a snapshot taken on that exact tick will diverge from a continuous peer on the flow digest slot.
6. **Enforce purity automatically with ESLint + `runDeterminismCheck()`:**
   - Wire `@terribleturtles/eslint-config-determinism` into `eslint.config.js` to block every forbidden API above at lint time.
   - Run `runDeterminismCheck({ ..., snapshotTicks, syncTest: { fixedFrames: 4 } })` in CI to catch missing snapshot fields, dirty caches, or rollback state leaks automatically.
   - When a live match reports `desyncAlert`, `LockstepClient` auto-freezes a `ClientDiagnosticBugBundle` before reconnect clears state; pass it to `replayBugBundle()` to identify exactly which peer (`slotA_drifted`, `slotB_drifted`, `both_drifted`, `client_drifted`) and which of the 5 `StateDigest` subsystems diverged.
   - Pass an optional `budgetAdvisor: { onWarning }` to `DirectSimHost` or `onBudgetWarning` to `WorkerHost`, `WorkerRuntime`, or `LockstepClient` during development (zero-cost when omitted) to warn when `step()` exceeds `60%` of tick budget, `serializeInto()` is missing, snapshots exceed budget, or full-mesh P2P exceeds `4` players.

### Large-Scale Crowd & Presentation Pitfalls

When scaling simulations to tens of thousands of active entities (`50,000+` on `512x512` grids), keep these practical lessons in mind:

- **Blend continuous radial steering with octile `FlowField` in open space:** An 8-direction `FlowField` naturally funnels open-space crowds onto straight horizontal and vertical centerlines. Compare the sampled flow vector against a continuous integer radial vector toward the goal: when open space is clear ahead and the dot product aligns (`>= 450` in Q10), steer radially (plus subtle per-entity spread/separation), and hand back to `FlowField` whenever routing around obstacles.
- **Avoid correlated modulo traps during deterministic spawning:** Using the same modulus (e.g., `i % 6`) for both origin selection and entity archetype silently concentrates one archetype into a single origin. Use coprime moduli or separate `Prng` rolls.
- **Throttle main-thread presentation work independently of worker `step()` time:** Even when a WebAssembly worker finishes `step()` in `~5 ms`, rebuilding telemetry DOM at `60 Hz`, re-uploading a `512x512` terrain texture on every `20 Hz` tick, writing unchanged per-particle textures every frame, or running synchronous `lz4CompressBlock()` probes every few seconds will stall the main thread. Throttle HUD DOM updates (`~6 Hz`), coalesce terrain texture uploads (`~150 ms`), and run snapshot compression probes once after startup or on demand.
- **Account for the pinned floor snapshot in `Timeline` telemetry:** `Timeline.getTotalSnapshotBytes()` returns `ringTotalBytes + floorSnapshot.byteLength`, while `maxTotalSnapshotBytes` caps only the rolling non-floor ring. Label telemetry readouts as `ring + floor` so a `16 MiB` ring plus a `2.16 MiB` floor snapshot (`17.28 MiB` total) is not mistaken for a budget leak.
- **Verify real rendered pixels in browser smoke tests:** A boolean `renderedFrame` counter passes even when a GPU texture upload silently fails (for example, wrapping an `HTMLCanvasElement` in PixiJS v8's base `TextureSource` instead of `CanvasSource`). Sample actual canvas pixels in browser smoke checks, and pair high-density procedural audio cues with wide cooldowns (`180–260 ms`) plus a human listen.

---

## Verified Benchmarks & Cloudflare Free-Tier Economics (`BENCHMARKS.md`)

All measurements below come verbatim from the reproducible headless Node benchmark suite ([`BENCHMARKS.md`](https://github.com/TerribleTurtle/ironstep/blob/main/packages/engine/BENCHMARKS.md), `npm run bench:step6c`, Node `v22.24.0` on `win32/x64`, zero GPU/browser dependencies). See `BENCHMARKS.md` for desktop-vs-mobile, rollback `(D + 1)x` CPU burst, and uncompressed wire snapshot caveats.

### Simulation Tick CPU & Snapshot Size (`64x64` Spatial Arena)

Includes `FlowField` steering + `SpatialGrid.rebuild()` + per-entity `queryRadius()` across all active entities + `serializeInto` / hot `deserializeInPlace` + 5-slot `StateDigest` hashing:

| Cadence | Budget | Entities | `step()` Mean | `step()` p95 | Budget Used | `serializeInto` | `hash()` | Raw Snapshot | LZ4 Snapshot | Gzip Snapshot | 4G 10 Mbps (Raw / LZ4 / Gzip) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 20 Hz | 50.00 ms | 100 | 0.10 ms | 0.12 ms | 0.2% | 0.01 ms | 0.04 ms | 5.6 KB | 1.2 KB | 0.8 KB | 4.6 / 1.0 / 0.7 ms |
| 20 Hz | 50.00 ms | 2,000 | 0.65 ms | 0.69 ms | 1.3% | 0.14 ms | 0.04 ms | 35.3 KB | 23.1 KB | 16.1 KB | 28.9 / 18.9 / 13.2 ms |
| 20 Hz | 50.00 ms | 10,000 | 6.30 ms | 6.42 ms | 12.6% | 0.05 ms | 0.14 ms | 160.3 KB | 113.9 KB | 80.1 KB | 131.3 / 93.3 / 65.6 ms |
| 30 Hz | 33.33 ms | 100 | 0.02 ms | 0.02 ms | 0.1% | 0.00 ms | 0.02 ms | 5.6 KB | 1.3 KB | 0.9 KB | 4.6 / 1.0 / 0.7 ms |
| 30 Hz | 33.33 ms | 2,000 | 0.62 ms | 0.64 ms | 1.9% | 0.01 ms | 0.04 ms | 35.3 KB | 22.9 KB | 15.8 KB | 28.9 / 18.7 / 12.9 ms |
| 30 Hz | 33.33 ms | 10,000 | 6.07 ms | 6.32 ms | 18.2% | 0.05 ms | 0.14 ms | 160.3 KB | 112.3 KB | 77.8 KB | 131.3 / 92.0 / 63.7 ms |
| 60 Hz | 16.67 ms | 100 | 0.02 ms | 0.02 ms | 0.1% | 0.00 ms | 0.02 ms | 5.6 KB | 1.2 KB | 0.8 KB | 4.6 / 1.0 / 0.7 ms |
| 60 Hz | 16.67 ms | 2,000 | 0.60 ms | 0.62 ms | 3.6% | 0.01 ms | 0.04 ms | 35.3 KB | 22.8 KB | 15.6 KB | 28.9 / 18.7 / 12.8 ms |
| 60 Hz | 16.67 ms | 10,000 | 6.32 ms | 8.34 ms | 37.9% | 0.05 ms | 0.14 ms | 160.3 KB | 111.1 KB | 76.7 KB | 131.3 / 91.0 / 62.8 ms |

### Wire Bandwidth & Cloudflare Free-Tier Match Capacity

Measured over steady-state active play (`4 / 10 / 20 cmd/s/player` at `20 / 30 / 60 Hz`), using Cloudflare's `20:1` inbound WS message billing ratio (`0` `setAlarm()` calls; hibernates at `0 GB-s` when idle/paused):

| Profile | Match Length | WS Up / Down (Player) | P2P Out / Player | Billed DO Reqs | Free-Tier Matches/Day | `QuotaDO` 80k / 40k Cap | Self-Hosted `/node` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| 20 Hz · 2P Lockstep (WS) | 15 min | 0.05 / 0.12 KB/s | 0.00 KB/s | 453 | 115 | 115 / 88 | 0 per-msg fees |
| 20 Hz · 4P Lockstep (P2P+WS) | 15 min | 0.05 / 0.16 KB/s | 5.30 KB/s | 904 | 110 | 88 / 44 | 0 per-msg fees |
| 30 Hz · 2P Rollback (WS) | 15 min | 0.15 / 0.28 KB/s | 0.00 KB/s | 1,369 | 73 | 58 / 29 | 0 per-msg fees |
| 30 Hz · 4P Rollback (P2P+WS) | 15 min | 0.15 / 0.38 KB/s | 10.17 KB/s | 2,736 | 36 | 29 / 14 | 0 per-msg fees |
| 60 Hz · 2P Rollback (WS) | 10 min | 0.25 / 0.53 KB/s | 0.00 KB/s | 1,575 | 63 | 50 / 25 | 0 per-msg fees |
| 60 Hz · 4P Rollback (P2P+WS) | 10 min | 0.25 / 0.73 KB/s | 21.03 KB/s | 3,148 | 31 | 25 / 12 | 0 per-msg fees |

- **Bug-bundle export RAM headroom:** `LockstepRoomCore.exportBugBundle()` uses `0.12 MB` estimated DO working set at `1,000` commands (`4.01 ms`) and `6.10 MB` at `50,000` commands (`78.39 ms`, ~60 min intense play), well inside the `128 MiB` DO isolate ceiling.
- **Full tables** (including `64x64 -> 512x512` `FlowField` / `SpatialGrid` RAM & rebuild timings and chaos soak verification via `npm run test:chaos`): see [`BENCHMARKS.md`](https://github.com/TerribleTurtle/ironstep/blob/main/packages/engine/BENCHMARKS.md).

---

## Subpath Reference (Zero Root Barrel)

`@terribleturtles/ironstep` intentionally exposes **no root `.` barrel** so server runtimes never leak into browser bundles and DOM/Worker globals never leak into headless servers.

| Subpath | Runtime Target | Contents & Allowed Dependencies |
| :--- | :--- | :--- |
| `@terribleturtles/ironstep/sim` | Pure / Any JS | Q10 fixed-point math, `xoshiro128**` `Prng` + `deriveSeed`, generational `u32` `entityHandle`, `1 B` `InputDeltaTracker`, `RollbackSnapshotRing`, `InputPredictor`, `PeerLinkState`, `RollbackNetMetrics`, `SyncTestReproBundle`, `DevBudgetWarning` types/defaults, 24-byte `StateDigest` FNV-1a hashing, `BaseSimConfig` (`tickHz: 20..60`), `SimModule`, `Timeline` (`16 MiB` default `maxTotalSnapshotBytes` ring budget), and headless `ReplayCodec` (`0` dependencies) |
| `@terribleturtles/ironstep/spatial` | Pure / Any JS | Optional deterministic octile Dijkstra `FlowField` (with bit-exact dirty-region `updateDirty()`) and hybrid sparse/dense 0-GC counting-sort `SpatialGrid` (`/sim` only) |
| `@terribleturtles/ironstep/protocol` | Headless Client & Server | Binary WebSocket & Catchup v3 framing (`u16 configByteLength`, opt-in LZ4 catch-up), opt-in LZ4 (`0x09`) & chunked `<= 512 KiB` (`0x0a`, up to `16 MiB`) snapshot upload framing, zero-copy peekers (`peekWsFrameOpcode`, `peekClientSnapshotUpload`, `materializeSingleFrameSnapshotUpload`), waiting-room & room-config frames, pure `Uint8Array` WebRTC signaling (`0x10`/`0x23`), DataChannel `K`-tick redundant input & canonical-blob tick-tail codecs (`0xd1..0xd5`), `sha256` snapshot-body hashing, `tickHz`-scaled intervals, and custom opcode hooks (`/sim` only; `0` browser globals, `0` DOM `RTC*` types) |
| `@terribleturtles/ironstep/runtime` | Browser & Web Worker | Shared `SimHost`, `WorkerRuntime` (`16 MiB` default snapshot ring budget, `TickClockPolicy`), `startSimWorker`, `startAsyncSimWorker` (FIFO-buffered async WASM bootstrap), `WorkerHost` (async `query()` RPC, `frameKind`/`onLiveTick`, confirmed `ev.hud`, opt-in Dev Budget Advisor `onBudgetWarning`), same-thread `DirectSimHost`, `RollbackDriver` (zero-GC ring, early peer hints with per-tick revision caps, Fixed/Chaos Sync-Test), `VisualErrorSmoother`, `ProceduralSoundEngine` (with speculative/confirmed rollback cue staging), automated desync repro kit (`replayBugBundle`, `runDeterminismCheck`, `createLocalReproBundle`), `PresentationDriver` + `lerpQ10ToFloat`, 3-buffer Transferable render bridge, and mobile touch/viewport/haptics primitives (`/sim` only; structural `*Like` types with `0` required DOM globals) |
| `@terribleturtles/ironstep/net` | Browser Client | `LockstepClient` (lobby, live config sync, opt-in `2–4P` P2P + WS commit authority & rate-limited early hints, auto-frozen desync bundles, opt-in P2P budget warning), `RtcPeerMesh` (glare-free unordered DataChannels, STUN + `resolveIceServers()`), `PeerLinkState` / `PeerLinkStatus` / `PeerLinkTransport`, `RollbackClockController`, `FifoDelayQueue` / `createImpairedOpenSocketFn`, `createLockstepHostBridge`, `createLockstepClientAdapter`, `resolveP2pPreference`, `summarizeNetTransport`, `browserSocket`, `TabTokenLease`, and `TickJitterBuffer` (`/sim` + `/protocol`) |
| `@terribleturtles/ironstep/cloudflare` | Cloudflare Workers | Hibernating SQLite `LockstepRoomDO` over `LockstepRoomCore` (`RoomLockstepAdapter`, `LobbyLaunchPolicy`, `sha256` snapshot-body consensus, authenticated slot-unicast WebRTC signaling relay, `PeerLinkTracker`), fail-closed daily `QuotaDO`, `roomEdgeRouter` (CSRF/Origin/token/`requireAuthOnRead` guards, security headers, `/api/*` 404 seal), and public auth/error `roomHelpers` (`cloudflare:workers` + `/sim` + `/protocol` + internal `room`; `0` ambient `Env`, `0` `setAlarm()`, `0` DOM `RTC*` types) |
| `@terribleturtles/ironstep/node` | Node.js / Bun / Self-Hosted | `LockstepRoomCore`, `NodeRoomServer` (`handleFetch`, `handleApiFetch`, `handleNodeRequest`, `checkRateLimit`, `requireAuthOnRead`, `trustedProxyHops`, `maxConnectedSpectators`, `withWsUpgrade`, `attachWebSocket`), `startNodeRoomHttpServer` (contained static/SPA + RFC 6455 WS server factory), `attachNodeHttpUpgrade` + `createRfc6455WebSocketAdapter` (0-dep RFC 6455 WS upgrade with unified strict `Host` validation, backpressure & Ping rate limits), `createDirectorySqliteRoomStorage` (hex-encoded room files immune to unauthenticated 404 DoS & FS collisions), `createSqliteRoomPort` / `openNodeSqliteRoomPort`, structural `NodeWebSocketLike`, and `createInMemoryPeerPair` (`node:*` + `/sim` + `/protocol` + internal `room`; `0` runtime dependencies, `0` DOM `RTC*` types) |

## Packaging & Verification Guarantees

- **Multi-target compiled `dist/`:** Four isolated `tsconfig.*.json` builds emit `.js` + `.d.ts` (`.js` relative declaration specifiers, `0` sourcemaps, `0` cross-runtime `.d.ts` leaks). Published tarballs strip workspace source conditions cleanly via `prepack`/`postpack`, and CI fails hard if `dist/` is missing.
- **Public API surface & isolated consumer locks:** Every exported symbol across all 7 subpaths is verified against `api-surface.txt`, and `boundary.test.ts` typechecks 4 isolated consumer environments (ES2022, pure Browser, pure Headless Node, and Cloudflare Workers) with zero leaked internal `../room/` types.
- **Chaos & external-consumer gates:** `npm run test:chaos` exercises `2–4` peers over virtual-clock RTT (`0–250 ms`), jitter (`0–60 ms`), `0–15%` P2P loss, burst stalls, reconnects, late-join, rewind storms, and `replayBugBundle()` fault verdicts; `boundary.test.ts` compiles and runs `examples/minimal-2p` against the stripped compiled `dist/` package in `--rollback`, `--lockstep`, and `--desync-demo` modes.

## License

MIT
