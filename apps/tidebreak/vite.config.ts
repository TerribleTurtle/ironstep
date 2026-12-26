import { defaultClientConditions, defineConfig } from 'vite';

const SOURCE_CONDITION = '@terribleturtles/source';

export default defineConfig(({ command }) => {
  const isServe = command === 'serve';
  return {
    ...(isServe
      ? {
          resolve: {
            conditions: [SOURCE_CONDITION, ...defaultClientConditions],
          },
          server: {
            proxy: {
              '/api': {
                target: 'http://127.0.0.1:8790',
                ws: true,
              },
            },
          },
        }
      : {}),
    worker: {
      format: 'es',
    },
    build: {
      target: 'es2022',
      sourcemap: false,
    },
  };
});
