import { bindings, defineConfig, defineWorker, exports } from 'cf/config';
import * as entrypoint from './server/index.ts' with { type: 'cf-worker' };

const workerExports = {
  RoomDO: exports.durableObject({ storage: 'sqlite' }),
  QuotaDO: exports.durableObject({ storage: 'sqlite' }),
};

const selfWorkerRef = defineWorker({
  name: 'nullswarm',
  compatibilityDate: '2026-12-20',
  entrypoint,
  exports: workerExports,
});

export default defineConfig({
  worker: {
    name: 'nullswarm',
    compatibilityDate: '2026-12-20',
    entrypoint,
    domains: ['nullswarm.terribleturtles.dev'],
    assets: {
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*'],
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
      QUOTA_DO: bindings.durableObject({
        worker: selfWorkerRef,
        exportName: 'QuotaDO',
      }),
      JOIN_RATE_LIMITER: bindings.rateLimit({
        namespace: '2001',
        simple: {
          limit: 12,
          period: 60,
        },
      }),
      ROOM_API_RATE_LIMITER: bindings.rateLimit({
        namespace: '2002',
        simple: {
          limit: 60,
          period: 60,
        },
      }),
      DAILY_BILLED_REQUEST_CAP: bindings.json<number>(40000),
      DAILY_ROOMS_PER_IP_CAP: bindings.json<number>(20),
    },
  },
});
