import { resolve } from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

interface SimArchiveBuilderModule {
  readonly buildHeadlessSimArchive: (options?: {
    readonly outDirs?: readonly string[];
    readonly freeze?: boolean;
  }) => Promise<unknown>;
}

function isSimArchiveBuilderModule(mod: unknown): mod is SimArchiveBuilderModule {
  return (
    typeof mod === 'object' &&
    mod !== null &&
    'buildHeadlessSimArchive' in mod &&
    typeof mod.buildHeadlessSimArchive === 'function'
  );
}

function headlessSimArchivePlugin(): Plugin {
  let emittedForClientBuild = false;
  return {
    name: 'pylonfall-headless-sim-archive',
    apply: 'build',
    buildStart() {
      if (this.environment.name === 'client') {
        emittedForClientBuild = false;
      }
    },
    async writeBundle(outputOptions) {
      if (this.environment.name !== 'client' || emittedForClientBuild) {
        return;
      }
      emittedForClientBuild = true;
      const distDir = resolve(import.meta.dirname, 'dist');
      const clientOutDir =
        outputOptions.dir !== undefined
          ? resolve(outputOptions.dir)
          : distDir;
      const outDirs =
        clientOutDir === distDir ? [distDir] : [distDir, clientOutDir];

      const builderUrl = new URL(
        './scripts/build-sim-archive.mjs',
        import.meta.url,
      ).href;
      const loaded: unknown = await import(builderUrl);
      if (!isSimArchiveBuilderModule(loaded)) {
        throw new Error('Invalid scripts/build-sim-archive.mjs module');
      }
      await loaded.buildHeadlessSimArchive({ outDirs });
    },
  };
}

export default defineConfig({
  plugins: [
    cloudflare({ viteEnvironment: { name: 'worker' } }),
    headlessSimArchivePlugin(),
  ],
  environments: {
    client: {
      build: {
        sourcemap: 'hidden',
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
      build: {
        sourcemap: 'hidden',
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: 'hidden',
  },
  worker: {
    format: 'es',
  },
});
