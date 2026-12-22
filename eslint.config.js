import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const ENGINE_PKG = '@terribleturtles/ironstep';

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
    'Deterministic sim modules must use @terribleturtles/ironstep/sim fixed-point or seeded PRNG helpers instead of floating-point Math.',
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
  'RTCPeerConnection',
  'RTCDataChannel',
];

const SERVER_FORBIDDEN_RTC_GLOBALS = [
  'RTCPeerConnection',
  'RTCDataChannel',
];

const SERVER_FORBIDDEN_RTC_GLOBAL_PROPS = ['globalThis', 'self'].flatMap((object) =>
  SERVER_FORBIDDEN_RTC_GLOBALS.map((property) => ({
    object,
    property,
    message: `Headless server modules must never reference browser WebRTC global ${object}.${property}.`,
  })),
);

const HEADLESS_FORBIDDEN_GLOBAL_PROPS = ['globalThis', 'self'].flatMap((object) =>
  HEADLESS_FORBIDDEN_BROWSER_GLOBALS.map((property) => ({
    object,
    property,
    message: `Headless modules must remain free of browser/network globals (never access ${object}.${property}).`,
  })),
);

const NO_ROOT_ENGINE_BARREL_PATTERN = {
  regex: `^${ENGINE_PKG}$`,
  message: `${ENGINE_PKG} has no root barrel; import an explicit subpath (/sim, /spatial, /protocol, /runtime, /net, /cloudflare, or /node).`,
};

const NO_RELATIVE_ENGINE_ESCAPE_PATTERN = {
  regex: '(?:^|/)packages/engine(?:/|$)',
  message: `Workspace apps must import ${ENGINE_PKG}/<subpath> by package name (never via relative paths into packages/engine/).`,
};

const CLIENT_SERVER_RESTRICTED_PATTERNS = [
  NO_ROOT_ENGINE_BARREL_PATTERN,
  {
    regex: '(?:^|/)server(?:/|$)',
    message: 'Client src/ modules must never import from server/.',
  },
  {
    group: [
      'cloudflare:workers',
      'cloudflare:*',
      'node:*',
      `${ENGINE_PKG}/cloudflare`,
      `${ENGINE_PKG}/cloudflare/**`,
      `${ENGINE_PKG}/node`,
      `${ENGINE_PKG}/node/**`,
    ],
    message:
      'Client and non-server engine modules must never import cloudflare:*, node:*, /cloudflare, or /node server modules.',
  },
  {
    regex: '(?:^|/)(?:cloudflare|node|room)(?:/|$)',
    message:
      'Client and non-server engine modules must never import /cloudflare, /node, or internal /room server modules.',
  },
];

const APP_CLIENT_RESTRICTED_PATTERNS = [
  ...CLIENT_SERVER_RESTRICTED_PATTERNS,
  NO_RELATIVE_ENGINE_ESCAPE_PATTERN,
];

const SERVER_HEADLESS_RESTRICTED_PATTERNS = [
  NO_ROOT_ENGINE_BARREL_PATTERN,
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
    group: [
      `${ENGINE_PKG}/runtime`,
      `${ENGINE_PKG}/runtime/**`,
      `${ENGINE_PKG}/net`,
      `${ENGINE_PKG}/net/**`,
    ],
    message:
      'Production server modules must never import browser Worker /runtime or browser-only /net subpaths.',
  },
  {
    regex: '(?:^|/)engine/runtime(?:/|$)',
    message:
      'Production server modules must never import browser Worker runtime modules.',
  },
  {
    regex: '(?:^|/)engine/net(?:/|$)',
    message:
      'Production server modules must never import browser-only networking modules.',
  },
  {
    regex: '(?:^|/)game/worker(?:\\.[^/]+)?$',
    message:
      'Production server modules must never import the browser Worker entrypoint src/game/worker.ts.',
  },
  {
    regex: '(?:^|/)game/net/(?:roomClient|roomOverlays)(?:\\.[^/]+)?$',
    message:
      'Production server modules must never import browser-only net clients (roomClient, roomOverlays).',
  },
];

const APP_SERVER_PROD_RESTRICTED_PATTERNS = [
  ...SERVER_PROD_RESTRICTED_PATTERNS,
  NO_RELATIVE_ENGINE_ESCAPE_PATTERN,
];

const SERVER_ENGINE_RESTRICTED_PATTERNS = [
  ...SERVER_PROD_RESTRICTED_PATTERNS,
  {
    regex: '(?:^|/)(?:apps|game)(?:/|$)',
    message:
      'packages/engine/src/cloudflare/ must remain genre-agnostic and never import from apps/ or game/.',
  },
  {
    regex: '(?:^|/)(?:spatial|runtime|net|node)(?:/|$)',
    message:
      'packages/engine/src/cloudflare/ must remain map-free and headless (only cloudflare:workers, ./ siblings, and ../sim, ../protocol, or ../room).',
  },
  {
    group: ['node:*'],
    message:
      'packages/engine/src/cloudflare/ must never import node:* modules.',
  },
  {
    regex: '^\\.\\./(?!(?:sim|protocol|room)(?:/|$))',
    message:
      'packages/engine/src/cloudflare/ may only import cloudflare:workers, sibling ./ modules, and ../sim/, ../protocol/, or ../room/.',
  },
];

