import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/config';
import { Scorer, summarize, type ScoreCycle } from '../src/scoring';

// Циклы по 10 с, выдох эталона на 4-й секунде каждого: 4, 14, 24, 34 …
const cycles = (n: number, scored = true): ScoreCycle[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, start: i * 10, exhaleStart: i * 10 + 4, lengthSec: 10, tempoChange: null, scored }));

function make(n = 5) {
  const s = new Scorer({ windowSec: 4, toleranceSec: 1, lagSec: 0, finalizeDelaySec: 0.6, promptAfter: 3, ignoreEarly: false });
  cycles(n).forEach((c) => s.addCycle(c));
  return s;
}
const ex = (s: Scorer, start: number) => s.exhale(start, start + 0.5);

describe('таблица «Что считается сбоем» (журналы до 22.12.2026: «поспешил» — сбой)', () => {
  it('В ритме: отличие не больше 1 с в любую сторону, без сигнала', () => {
    const s = make();
    expect(ex(s, 14.9)).toMatchObject({ cycleId: 1, outcome: 'ok', far: false });
    expect(ex(s, 23.0)).toMatchObject({ cycleId: 2, outcome: 'ok' });
    expect(ex(s, 4)).toMatchObject({ cycleId: 0, outcome: 'ok' });
  });

  it('Сбой: поспешил — раньше эталона больше чем на 1 с, в окне', () => {
    const s = make();
    const r = ex(s, 11.5)!;
    expect(r).toMatchObject({ cycleId: 1, outcome: 'early', far: false });
    expect(r.deviation).toBeCloseTo(-2.5);
  });

  it('Сбой: опоздал — позже эталона больше чем на 1 с, в окне', () => {
    const s = make();
    const r = ex(s, 16)!;
    expect(r).toMatchObject({ cycleId: 1, outcome: 'late', far: false });
    expect(r.deviation).toBeCloseTo(2);
  });

  it('Сбой: далеко — выдох вне всех окон засчитывается ближайшему циклу', () => {
    // Циклы 13 с: выдохи эталона 5.2, 18.2 … окна [1.2, 9.2], [14.2, 22.2], между ними промежуток
    const s = new Scorer({ windowSec: 4, toleranceSec: 1, lagSec: 0, ignoreEarly: false });
    [0, 1, 2].forEach((i) => s.addCycle({ id: i, start: i * 13, exhaleStart: i * 13 + 5.2, lengthSec: 13, tempoChange: null, scored: true }));
    expect(ex(s, 10)).toMatchObject({ cycleId: 0, outcome: 'late', far: true }); // ближе к 5.2
    expect(ex(s, 13.5)).toMatchObject({ cycleId: 1, outcome: 'early', far: true }); // ближе к 18.2
  });

  it('Далеко: если у ближайшего цикла уже есть результат, выдох не учитывается', () => {
    const s = new Scorer({ windowSec: 4, toleranceSec: 1, lagSec: 0 });
    [0, 1].forEach((i) => s.addCycle({ id: i, start: i * 13, exhaleStart: i * 13 + 5.2, lengthSec: 13, tempoChange: null, scored: true }));
    ex(s, 5.0);
    expect(ex(s, 10)).toBeNull();
  });

  it('Не расслышан: ни в окне, ни рядом нет выдоха — без сигнала, решается после границы', () => {
    const s = make();
    s.advance(14 + 4 + 0.5); // граница цикла 0 — середина между 4 и 14 → 9, плюс окно → max(8, 9) = 9
    expect(s.results.get(0)?.outcome).toBe('missed');
    expect(s.results.has(1)).toBe(false);
  });

  it('Остальные выдохи в цикле после первого не учитываются', () => {
    const s = make();
    expect(ex(s, 14.2)).toMatchObject({ outcome: 'ok' });
    expect(ex(s, 16.5)).toBeNull();
    expect(s.results.get(1)?.outcome).toBe('ok');
  });

  it('Выдох вне окна — всегда сбой, а не «не расслышан»', () => {
    const s = new Scorer({ windowSec: 4, toleranceSec: 1, lagSec: 0, finalizeDelaySec: 0.6 });
    [0, 1, 2].forEach((i) => s.addCycle({ id: i, start: i * 13, exhaleStart: i * 13 + 5.2, lengthSec: 13, tempoChange: null, scored: true }));
    ex(s, 10.5); // 5.3 с после эталона цикла 0
    s.advance(100);
    expect(s.results.get(0)).toMatchObject({ outcome: 'late', far: true });
  });

  it('Опоздание на 5 с при циклах 10 с попадает в окно следующего цикла как «поспешил»', () => {
    // Окна при цикле 10 с смыкаются: выдох через 5 с после эталона — это 5 с до следующего, ближе к нему не становится
    const s = make();
    expect(ex(s, 9.5)).toMatchObject({ cycleId: 1, outcome: 'early' });
  });
});

