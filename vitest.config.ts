import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      './vitest.unit.config.ts',
      './vitest.workers.config.ts',
      './apps/nullswarm/vitest.workers.config.ts',
    ],
  },
});
