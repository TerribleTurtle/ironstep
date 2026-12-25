import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import determinism, {
  DEFAULT_DETERMINISM_FILES,
  FORBIDDEN_ASYNC_TIMER_GLOBALS,
  FORBIDDEN_BROWSER_GLOBALS,
  FORBIDDEN_MATH_PROPERTIES,
  FORBIDDEN_NONDETERMINISTIC_GLOBALS,
  createDeterminismConfig,
  createDeterminismRules,
} from './index.js';

const PKG_ROOT = resolve(import.meta.dirname);
const REPO_ROOT = resolve(PKG_ROOT, '../..');

function createIsolatedEslint(config = determinism): ESLint {
  return new ESLint({
    cwd: PKG_ROOT,
    overrideConfigFile: true,
    overrideConfig: [config],
  });
}

describe('@terribleturtles/eslint-config-determinism', () => {
  it('ships with zero runtime dependencies and valid package exports', () => {
    const pkg: unknown = JSON.parse(
      readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'),
    );
    expect(typeof pkg).toBe('object');
    expect(pkg).not.toBeNull();
    if (typeof pkg === 'object' && pkg !== null && !Array.isArray(pkg)) {
      const rec: Record<string, unknown> = pkg;
      expect(rec['name']).toBe('@terribleturtles/eslint-config-determinism');
      expect(rec['dependencies']).toBeUndefined();
      expect(rec['license']).toBe('MIT');
      expect(rec['type']).toBe('module');
    }
    expect(FORBIDDEN_MATH_PROPERTIES).toContain('random');
    expect(FORBIDDEN_MATH_PROPERTIES).toContain('sin');
    expect(FORBIDDEN_BROWSER_GLOBALS).toContain('window');
    expect(FORBIDDEN_ASYNC_TIMER_GLOBALS).toContain('setTimeout');
    expect(FORBIDDEN_ASYNC_TIMER_GLOBALS).toContain('queueMicrotask');
    const nondetNames = FORBIDDEN_NONDETERMINISTIC_GLOBALS.map((g) => g.name);
    expect(nondetNames).toContain('global');
    expect(nondetNames).toContain('process');
    expect(nondetNames).toContain('WeakRef');
    expect(nondetNames).toContain('FinalizationRegistry');
    expect(nondetNames).toContain('Temporal');
    expect(nondetNames).toContain('Float32Array');
    expect(nondetNames).toContain('Float64Array');
    expect(nondetNames).toContain('Promise');
    expect(DEFAULT_DETERMINISM_FILES).toContain('**/spatial/**/*.{js,mjs,cjs,ts,mts,cts}');
    expect(Object.isFrozen(determinism)).toBe(true);
    expect(Object.isFrozen(determinism.files)).toBe(true);
    expect(Object.isFrozen(determinism.ignores)).toBe(true);
    expect(Object.isFrozen(determinism.rules)).toBe(true);
  });

  it('catches all required non-deterministic patterns inside sim modules', async () => {
    const eslint = createIsolatedEslint(
      createDeterminismConfig({ files: ['**/*.js'] }),
    );

    const badSamples: readonly { readonly label: string; readonly code: string }[] = [
      { label: 'Math.random()', code: 'export const x = Math.random();\n' },
      { label: 'Math.sin()', code: 'export const x = Math.sin(1);\n' },
      { label: 'Math.sqrt()', code: 'export const x = Math.sqrt(2);\n' },
      { label: 'Math.hypot()', code: 'export const x = Math.hypot(3, 4);\n' },
      { label: 'exponentiation **', code: 'export const x = 2 ** 3;\n' },
      { label: 'exponentiation **=', code: 'export function f(x) { x **= 2; return x; }\n' },
      { label: 'Date.now()', code: 'export const x = Date.now();\n' },
      { label: 'new Date()', code: 'export const x = new Date();\n' },
      { label: 'Date()', code: 'export const x = Date();\n' },
      { label: 'performance.now()', code: 'export const x = performance.now();\n' },
      { label: 'JSON.stringify()', code: 'export const x = JSON.stringify({ a: 1 });\n' },
      { label: 'JSON.parse()', code: 'export const x = JSON.parse("{}");\n' },
      { label: 'window global', code: 'export const x = window.innerWidth;\n' },
      { label: 'globalThis.fetch', code: 'export const x = globalThis.fetch;\n' },
      { label: 'self.WebSocket', code: 'export const x = self.WebSocket;\n' },
      { label: 'unguarded Array.sort()', code: 'export const x = [3, 1, 2].sort();\n' },
      { label: 'unguarded Array.toSorted()', code: 'export const x = [3, 1, 2].toSorted();\n' },
      { label: 'Intl.Collator', code: 'export const x = new Intl.Collator();\n' },
      { label: 'toLocaleString()', code: 'export const x = (42).toLocaleString();\n' },
      { label: 'toLocaleLowerCase()', code: 'export const x = "ABC".toLocaleLowerCase();\n' },
      { label: 'localeCompare()', code: 'export const x = "a".localeCompare("b");\n' },
      { label: 'crypto.randomUUID()', code: 'export const x = crypto.randomUUID();\n' },
      { label: 'crypto.getRandomValues()', code: 'export const x = crypto.getRandomValues(new Uint8Array(4));\n' },
      { label: 'setTimeout', code: 'export const x = setTimeout(() => {}, 10);\n' },
      { label: 'setInterval', code: 'export const x = setInterval(() => {}, 10);\n' },
      { label: 'queueMicrotask', code: 'queueMicrotask(() => {});\n' },
      { label: 'requestAnimationFrame', code: 'export const x = requestAnimationFrame(() => {});\n' },
      { label: 'globalThis.setTimeout', code: 'export const x = globalThis.setTimeout(() => {}, 1);\n' },
      { label: 'global bare ref', code: 'export const x = global;\n' },
      { label: 'global.Date', code: 'export const x = global.Date.now();\n' },
      { label: 'global.setTimeout', code: 'export const x = global.setTimeout(() => {}, 1);\n' },
      { label: 'global.fetch', code: 'export const x = global.fetch;\n' },
      { label: 'process.hrtime', code: 'export const x = process.hrtime();\n' },
      { label: 'globalThis.process', code: 'export const x = globalThis.process;\n' },
      { label: 'WeakRef', code: 'export const x = new WeakRef({});\n' },
      { label: 'FinalizationRegistry', code: 'export const x = new FinalizationRegistry(() => {});\n' },
      { label: 'Temporal.Now', code: 'export const x = Temporal.Now.instant();\n' },
      { label: 'globalThis.Temporal', code: 'export const x = globalThis.Temporal;\n' },
      { label: 'Float32Array', code: 'export const x = new Float32Array(4);\n' },
      { label: 'Float64Array', code: 'export const x = new Float64Array(4);\n' },
      { label: 'globalThis.Float32Array', code: 'export const x = globalThis.Float32Array;\n' },
      { label: 'globalThis.Float64Array', code: 'export const x = globalThis.Float64Array;\n' },
      { label: 'async function', code: 'export async function step() { return 1; }\n' },
      { label: 'async arrow', code: 'export const step = async () => 1;\n' },
      { label: 'async function expression', code: 'export const step = async function() { return 1; };\n' },
      { label: 'new Promise()', code: 'export const x = new Promise((r) => r(1));\n' },
      { label: 'Promise.resolve()', code: 'export const x = Promise.resolve(1);\n' },
      { label: 'globalThis.Promise', code: 'export const x = globalThis.Promise;\n' },
      { label: 'for..in loop', code: 'export function f(o) { const k = []; for (const p in o) k.push(p); return k; }\n' },
      { label: "computed Math['random']()", code: "export const x = Math['random']();\n" },
      { label: 'computed template Math[`sin`]()', code: 'export const x = Math[`sin`](1);\n' },
      { label: 'computed dynamic Math[key]()', code: "const k = 'random'; export const x = Math[k]();\n" },
    ];

    for (const sample of badSamples) {
      const [result] = await eslint.lintText(sample.code, {
        filePath: join(PKG_ROOT, 'src', 'sim', 'bad.js'),
      });
      const errorCount = result?.errorCount ?? 0;
      expect(
        errorCount,
        `expected determinism error for ${sample.label} (${sample.code.trim()})`,
      ).toBeGreaterThan(0);
    }

    // Default recommended preset must also cover **/spatial/** files
    const defaultEslint = createIsolatedEslint(determinism);
    const [spatialResult] = await defaultEslint.lintText(
      'export const x = Math.random();\n',
      { filePath: join(PKG_ROOT, 'src', 'spatial', 'grid.js') },
    );
    expect(spatialResult?.errorCount ?? 0).toBeGreaterThan(0);
  });

  it('allows integer Math.*, explicit .sort(compareFn), typed arrays, and pure fixed-point math', async () => {
    const eslint = createIsolatedEslint(
      createDeterminismConfig({ files: ['**/*.js'] }),
    );
    const cleanCode = [
      'export function stepSim(values, a, b) {',
      '  const prod = Math.imul(a | 0, b | 0);',
      '  const clamped = Math.max(0, Math.min(1024, Math.abs(Math.trunc(prod))));',
      '  const bits = Math.clz32(clamped >>> 0);',
      '  const ordered = values.slice().sort((x, y) => x - y);',
      '  const sort = "fn";',
      '  const dynamicCall = ({ fn: () => 1 })[sort]();',
      '  const buf = new Int32Array(4);',
      '  buf[0] = clamped + bits + (ordered[0] ?? 0) + dynamicCall;',
      '  return buf;',
      '}',
      '',
    ].join('\n');

    const [result] = await eslint.lintText(cleanCode, {
      filePath: join(PKG_ROOT, 'src', 'sim', 'clean.js'),
    });
    expect(result?.messages ?? []).toEqual([]);
  });

  it('supports allowBrowserGlobals and severity options', async () => {
    const rules = createDeterminismRules({
      severity: 'warn',
      allowBrowserGlobals: true,
    });
    expect(rules['no-restricted-globals'][0]).toBe('warn');

    const eslint = createIsolatedEslint(
      createDeterminismConfig({
        files: ['**/*.js'],
        severity: 'warn',
        allowBrowserGlobals: true,
      }),
    );
    const [browserResult] = await eslint.lintText('export const w = window;\n', {
      filePath: join(PKG_ROOT, 'src', 'sim', 'browserAllowed.js'),
    });
    expect(browserResult?.errorCount ?? 0).toBe(0);
    expect(browserResult?.warningCount ?? 0).toBe(0);

    const [randResult] = await eslint.lintText('export const r = Math.random();\n', {
      filePath: join(PKG_ROOT, 'src', 'sim', 'warnRand.js'),
    });
    expect(randResult?.errorCount ?? 0).toBe(0);
    expect(randResult?.warningCount ?? 0).toBeGreaterThan(0);
  });

  it('is dogfooded by root eslint.config.js on engine and app sim files', async () => {
    const rootEslint = new ESLint({ cwd: REPO_ROOT });
    const [res] = await rootEslint.lintText(
      'export const bad = [3, 1, 2].sort(); export const id = crypto.randomUUID();\n',
      {
        filePath: join(REPO_ROOT, 'packages', 'engine', 'src', 'sim', '__probe__.ts'),
      },
    );
    const ruleIds = new Set((res?.messages ?? []).map((m) => m.ruleId));
    expect(ruleIds.has('no-restricted-syntax')).toBe(true);
    expect(ruleIds.has('no-restricted-properties')).toBe(true);
  });

  it('index.d.ts is assignable to ESLint Linter.Config[] and tseslint.config()', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ironstep-eslint-dts-'));
    try {
      const entry = join(scratch, 'check.ts');
      writeFileSync(
        entry,
        [
          "import type { Linter } from 'eslint';",
          "import tseslint from 'typescript-eslint';",
          `import determinism, { createDeterminismConfig } from '${join(PKG_ROOT, 'index.js').replace(/\\/g, '/')}';`,
          'export const flat: Linter.Config[] = [determinism, createDeterminismConfig({ files: ["src/sim/**/*.ts"] })];',
          'export const tsFlat = tseslint.config(determinism, createDeterminismConfig());',
          '',
        ].join('\n'),
        'utf8',
      );
      const program = ts.createProgram([entry], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        paths: {
          eslint: [join(REPO_ROOT, 'node_modules', 'eslint', 'lib', 'types', 'index.d.ts')],
          'typescript-eslint': [
            join(REPO_ROOT, 'node_modules', 'typescript-eslint', 'dist', 'index.d.ts'),
          ],
        },
      });
      const diags = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(diags).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
