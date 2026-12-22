import { describe, expect, it } from 'vitest';
import { planSession } from '../src/sequence';
import { match, levels, detect, calibrate } from '../src/analysis';
import { CONFIG } from '../src/config';

describe('planSession', () => {
  const plan = (seed: number) => planSession(seed, { warmupSec: 60, mainSec: 300 });

  it('одно зерно — одна последовательность, разные зерна — разные', () => {
    expect(plan(42)).toEqual(plan(42));
    expect(plan(42).map((c) => c.lengthSec)).not.toEqual(plan(43).map((c) => c.lengthSec));
  });

  it('разогрев: 8 циклов по 8 с (пауза 1 с), ровный темп', () => {
    const w = plan(1).filter((c) => c.phase === 'warmup');
    expect(w).toHaveLength(8);
    expect(new Set(w.map((c) => c.lengthSec))).toEqual(new Set([8]));
  });

  for (let seed = 0; seed < 200; seed++) {
    it(`зерно ${seed}: длины в пределах, шаги и интервалы смен по ТЗ, без разрывов`, () => {
      const p = plan(seed);
      const main = p.filter((c) => c.phase === 'main');
      let run = 1;
      for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (i) expect(c.start).toBeCloseTo(p[i - 1].start + p[i - 1].lengthSec, 9);
        expect(c.exhaleStart).toBeCloseTo(c.start + c.lengthSec - CONFIG.exhaleSec, 9);
        // пауза между вдохом и выдохом
        const pause = c.exhaleStart - c.start - CONFIG.inhaleSec;
        expect(pause).toBeGreaterThanOrEqual(1 - 1e-9);
        expect(pause).toBeLessThanOrEqual(5 + 1e-9);
      }
      for (let i = 0; i < main.length; i++) {
        const c = main[i];
        expect(c.lengthSec).toBeGreaterThanOrEqual(CONFIG.cycleMinSec);
        expect(c.lengthSec).toBeLessThanOrEqual(CONFIG.cycleMaxSec);
        const prev = i === 0 ? CONFIG.warmupCycleSec : main[i - 1].lengthSec;
        if (i === 0) expect(c.tempoChange).not.toBeNull();
        const d = Math.abs(c.lengthSec - prev);
        if (c.tempoChange) {
          expect(d).toBeGreaterThanOrEqual(CONFIG.stepMinSec - 0.01);
          expect(d).toBeLessThanOrEqual(CONFIG.stepMaxSec + 0.01);
          expect(c.tempoChange).toBe(c.lengthSec < prev ? 'faster' : 'slower');
          if (i > 0) expect(run).toBeGreaterThanOrEqual(CONFIG.changeEveryMin);
          expect(run).toBeLessThanOrEqual(CONFIG.changeEveryMax);
          run = 1;
        } else {
          expect(d).toBe(0);
          run++;
        }
      }
      const total = main.reduce((s, c) => s + c.lengthSec, 0);
      expect(total).toBeGreaterThanOrEqual(300 - 1e-6); // сумма с плавающей точкой
    });
  }
});

describe('match', () => {
  it('совпадения, пропуски, ложные и ошибка начала', () => {
    const m = match([10, 20, 30, 40], [10.2, 19.9, 33, 40.5, 55]);
    expect(m.pairs).toEqual([[10, 10.2], [20, 19.9], [40, 40.5]]);
    expect(m.missed).toEqual([30]);
    expect(m.falses).toEqual([33, 55]);
    expect(m.recall).toBe(0.75);
    expect(m.falsePer20).toBe(10);
    expect(m.errMax).toBeCloseTo(0.5);
  });
  it('одно найденное не засчитывается двум отметкам', () => {
    const m = match([10, 10.6], [10.3]);
    expect(m.pairs).toHaveLength(1);
    expect(m.missed).toHaveLength(1);
  });
});

describe('офлайн-анализ на синтетике', () => {
  it('находит выдохи, игнорирует короткий щелчок, срез НЧ убирает гул', () => {
    const sr = 16000;
    const x = new Float32Array(sr * 30);
    let seed = 1;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let i = 0; i < x.length; i++) x[i] = 0.05 * Math.sin((2 * Math.PI * 50 * i) / sr) + 0.001 * rnd(); // гул 50 Гц
    const bursts = [5, 12, 19];
    for (const b of bursts) for (let i = b * sr; i < (b + 1.5) * sr; i++) x[i] += 0.03 * rnd();
    for (let i = 25 * sr; i < 25.1 * sr; i++) x[i] += 0.3 * rnd(); // щелчок 0,1 с
    const l = levels(x, sr, 0.01, 500);
    const cal = calibrate(l, 0, 30);
    const d = detect(l, cal.thresholdDb);
    expect(d).toHaveLength(3);
    d.forEach((t, i) => expect(Math.abs(t - bursts[i])).toBeLessThan(0.05));
    // без фильтра гул 50 Гц громче выдохов — зазор хуже
    const raw = calibrate(levels(x, sr), 0, 30);
    expect(cal.marginDb).toBeGreaterThan(raw.marginDb);
  });
});

describe('смена паузы каждый цикл', () => {
  it('нет двух одинаковых пауз подряд; длинных около 40% времени; без явного чередования «длиннее — короче»', () => {
    let long = 0, total = 0, turns = 0, pairs = 0;
    for (let seed = 0; seed < 500; seed++) {
      const len = planSession(seed, { warmupSec: 60, mainSec: 300 }).filter((c) => c.phase === 'main').map((c) => c.lengthSec);
      len.forEach((l, i) => {
        total += l;
        if (l > 10) long += l;
        if (i) expect(Math.abs(l - len[i - 1])).toBeGreaterThanOrEqual(CONFIG.stepMinSec - 0.01);
        if (i > 1) {
          pairs++;
          if ((l - len[i - 1]) * (len[i - 1] - len[i - 2]) < 0) turns++;
        }
      });
    }
    expect(long / total).toBeGreaterThan(0.37);
    expect(long / total).toBeLessThan(0.45);
    expect(turns / pairs).toBeLessThan(0.7); // у независимых случайных чисел — 2/3
  });
});

describe('резкость смены темпа', () => {
  for (const [key, p] of Object.entries(CONFIG.sharpness)) {
    it(`${key}: шаг в пределах ${p.stepMin}–${p.stepMax} с или упирается в границы диапазона`, () => {
      for (let seed = 0; seed < 100; seed++) {
        const plan = planSession(seed, { warmupSec: 60, mainSec: 600, stepMin: p.stepMin, stepMax: p.stepMax });
        let prev = CONFIG.warmupCycleSec;
        for (const c of plan.filter((x) => x.phase === 'main')) {
          expect(c.lengthSec).toBeGreaterThanOrEqual(CONFIG.cycleMinSec);
          expect(c.lengthSec).toBeLessThanOrEqual(CONFIG.cycleMaxSec);
          if (c.tempoChange) {
            const d = Math.abs(c.lengthSec - prev);
            const room = Math.max(CONFIG.cycleMaxSec - prev, prev - CONFIG.cycleMinSec);
            expect(d).toBeLessThanOrEqual(p.stepMax + 0.01);
            expect(d).toBeGreaterThanOrEqual(Math.min(p.stepMin, room) - 0.01);
          }
          prev = c.lengthSec;
        }
      }
    });
  }
});
