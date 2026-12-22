import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const ENGINE_SRC_ROOT = resolve(import.meta.dirname);
const ENGINE_PKG_ROOT = resolve(ENGINE_SRC_ROOT, '..');
const REPO_ROOT = resolve(ENGINE_PKG_ROOT, '../..');

interface HeadlessChromeArgsOptions {
  readonly debugPort: number;
  readonly userDataDir: string;
  readonly windowWidth?: number;
  readonly windowHeight?: number;
  readonly platform?: string;
  readonly env?: Record<string, string | undefined>;
}

interface CdpHarnessModule {
  readonly LINUX_CI_CHROME_FLAGS: readonly string[];
  readonly buildHeadlessChromeArgs: (
    options: HeadlessChromeArgsOptions,
  ) => string[];
  readonly dumpCoopReproBundleOnFailure: (options: {
    readonly appName: string;
    readonly scenario?: string;
    readonly roomId: string;
    readonly url: string;
    readonly failures: readonly string[];
    readonly extraContext?: Record<string, unknown> | null;
    readonly outputDir?: string | null;
    readonly fetchImpl?: (input: string) => Promise<Response>;
  }) => Promise<string | null>;
}

interface LiveSmokeRetryEvent {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly nextDelayMs: number;
  readonly error: unknown;
}

