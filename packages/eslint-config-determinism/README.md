# `@terribleturtles/eslint-config-determinism`

Zero-dependency ESLint flat-config preset (`ESLint >= 9`) that guards deterministic lockstep and rollback simulation modules using built-in ESLint rules (`no-restricted-globals`, `no-restricted-properties`, `no-restricted-syntax`).

## Install

```bash
npm install -D @terribleturtles/eslint-config-determinism
```

## Usage (`eslint.config.js`)

```js
import determinism, {
  createDeterminismConfig,
} from '@terribleturtles/eslint-config-determinism';
import tseslint from 'typescript-eslint'; // for TypeScript projects

export default [
  ...tseslint.configs.recommended,
  // Default: targets `**/sim/**/*.{js,mjs,cjs,ts,mts,cts}` (ignoring `*.test.*` / `*.spec.*`)
  determinism,

  // Or target custom directories:
  createDeterminismConfig({
    name: 'my-game/sim-determinism',
    files: ['src/game/sim/**/*.ts'],
    ignores: ['**/*.test.ts'],
  }),
];
```

## What It Catches

| Category | Blocked APIs | Deterministic Alternative |
| :--- | :--- | :--- |
| **Floating-point & random `Math.*`** | `Math.random`, `Math.sin/cos/tan/atan2`, `Math.pow/exp/log/sqrt/cbrt/hypot`, `Math.fround`, etc. | Integer `Math.*` (`Math.imul`, `Math.min`, `Math.max`, `Math.trunc`), Q10 fixed-point helpers (`@terribleturtles/ironstep/sim`), and seeded `Prng` |
| **Wall-clock time** | `Date`, `Date.now()`, `new Date()`, `performance.now()` | Simulation `tick` counter (`tick / tickHz`) |
| **Non-canonical serialization** | `JSON.stringify()`, `JSON.parse()` | `BinaryWriter` / `BinaryReader` or `ReplayCodec` |
| **Unguarded sorting** | `arr.sort()`, `arr.toSorted()` with 0 arguments | Explicit numeric/tie-broken comparator `arr.sort((a, b) => a - b)` |
| **Host locale APIs** | `Intl`, `toLocaleString()`, `toLocaleLowerCase()`, `toLocaleUpperCase()`, `localeCompare()` | Explicit ASCII / numeric formatting outside the sim |
| **Non-deterministic entropy** | `crypto.randomUUID()`, `crypto.getRandomValues()`, `crypto.subtle` | Monotonic counters or seeded `Prng` / `deriveSeed` |
| **Async timers & microtasks** | `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`, `requestAnimationFrame`, `requestIdleCallback` | Tick-scheduled queues stepped inside `sim.step(tick, commands)` |
| **Browser & network globals** | `window`, `document`, `localStorage`, `sessionStorage`, `fetch`, `WebSocket`, `XMLHttpRequest`, `BroadcastChannel`, `RTCPeerConnection`, `RTCDataChannel`, `navigator`, `location`, `history`, `indexedDB` (including `globalThis.*` / `self.*`) | Keep rendering, audio, storage, and networking outside `sim/` |

## License

MIT
