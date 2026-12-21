#!/usr/bin/env node
/**
 * Zero-dependency post-deploy HTTPS contract & security smoke verifier for
 * Pylon Fall (https://pylonfall.terribleturtles.dev) and
 * Null Swarm (https://nullswarm.terribleturtles.dev).
 *
 * Usage:
 *   node scripts/verify-live-smoke.mjs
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
  const baseInit = { ...init, redirect: 'error' };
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

async function verifyBundleAndNoSourcemapLeak(fetchImpl, bundleUrl, timeoutMs) {
  const jsRes = await fetchWithTimeout(
    fetchImpl,
    bundleUrl,
    { method: 'GET', headers: { Accept: 'application/javascript' } },
    timeoutMs,
  );
  assertSmoke(
    jsRes.status === 200,
    `${bundleUrl}: expected HTTP 200 for JS bundle, got ${jsRes.status}`,
  );
  const jsContentType = (jsRes.headers.get('Content-Type') ?? '').toLowerCase();
  assertSmoke(
    jsContentType.includes('javascript'),
    `${bundleUrl}: expected JavaScript Content-Type, got "${jsContentType}"`,
  );
  const jsText = await jsRes.text();
  assertSmoke(
    jsText.length > 0 && !SOURCE_MAPPING_URL_RE.test(jsText),
    `${bundleUrl}: unexpected sourceMappingURL directive leaked in public client bundle`,
  );

  const mapUrl = `${bundleUrl}.map`;
  const mapRes = await fetchWithTimeout(
    fetchImpl,
    mapUrl,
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
    `${mapUrl}: public .js.map sourcemap leak or unexpected status ${mapRes.status} (Content-Type="${mapContentType}")`,
  );
}

async function verifyCommonAppContracts(
  fetchImpl,
  origin,
  expectedService,
  { expectSimDisallow, timeoutMs },
) {
  // 1. Root HTML + edge security headers + noindex
  const rootRes = await fetchWithTimeout(
    fetchImpl,
    `${origin}/`,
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
    await verifyBundleAndNoSourcemapLeak(fetchImpl, bundleUrl, timeoutMs);
  }

  // 3. /robots.txt
  const robotsRes = await fetchWithTimeout(
    fetchImpl,
    `${origin}/robots.txt`,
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
    `${pylonOrigin}/sim/v0.4.0.js`,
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
    `${pylonOrigin}/sim/v0.3.0.js`,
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
    `${pylonOrigin}/sim/v0.0.0.js`,
    { method: 'GET', headers: { Accept: 'application/javascript' } },
    timeoutMs,
  );
  await expectJsonResponse(sim000Res, 404, `${pylonOrigin}/sim/v0.0.0.js`);
}

async function runSingleSmokePass(options) {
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
      : 15_000;

  const expectedSim040Sha256 = await resolveExpectedSim040Sha256(options);

  const pylonBundles = await verifyCommonAppContracts(
    fetchImpl,
    pylonOrigin,
    'pylonfall-relay',
    { expectSimDisallow: true, timeoutMs },
  );
  await verifyPylonFallSpecificContracts(
    fetchImpl,
    pylonOrigin,
    expectedSim040Sha256,
    timeoutMs,
  );

  const nullswarmBundles = await verifyCommonAppContracts(
    fetchImpl,
    nullswarmOrigin,
    'nullswarm-relay',
    { expectSimDisallow: false, timeoutMs },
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
      : 3000;

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await runSingleSmokePass(options);
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await sleep(retryDelayMs);
      }
    }
  }
  throw lastError;
}

function parseCliArgs(argv) {
  let maxAttempts = 5;
  let retryDelayMs = 4000;
  let timeoutMs = 15_000;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--retries') {
      const val = Number.parseInt(argv[i + 1] ?? '', 10);
      if (!Number.isInteger(val) || val < 0) {
        throw new Error(`Invalid --retries value: "${argv[i + 1] ?? ''}"`);
      }
      maxAttempts = val + 1;
      i++;
    } else if (arg === '--retry-delay-ms') {
      const val = Number.parseInt(argv[i + 1] ?? '', 10);
      if (!Number.isInteger(val) || val < 0) {
        throw new Error(`Invalid --retry-delay-ms value: "${argv[i + 1] ?? ''}"`);
      }
      retryDelayMs = val;
      i++;
    } else if (arg === '--timeout-ms') {
      const val = Number.parseInt(argv[i + 1] ?? '', 10);
      if (!Number.isInteger(val) || val <= 0) {
        throw new Error(`Invalid --timeout-ms value: "${argv[i + 1] ?? ''}"`);
      }
      timeoutMs = val;
      i++;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}"`);
    }
  }

  return { maxAttempts, retryDelayMs, timeoutMs };
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = await verifyLiveSmoke(cli);
  console.log(
    `[live-smoke] Verified ${result.checkedOrigins.join(' & ')} (${result.checkedScriptBundles} JS bundles, 0 .js.map leaks, sim/v0.4.0.js sha256=${result.sim040Sha256.slice(0, 12)})`,
  );
}
