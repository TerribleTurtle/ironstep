import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TICK_HZ,
  DEFAULT_TICK_MS,
  MAX_TICK_HZ,
  MIN_TICK_HZ,
  Q10_SCALE,
  Q10_SHIFT,
  STATE_DIGEST_SLOT_COUNT,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
  tickHzToMs,
  validateTickHz,
} from '@terribleturtles/ironstep/sim';
import {
  SIM_TICK_HZ as NULLSWARM_TICK_HZ,
  SIM_TICK_MS as NULLSWARM_TICK_MS,
} from '../../../apps/nullswarm/src/game/sim/config.ts';
import { LAB_SUPPORTED_TICK_HZ, LAB_TICK_HZ } from '../../../apps/lab/src/game/sim/labSim.ts';
import { UNIT_TEST_INCLUDE_GLOBS } from '../../../vitest.unit.config.ts';
import { WORKERS_TEST_INCLUDE_GLOBS } from '../../../vitest.workers.config.ts';
import { NULLSWARM_WORKERS_TEST_INCLUDE_GLOBS } from '../../../apps/nullswarm/vitest.workers.config.ts';

const ENGINE_PKG = '@terribleturtles/ironstep';
const SOURCE_CONDITION = '@terribleturtles/source';
const EXPECTED_SUBPATHS = [
  './sim',
  './spatial',
  './protocol',
  './runtime',
  './net',
  './cloudflare',
  './node',
] as const;

const ENGINE_SRC_ROOT = resolve(import.meta.dirname);
const ENGINE_PKG_ROOT = resolve(ENGINE_SRC_ROOT, '..');
const REPO_ROOT = resolve(ENGINE_PKG_ROOT, '../..');
const APPS_ROOT = join(REPO_ROOT, 'apps');
const NULLSWARM_ROOT = join(APPS_ROOT, 'nullswarm');
const NULLSWARM_SRC_ROOT = join(NULLSWARM_ROOT, 'src');
const NULLSWARM_SERVER_ROOT = join(NULLSWARM_ROOT, 'server');
const LAB_ROOT = join(APPS_ROOT, 'lab');
const LAB_SRC_ROOT = join(LAB_ROOT, 'src');
const LAB_SERVER_ROOT = join(LAB_ROOT, 'server');

const ENGINE_SIM_ROOT = join(ENGINE_SRC_ROOT, 'sim');

function verifyCompiledDistBoundaries(
  distDir: string,
  ciEnv: string | undefined,
): void {
  const hasDistDir = existsSync(distDir) && statSync(distDir).isDirectory();
  if (ciEnv === 'true') {
    expect(
      hasDistDir,
      `compiled dist/ directory must exist at ${distDir} when CI=true`,
    ).toBe(true);
  }
  if (!hasDistDir) {
    return;
  }

  const allDistFiles = globSync('**/*', { cwd: distDir })
    .map((p) => p.replace(/\\/g, '/'))
    .filter((relPath) => statSync(join(distDir, relPath)).isFile());
  expect(allDistFiles.length).toBeGreaterThan(0);

  const leakedDistFiles = allDistFiles.filter(
    (relPath) =>
      relPath.endsWith('.map') ||
      relPath.includes('.test.') ||
      relPath.includes('boundary.') ||
      (relPath.endsWith('.ts') && !relPath.endsWith('.d.ts')),
  );
  expect(leakedDistFiles).toEqual([]);

  const nonCfDtsFiles = allDistFiles.filter(
    (relPath) => relPath.endsWith('.d.ts') && !relPath.startsWith('cloudflare/'),
  );
  expect(nonCfDtsFiles.length).toBeGreaterThan(0);
  for (const relPath of nonCfDtsFiles) {
    const dtsSource = readFileSync(join(distDir, relPath), 'utf8');
    expect(dtsSource, `${relPath} must not reference @cloudflare/workers-types`).not.toContain(
      '@cloudflare/workers-types',
    );
    expect(dtsSource, `${relPath} must not import cloudflare:*`).not.toContain('cloudflare:');
    if (!relPath.startsWith('node/')) {
      expect(dtsSource, `${relPath} must not reference @types/node`).not.toContain(
        '@types/node',
      );
      expect(dtsSource, `${relPath} must not import node:*`).not.toContain('node:');
    }
  }

  const allDtsFiles = allDistFiles.filter((relPath) => relPath.endsWith('.d.ts'));
  expect(allDtsFiles.length).toBeGreaterThan(0);
  const relativeTsSpecifierRe =
    /(?:from|import)\s*\(?\s*['"]\.\.?\/[^'"]+?\.ts['"]/;
  for (const relPath of allDtsFiles) {
    const dtsSource = readFileSync(join(distDir, relPath), 'utf8');
    expect(
      relativeTsSpecifierRe.test(dtsSource),
      `${relPath} must not contain relative .ts import/export specifiers`,
    ).toBe(false);
    expect(
      dtsSource,
      `${relPath} must not emit TS 5.7+ TypedArray<ArrayBuffer...> generics`,
    ).not.toContain('<ArrayBuffer');
  }

  const headlessDtsFiles = allDistFiles.filter(
    (relPath) =>
      relPath.endsWith('.d.ts') &&
      !relPath.startsWith('net/') &&
      !relPath.startsWith('runtime/'),
  );
  expect(headlessDtsFiles.length).toBeGreaterThan(0);
  for (const relPath of headlessDtsFiles) {
    const dtsSource = readFileSync(join(distDir, relPath), 'utf8');
    expect(
      findPatternViolations(dtsSource, FORBIDDEN_HEADLESS_DOM_RTC_PATTERNS),
      `${relPath} must not reference DOM RTC* types`,
    ).toEqual([]);
  }
}
const ENGINE_SPATIAL_ROOT = join(ENGINE_SRC_ROOT, 'spatial');
const ENGINE_PROTOCOL_ROOT = join(ENGINE_SRC_ROOT, 'protocol');
const ENGINE_NET_ROOT = join(ENGINE_SRC_ROOT, 'net');
const ENGINE_RUNTIME_ROOT = join(ENGINE_SRC_ROOT, 'runtime');
const ENGINE_ROOM_ROOT = join(ENGINE_SRC_ROOT, 'room');
const ENGINE_CLOUDFLARE_ROOT = join(ENGINE_SRC_ROOT, 'cloudflare');
const ENGINE_NODE_ROOT = join(ENGINE_SRC_ROOT, 'node');
const GAME_SIM_ROOT = join(NULLSWARM_SRC_ROOT, 'game', 'sim');

const SIM_DIRS = [
  ENGINE_SIM_ROOT,
  ENGINE_SPATIAL_ROOT,
  ...listWorkspaceAppDirs().map((dir) => join(dir, 'src', 'game', 'sim')),
];
const CLIENT_UI_FILES = [
  ...listWorkspaceAppDirs().flatMap((dir) => [
    ...collectProductionTsFiles(join(dir, 'src')).filter(
      (f) => f === join(dir, 'src', 'main.ts'),
    ),
    ...collectProductionTsFiles(join(dir, 'src', 'ui')),
    ...collectProductionTsFiles(join(dir, 'src', 'game', 'render')),
    ...collectProductionTsFiles(join(dir, 'src', 'game', 'audio')),
    ...collectProductionTsFiles(join(dir, 'src', 'game', 'net')),
  ]),
  ...collectProductionTsFiles(ENGINE_NET_ROOT),
];

function collectTsFiles(dir: string, includeTests: boolean): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const out: string[] = [];
  for (const entry of entries) {
    if (
      entry === 'node_modules' ||
      entry === 'dist' ||
      entry === '.cloudflare' ||
      entry === '.cf' ||
      entry === '.wrangler' ||
      entry === 'coverage'
    ) {
      continue;
    }
    const fullPath = join(dir, entry);
    const info = statSync(fullPath);
    if (info.isDirectory()) {
      out.push(...collectTsFiles(fullPath, includeTests));
    } else if (
      entry.endsWith('.ts') &&
      (includeTests || !entry.endsWith('.test.ts'))
    ) {
      out.push(fullPath);
    }
  }
  return out;
}

function collectProductionTsFiles(dir: string): string[] {
  return collectTsFiles(dir, false);
}

function listWorkspaceAppDirs(): string[] {
  let entries: string[];
  try {
    entries = readdirSync(APPS_ROOT);
  } catch {
    return [];
  }
  return entries
    .map((name) => join(APPS_ROOT, name))
    .filter((full) => statSync(full).isDirectory());
}

/**
 * Matches static `import`/`export ... from '...'`, side-effect `import '...'`,
 * and dynamic `import('...')` / ``import(`...`)`` module specifiers without crossing statements.
 */
