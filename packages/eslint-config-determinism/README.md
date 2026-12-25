# `@terribleturtles/eslint-config-determinism`

Zero-dependency ESLint flat-config preset (`ESLint >= 9`) that guards deterministic lockstep and rollback simulation modules using built-in ESLint rules (`no-restricted-globals`, `no-restricted-properties`, `no-restricted-syntax`).

## Install

> **Pre-publish status:** Not yet published to the public npm registry. Until the initial `0.x` npm release, pack from this monorepo (`npm pack -w packages/eslint-config-determinism`) and install the `.tgz` locally, or reference it as a workspace devDependency.

Once published to npm (upcoming):

```bash
npm install -D @terribleturtles/eslint-config-determinism
```

## Usage (`eslint.config.js`)

Use **either** the default preset **or** `createDeterminismConfig(...)` with custom globs (do not register both for the same files):

### Option A: Default preset (`**/sim/**` and `**/spatial/**`)

```js
import determinism from '@terribleturtles/eslint-config-determinism';
import tseslint from 'typescript-eslint'; // for TypeScript projects

export default [
  ...tseslint.configs.recommended,
  // Targets `**/sim/**/*.{js,mjs,cjs,ts,mts,cts}` and `**/spatial/**/*.{js,mjs,cjs,ts,mts,cts}`
  // (ignoring `*.test.*` / `*.spec.*`)
  determinism,
];
```

### Option B: Custom paths or options

```js
import { createDeterminismConfig } from '@terribleturtles/eslint-config-determinism';
import tseslint from 'typescript-eslint'; // for TypeScript projects

export default [
  ...tseslint.configs.recommended,
  createDeterminismConfig({
    name: 'my-game/sim-determinism',
    files: ['src/game/sim/**/*.ts', 'src/game/spatial/**/*.ts'],
    ignores: ['**/*.test.ts'],
  }),
];
```

## What It Catches

| Category | Blocked APIs / Syntax | Deterministic Alternative |
| :--- | :--- | :--- |
| **Floating-point, random & computed `Math`** | `Math.random`, `Math.sin/cos/tan/atan2`, `Math.pow/exp/log/sqrt/cbrt/hypot`, `Math.fround`, `**`/`**=`, and computed `Math[...]` access (`Math['random']()`) | Integer `Math.*` (`Math.imul`, `Math.min`, `Math.max`, `Math.abs`, `Math.trunc`, `Math.clz32`), Q10 fixed-point helpers (`@terribleturtles/ironstep/sim`), and seeded `Prng` |
| **Float typed arrays** | `Float32Array`, `Float64Array` (bare and via `globalThis`/`self`/`global`) | Fixed-point `Int32Array` / `Uint32Array` / `Int16Array` / `Uint8Array` SoA storage |
| **Wall-clock time** | `Date`, `Date.now()`, `new Date()`, `performance.now()`, `Temporal` | Simulation `tick` counter (`tick / tickHz`) |
| **Async code & timers** | `async` functions/arrows, `for await`, `Promise`, `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`, `requestAnimationFrame`, `requestIdleCallback` | Synchronous tick-scheduled queues stepped inside `sim.step(tick, commands)` |
| **Non-canonical serialization** | `JSON.stringify()`, `JSON.parse()` | `BinaryWriter` / `BinaryReader` or `ReplayCodec` |
| **Unguarded sorting & iteration** | `arr.sort()`, `arr.toSorted()` with 0 arguments, and `for..in` loops | Explicit numeric/tie-broken comparator `arr.sort((a, b) => a - b)` and indexed loops / deterministic arrays |
| **Host locale & GC-sensitive APIs** | `Intl`, `toLocaleString()`, `toLocaleLowerCase()`, `toLocaleUpperCase()`, `localeCompare()`, `WeakRef`, `FinalizationRegistry` | Explicit ASCII / numeric formatting outside `sim/` and deterministic pools |
| **Non-deterministic entropy** | `crypto.randomUUID()`, `crypto.getRandomValues()`, `crypto.subtle` | Monotonic counters or seeded `Prng` / `deriveSeed` |
| **Browser & Node host globals** | `window`, `document`, `localStorage`, `sessionStorage`, `fetch`, `WebSocket`, `XMLHttpRequest`, `BroadcastChannel`, `RTCPeerConnection`, `RTCDataChannel`, `navigator`, `location`, `history`, `indexedDB`, `global`, `process` (bare and on `globalThis`/`self`/`global`) | Keep rendering, audio, storage, networking, and host env outside `sim/` and `spatial/` |

## License

MIT
