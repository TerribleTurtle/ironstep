import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  Q10_SCALE,
  Q10_SHIFT,
  SIM_TICK_HZ,
  SIM_TICK_MS,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
} from './sim/types.ts';

const SRC_ROOT = resolve(import.meta.dirname, '..');
const REPO_ROOT = resolve(SRC_ROOT, '..');
const ENGINE_ROOT = join(SRC_ROOT, 'engine');
const ENGINE_SIM_ROOT = join(ENGINE_ROOT, 'sim');
const GAME_SIM_ROOT = join(SRC_ROOT, 'game', 'sim');
const SERVER_ROOT = join(REPO_ROOT, 'server');
const SIM_DIRS = [ENGINE_SIM_ROOT, GAME_SIM_ROOT];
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

const FORBIDDEN_SIM_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'Math.random', re: /\bMath\.random\b/ },
  { label: 'Math.sin/cos/tan/atan2/pow/sqrt', re: /\bMath\.(?:sin|cos|tan|asin|acos|atan|atan2|pow|exp|log|log2|log10|sqrt)\b/ },
  { label: 'Date.now / new Date', re: /\b(?:Date\.now|new\s+Date)\b/ },
  { label: 'performance.now', re: /\bperformance\.now\b/ },
  { label: 'JSON.stringify / JSON.parse', re: /\bJSON\.(?:stringify|parse)\b/ },
];

describe('engine/game architecture boundary & sim purity', () => {
  it('locks core fixed-timestep and packed render-stride constants', () => {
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

  it('forbids pure sim/** (src/engine/sim/** and src/game/sim/**) from importing runtime, net, worker.ts, pixi.js, ui, render, audio, server, or main.ts', () => {
    const engineSimFiles = collectProductionTsFiles(ENGINE_SIM_ROOT);
    const gameSimFiles = collectProductionTsFiles(GAME_SIM_ROOT);
    expect(engineSimFiles.length).toBeGreaterThan(0);
    expect(gameSimFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of [...engineSimFiles, ...gameSimFiles]) {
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

  it('keeps server/** strictly headless (forbids pixi.js, src/ui/**, src/game/render/**, src/game/audio/**, and src/main.ts)', () => {
    const serverFiles = collectProductionTsFiles(SERVER_ROOT);
    expect(serverFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of serverFiles) {
      const content = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        const target = normalizeSpecifierTarget(file, spec);
        if (
          isPixiTarget(spec, target) ||
          matchesPrefix(target, 'src/ui') ||
          matchesPrefix(target, 'src/game/render') ||
          matchesPrefix(target, 'src/game/audio') ||
          isMainEntryTarget(target)
        ) {
          violations.push(`${relative(REPO_ROOT, file)} imports "${spec}" (-> ${target})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('forbids non-deterministic APIs inside src/engine/sim/** and src/game/sim/**', () => {
    const simFiles = SIM_DIRS.flatMap((dir) => collectProductionTsFiles(dir));
    expect(simFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of simFiles) {
      const content = readFileSync(file, 'utf8');
      for (const { label, re } of FORBIDDEN_SIM_PATTERNS) {
        if (re.test(content)) {
          violations.push(`${relative(SRC_ROOT, file)} uses forbidden ${label}`);
        }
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
