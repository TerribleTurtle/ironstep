import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const ENGINE_SRC_ROOT = resolve(import.meta.dirname);
const ENGINE_PKG_ROOT = resolve(ENGINE_SRC_ROOT, '..');
const REPO_ROOT = resolve(ENGINE_PKG_ROOT, '../..');
const DOCS_SYNC_PATH = join(REPO_ROOT, 'scripts', 'docs-sync.mjs');

interface WatchedDocFacts {
  readonly nullswarmSnapshotVersion: number;
  readonly nullswarmSnapshotMagic: string;
  readonly nullswarmSimVersion: string;
  readonly nullswarmTickHz: number;
  readonly nullswarmDailyQuotaCap: number;
  readonly engineMaxSnapshotBytes: number;
  readonly budgetSnapshotBytes: number;
  readonly enginePackageVersion: string;
  readonly eslintDeterminismVersion: string;
}

interface DocsSyncDrift {
  readonly file: string;
  readonly ruleId: string;
  readonly actual: string;
  readonly expected: string;
}

interface DocsSyncResult {
  readonly ok: boolean;
  readonly checkedFiles: readonly string[];
  readonly checkedRules: number;
  readonly changedFiles: readonly string[];
  readonly drifts: readonly DocsSyncDrift[];
  readonly facts: WatchedDocFacts;
}

