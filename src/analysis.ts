import { CONFIG } from './config';
import { ExhaleDetector, toDb } from './detector';
import { LevelMeter, hopCenter } from './dsp';

export interface Levels {
  hopSec: number;
  /** Центр каждого шага, с от начала записи */
  t: Float64Array;
  db: Float64Array;
}

/** Уровень по шагам после среза НЧ и ВЧ — тем же кодом, что и в живой сессии. Вход — сэмплы WAV (k/32768). */
export function levels(x: Float32Array, sampleRate: number, hopSec: number = CONFIG.meterHopSec, hpHz = 0, sections: number = CONFIG.hpSections, lpHz = 0): Levels {
  const m = new LevelMeter(sampleRate, hopSec, hpHz, sections, lpHz);
  const n = Math.floor(x.length / m.hop);
  const t = new Float64Array(n), db = new Float64Array(n);
  for (let j = 0; j < n * m.hop; j++) {
    const rms = m.push(Math.round(x[j] * 32768));
    if (rms >= 0) {
      const i = m.index - 1;
      db[i] = toDb(rms);
      t[i] = hopCenter(i, m.hop, sampleRate);
    }
  }
  return { hopSec: m.hop / sampleRate, t, db };
}

export function percentile(values: ArrayLike<number>, p: number) {
  const s = Array.from(values).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * s.length)))] ?? -Infinity;
}

export interface Calibration {
  noiseDb: number;
  exhaleDb: number;
  thresholdDb: number;
  marginDb: number;
}

/** Порог по разогреву: фон из пауз и вдохов, громкость выдоха — из громких участков. */
export function calibrate(l: Levels, fromSec: number, toSec: number): Calibration {
  const vals: number[] = [];
  for (let i = 0; i < l.t.length; i++) if (l.t[i] >= fromSec && l.t[i] < toSec) vals.push(l.db[i]);
  return calibrateValues(vals);
}

/** То же по готовым значениям уровня — для проверки оборудования. */
export function calibrateValues(vals: ArrayLike<number>): Calibration {
  const noiseDb = percentile(vals, CONFIG.calibNoisePercentile);
  const exhaleDb = percentile(vals, CONFIG.calibExhalePercentile);
  return { noiseDb, exhaleDb, marginDb: exhaleDb - noiseDb, thresholdDb: noiseDb + CONFIG.thresholdFraction * (exhaleDb - noiseDb) };
}

/** Начала выдохов (с от начала записи). */
export function detect(l: Levels, thresholdDb: number): number[] {
  const d = new ExhaleDetector(thresholdDb);
  const out: number[] = [];
  for (let i = 0; i < l.t.length; i++) {
    const ev = d.push(l.t[i], l.db[i]);
    if (ev) out.push(ev.start);
  }
  return out;
}

export interface MatchResult {
  labels: number;
  detections: number;
  /** пары [разметка, найденное] */
  pairs: [number, number][];
  missed: number[];
  falses: number[];
  recall: number;
  falsePer20: number;
  errMedian: number;
  errP90: number;
  errMax: number;
  /** Средний сдвиг найденного относительно разметки: + позже, − раньше */
  bias: number;
}

/** Сопоставление один к одному: сначала самые близкие пары, не дальше допуска. */
export function match(labels: number[], dets: number[], tol: number = CONFIG.matchToleranceSec): MatchResult {
  const cand: [number, number, number][] = [];
  for (let i = 0; i < labels.length; i++)
    for (let j = 0; j < dets.length; j++) {
      const d = Math.abs(dets[j] - labels[i]);
      if (d <= tol) cand.push([d, i, j]);
    }
  cand.sort((a, b) => a[0] - b[0]);
  const li = new Set<number>(), dj = new Set<number>();
  const pairs: [number, number][] = [];
  for (const [, i, j] of cand) {
    if (li.has(i) || dj.has(j)) continue;
    li.add(i); dj.add(j);
    pairs.push([labels[i], dets[j]]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  const errs = pairs.map(([a, b]) => Math.abs(b - a));
  const matched = pairs.length;
  const falses = dets.filter((_, j) => !dj.has(j));
  return {
    labels: labels.length,
    detections: dets.length,
    pairs,
    missed: labels.filter((_, i) => !li.has(i)),
    falses,
    recall: labels.length ? matched / labels.length : NaN,
    falsePer20: labels.length ? (falses.length / labels.length) * 20 : NaN,
    errMedian: errs.length ? percentile(errs, 0.5) : NaN,
    errP90: errs.length ? percentile(errs, 0.9) : NaN,
    errMax: errs.length ? Math.max(...errs) : NaN,
    bias: matched ? pairs.reduce((s, [a, b]) => s + (b - a), 0) / matched : NaN,
  };
}

export function passes(m: Pick<MatchResult, 'recall' | 'falsePer20' | 'errP90'>) {
  return {
    recall: m.recall >= CONFIG.passRecall,
    falses: m.falsePer20 <= CONFIG.passFalsePer20,
    onset: m.errP90 <= CONFIG.passOnsetErrorSec,
  };
}
