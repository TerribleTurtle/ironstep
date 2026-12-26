import type { PackedFrameMeta, SimModule, StateDigest } from '@terribleturtles/ironstep/sim';
import {
  ARENA_CMD_FINISH,
  ARENA_MATCH_ACTIVE,
  ARENA_MATCH_COMPLETE,
  ARENA_SIM_VERSION,
} from '../../engine/benchmarks/chaosHarness.ts';
import type {
  ArenaCmd,
  ArenaConfig,
  ArenaMatchStatus,
} from '../../engine/benchmarks/chaosHarness.ts';

export const EXPECTED_WASM_ABI_VERSION = 1 as const;
const CMD_STRIDE_I32 = 4 as const;
const DIGEST_WORDS = 6 as const;
const SNAPSHOT_HEADER_BYTES = 48 as const;

export interface WasmArenaExports {
  readonly memory: WebAssembly.Memory;
  readonly arena_abi_version: () => number;
  readonly arena_create: () => number;
  readonly arena_destroy: (handle: number) => number;
  readonly arena_init: (
    handle: number,
    seed: number,
    tickHz: number,
    playerCount: number,
    entityCount: number,
    gridWidth: number,
    gridHeight: number,
    enableSpatial: number,
  ) => number;
  readonly arena_seed_obstacles: (handle: number, obstaclePercent: number) => number;
  readonly arena_set_branch_id: (handle: number, branchId: number) => number;
  readonly arena_get_tick: (handle: number) => number;
  readonly arena_max_snapshot_bytes: (handle: number) => number;
  readonly arena_cmd_buf_ptr: (handle: number, minCommands: number) => number;
  readonly arena_step: (handle: number, tick: number, cmdCount: number) => number;
  readonly arena_hash: (handle: number) => number;
  readonly arena_snap_buf_ptr: (handle: number, minBytes: number) => number;
  readonly arena_serialize: (handle: number) => number;
  readonly arena_deserialize: (handle: number, byteLen: number) => number;
}

type ExportFn = (...args: number[]) => number;

function requireExportFn(exportsObj: WebAssembly.Exports, name: string): ExportFn {
  const val = exportsObj[name];
  if (typeof val !== 'function') {
    throw new Error(`WASM module missing required function export "${name}"`);
  }
  return (...args: number[]): number => {
    const raw: unknown = val(...args);
    if (typeof raw !== 'number') {
      throw new Error(`WASM export "${name}" returned non-number value`);
    }
    return raw;
  };
}

export function assertWasmArenaExports(exportsObj: WebAssembly.Exports): WasmArenaExports {
  const memory = exportsObj['memory'];
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error('WASM module missing required WebAssembly.Memory export "memory"');
  }

  const arena_abi_version = requireExportFn(exportsObj, 'arena_abi_version');
  const arena_create = requireExportFn(exportsObj, 'arena_create');
  const arena_destroy = requireExportFn(exportsObj, 'arena_destroy');
  const arena_init = requireExportFn(exportsObj, 'arena_init');
  const arena_seed_obstacles = requireExportFn(exportsObj, 'arena_seed_obstacles');
  const arena_set_branch_id = requireExportFn(exportsObj, 'arena_set_branch_id');
  const arena_get_tick = requireExportFn(exportsObj, 'arena_get_tick');
  const arena_max_snapshot_bytes = requireExportFn(exportsObj, 'arena_max_snapshot_bytes');
  const arena_cmd_buf_ptr = requireExportFn(exportsObj, 'arena_cmd_buf_ptr');
  const arena_step = requireExportFn(exportsObj, 'arena_step');
  const arena_hash = requireExportFn(exportsObj, 'arena_hash');
  const arena_snap_buf_ptr = requireExportFn(exportsObj, 'arena_snap_buf_ptr');
  const arena_serialize = requireExportFn(exportsObj, 'arena_serialize');
  const arena_deserialize = requireExportFn(exportsObj, 'arena_deserialize');

  const abiVersion = arena_abi_version() >>> 0;
  if (abiVersion !== EXPECTED_WASM_ABI_VERSION) {
    throw new Error(
      `Unsupported WASM arena ABI version ${abiVersion} (expected ${EXPECTED_WASM_ABI_VERSION})`,
    );
  }

  return {
    memory,
    arena_abi_version: () => arena_abi_version(),
    arena_create: () => arena_create(),
    arena_destroy: (handle) => arena_destroy(handle),
    arena_init: (h, seed, hz, pc, ec, gw, gh, sp) =>
      arena_init(h, seed, hz, pc, ec, gw, gh, sp),
    arena_seed_obstacles: (h, pct) => arena_seed_obstacles(h, pct),
    arena_set_branch_id: (h, bid) => arena_set_branch_id(h, bid),
    arena_get_tick: (h) => arena_get_tick(h),
    arena_max_snapshot_bytes: (h) => arena_max_snapshot_bytes(h),
    arena_cmd_buf_ptr: (h, minCmds) => arena_cmd_buf_ptr(h, minCmds),
    arena_step: (h, tick, count) => arena_step(h, tick, count),
    arena_hash: (h) => arena_hash(h),
    arena_snap_buf_ptr: (h, minBytes) => arena_snap_buf_ptr(h, minBytes),
    arena_serialize: (h) => arena_serialize(h),
    arena_deserialize: (h, byteLen) => arena_deserialize(h, byteLen),
  };
}

