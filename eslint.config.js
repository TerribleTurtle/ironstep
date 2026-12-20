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
  message: 'Deterministic sim modules must use src/engine/sim/fixed.ts or seeded PRNG instead of floating-point Math helpers.',
}));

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
    files: ['src/engine/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../game', '../game/**', '../../game', '../../game/**', '**/game/**'],
              message: 'src/engine/ must never import from src/game/.',
            },
            {
              group: ['../ui', '../ui/**', '../../ui', '../../ui/**', '**/ui/**'],
              message: 'src/engine/ must never import from src/ui/.',
            },
            {
              group: [
                '../main',
                '../main.*',
                '../../main',
                '../../main.*',
                '../../../main',
                '../../../main.*',
                '**/src/main',
                '**/src/main.*',
              ],
              message: 'src/engine/ must never import src/main.ts.',
            },
            {
              group: [
                '../../server',
                '../../server/**',
                '../../../server',
                '../../../server/**',
                '**/server/**',
              ],
              message: 'src/engine/ must never import from server/.',
            },
            {
              group: ['pixi.js', 'pixi.js/**'],
              message: 'src/engine/ must remain renderer-agnostic and never import pixi.js.',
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
            {
              group: [
                'pixi.js',
                'pixi.js/**',
                '../render',
                '../render/**',
                '**/game/render/**',
                '../audio',
                '../audio/**',
                '**/game/audio/**',
                '../../ui',
                '../../ui/**',
                '**/ui/**',
                '../../server',
                '../../server/**',
                '../../../server',
                '../../../server/**',
                '**/server/**',
                '../../main',
                '../../main.*',
                '../../../main',
                '../../../main.*',
                '**/src/main',
                '**/src/main.*',
              ],
              message:
                'src/game/sim/ must stay headless and pure (never import pixi.js, render, audio, ui, main, or server modules).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/engine/sim/**/*.ts', 'src/game/sim/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        ...SIM_FORBIDDEN_MATH_PROPS,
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
          message: 'Deterministic sim state must use binary serialization, never JSON.stringify().',
        },
        {
          object: 'JSON',
          property: 'parse',
          message: 'Deterministic sim state must use binary deserialization, never JSON.parse().',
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
          patterns: [
            {
              group: [
                'pixi.js',
                'pixi.js/**',
                '**/game/render/**',
                '**/game/audio/**',
                '**/ui/**',
                '../src/main',
                '../src/main.*',
                '**/src/main',
                '**/src/main.*',
              ],
              message:
                'Cloudflare Worker and RoomDO modules must remain headless and never import PixiJS, audio, or browser UI modules.',
            },
          ],
        },
      ],
    },
  },
);
