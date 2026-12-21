import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const SIM_FORBIDDEN_MATH_PROPS = [
  'random',
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'atan2',
  'pow',
  'exp',
  'log',
  'log2',
  'log10',
  'sqrt',
].map((property) => ({
  object: 'Math',
  property,
  message:
    'Deterministic sim modules must use src/engine/sim/fixed.ts or seeded PRNG instead of floating-point Math helpers.',
}));

const HEADLESS_FORBIDDEN_BROWSER_GLOBALS = [
  'window',
  'document',
  'localStorage',
  'sessionStorage',
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'BroadcastChannel',
];

const HEADLESS_FORBIDDEN_GLOBAL_PROPS = ['globalThis', 'self'].flatMap((object) =>
  HEADLESS_FORBIDDEN_BROWSER_GLOBALS.map((property) => ({
    object,
    property,
    message: `Headless modules must remain free of browser/network globals (never access ${object}.${property}).`,
  })),
);

const CLIENT_SERVER_RESTRICTED_PATTERNS = [
  {
    regex: '(?:^|/)server(?:/|$)',
    message: 'Client src/ modules must never import from server/.',
  },
  {
    group: ['cloudflare:workers', 'cloudflare:*'],
    message: 'Client src/ modules must never import cloudflare:* runtime modules.',
  },
];

const SERVER_HEADLESS_RESTRICTED_PATTERNS = [
  {
    group: ['pixi.js', 'pixi.js/**'],
    message:
      'Cloudflare Worker and Durable Object modules must remain headless and never import PixiJS, audio, or browser UI modules.',
  },
  {
    regex: '(?:^|/)(?:game/render|game/audio|ui)(?:/|$)|(?:^|/)main(?:\\.[^/]+)?$',
    message:
      'Cloudflare Worker and Durable Object modules must remain headless and never import PixiJS, audio, or browser UI modules.',
  },
];

const SERVER_PROD_RESTRICTED_PATTERNS = [
  ...SERVER_HEADLESS_RESTRICTED_PATTERNS,
  {
    regex: '(?:^|/)engine/runtime(?:/|$)',
    message:
      'Production server modules must never import browser Worker runtime modules from src/engine/runtime/.',
  },
  {
    regex: '(?:^|/)engine/net(?:/|$)',
    message:
      'Production server modules must never import browser-only networking modules from src/engine/net/.',
  },
  {
    regex: '(?:^|/)game/worker(?:\\.[^/]+)?$',
    message:
      'Production server modules must never import the browser Worker entrypoint src/game/worker.ts.',
  },
  {
    regex:
      '(?:^|/)game/net/(?:roomClient|browserSocket|tabTokenLease|jitterBuffer|roomOverlays)(?:\\.[^/]+)?$',
    message:
      'Production server modules must never import browser-only net clients (roomClient, browserSocket, tabTokenLease, jitterBuffer, roomOverlays).',
  },
];

const SERVER_ENGINE_RESTRICTED_PATTERNS = [
  ...SERVER_PROD_RESTRICTED_PATTERNS,
  {
    regex: '(?:^|/)game(?:/|$)',
    message: 'server/engine/ must remain genre-agnostic and never import from src/game/.',
  },
  {
    regex: '(?:^|/)engine/spatial(?:/|$)',
    message: 'server/engine/ must remain map-free and never import from src/engine/spatial/.',
  },
  {
    regex: '^\\.\\./(?!\\.\\./src/engine/(?:sim|protocol)(?:/|$))',
    message:
      'server/engine/ may only import cloudflare:workers, sibling ./ modules, and src/engine/{sim,protocol}/ (never app-level server/*.ts).',
  },
];

const ENGINE_RESTRICTED_IMPORT_PATTERNS = [
  ...CLIENT_SERVER_RESTRICTED_PATTERNS,
  {
    regex: '(?:^|/)game(?:/|$)',
    message: 'src/engine/ must never import from src/game/.',
  },
  {
    regex: '(?:^|/)ui(?:/|$)',
    message: 'src/engine/ must never import from src/ui/.',
  },
  {
    regex: '(?:^|/)main(?:\\.[^/]+)?$',
    message: 'src/engine/ must never import src/main.ts.',
  },
  {
    group: ['pixi.js', 'pixi.js/**'],
    message: 'src/engine/ must remain renderer-agnostic and never import pixi.js.',
  },
];

