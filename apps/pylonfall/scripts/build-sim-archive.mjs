#!/usr/bin/env node
/**
 * Build standalone headless `sim/v<semver>.js` ES archive bundles containing strictly
 * pure `@terribleturtles/ironstep/sim` + `@terribleturtles/ironstep/spatial` + `src/game/sim/`
 * modules (zero PixiJS, DOM, audio, or WorkerRuntime), and provide a write-once R2 archive
 * freeze bridge via Cloudflare `cf` CLI.
 *
 * Usage:
 *   node scripts/build-sim-archive.mjs
 *   node scripts/build-sim-archive.mjs --freeze
 *   node scripts/build-sim-archive.mjs --freeze --r2 --dry-run
 *   node scripts/build-sim-archive.mjs --freeze --r2
 *   node scripts/build-sim-archive.mjs --check-r2
 *   node scripts/build-sim-archive.mjs --out-dir dist --freeze
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { build, defaultClientConditions } from 'vite';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const CONFIG_TS_PATH = path.join(APP_ROOT, 'src', 'game', 'sim', 'config.ts');
const CLOUDFLARE_CONFIG_PATH = path.join(APP_ROOT, 'cloudflare.config.ts');
const ARCHIVE_ENTRY_PATH = path.join(
  APP_ROOT,
  'src',
  'game',
  'sim',
  'archiveEntry.ts',
);

export function resolveCfBinPath() {
  try {
    const cfPkgPath = require.resolve('cf/package.json');
    const candidate = path.join(path.dirname(cfPkgPath), 'bin', 'cf');
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}
const DEFAULT_R2_BUCKET_NAME = 'pylonfall-sim-archive';
const SIM_ARCHIVE_CONTENT_TYPE = 'application/javascript; charset=utf-8';
const R2_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const R2_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const FORBIDDEN_BUNDLE_PATTERNS = [
  { label: 'external ES import statement', re: /^\s*import\s+/m },
  { label: 'pixi.js renderer reference', re: /\bpixi\.js\b/i },
  { label: 'PixiSwarmRenderer reference', re: /\bPixiSwarmRenderer\b/ },
  { label: 'Web Audio AudioContext reference', re: /\bAudioContext\b/ },
  { label: 'SoundEngine reference', re: /\bSoundEngine\b/ },
  { label: 'WorkerRuntime reference', re: /\bWorkerRuntime\b/ },
  { label: 'WorkerHost reference', re: /\bWorkerHost\b/ },
  { label: 'DevHud UI reference', re: /\bDevHud\b/ },
];

export function readSimVersionFromSource() {
  const source = readFileSync(CONFIG_TS_PATH, 'utf8');
  const match = /export\s+const\s+SIM_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(source);
  const simVersion = match?.[1] ?? '';
  if (!SEMVER_RE.test(simVersion)) {
    throw new Error(
      `Invalid or missing SIM_VERSION in src/game/sim/config.ts: "${simVersion}"`,
    );
  }
  return simVersion;
}

function extractSingleOutputChunk(rawBuildResult) {
  const outputs = Array.isArray(rawBuildResult) ? rawBuildResult : [rawBuildResult];
  const chunks = [];
  for (const out of outputs) {
    if (out && typeof out === 'object' && 'output' in out && Array.isArray(out.output)) {
      for (const item of out.output) {
        if (item && item.type === 'chunk') {
          chunks.push(item);
        }
      }
    }
  }
  if (chunks.length !== 1) {
    throw new Error(
      `Expected standalone single-chunk ES sim archive, got ${chunks.length} chunk(s)`,
    );
  }
  return chunks[0].code;
}

function assertPureHeadlessBundle(code, simVersion) {
  for (const { label, re } of FORBIDDEN_BUNDLE_PATTERNS) {
    if (re.test(code)) {
      throw new Error(
        `Headless sim archive v${simVersion} failed purity gate (found ${label})`,
      );
    }
  }
}

/**
 * Compile `src/game/sim/archiveEntry.ts` into `<outDir>/sim/v<semver>.js`.
 * When `freeze === true`, existing frozen files with differing bytes throw loudly
 * so published simulation archives remain strictly immutable.
 */