function assertMemoryRange(
  memory: WebAssembly.Memory,
  byteOffset: number,
  byteLength: number,
): ArrayBuffer {
  const buf = memory.buffer;
  if (
    !Number.isInteger(byteOffset) ||
    !Number.isInteger(byteLength) ||
    byteOffset < 0 ||
    byteLength < 0 ||
    byteOffset + byteLength > buf.byteLength
  ) {
    throw new RangeError(
      `WASM linear memory access out of bounds: offset=${byteOffset}, length=${byteLength}, memoryBytes=${buf.byteLength}`,
    );
  }
  return buf;
}

/**
 * Copy a byte slice out of WASM linear memory into a freshly allocated JS-owned
 * `Uint8Array`, isolating callers from future `WebAssembly.Memory.grow()` detaches
 * or in-place WASM buffer reuse.
 */
export function copyBytesFromWasmMemory(
  memory: WebAssembly.Memory,
  byteOffset: number,
  byteLength: number,
): Uint8Array {
  const buf = assertMemoryRange(memory, byteOffset, byteLength);
  const out = new Uint8Array(byteLength);
  if (byteLength > 0) {
    out.set(new Uint8Array(buf, byteOffset, byteLength));
  }
  return out;
}

/**
 * Copy a byte slice out of WASM linear memory into a caller-supplied JS `Uint8Array`
 * (zero JS allocation).
 */
export function copyBytesFromWasmMemoryInto(
  memory: WebAssembly.Memory,
  byteOffset: number,
  byteLength: number,
  dest: Uint8Array,
): number {
  if (dest.byteLength < byteLength) {
    throw new RangeError(
      `Destination buffer too small for WASM copy: ${dest.byteLength} < ${byteLength}`,
    );
  }
  const buf = assertMemoryRange(memory, byteOffset, byteLength);
  if (byteLength > 0) {
    dest.set(new Uint8Array(buf, byteOffset, byteLength), 0);
  }
  return byteLength;
}

/** Copy JS bytes into WASM linear memory at `byteOffset`. */
export function copyBytesIntoWasmMemory(
  memory: WebAssembly.Memory,
  byteOffset: number,
  src: Uint8Array,
): void {
  const buf = assertMemoryRange(memory, byteOffset, src.byteLength);
  if (src.byteLength > 0) {
    new Uint8Array(buf, byteOffset, src.byteLength).set(src);
  }
}

/** Read `wordCount` aligned little-endian `u32` words out of WASM linear memory as a JS-owned copy. */
export function readU32WordsFromWasmMemory(
  memory: WebAssembly.Memory,
  byteOffset: number,
  wordCount: number,
): Uint32Array {
  if (!Number.isInteger(wordCount) || wordCount < 0) {
    throw new RangeError(`Invalid WASM u32 wordCount: ${wordCount}`);
  }
  if ((byteOffset & 3) !== 0) {
    throw new RangeError(`Unaligned WASM u32 read at byte offset ${byteOffset}`);
  }
  const buf = assertMemoryRange(memory, byteOffset, wordCount * 4);
  const out = new Uint32Array(wordCount);
  if (wordCount > 0) {
    out.set(new Uint32Array(buf, byteOffset, wordCount));
  }
  return out;
}

