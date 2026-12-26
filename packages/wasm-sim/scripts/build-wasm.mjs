#!/usr/bin/env node
/**
 * Deterministic, privacy-safe release builder for @terribleturtles/ironstep-wasm-sim.
 *
 * Compiles the zero-crate Rust cdylib for `wasm32-unknown-unknown` with
 * `--remap-path-prefix` flags stripping local workspace, Cargo, Rustup, and
 * home directory paths, copies the release artifact to `dist/ironstep_wasm_sim.wasm`,
 * and fails closed if any personal path leaks into the binary.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WASM_PKG_ROOT = path.resolve(SCRIPT_DIR, '..');
export const REPO_ROOT = path.resolve(WASM_PKG_ROOT, '../..');
export const WASM_TARGET_FILE = path.join(
  WASM_PKG_ROOT,
  'target',
  'wasm32-unknown-unknown',
  'release',
  'ironstep_wasm_sim.wasm',
);
export const WASM_DIST_DIR = path.join(WASM_PKG_ROOT, 'dist');
export const WASM_DIST_FILE = path.join(WASM_DIST_DIR, 'ironstep_wasm_sim.wasm');

export function buildRemapRustflags(
  env = process.env,
  pkgRoot = WASM_PKG_ROOT,
  repoRoot = REPO_ROOT,
  userHome = homedir(),
) {
  const flags = [];
  const seen = new Set();

  const addRemap = (rawFrom, to) => {
    if (!rawFrom || rawFrom.trim().length === 0) return;
    const normalized = path.resolve(rawFrom);
    const variants = [normalized, normalized.replace(/\\/g, '/')];
    for (const from of variants) {
      const arg = `--remap-path-prefix=${from}=${to}`;
      if (!seen.has(arg)) {
        seen.add(arg);
        flags.push(arg);
      }
    }
  };

  addRemap(pkgRoot, '/ironstep/packages/wasm-sim');
  addRemap(repoRoot, '/ironstep');
  addRemap(env.CARGO_HOME || path.join(userHome, '.cargo'), '/cargo');
  addRemap(env.RUSTUP_HOME || path.join(userHome, '.rustup'), '/rustup');
  addRemap(userHome, '/home');

  const priorEncoded = env.CARGO_ENCODED_RUSTFLAGS;
  if (priorEncoded && priorEncoded.length > 0) {
    return `${priorEncoded}\x1f${flags.join('\x1f')}`;
  }
  const priorRaw = env.RUSTFLAGS;
  if (priorRaw && priorRaw.trim().length > 0) {
    const splitPrior = priorRaw.trim().split(/\s+/);
    return [...splitPrior, ...flags].join('\x1f');
  }
  return flags.join('\x1f');
}

export function scanWasmBytesForPathLeaks(wasmBytes, userHome = homedir()) {
  const latin1 = Buffer.from(wasmBytes).toString('latin1');
  const violations = [];
  const patterns = [
    { label: 'Windows user path', re: /[A-Za-z]:[\\/]+Users[\\/]+/i },
    { label: 'macOS /Users path', re: /\/Users\/(?!runner\b)[A-Za-z0-9._-]+\// },
    { label: 'Linux /home path', re: /\/home\/(?!runner\b)[A-Za-z0-9._-]+\// },
  ];
  for (const { label, re } of patterns) {
    if (re.test(latin1)) {
      violations.push(label);
    }
  }
  const homeBase = path.basename(userHome);
  if (
    homeBase.length >= 3 &&
    homeBase !== 'runner' &&
    homeBase !== 'root' &&
    homeBase !== 'home' &&
    (latin1.includes(`/${homeBase}/`) || latin1.includes(`\\${homeBase}\\`))
  ) {
    violations.push('local home directory segment');
  }
  return violations;
}

export function buildWasmArtifact() {
  const encodedFlags = buildRemapRustflags();
  const buildEnv = {
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: encodedFlags,
  };
  delete buildEnv.RUSTFLAGS;

  const result = spawnSync(
    'cargo',
    ['build', '--release', '--target', 'wasm32-unknown-unknown'],
    {
      cwd: WASM_PKG_ROOT,
      env: buildEnv,
      stdio: 'inherit',
    },
  );
  if (result.error) {
    throw new Error(
      `Failed to invoke cargo (${result.error.message}). Install Rust 1.101.0 + wasm32-unknown-unknown target to build @terribleturtles/ironstep-wasm-sim.`,
    );
  }
  if (result.status !== 0) {
    throw new Error(`cargo build failed with exit code ${String(result.status)}`);
  }
  if (!existsSync(WASM_TARGET_FILE)) {
    throw new Error(`Expected release WASM artifact at ${WASM_TARGET_FILE}`);
  }

  const wasmBytes = readFileSync(WASM_TARGET_FILE);
  const leakViolations = scanWasmBytesForPathLeaks(wasmBytes);
  if (leakViolations.length > 0) {
    throw new Error(
      `Privacy path-leak check failed on ${WASM_TARGET_FILE}: ${leakViolations.join(', ')}`,
    );
  }

  mkdirSync(WASM_DIST_DIR, { recursive: true });
  copyFileSync(WASM_TARGET_FILE, WASM_DIST_FILE);
  const sha256 = createHash('sha256').update(wasmBytes).digest('hex');

  return {
    outputPath: WASM_DIST_FILE,
    byteLength: wasmBytes.byteLength,
    sha256,
  };
}

const IS_MAIN =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_MAIN) {
  const built = buildWasmArtifact();
  console.log(
    `[wasm-sim] Built ${path.relative(REPO_ROOT, built.outputPath)} (${built.byteLength} bytes, sha256=${built.sha256})`,
  );
}
