import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
} from '../protocol/index.ts';
import { NO_INDEX_ROBOTS_TAG } from '../room/roomHttpCore.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import type { NodeRoomServer } from './nodeRoomServer.ts';
import { attachNodeHttpUpgrade } from './rfc6455Upgrade.ts';
import type { NodeHttpUpgradeOptions } from './rfc6455Upgrade.ts';

export const DEFAULT_STATIC_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

const NODE_HTTP_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': NO_INDEX_ROBOTS_TAG,
};

export interface NodeRoomProbeEndpoint {
  /** Exact pathname handled with `GET`/`HEAD` JSON responses (e.g. `'/api/ping'`). */
  readonly path: string;
  /** JSON payload returned with `200 OK` and `Cache-Control: no-store`. */
  readonly payload:
    | Record<string, unknown>
    | (() => Record<string, unknown>);
}

export interface NodeRoomHttpServerOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> {
  readonly roomServer: NodeRoomServer<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >;
  readonly host?: string;
  readonly port?: number;
  /** Optional static build directory to serve with strict path containment and SPA fallback. */
  readonly distDir?: string | null;
  /** Optional JSON readiness/probe endpoint matched before `/api/*` room routing. */
  readonly probeEndpoint?: NodeRoomProbeEndpoint;
  readonly upgradeOptions?: NodeHttpUpgradeOptions;
  readonly extraMimeByExt?: Readonly<Record<string, string>>;
  /** Automatically close `roomServer` on bind failure and `close()` (default `true`). */
  readonly closeRoomServerOnClose?: boolean;
}

export interface StartedNodeRoomHttpServer<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> {
  readonly port: number;
  readonly origin: string;
  readonly httpServer: HttpServer;
  readonly roomServer: NodeRoomServer<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >;
  readonly close: () => Promise<void>;
}

function formatOriginHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * Start a Node.js HTTP server wiring an optional probe endpoint, `NodeRoomServer` `/api/*`
 * REST routes, RFC 6455 WebSocket upgrades, security headers, and optional contained static/SPA serving.
 */
export async function startNodeRoomHttpServer<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
>(
  options: NodeRoomHttpServerOptions<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >,
): Promise<
  StartedNodeRoomHttpServer<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >
> {
  const { roomServer } = options;
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const closeRoomServerOnClose = options.closeRoomServerOnClose ?? true;
  const distRoot =
    options.distDir !== undefined && options.distDir !== null
      ? resolve(options.distDir)
      : null;
  const distPrefix =
    distRoot !== null
      ? distRoot.endsWith(sep)
        ? distRoot
        : `${distRoot}${sep}`
      : null;
  const mimeByExt: Readonly<Record<string, string>> =
    options.extraMimeByExt !== undefined
      ? { ...DEFAULT_STATIC_MIME_BY_EXT, ...options.extraMimeByExt }
      : DEFAULT_STATIC_MIME_BY_EXT;

  const httpServer = createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const reqPath = rawUrl.split('?')[0] ?? '/';

    const probe = options.probeEndpoint;
    if (probe !== undefined && reqPath === probe.path) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, {
          ...NODE_HTTP_SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
      }
      const payload =
        typeof probe.payload === 'function' ? probe.payload() : probe.payload;
      res.writeHead(200, {
        ...NODE_HTTP_SECURITY_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : JSON.stringify(payload));
      return;
    }

    if (reqPath === '/api' || reqPath.startsWith('/api/')) {
      void roomServer.handleNodeRequest(req, res);
      return;
    }

    if (distRoot !== null && distPrefix !== null) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, {
          ...NODE_HTTP_SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end('Method Not Allowed');
        return;
      }

      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(reqPath);
      } catch {
        res.writeHead(400, {
          ...NODE_HTTP_SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end('Bad Request');
        return;
      }

      const rel =
        decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
      const candidate = resolve(distRoot, normalize(rel));
      const withinDist = candidate.startsWith(distPrefix);
      if (withinDist && existsSync(candidate) && statSync(candidate).isFile()) {
        const mime =
          mimeByExt[extname(candidate)] ?? 'application/octet-stream';
        res.writeHead(200, {
          ...NODE_HTTP_SECURITY_HEADERS,
          'Content-Type': mime,
        });
        res.end(method === 'HEAD' ? undefined : readFileSync(candidate));
        return;
      }

      // Only SPA-fallback extensionless routes; missing static assets (e.g. .js/.css/.map) return 404.
      if (withinDist && extname(decodedPath) === '') {
        const fallback = join(distRoot, 'index.html');
        if (existsSync(fallback)) {
          res.writeHead(200, {
            ...NODE_HTTP_SECURITY_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
          });
          res.end(method === 'HEAD' ? undefined : readFileSync(fallback));
          return;
        }
      }
    }

    res.writeHead(404, {
      ...NODE_HTTP_SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end(method === 'HEAD' ? undefined : 'Not Found');
  });

  const detachUpgrade = attachNodeHttpUpgrade(
    httpServer,
    roomServer,
    options.upgradeOptions,
  );

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error): void => {
        httpServer.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = (): void => {
        httpServer.off('error', onError);
        resolveListen();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(requestedPort, host);
    });
  } catch (err: unknown) {
    detachUpgrade();
    if (closeRoomServerOnClose) {
      await roomServer.close();
    }
    throw err;
  }

  const addr = httpServer.address();
  const actualPort =
    typeof addr === 'object' && addr !== null ? addr.port : requestedPort;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise !== null) {
      return closePromise;
    }
    closePromise = (async () => {
      detachUpgrade();
      if (closeRoomServerOnClose) {
        await roomServer.close();
      }
      await new Promise<void>((resolveClose) => {
        httpServer.close(() => resolveClose());
      });
    })();
    return closePromise;
  };

  return {
    port: actualPort,
    origin: `http://${formatOriginHost(host)}:${actualPort}`,
    httpServer,
    roomServer,
    close,
  };
}
