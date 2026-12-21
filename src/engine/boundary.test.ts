import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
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
} from './sim/types.ts';
import { SIM_TICK_HZ, SIM_TICK_MS } from '../game/sim/config.ts';

const SRC_ROOT = resolve(import.meta.dirname, '..');
const REPO_ROOT = resolve(SRC_ROOT, '..');
const ENGINE_ROOT = join(SRC_ROOT, 'engine');
const ENGINE_SIM_ROOT = join(ENGINE_ROOT, 'sim');
const ENGINE_SPATIAL_ROOT = join(ENGINE_ROOT, 'spatial');
const ENGINE_PROTOCOL_ROOT = join(ENGINE_ROOT, 'protocol');
const ENGINE_NET_ROOT = join(ENGINE_ROOT, 'net');
const ENGINE_RUNTIME_ROOT = join(ENGINE_ROOT, 'runtime');
const GAME_SIM_ROOT = join(SRC_ROOT, 'game', 'sim');
const SERVER_ROOT = join(REPO_ROOT, 'server');
const SERVER_ENGINE_ROOT = join(SERVER_ROOT, 'engine');
const SIM_DIRS = [ENGINE_SIM_ROOT, ENGINE_SPATIAL_ROOT, GAME_SIM_ROOT];
const CLIENT_UI_FILES = [
  join(SRC_ROOT, 'main.ts'),
  ...collectProductionTsFiles(join(SRC_ROOT, 'ui')),
  ...collectProductionTsFiles(join(SRC_ROOT, 'game', 'render')),
  ...collectProductionTsFiles(join(SRC_ROOT, 'game', 'audio')),
  ...collectProductionTsFiles(join(SRC_ROOT, 'game', 'net')),
  ...collectProductionTsFiles(ENGINE_NET_ROOT),
];

function collectProductionTsFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const out: string[] = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const info = statSync(fullPath);
    if (info.isDirectory()) {
      out.push(...collectProductionTsFiles(fullPath));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(fullPath);
    }
  }
  return out;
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
  return spec.replace(/^\/+/, '');
}

function matchesPrefix(target: string, prefix: string): boolean {
  return target === prefix || target.startsWith(`${prefix}/`);
}

function isMainEntryTarget(target: string): boolean {
  return target === 'src/main' || /^src\/main\.[^/]+$/.test(target);
}

function isWorkerEntryTarget(target: string): boolean {
  return target === 'src/game/worker' || /^src\/game\/worker\.[^/]+$/.test(target);
}

function isCloudflareBuiltin(spec: string, target: string): boolean {
  return spec.startsWith('cloudflare:') || target.startsWith('cloudflare:');
}

function isBrowserNetTarget(target: string): boolean {
  return (
    matchesPrefix(target, 'src/engine/net') ||
    /^src\/game\/net\/(?:roomClient|browserSocket|tabTokenLease|jitterBuffer|roomOverlays)(?:\.[^/]+)?$/.test(
      target,
    )
  );
}

function isPixiTarget(spec: string, target: string): boolean {
  return matchesPrefix(spec, 'pixi.js') || matchesPrefix(target, 'pixi.js');
}

function isForbiddenForClientSrc(spec: string, target: string): boolean {
  return matchesPrefix(target, 'server') || isCloudflareBuiltin(spec, target);
}

function isForbiddenForEngine(spec: string, target: string): boolean {
  return (
    isForbiddenForClientSrc(spec, target) ||
    isPixiTarget(spec, target) ||
    matchesPrefix(target, 'src/game') ||
    matchesPrefix(target, 'src/ui') ||
    isMainEntryTarget(target)
  );
}

function isForbiddenForPureSim(spec: string, target: string): boolean {
  return (
    isForbiddenForClientSrc(spec, target) ||
    matchesPrefix(target, 'src/engine/runtime') ||
    matchesPrefix(target, 'src/engine/protocol') ||
    matchesPrefix(target, 'src/engine/net') ||
    matchesPrefix(target, 'src/game/net') ||
    isWorkerEntryTarget(target) ||
    isPixiTarget(spec, target) ||
    matchesPrefix(target, 'src/ui') ||
    matchesPrefix(target, 'src/game/render') ||
    matchesPrefix(target, 'src/game/audio') ||
    isMainEntryTarget(target)
  );
}

