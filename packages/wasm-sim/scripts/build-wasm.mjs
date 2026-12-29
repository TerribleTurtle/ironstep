#!/usr/bin/env node
/**
 * Deterministic, privacy-safe release builder for @terribleturtles/ironstep-wasm-sim.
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

export { scanWasmBytesForPathLeaks };

export function buildRemapRustflags(
  env = process.env,
  pkgRoot = WASM_PKG_ROOT,
  repoRoot = REPO_ROOT,
  userHome = homedir(),
) {
  return buildCrateRemapRustflags({
    env,
    crateDir: pkgRoot,
    crateVirtualPath: '/ironstep/packages/wasm-sim',
    repoRoot,
    userHome,
  });
}

export function buildWasmArtifact() {
  return buildWasmCrate({
    crateDir: WASM_PKG_ROOT,
    targetWasmName: 'ironstep_wasm_sim.wasm',
    outputPath: WASM_DIST_FILE,
    crateVirtualPath: '/ironstep/packages/wasm-sim',
    logPrefix: 'wasm-sim',
    repoRoot: REPO_ROOT,
  });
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
