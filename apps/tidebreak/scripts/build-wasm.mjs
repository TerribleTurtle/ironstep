#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUST_ROOT = path.join(APP_ROOT, 'rust');
const REPO_ROOT = path.resolve(APP_ROOT, '../..');
const WASM_TARGET = path.join(RUST_ROOT, 'target', 'wasm32-unknown-unknown', 'release', 'tidebreak_wasm_sim.wasm');
const WASM_PUBLIC = path.join(APP_ROOT, 'public', 'tidebreak_sim.wasm');

export function buildRemapRustflags(env = process.env, userHome = homedir()) {
  const flags = [];
  const seen = new Set();
  const add = (raw, to) => {
    if (!raw || raw.trim().length === 0) return;
    const norm = path.resolve(raw);
    for (const from of [norm, norm.replace(/\\/g, '/')]) {
      const arg = `--remap-path-prefix=${from}=${to}`;
      if (!seen.has(arg)) { seen.add(arg); flags.push(arg); }
    }
  };
  add(RUST_ROOT, '/ironstep/apps/tidebreak/rust');
  add(REPO_ROOT, '/ironstep');
  add(env.CARGO_HOME || path.join(userHome, '.cargo'), '/cargo');
  add(env.RUSTUP_HOME || path.join(userHome, '.rustup'), '/rustup');
  add(userHome, '/home');
  if (env.CARGO_ENCODED_RUSTFLAGS) return `${env.CARGO_ENCODED_RUSTFLAGS}\x1f${flags.join('\x1f')}`;
  if (env.RUSTFLAGS?.trim()) return [...env.RUSTFLAGS.trim().split(/\s+/), ...flags].join('\x1f');
  return flags.join('\x1f');
}

export function scanWasmBytesForPathLeaks(wasmBytes, userHome = homedir()) {
  const latin1 = Buffer.from(wasmBytes).toString('latin1');
  const hits = [];
  if (/[A-Za-z]:[\\/]+Users[\\/]+/i.test(latin1)) hits.push('Windows user path');
  if (/\/Users\/(?!runner\b)[A-Za-z0-9._-]+\//.test(latin1)) hits.push('macOS /Users path');
  if (/\/home\/(?!runner\b)[A-Za-z0-9._-]+\//.test(latin1)) hits.push('Linux /home path');
  const base = path.basename(userHome);
  if (base.length >= 3 && !['runner', 'root', 'home'].includes(base) && (latin1.includes(`/${base}/`) || latin1.includes(`\\${base}\\`))) {
    hits.push('local home segment');
  }
  return hits;
}

export function buildWasmArtifact() {
  const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: buildRemapRustflags() };
  delete env.RUSTFLAGS;
  const r = spawnSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown'], { cwd: RUST_ROOT, env, stdio: 'inherit' });
  if (r.error) throw new Error(`Failed to invoke cargo: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`cargo build failed (${String(r.status)})`);
  if (!existsSync(WASM_TARGET)) throw new Error(`Missing ${WASM_TARGET}`);
  const bytes = readFileSync(WASM_TARGET);
  const leaks = scanWasmBytesForPathLeaks(bytes);
  if (leaks.length > 0) throw new Error(`Privacy path-leak check failed: ${leaks.join(', ')}`);
  mkdirSync(path.dirname(WASM_PUBLIC), { recursive: true });
  copyFileSync(WASM_TARGET, WASM_PUBLIC);
  return { outputPath: WASM_PUBLIC, byteLength: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const built = buildWasmArtifact();
  console.log(`[tidebreak] Built ${path.relative(REPO_ROOT, built.outputPath)} (${built.byteLength} B, sha256=${built.sha256})`);
}
