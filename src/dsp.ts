// Обработка сигнала, общая для живой сессии (внутри AudioWorklet) и режима повтора.
// Один и тот же код и одна и та же арифметика (float64) — повтор даёт тот же результат.

/** Квантование в 16 бит ровно так, как это делает запись WAV. */
export function quantize16(s: number): number {
  const c = s > 1 ? 1 : s < -1 ? -1 : s;
  return Math.trunc(c < 0 ? c * 0x8000 : c * 0x7fff);
}

/** Срез низких частот: Баттерворт порядка 2·sections, каскад биквадов (RBJ). */
export class HpCascade {
  private c: Float64Array; // b0 b1 b2 a1 a2 на секцию
  private s: Float64Array; // x1 x2 y1 y2 на секцию
  readonly sections: number;
  constructor(sampleRate: number, hz: number, sections: number) {
    this.sections = hz > 0 ? sections : 0;
    this.c = new Float64Array(this.sections * 5);
    this.s = new Float64Array(this.sections * 4);
    const n = this.sections * 2;
    for (let k = 0; k < this.sections; k++) {
      const q = 1 / (2 * Math.cos(((2 * k + 1) * Math.PI) / (2 * n)));
      const w = (2 * Math.PI * hz) / sampleRate;
      const alpha = Math.sin(w) / (2 * q);
      const cos = Math.cos(w);
      const a0 = 1 + alpha;
      this.c.set([(1 + cos) / 2 / a0, -(1 + cos) / a0, (1 + cos) / 2 / a0, (-2 * cos) / a0, (1 - alpha) / a0], k * 5);
    }
  }
  process(x: number): number {
    const c = this.c, s = this.s;
    for (let k = 0; k < this.sections; k++) {
      const o = k * 5, p = k * 4;
      const y = c[o] * x + c[o + 1] * s[p] + c[o + 2] * s[p + 1] - c[o + 3] * s[p + 2] - c[o + 4] * s[p + 3];
      s[p + 1] = s[p]; s[p] = x; s[p + 3] = s[p + 2]; s[p + 2] = y;
      x = y;
    }
    return x;
  }
}

/** Уровень (RMS) шагами фиксированной длины после среза НЧ. Вход — 16-битные целые сэмплы. */
export class LevelMeter {
  private hp: HpCascade;
  private sum = 0;
  private n = 0;
  readonly hop: number;
  /** Номер следующего шага */
  index = 0;
  constructor(sampleRate: number, hopSec: number, hpHz: number, sections: number) {
    this.hop = Math.round(hopSec * sampleRate);
    this.hp = new HpCascade(sampleRate, hpHz, sections);
  }
  /** Возвращает RMS, когда закончился шаг, иначе -1. */
  push(int16: number): number {
    const y = this.hp.process(int16 / 32768);
    this.sum += y * y;
    if (++this.n === this.hop) {
      const rms = Math.sqrt(this.sum / this.hop);
      this.sum = 0;
      this.n = 0;
      this.index++;
      return rms;
    }
    return -1;
  }
}

/** Время центра шага i, с от начала записи. */
export const hopCenter = (i: number, hop: number, sampleRate: number) => ((i + 0.5) * hop) / sampleRate;
