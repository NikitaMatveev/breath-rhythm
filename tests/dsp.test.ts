import { describe, expect, it } from 'vitest';
import { LevelMeter } from '../src/dsp';

const sr = 48000;
/** Уровень синуса после фильтров относительно уровня без фильтров, дБ */
function gain(hz: number, hp: number, lp: number) {
  const run = (h: number, l: number) => {
    const m = new LevelMeter(sr, 0.1, h, 2, l);
    let last = 0;
    for (let i = 0; i < sr / 2; i++) {
      const r = m.push(Math.round(16000 * Math.sin((2 * Math.PI * hz * i) / sr)));
      if (r >= 0) last = r;
    }
    return last;
  };
  return 20 * Math.log10(run(hp, lp) / run(0, 0));
}

describe('срез ВЧ', () => {
  it('Баттерворт 4-го порядка: −3 дБ на срезе, около −24 дБ октавой выше, полоса не тронута', () => {
    expect(gain(4000, 0, 4000)).toBeCloseTo(-3, 1);
    expect(gain(8000, 0, 4000)).toBeLessThan(-23);
    expect(Math.abs(gain(1000, 0, 4000))).toBeLessThan(0.05);
  });
  it('вместе со срезом НЧ: гул 50 Гц убран, середина на месте', () => {
    expect(gain(50, 500, 4000)).toBeLessThan(-70);
    expect(Math.abs(gain(1500, 500, 4000))).toBeLessThan(0.3);
  });
  it('0 и частоты от половины частоты дискретизации — без среза', () => {
    expect(gain(10000, 0, 0)).toBe(0);
    expect(gain(10000, 0, 24000)).toBe(0);
  });
});