/** Compile raw `.wasm` bytes into a reusable `WebAssembly.Module`. */
export function compileWasmArenaModule(wasmBytes: Uint8Array): WebAssembly.Module {
  const owned = new Uint8Array(wasmBytes.byteLength);
  owned.set(wasmBytes);
  return new WebAssembly.Module(owned);
}

/**
 * Pre-instantiated `WebAssembly.Instance` host that creates isolated
 * `WasmArenaSim` handles sharing one WASM linear memory (or callers may
 * instantiate separate runtimes for fully independent memories).
 */
export class WasmArenaRuntime {
  public readonly exports: WasmArenaExports;

  private constructor(exportsObj: WasmArenaExports) {
    this.exports = exportsObj;
  }

  public static instantiate(source: WebAssembly.Module | Uint8Array): WasmArenaRuntime {
    const mod =
      source instanceof WebAssembly.Module ? source : compileWasmArenaModule(source);
    const instance = new WebAssembly.Instance(mod, {});
    return new WasmArenaRuntime(assertWasmArenaExports(instance.exports));
  }

  public getMemoryByteLength(): number {
    return this.exports.memory.buffer.byteLength;
  }

  public createSim(): WasmArenaSim {
    return new WasmArenaSim(this.exports);
  }
}

/**
 * TypeScript `SimModule` facade wrapping a raw `extern "C"` Rust/WASM
 * `ArenaSim` handle. Re-acquires linear-memory views after every WASM call and
 * copies all returned snapshot bytes out of WASM linear memory.
 */
