import { CONFIG } from './config';

export interface GuideView {
  /** Заполнение полоски, 0..1 */
  fill: number;
  /** Положение отметки «хорошо слышно», 0..1 */
  mark: number;
  /** Громкость сейчас не ниже отметки */
  good: boolean;
}

/**
 * Полоска громкости для человека: насколько выдох громче фона и где отметка «хорошо слышно».
 * Только показ — в оценку и журнал не идёт. Левый край — фон, отметка — тот же зазор, что нужен проверке «слышно ли».
 */
export class LevelGuide {
  /** Когда звук последний раз держался не ниже отметки дольше minExhaleSec */
  lastGoodAt = -Infinity;
  private t: number[] = [];
  private db: number[] = [];
  private level = 0;
  private noise: number | null = null;
  private nextNoiseAt = 0;
  private lastT = -Infinity;
  private goodSince: number | null = null;

  /** Очередной шаг уровня; thresholdDb — порог распознавания, когда он уже посчитан. */
  push(t: number, db: number, thresholdDb: number | null) {
    const dt = t - this.lastT;
    this.lastT = t;
    // сглаживание в дБ: полоска не дрожит, но успевает за началом выдоха
    this.level = this.t.length ? this.level + (db - this.level) * (1 - Math.exp(-dt / CONFIG.guide.smoothSec)) : db;
    this.t.push(t);
    this.db.push(db);
    if (t >= this.nextNoiseAt) {
      this.nextNoiseAt = t + 0.25;
      const from = t - CONFIG.guide.noiseWindowSec;
      let drop = 0;
      while (this.t[drop] < from) drop++;
      this.t.splice(0, drop);
      this.db.splice(0, drop);
      if (t - this.t[0] >= CONFIG.guide.minDataSec) {
        const s = [...this.db].sort((a, b) => a - b);
        this.noise = s[Math.floor(CONFIG.calibNoisePercentile * s.length)];
      }
    }
    if (this.noise === null) return;
    if (this.level < this.markDb(thresholdDb)) this.goodSince = null;
    else {
      this.goodSince ??= t;
      if (t - this.goodSince >= CONFIG.minExhaleSec) this.lastGoodAt = t;
    }
  }

  /** null — фон ещё не измерен. */
  view(thresholdDb: number | null): GuideView | null {
    if (this.noise === null) return null;
    const pos = (db: number) => Math.min(1, Math.max(0, (db - this.noise!) / CONFIG.guide.rangeDb));
    const mark = this.markDb(thresholdDb);
    return { fill: pos(this.level), mark: Math.min(0.9, pos(mark)), good: this.level >= mark };
  }

  /** Не ниже порога распознавания: выше отметки — значит, выдох точно будет засчитан. */
  private markDb(thresholdDb: number | null) {
    return Math.max(this.noise! + CONFIG.calibMinMarginDb, thresholdDb ?? -Infinity);
  }
}
