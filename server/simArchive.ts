import {
  CURRENT_HEADLESS_SIM_BUNDLE,
  SIM_VERSION,
  isHeadlessSimBundle,
  isValidSemver,
  resolveChallengeDefinition,
} from '../src/game/sim/archiveEntry.ts';
import type {
  ChallengeDefinition,
  HeadlessSimBundle,
  HeadlessSimBundleResolver,
} from '../src/game/sim/archiveEntry.ts';

const SIM_ARCHIVE_ROUTE_RE = /^\/sim\/v([^/]+)\.js$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const SIM_ARCHIVE_BUCKET_NAME = 'pylonfall-sim-archive' as const;
const IMMUTABLE_SIM_HEADERS = {
  'Content-Type': 'application/javascript; charset=utf-8',
  'Cache-Control': 'public, max-age=31536000, immutable',
  'X-Content-Type-Options': 'nosniff',
} as const;
export const SIM_ARCHIVE_HEADERS = IMMUTABLE_SIM_HEADERS;
const MS_PER_DAY = 86_400_000 as const;

const BUILTIN_WORKER_SIM_BUNDLES: ReadonlyMap<string, HeadlessSimBundle> = new Map([
  [SIM_VERSION, CURRENT_HEADLESS_SIM_BUNDLE],
]);

export interface ActiveChallengesPayload {
  readonly activeSimVersion: string;
  readonly daily: ChallengeDefinition;
  readonly weekly: ChallengeDefinition;
}

export interface FreezeSimBundleResult {
  readonly frozen: boolean;
  readonly alreadyExisted: boolean;
  readonly key: string;
  readonly sha256Hex: string;
}

export interface FrozenSimBundleInfo {
  readonly exists: boolean;
  readonly key: string;
  readonly simVersion: string;
  readonly size: number | null;
  readonly etag: string | null;
  readonly sha256Hex: string | null;
}

function bytesToHexLower(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return bytesToHexLower(new Uint8Array(digest));
}

function extractObjectSha256Hex(obj: R2Object): string | null {
  const metaSha = obj.customMetadata?.sha256?.trim().toLowerCase();
  if (metaSha !== undefined && SHA256_HEX_RE.test(metaSha)) {
    return metaSha;
  }
  const checksumSha = obj.checksums.sha256;
  if (checksumSha !== undefined) {
    return bytesToHexLower(new Uint8Array(checksumSha));
  }
  return null;
}

function normalizeEtagValue(raw: string): string {
  const trimmed = raw.trim();
  const withoutWeak = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
  if (
    withoutWeak.length >= 2 &&
    withoutWeak.startsWith('"') &&
    withoutWeak.endsWith('"')
  ) {
    return withoutWeak.slice(1, -1);
  }
  return withoutWeak;
}

function matchesIfNoneMatch(
  headerValue: string | null,
  etag: string | null,
): boolean {
  if (headerValue === null || etag === null) {
    return false;
  }
  const target = normalizeEtagValue(etag);
  if (target.length === 0) {
    return false;
  }
  const candidates = headerValue.split(',');
  for (let i = 0; i < candidates.length; i++) {
    const token = (candidates[i] ?? '').trim();
    if (token === '*') {
      return true;
    }
    if (token.length > 0 && normalizeEtagValue(token) === target) {
      return true;
    }
  }
  return false;
}

async function verifyExistingFrozenBundle(
  existing: R2ObjectBody,
  key: string,
  incomingSha256: string,
): Promise<FreezeSimBundleResult> {
  const existingBytes = new Uint8Array(await existing.arrayBuffer());
  const existingSha256 = await sha256HexOfBytes(existingBytes);
  if (existingSha256 !== incomingSha256) {
    throw new Error(
      `Refusing to overwrite frozen immutable R2 sim archive "${key}" (existing sha256=${existingSha256.slice(0, 12)}, incoming sha256=${incomingSha256.slice(0, 12)})`,
    );
  }
  return {
    frozen: true,
    alreadyExisted: true,
    key,
    sha256Hex: incomingSha256,
  };
}

/**
 * Parse `/sim/v<semver>.js` pathname and validate `<semver>` against SemVer 2.0
 * (blocking path traversal and malformed version strings).
 */
export function parseSimArchivePathname(pathname: string): string | null {
  const match = SIM_ARCHIVE_ROUTE_RE.exec(pathname);
  if (match === null) {
    return null;
  }
  const semver = match[1] ?? '';
  return isValidSemver(semver) ? semver : null;
}

