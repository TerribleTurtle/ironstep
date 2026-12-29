import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { WS_TOKEN_PROTOCOL_PREFIX } from '../protocol/index.ts';
import {
  createRoomCapacityLimitedError,
  createRoomFullError,
  createRoomNotInitializedError,
  createRoomRateLimitedError,
} from '../room/roomHelpers.ts';
import {
  EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
  NO_INDEX_ROBOTS_TAG,
  extractWsAuthToken,
  formatRoomRpcHttpError,
  isAllowedSecFetchSite,
  isJsonContentType,
  isNullBodyHttpStatus,
  isOriginAllowed,
  parseCatchupQueryParams,
  parseRoomApiRoute,
  readBoundedStreamBytes,
  selectTrustedProxyHop,
  selectWsSubprotocol,
  validateJoinRequestHeaders,
} from '../room/roomHttpCore.ts';
import {
  FETCH_ALLOWED_METHODS,
  extractValidatedIpLiteral,
  jsonNoStoreResponse,
  readCommaJoinedHeader,
  readNodeIncomingBody,
  readSingleHeader,
  resolveNodeRequestScheme,
  sanitizeHostHeader,
  withNodeSecurityHeaders,
} from './nodeHttpUtil.ts';

function makeIncomingMessage(
  headers: Record<string, string | string[] | undefined> = {},
  encrypted = false,
): IncomingMessage {
  const socket = new Socket();
  if (encrypted) {
    Object.defineProperty(socket, 'encrypted', {
      value: true,
      configurable: true,
    });
  }
  const req = new IncomingMessage(socket);
  req.headers = headers;
  return req;
}