describe('подсказка и паузы', () => {
  it('«Не слышу дыхание» после 3 нерасслышанных подряд', () => {
    const s = make(6);
    let prompts = 0;
    s.onNotHeard = () => prompts++;
    s.advance(40);
    expect(prompts).toBe(1);
    ex(s, 44);
    s.advance(80);
    expect(prompts).toBe(1); // цикл 4 услышан — счёт заново, цикл 5 один
  });

  it('Неоцениваемые циклы не идут в итог', () => {
    const s = new Scorer();
    cycles(3).forEach((c, i) => s.addCycle({ ...c, scored: i > 0 }));
    ex(s, 4);
    ex(s, 16.5);
    ex(s, 24);
    expect(s.scoredResults().map((r) => r.outcome)).toEqual(['late', 'ok']);
  });

  it('Пауза отменяет ненаступившие и нерешённые циклы, выдохи на паузе не учитываются', () => {
    const s = make(5);
    ex(s, 4);
    s.pause(15);
    expect(ex(s, 24)).toBeNull();
    expect(s.cycles.map((c) => c.id)).toEqual([0]);
  });
});

describe('summarize', () => {
  it('«4 из 30», серия: нерасслышанный не прерывает и не удлиняет', () => {
    const r = (o: 'ok' | 'early' | 'late' | 'missed', far = false) => ({ outcome: o, far });
    const s = summarize([r('ok'), r('ok'), r('missed'), r('ok'), r('late'), r('ok'), r('early', true)]);
    expect(s).toMatchObject({ total: 7, heard: 6, fails: 2, notHeard: 1, longestStreak: 3, far: 1, unreliable: false });
    expect(summarize([r('missed'), r('ok'), r('ok'), r('ok')]).unreliable).toBe(true);
  });
});

describe('чувствительность и подсказка по умолчанию', () => {
  const mk = () => {
    const s = new Scorer({ windowSec: 4, toleranceSec: 0.5, lagSec: 0.3, finalizeDelaySec: 0.6 });
    cycles(8).forEach((c) => s.addCycle(c));
    return s;
  };

  it('отклонение считается от эталона + задержка; допуск ±0,5 с', () => {
    const s = mk();
    expect(ex(s, 4.3)).toMatchObject({ outcome: 'ok' }); // ровно ожидаемый момент
    expect(ex(s, 14.75)).toMatchObject({ outcome: 'ok' }); // +0,45
    const late = ex(s, 24.9)!; // +0,6 от ожидаемого
    expect(late.outcome).toBe('late');
    expect(late.deviation).toBeCloseTo(0.6);
    expect(ex(s, 33.7)).toBeNull(); // −0,6: раньше допуска — не оценивается
  });

  it('«Не слышу дыхание» — после 2 нерасслышанных подряд, снимается, когда выдох снова услышан', () => {
    expect(CONFIG.notHeardPromptAfter).toBe(2);
    const s = mk();
    let prompts = 0, heard = 0;
    s.onNotHeard = () => prompts++;
    s.onHeardAgain = () => heard++;
    s.advance(20); // циклы 0 и 1 не расслышаны
    expect(prompts).toBe(1);
    s.advance(40); // ещё два — голос повторяется
    expect(prompts).toBe(2);
    ex(s, 44.3);
    expect(heard).toBe(1);
    s.advance(60);
    expect(prompts).toBe(2); // после выдоха счёт заново: один нерасслышанный цикл 5
  });
});

describe('«поспешил» не отслеживается', () => {
  const mk = (n = 5) => {
    const s = new Scorer({ windowSec: 4, toleranceSec: 0.5, lagSec: 0.3, finalizeDelaySec: 0.6, promptAfter: 2 });
    cycles(n).forEach((c) => s.addCycle(c));
    return s;
  };

  it('сглатывание перед выдохом не занимает цикл: оценивается настоящий выдох', () => {
    const s = mk();
    expect(ex(s, 11.5)).toBeNull();
    expect(ex(s, 14.4)).toMatchObject({ cycleId: 1, outcome: 'ok' });
    expect(ex(s, 21.5)).toBeNull();
    expect(ex(s, 25.5)).toMatchObject({ cycleId: 2, outcome: 'late' });
  });

  it('только ранний звук: не сбой, не «не расслышан», в счёт не идёт', () => {
    const s = mk();
    ex(s, 1.5);
    ex(s, 14.3);
    s.advance(20);
    expect(s.results.get(0)).toMatchObject({ outcome: 'skipped' });
    expect(summarize(s.scoredResults())).toMatchObject({ heard: 1, fails: 0, early: 0, notHeard: 0, longestStreak: 1 });
  });

  it('ранний выдох с коротким провалом громкости не становится опозданием', () => {
    const s = mk();
    s.exhale(13, 13.5);
    expect(s.exhale(15, 15.5, 0.1)).toBeNull();
    s.advance(20);
    expect(s.results.get(1)).toMatchObject({ outcome: 'skipped' });
  });

  it('сглатывание не сбрасывает и не увеличивает счёт «Не слышу дыхание»', () => {
    const s = mk();
    let prompts = 0;
    s.onNotHeard = () => prompts++;
    s.advance(10); // 0 — не расслышан
    ex(s, 11.5); // 1 — только сглатывание
    s.advance(20);
    expect(prompts).toBe(0);
    s.advance(30); // 2 — не расслышан
    expect(prompts).toBe(1);
  });
});