export class WasmArenaSim
  implements SimModule<ArenaConfig, ArenaCmd, null, ArenaMatchStatus>
{
  public readonly simVersion = ARENA_SIM_VERSION;

  private readonly wasm: WasmArenaExports;
  private handle: number;
  private entityCount = 0;
  private branchId = 0;
  private status: ArenaMatchStatus = ARENA_MATCH_ACTIVE;

  public constructor(wasmExports: WasmArenaExports) {
    this.wasm = wasmExports;
    const handle = wasmExports.arena_create() >>> 0;
    if (handle === 0) {
      throw new Error('WASM arena_create() failed to allocate simulation handle');
    }
    this.handle = handle;
  }

  private requireHandle(): number {
    if (this.handle === 0) {
      throw new Error('WasmArenaSim has already been disposed');
    }
    return this.handle;
  }

  public dispose(): void {
    if (this.handle === 0) return;
    const handle = this.handle;
    this.handle = 0;
    this.wasm.arena_destroy(handle);
  }

  public getWasmMemoryByteLength(): number {
    return this.wasm.memory.buffer.byteLength;
  }

  public getMaxSnapshotByteLength(): number {
    return this.wasm.arena_max_snapshot_bytes(this.requireHandle()) >>> 0;
  }

  public init(seed: number, config: ArenaConfig): void {
    const rc = this.wasm.arena_init(
      this.requireHandle(),
      seed >>> 0,
      config.tickHz >>> 0,
      config.playerCount >>> 0,
      config.entityCount >>> 0,
      config.gridWidth >>> 0,
      config.gridHeight >>> 0,
      config.enableSpatial ? 1 : 0,
    );
    if (rc !== 0) {
      throw new RangeError(`WASM arena_init failed with error code ${rc}`);
    }
    this.entityCount = config.entityCount;
    this.branchId = 0;
    this.status = ARENA_MATCH_ACTIVE;
  }

  public seedObstacleMask(obstaclePercent: number): void {
    const rc = this.wasm.arena_seed_obstacles(
      this.requireHandle(),
      obstaclePercent | 0,
    );
    if (rc !== 0) {
      throw new Error(`WASM arena_seed_obstacles failed with error code ${rc}`);
    }
  }

  public setBranchId(branchId: number): void {
    const normalized = branchId >>> 0;
    const rc = this.wasm.arena_set_branch_id(this.requireHandle(), normalized);
    if (rc !== 0) {
      throw new Error(`WASM arena_set_branch_id failed with error code ${rc}`);
    }
    this.branchId = normalized;
  }

  public getTick(): number {
    return this.wasm.arena_get_tick(this.requireHandle()) >>> 0;
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public step(tick: number, commands: readonly ArenaCmd[]): void {
    const handle = this.requireHandle();
    const count = commands.length;
    let sawFinish = false;
    if (count > 0) {
      const ptr = this.wasm.arena_cmd_buf_ptr(handle, count) >>> 0;
      if (ptr === 0) {
        throw new RangeError(`WASM arena_cmd_buf_ptr failed for ${count} commands`);
      }
      const wordsNeeded = count * CMD_STRIDE_I32;
      const buf = assertMemoryRange(this.wasm.memory, ptr, wordsNeeded * 4);
      const view = new Int32Array(buf, ptr, wordsNeeded);
      for (let i = 0; i < count; i += 1) {
        const cmd = commands[i];
        if (cmd === undefined) continue;
        const base = i * CMD_STRIDE_I32;
        view[base] = cmd.playerId | 0;
        view[base + 1] = cmd.kind | 0;
        view[base + 2] = cmd.argA | 0;
        view[base + 3] = cmd.argB | 0;
        if (cmd.kind === ARENA_CMD_FINISH) {
          sawFinish = true;
        }
      }
    }

    const rc = this.wasm.arena_step(handle, tick >>> 0, count >>> 0);
    if (rc !== 0) {
      throw new Error(`WASM arena_step failed with error code ${rc}`);
    }
    if (sawFinish) {
      this.status = ARENA_MATCH_COMPLETE;
    }
  }

  public hash(): StateDigest {
    const ptr = this.wasm.arena_hash(this.requireHandle()) >>> 0;
    if (ptr === 0) {
      throw new Error('WASM arena_hash returned null pointer');
    }
    const words = readU32WordsFromWasmMemory(this.wasm.memory, ptr, DIGEST_WORDS);
    return {
      root: (words[0] ?? 0) >>> 0,
      slots: [
        (words[1] ?? 0) >>> 0,
        (words[2] ?? 0) >>> 0,
        (words[3] ?? 0) >>> 0,
        (words[4] ?? 0) >>> 0,
        (words[5] ?? 0) >>> 0,
      ],
    };
  }

  public serializeInto(dest: Uint8Array): number {
    const handle = this.requireHandle();
    const written = this.wasm.arena_serialize(handle);
    if (written < 0) {
      throw new Error(`WASM arena_serialize failed with error code ${written}`);
    }
    const ptr = this.wasm.arena_snap_buf_ptr(handle, written) >>> 0;
    if (ptr === 0 && written > 0) {
      throw new Error('WASM arena_snap_buf_ptr returned null pointer');
    }
    return copyBytesFromWasmMemoryInto(this.wasm.memory, ptr, written, dest);
  }

  public serialize(): Uint8Array {
    const handle = this.requireHandle();
    const written = this.wasm.arena_serialize(handle);
    if (written < 0) {
      throw new Error(`WASM arena_serialize failed with error code ${written}`);
    }
    const ptr = this.wasm.arena_snap_buf_ptr(handle, written) >>> 0;
    if (ptr === 0 && written > 0) {
      throw new Error('WASM arena_snap_buf_ptr returned null pointer');
    }
    return copyBytesFromWasmMemory(this.wasm.memory, ptr, written);
  }

  public deserializeInPlace(src: Uint8Array): void {
    const handle = this.requireHandle();
    if (src.byteLength < SNAPSHOT_HEADER_BYTES) {
      throw new RangeError(`Snapshot too short: ${src.byteLength}`);
    }
    const ptr = this.wasm.arena_snap_buf_ptr(handle, src.byteLength) >>> 0;
    if (ptr === 0) {
      throw new Error(
        `WASM arena_snap_buf_ptr failed for ${src.byteLength} snapshot bytes`,
      );
    }
    copyBytesIntoWasmMemory(this.wasm.memory, ptr, src);
    const rc = this.wasm.arena_deserialize(handle, src.byteLength >>> 0);
    if (rc !== 0) {
      throw new RangeError(`WASM arena_deserialize failed with error code ${rc}`);
    }

    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    this.branchId = dv.getUint32(8, true);
    this.entityCount = dv.getUint16(14, true);
    this.status =
      dv.getUint8(21) === ARENA_MATCH_COMPLETE
        ? ARENA_MATCH_COMPLETE
        : ARENA_MATCH_ACTIVE;
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public packRenderFrame(): PackedFrameMeta<null, ArenaMatchStatus> {
    return {
      tick: this.getTick(),
      branchId: this.branchId,
      activeUnits: this.entityCount,
      worldVersion: 1,
      worldDelta: null,
      hud: this.status,
      hashes: this.hash(),
    };
  }
}