const ROOM_CORE_RESTRICTED_PATTERNS = [
  ...SERVER_PROD_RESTRICTED_PATTERNS,
  {
    group: [
      'cloudflare:workers',
      'cloudflare:*',
      'node:*',
      `${ENGINE_PKG}/cloudflare`,
      `${ENGINE_PKG}/cloudflare/**`,
      `${ENGINE_PKG}/node`,
      `${ENGINE_PKG}/node/**`,
    ],
    message:
      'packages/engine/src/room/ must remain runtime-agnostic (0 cloudflare:*, 0 node:*, only ../sim, ../protocol, and ./ siblings).',
  },
  {
    regex: '(?:^|/)(?:apps|game|spatial|runtime|net|cloudflare|node)(?:/|$)',
    message:
      'packages/engine/src/room/ may only import sibling ./ modules, ../sim/, and ../protocol/.',
  },
  {
    regex: '^\\.\\./(?!(?:sim|protocol)(?:/|$))',
    message:
      'packages/engine/src/room/ may only import sibling ./ modules, ../sim/, and ../protocol/.',
  },
];

const NODE_ENGINE_RESTRICTED_PATTERNS = [
  ...SERVER_PROD_RESTRICTED_PATTERNS,
  {
    group: [
      'cloudflare:workers',
      'cloudflare:*',
      `${ENGINE_PKG}/cloudflare`,
      `${ENGINE_PKG}/cloudflare/**`,
    ],
    message:
      'packages/engine/src/node/ must never import cloudflare:* or /cloudflare Durable Object modules.',
  },
  {
    regex: '(?:^|/)(?:apps|game|spatial|runtime|net|cloudflare)(?:/|$)',
    message:
      'packages/engine/src/node/ may only import node:*, sibling ./ modules, ../sim/, ../protocol/, or ../room/.',
  },
  {
    regex: '^\\.\\./(?!(?:sim|protocol|room)(?:/|$))',
    message:
      'packages/engine/src/node/ may only import node:*, sibling ./ modules, ../sim/, ../protocol/, or ../room/.',
  },
];

const ENGINE_RESTRICTED_IMPORT_PATTERNS = [
  ...CLIENT_SERVER_RESTRICTED_PATTERNS,
  {
    regex: '(?:^|/)apps(?:/|$)',
    message: 'packages/engine/ must never import from apps/.',
  },
  {
    regex: '(?:^|/)game(?:/|$)',
    message: 'packages/engine/ must never import from game/.',
  },
  {
    regex: '(?:^|/)ui(?:/|$)',
    message: 'packages/engine/ must never import from ui/.',
  },
  {
    regex: '(?:^|/)main(?:\\.[^/]+)?$',
    message: 'packages/engine/ must never import main.ts.',
  },
  {
    group: ['pixi.js', 'pixi.js/**'],
    message: 'packages/engine/ must remain renderer-agnostic and never import pixi.js.',
  },
];

