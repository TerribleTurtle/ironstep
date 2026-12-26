import { defaultClientConditions } from 'vite';
import { defineConfig } from 'vitest/config';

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
    name: 'wasm-sim',
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/target/**'],
    testTimeout: 60_000,
  },
});
