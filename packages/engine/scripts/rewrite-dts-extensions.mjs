import console from 'node:console';
import { existsSync, globSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ENGINE_PKG_ROOT = resolve(SCRIPT_DIR, '..');
const DIST_DIR = join(ENGINE_PKG_ROOT, 'dist');

const RELATIVE_TS_SPECIFIER_RE =
  /((?:\bfrom\s+|\bimport\s*\(\s*)(['"]))(\.\.?\/[^'"\r\n]+?(?<!\.d))\.ts(\2(?:\s*\))?)/g;

if (!existsSync(DIST_DIR) || !statSync(DIST_DIR).isDirectory()) {
  throw new Error(`Expected built dist/ directory at ${DIST_DIR}`);
}

const dtsFiles = globSync('**/*.d.ts', { cwd: DIST_DIR })
  .map((rel) => rel.replace(/\\/g, '/'))
  .sort();

if (dtsFiles.length === 0) {
  throw new Error(`No .d.ts files found under ${DIST_DIR}`);
}

let rewrittenFiles = 0;
let rewrittenSpecifiers = 0;

for (const relPath of dtsFiles) {
  const absPath = join(DIST_DIR, relPath);
  const fileDir = dirname(absPath);
  const original = readFileSync(absPath, 'utf8');

  const updated = original.replace(
    RELATIVE_TS_SPECIFIER_RE,
    (_full, prefix, _quote, stem, suffix) => {
      const targetDts = resolve(fileDir, `${stem}.d.ts`);
      if (!existsSync(targetDts)) {
        throw new Error(
          `Cannot rewrite relative .ts specifier in dist/${relPath}: missing ${targetDts}`,
        );
      }
      rewrittenSpecifiers += 1;
      return `${prefix}${stem}.js${suffix}`;
    },
  );

  if (updated !== original) {
    writeFileSync(absPath, updated, 'utf8');
    rewrittenFiles += 1;
  }

  // Fail closed if any relative .ts specifier survived
  RELATIVE_TS_SPECIFIER_RE.lastIndex = 0;
  if (RELATIVE_TS_SPECIFIER_RE.test(updated)) {
    throw new Error(`Remaining relative .ts specifier in dist/${relPath}`);
  }
}

console.log(
  `[rewrite-dts-extensions] Rewrote ${rewrittenSpecifiers} specifier(s) across ${rewrittenFiles}/${dtsFiles.length} .d.ts files.`,
);