export async function buildHeadlessSimArchive(options = {}) {
  const simVersion = readSimVersionFromSource();
  const freeze = options.freeze === true;
  const requestedDirs =
    Array.isArray(options.outDirs) && options.outDirs.length > 0
      ? options.outDirs
      : [path.join(APP_ROOT, 'dist')];

  const uniqueDirs = [];
  const seen = new Set();
  for (const dir of requestedDirs) {
    const resolved = path.resolve(dir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      uniqueDirs.push(resolved);
    }
  }

  const extraConditions = Array.isArray(options.resolveConditions)
    ? options.resolveConditions.filter((c) => typeof c === 'string' && c.length > 0)
    : [];

  const buildResult = await build({
    root: APP_ROOT,
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    ...(extraConditions.length > 0
      ? {
          resolve: {
            conditions: [...extraConditions, ...defaultClientConditions],
          },
        }
      : {}),
    build: {
      target: 'es2022',
      write: false,
      sourcemap: false,
      minify: false,
      lib: {
        entry: ARCHIVE_ENTRY_PATH,
        formats: ['es'],
        fileName: () => `v${simVersion}.js`,
      },
    },
  });

  const code = extractSingleOutputChunk(buildResult);
  assertPureHeadlessBundle(code, simVersion);

  const sha256 = createHash('sha256').update(code, 'utf8').digest('hex');
  const relativeAssetPath = `sim/v${simVersion}.js`;
  const writtenPaths = [];

  for (const outDir of uniqueDirs) {
    const targetPath = path.join(outDir, 'sim', `v${simVersion}.js`);
    if (freeze && existsSync(targetPath)) {
      const existing = readFileSync(targetPath, 'utf8');
      if (existing !== code) {
        throw new Error(
          `Refusing to overwrite frozen immutable sim archive at ${targetPath} (bump SIM_VERSION before freezing modified simulation logic)`,
        );
      }
      writtenPaths.push(targetPath);
      continue;
    }

    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, code, 'utf8');
    writtenPaths.push(targetPath);
  }

  return {
    simVersion,
    relativeAssetPath,
    byteLength: Buffer.byteLength(code, 'utf8'),
    sha256,
    primaryBundlePath: writtenPaths[0],
    writtenPaths,
  };
}

