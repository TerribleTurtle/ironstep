#!/usr/bin/env node
/**
 * Deterministic, privacy-safe release builder for tidebreak-wasm-sim.
 */

import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  buildRemapRustflags as buildCrateRemapRustflags,
  buildWasmCrate,
  scanWasmBytesForPathLeaks,
} from '../../../scripts/build-wasm-crate.mjs';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUST_ROOT = path.join(APP_ROOT, 'rust');
const REPO_ROOT = path.resolve(APP_ROOT, '../..');
const WASM_PUBLIC_FILE = path.join(APP_ROOT, 'public', 'tidebreak_sim.wasm');

export { scanWasmBytesForPathLeaks };

export function buildRemapRustflags(env = process.env, userHome = homedir()) {
  return buildCrateRemapRustflags({
    env,
    crateDir: RUST_ROOT,
    crateVirtualPath: '/ironstep/apps/tidebreak/rust',
    repoRoot: REPO_ROOT,
    userHome,
  });
}

export function buildWasmArtifact() {
  return buildWasmCrate({
    crateDir: RUST_ROOT,
    targetWasmName: 'tidebreak_wasm_sim.wasm',
    outputPath: WASM_PUBLIC_FILE,
    crateVirtualPath: '/ironstep/apps/tidebreak/rust',
    logPrefix: 'tidebreak',
    repoRoot: REPO_ROOT,
  });
}

const IS_MAIN =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_MAIN) {
  const built = buildWasmArtifact();
  console.log(
    `[tidebreak] Built ${path.relative(REPO_ROOT, built.outputPath)} (${built.byteLength} bytes, sha256=${built.sha256})`,
  );
}
