import {
  FX_STRIDE_I32,
  Q10_SCALE,
  UNIT_STRIDE_BYTES,
  UNIT_STRIDE_I32,
  sortCommandsIfNeeded,
} from '@terribleturtles/ironstep/sim';
import type { PackedFrameMeta, SimModule, StateDigest } from '@terribleturtles/ironstep/sim';
import {
  DEFAULT_GRID_SIZE,
  DEFAULT_UNIT_CAP,
  MATCH_ACTIVE,
  MATCH_DEFEAT,
  MATCH_VICTORY,
  MAX_PACKED_RENDER_UNITS,
  SNAPSHOT_HEADER_BYTES,
  STRUCT_STRIDE_I32,
  TIDEBREAK_SIM_VERSION,
  computeTidebreakSnapshotBytes,
  validateTidebreakConfig,
} from '../sim/config.ts';
import type {
  TidebreakCommand,
  TidebreakConfig,
  TidebreakHudState,
  TidebreakMatchStatus,
  TidebreakQueryReq,
  TidebreakQueryRes,
  TidebreakViewportRect,
  TidebreakWorldDelta,
} from '../sim/config.ts';

export const EXPECTED_TIDEBREAK_WASM_ABI = 1 as const;
const HUD_WORDS = 22 as const;

type ExportFn = (...args: number[]) => number;

export interface TidebreakWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly abiVersion: ExportFn;
  readonly create: ExportFn;
  readonly destroy: ExportFn;
  readonly init: ExportFn;
  readonly setBranchId: ExportFn;
  readonly getTick: ExportFn;
  readonly maxSnapshotBytes: ExportFn;
  readonly cmdBufPtr: ExportFn;
  readonly step: ExportFn;
  readonly hash: ExportFn;
  readonly snapBufPtr: ExportFn;
  readonly serialize: ExportFn;
  readonly deserialize: ExportFn;
  readonly packRenderFrame: ExportFn;
  readonly renderBufPtr: ExportFn;
  readonly hudWordsPtr: ExportFn;
  readonly structsPtr: ExportFn;
  readonly structCount: ExportFn;
  readonly fxBufPtr: ExportFn;
  readonly fxCount: ExportFn;
  readonly gridPtr: ExportFn;
}

function requireFn(obj: WebAssembly.Exports, name: string): ExportFn {
  const val = obj[name];
  if (typeof val !== 'function') throw new Error(`Missing WASM export "${name}"`);
  return (...args: number[]): number => {
    const res: unknown = val(...args);
    if (typeof res !== 'number') throw new Error(`WASM "${name}" returned non-number`);
    return res;
  };
}

export function assertTidebreakWasmExports(obj: WebAssembly.Exports): TidebreakWasmExports {
  const memory = obj['memory'];
  if (!(memory instanceof WebAssembly.Memory)) throw new Error('Missing WASM memory export');
  const f = (n: string): ExportFn => requireFn(obj, `tidebreak_${n}`);
  const abiVersion = f('abi_version');
  if ((abiVersion() >>> 0) !== EXPECTED_TIDEBREAK_WASM_ABI) {
    throw new Error(`Unsupported Tidebreak WASM ABI ${abiVersion() >>> 0}`);
  }
  return {
    memory,
    abiVersion,
    create: f('create'),
    destroy: f('destroy'),
    init: f('init'),
    setBranchId: f('set_branch_id'),
    getTick: f('get_tick'),
    maxSnapshotBytes: f('max_snapshot_bytes'),
    cmdBufPtr: f('cmd_buf_ptr'),
    step: f('step'),
    hash: f('hash'),
    snapBufPtr: f('snap_buf_ptr'),
    serialize: f('serialize'),
    deserialize: f('deserialize'),
    packRenderFrame: f('pack_render_frame'),
    renderBufPtr: f('render_buf_ptr'),
    hudWordsPtr: f('hud_words_ptr'),
    structsPtr: f('structs_ptr'),
    structCount: f('struct_count'),
    fxBufPtr: f('fx_buf_ptr'),
    fxCount: f('fx_count'),
    gridPtr: f('grid_ptr'),
  };
}