function isForbiddenForCoreEngineSim(spec: string, target: string): boolean {
  return isForbiddenForEngine(spec, target) || isForbiddenForPureSim(spec, target) || matchesPrefix(target, 'src/engine/spatial');
}

function isForbiddenForEngineProtocol(spec: string, target: string): boolean {
  return (
    isForbiddenForEngine(spec, target) ||
    matchesPrefix(target, 'src/engine/net') ||
    matchesPrefix(target, 'src/engine/runtime') ||
    matchesPrefix(target, 'src/engine/spatial')
  );
}

function isForbiddenForEngineNet(spec: string, target: string): boolean {
  return (
    isForbiddenForEngine(spec, target) ||
    matchesPrefix(target, 'src/engine/runtime') ||
    matchesPrefix(target, 'src/engine/spatial')
  );
}

function isForbiddenForEngineRuntime(spec: string, target: string): boolean {
  return (
    isForbiddenForEngine(spec, target) ||
    matchesPrefix(target, 'src/engine/net') ||
    matchesPrefix(target, 'src/engine/protocol') ||
    matchesPrefix(target, 'src/engine/spatial')
  );
}

function isForbiddenForServer(spec: string, target: string): boolean {
  return (
    isPixiTarget(spec, target) ||
    matchesPrefix(target, 'src/ui') ||
    matchesPrefix(target, 'src/game/render') ||
    matchesPrefix(target, 'src/game/audio') ||
    isMainEntryTarget(target) ||
    matchesPrefix(target, 'src/engine/runtime') ||
    isWorkerEntryTarget(target) ||
    isBrowserNetTarget(target)
  );
}

