#!/usr/bin/env node
/**
 * Shared deterministic, privacy-safe release builder for zero-crate Rust WASM targets.
 *
 * Compiles a cdylib crate for `wasm32-unknown-unknown` with `--remap-path-prefix`
 * flags stripping local crate, repo root, Cargo, Rustup, and home directory paths,
 * scans the compiled `.wasm` bytes to fail closed on any path leak, and copies the
 * verified binary to its output path.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

export function buildRemapRustflags({
  env = process.env,
  crateDir,
  crateVirtualPath,
  repoRoot,
  userHome = homedir(),
}) {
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

  addRemap(crateDir, crateVirtualPath);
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

export function buildWasmCrate({
  crateDir,
  targetWasmName,
  outputPath,
  crateVirtualPath,
  logPrefix,
  repoRoot,
}) {
  const targetWasmFile = path.join(
    crateDir,
    'target',
    'wasm32-unknown-unknown',
    'release',
    targetWasmName,
  );
  const encodedFlags = buildRemapRustflags({
    env: process.env,
    crateDir,
    crateVirtualPath,
    repoRoot,
  });
  const buildEnv = {
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: encodedFlags,
  };
  delete buildEnv.RUSTFLAGS;

  const result = spawnSync(
    'cargo',
    ['build', '--release', '--target', 'wasm32-unknown-unknown'],
    {
      cwd: crateDir,
      env: buildEnv,
      stdio: 'inherit',
    },
  );
  if (result.error) {
    throw new Error(
      `[${logPrefix}] Failed to invoke cargo (${result.error.message}). Install Rust 1.101.0 + wasm32-unknown-unknown target.`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `[${logPrefix}] cargo build failed with exit code ${String(result.status)}`,
    );
  }
  if (!existsSync(targetWasmFile)) {
    throw new Error(`[${logPrefix}] Expected release WASM artifact at ${targetWasmFile}`);
  }

  const wasmBytes = readFileSync(targetWasmFile);
  const leakViolations = scanWasmBytesForPathLeaks(wasmBytes);
  if (leakViolations.length > 0) {
    throw new Error(
      `[${logPrefix}] Privacy path-leak check failed on ${targetWasmFile}: ${leakViolations.join(', ')}`,
    );
  }

  mkdirSync(path.dirname(outputPath), { recursive: true });
  copyFileSync(targetWasmFile, outputPath);
  const sha256 = createHash('sha256').update(wasmBytes).digest('hex');

  return {
    outputPath,
    byteLength: wasmBytes.byteLength,
    sha256,
  };
}