/** Canonical R2 object key for an immutable archived headless simulation bundle. */
export function getSimArchiveObjectKey(simVersion: string): string {
  if (!isValidSemver(simVersion)) {
    throw new RangeError(`Invalid SemVer simVersion: "${simVersion}"`);
  }
  return `sim/v${simVersion}.js`;
}

/**
 * Create a Worker-safe headless sim bundle resolver (zero dynamic eval / URL imports).
 */
export function createWorkerSimBundleResolver(
  extraBundles: readonly HeadlessSimBundle[] = [],
): HeadlessSimBundleResolver {
  const registry = new Map<string, HeadlessSimBundle>(BUILTIN_WORKER_SIM_BUNDLES);
  for (let i = 0; i < extraBundles.length; i++) {
    const bundle = extraBundles[i];
    if (bundle !== undefined && isHeadlessSimBundle(bundle)) {
      registry.set(bundle.SIM_VERSION, bundle);
    }
  }
  return (simVersion: string) => registry.get(simVersion) ?? null;
}

export const resolveWorkerSimBundle: HeadlessSimBundleResolver =
  createWorkerSimBundleResolver();

/**
 * Read-only inspection of a frozen `sim/v<semver>.js` object in R2 (never mutates storage).
 */
export async function inspectFrozenSimBundleInR2(
  bucket: R2Bucket,
  simVersion: string,
  options?: { readonly computeSha256?: boolean },
): Promise<FrozenSimBundleInfo> {
  const key = getSimArchiveObjectKey(simVersion);
  if (options?.computeSha256 === true) {
    const obj = await bucket.get(key);
    if (obj === null) {
      return {
        exists: false,
        key,
        simVersion,
        size: null,
        etag: null,
        sha256Hex: null,
      };
    }
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const sha256Hex = await sha256HexOfBytes(bytes);
    return {
      exists: true,
      key,
      simVersion,
      size: obj.size,
      etag: obj.httpEtag,
      sha256Hex,
    };
  }

  const headObj = await bucket.head(key);
  if (headObj === null) {
    return {
      exists: false,
      key,
      simVersion,
      size: null,
      etag: null,
      sha256Hex: null,
    };
  }
  return {
    exists: true,
    key,
    simVersion,
    size: headObj.size,
    etag: headObj.httpEtag,
    sha256Hex: extractObjectSha256Hex(headObj),
  };
}

/**
 * Freeze a published `sim/v<semver>.js` ES bundle into R2 with write-once immutability:
 * identical re-uploads succeed idempotently, while differing bytes for an existing
 * SemVer throw loudly instead of mutating historical verification truth.
 */
export async function freezeSimBundleInR2(
  bucket: R2Bucket,
  simVersion: string,
  source: string | Uint8Array,
): Promise<FreezeSimBundleResult> {
  const key = getSimArchiveObjectKey(simVersion);
  const bytes =
    typeof source === 'string' ? new TextEncoder().encode(source) : source;
  const incomingSha256 = await sha256HexOfBytes(bytes);

  const existing = await bucket.get(key);
  if (existing !== null) {
    return verifyExistingFrozenBundle(existing, key, incomingSha256);
  }

  const written = await bucket.put(key, bytes, {
    onlyIf: { etagDoesNotMatch: '*' },
    sha256: incomingSha256,
    httpMetadata: {
      contentType: IMMUTABLE_SIM_HEADERS['Content-Type'],
      cacheControl: IMMUTABLE_SIM_HEADERS['Cache-Control'],
    },
    customMetadata: {
      simVersion,
      sha256: incomingSha256,
    },
  });

  if (written === null) {
    const raced = await bucket.get(key);
    if (raced === null) {
      throw new Error(
        `Concurrent R2 write precondition failed while freezing "${key}"`,
      );
    }
    return verifyExistingFrozenBundle(raced, key, incomingSha256);
  }

  return {
    frozen: true,
    alreadyExisted: false,
    key,
    sha256Hex: incomingSha256,
  };
}

/**
 * Serve `/sim/v<semver>.js` from Workers Static Assets (`env.ASSETS`) with automatic
 * fallback to R2 (`env.SIM_ARCHIVE_BUCKET`), enforcing immutable caching headers and
 * preventing SPA `index.html` fallback responses on missing versions.
 */
