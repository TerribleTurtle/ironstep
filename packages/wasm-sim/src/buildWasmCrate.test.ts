import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const BUILD_WASM_CRATE_PATH = join(REPO_ROOT, 'scripts', 'build-wasm-crate.mjs');

interface RemapOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly crateDir: string;
  readonly crateVirtualPath: string;
  readonly repoRoot: string;
  readonly userHome?: string;
}

interface BuildWasmCrateModule {
  readonly buildRemapRustflags: (options: RemapOptions) => string;
  readonly scanWasmBytesForPathLeaks: (
    wasmBytes: Uint8Array,
    userHome?: string,
  ) => readonly string[];
  readonly buildWasmCrate: (options: Record<string, unknown>) => unknown;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isBuildWasmCrateModule(mod: unknown): mod is BuildWasmCrateModule {
  return (
    isPlainRecord(mod) &&
    typeof mod['buildRemapRustflags'] === 'function' &&
    typeof mod['scanWasmBytesForPathLeaks'] === 'function' &&
    typeof mod['buildWasmCrate'] === 'function'
  );
}

async function loadBuildWasmCrateModule(): Promise<BuildWasmCrateModule> {
  const mod: unknown = await import(pathToFileURL(BUILD_WASM_CRATE_PATH).href);
  if (!isBuildWasmCrateModule(mod)) {
    throw new Error('scripts/build-wasm-crate.mjs missing expected exports');
  }
  return mod;
}

describe('scripts/build-wasm-crate.mjs', () => {
  it('buildRemapRustflags emits deduplicated native and forward-slash remaps and preserves prior flags', async () => {
    const { buildRemapRustflags } = await loadBuildWasmCrateModule();
    const crateDir = join(REPO_ROOT, 'packages', 'wasm-sim');
    const userHome = join(REPO_ROOT, 'fake-home');

    const encoded = buildRemapRustflags({
      env: {
        CARGO_HOME: join(userHome, 'custom-cargo'),
        RUSTUP_HOME: join(userHome, 'custom-rustup'),
        RUSTFLAGS: '-C target-feature=+simd128 -C opt-level=3',
      },
      crateDir,
      crateVirtualPath: '/ironstep/packages/wasm-sim',
      repoRoot: REPO_ROOT,
      userHome,
    });

    const parts = encoded.split('\x1f');
    expect(parts[0]).toBe('-C');
    expect(parts[1]).toBe('target-feature=+simd128');
    expect(parts[2]).toBe('-C');
    expect(parts[3]).toBe('opt-level=3');

    const remapArgs = parts.slice(4);
    expect(new Set(remapArgs).size).toBe(remapArgs.length);
    expect(remapArgs).toContain(
      `--remap-path-prefix=${resolve(crateDir).replace(/\\/g, '/')}=/ironstep/packages/wasm-sim`,
    );
    expect(remapArgs).toContain(
      `--remap-path-prefix=${resolve(REPO_ROOT).replace(/\\/g, '/')}=/ironstep`,
    );
    expect(remapArgs).toContain(
      `--remap-path-prefix=${resolve(userHome, 'custom-cargo').replace(/\\/g, '/')}=/cargo`,
    );
    expect(remapArgs).toContain(
      `--remap-path-prefix=${resolve(userHome, 'custom-rustup').replace(/\\/g, '/')}=/rustup`,
    );
    expect(remapArgs).toContain(
      `--remap-path-prefix=${resolve(userHome).replace(/\\/g, '/')}=/home`,
    );

    const withPriorEncoded = buildRemapRustflags({
      env: {
        CARGO_ENCODED_RUSTFLAGS: '-C\x1fdebuginfo=0',
        RUSTFLAGS: '--ignored-when-encoded-is-set',
      },
      crateDir,
      crateVirtualPath: '/ironstep/packages/wasm-sim',
      repoRoot: REPO_ROOT,
      userHome,
    });
    const encodedParts = withPriorEncoded.split('\x1f');
    expect(encodedParts[0]).toBe('-C');
    expect(encodedParts[1]).toBe('debuginfo=0');
    expect(encodedParts).not.toContain('--ignored-when-encoded-is-set');
  });

  it('scanWasmBytesForPathLeaks flags Windows/macOS/Linux personal paths and local home segments while allowing virtual/runner paths', async () => {
    const { scanWasmBytesForPathLeaks } = await loadBuildWasmCrateModule();

    const cleanBytes = new TextEncoder().encode(
      '/ironstep/packages/wasm-sim/src/lib.rs /cargo/registry /rustup/toolchains /Users/runner/work /home/runner/work',
    );
    expect(scanWasmBytesForPathLeaks(cleanBytes, ['', 'home', 'alice'].join('/'))).toEqual([]);

    const winHome = ['C:', 'Users', 'alice'].join('\\');
    const winLeak = new TextEncoder().encode([winHome, 'dev', 'repo', 'lib.rs'].join('\\'));
    expect(scanWasmBytesForPathLeaks(winLeak, winHome)).toContain('Windows user path');
    expect(scanWasmBytesForPathLeaks(winLeak, winHome)).toContain(
      'local home directory segment',
    );

    const macHome = ['', 'Users', 'bob'].join('/');
    const macLeak = new TextEncoder().encode([macHome, 'src', 'lib.rs'].join('/'));
    expect(scanWasmBytesForPathLeaks(macLeak, macHome)).toContain('macOS /Users path');
    expect(scanWasmBytesForPathLeaks(macLeak, macHome)).toContain(
      'local home directory segment',
    );

    const linuxHome = ['', 'home', 'charlie'].join('/');
    const linuxLeak = new TextEncoder().encode([linuxHome, 'work', 'lib.rs'].join('/'));
    expect(scanWasmBytesForPathLeaks(linuxLeak, linuxHome)).toContain('Linux /home path');

    const customHomeSegmentLeak = new TextEncoder().encode('/opt/devperson/build/lib.rs');
    expect(scanWasmBytesForPathLeaks(customHomeSegmentLeak, '/srv/devperson')).toEqual([
      'local home directory segment',
    ]);
  });
});