interface LiveSmokeVerifyOptions {
  readonly fetchImpl?: (
    input: string | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  readonly expectedSim040Sha256?: string;
  readonly pylonfallOrigin?: string;
  readonly nullswarmOrigin?: string;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly timeoutMs?: number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly onRetry?: (event: LiveSmokeRetryEvent) => void;
}

interface LiveSmokeVerifyResult {
  readonly ok: boolean;
  readonly checkedOrigins: readonly string[];
  readonly checkedScriptBundles: number;
  readonly sim040Sha256: string;
  readonly attempts: number;
}

interface LiveSmokeCliConfig {
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly maxRetryDelayMs: number;
  readonly timeoutMs: number;
}

interface LiveSmokeModule {
  readonly PYLONFALL_LIVE_ORIGIN: string;
  readonly NULLSWARM_LIVE_ORIGIN: string;
  readonly DEFAULT_CLI_RETRIES: number;
  readonly DEFAULT_CLI_MAX_ATTEMPTS: number;
  readonly DEFAULT_CLI_RETRY_DELAY_MS: number;
  readonly DEFAULT_CLI_MAX_RETRY_DELAY_MS: number;
  readonly DEFAULT_TIMEOUT_MS: number;
  readonly computeRetryDelayMs: (
    attempt: number,
    retryDelayMs: number,
    maxRetryDelayMs?: number,
  ) => number;
  readonly parseCliArgs: (argv: readonly string[]) => LiveSmokeCliConfig;
  readonly extractBundleScriptUrls: (html: string, origin: string) => string[];
  readonly verifyBundleAndNoSourcemapLeak: (
    fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>,
    bundleUrl: string,
    timeoutMs: number,
    attempt?: number,
  ) => Promise<void>;
  readonly verifyLiveSmoke: (
    options?: LiveSmokeVerifyOptions,
  ) => Promise<LiveSmokeVerifyResult>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isCdpHarnessModule(mod: unknown): mod is CdpHarnessModule {
  return (
    isPlainRecord(mod) &&
    Array.isArray(mod['LINUX_CI_CHROME_FLAGS']) &&
    typeof mod['buildHeadlessChromeArgs'] === 'function' &&
    typeof mod['dumpCoopReproBundleOnFailure'] === 'function'
  );
}

function isLiveSmokeModule(mod: unknown): mod is LiveSmokeModule {
  return (
    isPlainRecord(mod) &&
    typeof mod['PYLONFALL_LIVE_ORIGIN'] === 'string' &&
    typeof mod['NULLSWARM_LIVE_ORIGIN'] === 'string' &&
    typeof mod['DEFAULT_CLI_RETRIES'] === 'number' &&
    typeof mod['DEFAULT_CLI_MAX_ATTEMPTS'] === 'number' &&
    typeof mod['DEFAULT_CLI_RETRY_DELAY_MS'] === 'number' &&
    typeof mod['DEFAULT_CLI_MAX_RETRY_DELAY_MS'] === 'number' &&
    typeof mod['DEFAULT_TIMEOUT_MS'] === 'number' &&
    typeof mod['computeRetryDelayMs'] === 'function' &&
    typeof mod['parseCliArgs'] === 'function' &&
    typeof mod['extractBundleScriptUrls'] === 'function' &&
    typeof mod['verifyBundleAndNoSourcemapLeak'] === 'function' &&
    typeof mod['verifyLiveSmoke'] === 'function'
  );
}

async function loadCdpHarness(): Promise<CdpHarnessModule> {
  const modUrl = pathToFileURL(
    join(REPO_ROOT, 'scripts', 'browser', 'cdpHarness.mjs'),
  ).href;
  const loaded: unknown = await import(modUrl);
  if (!isCdpHarnessModule(loaded)) {
    throw new Error('scripts/browser/cdpHarness.mjs missing expected CI exports');
  }
  return loaded;
}

async function loadLiveSmoke(): Promise<LiveSmokeModule> {
  const modUrl = pathToFileURL(
    join(REPO_ROOT, 'scripts', 'verify-live-smoke.mjs'),
  ).href;
  const loaded: unknown = await import(modUrl);
  if (!isLiveSmokeModule(loaded)) {
    throw new Error('scripts/verify-live-smoke.mjs missing expected smoke exports');
  }
  return loaded;
}

function extractWorkflowHeaderBeforeJobs(yaml: string): string {
  const normalized = yaml.replace(/\r\n/g, '\n');
  const jobsMatch = /^jobs:\s*(?:#.*)?$/m.exec(normalized);
  if (jobsMatch === null) {
    throw new Error('Missing top-level "jobs:" block in ci-deploy.yml');
  }
  return normalized.slice(0, jobsMatch.index);
}

function extractJobStepBlocks(jobBlock: string): string[] {
  const lines = jobBlock.replace(/\r\n/g, '\n').split('\n');
  const stepsIdx = lines.findIndex((line) => /^ {4}steps:\s*(?:#.*)?$/.test(line));
  if (stepsIdx === -1) {
    throw new Error('Missing "steps:" block inside workflow job');
  }
  const stepBlocks: string[] = [];
  let current: string[] = [];
  for (let i = stepsIdx + 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^ {6}- /.test(line)) {
      if (current.length > 0) {
        stepBlocks.push(current.join('\n'));
      }
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
  }
  if (current.length > 0) {
    stepBlocks.push(current.join('\n'));
  }
  return stepBlocks;
}

function extractWorkflowJobNames(yaml: string): string[] {
  const normalized = yaml.replace(/\r\n/g, '\n');
  const jobsMatch = /^jobs:\s*(?:#.*)?$/m.exec(normalized);
  if (jobsMatch === null) {
    throw new Error('Missing top-level "jobs:" block in ci-deploy.yml');
  }
  const afterJobs = normalized.slice(jobsMatch.index + jobsMatch[0].length);
  const names: string[] = [];
  for (const line of afterJobs.split('\n')) {
    const match = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (match?.[1] !== undefined) {
      names.push(match[1]);
    }
  }
  return names;
}

function extractWorkflowJobBlock(yaml: string, jobName: string): string {
  const lines = yaml.replace(/\r\n/g, '\n').split('\n');
  const header = `  ${jobName}:`;
  const startIdx = lines.findIndex((line) => line.trimEnd() === header);
  if (startIdx === -1) {
    throw new Error(`Missing job "${jobName}" in ci-deploy.yml`);
  }
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^ {2}[A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(line)) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join('\n');
}

// Assemble local planning/governance tokens dynamically so this tracked test file stays citation-free.
const FORBIDDEN_LOCAL_DOC_TOKENS: readonly string[] = [
  ['AG', 'ENTS', '.md'].join(''),
  ['CL', 'AUDE', '.md'].join(''),
  ['GE', 'MINI', '.md'].join(''),
  ['task_', 'plan', '.md'].join(''),
  ['AU', 'DIT', '.md'].join(''),
  ['prog', 'ress', '.md'].join(''),
];
const FORBIDDEN_LOCAL_DIR_TOKEN = ['.ag', 'ents'].join('');
const FORBIDDEN_FINDINGS_FILE_RE = /(?:^|\/)findings[^/]*\.md$/i;

const PERSONAL_WIN_PATH_RE = /\b[A-Za-z]:[\\/]+Users[\\/]+/i;
const PERSONAL_MAC_PATH_RE = /(?:^|[\s'"`(=])\/Users\/(?!runner\b)[A-Za-z0-9._-]+\//;
const PERSONAL_LINUX_PATH_RE = /(?:^|[\s'"`(=])\/home\/(?!runner\b)[A-Za-z0-9._-]+\//;
const EMAIL_CANDIDATE_RE =
  /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;
const HEX_32_TOKEN_RE = /\b(?!(?:0{32}|f{32})\b)[0-9a-f]{32}\b/gi;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FORBIDDEN_DOC_CITATION_REGEXES: readonly {
  readonly label: string;
  readonly re: RegExp;
}[] = [
  ...FORBIDDEN_LOCAL_DOC_TOKENS.map((token) => ({
    label: `local doc token (${token.slice(0, 2)}*${token.slice(-3)})`,
    re: new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'i'),
  })),
  {
    label: 'local dot-dir token',
    re: new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(FORBIDDEN_LOCAL_DIR_TOKEN)}(?:[\\\\/'\\"\\s)\\]\`]|$)`),
  },
];

function scanTextForPublicHygieneViolations(
  relPath: string,
  content: string,
  options?: { readonly skipHex32Scan?: boolean },
): string[] {
  const violations: string[] = [];

  for (const { label, re } of FORBIDDEN_DOC_CITATION_REGEXES) {
    if (re.test(content)) {
      violations.push(`${relPath}: forbidden ${label} citation`);
    }
  }

  if (PERSONAL_WIN_PATH_RE.test(content)) {
    violations.push(`${relPath}: personal Windows user path`);
  }
  if (PERSONAL_MAC_PATH_RE.test(content)) {
    violations.push(`${relPath}: personal macOS /Users path`);
  }
  if (PERSONAL_LINUX_PATH_RE.test(content)) {
    violations.push(`${relPath}: personal Linux /home path`);
  }

  for (const match of content.matchAll(EMAIL_CANDIDATE_RE)) {
    const domain = (match[2] ?? '').toLowerCase();
    if (
      domain === 'users.noreply.github.com' ||
      domain === 'example.com' ||
      /^v?\d+\.\d+/.test(domain)
    ) {
      continue;
    }
    violations.push(`${relPath}: disallowed email address (@${domain})`);
  }

  if (options?.skipHex32Scan !== true) {
    const hexHits = content.match(HEX_32_TOKEN_RE);
    if (hexHits !== null && hexHits.length > 0) {
      violations.push(
        `${relPath}: 32-hex account/key identifier literal (${hexHits[0]?.slice(0, 8)}...)`,
      );
    }
  }

  return violations;
}

const SAMPLE_SIM_040_CODE = 'export const SIM_VERSION = "0.4.0";\n';
const SAMPLE_SIM_040_SHA256 = createHash('sha256')
  .update(SAMPLE_SIM_040_CODE, 'utf8')
  .digest('hex');

const DEFAULT_HTML_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/html; charset=utf-8',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; media-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

function createSampleIndexHtml(title: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta name="robots" content="noindex, nofollow, noarchive" />',
    `  <title>${title}</title>`,
    '  <script type="module" crossorigin src="/assets/index-test1234.js"></script>',
    '  <link rel="modulepreload" crossorigin href="/assets/pixi-test5678.js">',
    '</head>',
    '<body><main id="app"></main></body>',
    '</html>',
  ].join('\n');
}

function createMockLiveFetch(overrides?: {
  readonly rootHeaders?: Readonly<Record<string, string>>;
  readonly rootHtml?: string;
  readonly mapResponseMode?: '404' | 'spa-html' | 'leaked-json';
  readonly jsBundleBody?: string;
  readonly challengesStatus?: number;
  readonly joinTextPlainStatus?: number;
  readonly sim040Body?: string;
  readonly sim000AsHtml?: boolean;
}): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const isPylon = url.hostname.startsWith('pylonfall.');
    const headersMap = new Headers(init?.headers);

    if (url.pathname === '/' && method === 'GET') {
      const html =
        overrides?.rootHtml ??
        createSampleIndexHtml(isPylon ? 'Pylon Fall' : 'Null Swarm');
      return new Response(html, {
        status: 200,
        headers: overrides?.rootHeaders ?? DEFAULT_HTML_HEADERS,
      });
    }

    if (url.pathname === '/robots.txt' && method === 'GET') {
      const body = isPylon
        ? 'User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /sim/\n'
        : 'User-agent: *\nAllow: /\nDisallow: /api/\n';
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Robots-Tag': 'noindex, nofollow, noarchive',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    if (url.pathname === '/api/health' && method === 'GET') {
      return Response.json(
        { ok: true, service: isPylon ? 'pylonfall-relay' : 'nullswarm-relay' },
        {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow, noarchive',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    if (url.pathname === '/api/unknown' && method === 'GET') {
      return Response.json(
        { error: 'Not Found' },
        {
          status: 404,
          headers: {
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow, noarchive',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    if (url.pathname === '/api/rooms/ci-smoke/join' && method === 'POST') {
      const ct = (headersMap.get('Content-Type') ?? '').toLowerCase();
      const status =
        overrides?.joinTextPlainStatus ??
        (ct.startsWith('application/json') ? 200 : 415);
      return Response.json(
        { error: 'Expected Content-Type: application/json' },
        {
          status,
          headers: {
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow, noarchive',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    if (
      isPylon &&
      (url.pathname === '/api/challenges/active' ||
        url.pathname === '/api/leaderboards/daily-2026-12-20')
    ) {
      const status = overrides?.challengesStatus ?? 404;
      return Response.json(
        status === 404 ? { error: 'Not Found' } : { activeSimVersion: '0.4.0' },
        {
          status,
          headers: {
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow, noarchive',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    if (isPylon && url.pathname === '/sim/v0.4.0.js' && method === 'GET') {
      return new Response(overrides?.sim040Body ?? SAMPLE_SIM_040_CODE, {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'X-Robots-Tag': 'noindex, nofollow, noarchive',
        },
      });
    }

    if (isPylon && url.pathname === '/sim/v0.3.0.js' && method === 'GET') {
      return new Response('export const SIM_VERSION = "0.3.0";\n'.repeat(40), {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'X-Robots-Tag': 'noindex, nofollow, noarchive',
        },
      });
    }

    if (isPylon && url.pathname === '/sim/v0.0.0.js' && method === 'GET') {
      if (overrides?.sim000AsHtml === true) {
        return new Response(createSampleIndexHtml('SPA Fallback Leak'), {
          status: 200,
          headers: DEFAULT_HTML_HEADERS,
        });
      }
      return Response.json(
        { error: 'Archived headless sim bundle not found for v0.0.0' },
        {
          status: 404,
          headers: {
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow, noarchive',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    if (url.pathname.startsWith('/assets/') && url.pathname.endsWith('.js')) {
      return new Response(
        overrides?.jsBundleBody ?? 'console.log("ironstep-bundle");\n',
        {
          status: 200,
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    if (url.pathname.startsWith('/assets/') && url.pathname.endsWith('.js.map')) {
      const mode = overrides?.mapResponseMode ?? '404';
      if (mode === 'leaked-json') {
        return new Response(
          JSON.stringify({ version: 3, sources: ['src/main.ts'], mappings: 'AAAA' }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          },
        );
      }
      if (mode === 'spa-html') {
        return new Response(createSampleIndexHtml('SPA Fallback'), {
          status: 200,
          headers: DEFAULT_HTML_HEADERS,
        });
      }
      return new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    return new Response('Unhandled mock route', { status: 500 });
  };
}

describe('Wave 4d.1 CI/CD pipeline, Linux CDP flags, live smoke verifier & public repo hygiene', () => {
  it('appends Linux-CI SwiftShader, sandbox, and mute-audio flags strictly when platform === "linux" && CI === "true"', async () => {
    const { LINUX_CI_CHROME_FLAGS, buildHeadlessChromeArgs } =
      await loadCdpHarness();

    expect(LINUX_CI_CHROME_FLAGS).toEqual([
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--mute-audio',
    ]);

    const baseOpts = {
      debugPort: 9222,
      userDataDir: '/tmp/ironstep-cdp-test',
      windowWidth: 1280,
      windowHeight: 720,
    };

    for (const nonLinuxCiCase of [
      { platform: 'win32', env: {} },
      { platform: 'win32', env: { CI: 'true' } },
      { platform: 'darwin', env: { CI: 'true' } },
      { platform: 'linux', env: {} },
      { platform: 'linux', env: { CI: 'false' } },
      { platform: 'linux', env: { CI: '1' } },
    ]) {
      const args = buildHeadlessChromeArgs({
        ...baseOpts,
        platform: nonLinuxCiCase.platform,
        env: nonLinuxCiCase.env,
      });
      for (const ciFlag of LINUX_CI_CHROME_FLAGS) {
        expect(
          args,
          `expected ${ciFlag} omitted on platform=${nonLinuxCiCase.platform} CI=${String(nonLinuxCiCase.env.CI)}`,
        ).not.toContain(ciFlag);
      }
      expect(args.at(-1)).toBe('about:blank');
    }

    const linuxCiArgs = buildHeadlessChromeArgs({
      ...baseOpts,
      platform: 'linux',
      env: { CI: 'true' },
    });
    expect(linuxCiArgs).toContain('--headless=new');
    expect(linuxCiArgs).toContain('--remote-debugging-port=9222');
    expect(linuxCiArgs).toContain('--window-size=1280,720');
    for (const ciFlag of LINUX_CI_CHROME_FLAGS) {
      expect(linuxCiArgs).toContain(ciFlag);
    }
    expect(linuxCiArgs.at(-1)).toBe('about:blank');
  });

  it('verifies live HTTPS security headers, CSRF 415, parked leaderboards, R2 sim archives, and 0 .js.map leaks across both domains', async () => {
    const smoke = await loadLiveSmoke();
    expect(smoke.PYLONFALL_LIVE_ORIGIN).toBe('https://pylonfall.terribleturtles.dev');
    expect(smoke.NULLSWARM_LIVE_ORIGIN).toBe('https://nullswarm.terribleturtles.dev');

    const observedRedirects: (RequestRedirect | undefined)[] = [];
    const baseMockFetch = createMockLiveFetch({ mapResponseMode: '404' });
    const pass404 = await smoke.verifyLiveSmoke({
      fetchImpl: async (input, init) => {
        observedRedirects.push(init?.redirect);
        return await baseMockFetch(input, init);
      },
      expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
    });
    expect(pass404.ok).toBe(true);
    expect(observedRedirects.length).toBeGreaterThan(0);
    expect(observedRedirects.every((mode) => mode === 'error')).toBe(true);
    expect(pass404.checkedOrigins).toEqual([
      'https://pylonfall.terribleturtles.dev',
      'https://nullswarm.terribleturtles.dev',
    ]);
    expect(pass404.checkedScriptBundles).toBe(4);
    expect(pass404.sim040Sha256).toBe(SAMPLE_SIM_040_SHA256);

    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: async (_input, init) => {
          if (init?.redirect === 'error') {
            throw new TypeError('fetch failed: unexpected redirect with redirect=error');
          }
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://evil.example/' },
          });
        },
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/redirect|HTTP 200/i);

    const passSpaFallback = await smoke.verifyLiveSmoke({
      fetchImpl: createMockLiveFetch({ mapResponseMode: 'spa-html' }),
      expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
    });
    expect(passSpaFallback.ok).toBe(true);

    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({ mapResponseMode: 'leaked-json' }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/\.map|sourcemap/i);

    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({
          jsBundleBody: 'console.log(1);\n//# sourceMappingURL=index.js.map\n',
        }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/sourceMappingURL/i);

    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({
          rootHtml:
            '<!doctype html><html><head><meta name="robots" content="noindex"></head><body></body></html>',
        }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/script/i);

    const missingCspHeaders = { ...DEFAULT_HTML_HEADERS };
    delete missingCspHeaders['Content-Security-Policy'];
    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({ rootHeaders: missingCspHeaders }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/Content-Security-Policy/i);

    const weakenedScriptCspHeaders = {
      ...DEFAULT_HTML_HEADERS,
      'Content-Security-Policy': DEFAULT_HTML_HEADERS[
        'Content-Security-Policy'
      ]!.replace("script-src 'self' 'unsafe-eval'", "script-src 'self' 'unsafe-eval' 'unsafe-inline'"),
    };
    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({ rootHeaders: weakenedScriptCspHeaders }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/Content-Security-Policy[\s\S]*script-src/i);

    const omittedObjectSrcCspHeaders = {
      ...DEFAULT_HTML_HEADERS,
      'Content-Security-Policy': DEFAULT_HTML_HEADERS[
        'Content-Security-Policy'
      ]!.replace("; object-src 'none'", ''),
    };
    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({ rootHeaders: omittedObjectSrcCspHeaders }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/Content-Security-Policy[\s\S]*object-src/i);

    const duplicateDirectiveCspHeaders = {
      ...DEFAULT_HTML_HEADERS,
      'Content-Security-Policy': `${DEFAULT_HTML_HEADERS['Content-Security-Policy']}; connect-src *`,
    };
    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({ rootHeaders: duplicateDirectiveCspHeaders }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/Content-Security-Policy[\s\S]*duplicate/i);

    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({ joinTextPlainStatus: 200 }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/415/);

    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({ challengesStatus: 200 }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/404/);

    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({
          sim040Body: 'export const SIM_VERSION = "0.4.0-tampered";\n',
        }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/sha256|digest/i);

    await expect(
      smoke.verifyLiveSmoke({
        fetchImpl: createMockLiveFetch({ sim000AsHtml: true }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      }),
    ).rejects.toThrow(/v0\.0\.0\.js|404/);
  });

  it('extends default verify:live propagation retry window to >=60s, busts retry caches safely, and recovers from transient text/html fallbacks and request timeouts', async () => {
    const smoke = await loadLiveSmoke();

    // 1. Default CLI retry window covers >=60s via deterministic capped backoff
    const defaultCli = smoke.parseCliArgs([]);
    expect(defaultCli).toEqual({
      maxAttempts: smoke.DEFAULT_CLI_MAX_ATTEMPTS,
      retryDelayMs: smoke.DEFAULT_CLI_RETRY_DELAY_MS,
      maxRetryDelayMs: smoke.DEFAULT_CLI_MAX_RETRY_DELAY_MS,
      timeoutMs: smoke.DEFAULT_TIMEOUT_MS,
    });
    expect(defaultCli.maxAttempts).toBeGreaterThanOrEqual(9);
    const defaultSchedule: number[] = [];
    for (let attempt = 1; attempt < defaultCli.maxAttempts; attempt++) {
      defaultSchedule.push(
        smoke.computeRetryDelayMs(
          attempt,
          defaultCli.retryDelayMs,
          defaultCli.maxRetryDelayMs,
        ),
      );
    }
    const totalDefaultWaitMs = defaultSchedule.reduce((sum, ms) => sum + ms, 0);
    expect(totalDefaultWaitMs).toBeGreaterThanOrEqual(60_000);
    for (let i = 1; i < defaultSchedule.length; i++) {
      expect(defaultSchedule[i]!).toBeGreaterThanOrEqual(defaultSchedule[i - 1]!);
      expect(defaultSchedule[i]!).toBeLessThanOrEqual(defaultCli.maxRetryDelayMs);
    }

    expect(smoke.parseCliArgs(['--retries', '0'])).toEqual({
      maxAttempts: 1,
      retryDelayMs: smoke.DEFAULT_CLI_RETRY_DELAY_MS,
      maxRetryDelayMs: smoke.DEFAULT_CLI_MAX_RETRY_DELAY_MS,
      timeoutMs: smoke.DEFAULT_TIMEOUT_MS,
    });
    expect(
      smoke.parseCliArgs(['--retries', '5', '--retry-delay-ms', '4000']),
    ).toEqual({
      maxAttempts: 6,
      retryDelayMs: 4000,
      maxRetryDelayMs: 4000,
      timeoutMs: smoke.DEFAULT_TIMEOUT_MS,
    });
    expect(
      smoke.parseCliArgs([
        '--retries',
        '3',
        '--retry-delay-ms',
        '2000',
        '--max-retry-delay-ms',
        '8000',
        '--timeout-ms',
        '9000',
      ]),
    ).toEqual({
      maxAttempts: 4,
      retryDelayMs: 2000,
      maxRetryDelayMs: 8000,
      timeoutMs: 9000,
    });
    expect(() => smoke.parseCliArgs(['--retries', '-1'])).toThrow(/--retries/);
    expect(() => smoke.parseCliArgs(['--retries', '2abc'])).toThrow(/--retries/);
    expect(() => smoke.parseCliArgs(['--retry-delay-ms', '-5'])).toThrow(
      /--retry-delay-ms/,
    );
    expect(() => smoke.parseCliArgs(['--max-retry-delay-ms', 'nope'])).toThrow(
      /--max-retry-delay-ms/,
    );
    expect(() => smoke.parseCliArgs(['--timeout-ms', '0'])).toThrow(/--timeout-ms/);
    expect(() => smoke.parseCliArgs(['--bogus'])).toThrow(/Unknown CLI argument/);

    // 2. Transient Workers Assets SPA text/html fallback settling to application/javascript
    const baseMockFetch = createMockLiveFetch({ mapResponseMode: '404' });
    let nullswarmBundleHits = 0;
    const observedNullswarmBundleUrls: string[] = [];
    const observedNullswarmMapUrls: string[] = [];
    const observedPostJoinUrls: string[] = [];
    const observedGetCacheHeaders: {
      readonly cache: RequestCache | undefined;
      readonly cacheControl: string | null;
      readonly pragma: string | null;
    }[] = [];

    const propagationFetch = async (
      input: string | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const reqHeaders = new Headers(init?.headers);
      if (method === 'GET') {
        observedGetCacheHeaders.push({
          cache: init?.cache,
          cacheControl: reqHeaders.get('Cache-Control'),
          pragma: reqHeaders.get('Pragma'),
        });
      }
      if (url.pathname === '/api/rooms/ci-smoke/join' && method === 'POST') {
        observedPostJoinUrls.push(url.href);
      }
      if (
        url.hostname.startsWith('nullswarm.') &&
        url.pathname === '/assets/index-test1234.js'
      ) {
        nullswarmBundleHits++;
        observedNullswarmBundleUrls.push(url.href);
        if (nullswarmBundleHits <= 3) {
          return new Response(createSampleIndexHtml('Null Swarm'), {
            status: 200,
            headers: DEFAULT_HTML_HEADERS,
          });
        }
      }
      if (
        url.hostname.startsWith('nullswarm.') &&
        url.pathname === '/assets/index-test1234.js.map'
      ) {
        observedNullswarmMapUrls.push(url.href);
      }
      return await baseMockFetch(input, init);
    };

    const recordedDelays: number[] = [];
    const retryEvents: LiveSmokeRetryEvent[] = [];
    const settled = await smoke.verifyLiveSmoke({
      ...defaultCli,
      fetchImpl: propagationFetch,
      expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      sleepImpl: async (ms: number) => {
        recordedDelays.push(ms);
      },
      onRetry: (evt) => {
        retryEvents.push(evt);
      },
    });

    expect(settled.ok).toBe(true);
    expect(settled.attempts).toBe(4);
    expect(settled.checkedScriptBundles).toBe(4);
    expect(recordedDelays).toEqual(defaultSchedule.slice(0, 3));
    expect(retryEvents.length).toBe(3);
    for (const evt of retryEvents) {
      const errMsg = evt.error instanceof Error ? evt.error.message : String(evt.error);
      expect(errMsg).toMatch(/expected JavaScript Content-Type.*text\/html/i);
    }

    // Attempt 1 uses canonical URL; retries append _smoke_retry without corrupting .js.map
    expect(observedNullswarmBundleUrls).toEqual([
      'https://nullswarm.terribleturtles.dev/assets/index-test1234.js',
      'https://nullswarm.terribleturtles.dev/assets/index-test1234.js?_smoke_retry=2',
      'https://nullswarm.terribleturtles.dev/assets/index-test1234.js?_smoke_retry=3',
      'https://nullswarm.terribleturtles.dev/assets/index-test1234.js?_smoke_retry=4',
    ]);
    expect(observedNullswarmMapUrls).toEqual([
      'https://nullswarm.terribleturtles.dev/assets/index-test1234.js.map?_smoke_retry=4',
    ]);
    expect(
      observedPostJoinUrls.every((href) => !href.includes('_smoke_retry')),
    ).toBe(true);
    expect(observedGetCacheHeaders.length).toBeGreaterThan(0);
    expect(
      observedGetCacheHeaders.every(
        (entry) =>
          entry.cache === 'no-store' &&
          entry.cacheControl === 'no-cache' &&
          entry.pragma === 'no-cache',
      ),
    ).toBe(true);

    // 3. Persistent text/html fallback exhausts maxAttempts and surfaces the final error
    const exhaustedDelays: number[] = [];
    await expect(
      smoke.verifyLiveSmoke({
        maxAttempts: 4,
        retryDelayMs: 3000,
        maxRetryDelayMs: 10_000,
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          if (
            url.hostname.startsWith('nullswarm.') &&
            url.pathname === '/assets/index-test1234.js'
          ) {
            return new Response(createSampleIndexHtml('Null Swarm'), {
              status: 200,
              headers: DEFAULT_HTML_HEADERS,
            });
          }
          return await baseMockFetch(input, init);
        },
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
        sleepImpl: async (ms: number) => {
          exhaustedDelays.push(ms);
        },
      }),
    ).rejects.toThrow(/expected JavaScript Content-Type.*text\/html/i);
    expect(exhaustedDelays).toEqual([3000, 4500, 6750]);

    // 4. Direct verifyBundleAndNoSourcemapLeak keeps .js.map on pathname even with existing query params
    const directRequestedUrls: string[] = [];
    await smoke.verifyBundleAndNoSourcemapLeak(
      async (input, init) => {
        directRequestedUrls.push(String(input));
        return await baseMockFetch(input, init);
      },
      'https://nullswarm.terribleturtles.dev/assets/index-test1234.js?v=1',
      5000,
      3,
    );
    expect(directRequestedUrls).toEqual([
      'https://nullswarm.terribleturtles.dev/assets/index-test1234.js?v=1&_smoke_retry=3',
      'https://nullswarm.terribleturtles.dev/assets/index-test1234.js.map?_smoke_retry=3',
    ]);

    const leakedMapFetch = createMockLiveFetch({ mapResponseMode: 'leaked-json' });
    await expect(
      smoke.verifyBundleAndNoSourcemapLeak(
        leakedMapFetch,
        'https://nullswarm.terribleturtles.dev/assets/index-test1234.js?v=1',
        5000,
        3,
      ),
    ).rejects.toThrow(/\.map|sourcemap/i);

    // 5. Real AbortSignal.timeout(timeoutMs) triggers on hung requests, retries, and recovers or exhausts
    let hungAttempts = 0;
    const timeoutThenRecoverDelays: number[] = [];
    const recoveredFromTimeout = await smoke.verifyLiveSmoke({
      maxAttempts: 3,
      retryDelayMs: 1000,
      maxRetryDelayMs: 1000,
      timeoutMs: 30,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (
          url.hostname.startsWith('nullswarm.') &&
          url.pathname === '/assets/index-test1234.js'
        ) {
          hungAttempts++;
          if (hungAttempts === 1) {
            return await new Promise<Response>((_resolve, reject) => {
              const signal = init?.signal;
              if (signal === undefined || signal === null) {
                reject(new Error('Expected AbortSignal on fetchWithTimeout'));
                return;
              }
              if (signal.aborted) {
                reject(signal.reason);
                return;
              }
              signal.addEventListener(
                'abort',
                () => {
                  reject(signal.reason);
                },
                { once: true },
              );
            });
          }
        }
        return await baseMockFetch(input, init);
      },
      expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
      sleepImpl: async (ms: number) => {
        timeoutThenRecoverDelays.push(ms);
      },
    });
    expect(recoveredFromTimeout.ok).toBe(true);
    expect(recoveredFromTimeout.attempts).toBe(2);
    expect(timeoutThenRecoverDelays).toEqual([1000]);

    const alwaysTimeoutDelays: number[] = [];
    await expect(
      smoke.verifyLiveSmoke({
        maxAttempts: 2,
        retryDelayMs: 500,
        maxRetryDelayMs: 500,
        timeoutMs: 25,
        fetchImpl: async (_input, init) =>
          await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal === undefined || signal === null) {
              reject(new Error('Expected AbortSignal on fetchWithTimeout'));
              return;
            }
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            signal.addEventListener(
              'abort',
              () => {
                reject(signal.reason);
              },
              { once: true },
            );
          }),
        expectedSim040Sha256: SAMPLE_SIM_040_SHA256,
        sleepImpl: async (ms: number) => {
          alwaysTimeoutDelays.push(ms);
        },
      }),
    ).rejects.toThrow(/abort|timeout/i);
    expect(alwaysTimeoutDelays).toEqual([500]);
  });

  it('wires build:sim:freeze:r2, verify:live, and TerribleTurtle/ironstep repository metadata across package.json manifests', () => {
    const rootPkg: unknown = JSON.parse(
      readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
    );
    const enginePkg: unknown = JSON.parse(
      readFileSync(join(ENGINE_PKG_ROOT, 'package.json'), 'utf8'),
    );
    const pylonPkg: unknown = JSON.parse(
      readFileSync(join(REPO_ROOT, 'apps', 'pylonfall', 'package.json'), 'utf8'),
    );

    expect(isPlainRecord(rootPkg)).toBe(true);
    expect(isPlainRecord(enginePkg)).toBe(true);
    expect(isPlainRecord(pylonPkg)).toBe(true);
    if (
      !isPlainRecord(rootPkg) ||
      !isPlainRecord(enginePkg) ||
      !isPlainRecord(pylonPkg)
    ) {
      return;
    }

    const expectedRepoUrl = 'https://github.com/TerribleTurtle/ironstep.git';
    expect(rootPkg['repository']).toEqual({
      type: 'git',
      url: expectedRepoUrl,
    });
    expect(enginePkg['repository']).toEqual({
      type: 'git',
      url: expectedRepoUrl,
      directory: 'packages/engine',
    });

    const rootScripts = rootPkg['scripts'];
    const pylonScripts = pylonPkg['scripts'];
    expect(isPlainRecord(rootScripts)).toBe(true);
    expect(isPlainRecord(pylonScripts)).toBe(true);
    if (!isPlainRecord(rootScripts) || !isPlainRecord(pylonScripts)) return;

    expect(rootScripts['build:sim:freeze:r2']).toBe(
      'npm run build:sim:freeze:r2 -w apps/pylonfall',
    );
    expect(rootScripts['verify:live']).toBe(
      'node scripts/verify-live-smoke.mjs',
    );
    expect(pylonScripts['build:sim:freeze:r2']).toBe(
      'npm run build:engine && node scripts/build-sim-archive.mjs --freeze --r2',
    );
  });

  it('enforces least-privilege T3 GitHub Actions invariants in .github/workflows/ci-deploy.yml', () => {
    const workflowPath = join(REPO_ROOT, '.github', 'workflows', 'ci-deploy.yml');
    expect(existsSync(workflowPath)).toBe(true);
    const yaml = readFileSync(workflowPath, 'utf8');

    expect(yaml).toMatch(/^permissions:\s*\n\s+contents:\s*read\s*$/m);
    expect(yaml).not.toMatch(/:\s*write\b/);
    expect(yaml).not.toMatch(/\bpull_request_target\b/);
    expect(yaml).not.toContain('secrets[');
    expect(yaml).toMatch(/CF_SEND_TELEMETRY:\s*["']false["']/);
    expect(yaml).toMatch(/\bpull_request:/);
    expect(yaml).toMatch(/\bworkflow_dispatch:/);
    expect(yaml).not.toMatch(/actions\/(?:upload|download)-artifact/);

    const headerBeforeJobs = extractWorkflowHeaderBeforeJobs(yaml);
    expect(headerBeforeJobs).toMatch(/^concurrency:\s*\n\s+group:\s*\$\{\{[^\n]*refs\/heads\/main[^\n]*cloudflare-production-pipeline[^\n]*\}\}\s*\n\s+cancel-in-progress:\s*\$\{\{\s*!\(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\)\s*\}\}/m);

    const jobNames = extractWorkflowJobNames(yaml);
    expect(jobNames).toEqual([
      'verify-unit',
      'verify-browser-pylonfall',
      'verify-browser-nullswarm',
      'verify',
      'deploy',
    ]);

    const usesLines = yaml
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => /^\s*(?:-\s+)?uses:\s+/.test(line));
    expect(usesLines.length).toBeGreaterThanOrEqual(8);
    for (const usesLine of usesLines) {
      expect(
        usesLine,
        `expected immutable 40-char commit SHA pin on "${usesLine.trim()}"`,
      ).toMatch(/^\s*(?:-\s+)?uses:\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}(?:\s+#.*)?$/);
    }

    const verifyUnitBlock = extractWorkflowJobBlock(yaml, 'verify-unit');
    const verifyBrowserPylonfallBlock = extractWorkflowJobBlock(
      yaml,
      'verify-browser-pylonfall',
    );
    const verifyBrowserNullswarmBlock = extractWorkflowJobBlock(
      yaml,
      'verify-browser-nullswarm',
    );
    const verifyBlock = extractWorkflowJobBlock(yaml, 'verify');

    const allVerifyBlocks = [
      verifyUnitBlock,
      verifyBrowserPylonfallBlock,
      verifyBrowserNullswarmBlock,
      verifyBlock,
    ];
    for (const block of allVerifyBlocks) {
      expect(block).toMatch(/runs-on:\s*ubuntu-latest/);
      expect(block).toMatch(/^\s+timeout-minutes:\s*\d+\s*$/m);
      expect(block).not.toContain('secrets.');
      expect(block).not.toMatch(/\bsecrets(?:\.|\[)/);
      expect(block).not.toContain('CLOUDFLARE_API_TOKEN');
      expect(block).not.toContain('CLOUDFLARE_ACCOUNT_ID');
      expect(block).not.toMatch(/^\s+environment:/m);
      expect(block).not.toMatch(/npx cf deploy --prebuilt(?!\s+--dry-run)/);
      expect(block).not.toContain('npm run build:sim:freeze:r2');
    }

    for (const parallelBlock of [
      verifyUnitBlock,
      verifyBrowserPylonfallBlock,
      verifyBrowserNullswarmBlock,
    ]) {
      expect(parallelBlock).not.toMatch(/^\s+needs:/m);
      expect(parallelBlock).toMatch(/node-version:\s*['"]?22['"]?/);
      expect(parallelBlock).toContain('npm ci');
    }

    expect(verifyUnitBlock).toContain('npm run verify');
    expect(verifyUnitBlock).toContain('npm pack --dry-run -w packages/engine');
    expect(verifyUnitBlock).toContain('npm run build:sim:freeze:dry-run');
    expect(verifyUnitBlock).toContain('working-directory: apps/pylonfall');
    expect(verifyUnitBlock).toContain('working-directory: apps/nullswarm');
    const verifyUnitBuildSteps = extractJobStepBlocks(verifyUnitBlock).filter(
      (step) => step.includes('npx cf build'),
    );
    expect(verifyUnitBuildSteps.length).toBe(2);
    for (const buildStep of verifyUnitBuildSteps) {
      expect(buildStep).toContain('.cloudflare/output/v1/workers/default/assets');
      expect(buildStep).toContain("find \"$assets_dir\" -type f -name '*.map'");
      expect(buildStep).toContain('npx cf deploy --prebuilt --dry-run');
      expect(buildStep).not.toMatch(/npx cf deploy --prebuilt(?!\s+--dry-run)/);
    }

    const pylonEngineBuildIdx = verifyBrowserPylonfallBlock.indexOf(
      'npm run build -w packages/engine',
    );
    const pylonBrowserIdx = verifyBrowserPylonfallBlock.indexOf(
      'npm run test:browser -w apps/pylonfall',
    );
    expect(pylonEngineBuildIdx).toBeGreaterThan(-1);
    expect(pylonBrowserIdx).toBeGreaterThan(pylonEngineBuildIdx);

    const nullswarmEngineBuildIdx = verifyBrowserNullswarmBlock.indexOf(
      'npm run build -w packages/engine',
    );
    const nullswarmBrowserIdx = verifyBrowserNullswarmBlock.indexOf(
      'npm run test:browser -w apps/nullswarm',
    );
    expect(nullswarmEngineBuildIdx).toBeGreaterThan(-1);
    expect(nullswarmBrowserIdx).toBeGreaterThan(nullswarmEngineBuildIdx);

    expect(verifyBlock).toMatch(
      /^\s+name:\s*Verify, Browser CDP & Dry-Run Deploy\s*$/m,
    );
    expect(verifyBlock).toMatch(/^\s+if:\s*always\(\)\s*$/m);
    expect(verifyBlock).toMatch(
      /^\s+needs:\s*\n\s+-\s*verify-unit\s*\n\s+-\s*verify-browser-pylonfall\s*\n\s+-\s*verify-browser-nullswarm\s*$/m,
    );
    expect(verifyBlock).not.toContain('actions/checkout@');
    expect(verifyBlock).toContain(
      'VERIFY_UNIT_RESULT: ${{ needs.verify-unit.result }}',
    );
    expect(verifyBlock).toContain(
      'VERIFY_BROWSER_PYLONFALL_RESULT: ${{ needs.verify-browser-pylonfall.result }}',
    );
    expect(verifyBlock).toContain(
      'VERIFY_BROWSER_NULLSWARM_RESULT: ${{ needs.verify-browser-nullswarm.result }}',
    );
    const verifyAggregatorSteps = extractJobStepBlocks(verifyBlock);
    expect(verifyAggregatorSteps.length).toBe(1);
    const aggregatorRunIdx = verifyAggregatorSteps[0]?.indexOf('run: |') ?? -1;
    expect(aggregatorRunIdx).toBeGreaterThan(-1);
    const aggregatorRunScript =
      verifyAggregatorSteps[0]?.slice(aggregatorRunIdx) ?? '';
    expect(aggregatorRunScript).not.toContain('${{');
    expect(aggregatorRunScript).toContain('[ "${VERIFY_UNIT_RESULT}" != "success" ]');
    expect(aggregatorRunScript).toContain(
      '[ "${VERIFY_BROWSER_PYLONFALL_RESULT}" != "success" ]',
    );
    expect(aggregatorRunScript).toContain(
      '[ "${VERIFY_BROWSER_NULLSWARM_RESULT}" != "success" ]',
    );
    expect(aggregatorRunScript).toContain('exit 1');

    const deployBlock = extractWorkflowJobBlock(yaml, 'deploy');
    expect(deployBlock).toMatch(/needs:\s*verify\b/);
    expect(deployBlock).toContain(
      "if: github.event_name == 'push' && github.ref == 'refs/heads/main'",
    );
    expect(deployBlock).toMatch(/^\s+environment:\s*production\s*$/m);
    expect(deployBlock).toMatch(
      /concurrency:\s*\n\s+group:\s*cloudflare-production\s*\n\s+cancel-in-progress:\s*false/,
    );
    expect(deployBlock).toContain('secrets.CLOUDFLARE_API_TOKEN');
    expect(deployBlock).toContain('secrets.CLOUDFLARE_ACCOUNT_ID');

    const freezeIdx = deployBlock.indexOf('npm run build:sim:freeze:r2');
    const checkR2Idx = deployBlock.indexOf('npm run build:sim:check-r2');
    const firstLiveDeployMatch = /npx cf deploy --prebuilt(?!\s+--dry-run)/.exec(
      deployBlock,
    );
    const liveSmokeIdx = deployBlock.indexOf('npm run verify:live');

    expect(freezeIdx).toBeGreaterThan(-1);
    expect(checkR2Idx).toBeGreaterThan(freezeIdx);
    expect(firstLiveDeployMatch).not.toBeNull();
    const firstLiveDeployIdx = firstLiveDeployMatch?.index ?? -1;
    expect(firstLiveDeployIdx).toBeGreaterThan(checkR2Idx);
    expect(liveSmokeIdx).toBeGreaterThan(firstLiveDeployIdx);
    expect(deployBlock).toContain('working-directory: apps/pylonfall');
    expect(deployBlock).toContain('working-directory: apps/nullswarm');
    expect(deployBlock).toContain('.cloudflare/output/v1/workers/default/assets');

    let checkoutStepCount = 0;
    for (const stepBlock of [
      ...extractJobStepBlocks(verifyUnitBlock),
      ...extractJobStepBlocks(verifyBrowserPylonfallBlock),
      ...extractJobStepBlocks(verifyBrowserNullswarmBlock),
      ...verifyAggregatorSteps,
      ...extractJobStepBlocks(deployBlock),
    ]) {
      if (stepBlock.includes('actions/checkout@')) {
        checkoutStepCount++;
        expect(stepBlock).toMatch(/persist-credentials:\s*false\b/);
      }
    }
    expect(checkoutStepCount).toBe(4);

    const deployStepBlocks = extractJobStepBlocks(deployBlock);
    const buildStepsInDeploy = deployStepBlocks.filter((step) =>
      step.includes('npx cf build'),
    );
    expect(buildStepsInDeploy.length).toBe(2);
    for (const buildStep of buildStepsInDeploy) {
      expect(buildStep).toContain('.cloudflare/output/v1/workers/default/assets');
      expect(buildStep).toContain('npx cf deploy --prebuilt --dry-run');
      expect(buildStep).not.toMatch(/npx cf deploy --prebuilt(?!\s+--dry-run)/);
      expect(buildStep).not.toMatch(/\bsecrets(?:\.|\[)/);
      expect(buildStep).not.toContain('CLOUDFLARE_API_TOKEN');
      expect(buildStep).not.toContain('CLOUDFLARE_ACCOUNT_ID');
    }

    const secretStepsInDeploy = deployStepBlocks.filter((step) =>
      /\bsecrets(?:\.|\[)/.test(step),
    );
    expect(secretStepsInDeploy.length).toBe(3);
    expect(secretStepsInDeploy[0]).toContain('npm run build:sim:freeze:r2');
    expect(secretStepsInDeploy[0]).toContain('npm run build:sim:check-r2');
    expect(secretStepsInDeploy[0]).not.toContain('npx cf build');
    expect(secretStepsInDeploy[1]).toContain('working-directory: apps/pylonfall');
    expect(secretStepsInDeploy[1]).toMatch(/npx cf deploy --prebuilt(?!\s+--dry-run)/);
    expect(secretStepsInDeploy[1]).not.toContain('npx cf build');
    expect(secretStepsInDeploy[2]).toContain('working-directory: apps/nullswarm');
    expect(secretStepsInDeploy[2]).toMatch(/npx cf deploy --prebuilt(?!\s+--dry-run)/);
    expect(secretStepsInDeploy[2]).not.toContain('npx cf build');

    for (const nonSecretDeployStep of deployStepBlocks.filter(
      (step) => !secretStepsInDeploy.includes(step),
    )) {
      expect(nonSecretDeployStep).not.toContain('CLOUDFLARE_API_TOKEN');
      expect(nonSecretDeployStep).not.toContain('CLOUDFLARE_ACCOUNT_ID');
    }
  });

  it('enforces fail-closed public-repo hygiene across git ls-files and .gitignore', () => {
    const sampleDocName = FORBIDDEN_LOCAL_DOC_TOKENS[0] ?? '';
    expect(
      scanTextForPublicHygieneViolations(
        'synthetic.md',
        `See ${sampleDocName} and ${FORBIDDEN_LOCAL_DIR_TOKEN}/rules`,
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      scanTextForPublicHygieneViolations(
        'synthetic.ts',
        ['C:', 'Users', 'alice', 'project'].join('\\'),
      ),
    ).toEqual(['synthetic.ts: personal Windows user path']);
    expect(
      scanTextForPublicHygieneViolations(
        'synthetic.ts',
        `contact ${['dev.person', 'gmail.com'].join('@')} for help`,
      ),
    ).toEqual(['synthetic.ts: disallowed email address (@gmail.com)']);
    expect(
      scanTextForPublicHygieneViolations(
        'synthetic.ts',
        `account = "${['a1b2c3d4e5f60718', '293a4b5c6d7e8f90'].join('')}"`,
      ).length,
    ).toBe(1);
    expect(
      scanTextForPublicHygieneViolations(
        'synthetic.ts',
        'author = "5100566+TerribleTurtle@users.noreply.github.com" // checkout@v4',
      ),
    ).toEqual([]);

    const gitignoreText = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');
    const gitignoreLines = new Set(
      gitignoreText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#')),
    );
    for (const requiredIgnore of [
      '*.log',
      '*.tsbuildinfo',
      'Thumbs.db',
      'Desktop.ini',
      '.vscode/',
      '.idea/',
    ]) {
      expect(
        gitignoreLines.has(requiredIgnore),
        `expected .gitignore to contain "${requiredIgnore}"`,
      ).toBe(true);
    }

    const rawPaths = execFileSync(
      'git',
      [
        '-c',
        'core.quotePath=false',
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const repoFiles = Array.from(
      new Set(
        rawPaths
          .split(/\r?\n/)
          .map((p) => p.trim().replace(/\\/g, '/'))
          .filter((p) => p.length > 0),
      ),
    ).sort();
    expect(repoFiles.length).toBeGreaterThanOrEqual(195);

    const forbiddenLowerDocs = new Set(
      FORBIDDEN_LOCAL_DOC_TOKENS.map((name) => name.toLowerCase()),
    );
    const lowerDirPrefix = `${FORBIDDEN_LOCAL_DIR_TOKEN.toLowerCase()}/`;
    const violations: string[] = [];

    for (const relPath of repoFiles) {
      const lower = relPath.toLowerCase();
      const baseName = lower.split('/').at(-1) ?? lower;
      if (
        forbiddenLowerDocs.has(lower) ||
        forbiddenLowerDocs.has(baseName) ||
        lower.startsWith(lowerDirPrefix) ||
        lower.startsWith('scratch/') ||
        FORBIDDEN_FINDINGS_FILE_RE.test(relPath)
      ) {
        violations.push(`${relPath}: forbidden tracked local planning/agent path`);
        continue;
      }
      if (lower.endsWith('.map')) {
        violations.push(`${relPath}: forbidden tracked sourcemap file`);
        continue;
      }

      const absPath = join(REPO_ROOT, relPath);
      if (!existsSync(absPath) || !statSync(absPath).isFile()) {
        continue;
      }
      const content = readFileSync(absPath, 'utf8');
      violations.push(
        ...scanTextForPublicHygieneViolations(relPath, content, {
          skipHex32Scan: false,
        }),
      );
    }

    expect(violations).toEqual([]);
  });

  it('dumps a self-contained co-op repro bundle JSON file on browser scenario failure and skips when failures are empty', async () => {
    const { dumpCoopReproBundleOnFailure } = await loadCdpHarness();
    const tempDir = mkdtempSync(join(tmpdir(), 'ironstep-coop-repro-'));
    try {
      const noOp = await dumpCoopReproBundleOnFailure({
        appName: 'nullswarm',
        scenario: 'coop-multitab-jitter',
        roomId: 'room-clean',
        url: 'http://127.0.0.1:5173/?seed=1337',
        failures: [],
        outputDir: tempDir,
      });
      expect(noOp).toBeNull();

      const fakeServerBundle = {
        roomId: 'room-fail-1',
        simVersion: '0.4.0',
        seed: 1337,
        configHex: '1e00',
        branchId: 0,
        currentTick: 42,
        replayStreamHex: '010203',
        desync: null,
        safeSpots: [],
      };
      const dumpedPath = await dumpCoopReproBundleOnFailure({
        appName: 'nullswarm',
        scenario: 'coop-multitab-jitter',
        roomId: 'room-fail-1',
        url: 'http://127.0.0.1:5173/?seed=1337',
        failures: ['Expected 2P jitter sync'],
        extraContext: { jitterStats: { delayedRx: 14, delayedTx: 3 } },
        outputDir: tempDir,
        fetchImpl: async (input: string) => {
          expect(input).toBe('http://127.0.0.1:5173/api/rooms/room-fail-1/bug-bundle');
          return Response.json(fakeServerBundle);
        },
      });
      expect(dumpedPath).not.toBeNull();
      expect(existsSync(dumpedPath ?? '')).toBe(true);
      const parsed: unknown = JSON.parse(readFileSync(dumpedPath ?? '', 'utf8'));
      expect(isPlainRecord(parsed)).toBe(true);
      if (isPlainRecord(parsed)) {
        expect(parsed['kind']).toBe('ironstep.browserCoopRepro');
        expect(parsed['roomId']).toBe('room-fail-1');
        expect(parsed['failures']).toEqual(['Expected 2P jitter sync']);
        expect(parsed['serverBundle']).toEqual(fakeServerBundle);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
