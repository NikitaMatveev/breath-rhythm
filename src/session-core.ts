import { CONFIG } from './config';
import { calibrate, detect, percentile, type Calibration } from './analysis';
import { ExhaleDetector, toDb } from './detector';
import { LevelMeter, hopCenter } from './dsp';
import { Scorer, type ScoreCycle, type ScorerOptions, type ToleranceAdapt } from './scoring';

/** События, которые влияют на оценку и не выводятся из звука. В журнале, с меткой at — время последнего обработанного шага уровня. */
export type CoreEvent =
  | { at: number; type: 'cycle'; cycle: ScoreCycle & { phase: 'warmup' | 'main' } }
  /** minExhales — сколько выдохов нужно; нет поля — warmupMinExhales (index.html и все старые журналы) */
  | { at: number; type: 'calib'; from: number; minExhales?: number }
  /** Человек или программа сменили микрофон: прежние уровни и порог больше не годятся */
  | { at: number; type: 'mic' }
  | { at: number; type: 'pause'; reason: string }
  | { at: number; type: 'resume' }
  | { at: number; type: 'stop' };

export interface CalibDecision {
  ok: boolean;
  calib: Calibration;
  exhales: number;
  from: number;
  to: number;
}

/**
 * Ядро сессии: уровень → детектор → оценка. Без звука и таймеров.
 * Живая сессия и режим повтора кормят его одинаково, поэтому итог совпадает.
 */
export class SessionCore {
  t: number[] = [];
  db: number[] = [];
  lastT = -1;
  detector: ExhaleDetector | null = null;
  thresholdDb: number | null = null;
  readonly scorer: Scorer;
  detections: { start: number; confirmed: number }[] = [];
  calibs: CalibDecision[] = [];
  paused = false;
  private base: Calibration | null = null;
  /** Начала выдохов эталона, по которым громкость ещё не измерена, и измеренная громкость последних циклов */
  private toMeasure: number[] = [];
  private loud: number[] = [];

  /** noiseAdapt — порог следует за шумом во время занятия, exhaleAdapt — ещё и за громкостью выдохов (в старых журналах — нет) */
  constructor(
    readonly hop: number,
    readonly sampleRate: number,
    scoring: ScorerOptions = {},
    readonly noiseAdapt = false,
    readonly exhaleAdapt = false,
  ) {
    this.scorer = new Scorer(scoring);
  }

  frame(i: number, rms: number) {
    const t = hopCenter(i, this.hop, this.sampleRate);
    const db = toDb(rms);
    this.t.push(t);
    this.db.push(db);
    this.lastT = t;
    if (this.exhaleAdapt && !this.paused) this.measureExhale();
    if (this.detector && !this.paused) {
      this.adaptThreshold(i);
      const ev = this.detector.push(t, db);
      if (ev) {
        this.detections.push(ev);
        this.scorer.exhale(ev.start, t);
      }
    }
    this.scorer.advance(t);
  }

  /**
   * Порог во время занятия — по той же формуле, что на разогреве, но по свежим фону и громкости выдохов:
   * микрофон отодвинули, стало шумнее, на разогреве молчали. При зазоре меньше calibMinMarginDb к шуму не
   * приближается: там выдох от шума не отличить, сработает «Стало шумно» или «Не слышу дыхание».
   * Без exhaleAdapt (журналы до него) — только вверх за шумом и не ниже порога разогрева.
   */
  private adaptThreshold(i: number) {
    if (!this.noiseAdapt || !this.base || !this.detector) return;
    if (i % Math.round((CONFIG.noiseAdaptEverySec * this.sampleRate) / this.hop) !== 0) return;
    const noise = this.recentNoiseDb();
    if (this.exhaleAdapt) {
      // не слышно (зазор мал) — громкость не трогаем: порог не должен опускаться до шума, пока человек не дышит
      const loud = percentile(this.loud, 0.5);
      if (this.loud.length === CONFIG.exhaleAdaptCycles && loud - noise >= CONFIG.calibMinMarginDb) this.base = { ...this.base, exhaleDb: loud };
    }
    const { noiseDb, exhaleDb } = this.base;
    const now = Math.min(exhaleDb - CONFIG.calibMinMarginDb, this.exhaleAdapt ? noise : Math.max(noiseDb, noise));
    this.thresholdDb = now + CONFIG.thresholdFraction * (exhaleDb - now);
    this.detector.thresholdDb = this.thresholdDb;
  }

  /** Цикл прошёл — насколько громким в нём был выдох. */
  private measureExhale() {
    if (!this.toMeasure.length || this.lastT < this.toMeasure[0] + CONFIG.exhaleLookSec) return;
    this.toMeasure.shift();
    const perSec = this.sampleRate / this.hop;
    const last = this.db.slice(-Math.round(CONFIG.exhaleLookSec * perSec)).sort((a, b) => b - a);
    this.loud.push(last[Math.round(CONFIG.exhaleLoudSec * perSec)]);
    if (this.loud.length > CONFIG.exhaleAdaptCycles) this.loud.shift();
  }

  /** Фон за последние noisyWindowSec */
  private recentNoiseDb() {
    const n = Math.round((CONFIG.noisyWindowSec * this.sampleRate) / this.hop);
    return percentile(this.db.slice(-n), CONFIG.calibNoisePercentile);
  }

