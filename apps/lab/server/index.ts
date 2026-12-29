import { resolve } from 'node:path';
import process from 'node:process';
import {
  NodeRoomServer,
  openNodeSqliteRoomPort,
  startNodeRoomHttpServer,
} from '@terribleturtles/ironstep/node';
import { LOCKSTEP_MATCH_ACTIVE } from '@terribleturtles/ironstep/protocol';
import { LAB_PROTOCOL, parseLabJoinRoomRequest } from '../src/game/net/protocol.ts';
import type { LabDigestSlot, LabJoinRoomRequest } from '../src/game/net/protocol.ts';
import {
  DEFAULT_LAB_CONFIG,
  LAB_CMD_CODEC,
  LAB_SIM_VERSION,
  LAB_TICK_HZ,
  inspectLabSnapshotHeader,
} from '../src/game/sim/labSim.ts';
import type { LabCommand, LabConfig } from '../src/game/sim/labSim.ts';

export interface StartedLabNodeServer {
  readonly port: number;
  readonly origin: string;
  readonly close: () => Promise<void>;
}

export async function startLabNodeServer(options?: {
  readonly port?: number;
  readonly host?: string;
  readonly distDir?: string | null;
}): Promise<StartedLabNodeServer> {
  const roomServer = new NodeRoomServer<
    LabConfig,
    LabCommand,
    LabJoinRoomRequest,
    LabDigestSlot
  >({
    adapter: {
      simVersion: LAB_SIM_VERSION,
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      defaultTickHz: LAB_TICK_HZ,
      protocol: LAB_PROTOCOL,
      createDefaultConfig: () => DEFAULT_LAB_CONFIG,
      createRoomConfig: (req) => ({
        tickHz: req.tickHz ?? LAB_TICK_HZ,
        playerCount: req.playerCount ?? 2,
      }),
      getPlayerCount: (cfg) => cfg.playerCount,
      configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        tick,
        seq,
        playerId: slot,
        kind: cmd.kind,
        mask: cmd.mask,
      }),
      inspectSnapshotHeader: inspectLabSnapshotHeader,
      encodeReplayCommandStream: LAB_CMD_CODEC.encodeReplayCommandStream,
    },
    openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
    parseJoinRequest: parseLabJoinRoomRequest,
  });

  const started = await startNodeRoomHttpServer({
    roomServer,
    host: options?.host ?? '127.0.0.1',
    port: options?.port ?? 8789,
    distDir: options?.distDir ?? null,
    probeEndpoint: {
      path: '/api/health',
      payload: { ok: true, service: 'ironstep-lab-node' },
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
  const portArg = Number(process.env['PORT'] ?? '8789');
  const serveDist = process.argv.includes('--serve-dist');
  const distDir = serveDist ? resolve(import.meta.dirname, '..', 'dist') : null;
  const started = await startLabNodeServer({
    port: Number.isInteger(portArg) && portArg >= 0 ? portArg : 8789,
    distDir,
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void started.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(`[ironstep-lab] NodeRoomServer listening on ${started.origin}`);
}
