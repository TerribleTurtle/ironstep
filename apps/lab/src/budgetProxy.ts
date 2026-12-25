import type {
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '@terribleturtles/ironstep/sim';
import { LAB_SIM_VERSION } from './game/sim/labSim.ts';
import type { LabCommand, LabConfig, LabHud, LabSim } from './game/sim/labSim.ts';

/**
 * Non-sim presentation wrapper enabling 1-click Dev Budget Advisor spikes and
 * durable rollback-safe drift demos while keeping `game/sim/labSim.ts` 100% pure.
 */
export class BudgetLabSimProxy implements SimModule<LabConfig, LabCommand, null, LabHud> {
  public readonly simVersion = LAB_SIM_VERSION;
  public readonly inner: LabSim;
  public extraStepWorkMs = 0;
  public extraSnapshotBytes = 0;
  public extraSnapshotCallsRemaining = 0;
  public pendingDrift = false;
  public pendingDriftTick: number | null = null;
  public driftSlot = 1;

  public constructor(inner: LabSim) {
    this.inner = inner;
  }

  public armDrift(slot: number): void {
    this.driftSlot = slot;
    this.pendingDriftTick = null;
    this.pendingDrift = true;
  }

  public armBudgetSpike(
    stepWorkMs: number,
    extraBytes: number,
    snapshotCalls = 16,
  ): void {
    this.extraStepWorkMs = stepWorkMs;
    this.extraSnapshotBytes = extraBytes;
    this.extraSnapshotCallsRemaining = snapshotCalls;
  }

  public isDriftArmed(): boolean {
    return this.pendingDrift || this.pendingDriftTick !== null;
  }

  public init(seed: number, config: LabConfig): void {
    this.inner.init(seed, config);
  }

  public step(tick: number, commands: readonly LabCommand[]): void {
    this.inner.step(tick, commands);
    if (this.pendingDrift && this.pendingDriftTick === null) {
      this.pendingDriftTick = tick >>> 0;
      this.pendingDrift = false;
    }
    if (this.pendingDriftTick !== null && (tick >>> 0) === this.pendingDriftTick) {
      this.inner.injectLocalDrift(this.driftSlot);
    }
    if (this.extraStepWorkMs > 0) {
      const target = performance.now() + this.extraStepWorkMs;
      while (performance.now() < target) {
        // intentional busy-wait for Dev Budget Advisor demonstration
      }
      this.extraStepWorkMs = 0;
    }
  }

  public hash(): StateDigest {
    return this.inner.hash();
  }

  public serializeInto(dest: Uint8Array): number {
    const baseLen = this.inner.serializeInto(dest);
    if (this.extraSnapshotBytes <= 0 || this.extraSnapshotCallsRemaining <= 0) {
      return baseLen;
    }
    const total = baseLen + this.extraSnapshotBytes;
    if (dest.byteLength < total) {
      throw new RangeError(
        `Buffer too small for spiked snapshot (${dest.byteLength} < ${total})`,
      );
    }
    dest.fill(0, baseLen, total);
    this.extraSnapshotCallsRemaining -= 1;
    if (this.extraSnapshotCallsRemaining <= 0) {
      this.extraSnapshotBytes = 0;
    }
    return total;
  }

  public serialize(): Uint8Array {
    const base = this.inner.serialize();
    if (this.extraSnapshotBytes <= 0 || this.extraSnapshotCallsRemaining <= 0) {
      return base;
    }
    const padded = new Uint8Array(base.byteLength + this.extraSnapshotBytes);
    padded.set(base);
    this.extraSnapshotCallsRemaining -= 1;
    if (this.extraSnapshotCallsRemaining <= 0) {
      this.extraSnapshotBytes = 0;
    }
    return padded;
  }

  public deserializeInPlace(bytes: Uint8Array): void {
    this.inner.deserializeInPlace(bytes);
  }

  public deserialize(bytes: Uint8Array): void {
    this.inner.deserialize(bytes);
  }

  public getMaxSnapshotByteLength(): number {
    return this.inner.getMaxSnapshotByteLength() + this.extraSnapshotBytes;
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public setBranchId(branchId: number): void {
    this.inner.setBranchId(branchId);
  }

  public getTick(): number {
    return this.inner.getTick();
  }

  public packRenderFrame(): PackedFrameMeta<null, LabHud> {
    return this.inner.packRenderFrame();
  }
}
