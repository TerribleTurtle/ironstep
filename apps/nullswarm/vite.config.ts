import { cloudflare } from '@cloudflare/vite-plugin';
import { defaultClientConditions, defineConfig } from 'vite';

const SOURCE_CONDITION = '@terribleturtles/source';

export default defineConfig(({ command }) => {
  const isServe = command === 'serve';
  return {
    plugins: [cloudflare({ viteEnvironment: { name: 'worker' } })],
    ...(isServe
      ? {
          resolve: {
            conditions: [SOURCE_CONDITION, ...defaultClientConditions],
          },
        }
      : {}),
    environments: {
      client: {
        ...(isServe
          ? {
              resolve: {
                conditions: [SOURCE_CONDITION, ...defaultClientConditions],
              },
            }
          : {}),
        build: {
          sourcemap: false,
          rolldownOptions: {
            output: {
              codeSplitting: {
                groups: [
                  {
                    name: 'pixi',
                    test: /[\\/]node_modules[\\/](pixi\.js|@pixi)[\\/]/,
                    entriesAware: true,
                    entriesAwareMergeThreshold: 40_000,
                    priority: 10,
                  },
                ],
              },
            },
          },
        },
      },
      worker: {
        ...(isServe
          ? {
              resolve: {
                conditions: [
                  SOURCE_CONDITION,
                  'workerd',
                  'worker',
                  'module',
                  'browser',
                  'development|production',
                ],
              },
            }
          : {}),
        build: {
          sourcemap: 'hidden',
        },
      },
    },
    build: {
      target: 'es2022',
      sourcemap: false,
    },
    worker: {
      format: 'es',
    },
  };
});
