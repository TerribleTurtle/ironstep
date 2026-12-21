import { resolve } from 'node:path';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export const NULLSWARM_WORKERS_TEST_INCLUDE_GLOBS = [
  'apps/nullswarm/server/**/*.test.ts',
] as const;

export default defineConfig({
  root: resolve(import.meta.dirname, '../..'),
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
      config: resolve(import.meta.dirname, 'cloudflare.config.ts'),
    }),
  ],
  test: {
    name: 'workers:nullswarm',
    include: [...NULLSWARM_WORKERS_TEST_INCLUDE_GLOBS],
    exclude: ['**/node_modules/**', '**/dist/**'],
    fileParallelism: process.env.CI !== 'true',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
