import { resolve } from 'node:path';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export const PYLONFALL_WORKERS_TEST_INCLUDE_GLOBS = [
  'apps/pylonfall/server/**/*.test.ts',
] as const;

export default defineConfig({
  resolve: {
    conditions: [
      '@terribleturtles/source',
      'workerd',
      'worker',
      'module',
      'browser',
      'development|production',
    ],
  },
  plugins: [
    cloudflareTest({
      config: resolve(import.meta.dirname, 'apps/pylonfall/cloudflare.config.ts'),
      miniflare: {
        bindings: {
          ENABLE_LEADERBOARDS: true,
        },
      },
    }),
  ],
  test: {
    name: 'workers:pylonfall',
    include: [...PYLONFALL_WORKERS_TEST_INCLUDE_GLOBS],
    exclude: ['**/node_modules/**', '**/dist/**'],
    fileParallelism: process.env.CI !== 'true',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
