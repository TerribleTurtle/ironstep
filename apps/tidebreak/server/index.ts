import { resolve } from 'node:path';
import process from 'node:process';
import {
  NodeRoomServer,
  createDirectorySqliteRoomStorage,
  openNodeSqliteRoomPort,
  startNodeRoomHttpServer,
} from '@terribleturtles/ironstep/node';
import {
  TIDEBREAK_PROTOCOL_CODEC,
  TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
  parseTidebreakJoinRoomRequest,
} from '../src/game/net/protocol.ts';
import type {
  TidebreakDigestSlot,
  TidebreakJoinRoomRequest,
} from '../src/game/net/protocol.ts';
import {
  TIDEBREAK_CMD_CODEC,
  inspectTidebreakSnapshotHeader,
  tidebreakConfigsEqual,
} from '../src/game/sim/codec.ts';
import {
  DEFAULT_COOP_PLAYERS,
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  MATCH_ACTIVE,
  TIDEBREAK_SIM_VERSION,
  TIDEBREAK_TICK_HZ,
  createDefaultTidebreakConfig,
} from '../src/game/sim/config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakMatchStatus,
} from '../src/game/sim/config.ts';

const DEFAULT_TIDEBREAK_PORT = 8790 as const;
const WS_MAX_PAYLOAD_BYTES = 6 * 1024 * 1024;
const WS_MAX_SEND_BUFFER_BYTES = 16 * 1024 * 1024;

export interface StartedTidebreakNodeServer {
  readonly port: number;
  readonly origin: string;
  readonly roomServer: NodeRoomServer<
    TidebreakConfig,
    TidebreakCommand,
    TidebreakJoinRoomRequest,
    TidebreakDigestSlot,
    TidebreakMatchStatus
  >;
  readonly close: () => Promise<void>;
}

export async function startTidebreakNodeServer(options?: {
  readonly port?: number;
  readonly host?: string;
  readonly distDir?: string | null;
  readonly dataDir?: string | null;
  readonly allowedOrigins?: readonly string[];
  readonly nowMs?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}): Promise<StartedTidebreakNodeServer> {
  const storage =
    options?.dataDir !== undefined && options.dataDir !== null
      ? createDirectorySqliteRoomStorage(resolve(options.dataDir))
      : null;

  const roomServer = new NodeRoomServer<
    TidebreakConfig,
    TidebreakCommand,
    TidebreakJoinRoomRequest,
    TidebreakDigestSlot,
    TidebreakMatchStatus
  >({
    adapter: {
      simVersion: TIDEBREAK_SIM_VERSION,
      activeMatchStatus: MATCH_ACTIVE,
      defaultTickHz: TIDEBREAK_TICK_HZ,
      protocol: TIDEBREAK_PROTOCOL_CODEC,
      createDefaultConfig: () =>
        createDefaultTidebreakConfig(
          DEFAULT_UNIT_CAP,
          DEFAULT_GRID_SIZE,
          DEFAULT_COOP_PLAYERS,
        ),
      createRoomConfig: (req) => {
        const maxUnits = req.maxUnits ?? DEFAULT_UNIT_CAP;
        const gridSize = req.gridSize ?? DEFAULT_GRID_SIZE;
        return {
          tickHz: req.tickHz ?? TIDEBREAK_TICK_HZ,
          gridSize,
          maxUnits,
          initialUnits: req.initialUnits ?? maxUnits,
          playerCount: req.playerCount ?? DEFAULT_COOP_PLAYERS,
        };
      },
      getPlayerCount: (cfg) => cfg.playerCount ?? DEFAULT_COOP_PLAYERS,
      configsEqual: tidebreakConfigsEqual,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        tick,
        seq,
        playerId: slot,
        kind: cmd.kind,
        argA: cmd.argA,
        argB: cmd.argB,
        argC: cmd.argC,
      }),
      inspectSnapshotHeader: inspectTidebreakSnapshotHeader,
      encodeReplayCommandStream: TIDEBREAK_CMD_CODEC.encodeReplayCommandStream,
    },
    ...(storage !== null
      ? {
          roomExists: storage.roomExists,
          openRoomSql: storage.openRoomSql,
        }
      : {
          openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
        }),
    parseJoinRequest: parseTidebreakJoinRoomRequest,
    maxSnapshotBytes: TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
    ...(options?.allowedOrigins !== undefined
      ? { allowedOrigins: options.allowedOrigins }
      : {}),
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options?.setTimer !== undefined ? { setTimer: options.setTimer } : {}),
    ...(options?.clearTimer !== undefined
      ? { clearTimer: options.clearTimer }
      : {}),
  });

  const started = await startNodeRoomHttpServer({
    roomServer,
    host: options?.host ?? '127.0.0.1',
    port: options?.port ?? DEFAULT_TIDEBREAK_PORT,
    distDir: options?.distDir ?? null,
    probeEndpoint: {
      path: '/api/health',
      payload: {
        ok: true,
        service: 'tidebreak-node',
        storage: storage !== null ? 'sqlite-dir' : 'sqlite-memory',
        maxSnapshotBytes: TIDEBREAK_ROOM_MAX_SNAPSHOT_BYTES,
      },
    },
    upgradeOptions: {
      maxPayloadBytes: WS_MAX_PAYLOAD_BYTES,
      maxSendBufferBytes: WS_MAX_SEND_BUFFER_BYTES,
    },
  });

  return {
    port: started.port,
    origin: started.origin,
    roomServer: started.roomServer,
    close: started.close,
  };
}

function readCliFlagValue(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const val = argv[idx + 1];
  return val !== undefined && !val.startsWith('--') ? val : null;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(import.meta.filename);

if (isMain) {
  const portArg = Number(process.env['PORT'] ?? String(DEFAULT_TIDEBREAK_PORT));
  const serveDist = process.argv.includes('--serve-dist');
  const distDir = serveDist ? resolve(import.meta.dirname, '..', 'dist') : null;
  const dataDirFlag =
    readCliFlagValue(process.argv, '--data-dir') ??
    process.env['TIDEBREAK_DATA_DIR'] ??
    null;
  const dataDir =
    process.argv.includes('--memory') || dataDirFlag === ':memory:'
      ? null
      : dataDirFlag;
  const started = await startTidebreakNodeServer({
    port:
      Number.isInteger(portArg) && portArg >= 0
        ? portArg
        : DEFAULT_TIDEBREAK_PORT,
    distDir,
    dataDir,
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void started.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(
    `[tidebreak] NodeRoomServer listening on ${started.origin} (${dataDir !== null ? `sqlite-dir:${resolve(dataDir)}` : 'sqlite-memory'})`,
  );
}