export async function serveArchivedSimBundle(
  request: Request,
  env: Env,
  simVersion: string,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
  }

  const ifNoneMatch = request.headers.get('If-None-Match');
  const headers = new Headers(IMMUTABLE_SIM_HEADERS);
  headers.set('X-Sim-Version', simVersion);

  // 1. Check current deployment's Workers Static Assets first (rejecting SPA HTML fallbacks)
  if ('ASSETS' in env && env.ASSETS !== undefined) {
    const assetReq = new Request(request.url, {
      method: 'GET',
      headers: { Accept: 'application/javascript' },
    });
    const assetRes = await env.ASSETS.fetch(assetReq);
    const contentType = (assetRes.headers.get('Content-Type') ?? '').toLowerCase();
    if (assetRes.status === 200 && !contentType.includes('text/html')) {
      const etag = assetRes.headers.get('ETag');
      if (etag !== null) {
        headers.set('ETag', etag);
      }
      headers.set('X-Sim-Source', 'assets');
      if (matchesIfNoneMatch(ifNoneMatch, etag)) {
        await assetRes.body?.cancel();
        return new Response(null, { status: 304, headers });
      }
      if (request.method === 'HEAD') {
        await assetRes.body?.cancel();
        return new Response(null, { status: 200, headers });
      }
      return new Response(assetRes.body, {
        status: 200,
        headers,
      });
    }
    await assetRes.body?.cancel();
  }

  // 2. Fallback to immutable R2 archive bucket for retired season simVersions
  if ('SIM_ARCHIVE_BUCKET' in env && env.SIM_ARCHIVE_BUCKET !== undefined) {
    const key = getSimArchiveObjectKey(simVersion);
    if (request.method === 'HEAD') {
      const headObj = await env.SIM_ARCHIVE_BUCKET.head(key);
      if (headObj !== null) {
        headers.set('ETag', headObj.httpEtag);
        headers.set('Content-Length', String(headObj.size));
        headers.set('X-Sim-Source', 'r2');
        const sha256 = extractObjectSha256Hex(headObj);
        if (sha256 !== null) {
          headers.set('X-Sim-Sha256', sha256);
        }
        if (matchesIfNoneMatch(ifNoneMatch, headObj.httpEtag)) {
          return new Response(null, { status: 304, headers });
        }
        return new Response(null, { status: 200, headers });
      }
    } else {
      const r2Obj = await env.SIM_ARCHIVE_BUCKET.get(key);
      if (r2Obj !== null) {
        headers.set('ETag', r2Obj.httpEtag);
        headers.set('Content-Length', String(r2Obj.size));
        headers.set('X-Sim-Source', 'r2');
        const sha256 = extractObjectSha256Hex(r2Obj);
        if (sha256 !== null) {
          headers.set('X-Sim-Sha256', sha256);
        }
        if (matchesIfNoneMatch(ifNoneMatch, r2Obj.httpEtag)) {
          await r2Obj.body.cancel();
          return new Response(null, { status: 304, headers });
        }
        return new Response(r2Obj.body, { status: 200, headers });
      }
    }
  }

  return Response.json(
    { error: `Archived headless sim bundle not found for v${simVersion}` },
    {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

/**
 * Compute canonical UTC `daily-YYYY-MM-DD` and ISO-8601 `weekly-YYYY-Www` challenge IDs.
 */
export function formatUtcActiveChallengeIds(nowMs = Date.now()): {
  readonly dailyId: string;
  readonly weeklyId: string;
} {
  const now = new Date(nowMs);
  const utcYear = now.getUTCFullYear();
  const utcMonth = now.getUTCMonth();
  const utcDate = now.getUTCDate();

  const dailyId = `daily-${String(utcYear).padStart(4, '0')}-${String(
    utcMonth + 1,
  ).padStart(2, '0')}-${String(utcDate).padStart(2, '0')}`;

  const isoTarget = new Date(Date.UTC(utcYear, utcMonth, utcDate));
  const isoDay = isoTarget.getUTCDay() || 7;
  isoTarget.setUTCDate(isoTarget.getUTCDate() + 4 - isoDay);
  const isoYear = isoTarget.getUTCFullYear();
  const yearStartMs = Date.UTC(isoYear, 0, 1);
  const isoWeek = Math.ceil(((isoTarget.getTime() - yearStartMs) / MS_PER_DAY + 1) / 7);
  const weeklyId = `weekly-${String(isoYear).padStart(4, '0')}-W${String(
    isoWeek,
  ).padStart(2, '0')}`;

  return { dailyId, weeklyId };
}

export function getActiveChallenges(nowMs = Date.now()): ActiveChallengesPayload {
  const { dailyId, weeklyId } = formatUtcActiveChallengeIds(nowMs);
  return {
    activeSimVersion: SIM_VERSION,
    daily: resolveChallengeDefinition(dailyId),
    weekly: resolveChallengeDefinition(weeklyId),
  };
}
