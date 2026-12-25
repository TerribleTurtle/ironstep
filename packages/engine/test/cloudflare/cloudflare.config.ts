import { bindings, defineConfig, defineWorker, exports } from 'cf/config';
import * as entrypoint from './worker.ts' with { type: 'cf-worker' };

const workerExports = {
  RoomDO: exports.durableObject({ storage: 'sqlite' }),
  QuotaDO: exports.durableObject({ storage: 'sqlite' }),
};

const selfWorkerRef = defineWorker({
  name: 'ironstep-engine-test',
  compatibilityDate: '2026-12-20',
  entrypoint,
  exports: workerExports,
});

export default defineConfig({
  worker: {
    name: 'ironstep-engine-test',
    compatibilityDate: '2026-12-20',
    entrypoint,
    exports: workerExports,
    env: {
      ROOM_DO: bindings.durableObject({
        worker: selfWorkerRef,
        exportName: 'RoomDO',
      }),
      QUOTA_DO: bindings.durableObject({
        worker: selfWorkerRef,
        exportName: 'QuotaDO',
      }),
    },
  },
});
