#!/usr/bin/env node
/**
 * Zero-dependency post-deploy HTTPS contract & security smoke verifier for
 * Pylon Fall (https://pylonfall.terribleturtles.dev) and
 * Null Swarm (https://nullswarm.terribleturtles.dev).
 *
 * Usage:
 *   node scripts/verify-live-smoke.mjs
 *   node scripts/verify-live-smoke.mjs --retries 0
 *   node scripts/verify-live-smoke.mjs --retries 5 --retry-delay-ms 4000
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_LOCAL_SIM_040_PATH = path.join(
  REPO_ROOT,
  'apps',
  'pylonfall',
  'dist',
  'sim',
  'v0.4.0.js',
);
const SIM_ARCHIVE_BUILDER_PATH = path.join(
  REPO_ROOT,
  'apps',
  'pylonfall',
  'scripts',
  'build-sim-archive.mjs',
);

export const PYLONFALL_LIVE_ORIGIN = 'https://pylonfall.terribleturtles.dev';
export const NULLSWARM_LIVE_ORIGIN = 'https://nullswarm.terribleturtles.dev';
export const DEFAULT_CLI_RETRIES = 9;
export const DEFAULT_CLI_MAX_ATTEMPTS = DEFAULT_CLI_RETRIES + 1;
export const DEFAULT_CLI_RETRY_DELAY_MS = 3000;
export const DEFAULT_CLI_MAX_RETRY_DELAY_MS = 10_000;
export const DEFAULT_TIMEOUT_MS = 15_000;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SCRIPT_TAG_RE = /<script\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi;
const MODULEPRELOAD_TAG_RE = /<link\b[^>]*>/gi;
const ROBOTS_META_NOINDEX_RE =
  /<meta\b(?=[^>]*\bname=["']robots["'])(?=[^>]*\bcontent=["'][^"']*\bnoindex\b[^"']*["'])[^>]*>/i;
const SOURCE_MAPPING_URL_RE = /[#@]\s*sourceMappingURL\s*=/;

export const EXPECTED_CSP_DIRECTIVES = Object.freeze({
  'default-src': Object.freeze(["'self'"]),
  'script-src': Object.freeze(["'self'", "'unsafe-eval'"]),
  'worker-src': Object.freeze(["'self'"]),
  'style-src': Object.freeze(["'self'", "'unsafe-inline'"]),
  'img-src': Object.freeze(["'self'", 'data:', 'blob:']),
  'connect-src': Object.freeze(["'self'"]),
  'font-src': Object.freeze(["'self'"]),
  'media-src': Object.freeze(["'none'"]),
  'object-src': Object.freeze(["'none'"]),
  'base-uri': Object.freeze(["'none'"]),
  'frame-ancestors': Object.freeze(["'none'"]),
  'form-action': Object.freeze(["'self'"]),
});

function verifyContentSecurityPolicy(rawCsp, origin) {
  const trimmed = rawCsp.trim();
  assertSmoke(
    trimmed.length > 0,
    `${origin}/: missing Content-Security-Policy header`,
  );

  const parsedDirectives = new Map();
  for (const rawSegment of trimmed.split(';')) {
    const segment = rawSegment.trim();
    if (segment.length === 0) continue;
    const parts = segment.split(/\s+/);
    const name = (parts[0] ?? '').toLowerCase();
    const tokens = parts.slice(1).map((tok) => tok.toLowerCase());
    assertSmoke(
      !parsedDirectives.has(name),
      `${origin}/: Content-Security-Policy contains duplicate directive "${name}" ("${rawCsp}")`,
    );
    parsedDirectives.set(name, tokens);
  }

  for (const [directive, expectedTokens] of Object.entries(EXPECTED_CSP_DIRECTIVES)) {
    const actualTokens = parsedDirectives.get(directive);
    assertSmoke(
      actualTokens !== undefined,
      `${origin}/: Content-Security-Policy missing required directive "${directive}" ("${rawCsp}")`,
    );
    const expectedSorted = [...expectedTokens].sort().join(' ');
    const actualSorted = [...actualTokens].sort().join(' ');
    assertSmoke(
      actualTokens.length === expectedTokens.length && actualSorted === expectedSorted,
      `${origin}/: Content-Security-Policy directive "${directive}" mismatch (expected "${expectedTokens.join(' ')}", got "${actualTokens.join(' ')}")`,
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computeRetryDelayMs(
  attempt,
  retryDelayMs,
  maxRetryDelayMs = retryDelayMs,
) {
  if (retryDelayMs <= 0 || maxRetryDelayMs <= 0) {
    return 0;
  }
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  const scaled = Math.round(retryDelayMs * 1.5 ** exponent);
  return Math.min(maxRetryDelayMs, scaled);
}

function withRetryCacheBust(rawUrl, attempt) {
  if (attempt <= 1) {
    return rawUrl;
  }
  const parsed = new URL(rawUrl);
  parsed.searchParams.set('_smoke_retry', String(attempt));
  return parsed.href;
}

function assertSmoke(condition, message) {
  if (!condition) {
    throw new Error(`[live-smoke] ${message}`);
  }
}

function normalizeOrigin(rawOrigin) {
  const parsed = new URL(rawOrigin);
  return parsed.origin;
}

export function extractBundleScriptUrls(html, origin) {
  const baseOrigin = normalizeOrigin(origin);
  const scriptUrls = [];
  const seen = new Set();

  for (const match of html.matchAll(SCRIPT_TAG_RE)) {
    const rawSrc = match[1]?.trim() ?? '';
    if (rawSrc.length === 0) continue;
    const resolved = new URL(rawSrc, `${baseOrigin}/`);
    assertSmoke(
      resolved.origin === baseOrigin && resolved.pathname.endsWith('.js'),
      `Expected same-origin .js <script src> on ${baseOrigin}, got "${resolved.href}"`,
    );
    if (!seen.has(resolved.href)) {
      seen.add(resolved.href);
      scriptUrls.push(resolved.href);
    }
  }

  assertSmoke(
    scriptUrls.length > 0,
    `Expected >= 1 <script src="*.js"> bundle tag on ${baseOrigin}/`,
  );

  for (const match of html.matchAll(MODULEPRELOAD_TAG_RE)) {
    const tag = match[0] ?? '';
    if (!/\brel=["']modulepreload["']/i.test(tag)) continue;
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(tag);
    const rawHref = hrefMatch?.[1]?.trim() ?? '';
    if (!rawHref.endsWith('.js')) continue;
    const resolved = new URL(rawHref, `${baseOrigin}/`);
    if (resolved.origin === baseOrigin && !seen.has(resolved.href)) {
      seen.add(resolved.href);
      scriptUrls.push(resolved.href);
    }
  }

  return scriptUrls;
}

async function resolveExpectedSim040Sha256(options) {
  if (typeof options.expectedSim040Sha256 === 'string') {
    const normalized = options.expectedSim040Sha256.trim().toLowerCase();
    assertSmoke(
      SHA256_HEX_RE.test(normalized),
      `Invalid expectedSim040Sha256 digest: "${options.expectedSim040Sha256}"`,
    );
    return normalized;
  }

  const localPath = options.localSim040Path ?? DEFAULT_LOCAL_SIM_040_PATH;
  if (existsSync(localPath)) {
    const bytes = readFileSync(localPath);
    return createHash('sha256').update(bytes).digest('hex');
  }

  const builderMod = await import(pathToFileURL(SIM_ARCHIVE_BUILDER_PATH).href);
  const built = await builderMod.buildHeadlessSimArchive();
  assertSmoke(
    built && typeof built.sha256 === 'string' && SHA256_HEX_RE.test(built.sha256),
    'Failed to compute local sim/v0.4.0.js SHA-256 digest',
  );
  return built.sha256.toLowerCase();
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  if (method === 'GET') {
    if (!headers.has('Cache-Control')) {
      headers.set('Cache-Control', 'no-cache');
    }
    if (!headers.has('Pragma')) {
      headers.set('Pragma', 'no-cache');
    }
  }
  const baseInit = {
    ...init,
    headers,
    cache: 'no-store',
    redirect: 'error',
  };
  const mergedInit =
    baseInit.signal !== undefined || timeoutMs <= 0
      ? baseInit
      : { ...baseInit, signal: AbortSignal.timeout(timeoutMs) };
  return await fetchImpl(url, mergedInit);
}

async function expectJsonResponse(res, expectedStatus, label, { requireNoStore = true } = {}) {
  assertSmoke(
    res.status === expectedStatus,
    `${label}: expected HTTP ${expectedStatus}, got ${res.status}`,
  );
  const contentType = (res.headers.get('Content-Type') ?? '').toLowerCase();
  assertSmoke(
    contentType.includes('application/json'),
    `${label}: expected application/json Content-Type, got "${contentType}"`,
  );
  if (requireNoStore) {
    const cacheControl = (res.headers.get('Cache-Control') ?? '').toLowerCase();
    assertSmoke(
      cacheControl.includes('no-store'),
      `${label}: expected Cache-Control no-store, got "${cacheControl}"`,
    );
  }
  const nosniff = (res.headers.get('X-Content-Type-Options') ?? '').trim().toLowerCase();
  assertSmoke(
    nosniff === 'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff, got "${nosniff}"`,
  );
  const parsed = await res.json();
  assertSmoke(
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed),
    `${label}: expected JSON object payload`,
  );
  return parsed;
}

export async function verifyBundleAndNoSourcemapLeak(
  fetchImpl,
  bundleUrl,
  timeoutMs,
  attempt = 1,
) {
  const parsedBundle = new URL(bundleUrl);
  const canonicalBundleUrl = parsedBundle.href;
  const parsedMap = new URL(canonicalBundleUrl);
  parsedMap.pathname = `${parsedBundle.pathname}.map`;
  parsedMap.search = '';
  const canonicalMapUrl = parsedMap.href;

  const jsRes = await fetchWithTimeout(
    fetchImpl,
    withRetryCacheBust(canonicalBundleUrl, attempt),
    { method: 'GET', headers: { Accept: 'application/javascript' } },
    timeoutMs,
  );
  if (jsRes.status !== 200) {
    await jsRes.body?.cancel();
    assertSmoke(
      false,
      `${canonicalBundleUrl}: expected HTTP 200 for JS bundle, got ${jsRes.status}`,
    );
  }
  const jsContentType = (jsRes.headers.get('Content-Type') ?? '').toLowerCase();
  if (!jsContentType.includes('javascript')) {
    await jsRes.body?.cancel();
    assertSmoke(
      false,
      `${canonicalBundleUrl}: expected JavaScript Content-Type, got "${jsContentType}"`,
    );
  }
  const jsText = await jsRes.text();
  assertSmoke(
    jsText.length > 0 &&
      !jsText.trimStart().toLowerCase().startsWith('<!doctype html'),
    `${canonicalBundleUrl}: expected non-empty JavaScript bundle payload`,
  );
  assertSmoke(
    !SOURCE_MAPPING_URL_RE.test(jsText),
    `${canonicalBundleUrl}: unexpected sourceMappingURL directive leaked in public client bundle`,
  );

  const mapRes = await fetchWithTimeout(
    fetchImpl,
    withRetryCacheBust(canonicalMapUrl, attempt),
    { method: 'GET', headers: { Accept: 'application/json' } },
    timeoutMs,
  );
  if (mapRes.status === 404) {
    await mapRes.body?.cancel();
    return;
  }

  const mapContentType = (mapRes.headers.get('Content-Type') ?? '').toLowerCase();
  const mapBody = await mapRes.text();
  const isSpaHtmlFallback =
    mapRes.status === 200 &&
    mapContentType.includes('text/html') &&
    mapBody.trimStart().toLowerCase().startsWith('<!doctype html') &&
    !mapBody.includes('"mappings"');

  assertSmoke(
    isSpaHtmlFallback,
    `${canonicalMapUrl}: public .js.map sourcemap leak or unexpected status ${mapRes.status} (Content-Type="${mapContentType}")`,
  );
}

async function verifyCommonAppContracts(
  fetchImpl,
  origin,
  expectedService,
  { expectSimDisallow, timeoutMs, attempt = 1 },
) {
  // 1. Root HTML + edge security headers + noindex
  const rootRes = await fetchWithTimeout(
    fetchImpl,
    withRetryCacheBust(`${origin}/`, attempt),
    { method: 'GET', headers: { Accept: 'text/html' } },
    timeoutMs,
  );
  assertSmoke(
    rootRes.status === 200,
    `${origin}/: expected HTTP 200, got ${rootRes.status}`,
  );
  const rootContentType = (rootRes.headers.get('Content-Type') ?? '').toLowerCase();
  assertSmoke(
    rootContentType.includes('text/html'),
    `${origin}/: expected text/html Content-Type, got "${rootContentType}"`,
  );

  const xRobots = (rootRes.headers.get('X-Robots-Tag') ?? '').toLowerCase();
  assertSmoke(
    xRobots.includes('noindex'),
    `${origin}/: expected X-Robots-Tag containing noindex, got "${xRobots}"`,
  );
  const nosniff = (rootRes.headers.get('X-Content-Type-Options') ?? '')
    .trim()
    .toLowerCase();
  assertSmoke(
    nosniff === 'nosniff',
    `${origin}/: expected X-Content-Type-Options: nosniff, got "${nosniff}"`,
  );
  const xFrame = (rootRes.headers.get('X-Frame-Options') ?? '').trim().toUpperCase();
  assertSmoke(
    xFrame === 'DENY',
    `${origin}/: expected X-Frame-Options: DENY, got "${xFrame}"`,
  );
  const csp = rootRes.headers.get('Content-Security-Policy') ?? '';
  verifyContentSecurityPolicy(csp, origin);

  const html = await rootRes.text();
  assertSmoke(
    ROBOTS_META_NOINDEX_RE.test(html),
    `${origin}/: missing <meta name="robots" content="noindex..."> tag in HTML`,
  );

  // 2. Bundle <script src> and 0 .js.map sourcemap leaks
  const bundleUrls = extractBundleScriptUrls(html, origin);
  for (const bundleUrl of bundleUrls) {
    await verifyBundleAndNoSourcemapLeak(fetchImpl, bundleUrl, timeoutMs, attempt);
  }

  // 3. /robots.txt
  const robotsRes = await fetchWithTimeout(
    fetchImpl,
    withRetryCacheBust(`${origin}/robots.txt`, attempt),
    { method: 'GET' },
    timeoutMs,
  );
  assertSmoke(
    robotsRes.status === 200,
    `${origin}/robots.txt: expected HTTP 200, got ${robotsRes.status}`,
  );
  const robotsType = (robotsRes.headers.get('Content-Type') ?? '').toLowerCase();
  assertSmoke(
    robotsType.includes('text/plain'),
    `${origin}/robots.txt: expected text/plain Content-Type, got "${robotsType}"`,
  );
  const robotsBody = await robotsRes.text();
  assertSmoke(
    robotsBody.includes('User-agent: *') && robotsBody.includes('Disallow: /api/'),
    `${origin}/robots.txt: missing expected crawler disallow rules`,
  );
  if (expectSimDisallow) {
    assertSmoke(
      robotsBody.includes('Disallow: /sim/'),
      `${origin}/robots.txt: missing Disallow: /sim/ rule`,
    );
  }

  // 4. /api/health
  const healthRes = await fetchWithTimeout(
    fetchImpl,
    `${origin}/api/health`,
    { method: 'GET', headers: { Accept: 'application/json' } },
    timeoutMs,
  );
  const healthJson = await expectJsonResponse(
    healthRes,
    200,
    `${origin}/api/health`,
  );
  const healthRobots = (healthRes.headers.get('X-Robots-Tag') ?? '').toLowerCase();
  assertSmoke(
    healthRobots.includes('noindex'),
    `${origin}/api/health: expected X-Robots-Tag noindex, got "${healthRobots}"`,
  );
  assertSmoke(
    healthJson.ok === true && healthJson.service === expectedService,
    `${origin}/api/health: expected { ok: true, service: "${expectedService}" }, got ${JSON.stringify(healthJson)}`,
  );

  // 5. /api/unknown (404 JSON seal, never SPA HTML)
  const unknownRes = await fetchWithTimeout(
    fetchImpl,
    `${origin}/api/unknown`,
    { method: 'GET', headers: { Accept: 'application/json' } },
    timeoutMs,
  );
  const unknownJson = await expectJsonResponse(
    unknownRes,
    404,
    `${origin}/api/unknown`,
  );
  assertSmoke(
    typeof unknownJson.error === 'string' && unknownJson.error.length > 0,
    `${origin}/api/unknown: expected non-empty JSON error message`,
  );

  // 6. 415 CSRF Content-Type guard on POST /api/rooms/ci-smoke/join (wakes 0 DOs)
  const csrfRes = await fetchWithTimeout(
    fetchImpl,
    `${origin}/api/rooms/ci-smoke/join`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Accept: 'application/json',
      },
      body: '{}',
    },
    timeoutMs,
  );
  const csrfJson = await expectJsonResponse(
    csrfRes,
    415,
    `${origin}/api/rooms/ci-smoke/join (text/plain CSRF check)`,
  );
  assertSmoke(
    typeof csrfJson.error === 'string' && csrfJson.error.length > 0,
    `${origin}/api/rooms/ci-smoke/join: expected JSON error explanation on 415`,
  );

  return bundleUrls.length;
}

async function verifyPylonFallSpecificContracts(
  fetchImpl,
  pylonOrigin,
  expectedSim040Sha256,
  timeoutMs,
  attempt = 1,
) {
  // 1. Parked leaderboards & challenges (ENABLE_LEADERBOARDS=false -> 404 JSON)
  for (const parkedPath of [
    '/api/challenges/active',
    '/api/leaderboards/daily-2026-12-20',
  ]) {
    const parkedRes = await fetchWithTimeout(
      fetchImpl,
      `${pylonOrigin}${parkedPath}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      timeoutMs,
    );
    await expectJsonResponse(parkedRes, 404, `${pylonOrigin}${parkedPath}`);
  }

  // 2. Current immutable headless sim archive (/sim/v0.4.0.js) + exact SHA-256 parity
  const sim040Res = await fetchWithTimeout(
    fetchImpl,
    withRetryCacheBust(`${pylonOrigin}/sim/v0.4.0.js`, attempt),
    { method: 'GET', headers: { Accept: 'application/javascript' } },
    timeoutMs,
  );
  assertSmoke(
    sim040Res.status === 200,
    `${pylonOrigin}/sim/v0.4.0.js: expected HTTP 200, got ${sim040Res.status}`,
  );
  const sim040Type = (sim040Res.headers.get('Content-Type') ?? '').toLowerCase();
  const sim040Cache = (sim040Res.headers.get('Cache-Control') ?? '').toLowerCase();
  const sim040Nosniff = (sim040Res.headers.get('X-Content-Type-Options') ?? '')
    .trim()
    .toLowerCase();
  assertSmoke(
    sim040Type.includes('javascript') &&
      sim040Cache.includes('immutable') &&
      sim040Nosniff === 'nosniff',
    `${pylonOrigin}/sim/v0.4.0.js: expected immutable JavaScript with nosniff (Content-Type="${sim040Type}", Cache-Control="${sim040Cache}")`,
  );
  const sim040Bytes = Buffer.from(await sim040Res.arrayBuffer());
  const actualSim040Sha256 = createHash('sha256').update(sim040Bytes).digest('hex');
  assertSmoke(
    actualSim040Sha256 === expectedSim040Sha256,
    `${pylonOrigin}/sim/v0.4.0.js: SHA-256 digest mismatch (live=${actualSim040Sha256}, local=${expectedSim040Sha256})`,
  );

  // 3. Retired frozen R2 sim archive fallback (/sim/v0.3.0.js)
  const sim030Res = await fetchWithTimeout(
    fetchImpl,
    withRetryCacheBust(`${pylonOrigin}/sim/v0.3.0.js`, attempt),
    { method: 'GET', headers: { Accept: 'application/javascript' } },
    timeoutMs,
  );
  assertSmoke(
    sim030Res.status === 200,
    `${pylonOrigin}/sim/v0.3.0.js: expected HTTP 200 from R2 archive, got ${sim030Res.status}`,
  );
  const sim030Type = (sim030Res.headers.get('Content-Type') ?? '').toLowerCase();
  const sim030Cache = (sim030Res.headers.get('Cache-Control') ?? '').toLowerCase();
  assertSmoke(
    sim030Type.includes('javascript') && sim030Cache.includes('immutable'),
    `${pylonOrigin}/sim/v0.3.0.js: expected immutable JavaScript headers (Content-Type="${sim030Type}", Cache-Control="${sim030Cache}")`,
  );
  const sim030Text = await sim030Res.text();
  assertSmoke(
    sim030Text.length > 512 &&
      !sim030Text.trimStart().toLowerCase().startsWith('<!doctype html'),
    `${pylonOrigin}/sim/v0.3.0.js: expected valid ES sim bundle, got ${sim030Text.length} chars`,
  );

  // 4. Non-existent SemVer sim archive (/sim/v0.0.0.js -> 404 JSON, never SPA HTML)
  const sim000Res = await fetchWithTimeout(
    fetchImpl,
    withRetryCacheBust(`${pylonOrigin}/sim/v0.0.0.js`, attempt),
    { method: 'GET', headers: { Accept: 'application/javascript' } },
    timeoutMs,
  );
  await expectJsonResponse(sim000Res, 404, `${pylonOrigin}/sim/v0.0.0.js`);
}

async function runSingleSmokePass(options, expectedSim040Sha256, attempt = 1) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  assertSmoke(
    typeof fetchImpl === 'function',
    'No fetch implementation available for live smoke verification',
  );

  const pylonOrigin = normalizeOrigin(
    options.pylonfallOrigin ?? PYLONFALL_LIVE_ORIGIN,
  );
  const nullswarmOrigin = normalizeOrigin(
    options.nullswarmOrigin ?? NULLSWARM_LIVE_ORIGIN,
  );
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  const pylonBundles = await verifyCommonAppContracts(
    fetchImpl,
    pylonOrigin,
    'pylonfall-relay',
    { expectSimDisallow: true, timeoutMs, attempt },
  );
  await verifyPylonFallSpecificContracts(
    fetchImpl,
    pylonOrigin,
    expectedSim040Sha256,
    timeoutMs,
    attempt,
  );

  const nullswarmBundles = await verifyCommonAppContracts(
    fetchImpl,
    nullswarmOrigin,
    'nullswarm-relay',
    { expectSimDisallow: false, timeoutMs, attempt },
  );

  return {
    ok: true,
    checkedOrigins: [pylonOrigin, nullswarmOrigin],
    checkedScriptBundles: pylonBundles + nullswarmBundles,
    sim040Sha256: expectedSim040Sha256,
  };
}

export async function verifyLiveSmoke(options = {}) {
  const maxAttempts =
    typeof options.maxAttempts === 'number' && options.maxAttempts >= 1
      ? Math.floor(options.maxAttempts)
      : 1;
  const retryDelayMs =
    typeof options.retryDelayMs === 'number' && options.retryDelayMs >= 0
      ? options.retryDelayMs
      : DEFAULT_CLI_RETRY_DELAY_MS;
  const maxRetryDelayMs =
    typeof options.maxRetryDelayMs === 'number' && options.maxRetryDelayMs >= 0
      ? options.maxRetryDelayMs
      : options.retryDelayMs !== undefined
        ? retryDelayMs
        : DEFAULT_CLI_MAX_RETRY_DELAY_MS;
  const sleepImpl =
    typeof options.sleepImpl === 'function' ? options.sleepImpl : sleep;
  const onRetry =
    typeof options.onRetry === 'function' ? options.onRetry : null;

  const expectedSim040Sha256 = await resolveExpectedSim040Sha256(options);

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await runSingleSmokePass(
        options,
        expectedSim040Sha256,
        attempt,
      );
      return { ...result, attempts: attempt };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        const nextDelayMs = computeRetryDelayMs(
          attempt,
          retryDelayMs,
          maxRetryDelayMs,
        );
        if (onRetry !== null) {
          onRetry({ attempt, maxAttempts, nextDelayMs, error: err });
        }
        if (nextDelayMs > 0) {
          await sleepImpl(nextDelayMs);
        }
      }
    }
  }
  throw lastError;
}

export function parseCliArgs(argv) {
  let maxAttempts = DEFAULT_CLI_MAX_ATTEMPTS;
  let retryDelayMs = DEFAULT_CLI_RETRY_DELAY_MS;
  let maxRetryDelayMs = DEFAULT_CLI_MAX_RETRY_DELAY_MS;
  let hasExplicitRetryDelay = false;
  let hasExplicitMaxRetryDelay = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--retries') {
      const raw = argv[i + 1] ?? '';
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --retries value: "${raw}"`);
      }
      const val = Number.parseInt(raw, 10);
      maxAttempts = val + 1;
      i++;
    } else if (arg === '--retry-delay-ms') {
      const raw = argv[i + 1] ?? '';
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --retry-delay-ms value: "${raw}"`);
      }
      retryDelayMs = Number.parseInt(raw, 10);
      hasExplicitRetryDelay = true;
      i++;
    } else if (arg === '--max-retry-delay-ms') {
      const raw = argv[i + 1] ?? '';
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --max-retry-delay-ms value: "${raw}"`);
      }
      maxRetryDelayMs = Number.parseInt(raw, 10);
      hasExplicitMaxRetryDelay = true;
      i++;
    } else if (arg === '--timeout-ms') {
      const raw = argv[i + 1] ?? '';
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --timeout-ms value: "${raw}"`);
      }
      const val = Number.parseInt(raw, 10);
      if (val <= 0) {
        throw new Error(`Invalid --timeout-ms value: "${raw}"`);
      }
      timeoutMs = val;
      i++;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}"`);
    }
  }

  if (hasExplicitRetryDelay && !hasExplicitMaxRetryDelay) {
    maxRetryDelayMs = retryDelayMs;
  }

  return { maxAttempts, retryDelayMs, maxRetryDelayMs, timeoutMs };
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = await verifyLiveSmoke({
    ...cli,
    onRetry: ({ attempt, maxAttempts, nextDelayMs, error }) => {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(
        `[live-smoke] Attempt ${attempt}/${maxAttempts} failed (${reason}); retrying in ${nextDelayMs}ms...`,
      );
    },
  });
  console.log(
    `[live-smoke] Verified ${result.checkedOrigins.join(' & ')} (${result.checkedScriptBundles} JS bundles, 0 .js.map leaks, sim/v0.4.0.js sha256=${result.sim040Sha256.slice(0, 12)}, attempts=${result.attempts})`,
  );
}
