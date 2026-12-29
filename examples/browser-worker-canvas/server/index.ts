import { resolve } from 'node:path';
import process from 'node:process';
import {
  NodeRoomServer,
  openNodeSqliteRoomPort,
  startNodeRoomHttpServer,
} from '@terribleturtles/ironstep/node';
import {
  LOCKSTEP_MATCH_ACTIVE,
  parseBaseJoinRoomRequest,
} from '@terribleturtles/ironstep/protocol';
import type { BaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import { FIELD_PROTOCOL } from '../src/protocol.js';
import type { FieldDigestSlotLabel } from '../src/protocol.js';
import {
  DEFAULT_FIELD_CONFIG,
  FIELD_CMD_CODEC,
  FIELD_SIM_VERSION,
  FIELD_TICK_HZ,
  inspectFieldSnapshotHeader,
} from '../src/sim/fieldSim.js';
import type { FieldCmd, FieldConfig } from '../src/sim/fieldSim.js';

export interface StartedCanvasNodeServer {
  readonly port: number;
  readonly origin: string;
  readonly close: () => Promise<void>;
}

export async function startCanvasNodeServer(options?: {
  readonly port?: number;
  readonly host?: string;
  readonly distDir?: string | null;
}): Promise<StartedCanvasNodeServer> {
  const roomServer = new NodeRoomServer<
    FieldConfig,
    FieldCmd,
    BaseJoinRoomRequest,
    FieldDigestSlotLabel
  >({
    adapter: {
      simVersion: FIELD_SIM_VERSION,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      defaultTickHz: FIELD_TICK_HZ,
      protocol: FIELD_PROTOCOL,
      createDefaultConfig: () => DEFAULT_FIELD_CONFIG,
      createRoomConfig: (req) => ({
        tickHz: FIELD_TICK_HZ,
        playerCount: req.playerCount ?? 2,
      }),
      getPlayerCount: (cfg) => cfg.playerCount,
      configsEqual: (a, b) =>
        a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        tick,
        seq,
        playerId: slot,
        kind: cmd.kind,
        mask: cmd.mask,
      }),
      inspectSnapshotHeader: inspectFieldSnapshotHeader,
      encodeReplayCommandStream: FIELD_CMD_CODEC.encodeReplayCommandStream,
    },
    openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
    parseJoinRequest: parseBaseJoinRoomRequest,
  });

  const started = await startNodeRoomHttpServer({
    roomServer,
    host: options?.host ?? '127.0.0.1',
    port: options?.port ?? 8791,
    distDir: options?.distDir ?? null,
    probeEndpoint: {
      path: '/api/health',
      payload: { ok: true, service: 'ironstep-browser-worker-canvas' },
    },
  });

  return {
    port: started.port,
    origin: started.origin,
    close: started.close,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(import.meta.filename);

if (isMain) {
  const portArg = Number(process.env['PORT'] ?? '8791');
  const serveDist = process.argv.includes('--serve-dist');
  const distDir = serveDist
    ? resolve(import.meta.dirname, '..', '..', '..', 'dist', 'client')
    : null;
  const started = await startCanvasNodeServer({
    port: Number.isInteger(portArg) && portArg >= 0 ? portArg : 8791,
    distDir,
  });
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void started.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(`[browser-worker-canvas] /node server listening on ${started.origin}`);
}
