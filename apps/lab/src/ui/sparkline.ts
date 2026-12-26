export interface SparklineOptions {
  readonly color: string;
  readonly maxCap: number;
  readonly refLine?: number;
  readonly refColor?: string;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export class SparklineChart {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly values: number[] = [];
  private readonly capacity: number;
  private readonly opts: SparklineOptions;
  private maxCap: number;
  private refLine: number | undefined;

  public constructor(canvas: HTMLCanvasElement, opts: SparklineOptions, capacity = 90) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts;
    this.maxCap = opts.maxCap;
    this.refLine = opts.refLine;
    this.capacity = capacity;
  }

  public setScale(maxCap: number, refLine?: number): void {
    this.maxCap = maxCap;
    this.refLine = refLine;
    this.draw();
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
    const h = this.canvas.clientHeight || 38;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    let peak = this.maxCap;
    for (let i = 0; i < this.values.length; i += 1) {
      const val = this.values[i] ?? 0;
      if (val > peak) peak = val;
    }

    if (this.refLine !== undefined && this.refLine > 0) {
      const ry = h - (this.refLine / peak) * (h - 6) - 3;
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
      const stepX = w / (this.capacity - 1);
      const startX = w - (this.values.length - 1) * stepX;

      // Soft area gradient beneath the curve
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, hexToRgba(this.opts.color, 0.28));
      grad.addColorStop(1, hexToRgba(this.opts.color, 0.01));

      ctx.beginPath();
      let lastX = startX;
      let lastY = h - 3;
      for (let i = 0; i < this.values.length; i += 1) {
        const val = this.values[i] ?? 0;
        const x = startX + i * stepX;
        const y = h - (val / peak) * (h - 6) - 3;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        lastX = x;
        lastY = y;
      }
      ctx.lineTo(lastX, h);
      ctx.lineTo(startX, h);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // Crisp foreground line
      ctx.strokeStyle = this.opts.color;
      ctx.lineWidth = 1.8;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (let i = 0; i < this.values.length; i += 1) {
        const val = this.values[i] ?? 0;
        const x = startX + i * stepX;
        const y = h - (val / peak) * (h - 6) - 3;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Glowing live endpoint dot
      ctx.fillStyle = this.opts.color;
      ctx.beginPath();
      ctx.arc(lastX, lastY, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}
