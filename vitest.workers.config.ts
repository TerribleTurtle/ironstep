import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
    }),
  ],
  test: {
    name: 'workers',
    include: ['server/**/*.test.ts'],
  },
});