const PURE_SIM_RUNTIME_RESTRICTED_PATTERNS = [
  {
    regex: '(?:^|/)(?:runtime|net|protocol)(?:/|$)',
    message:
      'Pure sim and spatial modules must never import runtime, protocol, or net modules.',
  },
  {
    regex: '(?:^|/)worker(?:\\.[^/]+)?$',
    message: 'Pure sim modules must never import the Worker entrypoint src/game/worker.ts.',
  },
];

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'coverage/**',
      '.cloudflare/**',
      '.cf/**',
      '.wrangler/**',
      '.agents/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.worker,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-assertions': [
        'error',
        { assertionStyle: 'never' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...CLIENT_SERVER_RESTRICTED_PATTERNS],
        },
      ],
    },
  },
  {
    files: ['src/engine/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...ENGINE_RESTRICTED_IMPORT_PATTERNS],
        },
      ],
    },
  },
  {
    files: ['src/engine/sim/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...ENGINE_RESTRICTED_IMPORT_PATTERNS,
            ...PURE_SIM_RUNTIME_RESTRICTED_PATTERNS,
            {
              regex: '(?:^|/)spatial(?:/|$)',
              message:
                'Core src/engine/sim/ must stay map-free and never import optional src/engine/spatial/.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/engine/spatial/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...ENGINE_RESTRICTED_IMPORT_PATTERNS,
            ...PURE_SIM_RUNTIME_RESTRICTED_PATTERNS,
          ],
        },
      ],
    },
  },
  {
    files: ['src/engine/protocol/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...ENGINE_RESTRICTED_IMPORT_PATTERNS,
            {
              regex: '(?:^|/)(?:net|runtime|spatial)(?:/|$)',
              message:
                'Headless src/engine/protocol/ may only import from src/engine/sim/ and sibling protocol modules.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        ...HEADLESS_FORBIDDEN_BROWSER_GLOBALS.map((name) => ({
          name,
          message: `Headless src/engine/protocol/ modules must never reference browser/network global ${name}.`,
        })),
      ],
      'no-restricted-properties': ['error', ...HEADLESS_FORBIDDEN_GLOBAL_PROPS],
    },
  },
  {
    files: ['src/engine/net/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...ENGINE_RESTRICTED_IMPORT_PATTERNS,
            {
              regex: '(?:^|/)(?:runtime|spatial)(?:/|$)',
              message:
                'src/engine/net/ may only import from src/engine/{sim,protocol}/ and sibling net modules.',
            },
            {
              regex: '(?:^|/)archiveEntry(?:\\.[^/]+)?$',
              message:
                'Browser net modules must never import archived headless sim entrypoints.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/engine/runtime/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...ENGINE_RESTRICTED_IMPORT_PATTERNS,
            {
              regex: '(?:^|/)(?:net|protocol|spatial)(?:/|$)',
              message:
                'src/engine/runtime/ may only import from src/engine/sim/ and sibling runtime modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/game/sim/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...CLIENT_SERVER_RESTRICTED_PATTERNS,
            {
              group: ['pixi.js', 'pixi.js/**'],
              message:
                'src/game/sim/ must stay headless and pure (never import pixi.js, render, audio, ui, main, or server modules).',
            },
            {
              regex: '(?:^|/)(?:render|audio|ui|server)(?:/|$)|(?:^|/)main(?:\\.[^/]+)?$',
              message:
                'src/game/sim/ must stay headless and pure (never import pixi.js, render, audio, ui, main, or server modules).',
            },
            ...PURE_SIM_RUNTIME_RESTRICTED_PATTERNS,
          ],
        },
      ],
    },
  },
  {
    files: [
      'src/main.ts',
      'src/ui/**/*.ts',
      'src/game/render/**/*.ts',
      'src/game/audio/**/*.ts',
      'src/game/net/**/*.ts',
    ],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...CLIENT_SERVER_RESTRICTED_PATTERNS,
            {
              regex: '(?:^|/)archiveEntry(?:\\.[^/]+)?$',
              message:
                'Client main-thread UI, renderer, audio, and net modules must never import archived headless sim entrypoints.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      'src/engine/sim/**/*.ts',
      'src/engine/spatial/**/*.ts',
      'src/game/sim/**/*.ts',
    ],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...HEADLESS_FORBIDDEN_BROWSER_GLOBALS.map((name) => ({
          name,
          message: `Deterministic sim modules must remain pure and headless (never reference browser global ${name}).`,
        })),
      ],
      'no-restricted-properties': [
        'error',
        ...SIM_FORBIDDEN_MATH_PROPS,
        ...HEADLESS_FORBIDDEN_GLOBAL_PROPS,
        {
          object: 'Date',
          property: 'now',
          message: 'Deterministic sim modules must use tick counters, never wall-clock Date.now().',
        },
        {
          object: 'performance',
          property: 'now',
          message: 'Deterministic sim modules must not call performance.now().',
        },
        {
          object: 'JSON',
          property: 'stringify',
          message:
            'Deterministic sim state must use binary serialization, never JSON.stringify().',
        },
        {
          object: 'JSON',
          property: 'parse',
          message:
            'Deterministic sim state must use binary deserialization, never JSON.parse().',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'NewExpression[callee.name="Date"]',
          message: 'Deterministic sim modules must not instantiate Date.',
        },
      ],
    },
  },
  {
    files: ['server/**/*.ts', 'cloudflare.config.ts'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
      },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...SERVER_HEADLESS_RESTRICTED_PATTERNS],
        },
      ],
    },
  },
  {
    files: ['server/**/*.ts', 'cloudflare.config.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...SERVER_PROD_RESTRICTED_PATTERNS],
        },
      ],
    },
  },
  {
    files: ['server/engine/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...SERVER_ENGINE_RESTRICTED_PATTERNS],
        },
      ],
    },
  },
);