export function readConfiguredR2BucketName() {
  if (existsSync(CLOUDFLARE_CONFIG_PATH)) {
    const source = readFileSync(CLOUDFLARE_CONFIG_PATH, 'utf8');
    const match =
      /SIM_ARCHIVE_BUCKET\s*:\s*bindings\.r2\(\s*\{[\s\S]*?name\s*:\s*['"]([^'"]+)['"]/.exec(
        source,
      );
    const configured = match?.[1]?.trim();
    if (configured) {
      if (!R2_BUCKET_NAME_RE.test(configured)) {
        throw new Error(
          `Invalid SIM_ARCHIVE_BUCKET name in cloudflare.config.ts: "${configured}"`,
        );
      }
      return configured;
    }
  }
  return DEFAULT_R2_BUCKET_NAME;
}

function resolveBucketName(explicitBucket) {
  const bucketName = (
    explicitBucket ??
    process.env.SIM_ARCHIVE_R2_BUCKET ??
    readConfiguredR2BucketName()
  ).trim();
  if (!R2_BUCKET_NAME_RE.test(bucketName)) {
    throw new Error(`Invalid R2 bucket name: "${bucketName}"`);
  }
  return bucketName;
}

function runCfCli(args) {
  const cfBinPath = resolveCfBinPath();
  const command = cfBinPath !== null ? process.execPath : 'cf';
  const fullArgs = cfBinPath !== null ? [cfBinPath, ...args] : args;
  const result = spawnSync(command, fullArgs, {
    cwd: APP_ROOT,
    shell: false,
    encoding: null,
    maxBuffer: R2_MAX_BUFFER_BYTES,
  });
  if (result.error) {
    throw new Error(
      `Failed to invoke Cloudflare CLI (${command}): ${result.error.message}`,
    );
  }
  return {
    status: result.status ?? 1,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(result.stderr)
      ? result.stderr.toString('utf8')
      : String(result.stderr ?? ''),
  };
}

function isR2ObjectNotFoundError(stderrText, stdoutText) {
  const combined = `${stderrText}\n${stdoutText}`.trim();
  if (combined.length === 0) {
    return false;
  }
  for (const candidate of [stderrText.trim(), stdoutText.trim()]) {
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      const errObj =
        parsed && typeof parsed === 'object' && 'error' in parsed
          ? parsed.error
          : parsed;
      if (errObj && typeof errObj === 'object') {
        if (errObj.status === 404) {
          return true;
        }
        if (
          Array.isArray(errObj.errors) &&
          errObj.errors.some(
            (item) => item && typeof item === 'object' && item.code === 10007,
          )
        ) {
          return true;
        }
      }
    } catch {
      // Fall through to text marker check below.
    }
  }
  return (
    /The specified key does not exist/i.test(combined) ||
    /\bNoSuchKey\b/i.test(combined)
  );
}

function formatCfCommandForDisplay(args) {
  const quoted = args.map((arg) =>
    /[\s;"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg,
  );
  return `npx cf ${quoted.join(' ')}`;
}

/**
 * Construct a pure, zero-side-effect R2 freeze plan aligned with `cloudflare.config.ts`
 * and `server/simArchive.ts` (`sim/v<semver>.js`).
 */
export function buildR2FreezePlan(buildResult, options = {}) {
  const bucketName = resolveBucketName(options.bucketName);
  const local = options.local === true;
  const persistTo =
    typeof options.persistTo === 'string' && options.persistTo.trim().length > 0
      ? path.resolve(APP_ROOT, options.persistTo.trim())
      : null;

  const objectKey = buildResult.relativeAssetPath;
  const bundlePath = path.resolve(buildResult.primaryBundlePath);
  const sharedFlags = [
    '--bucket-name',
    bucketName,
    ...(local ? ['--local'] : []),
    ...(persistTo !== null ? ['--persist-to', persistTo] : []),
  ];

  const getArgs = ['r2', 'objects', 'get', objectKey, ...sharedFlags];
  const putArgs = [
    'r2',
    'objects',
    'put',
    objectKey,
    ...sharedFlags,
    '--file',
    bundlePath,
    '--content-type',
    SIM_ARCHIVE_CONTENT_TYPE,
  ];

  return {
    bucketName,
    objectKey,
    bundlePath,
    simVersion: buildResult.simVersion,
    sha256: buildResult.sha256,
    byteLength: buildResult.byteLength,
    contentType: SIM_ARCHIVE_CONTENT_TYPE,
    local,
    persistTo,
    getArgs,
    putArgs,
    getCommandDisplay: formatCfCommandForDisplay(getArgs),
    putCommandDisplay: formatCfCommandForDisplay(putArgs),
  };
}

/**
 * Read-only R2 archive SHA-256 verification via `cf r2 objects get`.
 * Fails closed on auth, network, or bucket errors rather than masking them as missing.
 */
export function checkSimArchiveInR2(buildResult, options = {}) {
  const plan = buildR2FreezePlan(buildResult, options);
  if (options.dryRun === true) {
    return {
      status: 'dry-run',
      bucketName: plan.bucketName,
      objectKey: plan.objectKey,
      expectedSha256: plan.sha256,
      existingSha256: null,
      byteLength: null,
      plan,
    };
  }

  const getRes = runCfCli(plan.getArgs);
  if (getRes.status !== 0) {
    const stdoutText = getRes.stdout.toString('utf8');
    if (isR2ObjectNotFoundError(getRes.stderr, stdoutText)) {
      return {
        status: 'missing',
        bucketName: plan.bucketName,
        objectKey: plan.objectKey,
        expectedSha256: plan.sha256,
        existingSha256: null,
        byteLength: null,
        plan,
      };
    }
    const detail = (getRes.stderr || stdoutText).trim();
    throw new Error(
      `Failed to inspect R2 sim archive "${plan.objectKey}" in bucket "${plan.bucketName}" (exit ${getRes.status}): ${detail}`,
    );
  }

  const existingSha256 = createHash('sha256').update(getRes.stdout).digest('hex');
  return {
    status: existingSha256 === plan.sha256 ? 'match' : 'mismatch',
    bucketName: plan.bucketName,
    objectKey: plan.objectKey,
    expectedSha256: plan.sha256,
    existingSha256,
    byteLength: getRes.stdout.byteLength,
    plan,
  };
}

/**
 * Write-once R2 freeze bridge matching `server/simArchive.ts#freezeSimBundleInR2`:
 * - `--dry-run`: validates locally and returns the exact planned `cf` commands (0 R2 calls).
 * - Live / `--local`: checks R2 first; identical SHA-256 succeeds idempotently, differing
 *   SHA-256 throws loudly without overwriting, and missing keys upload then verify SHA-256.
 */
export function freezeSimArchiveToR2(buildResult, options = {}) {
  const plan = buildR2FreezePlan(buildResult, options);
  if (options.dryRun === true) {
    return {
      frozen: false,
      dryRun: true,
      alreadyExisted: false,
      bucketName: plan.bucketName,
      objectKey: plan.objectKey,
      sha256: plan.sha256,
      plan,
    };
  }

  const preCheck = checkSimArchiveInR2(buildResult, {
    ...options,
    dryRun: false,
  });
  if (preCheck.status === 'match') {
    return {
      frozen: true,
      dryRun: false,
      alreadyExisted: true,
      bucketName: plan.bucketName,
      objectKey: plan.objectKey,
      sha256: plan.sha256,
      plan,
    };
  }
  if (preCheck.status === 'mismatch') {
    throw new Error(
      `Refusing to overwrite frozen immutable R2 sim archive "${plan.objectKey}" in bucket "${plan.bucketName}" (existing sha256=${preCheck.existingSha256.slice(0, 12)}, incoming sha256=${plan.sha256.slice(0, 12)})`,
    );
  }

  const putRes = runCfCli(plan.putArgs);
  if (putRes.status !== 0) {
    const detail = (putRes.stderr || putRes.stdout.toString('utf8')).trim();
    throw new Error(
      `Failed to upload immutable R2 sim archive "${plan.objectKey}" to bucket "${plan.bucketName}" (exit ${putRes.status}): ${detail}`,
    );
  }

  const postCheck = checkSimArchiveInR2(buildResult, {
    ...options,
    dryRun: false,
  });
  if (postCheck.status !== 'match') {
    throw new Error(
      `Post-upload R2 verification failed for "${plan.objectKey}" in bucket "${plan.bucketName}" (status=${postCheck.status}, expected=${plan.sha256.slice(0, 12)}, actual=${postCheck.existingSha256?.slice(0, 12) ?? 'missing'})`,
    );
  }

  return {
    frozen: true,
    dryRun: false,
    alreadyExisted: false,
    bucketName: plan.bucketName,
    objectKey: plan.objectKey,
    sha256: plan.sha256,
    plan,
  };
}

function parseCliArgs(argv) {
  let freeze = false;
  let r2 = false;
  let checkR2 = false;
  let dryRun = false;
  let local = false;
  let bucketName = null;
  let persistTo = null;
  const outDirs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--freeze') {
      freeze = true;
    } else if (arg === '--r2') {
      r2 = true;
    } else if (arg === '--check-r2') {
      checkR2 = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--local') {
      local = true;
    } else if (arg === '--bucket') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing bucket name after --bucket');
      }
      bucketName = next;
      i++;
    } else if (arg === '--persist-to') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing directory argument after --persist-to');
      }
      persistTo = next;
      i++;
    } else if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing directory argument after --out-dir');
      }
      outDirs.push(path.resolve(APP_ROOT, next));
      i++;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}"`);
    }
  }

  if (r2 && checkR2) {
    throw new Error('Cannot combine --r2 and --check-r2 in a single invocation');
  }
  if (r2 && !freeze) {
    throw new Error('--r2 requires --freeze to enforce write-once archive immutability');
  }
  if (persistTo !== null && !local) {
    throw new Error('--persist-to requires --local');
  }

  return { freeze, r2, checkR2, dryRun, local, bucketName, persistTo, outDirs };
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = await buildHeadlessSimArchive({
    ...(cli.outDirs.length > 0 ? { outDirs: cli.outDirs } : {}),
    freeze: cli.freeze,
  });
  console.log(
    `[sim-archive] Built ${result.relativeAssetPath} (${(result.byteLength / 1024).toFixed(1)} kB, sha256=${result.sha256.slice(0, 12)}) -> ${result.writtenPaths.join(', ')}`,
  );

  const r2Options = {
    ...(cli.bucketName !== null ? { bucketName: cli.bucketName } : {}),
    local: cli.local,
    ...(cli.persistTo !== null ? { persistTo: cli.persistTo } : {}),
    dryRun: cli.dryRun,
  };

  if (cli.r2) {
    const r2Result = freezeSimArchiveToR2(result, r2Options);
    if (r2Result.dryRun) {
      console.log(
        `[sim-archive] R2 freeze dry-run (${r2Result.bucketName}/${r2Result.objectKey}, sha256=${r2Result.sha256}):`,
      );
      console.log(`  1. Check:  ${r2Result.plan.getCommandDisplay}`);
      console.log(`  2. Upload: ${r2Result.plan.putCommandDisplay}`);
    } else if (r2Result.alreadyExisted) {
      console.log(
        `[sim-archive] R2 archive already frozen with identical digest (${r2Result.bucketName}/${r2Result.objectKey}, sha256=${r2Result.sha256.slice(0, 12)})`,
      );
    } else {
      console.log(
        `[sim-archive] Froze immutable R2 archive (${r2Result.bucketName}/${r2Result.objectKey}, sha256=${r2Result.sha256.slice(0, 12)})`,
      );
    }
  } else if (cli.checkR2) {
    const check = checkSimArchiveInR2(result, r2Options);
    if (check.status === 'dry-run') {
      console.log(
        `[sim-archive] R2 check dry-run (${check.bucketName}/${check.objectKey}): ${check.plan.getCommandDisplay}`,
      );
    } else if (check.status === 'match') {
      console.log(
        `[sim-archive] R2 archive verified (${check.bucketName}/${check.objectKey}, sha256=${check.existingSha256.slice(0, 12)})`,
      );
    } else if (check.status === 'missing') {
      throw new Error(
        `R2 sim archive "${check.objectKey}" is missing from bucket "${check.bucketName}" (expected sha256=${check.expectedSha256.slice(0, 12)})`,
      );
    } else {
      throw new Error(
        `R2 sim archive "${check.objectKey}" digest mismatch in bucket "${check.bucketName}" (existing=${check.existingSha256.slice(0, 12)}, expected=${check.expectedSha256.slice(0, 12)})`,
      );
    }
  } else if (cli.freeze) {
    const plan = buildR2FreezePlan(result, r2Options);
    console.log(
      `[sim-archive] Local freeze verified (sha256=${result.sha256}). Next R2 dry-run: npm run build:sim:freeze:dry-run (target: ${plan.bucketName}/${plan.objectKey})`,
    );
  }
}
