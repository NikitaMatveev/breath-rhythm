import { CONFIG } from './config';

export const toDb = (x: number) => 20 * Math.log10(Math.max(x, 1e-10));

export interface ExhaleEvent {
  /** Момент, когда звук впервые перешёл порог (время аудиодвижка) */
  start: number;
  /** Момент подтверждения (через minExhaleSec) */
  confirmed: number;
  /** Сколько было тихо перед началом, с */
  gapSec: number;
}

/** Детектор начала выдоха по порогу громкости. Без звука — только числа. */
export class ExhaleDetector {
  private aboveSince: number | null = null;
  private lastAbove = -Infinity;
  private fired = false;
  private prevEnd = -Infinity;

  constructor(
    public thresholdDb: number,
    private minSec: number = CONFIG.minExhaleSec,
    private maxDipSec: number = CONFIG.maxDipSec,
  ) {}

  reset() {
    this.aboveSince = null;
    this.lastAbove = -Infinity;
    this.prevEnd = -Infinity;
    this.fired = false;
  }

  /** Подать очередной шаг уровня. Возвращает событие в момент подтверждения выдоха. */
  push(t: number, db: number): ExhaleEvent | null {
    if (db >= this.thresholdDb) {
      if (this.aboveSince === null) {
        this.aboveSince = t;
        this.fired = false;
      }
      this.lastAbove = t;
      if (!this.fired && t - this.aboveSince >= this.minSec) {
        this.fired = true;
        return { start: this.aboveSince, confirmed: t, gapSec: this.aboveSince - this.prevEnd };
      }
    } else if (this.aboveSince !== null && t - this.lastAbove > this.maxDipSec) {
      this.aboveSince = null;
      this.prevEnd = this.lastAbove;
      this.fired = false;
    }
    return null;
  }

  /** Идёт подтверждённый выдох */
  get isConfirmed() {
    return this.aboveSince !== null && this.fired;
  }

  get isAbove() {
    return this.aboveSince !== null;
  }
}

export interface Stats {
  median: number;
  p90: number;
  p95: number;
  max: number;
  n: number;
}

export function stats(values: number[]): Stats {
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? -Infinity;
  return { median: q(0.5), p90: q(0.9), p95: q(0.95), max: s[s.length - 1] ?? -Infinity, n: s.length };
}
