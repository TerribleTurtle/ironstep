import { defaultClientConditions } from 'vite';
import { defineConfig } from 'vitest/config';

export const UNIT_TEST_INCLUDE_GLOBS = [
  'packages/engine/src/{sim,spatial,protocol,runtime,net,room,node}/**/*.test.ts',
  'packages/engine/src/*.test.ts',
  'packages/eslint-config-determinism/**/*.test.ts',
  'apps/*/src/**/*.test.ts',
] as const;

export default defineConfig({
  resolve: {
    conditions: ['@terribleturtles/source', ...defaultClientConditions],
  },
  ssr: {
    noExternal: ['@terribleturtles/ironstep'],
    resolve: {
      conditions: ['@terribleturtles/source', ...defaultClientConditions],
      externalConditions: ['@terribleturtles/source', 'node', 'module-sync'],
    },
  },
  test: {
    name: 'unit',
    environment: 'node',
    server: {
      deps: {
        inline: ['@terribleturtles/ironstep'],
      },
    },
    include: [...UNIT_TEST_INCLUDE_GLOBS],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'packages/engine/src/cloudflare/**',
    ],
    fileParallelism: process.env.CI !== 'true',
    testTimeout: 15_000,
  },
});
