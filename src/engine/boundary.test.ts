import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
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
const ENGINE_ROOT = join(SRC_ROOT, 'engine');
const SIM_DIRS = [join(SRC_ROOT, 'engine', 'sim'), join(SRC_ROOT, 'game', 'sim')];
const CLIENT_UI_FILES = [
  join(SRC_ROOT, 'main.ts'),
  ...collectProductionTsFiles(join(SRC_ROOT, 'ui')),
  ...collectProductionTsFiles(join(SRC_ROOT, 'game', 'render')),
  ...collectProductionTsFiles(join(SRC_ROOT, 'game', 'audio')),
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

const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/g;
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

  it('forbids src/engine/** from importing src/game/** or pixi.js', () => {
    const engineFiles = collectProductionTsFiles(ENGINE_ROOT);
    expect(engineFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of engineFiles) {
      const content = readFileSync(file, 'utf8');
      for (const match of content.matchAll(IMPORT_RE)) {
        const spec = match[1] ?? '';
        if (spec.includes('/game') || spec.startsWith('../game') || spec === 'pixi.js' || spec.startsWith('pixi.js/')) {
          violations.push(`${relative(SRC_ROOT, file)} imports "${spec}"`);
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

  it('forbids main-thread UI, renderer, and audio modules from loading archived headless sim bundles', () => {
    expect(CLIENT_UI_FILES.length).toBeGreaterThan(0);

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