const PURE_SIM_RUNTIME_RESTRICTED_PATTERNS = [
  {
    regex: '(?:^|/)(?:runtime|net|protocol|cloudflare)(?:/|$)',
    message:
      'Pure sim and spatial modules must never import runtime, protocol, net, or cloudflare modules.',
  },
  {
    regex: '(?:^|/)worker(?:\\.[^/]+)?$',
    message: 'Pure sim modules must never import the Worker entrypoint src/game/worker.ts.',
  },
];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/.*/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    name: 'boundary/workspace-scripts',
    files: ['scripts/**/*.mjs', 'apps/*/scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    name: 'boundary/typescript-strict',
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
    name: 'boundary/apps-client-src',
    files: ['apps/*/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...APP_CLIENT_RESTRICTED_PATTERNS],
        },
      ],
    },
  },
  {
    name: 'boundary/engine-non-cloudflare',
    files: [
      'packages/engine/src/sim/**/*.ts',
      'packages/engine/src/spatial/**/*.ts',
      'packages/engine/src/protocol/**/*.ts',
      'packages/engine/src/net/**/*.ts',
      'packages/engine/src/runtime/**/*.ts',
    ],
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
    name: 'boundary/engine-sim',
    files: ['packages/engine/src/sim/**/*.ts'],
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
                'Core packages/engine/src/sim/ must stay map-free and never import optional /spatial.',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'boundary/engine-spatial',
    files: ['packages/engine/src/spatial/**/*.ts'],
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
    name: 'boundary/engine-protocol',
    files: ['packages/engine/src/protocol/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...ENGINE_RESTRICTED_IMPORT_PATTERNS,
            {
              regex: '(?:^|/)(?:net|runtime|spatial|cloudflare)(?:/|$)',
              message:
                'Headless packages/engine/src/protocol/ may only import from ../sim/ and sibling protocol modules.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        ...HEADLESS_FORBIDDEN_BROWSER_GLOBALS.map((name) => ({
          name,
          message: `Headless packages/engine/src/protocol/ modules must never reference browser/network global ${name}.`,
        })),
      ],
      'no-restricted-properties': ['error', ...HEADLESS_FORBIDDEN_GLOBAL_PROPS],
    },
  },
  {
    name: 'boundary/engine-net',
    files: ['packages/engine/src/net/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...ENGINE_RESTRICTED_IMPORT_PATTERNS,
            {
              regex: '(?:^|/)(?:runtime|spatial|cloudflare)(?:/|$)',
              message:
                'packages/engine/src/net/ may only import from ../sim/, ../protocol/, and sibling net modules.',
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
    name: 'boundary/engine-runtime',
    files: ['packages/engine/src/runtime/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...ENGINE_RESTRICTED_IMPORT_PATTERNS,
            {
              regex: '(?:^|/)(?:net|protocol|spatial|cloudflare)(?:/|$)',
              message:
                'packages/engine/src/runtime/ may only import from ../sim/ and sibling runtime modules.',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'boundary/apps-game-sim',
    files: ['apps/*/src/game/sim/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...APP_CLIENT_RESTRICTED_PATTERNS,
            {
              group: ['pixi.js', 'pixi.js/**'],
              message:
                'apps/*/src/game/sim/ must stay headless and pure (never import pixi.js, render, audio, ui, main, or server modules).',
            },
            {
              regex: '(?:^|/)(?:render|audio|ui|server)(?:/|$)|(?:^|/)main(?:\\.[^/]+)?$',
              message:
                'apps/*/src/game/sim/ must stay headless and pure (never import pixi.js, render, audio, ui, main, or server modules).',
            },
            ...PURE_SIM_RUNTIME_RESTRICTED_PATTERNS,
          ],
        },
      ],
    },
  },
  {
    name: 'boundary/apps-client-no-archive',
    files: [
      'apps/*/src/main.ts',
      'apps/*/src/ui/**/*.ts',
      'apps/*/src/game/render/**/*.ts',
      'apps/*/src/game/audio/**/*.ts',
      'apps/*/src/game/net/**/*.ts',
    ],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...APP_CLIENT_RESTRICTED_PATTERNS,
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
    name: 'boundary/pure-sim-determinism',
    files: [
      'packages/engine/src/sim/**/*.ts',
      'packages/engine/src/spatial/**/*.ts',
      'apps/*/src/game/sim/**/*.ts',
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
    name: 'boundary/server-headless',
    files: [
      'packages/engine/src/room/**/*.ts',
      'packages/engine/src/node/**/*.ts',
      'packages/engine/src/cloudflare/**/*.ts',
      'apps/*/server/**/*.ts',
      'apps/*/cloudflare.config.ts',
    ],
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
    name: 'boundary/apps-server-prod',
    files: ['apps/*/server/**/*.ts', 'apps/*/cloudflare.config.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...APP_SERVER_PROD_RESTRICTED_PATTERNS],
        },
      ],
      'no-restricted-globals': [
        'error',
        ...SERVER_FORBIDDEN_RTC_GLOBALS.map((name) => ({
          name,
          message: `Headless server modules must never reference browser WebRTC global ${name}.`,
        })),
      ],
      'no-restricted-properties': ['error', ...SERVER_FORBIDDEN_RTC_GLOBAL_PROPS],
    },
  },
  {
    name: 'boundary/engine-room',
    files: ['packages/engine/src/room/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...ROOM_CORE_RESTRICTED_PATTERNS],
        },
      ],
      'no-restricted-globals': [
        'error',
        ...HEADLESS_FORBIDDEN_BROWSER_GLOBALS.map((name) => ({
          name,
          message: `Runtime-agnostic packages/engine/src/room/ modules must never reference browser/network global ${name}.`,
        })),
      ],
      'no-restricted-properties': ['error', ...HEADLESS_FORBIDDEN_GLOBAL_PROPS],
    },
  },
  {
    name: 'boundary/engine-cloudflare',
    files: ['packages/engine/src/cloudflare/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...SERVER_ENGINE_RESTRICTED_PATTERNS],
        },
      ],
      'no-restricted-globals': [
        'error',
        ...SERVER_FORBIDDEN_RTC_GLOBALS.map((name) => ({
          name,
          message: `Headless /cloudflare modules must never reference browser WebRTC global ${name}.`,
        })),
      ],
      'no-restricted-properties': ['error', ...SERVER_FORBIDDEN_RTC_GLOBAL_PROPS],
    },
  },
  {
    name: 'boundary/engine-node',
    files: ['packages/engine/src/node/**/*.ts'],
    ignores: ['**/*.test.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...NODE_ENGINE_RESTRICTED_PATTERNS],
        },
      ],
      'no-restricted-globals': [
        'error',
        ...SERVER_FORBIDDEN_RTC_GLOBALS.map((name) => ({
          name,
          message: `Headless /node modules must never reference browser WebRTC global ${name}.`,
        })),
      ],
      'no-restricted-properties': ['error', ...SERVER_FORBIDDEN_RTC_GLOBAL_PROPS],
    },
  },
);