describe('nodeHttpUtil & roomHttpCore security helpers', () => {
  it('locks FETCH_ALLOWED_METHODS and normalizes single/comma-joined headers', () => {
    expect(Array.from(FETCH_ALLOWED_METHODS).sort()).toEqual([
      'DELETE',
      'GET',
      'OPTIONS',
      'PATCH',
      'POST',
      'PUT',
    ]);
    expect(FETCH_ALLOWED_METHODS.has('TRACE')).toBe(false);
    expect(FETCH_ALLOWED_METHODS.has('CONNECT')).toBe(false);

    expect(readSingleHeader('application/json')).toBe('application/json');
    expect(readSingleHeader('')).toBe('');
    expect(readSingleHeader(['first', 'second'])).toBe('first');
    expect(readSingleHeader([])).toBeNull();
    expect(readSingleHeader(undefined)).toBeNull();

    expect(readCommaJoinedHeader('https')).toBe('https');
    expect(readCommaJoinedHeader(['http', 'https'])).toBe('http, https');
    expect(readCommaJoinedHeader([])).toBeNull();
    expect(readCommaJoinedHeader(undefined)).toBeNull();
  });

  it('sanitizes Host headers strictly (IPv4, IPv6 literals, ports) and rejects spoofed/malformed hosts', () => {
    expect(sanitizeHostHeader('example.com')).toBe('example.com');
    expect(sanitizeHostHeader('  api.example.com:8787  ')).toBe(
      'api.example.com:8787',
    );
    expect(sanitizeHostHeader('127.0.0.1:3000')).toBe('127.0.0.1:3000');
    expect(sanitizeHostHeader('[::1]')).toBe('[::1]');
    expect(sanitizeHostHeader('[::1]:8787')).toBe('[::1]:8787');
    expect(sanitizeHostHeader('[2001:db8::1]:443')).toBe('[2001:db8::1]:443');

    const malformed = [
      null,
      '',
      '   ',
      'evil.com/path',
      'http://evil.com',
      'user@example.com',
      'a.example.com, b.example.com',
      'evil.com bad.com',
      'evil%2ecom',
      'evil.com?x=1',
      'evil.com#frag',
      'evil.com\r\nX-Injected: 1',
      'evil.com\nbar',
      'evil.com\rbar',
      'evil.com\0',
    ];
    for (const raw of malformed) {
      expect(sanitizeHostHeader(raw), `expected rejection for ${String(raw)}`).toBeNull();
    }
  });

  it('resolves request scheme with trustedProxyHops spoofing resistance and TLS socket fallback', () => {
    // trustProxyHeaders === false ignores spoofed X-Forwarded-Proto
    expect(
      resolveNodeRequestScheme(
        makeIncomingMessage({ 'x-forwarded-proto': 'https' }, false),
        false,
        1,
      ),
    ).toBe('http');
    expect(
      resolveNodeRequestScheme(
        makeIncomingMessage({ 'x-forwarded-proto': 'http' }, true),
        false,
        1,
      ),
    ).toBe('https');

    // Single trusted proxy (hops=1) resists client-injected leftmost spoofed value
    expect(
      resolveNodeRequestScheme(
        makeIncomingMessage({ 'x-forwarded-proto': 'https, http' }, false),
        true,
        1,
      ),
    ).toBe('http');
    expect(
      resolveNodeRequestScheme(
        makeIncomingMessage({ 'x-forwarded-proto': 'http, HTTPS' }, false),
        true,
        1,
      ),
    ).toBe('https');

    // Multi-hop (hops=2) selects index length - 2 and validates every hop in the trusted suffix
    expect(
      resolveNodeRequestScheme(
        makeIncomingMessage(
          { 'x-forwarded-proto': ['spoofed', 'https', 'http'] },
          false,
        ),
        true,
        2,
      ),
    ).toBe('https');

    // Invalid hop in trusted suffix fails closed to req.socket.encrypted
    expect(
      resolveNodeRequestScheme(
        makeIncomingMessage({ 'x-forwarded-proto': 'https, javascript' }, false),
        true,
        2,
      ),
    ).toBe('http');
    expect(
      resolveNodeRequestScheme(
        makeIncomingMessage({ 'x-forwarded-proto': 'ftp' }, true),
        true,
        1,
      ),
    ).toBe('https');

    // When trustedProxyHops > header hop count, clamps to index 0
    expect(
      resolveNodeRequestScheme(
        makeIncomingMessage({ 'x-forwarded-proto': 'https' }, false),
        true,
        5,
      ),
    ).toBe('https');
  });

  it('validates IPv4/IPv6 literals and resolves X-Forwarded-For with trustedProxyHops spoofing resistance', () => {
    expect(extractValidatedIpLiteral('203.0.113.9')).toBe('203.0.113.9');
    expect(extractValidatedIpLiteral('  127.0.0.1  ')).toBe('127.0.0.1');
    expect(extractValidatedIpLiteral('::1')).toBe('::1');
    expect(extractValidatedIpLiteral('2001:db8::42')).toBe('2001:db8::42');
    expect(extractValidatedIpLiteral('[::1]')).toBe('::1');
    expect(extractValidatedIpLiteral('[2001:db8::42]')).toBe('2001:db8::42');

    // Rejects bracketed IPv4, ports, hostnames, CIDR, empty, invalid literals
    expect(extractValidatedIpLiteral('[127.0.0.1]')).toBeNull();
    expect(extractValidatedIpLiteral('127.0.0.1:8080')).toBeNull();
    expect(extractValidatedIpLiteral('[::1]:8080')).toBeNull();
    expect(extractValidatedIpLiteral('localhost')).toBeNull();
    expect(extractValidatedIpLiteral('10.0.0.1/24')).toBeNull();
    expect(extractValidatedIpLiteral('999.0.0.1')).toBeNull();
    expect(extractValidatedIpLiteral('')).toBeNull();
    expect(extractValidatedIpLiteral('   ')).toBeNull();

    // X-Forwarded-For spoofing resistance via selectTrustedProxyHop + extractValidatedIpLiteral
    // Client injects "1.1.1.1" on the left; 1 trusted proxy appends real client "198.51.100.7"
    expect(
      selectTrustedProxyHop(
        '1.1.1.1, 198.51.100.7',
        1,
        extractValidatedIpLiteral,
      ),
    ).toBe('198.51.100.7');

    // 2 trusted proxies: "spoofed, 198.51.100.7, [2001:db8::1]" -> selects "198.51.100.7"
    expect(
      selectTrustedProxyHop(
        'not-an-ip, 198.51.100.7, [2001:db8::1]',
        2,
        extractValidatedIpLiteral,
      ),
    ).toBe('198.51.100.7');

    // Poisoned/garbage hop inside the trusted suffix causes fail-closed null
    expect(
      selectTrustedProxyHop(
        '198.51.100.7, garbage-hop',
        2,
        extractValidatedIpLiteral,
      ),
    ).toBeNull();
    expect(
      selectTrustedProxyHop(null, 1, extractValidatedIpLiteral),
    ).toBeNull();
    expect(
      selectTrustedProxyHop('   ', 1, extractValidatedIpLiteral),
    ).toBeNull();
  });

  it('enforces Origin, Sec-Fetch-Site, and Content-Type CSRF checks', () => {
    // isOriginAllowed
    expect(isOriginAllowed(null, 'https://a.example', false)).toBe(true);
    expect(isOriginAllowed(null, 'https://a.example', true)).toBe(false);
    expect(
      isOriginAllowed('https://a.example', 'https://a.example', true),
    ).toBe(true);
    expect(
      isOriginAllowed('https://evil.example', 'https://a.example', true),
    ).toBe(false);
    expect(isOriginAllowed('https://a.example', null, false)).toBe(false);
    expect(
      isOriginAllowed('https://partner.example', 'https://a.example', true, [
        'https://partner.example',
      ]),
    ).toBe(true);
    // When allowedOrigins is non-empty, it overrides expectedOrigin
    expect(
      isOriginAllowed('https://a.example', 'https://a.example', true, [
        'https://partner.example',
      ]),
    ).toBe(false);

    // isAllowedSecFetchSite
    expect(isAllowedSecFetchSite(null)).toBe(true);
    expect(isAllowedSecFetchSite('')).toBe(true);
    expect(isAllowedSecFetchSite('SAME-ORIGIN')).toBe(true);
    expect(isAllowedSecFetchSite(' none ')).toBe(true);
    expect(isAllowedSecFetchSite('same-site')).toBe(false);
    expect(isAllowedSecFetchSite('cross-site')).toBe(false);

    // isJsonContentType
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('APPLICATION/JSON; charset=utf-8')).toBe(true);
    expect(isJsonContentType('application/json+problem')).toBe(false);
    expect(isJsonContentType('text/plain')).toBe(false);
    expect(isJsonContentType(null)).toBe(false);

    // validateJoinRequestHeaders 415 on non-JSON Content-Type
    expect(
      validateJoinRequestHeaders(
        new Headers({
          Origin: 'https://a.example',
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'text/plain',
        }),
        'https://a.example',
      ),
    ).toEqual({ status: 415, error: 'Expected Content-Type: application/json' });
  });

  it('applies security headers, handles null-body statuses, and builds no-store JSON responses', async () => {
    expect(isNullBodyHttpStatus(204)).toBe(true);
    expect(isNullBodyHttpStatus(205)).toBe(true);
    expect(isNullBodyHttpStatus(304)).toBe(true);
    expect(isNullBodyHttpStatus(200)).toBe(false);

    const okRes = withNodeSecurityHeaders(
      new Response('hello', {
        status: 201,
        statusText: 'Created',
        headers: { 'X-Custom': 'yes' },
      }),
    );
    expect(okRes.status).toBe(201);
    expect(okRes.headers.get('X-Custom')).toBe('yes');
    expect(okRes.headers.get('X-Robots-Tag')).toBe(NO_INDEX_ROBOTS_TAG);
    expect(okRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await okRes.text()).toBe('hello');

    for (const status of [204, 205, 304] as const) {
      const emptyRes = withNodeSecurityHeaders(new Response(null, { status }));
      expect(emptyRes.status).toBe(status);
      expect(emptyRes.body).toBeNull();
      expect(emptyRes.headers.get('X-Robots-Tag')).toBe(NO_INDEX_ROBOTS_TAG);
      expect(emptyRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    }

    const jsonRes = jsonNoStoreResponse(
      { error: 'Rate limit exceeded' },
      429,
      { 'Retry-After': '60' },
    );
    expect(jsonRes.status).toBe(429);
    expect(jsonRes.headers.get('Cache-Control')).toBe('no-store');
    expect(jsonRes.headers.get('Retry-After')).toBe('60');
    expect(jsonRes.headers.get('X-Robots-Tag')).toBe(NO_INDEX_ROBOTS_TAG);
    expect(jsonRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await jsonRes.json()).toEqual({ error: 'Rate limit exceeded' });
  });

  it('reads Node incoming bodies up to maxBytes, enforces Content-Length & streaming caps, and rejects on abort/close/error', async () => {
    // 1. Declared Content-Length exceeding maxBytes fast-fails with 'too_large'
    const declaredTooLarge = makeIncomingMessage({ 'content-length': '1025' });
    await expect(readNodeIncomingBody(declaredTooLarge, 1024)).resolves.toBe(
      'too_large',
    );

    // 2. Exact maxBytes across Buffer + string chunks succeeds
    const okReq = makeIncomingMessage({ 'content-length': '6' });
    const okPromise = readNodeIncomingBody(okReq, 6);
    okReq.emit('data', Buffer.from([1, 2, 3]));
    okReq.emit('data', 'abc');
    okReq.emit('end');
    const okBytes = await okPromise;
    expect(okBytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(okBytes instanceof Uint8Array ? okBytes : [])).toEqual([
      1, 2, 3, 97, 98, 99,
    ]);

    // 3. Empty body returns 0-byte Uint8Array
    const emptyReq = makeIncomingMessage();
    const emptyPromise = readNodeIncomingBody(emptyReq, 16);
    emptyReq.emit('end');
    const emptyBytes = await emptyPromise;
    expect(emptyBytes).toBeInstanceOf(Uint8Array);
    expect(emptyBytes instanceof Uint8Array ? emptyBytes.byteLength : -1).toBe(0);

    // 4. Streaming body exceeding maxBytes (despite omitted or spoofed small content-length) returns 'too_large'
    const streamTooLarge = makeIncomingMessage({ 'content-length': '2' });
    const streamPromise = readNodeIncomingBody(streamTooLarge, 4);
    streamTooLarge.emit('data', Buffer.from([1, 2, 3]));
    streamTooLarge.emit('data', Buffer.from([4, 5]));
    await expect(streamPromise).resolves.toBe('too_large');

    // 5. Aborted stream rejects
    const abortedReq = makeIncomingMessage();
    const abortedPromise = readNodeIncomingBody(abortedReq, 16);
    abortedReq.emit('aborted');
    await expect(abortedPromise).rejects.toThrow(
      'Request stream aborted by client',
    );

    // 6. Premature close (req.complete === false) rejects
    const closedReq = makeIncomingMessage();
    const closedPromise = readNodeIncomingBody(closedReq, 16);
    closedReq.emit('close');
    await expect(closedPromise).rejects.toThrow(
      'Request stream closed prematurely',
    );

    // 7. Stream error rejects with the emitted error
    const errReq = makeIncomingMessage();
    const errPromise = readNodeIncomingBody(errReq, 16);
    errReq.emit('error', new Error('ECONNRESET'));
    await expect(errPromise).rejects.toThrow('ECONNRESET');
  });

  it('enforces byte limits, reader cancellation, and lock release in readBoundedStreamBytes', async () => {
    await expect(
      readBoundedStreamBytes({ headers: new Headers(), body: null }, -1),
    ).rejects.toThrow(RangeError);
    await expect(
      readBoundedStreamBytes({ headers: new Headers(), body: null }, 1.5),
    ).rejects.toThrow(RangeError);

    expect(
      await readBoundedStreamBytes({ headers: new Headers(), body: null }, 16),
    ).toEqual(new Uint8Array(0));

    expect(
      await readBoundedStreamBytes(
        { headers: new Headers({ 'content-length': '32' }), body: null },
        16,
      ),
    ).toBe('too_large');

    let cancelCalls = 0;
    let releaseCalls = 0;
    let chunkIdx = 0;
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])];
    const result = await readBoundedStreamBytes(
      {
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: async () => {
              const next = chunks[chunkIdx++];
              return next !== undefined
                ? { done: false, value: next }
                : { done: true, value: undefined };
            },
            cancel: async () => {
              cancelCalls += 1;
            },
            releaseLock: () => {
              releaseCalls += 1;
            },
          }),
        },
      },
      4,
    );
    expect(result).toBe('too_large');
    expect(cancelCalls).toBe(1);
    expect(releaseCalls).toBe(1);
  });

  it('validates room routes, catchup queries, WS auth/subprotocol extraction, and RPC HTTP error formatting', () => {
    expect(parseRoomApiRoute('/api/rooms/room_01/catchup')).toEqual({
      roomId: 'room_01',
      action: 'catchup',
    });
    expect(parseRoomApiRoute('/api/rooms/room_01/')).toBeNull();
    expect(parseRoomApiRoute('/api/rooms/room_01')).toBeNull();
    expect(parseRoomApiRoute('/api/rooms/../join')).toBeNull();
    expect(parseRoomApiRoute('/api/rooms/a/join')).toBeNull();
    expect(parseRoomApiRoute('/not-api/rooms/room_01/join')).toBeNull();

    expect(parseCatchupQueryParams('1', '120', 'lz4')).toEqual({
      ignoreSnapshots: true,
      fromTick: 120,
      snapshotCompression: 'lz4',
    });
    expect(parseCatchupQueryParams(null, '-5', 'brotli')).toEqual({});

    const validToken = 'a'.repeat(64);
    expect(
      extractWsAuthToken(
        `ironstep.v1, ${WS_TOKEN_PROTOCOL_PREFIX}${validToken}`,
        `Bearer ${'b'.repeat(64)}`,
      ),
    ).toBe(validToken);
    expect(extractWsAuthToken('ironstep.v1', `Bearer ${validToken}`)).toBe(
      validToken,
    );
    expect(extractWsAuthToken('ironstep.v1', 'Basic abc')).toBeNull();

    expect(
      selectWsSubprotocol('super-ironstep.v1, ironstep.v1', 'ironstep.v1'),
    ).toBe('ironstep.v1');
    expect(
      selectWsSubprotocol('super-ironstep.v1', 'ironstep.v1'),
    ).toBeNull();

    expect(formatRoomRpcHttpError(createRoomFullError('abc', 2))).toMatchObject({
      code: 'ROOM_FULL',
      status: 409,
    });
    expect(formatRoomRpcHttpError(createRoomNotInitializedError())).toMatchObject({
      code: 'ROOM_NOT_INITIALIZED',
      status: 404,
    });

    const rateLimited = Object.assign(createRoomRateLimitedError(), {
      retryAfterSeconds: 45,
    });
    expect(formatRoomRpcHttpError(rateLimited)).toMatchObject({
      code: 'ROOM_RATE_LIMITED',
      status: 429,
      extraHeaders: { 'Retry-After': '45' },
    });
    expect(formatRoomRpcHttpError(createRoomCapacityLimitedError())).toMatchObject({
      code: 'ROOM_CAPACITY_LIMITED',
      status: 503,
    });
    expect(
      formatRoomRpcHttpError(Object.assign(new Error('DO overloaded'), { overloaded: true })),
    ).toEqual({
      code: 'ROOM_CAPACITY_LIMITED',
      status: 503,
      message: 'Room temporarily unavailable; please retry shortly.',
      extraHeaders: { 'Retry-After': EDGE_RATE_LIMIT_RETRY_AFTER_SEC },
    });
    expect(formatRoomRpcHttpError(new RangeError('Bad tick'))).toEqual({
      code: 'BAD_REQUEST',
      status: 400,
      message: 'Bad tick',
      extraHeaders: undefined,
    });
    expect(formatRoomRpcHttpError(new Error('secret db internals'))).toEqual({
      code: 'INTERNAL_ERROR',
      status: 500,
      message: 'Internal Server Error',
      extraHeaders: undefined,
    });
  });
});
