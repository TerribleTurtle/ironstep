export interface SparklineOptions {
  readonly color: string;
  readonly maxCap: number;
  readonly refLine?: number;
  readonly refColor?: string;
}

export class SparklineChart {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly values: number[] = [];
  private readonly capacity: number;
  private readonly opts: SparklineOptions;

  public constructor(canvas: HTMLCanvasElement, opts: SparklineOptions, capacity = 90) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts;
    this.capacity = capacity;
  }

  public push(value: number): void {
    const v = Number.isFinite(value) && value > 0 ? value : 0;
    this.values.push(v);
    if (this.values.length > this.capacity) {
      this.values.shift();
    }
  }

  public clear(): void {
    this.values.length = 0;
    this.draw();
  }

  public draw(): void {
    const ctx = this.ctx;
    if (ctx === null) return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = this.canvas.clientWidth || 160;
    const h = this.canvas.clientHeight || 36;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    let peak = this.opts.maxCap;
    for (let i = 0; i < this.values.length; i += 1) {
      const val = this.values[i] ?? 0;
      if (val > peak) peak = val;
    }

    if (this.opts.refLine !== undefined && this.opts.refLine > 0) {
      const ry = h - (this.opts.refLine / peak) * (h - 4) - 2;
      ctx.strokeStyle = this.opts.refColor ?? 'rgba(255, 196, 61, 0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(0, ry);
      ctx.lineTo(w, ry);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (this.values.length > 1) {
      ctx.strokeStyle = this.opts.color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      const stepX = w / (this.capacity - 1);
      const startX = w - (this.values.length - 1) * stepX;
      for (let i = 0; i < this.values.length; i += 1) {
        const val = this.values[i] ?? 0;
        const x = startX + i * stepX;
        const y = h - (val / peak) * (h - 4) - 2;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.restore();
  }
}