interface DocsSyncModule {
  readonly extractWatchedFacts: (repoRoot: string) => WatchedDocFacts;
  readonly syncDocs: (options?: {
    readonly repoRoot?: string;
    readonly check?: boolean;
  }) => DocsSyncResult;
  readonly parseCliArgs: (argv: readonly string[]) => { readonly check: boolean };
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isDocsSyncModule(mod: unknown): mod is DocsSyncModule {
  return (
    isPlainRecord(mod) &&
    typeof mod['extractWatchedFacts'] === 'function' &&
    typeof mod['syncDocs'] === 'function' &&
    typeof mod['parseCliArgs'] === 'function'
  );
}

async function loadDocsSyncModule(): Promise<DocsSyncModule> {
  const mod: unknown = await import(pathToFileURL(DOCS_SYNC_PATH).href);
  if (!isDocsSyncModule(mod)) {
    throw new Error('scripts/docs-sync.mjs missing expected exports');
  }
  return mod;
}

function copyFixtureTree(targetRoot: string): void {
  const relPaths = [
    'apps/nullswarm/src/game/sim/snapshot.ts',
    'apps/nullswarm/src/game/sim/config.ts',
    'apps/nullswarm/cloudflare.config.ts',
    'packages/engine/src/protocol/types.ts',
    'packages/engine/src/sim/types.ts',
    'packages/engine/package.json',
    'packages/eslint-config-determinism/package.json',
    'README.md',
    'apps/nullswarm/README.md',
    'packages/engine/README.md',
  ];
  for (const rel of relPaths) {
    const src = join(REPO_ROOT, rel);
    const dst = join(targetRoot, rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, readFileSync(src, 'utf8'), 'utf8');
  }
}

describe('Deterministic docs:sync watched constants verifier (scripts/docs-sync.mjs)', () => {
  it('extracts deterministic watched constants directly from repo source files', async () => {
    expect(existsSync(DOCS_SYNC_PATH)).toBe(true);
    const mod = await loadDocsSyncModule();
    const facts = mod.extractWatchedFacts(REPO_ROOT);

    expect(facts.nullswarmSnapshotVersion).toBe(4);
    expect(facts.nullswarmSnapshotMagic).toBe('NSS4');
    expect(facts.nullswarmSimVersion).toBe('0.2.0');
    expect(facts.nullswarmTickHz).toBe(30);
    expect(facts.nullswarmDailyQuotaCap).toBe(80_000);
    expect(facts.engineMaxSnapshotBytes).toBe(4 * 1024 * 1024);
    expect(facts.budgetSnapshotBytes).toBe(262_144);
    expect(facts.enginePackageVersion).toBe('0.1.0');
    expect(facts.eslintDeterminismVersion).toBe('0.1.0');
  });

  it('detects drifted watched doc numbers in --check mode without mutating files, and rewrites idempotently in sync mode', async () => {
    const mod = await loadDocsSyncModule();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'ironstep-docs-sync-'));
    try {
      copyFixtureTree(tmpRoot);

      // Inject deliberate drift into copied docs
      const rootReadmePath = join(tmpRoot, 'README.md');
      const driftedRoot = readFileSync(rootReadmePath, 'utf8')
        .replace(/Snapshot v\d+ \(`NSS\d+`\)/, 'Snapshot v2 (`NSS2`)')
        .replace(/isolated `RoomDO`\/`QuotaDO` \(`[\d,]+`\/day cap\)/, 'isolated `RoomDO`/`QuotaDO` (`40,000`/day cap)')
        .replace(/NET_TUNING\.maxSnapshotBytes = \d+ MiB/, 'NET_TUNING.maxSnapshotBytes = 2 MiB');
      writeFileSync(rootReadmePath, driftedRoot, 'utf8');

      const engineReadmePath = join(tmpRoot, 'packages/engine/README.md');
      const driftedEngine = readFileSync(engineReadmePath, 'utf8').replace(
        /terribleturtles-ironstep-[0-9]+\.[0-9]+\.[0-9]+\.tgz/,
        'terribleturtles-ironstep-0.0.9.tgz',
      );
      writeFileSync(engineReadmePath, driftedEngine, 'utf8');

      const checkBefore = mod.syncDocs({ repoRoot: tmpRoot, check: true });
      expect(checkBefore.ok).toBe(false);
      expect(checkBefore.changedFiles).toEqual([]);
      expect(checkBefore.drifts.length).toBeGreaterThanOrEqual(4);
      // --check must never mutate disk
      expect(readFileSync(rootReadmePath, 'utf8')).toBe(driftedRoot);

      const synced = mod.syncDocs({ repoRoot: tmpRoot, check: false });
      expect(synced.ok).toBe(true);
      expect(synced.changedFiles).toContain('README.md');
      expect(synced.changedFiles).toContain('packages/engine/README.md');

      const updatedRoot = readFileSync(rootReadmePath, 'utf8');
      expect(updatedRoot).toContain('Snapshot v4 (`NSS4`)');
      expect(updatedRoot).toContain('isolated `RoomDO`/`QuotaDO` (`80,000`/day cap)');
      expect(updatedRoot).toContain('NET_TUNING.maxSnapshotBytes = 4 MiB');

      const updatedEngine = readFileSync(engineReadmePath, 'utf8');
      expect(updatedEngine).toContain('terribleturtles-ironstep-0.1.0.tgz');

      // Second --check must pass cleanly (idempotent)
      const checkAfter = mod.syncDocs({ repoRoot: tmpRoot, check: true });
      expect(checkAfter.ok).toBe(true);
      expect(checkAfter.drifts).toEqual([]);
      expect(checkAfter.changedFiles).toEqual([]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('fails loudly on missing watched doc anchors, malformed source constants, and unknown CLI flags', async () => {
    const mod = await loadDocsSyncModule();
    expect(mod.parseCliArgs([])).toEqual({ check: false });
    expect(mod.parseCliArgs(['--check'])).toEqual({ check: true });
    expect(() => mod.parseCliArgs(['--unknown'])).toThrow(/Unknown argument/);

    const tmpRoot = mkdtempSync(join(tmpdir(), 'ironstep-docs-sync-err-'));
    try {
      copyFixtureTree(tmpRoot);

      // Corrupt a watched source constant -> must fail loudly
      const snapPath = join(tmpRoot, 'apps/nullswarm/src/game/sim/snapshot.ts');
      const originalSnap = readFileSync(snapPath, 'utf8');
      writeFileSync(
        snapPath,
        originalSnap.replace(/export const SNAPSHOT_MAGIC = 0x[0-9a-fA-F]+/, 'export const SNAPSHOT_MAGIC = 0x00010203'),
        'utf8',
      );
      expect(() => mod.extractWatchedFacts(tmpRoot)).toThrow(/SNAPSHOT_MAGIC/);
      writeFileSync(snapPath, originalSnap, 'utf8');

      // Remove a watched doc line completely -> must fail loudly instead of silently passing
      const rootReadmePath = join(tmpRoot, 'README.md');
      writeFileSync(rootReadmePath, '# Stripped README\n', 'utf8');
      expect(() => mod.syncDocs({ repoRoot: tmpRoot, check: true })).toThrow(
        /matched 0 occurrences/,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('passes --check cleanly on the live repository and is wired into root package.json verify', async () => {
    const mod = await loadDocsSyncModule();
    const res = mod.syncDocs({ repoRoot: REPO_ROOT, check: true });
    expect(res.drifts).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.checkedFiles).toEqual([
      'README.md',
      'apps/nullswarm/README.md',
      'packages/engine/README.md',
    ]);

    const rawPkg: unknown = JSON.parse(
      readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
    );
    expect(isPlainRecord(rawPkg)).toBe(true);
    if (!isPlainRecord(rawPkg) || !isPlainRecord(rawPkg['scripts'])) return;

    expect(rawPkg['scripts']['docs:sync']).toBe('node scripts/docs-sync.mjs');
    expect(String(rawPkg['scripts']['verify'])).toContain('npm run docs:sync -- --check');
  });
});
