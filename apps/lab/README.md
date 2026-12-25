# Ironstep Network, Rollback & Desync Lab (`apps/lab`)

Zero-art 2D Canvas + compact telemetry sandbox consuming `@terribleturtles/ironstep/*` strictly by package name to inspect latency, rollback, WebRTC P2P, Dev Budget Advisor warnings, and in-page `replayBugBundle()` desync verdicts.

## Commands

```bash
# Instant in-page 2P sandbox (Vite dev server)
npm run dev -w apps/lab

# Optional local /node server for 2-tab live WebSocket + WebRTC P2P testing
npm run server -w apps/lab

# Build static dist/ and run the fast Chrome smoke check (~3 s)
npm run build:vite -w apps/lab && npm run test:smoke -w apps/lab

# Run full 2-tab real-Chrome WebRTC verification (TURN resolveIceServers, 8 s NAT fallback, P2P tick-gossip mismatch recovery)
node apps/lab/scripts/smoke-lab.mjs --webrtc
```

## Features

- **In-Page 2P Sandbox (default):** Runs two live `LockstepClient` + `DirectSimHost` instances over a deterministic seeded, configurable `20 Hz` / `30 Hz` FIFO binary relay (`VirtualLabRelay`) with real-time **RTT (`0–300 ms`)**, **Jitter (`0–100 ms`)**, and **P2P Loss (`0–25%`)** sliders.
- **Live 2-Tab `/node` Mode:** Switch Topology to **Live 2-Tab** (or open `?mode=live&room=lab-room&sync=rollback&p2p=1`) against `apps/lab/server/index.ts` (`NodeRoomServer` + `:memory:` SQLite + RFC 6455 WS upgrade), with slot-parameterized local/remote ghost rings and live WebSocket + WebRTC DataChannel impairment controls.
- **Sync, Tick Rate & Delay Controls:** Toggle **Rollback** vs. **Lockstep**, **20 Hz** (strategy) vs. **30 Hz** (action), `autoInputDelay`, Direct P2P, and local Autopilot (or steer directly with `WASD` / Arrow keys).
- **Confirmed Ghost Rings, Sparklines & Dev Budget Advisor:** Renders true confirmed-tick ghost rings from `ev.hud`, plots RTT, decaying per-frame peak rollback depth, prediction lead, and `step()` ms against the `60%` tick-budget reference line, and wires `onBudgetWarning` with a **Simulate Budget Spike** demo trigger.
- **1-Click Desync Inspector:** **Inject Desync** schedules durable local drift on the active slot, pauses on the heartbeat `desyncAlert` + auto-frozen `ClientDiagnosticBugBundle`, runs `replayBugBundle()` in-page, and displays the verdict, diverging subsystem (`players`), and digest comparison JSON.
