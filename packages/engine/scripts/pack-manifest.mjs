import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ENGINE_PKG_ROOT = resolve(SCRIPT_DIR, '..');
const PKG_JSON_PATH =
  process.argv[3] !== undefined && process.argv[3].length > 0
    ? resolve(process.argv[3])
    : join(ENGINE_PKG_ROOT, 'package.json');
const SOURCE_CONDITION = '@terribleturtles/source';

const backupKey = createHash('sha256')
  .update(PKG_JSON_PATH)
  .digest('hex')
  .slice(0, 16);
const BACKUP_PATH = join(tmpdir(), `ironstep-pkg-manifest-${backupKey}.json.bak`);

const mode = process.argv[2];

if (mode === 'strip') {
  const raw = readFileSync(PKG_JSON_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  let changed = false;
  if (parsed.exports && typeof parsed.exports === 'object') {
    const nextExports = {};
    for (const [subpath, conds] of Object.entries(parsed.exports)) {
      if (conds && typeof conds === 'object' && !Array.isArray(conds)) {
        const filtered = {};
        for (const [cond, target] of Object.entries(conds)) {
          if (cond === SOURCE_CONDITION) {
            changed = true;
            continue;
          }
          filtered[cond] = target;
        }
        nextExports[subpath] = filtered;
      } else {
        nextExports[subpath] = conds;
      }
    }
    parsed.exports = nextExports;
  }
  if (parsed.scripts !== undefined) {
    delete parsed.scripts;
    changed = true;
  }
  if (changed) {
    // Always refresh backup from an unstripped manifest so stale backups never clobber updates
    writeFileSync(BACKUP_PATH, raw, 'utf8');
    writeFileSync(PKG_JSON_PATH, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  }
} else if (mode === 'restore') {
  if (existsSync(BACKUP_PATH)) {
    const original = readFileSync(BACKUP_PATH, 'utf8');
    writeFileSync(PKG_JSON_PATH, original, 'utf8');
    rmSync(BACKUP_PATH, { force: true });
  }
} else {
  throw new Error(`Usage: node scripts/pack-manifest.mjs <strip|restore> (got ${String(mode)})`);
}