  /**
   * Быстрая проверка на разогреве «слышно ли дыхание»: калибровка по отрезку [from, to) и поиск выдохов.
   * В оценку и журнал не идёт — только чтобы сразу сказать человеку, слышно его или нет.
   */
  heardCheck(from: number, to: number): { ok: boolean; exhales: number; marginDb: number } {
    const { starts, marginDb } = this.listen(from, to);
    return { ok: starts.length >= CONFIG.heardCheckMinExhales && marginDb >= CONFIG.calibMinMarginDb, exhales: starts.length, marginDb };
  }

  /** Начала звуков, похожих на выдох, на отрезке [from, to) и зазор над фоном — с порогом по этому же отрезку. */
  listen(from: number, to: number): { starts: number[]; marginDb: number } {
    const l = { hopSec: this.hop / this.sampleRate, t: Float64Array.from(this.t), db: Float64Array.from(this.db) };
    const calib = calibrate(l, from, to);
    return { starts: detect(sliceLevels(l, from, to), calib.thresholdDb), marginDb: calib.marginDb };
  }

  /**
   * Фон громче порога: выдохи не отличить от шума. Дыхание так не выглядит — между выдохами уровень падает ниже порога.
   * Только для текста подсказки, в оценку и журнал не идёт.
   */
  isNoisy(): boolean {
    if (this.thresholdDb === null) return false;
    return this.recentNoiseDb() >= this.thresholdDb;
  }

  apply(e: CoreEvent): CalibDecision | void {
    switch (e.type) {
      case 'cycle':
        this.scorer.addCycle(e.cycle);
        this.toMeasure.push(e.cycle.exhaleStart);
        return;
      case 'calib': {
        const to = this.lastT + 1e-6;
        const l = { hopSec: this.hop / this.sampleRate, t: Float64Array.from(this.t), db: Float64Array.from(this.db) };
        const calib = calibrate(l, e.from, to);
        const exhales = detect(sliceLevels(l, e.from, to), calib.thresholdDb).length;
        const ok = exhales >= (e.minExhales ?? CONFIG.warmupMinExhales) && calib.marginDb >= CONFIG.calibMinMarginDb;
        const d: CalibDecision = { ok, calib, exhales, from: e.from, to };
        this.calibs.push(d);
        if (ok) {
          this.base = calib;
          this.thresholdDb = calib.thresholdDb;
          this.detector = new ExhaleDetector(calib.thresholdDb);
        }
        return d;
      }
      case 'mic':
        this.t = [];
        this.db = [];
        this.toMeasure = [];
        this.loud = [];
        this.base = null;
        this.detector = null;
        this.thresholdDb = null;
        return;
      case 'pause':
        this.paused = true;
        this.toMeasure = [];
        this.scorer.pause(this.lastT);
        return;
      case 'resume':
        this.paused = false;
        this.detector?.reset();
        this.scorer.resume();
        return;
      case 'stop':
        this.scorer.stop(this.lastT);
        return;
    }
  }
}

export function sliceLevels(l: { hopSec: number; t: Float64Array; db: Float64Array }, from: number, to: number) {
  let a = 0, b = l.t.length;
  while (a < b && l.t[a] < from) a++;
  while (b > a && l.t[b - 1] >= to) b--;
  return { hopSec: l.hopSec, t: l.t.subarray(a, b), db: l.db.subarray(a, b) };
}

/**
 * Режим повтора: запись (сэмплы WAV) и события журнала → то же ядро, тот же порядок.
 * Допуск и задержка — из журнала; в старых журналах их нет: тогда ±1 с и без задержки, как было. Нет lpHz — среза ВЧ не было.
 * Нет lagMinSec, noiseAdapt, toleranceAdapt и toleranceSteps — задержка, порог и допуск во время занятия не менялись.
 */
export function replay(
  j: { hop: number; hpHz: number; sections: number; events: CoreEvent[]; toleranceSec?: number; lagSec?: number; lpHz?: number; lagMinSec?: number; noiseAdapt?: boolean; exhaleAdapt?: boolean; earlyFails?: boolean; toleranceAdapt?: ToleranceAdapt; toleranceSteps?: number[]; toleranceTries?: number; tolerancePush?: boolean; lagMaxSec?: number; lagWindow?: number },
  samples: Float32Array,
  sampleRate: number,
): SessionCore {
  const core = new SessionCore(j.hop, sampleRate, { toleranceSec: j.toleranceSec ?? 1, lagSec: j.lagSec ?? 0, lagMinSec: j.lagMinSec, earlyFails: j.earlyFails, toleranceAdapt: j.toleranceAdapt, toleranceSteps: j.toleranceSteps, toleranceTries: j.toleranceTries, tolerancePush: j.tolerancePush, lagMaxSec: j.lagMaxSec, lagWindow: j.lagWindow }, j.noiseAdapt ?? false, j.exhaleAdapt ?? false);
  const m = new LevelMeter(sampleRate, j.hop / sampleRate, j.hpHz, j.sections, j.lpHz ?? 0);
  let e = 0;
  const ev = j.events;
  while (e < ev.length && ev[e].at < 0) core.apply(ev[e++]);
  for (let k = 0; k < samples.length; k++) {
    const rms = m.push(Math.round(samples[k] * 32768));
    if (rms < 0) continue;
    core.frame(m.index - 1, rms);
    while (e < ev.length && ev[e].at === core.lastT) core.apply(ev[e++]);
  }
  while (e < ev.length) core.apply(ev[e++]);
  return core;
}
