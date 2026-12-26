#!/usr/bin/env node
/**
 * Zero-dependency deterministic documentation verifier & sync script.
 *
 * Checks only a small watched set of deterministic source constants and
 * versions (never wall-clock benchmark timings) across workspace READMEs.
 *
 * Usage:
 *   node scripts/docs-sync.mjs          # sync watched doc values in place
 *   node scripts/docs-sync.mjs --check  # fail with exit 1 if any watched doc drifted
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

function parseIntUnderscore(raw, label) {
  const cleaned = raw.replace(/_/g, '').trim();
  if (!/^\d+$/.test(cleaned)) {
    throw new Error(`[docs-sync] Invalid integer literal for ${label}: "${raw}"`);
  }
  const value = Number.parseInt(cleaned, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`[docs-sync] Out-of-range integer for ${label}: "${raw}"`);
  }
  return value;
}

function parseByteExpression(raw, label) {
  const parts = raw
    .trim()
    .split('*')
    .map((part) => part.trim());
  if (parts.length === 0 || parts.some((p) => !/^[0-9_]+$/.test(p))) {
    throw new Error(`[docs-sync] Unsupported byte expression for ${label}: "${raw}"`);
  }
  let product = 1;
  for (const part of parts) {
    product *= parseIntUnderscore(part, label);
    if (!Number.isSafeInteger(product)) {
      throw new Error(`[docs-sync] Integer overflow for ${label}: "${raw}"`);
    }
  }
  return product;
}

function decodeMagicU32LittleEndian(hexDigits, label) {
  const u32 = Number.parseInt(hexDigits, 16) >>> 0;
  const bytes = [
    u32 & 0xff,
    (u32 >>> 8) & 0xff,
    (u32 >>> 16) & 0xff,
    (u32 >>> 24) & 0xff,
  ];
  let out = '';
  for (const b of bytes) {
    const isAlnum =
      (b >= 0x30 && b <= 0x39) ||
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a);
    if (!isAlnum) {
      throw new Error(
        `[docs-sync] ${label} (0x${hexDigits}) is not 4 ASCII alphanumeric bytes`,
      );
    }
    out += String.fromCharCode(b);
  }
  return out;
}

function requireMatch(source, re, label) {
  const match = re.exec(source);
  const group = match?.[1];
  if (group === undefined) {
    throw new Error(`[docs-sync] Could not extract ${label}`);
  }
  return group;
}

function readPackageVersion(repoRoot, relPath) {
  const raw = JSON.parse(readFileSync(path.join(repoRoot, relPath), 'utf8'));
  const version =
    typeof raw === 'object' && raw !== null && typeof raw.version === 'string'
      ? raw.version
      : null;
  if (version === null || !SEMVER_RE.test(version)) {
    throw new Error(`[docs-sync] Invalid package version in ${relPath}`);
  }
  return version;
}

function formatCommaInt(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function extractWatchedFacts(repoRoot = DEFAULT_REPO_ROOT) {
  const snapshotSrc = readFileSync(
    path.join(repoRoot, 'apps', 'nullswarm', 'src', 'game', 'sim', 'snapshot.ts'),
    'utf8',
  );
  const nullswarmSnapshotVersion = parseIntUnderscore(
    requireMatch(
      snapshotSrc,
      /export const SNAPSHOT_FORMAT_VERSION\s*=\s*([0-9_]+)/,
      'SNAPSHOT_FORMAT_VERSION',
    ),
    'SNAPSHOT_FORMAT_VERSION',
  );
  const nullswarmSnapshotMagic = decodeMagicU32LittleEndian(
    requireMatch(
      snapshotSrc,
      /export const SNAPSHOT_MAGIC\s*=\s*0x([0-9a-fA-F]{8})/,
      'SNAPSHOT_MAGIC',
    ),
    'SNAPSHOT_MAGIC',
  );

  const configSrc = readFileSync(
    path.join(repoRoot, 'apps', 'nullswarm', 'src', 'game', 'sim', 'config.ts'),
    'utf8',
  );
  const nullswarmSimVersion = requireMatch(
    configSrc,
    /export const SIM_VERSION\s*=\s*'([^']+)'/,
    'SIM_VERSION',
  );
  if (!SEMVER_RE.test(nullswarmSimVersion)) {
    throw new Error(`[docs-sync] Invalid SIM_VERSION: "${nullswarmSimVersion}"`);
  }
  const nullswarmTickHz = parseIntUnderscore(
    requireMatch(
      configSrc,
      /export const SIM_TICK_HZ\s*=\s*([0-9_]+)/,
      'SIM_TICK_HZ',
    ),
    'SIM_TICK_HZ',
  );

  const cfConfigSrc = readFileSync(
    path.join(repoRoot, 'apps', 'nullswarm', 'cloudflare.config.ts'),
    'utf8',
  );
  const nullswarmDailyQuotaCap = parseIntUnderscore(
    requireMatch(
      cfConfigSrc,
      /DAILY_BILLED_REQUEST_CAP:\s*bindings\.json<number>\(\s*([0-9_]+)\s*\)/,
      'DAILY_BILLED_REQUEST_CAP',
    ),
    'DAILY_BILLED_REQUEST_CAP',
  );

  const protocolTypesSrc = readFileSync(
    path.join(repoRoot, 'packages', 'engine', 'src', 'protocol', 'types.ts'),
    'utf8',
  );
  const engineMaxSnapshotBytes = parseByteExpression(
    requireMatch(
      protocolTypesSrc,
      /maxSnapshotBytes:\s*([^,\n]+)/,
      'NET_TUNING.maxSnapshotBytes',
    ),
    'NET_TUNING.maxSnapshotBytes',
  );

  const simTypesSrc = readFileSync(
    path.join(repoRoot, 'packages', 'engine', 'src', 'sim', 'types.ts'),
    'utf8',
  );
  const budgetSnapshotBytes = parseIntUnderscore(
    requireMatch(
      simTypesSrc,
      /export const DEFAULT_BUDGET_SNAPSHOT_BYTES\s*=\s*([0-9_]+)/,
      'DEFAULT_BUDGET_SNAPSHOT_BYTES',
    ),
    'DEFAULT_BUDGET_SNAPSHOT_BYTES',
  );

  const enginePackageVersion = readPackageVersion(
    repoRoot,
    path.join('packages', 'engine', 'package.json'),
  );
  const eslintDeterminismVersion = readPackageVersion(
    repoRoot,
    path.join('packages', 'eslint-config-determinism', 'package.json'),
  );

  return Object.freeze({
    nullswarmSnapshotVersion,
    nullswarmSnapshotMagic,
    nullswarmSimVersion,
    nullswarmTickHz,
    nullswarmDailyQuotaCap,
    engineMaxSnapshotBytes,
    budgetSnapshotBytes,
    enginePackageVersion,
    eslintDeterminismVersion,
  });
}

function buildWatchedDocSpecs(facts) {
  if (facts.nullswarmDailyQuotaCap % 1000 !== 0) {
    throw new Error(
      `[docs-sync] DAILY_BILLED_REQUEST_CAP (${facts.nullswarmDailyQuotaCap}) must be a multiple of 1,000`,
    );
  }
  if (facts.engineMaxSnapshotBytes % (1024 * 1024) !== 0) {
    throw new Error(
      `[docs-sync] NET_TUNING.maxSnapshotBytes (${facts.engineMaxSnapshotBytes}) must be a whole MiB multiple`,
    );
  }
  if (facts.budgetSnapshotBytes % 1024 !== 0) {
    throw new Error(
      `[docs-sync] DEFAULT_BUDGET_SNAPSHOT_BYTES (${facts.budgetSnapshotBytes}) must be a whole KiB multiple`,
    );
  }

  const capK = facts.nullswarmDailyQuotaCap / 1000;
  const capComma = formatCommaInt(facts.nullswarmDailyQuotaCap);
  const maxSnapshotMiB = facts.engineMaxSnapshotBytes / (1024 * 1024);
  const budgetSnapshotKiB = facts.budgetSnapshotBytes / 1024;

  return [
    {
      file: 'README.md',
      rules: [
        {
          id: 'readme.nullswarm.tree.quota',
          pattern: /QuotaDO \(\d+k\/day, rate limits/g,
          expected: `QuotaDO (${capK}k/day, rate limits`,
        },
        {
          id: 'readme.preset.budget-snapshot',
          pattern: /default `RuntimeBudgetAdvisor` warning `\d+ KiB`/g,
          expected: `default \`RuntimeBudgetAdvisor\` warning \`${budgetSnapshotKiB} KiB\``,
        },
        {
          id: 'readme.preset.max-snapshot',
          pattern: /protocol hard cap `NET_TUNING\.maxSnapshotBytes = \d+ MiB`/g,
          expected: `protocol hard cap \`NET_TUNING.maxSnapshotBytes = ${maxSnapshotMiB} MiB\``,
        },
        {
          id: 'readme.nullswarm.showcase.tick-hz',
          pattern: /live at \*\*https:\/\/nullswarm\.terribleturtles\.dev\*\*\): `\d+ Hz`/g,
          expected: `live at **https://nullswarm.terribleturtles.dev**): \`${facts.nullswarmTickHz} Hz\``,
        },
        {
          id: 'readme.nullswarm.showcase.snapshot',
          pattern: /Snapshot v\d+ \(`NSS\d+`\)/g,
          expected: `Snapshot v${facts.nullswarmSnapshotVersion} (\`${facts.nullswarmSnapshotMagic}\`)`,
        },
        {
          id: 'readme.nullswarm.showcase.quota',
          pattern: /isolated `RoomDO`\/`QuotaDO` \(`[\d,]+`\/day cap\)/g,
          expected: `isolated \`RoomDO\`/\`QuotaDO\` (\`${capComma}\`/day cap)`,
        },
      ],
    },
    {
      file: 'apps/nullswarm/README.md',
      rules: [
        {
          id: 'nullswarm-readme.verify.quota-tests',
          pattern: /QuotaDO \(\d+k\) tests/g,
          expected: `QuotaDO (${capK}k) tests`,
        },
        {
          id: 'nullswarm-readme.verify.quota-dry-run',
          pattern: /verifying bindings & \d+k cap/g,
          expected: `verifying bindings & ${capK}k cap`,
        },
        {
          id: 'nullswarm-readme.tree.quota',
          pattern: /RoomDO & QuotaDO \([\d,]+\/day\)/g,
          expected: `RoomDO & QuotaDO (${capComma}/day)`,
        },
        {
          id: 'nullswarm-readme.tree.sim',
          pattern:
            /Pure \d+ Hz Q10 NullSwarmSim \(sim v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?; /g,
          expected: `Pure ${facts.nullswarmTickHz} Hz Q10 NullSwarmSim (sim v${facts.nullswarmSimVersion}; `,
        },
        {
          id: 'nullswarm-readme.tree.snapshot',
          pattern: /Snapshot v\d+ \(NSS\d+, serializeInto\/deserializeInPlace\)/g,
          expected: `Snapshot v${facts.nullswarmSnapshotVersion} (${facts.nullswarmSnapshotMagic}, serializeInto/deserializeInPlace)`,
        },
        {
          id: 'nullswarm-readme.guarantees.snapshot',
          pattern: /and Snapshot v\d+ \(`NSS\d+`\)\./g,
          expected: `and Snapshot v${facts.nullswarmSnapshotVersion} (\`${facts.nullswarmSnapshotMagic}\`).`,
        },
        {
          id: 'nullswarm-readme.guarantees.quota',
          pattern: /caps daily billed requests at `[\d,]+`\/day/g,
          expected: `caps daily billed requests at \`${capComma}\`/day`,
        },
        {
          id: 'nullswarm-readme.roadmap.live-quota',
          pattern: /\(`[\d,]+`\/day `QuotaDO` cap,/g,
          expected: `(\`${capComma}\`/day \`QuotaDO\` cap,`,
        },
      ],
    },
    {
      file: 'packages/engine/README.md',
      rules: [
        {
          id: 'engine-readme.install.engine-tgz',
          pattern:
            /npm install \.\/terribleturtles-ironstep-[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?\.tgz/g,
          expected: `npm install ./terribleturtles-ironstep-${facts.enginePackageVersion}.tgz`,
        },
        {
          id: 'engine-readme.install.eslint-tgz',
          pattern:
            /npm install -D \.\/terribleturtles-eslint-config-determinism-[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?\.tgz/g,
          expected: `npm install -D ./terribleturtles-eslint-config-determinism-${facts.eslintDeterminismVersion}.tgz`,
        },
      ],
    },
  ];
}

export function syncDocs({ repoRoot = DEFAULT_REPO_ROOT, check = false } = {}) {
  const facts = extractWatchedFacts(repoRoot);
  const specs = buildWatchedDocSpecs(facts);
  const checkedFiles = [];
  const changedFiles = [];
  const drifts = [];
  let checkedRules = 0;

  for (const spec of specs) {
    checkedFiles.push(spec.file);
    const fullPath = path.join(repoRoot, spec.file);
    const original = readFileSync(fullPath, 'utf8');
    let next = original;

    for (const rule of spec.rules) {
      checkedRules += 1;
      let matchCount = 0;
      next = next.replace(rule.pattern, (matched) => {
        matchCount += 1;
        if (matched !== rule.expected) {
          drifts.push({
            file: spec.file,
            ruleId: rule.id,
            actual: matched,
            expected: rule.expected,
          });
        }
        return rule.expected;
      });
      if (matchCount === 0) {
        throw new Error(
          `[docs-sync] Rule "${rule.id}" in ${spec.file} matched 0 occurrences`,
        );
      }
    }

    if (next !== original && !check) {
      writeFileSync(fullPath, next, 'utf8');
      changedFiles.push(spec.file);
    }
  }

  return {
    ok: check ? drifts.length === 0 : true,
    checkedFiles,
    checkedRules,
    changedFiles,
    drifts,
    facts,
  };
}

export function parseCliArgs(argv) {
  let check = false;
  for (const arg of argv) {
    if (arg === '--check') {
      check = true;
    } else {
      throw new Error(
        `[docs-sync] Unknown argument "${arg}". Supported flags: --check`,
      );
    }
  }
  return { check };
}

function runCli() {
  const { check } = parseCliArgs(process.argv.slice(2));
  const result = syncDocs({ repoRoot: DEFAULT_REPO_ROOT, check });

  if (check) {
    if (!result.ok) {
      console.error(
        `[docs-sync] Detected ${result.drifts.length} watched doc drift(s):`,
      );
      for (const drift of result.drifts) {
        console.error(
          `  - ${drift.file} [${drift.ruleId}]: "${drift.actual}" -> "${drift.expected}"`,
        );
      }
      console.error('Run "npm run docs:sync" to update watched documentation.');
      process.exit(1);
    }
    console.log(
      `[docs-sync] OK (${result.checkedFiles.length} files, ${result.checkedRules} watched checks)`,
    );
    return;
  }

  if (result.changedFiles.length === 0) {
    console.log(
      `[docs-sync] Already in sync (${result.checkedFiles.length} files, ${result.checkedRules} watched checks)`,
    );
    return;
  }
  console.log(
    `[docs-sync] Synced ${result.changedFiles.length} file(s): ${result.changedFiles.join(', ')}`,
  );
}

const IS_MAIN =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_MAIN) {
  runCli();
}
