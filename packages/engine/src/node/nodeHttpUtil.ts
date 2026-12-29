import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import {
  ALLOWED_ROOM_HTTP_METHODS,
  applyRoomSecurityHeaders,
  concatUint8Arrays,
  isNullBodyHttpStatus,
  selectTrustedProxyHop,
} from '../room/roomHttpCore.ts';

const VALID_HOST_HEADER_RE = /^[A-Za-z0-9.\-:[\]]+$/;

export const FETCH_ALLOWED_METHODS: ReadonlySet<string> =
  ALLOWED_ROOM_HTTP_METHODS;

export function readSingleHeader(
  value: string | readonly string[] | undefined,
): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
    return value[0];
  }
  return null;
}

export function readCommaJoinedHeader(
  value: string | readonly string[] | undefined,
): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    const parts = value.filter((item): item is string => typeof item === 'string');
    return parts.length > 0 ? parts.join(', ') : null;
  }
  return null;
}

/**
 * Validate an incoming HTTP `Host` header against a strict RFC 3986 host+port
 * character whitelist (`A-Z`, `a-z`, `0-9`, `.`, `-`, `:`, `[`, `]`), rejecting
 * whitespace, slashes, `@`, percent-encoding, and control bytes uniformly across
 * HTTP requests and RFC 6455 WebSocket upgrades.
 */
export function sanitizeHostHeader(rawHost: string | null): string | null {
  if (rawHost === null) {
    return null;
  }
  const trimmed = rawHost.trim();
  if (trimmed.length === 0 || !VALID_HOST_HEADER_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function parseForwardedProtoHop(rawHop: string): 'http' | 'https' | null {
  const normalized = rawHop.trim().toLowerCase();
  if (normalized === 'http' || normalized === 'https') {
    return normalized;
  }
  return null;
}

export function resolveNodeRequestScheme(
  req: IncomingMessage,
  trustProxyHeaders: boolean,
  trustedProxyHops: number,
): 'http' | 'https' {
  if (trustProxyHeaders) {
    const forwarded = readCommaJoinedHeader(req.headers['x-forwarded-proto']);
    const trustedProto = selectTrustedProxyHop(
      forwarded,
      trustedProxyHops,
      parseForwardedProtoHop,
    );
    if (trustedProto !== null) {
      return trustedProto;
    }
  }
  const sock: object = req.socket;
  if ('encrypted' in sock && sock.encrypted === true) {
    return 'https';
  }
  return 'http';
}

export function extractValidatedIpLiteral(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    return isIP(inner) === 6 ? inner : null;
  }
  return isIP(trimmed) !== 0 ? trimmed : null;
}

export function withNodeSecurityHeaders(response: Response): Response {
  if (response.status === 101) {
    return response;
  }
  const headers = new Headers(response.headers);
  applyRoomSecurityHeaders(headers);
  const body = isNullBodyHttpStatus(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function jsonNoStoreResponse(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return withNodeSecurityHeaders(
    Response.json(payload, {
      status,
      headers: {
        'Cache-Control': 'no-store',
        ...(extraHeaders ?? {}),
      },
    }),
  );
}

export async function readNodeIncomingBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Uint8Array | 'too_large'> {
  const declaredRaw = readCommaJoinedHeader(req.headers['content-length']);
  if (declaredRaw !== null && /^\d+$/.test(declaredRaw)) {
    if (Number.parseInt(declaredRaw, 10) > maxBytes) {
      return 'too_large';
    }
  }

  return new Promise<Uint8Array | 'too_large'>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;

    const finish = (value: Uint8Array | 'too_large'): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const bytes =
        typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      total += bytes.byteLength;
      if (total > maxBytes) {
        req.resume();
        finish('too_large');
        return;
      }
      chunks.push(bytes);
    });
    req.on('end', () => {
      finish(concatUint8Arrays(chunks, total));
    });
    req.on('aborted', () => {
      fail(new Error('Request stream aborted by client'));
    });
    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(new Error('Request stream closed prematurely'));
      }
    });
    req.on('error', (err: Error) => {
      fail(err);
    });
  });
}