function isAllowedForServerEngine(spec: string, target: string): boolean {
  return (
    spec === 'cloudflare:workers' ||
    matchesPrefix(target, 'server/engine') ||
    matchesPrefix(target, 'src/engine/sim') ||
    matchesPrefix(target, 'src/engine/protocol')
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

describe('engine/game 4-way architecture boundaries & sim purity', () => {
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
    expect(SIM_TICK_HZ).toBe(20);
    expect(SIM_TICK_MS).toBe(50);
    expect(1 << Q10_SHIFT).toBe(Q10_SCALE);
    expect(UNIT_STRIDE_I32 * 4).toBe(UNIT_STRIDE_BYTES);
    expect(UNIT_STRIDE_BYTES).toBe(24);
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
    const serverEngineFile = join(SERVER_ENGINE_ROOT, 'lockstepRoomDO.ts');

    const gameSimForbiddenSpecs = [
      '../../../render/theme.ts',
      '../../../audio/soundEngine.ts',
      '../../../../main.ts',
      '../../../../main',
      '../../../../engine/runtime/workerRuntime.ts',
      '../../../../engine/protocol/index.ts',
      '../../../../engine/net/lockstepClient.ts',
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
      '../../../main.ts',
      '../../../game/sim/config.ts',
      '../../../../server/roomDO.ts',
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
      isAllowedForServerEngine(
        'cloudflare:workers',
        normalizeSpecifierTarget(serverEngineFile, 'cloudflare:workers'),
      ),
    ).toBe(true);
    expect(
      isAllowedForServerEngine(
        '../../src/engine/protocol/index.ts',
        normalizeSpecifierTarget(serverEngineFile, '../../src/engine/protocol/index.ts'),
      ),
    ).toBe(true);
    expect(
      isAllowedForServerEngine(
        '../roomHelpers.ts',
        normalizeSpecifierTarget(serverEngineFile, '../roomHelpers.ts'),
      ),
    ).toBe(false);
    expect(
      isAllowedForServerEngine(
        '../../src/engine/net/lockstepClient.ts',
        normalizeSpecifierTarget(serverEngineFile, '../../src/engine/net/lockstepClient.ts'),
      ),
    ).toBe(false);
    expect(
      isAllowedForServerEngine(
        '../../src/game/sim/config.ts',
        normalizeSpecifierTarget(serverEngineFile, '../../src/game/sim/config.ts'),
      ),
    ).toBe(false);
  });

  it('flags client src/** imports of server/** or cloudflare:*, server/** imports of browser runtime/net/worker, and browser globals in pure sim', () => {
    const clientFiles = [
      join(SRC_ROOT, 'main.ts'),
      join(SRC_ROOT, 'ui', 'DevHud.ts'),
      join(SRC_ROOT, 'game', 'net', 'roomClient.ts'),
      join(SRC_ROOT, 'engine', 'net', 'lockstepClient.ts'),
      join(SRC_ROOT, 'game', 'worker.ts'),
    ];
    for (const file of clientFiles) {
      const relServerSpec = relative(dirname(file), join(SERVER_ROOT, 'roomDO.ts')).replace(
        /\\/g,
        '/',
      );
      const spec = relServerSpec.startsWith('.') ? relServerSpec : `./${relServerSpec}`;
      const target = normalizeSpecifierTarget(file, spec);
      expect(
        isForbiddenForClientSrc(spec, target),
        `expected client ${relative(REPO_ROOT, file)} -> ${spec} (-> ${target}) forbidden`,
      ).toBe(true);
      expect(
        isForbiddenForClientSrc('cloudflare:workers', 'cloudflare:workers'),
      ).toBe(true);
    }

    const serverFile = join(SERVER_ROOT, 'index.ts');
    const serverForbiddenSpecs = [
      '../src/engine/runtime/workerHost.ts',
      '../src/engine/runtime/workerRuntime.ts',
      '../src/engine/net/lockstepClient.ts',
      '../src/engine/net/browserSocket.ts',
      '../src/engine/net/tabTokenLease.ts',
      '../src/engine/net/jitterBuffer.ts',
      '../src/game/worker.ts',
      '../src/game/net/roomClient.ts',
      '../src/game/net/browserSocket.ts',
      '../src/game/net/tabTokenLease.ts',
      '../src/game/net/jitterBuffer.ts',
      '../src/game/net/roomOverlays.ts',
      '../src/ui/DevHud.ts',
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
      '../src/engine/sim/types.ts',
      '../src/engine/protocol/index.ts',
      '../src/game/sim/archiveEntry.ts',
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
    ];
    for (const snippet of browserGlobalSamples) {
      expect(
        findPatternViolations(snippet, FORBIDDEN_SIM_PATTERNS).length,
        `expected forbidden sim pattern in: ${snippet}`,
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

  it('forbids all non-server src/** production files from importing server/** or cloudflare:*', () => {
    const srcFiles = collectProductionTsFiles(SRC_ROOT);
    expect(srcFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of srcFiles) {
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

  it('locks 4-way engine subpath boundaries across /sim, /spatial, /protocol, /net, and /runtime', () => {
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
        if (isForbiddenForEngine(spec, target) || isForbiddenForPureSim(spec, target)) {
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

  it('forbids pure sim/** (src/engine/sim/**, src/engine/spatial/**, src/game/sim/**) from importing runtime, protocol, net, worker.ts, pixi.js, ui, render, audio, server, or main.ts', () => {
    const gameSimFiles = collectProductionTsFiles(GAME_SIM_ROOT);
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

  it('locks server/engine/** (/cloudflare) to cloudflare:workers + src/engine/{sim,protocol}/** with zero ambient Env and zero setAlarm()', () => {
    const serverEngineFiles = collectProductionTsFiles(SERVER_ENGINE_ROOT);
    const allServerFiles = collectProductionTsFiles(SERVER_ROOT);
    expect(serverEngineFiles.length).toBeGreaterThan(0);
    expect(allServerFiles.length).toBeGreaterThan(serverEngineFiles.length);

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
    }

    for (const file of serverEngineFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (!isAllowedForServerEngine(spec, target)) {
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

  it('forbids non-deterministic APIs and browser globals inside src/engine/sim/**, src/engine/spatial/**, and src/game/sim/**', () => {
    const simFiles = SIM_DIRS.flatMap((dir) => collectProductionTsFiles(dir));
    expect(simFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of simFiles) {
      const content = readFileSync(file, 'utf8');
      for (const label of findPatternViolations(content, FORBIDDEN_SIM_PATTERNS)) {
        violations.push(`${relative(SRC_ROOT, file)} uses forbidden ${label}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('forbids main-thread UI, renderer, audio, and browser net modules from loading archived headless sim bundles', () => {
    expect(CLIENT_UI_FILES.length).toBeGreaterThan(0);
    expect(
      CLIENT_UI_FILES.some((f) =>
        relative(REPO_ROOT, f).replace(/\\/g, '/').startsWith('src/engine/net/'),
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
          violations.push(`${relative(SRC_ROOT, file)} references ${label}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
