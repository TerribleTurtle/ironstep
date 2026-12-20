import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      miniflare: {
        bindings: {
          ENABLE_LEADERBOARDS: true,
        },
      },
    }),
  ],
  test: {
    name: 'workers',
    include: ['server/**/*.test.ts'],
  },
});