const IMPORT_RE =
  /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?[^;'"`]*?\bfrom\s*['"]([^'"]+)['"]|(?:^|[\s;])import\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"`]([^'"`]+)['"`]/g;

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (spec !== undefined && spec.length > 0) {
      specs.push(spec);
    }
  }
  return specs;
}

function normalizeSpecifierTarget(importerFile: string, spec: string): string {
  if (spec.startsWith('.')) {
    return relative(REPO_ROOT, resolve(dirname(importerFile), spec)).replace(/\\/g, '/');
  }
  if (spec === `${ENGINE_PKG}/sim` || spec.startsWith(`${ENGINE_PKG}/sim/`)) {
    return 'packages/engine/src/sim';
  }
  if (spec === `${ENGINE_PKG}/spatial` || spec.startsWith(`${ENGINE_PKG}/spatial/`)) {
    return 'packages/engine/src/spatial';
  }
  if (spec === `${ENGINE_PKG}/protocol` || spec.startsWith(`${ENGINE_PKG}/protocol/`)) {
    return 'packages/engine/src/protocol';
  }
  if (spec === `${ENGINE_PKG}/runtime` || spec.startsWith(`${ENGINE_PKG}/runtime/`)) {
    return 'packages/engine/src/runtime';
  }
  if (spec === `${ENGINE_PKG}/net` || spec.startsWith(`${ENGINE_PKG}/net/`)) {
    return 'packages/engine/src/net';
  }
  if (
    spec === `${ENGINE_PKG}/cloudflare` ||
    spec.startsWith(`${ENGINE_PKG}/cloudflare/`)
  ) {
    return 'packages/engine/src/cloudflare';
  }
  if (spec === `${ENGINE_PKG}/node` || spec.startsWith(`${ENGINE_PKG}/node/`)) {
    return 'packages/engine/src/node';
  }
  return spec.replace(/^\/+/, '');
}

function matchesPrefix(target: string, prefix: string): boolean {
  return target === prefix || target.startsWith(`${prefix}/`);
}

function isAppServerTarget(target: string): boolean {
  return matchesPrefix(target, 'server') || /^apps\/[^/]+\/server(?:\/|$)/.test(target);
}

function isAppGameTarget(target: string): boolean {
  return matchesPrefix(target, 'src/game') || /^apps\/[^/]+\/src\/game(?:\/|$)/.test(target);
}

function isAppUiTarget(target: string): boolean {
  return matchesPrefix(target, 'src/ui') || /^apps\/[^/]+\/src\/ui(?:\/|$)/.test(target);
}

function isAppRenderTarget(target: string): boolean {
  return (
    matchesPrefix(target, 'src/game/render') ||
    /^apps\/[^/]+\/src\/game\/render(?:\/|$)/.test(target)
  );
}

function isAppAudioTarget(target: string): boolean {
  return (
    matchesPrefix(target, 'src/game/audio') ||
    /^apps\/[^/]+\/src\/game\/audio(?:\/|$)/.test(target)
  );
}

function isAppGameNetTarget(target: string): boolean {
  return (
    matchesPrefix(target, 'src/game/net') ||
    /^apps\/[^/]+\/src\/game\/net(?:\/|$)/.test(target)
  );
}

function isMainEntryTarget(target: string): boolean {
  return (
    target === 'src/main' ||
    /^src\/main\.[^/]+$/.test(target) ||
    /^apps\/[^/]+\/src\/main(?:\.[^/]+)?$/.test(target)
  );
}

function isWorkerEntryTarget(target: string): boolean {
  return (
    target === 'src/game/worker' ||
    /^src\/game\/worker\.[^/]+$/.test(target) ||
    /^apps\/[^/]+\/src\/game\/worker(?:\.[^/]+)?$/.test(target)
  );
}

function isCloudflareBuiltinOrSubpath(spec: string, target: string): boolean {
  return (
    spec.startsWith('cloudflare:') ||
    target.startsWith('cloudflare:') ||
    matchesPrefix(target, 'packages/engine/src/cloudflare')
  );
}

function isRootEngineBarrel(spec: string): boolean {
  return spec === ENGINE_PKG;
}

function isRelativeEngineEscape(spec: string, target: string): boolean {
  return spec.startsWith('.') && matchesPrefix(target, 'packages/engine');
}

function isBrowserNetTarget(target: string): boolean {
  return (
    matchesPrefix(target, 'packages/engine/src/net') ||
    /^(?:apps\/[^/]+\/)?src\/game\/net\/(?:roomClient|roomOverlays)(?:\.[^/]+)?$/.test(
      target,
    )
  );
}

function isPixiTarget(spec: string, target: string): boolean {
  return matchesPrefix(spec, 'pixi.js') || matchesPrefix(target, 'pixi.js');
}

function isNodeBuiltinOrSubpath(spec: string, target: string): boolean {
  return (
    spec.startsWith('node:') ||
    target.startsWith('node:') ||
    matchesPrefix(target, 'packages/engine/src/node')
  );
}

function isForbiddenForClientSrc(spec: string, target: string): boolean {
  return (
    isRootEngineBarrel(spec) ||
    isAppServerTarget(target) ||
    isCloudflareBuiltinOrSubpath(spec, target) ||
    isNodeBuiltinOrSubpath(spec, target) ||
    matchesPrefix(target, 'packages/engine/src/room')
  );
}

function isForbiddenForEngine(spec: string, target: string): boolean {
  return (
    isForbiddenForClientSrc(spec, target) ||
    isPixiTarget(spec, target) ||
    matchesPrefix(target, 'apps') ||
    isAppGameTarget(target) ||
    isAppUiTarget(target) ||
    isMainEntryTarget(target)
  );
}

function isForbiddenForPureSim(spec: string, target: string): boolean {
  return (
    isForbiddenForClientSrc(spec, target) ||
    matchesPrefix(target, 'packages/engine/src/runtime') ||
    matchesPrefix(target, 'packages/engine/src/protocol') ||
    matchesPrefix(target, 'packages/engine/src/net') ||
    isAppGameNetTarget(target) ||
    isWorkerEntryTarget(target) ||
    isPixiTarget(spec, target) ||
    isAppUiTarget(target) ||
    isAppRenderTarget(target) ||
    isAppAudioTarget(target) ||
    isMainEntryTarget(target)
  );
}

function isForbiddenForCoreEngineSim(spec: string, target: string): boolean {
  return (
    isForbiddenForEngine(spec, target) ||
    isForbiddenForPureSim(spec, target) ||
    !matchesPrefix(target, 'packages/engine/src/sim')
  );
}

function isForbiddenForEngineSpatial(spec: string, target: string): boolean {
  return (
    isForbiddenForEngine(spec, target) ||
    isForbiddenForPureSim(spec, target) ||
    (!matchesPrefix(target, 'packages/engine/src/spatial') &&
      !matchesPrefix(target, 'packages/engine/src/sim'))
  );
}

function isForbiddenForEngineProtocol(spec: string, target: string): boolean {
  return (
    isForbiddenForEngine(spec, target) ||
    (!matchesPrefix(target, 'packages/engine/src/protocol') &&
      !matchesPrefix(target, 'packages/engine/src/sim'))
  );
}

function isForbiddenForEngineNet(spec: string, target: string): boolean {
  return (
    isForbiddenForEngine(spec, target) ||
    (!matchesPrefix(target, 'packages/engine/src/net') &&
      !matchesPrefix(target, 'packages/engine/src/protocol') &&
      !matchesPrefix(target, 'packages/engine/src/sim'))
  );
}

function isForbiddenForEngineRuntime(spec: string, target: string): boolean {
  return (
    isForbiddenForEngine(spec, target) ||
    (!matchesPrefix(target, 'packages/engine/src/runtime') &&
      !matchesPrefix(target, 'packages/engine/src/sim'))
  );
}

function isForbiddenForServer(spec: string, target: string): boolean {
  return (
    isRootEngineBarrel(spec) ||
    isPixiTarget(spec, target) ||
    isAppUiTarget(target) ||
    isAppRenderTarget(target) ||
    isAppAudioTarget(target) ||
    isMainEntryTarget(target) ||
    matchesPrefix(target, 'packages/engine/src/runtime') ||
    isWorkerEntryTarget(target) ||
    isBrowserNetTarget(target)
  );
}

function isAllowedForEngineRoom(spec: string, target: string): boolean {
  return (
    !spec.startsWith('cloudflare:') &&
    !spec.startsWith('node:') &&
    (matchesPrefix(target, 'packages/engine/src/room') ||
      matchesPrefix(target, 'packages/engine/src/sim') ||
      matchesPrefix(target, 'packages/engine/src/protocol'))
  );
}

function isAllowedForEngineNode(spec: string, target: string): boolean {
  return (
    spec.startsWith('node:') ||
    matchesPrefix(target, 'packages/engine/src/node') ||
    matchesPrefix(target, 'packages/engine/src/room') ||
    matchesPrefix(target, 'packages/engine/src/sim') ||
    matchesPrefix(target, 'packages/engine/src/protocol')
  );
}

function isAllowedForEngineCloudflare(spec: string, target: string): boolean {
  return (
    spec === 'cloudflare:workers' ||
    matchesPrefix(target, 'packages/engine/src/cloudflare') ||
    matchesPrefix(target, 'packages/engine/src/room') ||
    matchesPrefix(target, 'packages/engine/src/sim') ||
    matchesPrefix(target, 'packages/engine/src/protocol')
  );
}

const TS_COMMENT_STRIP_PRINTER = ts.createPrinter({ removeComments: true });

function blankRange(chars: string[], start: number, end: number): void {
  for (let i = start; i < end; i++) {
    if (chars[i] !== '\n' && chars[i] !== '\r') {
      chars[i] = ' ';
    }
  }
}

function extractCodeOnly(source: string): string {
  const initialAst = ts.createSourceFile(
    'boundary-scan.ts',
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const chars = Array.from(source);

  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node)
    ) {
      blankRange(chars, node.getStart(initialAst) + 1, node.getEnd() - 1);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) {
      blankRange(chars, node.getStart(initialAst) + 1, node.getEnd() - 2);
    } else if (ts.isTemplateTail(node)) {
      blankRange(chars, node.getStart(initialAst) + 1, node.getEnd() - 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(initialAst);

  const sanitizedAst = ts.createSourceFile(
    'boundary-print.ts',
    chars.join(''),
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  return TS_COMMENT_STRIP_PRINTER.printFile(sanitizedAst);
}

const FORBIDDEN_BROWSER_GLOBAL_PATTERNS: readonly {
  readonly label: string;
  readonly re: RegExp;
}[] = [
  { label: 'window', re: /\bwindow\b/ },
  { label: 'document', re: /\bdocument\b/ },
  { label: 'localStorage', re: /\blocalStorage\b/ },
  { label: 'sessionStorage', re: /\bsessionStorage\b/ },
  { label: 'fetch', re: /\bfetch\b/ },
  { label: 'WebSocket', re: /\bWebSocket\b/ },
  { label: 'XMLHttpRequest', re: /\bXMLHttpRequest\b/ },
  { label: 'BroadcastChannel', re: /\bBroadcastChannel\b/ },
  { label: 'RTCPeerConnection', re: /\bRTCPeerConnection\b/ },
  { label: 'RTCDataChannel', re: /\bRTCDataChannel\b/ },
];

const FORBIDDEN_HEADLESS_DOM_RTC_PATTERNS: readonly {
  readonly label: string;
  readonly re: RegExp;
}[] = [
  { label: 'RTCPeerConnection', re: /\bRTCPeerConnection\b/ },
  { label: 'RTCDataChannel', re: /\bRTCDataChannel\b/ },
  {
    label: 'DOM RTC* type',
    re: /\bRTC(?:SessionDescription\w*|IceCandidate\w*|Configuration|IceServer|PeerConnection\w*|DataChannel\w*)\b/,
  },
];

const FORBIDDEN_SIM_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'Math.random', re: /\bMath\.random\b/ },
  {
    label: 'Math.sin/cos/tan/atan2/pow/sqrt',
    re: /\bMath\.(?:sin|cos|tan|asin|acos|atan|atan2|pow|exp|log|log2|log10|sqrt)\b/,
  },
  { label: 'Date.now / new Date', re: /\b(?:Date\.now|new\s+Date)\b/ },
  { label: 'performance.now', re: /\bperformance\.now\b/ },
  { label: 'JSON.stringify / JSON.parse', re: /\bJSON\.(?:stringify|parse)\b/ },
  ...FORBIDDEN_BROWSER_GLOBAL_PATTERNS,
];

function findPatternViolations(
  source: string,
  patterns: readonly { readonly label: string; readonly re: RegExp }[],
): string[] {
  const codeOnly = extractCodeOnly(source);
  const hits: string[] = [];
  for (const { label, re } of patterns) {
    if (re.test(codeOnly)) {
      hits.push(label);
    }
  }
  return hits;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

describe('workspace monorepo 7-subpath engine boundaries, packaging & sim purity', () => {
  it('locks core fixed-timestep and packed render-stride constants', () => {
    expect(DEFAULT_TICK_HZ).toBe(20);
    expect(DEFAULT_TICK_MS).toBe(50);
    expect(MIN_TICK_HZ).toBe(20);
    expect(MAX_TICK_HZ).toBe(60);
    expect(validateTickHz(20)).toBe(20);
    expect(validateTickHz(60)).toBe(60);
    expect(() => validateTickHz(19)).toThrow(RangeError);
    expect(() => validateTickHz(61)).toThrow(RangeError);
    expect(() => validateTickHz(30.5)).toThrow(RangeError);
    expect(tickHzToMs(20)).toBe(50);
    expect(tickHzToMs(60)).toBe(1000 / 60);
    expect(STATE_DIGEST_SLOT_COUNT).toBe(5);
    expect(NULLSWARM_TICK_HZ).toBe(30);
    expect(NULLSWARM_TICK_MS).toBe(1000 / 30);
    expect(LAB_TICK_HZ).toBe(30);
    expect(LAB_SUPPORTED_TICK_HZ).toEqual([20, 30]);
    expect(1 << Q10_SHIFT).toBe(Q10_SCALE);
    expect(UNIT_STRIDE_I32 * 4).toBe(UNIT_STRIDE_BYTES);
    expect(UNIT_STRIDE_BYTES).toBe(24);
  });

  it('locks @terribleturtles/ironstep package.json to files:["dist"], zero root barrel, optional workers-types & @types/node peers, and 7 ordered subpath exports', () => {
    const rawPkg: unknown = JSON.parse(
      readFileSync(join(ENGINE_PKG_ROOT, 'package.json'), 'utf8'),
    );
    expect(isPlainRecord(rawPkg)).toBe(true);
    if (!isPlainRecord(rawPkg)) return;

    expect(rawPkg['name']).toBe(ENGINE_PKG);
    expect(rawPkg['license']).toBe('MIT');
    expect(rawPkg['type']).toBe('module');
    expect(rawPkg['files']).toEqual(['dist']);
    expect(rawPkg['main']).toBeUndefined();
    expect(rawPkg['types']).toBeUndefined();
    expect(rawPkg['dependencies']).toBeUndefined();

    const devDeps = rawPkg['devDependencies'];
    const peerDeps = rawPkg['peerDependencies'];
    const peerMeta = rawPkg['peerDependenciesMeta'];
    expect(isPlainRecord(devDeps) && typeof devDeps['@cloudflare/workers-types'] === 'string').toBe(
      true,
    );
    expect(
      isPlainRecord(peerDeps) && typeof peerDeps['@cloudflare/workers-types'] === 'string',
    ).toBe(true);
    expect(
      isPlainRecord(peerMeta) &&
        isPlainRecord(peerMeta['@cloudflare/workers-types']) &&
        peerMeta['@cloudflare/workers-types']['optional'] === true,
    ).toBe(true);
    expect(
      isPlainRecord(peerDeps) && peerDeps['@types/node'] === '>=22.13.0',
    ).toBe(true);
    expect(
      isPlainRecord(peerMeta) &&
        isPlainRecord(peerMeta['@types/node']) &&
        peerMeta['@types/node']['optional'] === true,
    ).toBe(true);

    expect(
      isPlainRecord(rawPkg['publishConfig']) &&
        rawPkg['publishConfig']['access'] === 'public',
    ).toBe(true);
    expect(
      isPlainRecord(rawPkg['engines']) &&
        typeof rawPkg['engines']['node'] === 'string' &&
        rawPkg['engines']['node'].length > 0,
    ).toBe(true);
    expect(
      Array.isArray(rawPkg['keywords']) && rawPkg['keywords'].length > 0,
    ).toBe(true);
    expect(typeof rawPkg['homepage']).toBe('string');
    expect(
      isPlainRecord(rawPkg['bugs']) && typeof rawPkg['bugs']['url'] === 'string',
    ).toBe(true);
    expect(
      isPlainRecord(rawPkg['scripts']) &&
        typeof rawPkg['scripts']['prepack'] === 'string' &&
        typeof rawPkg['scripts']['postpack'] === 'string' &&
        typeof rawPkg['scripts']['prepublishOnly'] === 'string' &&
        rawPkg['scripts']['prepare'] === undefined,
    ).toBe(true);

    const exportsMap = rawPkg['exports'];
    expect(isPlainRecord(exportsMap)).toBe(true);
    if (!isPlainRecord(exportsMap)) return;

    expect(exportsMap['.']).toBeUndefined();
    expect(Object.keys(exportsMap)).toEqual([...EXPECTED_SUBPATHS]);

    for (const subpath of EXPECTED_SUBPATHS) {
      const folder = subpath.slice(2);
      const entry = exportsMap[subpath];
      expect(isPlainRecord(entry)).toBe(true);
      if (!isPlainRecord(entry)) continue;

      expect(Object.keys(entry)).toEqual([SOURCE_CONDITION, 'types', 'default']);
      expect(entry[SOURCE_CONDITION]).toBe(`./src/${folder}/index.ts`);
      expect(entry['types']).toBe(`./dist/${folder}/index.d.ts`);
      expect(entry['default']).toBe(`./dist/${folder}/index.js`);
      expect(statSync(join(ENGINE_PKG_ROOT, 'src', folder, 'index.ts')).isFile()).toBe(true);
    }

    const distDir = join(ENGINE_PKG_ROOT, 'dist');
    verifyCompiledDistBoundaries(distDir, process.env.CI);
  });

  it('fails hard when compiled dist/ violates any of the 5 boundary gates or is missing when CI=true', () => {
    const missingDir = join(tmpdir(), `ironstep-missing-dist-${process.pid}-none`);
    expect(() => verifyCompiledDistBoundaries(missingDir, undefined)).not.toThrow();
    expect(() => verifyCompiledDistBoundaries(missingDir, 'true')).toThrow();

    const makeValidFixture = (root: string): void => {
      mkdirSync(join(root, 'sim'), { recursive: true });
      mkdirSync(join(root, 'net'), { recursive: true });
      mkdirSync(join(root, 'cloudflare'), { recursive: true });
      mkdirSync(join(root, 'node'), { recursive: true });
      writeFileSync(join(root, 'sim', 'index.js'), 'export const x = 1;\n', 'utf8');
      writeFileSync(join(root, 'sim', 'index.d.ts'), 'export declare const x = 1;\n', 'utf8');
      writeFileSync(join(root, 'net', 'index.d.ts'), 'export declare const n = 1;\n', 'utf8');
      writeFileSync(
        join(root, 'cloudflare', 'index.d.ts'),
        "import type { DurableObjectState } from '@cloudflare/workers-types';\nexport type S = DurableObjectState;\n",
        'utf8',
      );
      writeFileSync(
        join(root, 'node', 'index.d.ts'),
        "import type { IncomingMessage } from 'node:http';\nexport type M = IncomingMessage;\n",
        'utf8',
      );
    };

    const runIsolated = (mutate: (dir: string) => void): void => {
      const dir = mkdtempSync(join(tmpdir(), 'ironstep-dist-gate-'));
      try {
        makeValidFixture(dir);
        mutate(dir);
        verifyCompiledDistBoundaries(dir, 'true');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    expect(() => runIsolated(() => {})).not.toThrow();

    // 1. Leaked .map / .test. / boundary. / raw .ts files
    expect(() =>
      runIsolated((dir) => {
        writeFileSync(join(dir, 'sim', 'index.js.map'), '{}', 'utf8');
      }),
    ).toThrow();

    // 2. @cloudflare/workers-types or cloudflare:* in non-CF .d.ts
    expect(() =>
      runIsolated((dir) => {
        writeFileSync(
          join(dir, 'sim', 'index.d.ts'),
          "import 'cloudflare:workers';\nexport declare const x = 1;\n",
          'utf8',
        );
      }),
    ).toThrow();

    // 3. @types/node or node:* in browser .d.ts
    expect(() =>
      runIsolated((dir) => {
        writeFileSync(
          join(dir, 'net', 'index.d.ts'),
          "import 'node:fs';\nexport declare const n = 1;\n",
          'utf8',
        );
      }),
    ).toThrow();

    // 4. Unrewritten relative .ts specifier in .d.ts
    expect(() =>
      runIsolated((dir) => {
        writeFileSync(
          join(dir, 'sim', 'index.d.ts'),
          "export { x } from './other.ts';\n",
          'utf8',
        );
      }),
    ).toThrow();

    // 5. DOM RTC* leak in headless dist/{sim,spatial,protocol,room,cloudflare,node}/*.d.ts
    expect(() =>
      runIsolated((dir) => {
        writeFileSync(
          join(dir, 'sim', 'index.d.ts'),
          'export type Leak = RTCPeerConnection;\n',
          'utf8',
        );
      }),
    ).toThrow();

    // 6. TS 5.7+ TypedArray<ArrayBuffer...> generic leak in dist/**/*.d.ts
    expect(() =>
      runIsolated((dir) => {
        writeFileSync(
          join(dir, 'sim', 'fixed.d.ts'),
          'export declare const DIR8_DX: Int8Array<ArrayBuffer>;\n',
          'utf8',
        );
      }),
    ).toThrow();
  });

  it('pack-manifest.mjs strips @terribleturtles/source and internal scripts on prepack and restores byte-for-byte on postpack', () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'ironstep-pack-manifest-'));
    try {
      const targetPkgPath = join(scratchDir, 'package.json');
      const originalRaw = readFileSync(join(ENGINE_PKG_ROOT, 'package.json'), 'utf8');
      writeFileSync(targetPkgPath, originalRaw, 'utf8');

      const scriptPath = join(ENGINE_PKG_ROOT, 'scripts', 'pack-manifest.mjs');
      execFileSync(process.execPath, [scriptPath, 'strip', targetPkgPath], {
        cwd: ENGINE_PKG_ROOT,
        stdio: 'pipe',
      });

      const strippedRaw = readFileSync(targetPkgPath, 'utf8');
      const strippedPkg: unknown = JSON.parse(strippedRaw);
      expect(isPlainRecord(strippedPkg)).toBe(true);
      if (isPlainRecord(strippedPkg)) {
        expect(strippedPkg['scripts']).toBeUndefined();
        expect(isPlainRecord(strippedPkg['exports'])).toBe(true);
        if (isPlainRecord(strippedPkg['exports'])) {
          for (const conds of Object.values(strippedPkg['exports'])) {
            expect(isPlainRecord(conds) && SOURCE_CONDITION in conds).toBe(false);
          }
        }
        expect(
          isPlainRecord(strippedPkg['peerDependencies']) &&
            strippedPkg['peerDependencies']['@types/node'] === '>=22.13.0',
        ).toBe(true);
      }

      // Calling strip a second time must be idempotent and never clobber the backup.
      execFileSync(process.execPath, [scriptPath, 'strip', targetPkgPath], {
        cwd: ENGINE_PKG_ROOT,
        stdio: 'pipe',
      });
      expect(readFileSync(targetPkgPath, 'utf8')).toBe(strippedRaw);

      execFileSync(process.execPath, [scriptPath, 'restore', targetPkgPath], {
        cwd: ENGINE_PKG_ROOT,
        stdio: 'pipe',
      });
      expect(readFileSync(targetPkgPath, 'utf8')).toBe(originalRaw);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('proves compiled dist/ subpaths execute in Node and typecheck for external NodeNext and Bundler consumers without @terribleturtles/source', async () => {
    const distDir = join(ENGINE_PKG_ROOT, 'dist');
    const hasDistDir = existsSync(distDir) && statSync(distDir).isDirectory();
    if (process.env.CI === 'true') {
      expect(
        hasDistDir,
        `compiled dist/ directory must exist at ${distDir} when CI=true`,
      ).toBe(true);
    }
    if (!hasDistDir) {
      return;
    }

    // 1. Runtime ESM execution across all 6 Node-loadable compiled subpaths
    const simMod: Record<string, unknown> = await import(
      pathToFileURL(join(distDir, 'sim', 'index.js')).href
    );
    const spatialMod: Record<string, unknown> = await import(
      pathToFileURL(join(distDir, 'spatial', 'index.js')).href
    );
    const protocolMod: Record<string, unknown> = await import(
      pathToFileURL(join(distDir, 'protocol', 'index.js')).href
    );
    const runtimeMod: Record<string, unknown> = await import(
      pathToFileURL(join(distDir, 'runtime', 'index.js')).href
    );
    const netMod: Record<string, unknown> = await import(
      pathToFileURL(join(distDir, 'net', 'index.js')).href
    );
    const nodeMod: Record<string, unknown> = await import(
      pathToFileURL(join(distDir, 'node', 'index.js')).href
    );

    const mulQ10Fn = simMod['mulQ10'];
    expect(typeof mulQ10Fn).toBe('function');
    if (typeof mulQ10Fn === 'function') {
      expect(mulQ10Fn(1024, 2048)).toBe(2048);
    }
    expect(typeof spatialMod['SpatialGrid']).toBe('function');
    expect(typeof protocolMod['createLockstepProtocolCodec']).toBe('function');
    expect(typeof runtimeMod['DirectSimHost']).toBe('function');
    expect(typeof netMod['LockstepClient']).toBe('function');
    expect(typeof nodeMod['NodeRoomServer']).toBe('function');
    expect(typeof nodeMod['openNodeSqliteRoomPort']).toBe('function');

    // 2. External consumer TypeScript verification with stripped published manifest (no @terribleturtles/source)
    const scratchDir = mkdtempSync(join(tmpdir(), 'ironstep-dist-consumer-'));
    try {
      const consumerPkgDir = join(
        scratchDir,
        'node_modules',
        '@terribleturtles',
        'ironstep',
      );
      mkdirSync(consumerPkgDir, { recursive: true });
      cpSync(distDir, join(consumerPkgDir, 'dist'), { recursive: true });

      const rawPkg = JSON.parse(
        readFileSync(join(ENGINE_PKG_ROOT, 'package.json'), 'utf8'),
      );
      if (isPlainRecord(rawPkg) && isPlainRecord(rawPkg['exports'])) {
        const strippedExports: Record<string, Record<string, unknown>> = {};
        for (const [subpath, conds] of Object.entries(rawPkg['exports'])) {
          if (!isPlainRecord(conds)) continue;
          const cleaned: Record<string, unknown> = {};
          for (const [cond, target] of Object.entries(conds)) {
            if (cond === SOURCE_CONDITION) continue;
            cleaned[cond] = target;
            if (typeof target === 'string') {
              expect(
                existsSync(join(consumerPkgDir, target)),
                `Published export ${subpath}.${cond} -> ${target} must exist in tarball`,
              ).toBe(true);
            }
          }
          strippedExports[subpath] = cleaned;
        }
        writeFileSync(
          join(consumerPkgDir, 'package.json'),
          JSON.stringify({ ...rawPkg, exports: strippedExports }, null, 2),
          'utf8',
        );
      }

      const es2022ConsumerEntry = join(scratchDir, 'es2022Consumer.ts');
      writeFileSync(
        es2022ConsumerEntry,
        [
          "import { mulQ10, Prng, Timeline } from '@terribleturtles/ironstep/sim';",
          "import { SpatialGrid, FlowField } from '@terribleturtles/ironstep/spatial';",
          "import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';",
          "import { DirectSimHost, RollbackDriver, WorkerHost, WorkerRuntime, createViewportLifecycle, startSimWorker } from '@terribleturtles/ironstep/runtime';",
          "import type { DedicatedWorkerScopeLike, ViewportLifecycleOptions, WorkerLike, WorkerTransport } from '@terribleturtles/ironstep/runtime';",
          'export type Es2022RuntimeTypes = [WorkerLike<never, never, null>, DedicatedWorkerScopeLike<never, never, null>, ViewportLifecycleOptions, WorkerTransport<null>];',
          'export const es2022Smoke = [mulQ10, Prng, Timeline, SpatialGrid, FlowField, createLockstepProtocolCodec, DirectSimHost, RollbackDriver, WorkerHost, WorkerRuntime, createViewportLifecycle, startSimWorker];',
          '',
        ].join('\n'),
        'utf8',
      );

      const browserConsumerEntry = join(scratchDir, 'browserConsumer.ts');
      writeFileSync(
        browserConsumerEntry,
        [
          "import type { BaseSimCommand, BaseSimConfig } from '@terribleturtles/ironstep/sim';",
          "import { SpatialGrid } from '@terribleturtles/ironstep/spatial';",
          "import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';",
          "import { WorkerHost, createViewportLifecycle } from '@terribleturtles/ironstep/runtime';",
          "import { LockstepClient, RollbackClockController } from '@terribleturtles/ironstep/net';",
          'export function verifyDomAssignability(domWorker: Worker, domEl: HTMLElement): void {',
          '  const host = new WorkerHost<BaseSimConfig, BaseSimCommand, null>(domWorker);',
          '  const vp = createViewportLifecycle({ element: domEl });',
          '  host.dispose();',
          '  vp.dispose();',
          '}',
          'export const browserSmoke = [SpatialGrid, createLockstepProtocolCodec, LockstepClient, RollbackClockController];',
          '',
        ].join('\n'),
        'utf8',
      );

      const nodeConsumerEntry = join(scratchDir, 'nodeConsumer.ts');
      writeFileSync(
        nodeConsumerEntry,
        [
          "import { mulQ10, Prng, Timeline } from '@terribleturtles/ironstep/sim';",
          "import { SpatialGrid } from '@terribleturtles/ironstep/spatial';",
          "import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';",
          "import { DirectSimHost, RollbackDriver } from '@terribleturtles/ironstep/runtime';",
          "import { LockstepClient, RollbackClockController } from '@terribleturtles/ironstep/net';",
          "import { LockstepRoomCore, NodeRoomServer, createDirectorySqliteRoomStorage, openNodeSqliteRoomPort } from '@terribleturtles/ironstep/node';",
          "import type { LockstepRoomCoreOptions, RoomLockstepAdapter } from '@terribleturtles/ironstep/node';",
          'export type NodeCoreOpts = [LockstepRoomCoreOptions<never, never>, RoomLockstepAdapter<never, never>];',
          'export const nodeSmoke = [mulQ10, Prng, Timeline, SpatialGrid, createLockstepProtocolCodec, DirectSimHost, RollbackDriver, LockstepClient, RollbackClockController, LockstepRoomCore, NodeRoomServer, createDirectorySqliteRoomStorage, openNodeSqliteRoomPort];',
          '',
        ].join('\n'),
        'utf8',
      );

      const cfConsumerEntry = join(scratchDir, 'cfConsumer.ts');
      writeFileSync(
        cfConsumerEntry,
        [
          "import { mulQ10 } from '@terribleturtles/ironstep/sim';",
          "import { SpatialGrid } from '@terribleturtles/ironstep/spatial';",
          "import { createLockstepProtocolCodec } from '@terribleturtles/ironstep/protocol';",
          "import { DirectSimHost } from '@terribleturtles/ironstep/runtime';",
          "import { LockstepRoomDO, QuotaDO, handleRoomEdgeRoute } from '@terribleturtles/ironstep/cloudflare';",
          "import type { RoomEdgeRouteOptions, RoomLockstepAdapter } from '@terribleturtles/ironstep/cloudflare';",
          'export type CfRouteCheck = [RoomEdgeRouteOptions, RoomLockstepAdapter<never, never>];',
          'export const cfSmoke = [mulQ10, SpatialGrid, createLockstepProtocolCodec, DirectSimHost, LockstepRoomDO, QuotaDO, handleRoomEdgeRoute];',
          '',
        ].join('\n'),
        'utf8',
      );

      writeFileSync(
        join(scratchDir, 'workerConsumer.ts'),
        [
          "import type { BaseSimCommand, BaseSimConfig, SimModule } from '@terribleturtles/ironstep/sim';",
          "import { startSimWorker } from '@terribleturtles/ironstep/runtime';",
          'export function verifyWorkerScopeAssignability(',
          '  sim: SimModule<BaseSimConfig, BaseSimCommand, null>,',
          '  workerScope: DedicatedWorkerGlobalScope,',
          '): void {',
          '  const rt = startSimWorker(sim, undefined, workerScope);',
          '  rt.dispose();',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );

      for (const mode of [
        {
          label: 'NodeNext',
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
        },
        {
          label: 'Bundler',
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
        },
      ]) {
        const isolatedEnvs: readonly {
          readonly name: string;
          readonly entry: string;
          readonly lib: readonly string[];
          readonly typeRoots: readonly string[];
          readonly types: readonly string[];
        }[] = [
          {
            name: 'Pure ES2022',
            entry: es2022ConsumerEntry,
            lib: ['lib.es2022.d.ts'],
            typeRoots: [],
            types: [],
          },
          {
            name: 'Pure Browser',
            entry: browserConsumerEntry,
            lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
            typeRoots: [],
            types: [],
          },
          {
            name: 'Dedicated WebWorker',
            entry: join(scratchDir, 'workerConsumer.ts'),
            lib: ['lib.es2022.d.ts', 'lib.webworker.d.ts'],
            typeRoots: [],
            types: [],
          },
          {
            name: 'Pure Headless Node',
            entry: nodeConsumerEntry,
            lib: ['lib.es2022.d.ts'],
            typeRoots: [join(REPO_ROOT, 'node_modules', '@types')],
            types: ['node'],
          },
          {
            name: 'Cloudflare Workers',
            entry: cfConsumerEntry,
            lib: ['lib.es2022.d.ts'],
            typeRoots: [join(REPO_ROOT, 'node_modules')],
            types: ['@cloudflare/workers-types'],
          },
        ];

        for (const envSpec of isolatedEnvs) {
          const program = ts.createProgram([envSpec.entry], {
            target: ts.ScriptTarget.ES2022,
            module: mode.module,
            moduleResolution: mode.moduleResolution,
            strict: true,
            exactOptionalPropertyTypes: true,
            noEmit: true,
            skipLibCheck: false,
            lib: [...envSpec.lib],
            typeRoots: [...envSpec.typeRoots],
            types: [...envSpec.types],
          });
          const diags = ts
            .getPreEmitDiagnostics(program)
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
          expect(
            diags,
            `Isolated ${envSpec.name} consumer (${mode.label}) failed against compiled dist/`,
          ).toEqual([]);
        }
      }

      // 3. Compile & run examples/minimal-2p strictly against stripped compiled dist/ in pure Headless Node (0 DOM libs, 0 monorepo shortcuts)
      const exampleDest = join(scratchDir, 'minimal-2p');
      cpSync(join(REPO_ROOT, 'examples', 'minimal-2p', 'src'), join(exampleDest, 'src'), {
        recursive: true,
      });
      writeFileSync(
        join(exampleDest, 'package.json'),
        JSON.stringify({ name: 'minimal-2p-isolated', type: 'module', private: true }),
        'utf8',
      );
      const arenaSimSrc = readFileSync(
        join(exampleDest, 'src', 'sim', 'arenaSim.ts'),
        'utf8',
      );
      expect(
        arenaSimSrc,
        'examples/minimal-2p/src/sim/arenaSim.ts must stay pure /sim-only (no /protocol import)',
      ).not.toContain('@terribleturtles/ironstep/protocol');
      const exampleProgram = ts.createProgram(
        [
          join(exampleDest, 'src', 'sim', 'arenaSim.ts'),
          join(exampleDest, 'src', 'protocol.ts'),
          join(exampleDest, 'src', 'demo.ts'),
        ],
        {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          verbatimModuleSyntax: true,
          skipLibCheck: false,
          rootDir: join(exampleDest, 'src'),
          outDir: join(exampleDest, 'dist'),
          lib: ['lib.es2022.d.ts'],
          typeRoots: [join(REPO_ROOT, 'node_modules', '@types')],
          types: ['node'],
        },
      );
      const emitResult = exampleProgram.emit();
      const exampleDiags = [
        ...ts.getPreEmitDiagnostics(exampleProgram),
        ...emitResult.diagnostics,
      ].map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(
        exampleDiags,
        'examples/minimal-2p failed to compile against stripped compiled dist/',
      ).toEqual([]);

      // 3b. Verify starter arenaSim snapshot header, deserializeInPlace, and playerId bounds validation
      const arenaSimMod: Record<string, unknown> = await import(
        pathToFileURL(join(exampleDest, 'dist', 'sim', 'arenaSim.js')).href
      );
      const inspectHeader = arenaSimMod['inspectArenaSnapshotHeader'];
      const createMoveCmdFn = arenaSimMod['createMoveCmd'];
      const ArenaSimCtor = arenaSimMod['ArenaSim'];
      expect(typeof inspectHeader).toBe('function');
      expect(typeof createMoveCmdFn).toBe('function');
      expect(typeof ArenaSimCtor).toBe('function');
      if (
        typeof inspectHeader === 'function' &&
        typeof createMoveCmdFn === 'function' &&
        typeof ArenaSimCtor === 'function'
      ) {
        // 9-byte truncated snapshot must throw RangeError
        expect(() => inspectHeader(new Uint8Array(9), '0.1.0')).toThrow(RangeError);
        const simInstance: {
          init: (seed: number, cfg: { tickHz: 30; playerCount: number }) => void;
          step: (tick: number, cmds: readonly unknown[]) => void;
          serialize: () => Uint8Array;
          deserializeInPlace: (bytes: Uint8Array) => void;
        } = Reflect.construct(ArenaSimCtor, []);
        simInstance.init(42, { tickHz: 30, playerCount: 1 });
        const validSnap = simInstance.serialize();
        expect(() => inspectHeader(validSnap, '9.9.9')).toThrow(RangeError);
        const badCfgSnap = validSnap.slice();
        badCfgSnap[9] = 99;
        expect(() => inspectHeader(badCfgSnap, '0.1.0')).toThrow(RangeError);
        expect(() => simInstance.deserializeInPlace(new Uint8Array(12))).toThrow(RangeError);
        expect(() => simInstance.deserializeInPlace(badCfgSnap)).toThrow(RangeError);
        // Out-of-bounds playerId (slot 2 in a 1P match, or slot 0 / 3) and non-integer masks must throw RangeError
        expect(() => createMoveCmdFn(0, 1, 1)).toThrow(RangeError);
        expect(() => createMoveCmdFn(3, 1, 1)).toThrow(RangeError);
        expect(() => createMoveCmdFn(1, Number.NaN, 1)).toThrow(RangeError);
        expect(() => createMoveCmdFn(1, 1.5, 1)).toThrow(RangeError);
        expect(() =>
          simInstance.step(1, [{ tick: 1, seq: 0, playerId: 2, kind: 1, mask: 1 }]),
        ).toThrow(RangeError);
        expect(() =>
          simInstance.step(1, [{ tick: 1, seq: 0, playerId: 1, kind: 1, mask: Number.NaN }]),
        ).toThrow(RangeError);
        // 1P snapshot with non-zero held[1] or out-of-bounds coordinate / negative score must throw RangeError
        const nonZeroHeld1 = validSnap.slice();
        nonZeroHeld1[11] = 1;
        expect(() => simInstance.deserializeInPlace(nonZeroHeld1)).toThrow(RangeError);
        const oobGoalSnap = validSnap.slice();
        new DataView(oobGoalSnap.buffer).setInt32(12 + 4 * 4, 999_999, true);
        expect(() => simInstance.deserializeInPlace(oobGoalSnap)).toThrow(RangeError);

        // ArenaSim.hash() must incorporate all 4 xoshiro128** PRNG words (not only s0)
        const simWithHash: {
          init: (seed: number, cfg: { tickHz: 30; playerCount: number }) => void;
          serialize: () => Uint8Array;
          deserializeInPlace: (bytes: Uint8Array) => void;
          hash: () => { readonly root: number; readonly slots: readonly number[] };
        } = Reflect.construct(ArenaSimCtor, []);
        simWithHash.init(42, { tickHz: 30, playerCount: 2 });
        const snapBase = simWithHash.serialize();
        const baseHash = simWithHash.hash();
        const mutatedS1 = snapBase.slice();
        const viewS1 = new DataView(mutatedS1.buffer);
        viewS1.setUint32(44, (viewS1.getUint32(44, true) ^ 0x12345678) >>> 0, true);
        simWithHash.deserializeInPlace(mutatedS1);
        const s1Hash = simWithHash.hash();
        expect(s1Hash.slots[2]).not.toBe(baseHash.slots[2]);
        expect(s1Hash.root).not.toBe(baseHash.root);
      }

      const demoEntryJs = join(exampleDest, 'dist', 'demo.js');
      for (const modeFlag of ['--rollback', '--lockstep', '--desync-demo'] as const) {
        const output = execFileSync(process.execPath, [demoEntryJs, modeFlag], {
          cwd: exampleDest,
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect(output).toContain('[determinism] ok=true');
        if (modeFlag === '--desync-demo') {
          expect(output).toContain('[desync-demo]');
          expect(output).toContain('driftedSlots=[2]');
        } else {
          expect(output).toContain(
            modeFlag === '--rollback' ? '[live:rollback]' : '[live:lockstep]',
          );
        }
      }
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('proves every ESLint boundary config block and every Vitest include glob matches real files on disk', async () => {
    const globExclude = [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/.*/**',
    ];

    for (const pattern of [
      ...UNIT_TEST_INCLUDE_GLOBS,
      ...WORKERS_TEST_INCLUDE_GLOBS,
      ...NULLSWARM_WORKERS_TEST_INCLUDE_GLOBS,
    ]) {
      const matches = globSync(pattern, { cwd: REPO_ROOT, exclude: globExclude });
      expect(
        matches.length,
        `expected Vitest include glob "${pattern}" to match >= 1 test file`,
      ).toBeGreaterThan(0);
    }

    const eslintConfigUrl = pathToFileURL(join(REPO_ROOT, 'eslint.config.js')).href;
    const loadedConfigMod: unknown = await import(eslintConfigUrl);
    expect(
      isPlainRecord(loadedConfigMod) && Array.isArray(loadedConfigMod['default']),
    ).toBe(true);
    if (!isPlainRecord(loadedConfigMod) || !Array.isArray(loadedConfigMod['default'])) {
      return;
    }

    const boundaryBlocks = loadedConfigMod['default'].filter(
      (item): item is Record<string, unknown> =>
        isPlainRecord(item) &&
        typeof item['name'] === 'string' &&
        item['name'].startsWith('boundary/') &&
        Array.isArray(item['files']),
    );
    expect(boundaryBlocks.length).toBeGreaterThanOrEqual(13);

    const eslint = new ESLint({ cwd: REPO_ROOT });
    for (const appRoot of [NULLSWARM_ROOT, LAB_ROOT]) {
      const appCwdEslint = new ESLint({ cwd: appRoot });
      const appResolvedMain = await appCwdEslint.calculateConfigForFile(
        join(appRoot, 'src', 'main.ts'),
      );
      expect(
        isPlainRecord(appResolvedMain) &&
          isPlainRecord(appResolvedMain['rules']) &&
          appResolvedMain['rules']['no-restricted-imports'] !== undefined,
      ).toBe(true);
    }

    for (const block of boundaryBlocks) {
      const blockName = String(block['name']);
      const filesGlobs = Array.isArray(block['files'])
        ? block['files'].filter((g): g is string => typeof g === 'string')
        : [];
      const ignoresGlobs = Array.isArray(block['ignores'])
        ? block['ignores'].filter((g): g is string => typeof g === 'string')
        : [];
      expect(filesGlobs.length).toBeGreaterThan(0);

      let totalBlockMatches = 0;
      let sampleMatchedFile: string | null = null;
      for (const pattern of filesGlobs) {
        const matches = globSync(pattern, {
          cwd: REPO_ROOT,
          exclude: [...globExclude, ...ignoresGlobs],
        });
        expect(
          matches.length,
          `expected ESLint block "${blockName}" glob "${pattern}" to match >= 1 real file`,
        ).toBeGreaterThan(0);
        totalBlockMatches += matches.length;
        if (sampleMatchedFile === null && matches[0] !== undefined) {
          sampleMatchedFile = join(REPO_ROOT, matches[0]);
        }
      }
      expect(totalBlockMatches).toBeGreaterThan(0);

      if (sampleMatchedFile !== null && isPlainRecord(block['rules'])) {
        const resolved = await eslint.calculateConfigForFile(sampleMatchedFile);
        expect(isPlainRecord(resolved)).toBe(true);
        if (isPlainRecord(resolved) && isPlainRecord(resolved['rules'])) {
          for (const ruleName of Object.keys(block['rules'])) {
            expect(
              resolved['rules'][ruleName],
              `expected ESLint rule "${ruleName}" from "${blockName}" active on ${relative(REPO_ROOT, sampleMatchedFile)}`,
            ).toBeDefined();
          }
        }
      }
    }
  });

  it('extracts static, re-export, side-effect, and dynamic import specifiers accurately', () => {
    const sample = [
      `import { a } from './alpha.ts';`,
      `import type {\n  Beta,\n} from '../beta.ts';`,
      `export * from './gamma.ts';`,
      `import 'pixi.js';`,
      `import { ok } from './after-side-effect.ts';`,
      `const mod1 = await import('../../server/roomDO.ts');`,
      `const mod2 = import("../ui/DevHud.ts");`,
      'const mod3 = import(`../main.ts`);',
    ].join('\n');

    expect(extractImportSpecifiers(sample)).toEqual([
      './alpha.ts',
      '../beta.ts',
      './gamma.ts',
      'pixi.js',
      './after-side-effect.ts',
      '../../server/roomDO.ts',
      '../ui/DevHud.ts',
      '../main.ts',
    ]);
  });

  it('normalizes and flags nested boundary escapes across /sim, /protocol, /net, /runtime, and /cloudflare', () => {
    const nestedGameSimFile = join(GAME_SIM_ROOT, 'sub', 'deep', 'nested.ts');
    const nestedEngineSimFile = join(ENGINE_SIM_ROOT, 'sub', 'nested.ts');
    const engineProtocolFile = join(ENGINE_PROTOCOL_ROOT, 'wsFrames.ts');
    const engineNetFile = join(ENGINE_NET_ROOT, 'lockstepClient.ts');
    const engineCloudflareFile = join(ENGINE_CLOUDFLARE_ROOT, 'lockstepRoomDO.ts');

    const gameSimForbiddenSpecs = [
      '../../../render/theme.ts',
      '../../../audio/soundEngine.ts',
      '../../../../main.ts',
      '../../../../main',
      `${ENGINE_PKG}`,
      `${ENGINE_PKG}/runtime`,
      `${ENGINE_PKG}/protocol`,
      `${ENGINE_PKG}/net`,
      `${ENGINE_PKG}/cloudflare`,
      '../../../net/protocol.ts',
      '../../../worker.ts',
      '../../../../ui/DevHud.ts',
      '../../../../../server/roomDO.ts',
      'cloudflare:workers',
      'pixi.js',
    ];
    for (const spec of gameSimForbiddenSpecs) {
      const target = normalizeSpecifierTarget(nestedGameSimFile, spec);
      expect(
        isForbiddenForPureSim(spec, target),
        `expected ${spec} (-> ${target}) forbidden in pure game sim`,
      ).toBe(true);
    }

    const engineSimForbiddenSpecs = [
      '../../runtime/workerHost.ts',
      '../../protocol/index.ts',
      '../../net/lockstepClient.ts',
      '../../spatial/flowField.ts',
      '../../cloudflare/index.ts',
      `${ENGINE_PKG}/spatial`,
      `${ENGINE_PKG}/cloudflare`,
      '../../../../../apps/nullswarm/src/main.ts',
      '../../../../../apps/nullswarm/src/game/sim/config.ts',
      '../../../../../apps/nullswarm/server/roomDO.ts',
      '../../../../../apps/lab/src/main.ts',
      '../../../../../apps/lab/src/game/sim/labSim.ts',
      '../../../../../apps/lab/server/index.ts',
      'cloudflare:workers',
    ];
    for (const spec of engineSimForbiddenSpecs) {
      const target = normalizeSpecifierTarget(nestedEngineSimFile, spec);
      expect(
        isForbiddenForCoreEngineSim(spec, target),
        `expected ${spec} (-> ${target}) forbidden in core engine/sim`,
      ).toBe(true);
    }

    expect(
      isForbiddenForEngineProtocol(
        '../net/browserSocket.ts',
        normalizeSpecifierTarget(engineProtocolFile, '../net/browserSocket.ts'),
      ),
    ).toBe(true);
    expect(
      isForbiddenForEngineProtocol(
        'cloudflare:workers',
        normalizeSpecifierTarget(engineProtocolFile, 'cloudflare:workers'),
      ),
    ).toBe(true);
    expect(
      isForbiddenForEngineProtocol(
        '../sim/replayCodec.ts',
        normalizeSpecifierTarget(engineProtocolFile, '../sim/replayCodec.ts'),
      ),
    ).toBe(false);

    expect(
      isForbiddenForEngineNet(
        '../runtime/workerHost.ts',
        normalizeSpecifierTarget(engineNetFile, '../runtime/workerHost.ts'),
      ),
    ).toBe(true);
    expect(
      isForbiddenForEngineNet(
        'cloudflare:workers',
        normalizeSpecifierTarget(engineNetFile, 'cloudflare:workers'),
      ),
    ).toBe(true);
    expect(
      isForbiddenForEngineNet(
        '../protocol/index.ts',
        normalizeSpecifierTarget(engineNetFile, '../protocol/index.ts'),
      ),
    ).toBe(false);

    expect(
      isAllowedForEngineCloudflare(
        'cloudflare:workers',
        normalizeSpecifierTarget(engineCloudflareFile, 'cloudflare:workers'),
      ),
    ).toBe(true);
    expect(
      isAllowedForEngineCloudflare(
        '../protocol/index.ts',
        normalizeSpecifierTarget(engineCloudflareFile, '../protocol/index.ts'),
      ),
    ).toBe(true);
    expect(
      isAllowedForEngineCloudflare(
        '../../../apps/nullswarm/server/roomDO.ts',
        normalizeSpecifierTarget(
          engineCloudflareFile,
          '../../../apps/nullswarm/server/roomDO.ts',
        ),
      ),
    ).toBe(false);
    expect(
      isAllowedForEngineCloudflare(
        '../net/lockstepClient.ts',
        normalizeSpecifierTarget(engineCloudflareFile, '../net/lockstepClient.ts'),
      ),
    ).toBe(false);
    expect(
      isAllowedForEngineCloudflare(
        '../../../apps/nullswarm/src/game/sim/config.ts',
        normalizeSpecifierTarget(
          engineCloudflareFile,
          '../../../apps/nullswarm/src/game/sim/config.ts',
        ),
      ),
    ).toBe(false);
    expect(
      isAllowedForEngineCloudflare(
        '../../../apps/lab/src/game/sim/labSim.ts',
        normalizeSpecifierTarget(
          engineCloudflareFile,
          '../../../apps/lab/src/game/sim/labSim.ts',
        ),
      ),
    ).toBe(false);
  });

  it('flags client src/** imports of server/** or cloudflare:*, server/** imports of browser runtime/net/worker, and browser globals in pure sim', () => {
    const clientFiles = [
      join(NULLSWARM_SRC_ROOT, 'main.ts'),
      join(NULLSWARM_SRC_ROOT, 'ui', 'Hud.ts'),
      join(NULLSWARM_SRC_ROOT, 'game', 'net', 'roomClient.ts'),
      join(ENGINE_NET_ROOT, 'lockstepClient.ts'),
      join(NULLSWARM_SRC_ROOT, 'game', 'worker.ts'),
      join(LAB_SRC_ROOT, 'main.ts'),
      join(LAB_SRC_ROOT, 'sessionController.ts'),
    ];
    for (const file of clientFiles) {
      const targetServerFile = file.startsWith(LAB_SRC_ROOT)
        ? join(LAB_SERVER_ROOT, 'index.ts')
        : join(NULLSWARM_SERVER_ROOT, 'roomDO.ts');
      const relServerSpec = relative(
        dirname(file),
        targetServerFile,
      ).replace(/\\/g, '/');
      const spec = relServerSpec.startsWith('.') ? relServerSpec : `./${relServerSpec}`;
      const target = normalizeSpecifierTarget(file, spec);
      expect(
        isForbiddenForClientSrc(spec, target),
        `expected client ${relative(REPO_ROOT, file)} -> ${spec} (-> ${target}) forbidden`,
      ).toBe(true);
      expect(
        isForbiddenForClientSrc('cloudflare:workers', 'cloudflare:workers'),
      ).toBe(true);
      expect(
        isForbiddenForClientSrc(
          `${ENGINE_PKG}/cloudflare`,
          normalizeSpecifierTarget(file, `${ENGINE_PKG}/cloudflare`),
        ),
      ).toBe(true);
      expect(isForbiddenForClientSrc('node:http', 'node:http')).toBe(true);
      expect(
        isForbiddenForClientSrc(
          `${ENGINE_PKG}/node`,
          normalizeSpecifierTarget(file, `${ENGINE_PKG}/node`),
        ),
      ).toBe(true);
      expect(
        isForbiddenForClientSrc(
          '../room/lockstepRoomCore.ts',
          'packages/engine/src/room/lockstepRoomCore.ts',
        ),
      ).toBe(true);
    }

    const serverFile = join(NULLSWARM_SERVER_ROOT, 'index.ts');
    const serverForbiddenSpecs = [
      `${ENGINE_PKG}`,
      `${ENGINE_PKG}/runtime`,
      `${ENGINE_PKG}/net`,
      '../src/game/worker.ts',
      '../src/game/net/roomClient.ts',
      '../src/game/net/roomOverlays.ts',
      '../src/ui/Hud.ts',
      '../src/game/render/pixiRenderer.ts',
      '../src/game/audio/soundEngine.ts',
      '../src/main.ts',
      'pixi.js',
    ];
    for (const spec of serverForbiddenSpecs) {
      const target = normalizeSpecifierTarget(serverFile, spec);
      expect(
        isForbiddenForServer(spec, target),
        `expected server -> ${spec} (-> ${target}) forbidden`,
      ).toBe(true);
    }

    const serverAllowedSpecs = [
      `${ENGINE_PKG}/sim`,
      `${ENGINE_PKG}/protocol`,
      `${ENGINE_PKG}/cloudflare`,
      '../src/game/sim/nullSwarmSim.ts',
      '../src/game/net/protocol.ts',
      'cloudflare:workers',
    ];
    for (const spec of serverAllowedSpecs) {
      const target = normalizeSpecifierTarget(serverFile, spec);
      expect(
        isForbiddenForServer(spec, target),
        `expected server -> ${spec} (-> ${target}) allowed`,
      ).toBe(false);
    }

    const browserGlobalSamples = [
      'export const r = Math.random();',
      'export const s = Math.sqrt(2);',
      'export const d = Date.now();',
      'export const p = performance.now();',
      'export const j = JSON.stringify({ a: 1 });',
      'export const x = window.location.href;',
      'export const x = document.body;',
      'export const x = localStorage.getItem("a");',
      'export const x = sessionStorage.getItem("a");',
      'export const x = fetch("/api/health");',
      'export const x = new WebSocket("wss://example.com");',
      'export const x = new XMLHttpRequest();',
      'export const x = new BroadcastChannel("pf");',
      'export const x = new RTCPeerConnection();',
      'export const x: RTCDataChannel | null = null;',
    ];
    for (const snippet of browserGlobalSamples) {
      expect(
        findPatternViolations(snippet, FORBIDDEN_SIM_PATTERNS).length,
        `expected forbidden sim pattern in: ${snippet}`,
      ).toBeGreaterThan(0);
    }

    const domRtcTypeSamples = [
      'export type Bad = RTCSessionDescriptionInit;',
      'export type Bad = RTCIceCandidateInit;',
      'export type Bad = RTCConfiguration;',
      'export type Bad = RTCIceServer;',
      'export const pc = new RTCPeerConnection();',
      'export type Dc = RTCDataChannel;',
    ];
    for (const snippet of domRtcTypeSamples) {
      expect(
        findPatternViolations(snippet, FORBIDDEN_HEADLESS_DOM_RTC_PATTERNS).length,
        `expected forbidden DOM RTC* pattern in: ${snippet}`,
      ).toBeGreaterThan(0);
    }

    const commentOnlySample = [
      '/** Pre-burst directional telegraph lead window (15 s * 20 Hz = 300 ticks, zero ambient Env). */',
      '// Encode a client/server WebSocket command packet',
      'export const ERR_MSG = "Invalid WebSocket session token format";',
      'export const TPL = `WebSocket error ${1 + 1} in Env`;',
      'export const LEAD_TICKS = 300;',
    ].join('\n');
    expect(findPatternViolations(commentOnlySample, FORBIDDEN_SIM_PATTERNS)).toEqual([]);
    expect(/\bEnv\b/.test(extractCodeOnly(commentOnlySample))).toBe(false);
    expect(/\bEnv\b/.test(extractCodeOnly('export class Foo extends Bar<Env> {}'))).toBe(true);
    expect(/\.setAlarm\s*\(/.test(extractCodeOnly('this.ctx.storage.setAlarm(100);'))).toBe(true);
  });

  it('forbids workspace apps/** from relative engine imports and forbids client src/** from importing server/** or cloudflare', () => {
    const appDirs = listWorkspaceAppDirs();
    expect(appDirs.length).toBeGreaterThan(0);

    const allAppTsFiles = appDirs.flatMap((dir) => collectTsFiles(dir, true));
    const appClientProdFiles = appDirs.flatMap((dir) =>
      collectProductionTsFiles(join(dir, 'src')),
    );
    expect(allAppTsFiles.length).toBeGreaterThan(0);
    expect(appClientProdFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];

    for (const file of allAppTsFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isRelativeEngineEscape(spec, target)) {
          violations.push(
            `${relative(REPO_ROOT, file)} uses relative engine import "${spec}" (-> ${target})`,
          );
        }
        if (isRootEngineBarrel(spec)) {
          violations.push(`${relative(REPO_ROOT, file)} imports root barrel "${spec}"`);
        }
      }
    }

    for (const file of appClientProdFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForClientSrc(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('locks engine subpath boundaries across /sim, /spatial, /protocol, /net, and /runtime', () => {
    const simFiles = collectProductionTsFiles(ENGINE_SIM_ROOT);
    const spatialFiles = collectProductionTsFiles(ENGINE_SPATIAL_ROOT);
    const protocolFiles = collectProductionTsFiles(ENGINE_PROTOCOL_ROOT);
    const netFiles = collectProductionTsFiles(ENGINE_NET_ROOT);
    const runtimeFiles = collectProductionTsFiles(ENGINE_RUNTIME_ROOT);
    expect(simFiles.length).toBeGreaterThan(0);
    expect(spatialFiles.length).toBeGreaterThan(0);
    expect(protocolFiles.length).toBeGreaterThan(0);
    expect(netFiles.length).toBeGreaterThan(0);
    expect(runtimeFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];

    for (const file of simFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForCoreEngineSim(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    for (const file of spatialFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForEngineSpatial(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    for (const file of protocolFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForEngineProtocol(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
      for (const label of findPatternViolations(content, FORBIDDEN_BROWSER_GLOBAL_PATTERNS)) {
        violations.push(`${relative(REPO_ROOT, file)} references forbidden browser global ${label}`);
      }
      for (const label of findPatternViolations(content, FORBIDDEN_HEADLESS_DOM_RTC_PATTERNS)) {
        violations.push(`${relative(REPO_ROOT, file)} references forbidden ${label}`);
      }
    }

    for (const file of netFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForEngineNet(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    for (const file of runtimeFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForEngineRuntime(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('forbids pure sim/** (packages/engine/src/{sim,spatial}/**, apps/*/src/game/sim/**) from importing runtime, protocol, net, cloudflare, worker.ts, pixi.js, ui, render, audio, server, or main.ts', () => {
    const appDirs = listWorkspaceAppDirs();
    const gameSimFiles = appDirs.flatMap((dir) =>
      collectProductionTsFiles(join(dir, 'src', 'game', 'sim')),
    );
    expect(gameSimFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of gameSimFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForPureSim(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('locks packages/engine/src/room/** (runtime-free core), packages/engine/src/cloudflare/** (/cloudflare), and packages/engine/src/node/** (/node) with zero ambient Env and zero setAlarm()', () => {
    const engineRoomFiles = collectProductionTsFiles(ENGINE_ROOM_ROOT);
    const engineCloudflareFiles = collectProductionTsFiles(ENGINE_CLOUDFLARE_ROOT);
    const engineNodeFiles = collectProductionTsFiles(ENGINE_NODE_ROOT);
    const appServerFiles = listWorkspaceAppDirs().flatMap((dir) =>
      collectProductionTsFiles(join(dir, 'server')),
    );
    const allServerFiles = [
      ...engineRoomFiles,
      ...engineCloudflareFiles,
      ...engineNodeFiles,
      ...appServerFiles,
    ];
    expect(engineRoomFiles.length).toBeGreaterThan(0);
    expect(engineCloudflareFiles.length).toBeGreaterThan(0);
    expect(engineNodeFiles.length).toBeGreaterThan(0);
    expect(appServerFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];

    for (const file of allServerFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForServer(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
      const codeOnly = extractCodeOnly(content);
      if (/\.setAlarm\s*\(/.test(codeOnly)) {
        violations.push(`${relative(REPO_ROOT, file)} calls forbidden setAlarm()`);
      }
      for (const label of findPatternViolations(content, FORBIDDEN_HEADLESS_DOM_RTC_PATTERNS)) {
        violations.push(`${relative(REPO_ROOT, file)} references forbidden ${label}`);
      }
    }

    for (const file of engineRoomFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (!isAllowedForEngineRoom(spec, target)) {
          violations.push(
            `${relative(REPO_ROOT, file)} imports disallowed "${spec}" (-> ${target})`,
          );
        }
      }
      for (const label of findPatternViolations(content, FORBIDDEN_BROWSER_GLOBAL_PATTERNS)) {
        violations.push(`${relative(REPO_ROOT, file)} references forbidden browser global ${label}`);
      }
      const codeOnly = extractCodeOnly(content);
      if (/\bEnv\b/.test(codeOnly)) {
        violations.push(`${relative(REPO_ROOT, file)} references ambient Env`);
      }
    }

    for (const file of engineCloudflareFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (!isAllowedForEngineCloudflare(spec, target)) {
          violations.push(
            `${relative(REPO_ROOT, file)} imports disallowed "${spec}" (-> ${target})`,
          );
        }
      }
      const codeOnly = extractCodeOnly(content);
      if (/\bEnv\b/.test(codeOnly)) {
        violations.push(`${relative(REPO_ROOT, file)} references ambient Env`);
      }
    }

    for (const file of engineNodeFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (!isAllowedForEngineNode(spec, target)) {
          violations.push(
            `${relative(REPO_ROOT, file)} imports disallowed "${spec}" (-> ${target})`,
          );
        }
      }
      const codeOnly = extractCodeOnly(content);
      if (/\bEnv\b/.test(codeOnly)) {
        violations.push(`${relative(REPO_ROOT, file)} references ambient Env`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('forbids non-deterministic APIs and browser globals inside packages/engine/src/{sim,spatial}/** and apps/*/src/game/sim/**', () => {
    const simFiles = SIM_DIRS.flatMap((dir) => collectProductionTsFiles(dir));
    expect(simFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of simFiles) {
      const content = readFileSync(file, 'utf8');
      for (const label of findPatternViolations(content, FORBIDDEN_SIM_PATTERNS)) {
        violations.push(`${relative(REPO_ROOT, file)} uses forbidden ${label}`);
      }
      for (const label of findPatternViolations(content, FORBIDDEN_HEADLESS_DOM_RTC_PATTERNS)) {
        violations.push(`${relative(REPO_ROOT, file)} uses forbidden ${label}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('forbids main-thread UI, renderer, audio, and browser net modules from loading archived headless sim bundles', () => {
    expect(CLIENT_UI_FILES.length).toBeGreaterThan(0);
    expect(
      CLIENT_UI_FILES.some((f) =>
        relative(REPO_ROOT, f).replace(/\\/g, '/').startsWith('packages/engine/src/net/'),
      ),
    ).toBe(true);

    const forbiddenArchiveRefs: readonly { readonly label: string; readonly re: RegExp }[] = [
      { label: 'archiveEntry import', re: /\barchiveEntry\b/ },
      { label: 'dist/sim/ bundle path', re: /\bdist\/sim\/v/ },
      { label: '/sim/v<semver>.js dynamic load', re: /['"`]\/?sim\/v/ },
    ];

    const violations: string[] = [];
    for (const file of CLIENT_UI_FILES) {
      const content = readFileSync(file, 'utf8');
      for (const { label, re } of forbiddenArchiveRefs) {
        if (re.test(content)) {
          violations.push(`${relative(REPO_ROOT, file)} references ${label}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});

const API_SURFACE_PATH = join(ENGINE_PKG_ROOT, 'api-surface.txt');
const ENGINE_README_PATH = join(ENGINE_PKG_ROOT, 'README.md');

const CLIENT_SUBPATHS = ['./sim', './spatial', './protocol', './runtime', './net'] as const;
const CLOUDFLARE_SUBPATHS = ['./cloudflare'] as const;
const NODE_SUBPATHS = ['./node'] as const;

const API_TYPE_FORMAT_FLAGS =
  ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias;

function normalizeTypeString(raw: string): string {
  return raw
    .replace(/import\("[^"]+"\)\./g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function loadEngineProgram(
  tsconfigFile: 'tsconfig.client.json' | 'tsconfig.cloudflare.json' | 'tsconfig.node.json',
): ts.Program {
  const configPath = join(ENGINE_PKG_ROOT, tsconfigFile);
  const readResult = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
  if (readResult.error !== undefined) {
    throw new Error(
      `Failed to read ${tsconfigFile}: ${ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n')}`,
    );
  }
  const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, ENGINE_PKG_ROOT);
  if (parsed.errors.length > 0) {
    const msgs = parsed.errors
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      .join('; ');
    throw new Error(`Failed to parse ${tsconfigFile}: ${msgs}`);
  }
  return ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
  });
}

function isNonPublicDeclaration(decl: ts.Declaration | undefined): boolean {
  if (decl === undefined) {
    return false;
  }
  const mods = ts.getCombinedModifierFlags(decl);
  return (mods & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatTypeParams(decl: ts.Declaration | undefined): string {
  if (
    decl !== undefined &&
    (ts.isInterfaceDeclaration(decl) ||
      ts.isClassDeclaration(decl) ||
      ts.isTypeAliasDeclaration(decl)) &&
    decl.typeParameters !== undefined &&
    decl.typeParameters.length > 0
  ) {
    return `<${decl.typeParameters.map((tp) => normalizeTypeString(tp.getText())).join(', ')}>`;
  }
  return '';
}

function formatMemberList(
  checker: ts.TypeChecker,
  type: ts.Type,
  anchor: ts.Node,
  skipNonPublic: boolean,
): string {
  const members: string[] = [];
  const props = [...type.getProperties()].sort((a, b) =>
    compareCodeUnits(a.getName(), b.getName()),
  );
  for (const prop of props) {
    const propDecl = prop.valueDeclaration ?? prop.declarations?.[0];
    if (skipNonPublic && isNonPublicDeclaration(propDecl)) {
      continue;
    }
    const optional = (prop.flags & ts.SymbolFlags.Optional) !== 0 ? '?' : '';
    const propType = checker.getTypeOfSymbolAtLocation(prop, propDecl ?? anchor);
    const propTypeStr = normalizeTypeString(
      checker.typeToString(propType, propDecl ?? anchor, API_TYPE_FORMAT_FLAGS),
    );
    members.push(`${prop.getName()}${optional}: ${propTypeStr}`);
  }
  return `{ ${members.join('; ')} }`;
}

function describeExportedSymbol(
  checker: ts.TypeChecker,
  sym: ts.Symbol,
  sourceFile: ts.SourceFile,
): string {
  const name = sym.getName();
  const target = (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;
  const decl = target.valueDeclaration ?? target.declarations?.[0];
  const anchor: ts.Node = decl ?? sourceFile;
  const typeParams = formatTypeParams(decl);

  if ((target.flags & ts.SymbolFlags.Class) !== 0) {
    const ctorType = checker.getTypeOfSymbolAtLocation(target, anchor);
    const ctors = ctorType
      .getConstructSignatures()
      .map((sig) => normalizeTypeString(checker.signatureToString(sig, anchor, API_TYPE_FORMAT_FLAGS)));
    const instanceMembers = formatMemberList(
      checker,
      checker.getDeclaredTypeOfSymbol(target),
      anchor,
      true,
    );
    const ctorPart = ctors.length > 0 ? `new ${ctors.join(' | ')} -> ` : '';
    return `class ${name}${typeParams}: ${ctorPart}${instanceMembers}`;
  }

  if ((target.flags & ts.SymbolFlags.Interface) !== 0) {
    const members = formatMemberList(
      checker,
      checker.getDeclaredTypeOfSymbol(target),
      anchor,
      false,
    );
    return `interface ${name}${typeParams}: ${members}`;
  }

  if ((target.flags & ts.SymbolFlags.TypeAlias) !== 0) {
    const aliased = checker.getDeclaredTypeOfSymbol(target);
    const typeStr = normalizeTypeString(
      checker.typeToString(aliased, anchor, API_TYPE_FORMAT_FLAGS),
    );
    return `type ${name}${typeParams} = ${typeStr}`;
  }

  if ((target.flags & ts.SymbolFlags.Enum) !== 0) {
    const enumType = checker.getTypeOfSymbolAtLocation(target, anchor);
    const typeStr = normalizeTypeString(
      checker.typeToString(enumType, anchor, API_TYPE_FORMAT_FLAGS),
    );
    return `enum ${name}: ${typeStr}`;
  }

  if ((target.flags & ts.SymbolFlags.Function) !== 0) {
    const fnType = checker.getTypeOfSymbolAtLocation(target, anchor);
    const typeStr = normalizeTypeString(
      checker.typeToString(fnType, anchor, API_TYPE_FORMAT_FLAGS),
    );
    return `function ${name}: ${typeStr}`;
  }

  const valType = checker.getTypeOfSymbolAtLocation(target, anchor);
  const typeStr = normalizeTypeString(
    checker.typeToString(valType, anchor, API_TYPE_FORMAT_FLAGS),
  );
  return `const ${name}: ${typeStr}`;
}

function collectSubpathApiLines(program: ts.Program, subpath: string): string[] {
  const relDir = subpath.replace(/^\.\//, '');
  const entryPath = join(ENGINE_SRC_ROOT, relDir, 'index.ts');
  const sourceFile = program.getSourceFile(entryPath);
  if (sourceFile === undefined) {
    throw new Error(`Missing TypeScript source file for subpath ${subpath}: ${entryPath}`);
  }
  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  if (moduleSymbol === undefined) {
    throw new Error(`Unable to resolve module symbol for subpath ${subpath}`);
  }
  const exportsList = [...checker.getExportsOfModule(moduleSymbol)].sort((a, b) =>
    compareCodeUnits(a.getName(), b.getName()),
  );
  const lines = [`## ${ENGINE_PKG}/${relDir}`];
  for (const sym of exportsList) {
    lines.push(describeExportedSymbol(checker, sym, sourceFile));
  }
  return lines;
}

function buildEngineApiSurfaceSnapshot(): string {
  const clientProgram = loadEngineProgram('tsconfig.client.json');
  const cloudflareProgram = loadEngineProgram('tsconfig.cloudflare.json');
  const nodeProgram = loadEngineProgram('tsconfig.node.json');

  const sections: string[] = [
    '# @terribleturtles/ironstep Public API Surface',
    '# Regenerate intentionally with: UPDATE_API_SURFACE=1 npx vitest run --config vitest.unit.config.ts packages/engine/src/boundary.test.ts',
  ];

  for (const subpath of CLIENT_SUBPATHS) {
    sections.push('', ...collectSubpathApiLines(clientProgram, subpath));
  }
  for (const subpath of CLOUDFLARE_SUBPATHS) {
    sections.push('', ...collectSubpathApiLines(cloudflareProgram, subpath));
  }
  for (const subpath of NODE_SUBPATHS) {
    sections.push('', ...collectSubpathApiLines(nodeProgram, subpath));
  }

  return `${sections.join('\n')}\n`;
}

const FORBIDDEN_ENGINE_GENRE_TERMS: ReadonlySet<string> = new Set([
  'pylon',
  'pylons',
  'pylonfall',
  'nullswarm',
  'swarm',
  'tower',
  'towers',
  'turret',
  'turrets',
  'creep',
  'creeps',
  'minion',
  'minions',
  'boss',
  'bosses',
  'lane',
  'lanes',
  'gold',
  'mana',
  'dungeon',
  'dungeons',
  'enemy',
  'enemies',
  'projectile',
  'projectiles',
  'damage',
  'health',
  'building',
  'buildings',
  'blueprint',
  'blueprints',
]);

function splitCamelAndCaseTokens(rawWord: string): string[] {
  return rawWord
    .split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length > 0);
}

function findGenreTermViolations(relPath: string, content: string): string[] {
  const normalizedRel = relPath.replace(/\\/g, '/');
  const violations: string[] = [];
  const lines = content.replace(/\r\n/g, '\n').split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const rawWords = line.split(/[^A-Za-z0-9_]+/).filter((w) => w.length > 0);
    for (const rawWord of rawWords) {
      const subParts = rawWord.split('_').filter((p) => p.length > 0);
      for (const subPart of subParts) {
        for (const token of splitCamelAndCaseTokens(subPart)) {
          if (FORBIDDEN_ENGINE_GENRE_TERMS.has(token)) {
            violations.push(`${normalizedRel}:${i + 1} contains forbidden genre term "${token}" in "${rawWord}"`);
          }
        }
      }
    }
  }

  return violations;
}

describe('engine public API surface & genre-agnostic terminology guardrails', () => {
  it('forbids unexported internal src/room/ type leaks, raw DOM globals in /runtime, and removed pre-0.x /cloudflare exports', () => {
    const roomIndexSource = readFileSync(join(ENGINE_ROOM_ROOT, 'index.ts'), 'utf8');
    const internalRoomSymbolNames = new Set<string>();
    for (const m of roomIndexSource.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
      if (m[1] !== undefined) {
        internalRoomSymbolNames.add(m[1]);
      }
    }
    expect(internalRoomSymbolNames.has('QuotaNamespaceBinding')).toBe(true);

    const checkNoUnexportedRoomTypeLeaks = (
      program: ts.Program,
      subpath: './cloudflare' | './node',
    ): string[] => {
      const lines = collectSubpathApiLines(program, subpath);
      const exportedNames = new Set<string>();
      for (const line of lines.slice(1)) {
        const match = /^(?:class|interface|type|enum|function|const)\s+([A-Za-z0-9_]+)/.exec(
          line,
        );
        if (match?.[1] !== undefined) {
          exportedNames.add(match[1]);
        }
      }
      const leaks: string[] = [];
      for (const line of lines.slice(1)) {
        for (const tokenMatch of line.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
          const symName = tokenMatch[1];
          if (
            symName !== undefined &&
            internalRoomSymbolNames.has(symName) &&
            !exportedNames.has(symName)
          ) {
            leaks.push(`${subpath} leaks unexported src/room/ symbol "${symName}" in: ${line}`);
          }
        }
      }

      // Also traverse reachable compiled dist/**/*.d.ts files (including protected class members)
      const distDir = join(ENGINE_PKG_ROOT, 'dist');
      const entryDts = join(distDir, subpath === './cloudflare' ? 'cloudflare' : 'node', 'index.d.ts');
      if (existsSync(entryDts)) {
        const visited = new Set<string>();
        const queue = [entryDts];
        while (queue.length > 0) {
          const curr = queue.pop()!;
          if (visited.has(curr) || !existsSync(curr)) continue;
          visited.add(curr);
          const content = readFileSync(curr, 'utf8');
          for (const spec of extractImportSpecifiers(content)) {
            if (spec.startsWith('.')) {
              const targetBase = resolve(dirname(curr), spec).replace(/\.js$/, '.d.ts');
              queue.push(targetBase);
            }
          }
          // Only scan public subpath .d.ts files (not internal dist/room/ declarations themselves, whose symbols must be re-exported if referenced publicly)
          if (!curr.includes(`${join('dist', 'room')}`)) {
            const stripped = content.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
            for (const tokenMatch of stripped.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
              const symName = tokenMatch[1];
              if (
                symName !== undefined &&
                internalRoomSymbolNames.has(symName) &&
                !exportedNames.has(symName)
              ) {
                leaks.push(`${subpath} dist .d.ts (${relative(ENGINE_PKG_ROOT, curr)}) references unexported src/room/ symbol "${symName}"`);
              }
            }
          }
        }
      }
      return leaks;
    };

    const cfProgram = loadEngineProgram('tsconfig.cloudflare.json');
    const nodeProgram = loadEngineProgram('tsconfig.node.json');
    const clientProgram = loadEngineProgram('tsconfig.client.json');

    expect(checkNoUnexportedRoomTypeLeaks(cfProgram, './cloudflare')).toEqual([]);
    expect(checkNoUnexportedRoomTypeLeaks(nodeProgram, './node')).toEqual([]);

    // Root README.md must also be free of removed GameLockstepAdapter references
    const rootReadme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
    expect(rootReadme).not.toContain('GameLockstepAdapter');

    const runtimeSurface = collectSubpathApiLines(clientProgram, './runtime').join('\n');
    for (const forbiddenDomGlobal of [
      'Element',
      'MessageEvent',
      'ErrorEvent',
      'Transferable',
    ]) {
      expect(
        new RegExp(`\\b${forbiddenDomGlobal}\\b`).test(runtimeSurface),
        `/runtime public API must not reference raw DOM global ${forbiddenDomGlobal}`,
      ).toBe(false);
    }

    const cfSurface = collectSubpathApiLines(cfProgram, './cloudflare').join('\n');
    for (const removedCfExport of [
      'GameLockstepAdapter',
      'LockstepCustomFrameContext',
      'LockstepPeerDisconnectContext',
      'ensureRoomSchema',
      'hasRoomMetaTable',
      'upsertSnapshotSync',
      'readLatestVerifiedSnapshotSync',
      'SnapshotVerificationRecord',
      'UpsertSnapshotInput',
      'encodeBoundedPendingCommandsBlob',
      'parseSocketAttachment',
      'sha256TokenBytes',
      'DEFAULT_IP_HASH_SALT_PREFIX',
    ]) {
      expect(
        new RegExp(`\\b${removedCfExport}\\b`).test(cfSurface),
        `/cloudflare public API must not export removed symbol ${removedCfExport}`,
      ).toBe(false);
    }
    expect(cfSurface).toContain('interface RoomLockstepAdapter<');
    expect(cfSurface).toContain('const ROOM_ERR_TAG_FULL:');

    const nodeSurface = collectSubpathApiLines(nodeProgram, './node').join('\n');
    expect(nodeSurface).not.toMatch(/\bDEFAULT_IP_HASH_SALT_PREFIX\b/);
    expect(nodeSurface).toContain('const ROOM_ERR_TAG_FULL:');

    const protocolSurface = collectSubpathApiLines(clientProgram, './protocol').join('\n');
    expect(protocolSurface).not.toMatch(/\bencodeRewindReasonCode\b/);
    expect(protocolSurface).not.toMatch(/\bdecodeRewindReasonCode\b/);
    expect(protocolSurface).toContain('const HEX_TOKEN_RE:');

    const netSurface = collectSubpathApiLines(clientProgram, './net').join('\n');
    expect(netSurface).toContain('interface PeerLinkState:');
    expect(netSurface).toContain('type PeerLinkStatus =');
    expect(netSurface).toContain('type PeerLinkTransport =');
  });

  it('locks the 7-subpath @terribleturtles/ironstep public API surface against packages/engine/api-surface.txt', () => {
    const actual = buildEngineApiSurfaceSnapshot();
    expect(actual).not.toMatch(/import\("/);
    expect(actual).not.toContain('C:\\');
    expect(actual).not.toContain('C:/');

    if (process.env.UPDATE_API_SURFACE === '1') {
      writeFileSync(API_SURFACE_PATH, actual, 'utf8');
    }

    const expected = readFileSync(API_SURFACE_PATH, 'utf8').replace(/\r\n/g, '\n');
    expect(actual).toBe(expected);
  });

  it('catches camelCase, snake_case, and prose genre leaks while allowing generic math terms', () => {
    const sample = [
      'export const pylonCount = 3;',
      'export class TowerManager {}',
      'export const COST_BUILDING = 24;',
      '// quarter-wave sine LUT',
      '// spawn creep wave in nullswarm',
    ].join('\n');

    const violations = findGenreTermViolations('packages/engine/src/sim/example.ts', sample);
    expect(violations).toEqual([
      'packages/engine/src/sim/example.ts:1 contains forbidden genre term "pylon" in "pylonCount"',
      'packages/engine/src/sim/example.ts:2 contains forbidden genre term "tower" in "TowerManager"',
      'packages/engine/src/sim/example.ts:3 contains forbidden genre term "building" in "COST_BUILDING"',
      'packages/engine/src/sim/example.ts:5 contains forbidden genre term "creep" in "creep"',
      'packages/engine/src/sim/example.ts:5 contains forbidden genre term "nullswarm" in "nullswarm"',
    ]);
  });

  it('forbids game-specific and genre-specific terminology in packages/engine/src/** and packages/engine/README.md', () => {
    const engineFiles = collectProductionTsFiles(ENGINE_SRC_ROOT);
    expect(engineFiles.length).toBeGreaterThan(0);

    const targets = [...engineFiles, ENGINE_README_PATH];
    const violations: string[] = [];

    for (const file of targets) {
      const rel = relative(REPO_ROOT, file);
      const content = readFileSync(file, 'utf8');
      violations.push(...findGenreTermViolations(rel, content));
    }

    expect(violations).toEqual([]);
  });
});
