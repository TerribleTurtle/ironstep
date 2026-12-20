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
const GAME_SIM_ROOT = join(SRC_ROOT, 'game', 'sim');
const SERVER_ROOT = join(REPO_ROOT, 'server');
const SIM_DIRS = [ENGINE_SIM_ROOT, ENGINE_SPATIAL_ROOT, GAME_SIM_ROOT];
const CLIENT_UI_FILES = [
  join(SRC_ROOT, 'main.ts'),
  ...collectProductionTsFiles(join(SRC_ROOT, 'ui')),
  ...collectProductionTsFiles(join(SRC_ROOT, 'game', 'render')),
  ...collectProductionTsFiles(join(SRC_ROOT, 'game', 'audio')),
  ...collectProductionTsFiles(join(SRC_ROOT, 'game', 'net')),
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

function isBrowserNetTarget(target: string): boolean {
  return /^src\/game\/net\/(?:roomClient|browserSocket|tabTokenLease)(?:\.[^/]+)?$/.test(target);
}

function isPixiTarget(spec: string, target: string): boolean {
  return matchesPrefix(spec, 'pixi.js') || matchesPrefix(target, 'pixi.js');
}

function isForbiddenForEngine(spec: string, target: string): boolean {
  return (
    isPixiTarget(spec, target) ||
    matchesPrefix(target, 'src/game') ||
    matchesPrefix(target, 'server') ||
    matchesPrefix(target, 'src/ui') ||
    isMainEntryTarget(target)
  );
}

function isForbiddenForPureSim(spec: string, target: string): boolean {
  return (
    matchesPrefix(target, 'src/engine/runtime') ||
    matchesPrefix(target, 'src/game/net') ||
    isWorkerEntryTarget(target) ||
    isPixiTarget(spec, target) ||
    matchesPrefix(target, 'src/ui') ||
    matchesPrefix(target, 'src/game/render') ||
    matchesPrefix(target, 'src/game/audio') ||
    matchesPrefix(target, 'server') ||
    isMainEntryTarget(target)
  );
}

function isForbiddenForClientSrc(_spec: string, target: string): boolean {
  return matchesPrefix(target, 'server');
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

const TS_COMMENT_STRIP_PRINTER = ts.createPrinter({ removeComments: true });

function stripTypeScriptComments(source: string): string {
  const sourceFile = ts.createSourceFile(
    'boundary-check.ts',
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  return TS_COMMENT_STRIP_PRINTER.printFile(sourceFile);
}

function findForbiddenSimViolations(source: string): string[] {
  const codeOnly = stripTypeScriptComments(source);
  const hits: string[] = [];
  for (const { label, re } of FORBIDDEN_SIM_PATTERNS) {
    if (re.test(codeOnly)) {
      hits.push(label);
    }
  }
  return hits;
}

const FORBIDDEN_SIM_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'Math.random', re: /\bMath\.random\b/ },
  { label: 'Math.sin/cos/tan/atan2/pow/sqrt', re: /\bMath\.(?:sin|cos|tan|asin|acos|atan|atan2|pow|exp|log|log2|log10|sqrt)\b/ },
  { label: 'Date.now / new Date', re: /\b(?:Date\.now|new\s+Date)\b/ },
  { label: 'performance.now', re: /\bperformance\.now\b/ },
  { label: 'JSON.stringify / JSON.parse', re: /\bJSON\.(?:stringify|parse)\b/ },
  { label: 'window', re: /\bwindow\b/ },
  { label: 'document', re: /\bdocument\b/ },
  { label: 'localStorage', re: /\blocalStorage\b/ },
  { label: 'sessionStorage', re: /\bsessionStorage\b/ },
  { label: 'fetch', re: /\bfetch\b/ },
  { label: 'WebSocket', re: /\bWebSocket\b/ },
  { label: 'XMLHttpRequest', re: /\bXMLHttpRequest\b/ },
  { label: 'BroadcastChannel', re: /\bBroadcastChannel\b/ },
];

describe('engine/game architecture boundary & sim purity', () => {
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

  it('normalizes and flags nested boundary escapes across engine, pure sim, and main.ts', () => {
    const nestedGameSimFile = join(GAME_SIM_ROOT, 'sub', 'deep', 'nested.ts');
    const nestedEngineSimFile = join(ENGINE_SIM_ROOT, 'sub', 'nested.ts');

    const gameSimForbiddenSpecs = [
      '../../../render/theme.ts',
      '../../../audio/soundEngine.ts',
      '../../../../main.ts',
      '../../../../main',
      '../../../../engine/runtime/workerRuntime.ts',
      '../../../net/protocol.ts',
      '../../../worker.ts',
      '../../../worker',
      '../../../../ui/DevHud.ts',
      '../../../../../server/roomDO.ts',
      'pixi.js',
    ];
    for (const spec of gameSimForbiddenSpecs) {
      const target = normalizeSpecifierTarget(nestedGameSimFile, spec);
      expect(isForbiddenForPureSim(spec, target), `expected ${spec} (-> ${target}) forbidden`).toBe(
        true,
      );
    }

    const engineSimForbiddenSpecs = [
      '../../runtime/workerHost.ts',
      '../../../main.ts',
      '../../../game/sim/config.ts',
      '../../../../server/roomDO.ts',
    ];
    for (const spec of engineSimForbiddenSpecs) {
      const target = normalizeSpecifierTarget(nestedEngineSimFile, spec);
      expect(
        isForbiddenForEngine(spec, target) || isForbiddenForPureSim(spec, target),
        `expected ${spec} (-> ${target}) forbidden`,
      ).toBe(true);
    }

    const allowedGameSimTarget = normalizeSpecifierTarget(
      nestedGameSimFile,
      '../../../../engine/sim/fixed.ts',
    );
    expect(isForbiddenForPureSim('../../../../engine/sim/fixed.ts', allowedGameSimTarget)).toBe(
      false,
    );
  });

  it('flags client src/** imports of server/**, server/** imports of browser runtime/net/worker, and browser globals in pure sim', () => {
    const clientFiles = [
      join(SRC_ROOT, 'main.ts'),
      join(SRC_ROOT, 'ui', 'DevHud.ts'),
      join(SRC_ROOT, 'game', 'net', 'roomClient.ts'),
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
    }
    expect(
      isForbiddenForClientSrc(
        './game/net/protocol.ts',
        normalizeSpecifierTarget(join(SRC_ROOT, 'main.ts'), './game/net/protocol.ts'),
      ),
    ).toBe(false);

    const serverFile = join(SERVER_ROOT, 'index.ts');
    const serverForbiddenSpecs = [
      '../src/engine/runtime/workerHost.ts',
      '../src/engine/runtime/workerRuntime.ts',
      '../src/game/worker.ts',
      '../src/game/worker',
      '../src/game/net/roomClient.ts',
      '../src/game/net/roomClient',
      '../src/game/net/browserSocket.ts',
      '../src/game/net/tabTokenLease.ts',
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
        findForbiddenSimViolations(snippet).length,
        `expected forbidden sim pattern in: ${snippet}`,
      ).toBeGreaterThan(0);
    }

    const commentOnlySample = [
      '/** Pre-burst directional telegraph lead window (15 s * 20 Hz = 300 ticks). */',
      '// Encode a client/server WebSocket command packet',
      'export const LEAD_TICKS = 300;',
    ].join('\n');
    expect(findForbiddenSimViolations(commentOnlySample)).toEqual([]);
  });

  it('forbids all non-server src/** production files (src/main.ts, src/ui/**, src/game/**, src/engine/**) from importing server/**', () => {
    const srcFiles = collectProductionTsFiles(SRC_ROOT);
    expect(srcFiles.length).toBeGreaterThan(0);
    const relPaths = srcFiles.map((f) => relative(REPO_ROOT, f).replace(/\\/g, '/'));
    expect(relPaths).toContain('src/main.ts');
    expect(relPaths.some((p) => p.startsWith('src/ui/'))).toBe(true);
    expect(relPaths.some((p) => p.startsWith('src/game/'))).toBe(true);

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

  it('forbids src/engine/** from importing src/game/**, server/**, src/ui/**, src/main.ts, or pixi.js', () => {
    const engineFiles = collectProductionTsFiles(ENGINE_ROOT);
    expect(engineFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of engineFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForEngine(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('forbids pure sim/** and spatial/** (src/engine/sim/**, src/engine/spatial/**, and src/game/sim/**) from importing runtime, net, worker.ts, pixi.js, ui, render, audio, server, or main.ts', () => {
    const engineSimFiles = collectProductionTsFiles(ENGINE_SIM_ROOT);
    const engineSpatialFiles = collectProductionTsFiles(ENGINE_SPATIAL_ROOT);
    const gameSimFiles = collectProductionTsFiles(GAME_SIM_ROOT);
    expect(engineSimFiles.length).toBeGreaterThan(0);
    expect(engineSpatialFiles.length).toBeGreaterThan(0);
    expect(gameSimFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of [...engineSimFiles, ...engineSpatialFiles, ...gameSimFiles]) {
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

  it('keeps server/** strictly headless (forbids pixi.js, src/ui/**, src/game/render/**, src/game/audio/**, src/main.ts, src/engine/runtime/**, src/game/worker.ts, and browser-only net clients)', () => {
    const serverFiles = collectProductionTsFiles(SERVER_ROOT);
    expect(serverFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of serverFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (isForbiddenForServer(spec, target)) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('forbids non-deterministic APIs and browser globals inside src/engine/sim/** and src/game/sim/**', () => {
    const simFiles = SIM_DIRS.flatMap((dir) => collectProductionTsFiles(dir));
    expect(simFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of simFiles) {
      const content = readFileSync(file, 'utf8');
      for (const label of findForbiddenSimViolations(content)) {
        violations.push(`${relative(SRC_ROOT, file)} uses forbidden ${label}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('forbids main-thread UI, renderer, audio, and net modules from loading archived headless sim bundles', () => {
    expect(CLIENT_UI_FILES.length).toBeGreaterThan(0);
    expect(
      CLIENT_UI_FILES.some((f) =>
        relative(REPO_ROOT, f).replace(/\\/g, '/').startsWith('src/game/net/'),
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
