import { createDeterminismConfig } from '@terribleturtles/eslint-config-determinism';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', '.cloudflare/**', '.cf/**', '.wrangler/**'] },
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
    name: 'cloudflare-room/sim-determinism',
    files: ['src/sim/**/*.ts'],
  }),
  {
    files: ['server/**/*.ts', 'cloudflare.config.ts'],
    ignores: ['**/*.test.ts'],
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
                '@terribleturtles/ironstep/node',
                'node:*',
              ],
              message:
                'Cloudflare Worker/DO modules must stay headless and never import /runtime, /net, /node, or node:*.',
            },
          ],
        },
      ],
    },
  },
);
