import { describe, expect, it } from 'vitest';
import { LevelGuide } from '../src/guide';

/** Фон −60 дБ с дрожанием ±1; в циклах по 8 с выдох 4–8 с громче фона на loud дБ. */
function run(loud: number, sec = 20, threshold: number | null = null) {
  const g = new LevelGuide();
  let maxFill = 0, everGood = false;
  for (let i = 0; i < sec * 100; i++) {
    const t = i / 100;
    g.push(t, -60 + Math.sin(i * 1.7) + (t % 8 >= 4 ? loud : 0), threshold);
    const v = g.view(threshold);
    if (v) {
      maxFill = Math.max(maxFill, v.fill);
      everGood ||= v.good;
    }
  }
  return { g, maxFill, everGood };
}

describe('полоска громкости', () => {
  it('тихий выдох виден, но до отметки не доходит', () => {
    const { g, maxFill, everGood } = run(4);
    expect(maxFill).toBeGreaterThan(0.15);
    expect(everGood).toBe(false);
    expect(g.lastGoodAt).toBe(-Infinity);
  });

  it('громкий выдох доходит до отметки; в паузе полоска падает', () => {
    const { g, everGood } = run(14, 11);
    expect(everGood).toBe(true);
    expect(g.lastGoodAt).toBeGreaterThan(7);
    expect(g.lastGoodAt).toBeLessThan(8.2);
    expect(g.view(null)).toMatchObject({ good: false });
    expect(g.view(null)!.fill).toBeLessThan(0.15);
  });

  it('пока фон не измерен, показывать нечего', () => {
    expect(run(14, 0.5).g.view(null)).toBeNull();
  });

  it('отметка не ниже порога распознавания', () => {
    expect(run(10, 20, -48).everGood).toBe(false);
    expect(run(10, 20, -57).everGood).toBe(true);
  });
});
