import { createDeterminismConfig } from '@terribleturtles/eslint-config-determinism';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**'] },
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  createDeterminismConfig({
    name: 'browser-worker-canvas/sim-determinism',
    files: ['src/sim/**/*.ts'],
  }),
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@terribleturtles/ironstep$',
              message: '@terribleturtles/ironstep has no root barrel; import an explicit subpath.',
            },
            {
              group: [
                '@terribleturtles/ironstep/node',
                '@terribleturtles/ironstep/cloudflare',
                'node:*',
                'cloudflare:*',
              ],
              message: 'Browser src/ must not import server subpaths, node:*, or cloudflare:*.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['server/index.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@terribleturtles/ironstep$',
              message: '@terribleturtles/ironstep has no root barrel; import an explicit subpath.',
            },
            {
              group: [
                '@terribleturtles/ironstep/runtime',
                '@terribleturtles/ironstep/net',
                '@terribleturtles/ironstep/cloudflare',
              ],
              message: 'Headless /node server must not import browser /runtime, /net, or /cloudflare.',
            },
          ],
        },
      ],
    },
  },
);
