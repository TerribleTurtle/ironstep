import { resolve } from 'node:path';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    conditions: ['workerd', 'worker', 'module', 'browser', 'development|production'],
  },
  plugins: [
    cloudflareTest({
      config: resolve(import.meta.dirname, 'cloudflare.config.ts'),
    }),
  ],
  test: {
    name: 'example:cloudflare-room',
    include: ['server/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