function assertRange(memory: WebAssembly.Memory, offset: number, byteLength: number): ArrayBuffer {
  const buf = memory.buffer;
  if (offset < 0 || byteLength < 0 || offset + byteLength > buf.byteLength) {
    throw new RangeError(`WASM memory OOB: ${offset}+${byteLength} > ${buf.byteLength}`);
  }
  return buf;
}

export class WasmTidebreakRuntime {
  public readonly exports: TidebreakWasmExports;

  private constructor(exportsObj: TidebreakWasmExports) {
    this.exports = exportsObj;
  }

  public static instantiate(source: WebAssembly.Module | Uint8Array): WasmTidebreakRuntime {
    const mod = source instanceof WebAssembly.Module ? source : new WebAssembly.Module(Uint8Array.from(source));
    return new WasmTidebreakRuntime(assertTidebreakWasmExports(new WebAssembly.Instance(mod, {}).exports));
  }

  public createSim(): WasmTidebreakSim {
    return new WasmTidebreakSim(this.exports);
  }
}

export async function tryLoadWasmTidebreakRuntime(wasmUrl: string): Promise<WasmTidebreakRuntime | null> {
  if (typeof WebAssembly === 'undefined' || typeof fetch !== 'function') return null;
  try {
    const res = await fetch(wasmUrl);
    if (!res.ok || (res.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
      return null;
    }
    return WasmTidebreakRuntime.instantiate(await WebAssembly.compile(bytes));
  } catch {
    return null;
  }
}

export class WasmTidebreakSim
  implements
    SimModule<
      TidebreakConfig,
      TidebreakCommand,
      TidebreakWorldDelta,
      TidebreakHudState,
      TidebreakQueryReq,
      TidebreakQueryRes
    >
{
  public readonly simVersion = TIDEBREAK_SIM_VERSION;
  private readonly wasm: TidebreakWasmExports;
  private handle: number;
  private gridSize: number = DEFAULT_GRID_SIZE;
  private maxUnits: number = DEFAULT_UNIT_CAP;
  private branchId = 0;
  private viewport: TidebreakViewportRect = {
    minX: 0,
    minY: 0,
    maxX: DEFAULT_GRID_SIZE * Q10_SCALE,
    maxY: DEFAULT_GRID_SIZE * Q10_SCALE,
  };

  public constructor(wasmExports: TidebreakWasmExports) {
    this.wasm = wasmExports;
    const h = wasmExports.create() >>> 0;
    if (h === 0) throw new Error('tidebreak_create() failed');
    this.handle = h;
  }

  private requireHandle(): number {
    if (this.handle === 0) throw new Error('WasmTidebreakSim disposed');
    return this.handle;
  }

  public dispose(): void {
    if (this.handle === 0) return;
    const h = this.handle;
    this.handle = 0;
    this.wasm.destroy(h);
  }

  public init(seed: number, config: TidebreakConfig): void {
    const v = validateTidebreakConfig(config);
    const rc = this.wasm.init(this.requireHandle(), seed >>> 0, v.tickHz >>> 0, v.gridSize >>> 0, v.maxUnits >>> 0, v.initialUnits >>> 0);
    if (rc !== 0) throw new RangeError(`tidebreak_init failed (${rc})`);
    this.gridSize = v.gridSize;
    this.maxUnits = v.maxUnits;
    this.branchId = 0;
    this.viewport = { minX: 0, minY: 0, maxX: v.gridSize * Q10_SCALE, maxY: v.gridSize * Q10_SCALE };
  }

  public setBranchId(branchId: number): void {
    const norm = branchId >>> 0;
    if (this.wasm.setBranchId(this.requireHandle(), norm) !== 0) throw new Error('setBranchId failed');
    this.branchId = norm;
  }

  public getTick(): number {
    return this.wasm.getTick(this.requireHandle()) >>> 0;
  }

  public getMaxSnapshotByteLength(): number {
    return this.wasm.maxSnapshotBytes(this.requireHandle()) >>> 0;
  }

  public getRenderBufferByteLength(): number {
    return Math.min(this.maxUnits, MAX_PACKED_RENDER_UNITS) * UNIT_STRIDE_BYTES;
  }

  public query(request: TidebreakQueryReq): TidebreakQueryRes {
    if (request.type === 'setViewport') {
      this.viewport = {
        minX: request.viewport.minX | 0,
        minY: request.viewport.minY | 0,
        maxX: request.viewport.maxX | 0,
        maxY: request.viewport.maxY | 0,
      };
    }
    return { ok: true, viewport: this.viewport };
  }

  public step(tick: number, commands: readonly TidebreakCommand[]): void {
    const h = this.requireHandle();
    const ordered = sortCommandsIfNeeded(commands);
    const count = ordered.length;
    if (count > 0) {
      const ptr = this.wasm.cmdBufPtr(h, count) >>> 0;
      if (ptr === 0) throw new RangeError(`cmdBufPtr failed for ${count}`);
      const view = new Int32Array(assertRange(this.wasm.memory, ptr, count * 16), ptr, count * 4);
      for (let i = 0; i < count; i += 1) {
        const c = ordered[i];
        if (c === undefined) continue;
        const b = i * 4;
        view[b] = c.kind | 0;
        view[b + 1] = c.argA | 0;
        view[b + 2] = c.argB | 0;
        view[b + 3] = c.argC | 0;
      }
    }
    const rc = this.wasm.step(h, tick >>> 0, count >>> 0);
    if (rc !== 0) throw new Error(`tidebreak_step failed (${rc})`);
  }

  public hash(): StateDigest {
    const ptr = this.wasm.hash(this.requireHandle()) >>> 0;
    const w = new Uint32Array(assertRange(this.wasm.memory, ptr, 24), ptr, 6);
    return {
      root: (w[0] ?? 0) >>> 0,
      slots: [(w[1] ?? 0) >>> 0, (w[2] ?? 0) >>> 0, (w[3] ?? 0) >>> 0, (w[4] ?? 0) >>> 0, (w[5] ?? 0) >>> 0],
    };
  }

  public serializeInto(dest: Uint8Array): number {
    const h = this.requireHandle();
    const written = this.wasm.serialize(h);
    if (written < 0) throw new Error(`tidebreak_serialize failed (${written})`);
    if (dest.byteLength < written) throw new RangeError(`dest too small: ${dest.byteLength} < ${written}`);
    const ptr = this.wasm.snapBufPtr(h, written) >>> 0;
    dest.set(new Uint8Array(assertRange(this.wasm.memory, ptr, written), ptr, written), 0);
    return written;
  }

  public serialize(): Uint8Array {
    const h = this.requireHandle();
    const written = this.wasm.serialize(h);
    if (written < 0) throw new Error(`tidebreak_serialize failed (${written})`);
    const ptr = this.wasm.snapBufPtr(h, written) >>> 0;
    const out = new Uint8Array(written);
    out.set(new Uint8Array(assertRange(this.wasm.memory, ptr, written), ptr, written));
    return out;
  }

  public deserializeInPlace(src: Uint8Array): void {
    const h = this.requireHandle();
    if (src.byteLength < SNAPSHOT_HEADER_BYTES) throw new RangeError(`snapshot too short: ${src.byteLength}`);
    const ptr = this.wasm.snapBufPtr(h, src.byteLength) >>> 0;
    if (ptr === 0) throw new RangeError(`snapBufPtr failed for ${src.byteLength}`);
    new Uint8Array(assertRange(this.wasm.memory, ptr, src.byteLength), ptr, src.byteLength).set(src);
    const rc = this.wasm.deserialize(h, src.byteLength >>> 0);
    if (rc !== 0) throw new RangeError(`tidebreak_deserialize failed (${rc})`);
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    this.branchId = dv.getUint32(12, true);
    this.gridSize = dv.getUint32(36, true);
    this.maxUnits = dv.getUint32(40, true);
  }

  public deserialize(bytes: Uint8Array): void {
    this.deserializeInPlace(bytes);
  }

  public packRenderFrame(
    unitBuf: ArrayBuffer,
    lastWorldVersion: number,
    lastTerrainVersion: number = -1,
  ): PackedFrameMeta<TidebreakWorldDelta, TidebreakHudState> {
    const h = this.requireHandle();
    const maxOut = Math.min(Math.trunc(unitBuf.byteLength / UNIT_STRIDE_BYTES), MAX_PACKED_RENDER_UNITS);
    const visible = this.wasm.packRenderFrame(
      h,
      this.viewport.minX | 0,
      this.viewport.minY | 0,
      this.viewport.maxX | 0,
      this.viewport.maxY | 0,
      maxOut >>> 0,
    );
    if (visible < 0) throw new Error(`tidebreak_pack_render_frame failed (${visible})`);

    if (visible > 0) {
      const rPtr = this.wasm.renderBufPtr(h) >>> 0;
      const words = visible * UNIT_STRIDE_I32;
      new Int32Array(unitBuf, 0, words).set(
        new Int32Array(assertRange(this.wasm.memory, rPtr, words * 4), rPtr, words),
      );
    }

    const hudPtr = this.wasm.hudWordsPtr(h) >>> 0;
    const hw = new Int32Array(assertRange(this.wasm.memory, hudPtr, HUD_WORDS * 4), hudPtr, HUD_WORDS);
    const tick = (hw[0] ?? 0) >>> 0;
    const gridSize = (hw[1] ?? this.gridSize) >>> 0;
    const maxUnits = (hw[2] ?? this.maxUnits) >>> 0;
    const totalUnits = (hw[3] ?? 0) >>> 0;
    const hivesAlive = hw[11] ?? 0;
    const hivesTotal = hw[12] ?? 0;
    const rawStatus = (hw[16] ?? 0) >>> 0;
    const matchStatus: TidebreakMatchStatus =
      rawStatus === MATCH_VICTORY ? MATCH_VICTORY : rawStatus === MATCH_DEFEAT ? MATCH_DEFEAT : MATCH_ACTIVE;
    const worldVersion = (hw[19] ?? 1) >>> 0;
    const terrainVersion = (hw[20] ?? 1) >>> 0;

    const needGrid = lastTerrainVersion !== terrainVersion;
    const needWorld = needGrid || lastWorldVersion !== worldVersion || hivesAlive !== hivesTotal;
    let worldDelta: TidebreakWorldDelta | null = null;
    if (needWorld) {
      let grid: Uint8Array | null = null;
      if (needGrid) {
        const cells = gridSize * gridSize;
        const gPtr = this.wasm.gridPtr(h) >>> 0;
        grid = new Uint8Array(cells);
        grid.set(new Uint8Array(assertRange(this.wasm.memory, gPtr, cells), gPtr, cells));
      }
      const sc = this.wasm.structCount(h) >>> 0;
      const sWords = sc * STRUCT_STRIDE_I32;
      const structures = new Int32Array(sWords);
      if (sWords > 0) {
        const sPtr = this.wasm.structsPtr(h) >>> 0;
        structures.set(new Int32Array(assertRange(this.wasm.memory, sPtr, sWords * 4), sPtr, sWords));
      }
      worldDelta = { gridSize, grid, structures, structureCount: sc, beaconX: hw[17] ?? 0, beaconY: hw[18] ?? 0 };
    }

    const fxCount = this.wasm.fxCount(h) >>> 0;
    let fxEvents: Int32Array | null = null;
    if (fxCount > 0) {
      const fxWords = fxCount * FX_STRIDE_I32;
      const fxPtr = this.wasm.fxBufPtr(h) >>> 0;
      fxEvents = new Int32Array(fxWords);
      fxEvents.set(new Int32Array(assertRange(this.wasm.memory, fxPtr, fxWords * 4), fxPtr, fxWords));
    }

    return {
      tick,
      branchId: this.branchId,
      activeUnits: visible,
      worldVersion,
      terrainVersion,
      worldDelta,
      fxEvents,
      hud: {
        tick,
        gridSize,
        maxUnits,
        totalUnits,
        visibleUnits: visible,
        friendlyUnits: (hw[4] ?? 0) >>> 0,
        enemyUnits: (hw[5] ?? 0) >>> 0,
        coreHp: hw[6] ?? 0,
        coreMaxHp: hw[7] ?? 1,
        resources: hw[8] ?? 0,
        wave: (hw[9] ?? 1) >>> 0,
        kills: (hw[10] ?? 0) >>> 0,
        hivesAlive,
        hivesTotal,
        spawnerCount: hw[13] ?? 0,
        turretCount: hw[14] ?? 0,
        wallCount: (hw[15] ?? 0) >>> 0,
        matchStatus,
        beaconX: hw[17] ?? 0,
        beaconY: hw[18] ?? 0,
        rebuiltFlowThisTick: (hw[21] ?? 0) !== 0,
        snapshotBytesEstimate: computeTidebreakSnapshotBytes(gridSize, totalUnits),
      },
      hashes: this.hash(),
    };
  }
}
