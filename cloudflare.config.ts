import { bindings, defineConfig, defineWorker, exports } from 'cf/config';
import * as entrypoint from './server/index.ts' with { type: 'cf-worker' };

const workerExports = {
  RoomDO: exports.durableObject({ storage: 'sqlite' }),
  LeaderboardDO: exports.durableObject({ storage: 'sqlite' }),
};

const selfWorkerRef = defineWorker({
  name: 'pylonfall',
  compatibilityDate: '2026-12-19',
  entrypoint,
  exports: workerExports,
});

export default defineConfig({
  worker: {
    name: 'pylonfall',
    compatibilityDate: '2026-12-19',
    entrypoint,
    domains: ['pylonfall.terribleturtles.dev'],
    assets: {
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*', '/sim/*'],
    },
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: {
        enabled: true,
        headSamplingRate: 0.25,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.05,
      },
    },
    exports: workerExports,
    env: {
      ASSETS: bindings.assets(),
      ROOM_DO: bindings.durableObject({
        worker: selfWorkerRef,
        exportName: 'RoomDO',
      }),
      LEADERBOARD_DO: bindings.durableObject({
        worker: selfWorkerRef,
        exportName: 'LeaderboardDO',
      }),
      SIM_ARCHIVE_BUCKET: bindings.r2({
        name: 'pylonfall-sim-archive',
      }),
      ENABLE_LEADERBOARDS: bindings.json<boolean>(false),
    },
  },
});
