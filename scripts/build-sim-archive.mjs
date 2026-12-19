#!/usr/bin/env node
/**
 * Build standalone headless `sim/v<semver>.js` ES archive bundles containing strictly
 * pure `src/engine/sim/` + `src/game/sim/` modules (zero PixiJS, DOM, audio, or WorkerRuntime).
 *
 * Usage:
 *   node scripts/build-sim-archive.mjs
 *   node scripts/build-sim-archive.mjs --freeze
 *   node scripts/build-sim-archive.mjs --out-dir dist --freeze
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG_TS_PATH = path.join(REPO_ROOT, 'src', 'game', 'sim', 'config.ts');
const ARCHIVE_ENTRY_PATH = path.join(
  REPO_ROOT,
  'src',
  'game',
  'sim',
  'archiveEntry.ts',
);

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
      : [path.join(REPO_ROOT, 'dist')];

  const uniqueDirs = [];
  const seen = new Set();
  for (const dir of requestedDirs) {
    const resolved = path.resolve(dir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      uniqueDirs.push(resolved);
    }
  }

  const buildResult = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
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

function parseCliArgs(argv) {
  let freeze = false;
  const outDirs = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--freeze') {
      freeze = true;
    } else if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing directory argument after --out-dir');
      }
      outDirs.push(path.resolve(REPO_ROOT, next));
      i++;
    }
  }
  return { freeze, outDirs };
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
}
