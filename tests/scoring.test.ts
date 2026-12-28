import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/config';
import { Scorer, summarize, type ScoreCycle } from '../src/scoring';

/** Шаги допуска из журналов 25–27.12.2026 */
const STEPS = [0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 0];

// Циклы по 10 с, выдох эталона на 4-й секунде каждого: 4, 14, 24, 34 …
const cycles = (n: number, scored = true): ScoreCycle[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, start: i * 10, exhaleStart: i * 10 + 4, lengthSec: 10, tempoChange: null, scored }));

function make(n = 5) {
  const s = new Scorer({ windowSec: 4, toleranceSec: 1, lagSec: 0, finalizeDelaySec: 0.6, promptAfter: 3 });
  cycles(n).forEach((c) => s.addCycle(c));
  return s;
}
const ex = (s: Scorer, start: number) => s.exhale(start, start + 0.5);

describe('таблица «Что считается сбоем»', () => {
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
    const s = new Scorer({ windowSec: 4, toleranceSec: 1, lagSec: 0 });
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
    expect(ex(s, 33.7)).toMatchObject({ outcome: 'early' }); // −0,6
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

describe('старые журналы: задержка подстраивается под реакцию', () => {
  const mk = (lagMinSec?: number) => {
    const s = new Scorer({ windowSec: 4, toleranceSec: 0.5, lagSec: 0.3, lagMinSec });
    cycles(12).forEach((c) => s.addCycle(c));
    return s;
  };
  /** Выдох в цикле i с реакцией r */
  const at = (s: Scorer, i: number, r: number) => ex(s, i * 10 + 4 + r)!;

  it('начинает с 0,3; после 3 точных подряд сдвигается к реакции, но не ниже 0,1', () => {
    const s = mk(0.1);
    at(s, 0, 0.15);
    at(s, 1, 0.15);
    expect(s.currentLagSec).toBe(0.3);
    at(s, 2, 0.15);
    expect(s.currentLagSec).toBeCloseTo(0.15);
    [3, 4, 5].forEach((i) => at(s, i, 0));
    expect(s.currentLagSec).toBe(0.1);
    expect(at(s, 6, 0.7).outcome).toBe('late'); // при 0,3 было бы «в ритме»
  });

  it('стал медленнее — возвращается, но не выше 0,3', () => {
    const s = mk(0.1);
    [0, 1, 2].forEach((i) => at(s, i, 0.1));
    [3, 4, 5].forEach((i) => at(s, i, 0.5));
    expect(s.currentLagSec).toBe(0.3);
  });

  it('сбой не сдвигает задержку и начинает счёт заново', () => {
    const s = mk(0.1);
    at(s, 0, 0.1);
    at(s, 1, 0.1);
    expect(at(s, 2, -1).outcome).toBe('early');
    at(s, 3, 0.1);
    at(s, 4, 0.1);
    expect(s.currentLagSec).toBe(0.3);
    at(s, 5, 0.1);
    expect(s.currentLagSec).toBeCloseTo(0.1);
  });

  it('без lagMinSec задержка постоянная — старые журналы', () => {
    const s = mk();
    [0, 1, 2, 3].forEach((i) => at(s, i, 0.1));
    expect(s.currentLagSec).toBe(0.3);
    expect(s.results.get(0)).not.toHaveProperty('lagSec');
  });
});

describe('допуск подстраивается под точность', () => {
  const mk = () => {
    const s = new Scorer({ windowSec: 4, toleranceSteps: [0.5, 0.3, 0.2, 0.1], lagSec: 0.3 });
    cycles(20).forEach((c) => s.addCycle(c));
    return s;
  };
  /** Выдох в цикле i с ошибкой e от обычного момента */
  const at = (s: Scorer, i: number, e: number) => ex(s, i * 10 + 4.3 + e)!;

  it('начинает с 0,5; каждые 4 точных подряд — следующий шаг, до 0,1', () => {
    const s = mk();
    [0, 1, 2].forEach((i) => at(s, i, 0.05));
    expect(s.currentToleranceSec).toBe(0.5);
    at(s, 3, 0.05);
    expect(s.currentToleranceSec).toBe(0.3);
    for (let i = 4; i < 12; i++) at(s, i, 0.05);
    expect(s.currentToleranceSec).toBe(0.1);
    // один допуск в обе стороны
    expect(at(s, 12, 0.15).outcome).toBe('late');
    expect(at(s, 13, -0.15).outcome).toBe('early');
  });

  it('в ритме, но неточно — не сужается', () => {
    const s = mk();
    for (let i = 0; i < 10; i++) at(s, i, i % 2 ? 0.4 : -0.1);
    expect(s.currentToleranceSec).toBe(0.5);
  });

  it('один сбой не расширяет, два подряд — на шаг назад, не шире 0,5', () => {
    const s = mk();
    for (let i = 0; i < 8; i++) at(s, i, 0);
    expect(s.currentToleranceSec).toBe(0.2);
    at(s, 8, 1);
    at(s, 9, 0);
    at(s, 10, 1);
    expect(s.currentToleranceSec).toBe(0.2);
    at(s, 11, 1);
    expect(s.currentToleranceSec).toBe(0.3);
    [12, 13, 14, 15].forEach((i) => at(s, i, 1));
    expect(s.currentToleranceSec).toBe(0.5);
  });
});

describe('две попытки на каждый допуск', () => {
  const mk = (n = 60) => {
    const s = new Scorer({ windowSec: 4, toleranceSteps: [0.5, 0.3, 0.2], toleranceTries: 2, lagSec: 0.3 });
    cycles(n).forEach((c) => s.addCycle(c));
    let i = 0;
    /** Подряд выдохи с такими ошибками */
    const go = (...errs: number[]) => errs.forEach((e) => ex(s, i++ * 10 + 4.3 + e));
    return { s, go };
  };
  const exact = [0, 0, 0, 0], fail = [1, 1];

  it('дважды сорвался, ни разу не удержавшись, — допуск закрыт до конца сессии', () => {
    const { s, go } = mk();
    go(...exact, 0, ...fail, ...exact);
    expect(s.currentToleranceSec).toBe(0.3); // вторая попытка
    expect(s.closedToleranceSec).toBeNull();
    go(...fail);
    expect(s.closedToleranceSec).toBe(0.3);
    go(...exact, ...exact);
    expect(s.currentToleranceSec).toBe(0.5);
  });

  it('хоть раз 4 «в ритме» подряд — правило не действует', () => {
    const { s, go } = mk();
    // на 0,3 удержался (4 подряд, но для 0,2 неточно), потом сорвался трижды
    go(...exact, 0.25, -0.25, 0.25, -0.25);
    for (let k = 0; k < 3; k++) {
      go(...fail);
      expect(s.currentToleranceSec).toBe(0.5);
      go(...exact);
      expect(s.currentToleranceSec).toBe(0.3);
    }
    expect(s.closedToleranceSec).toBeNull();
  });

  it('попытки считаются отдельно для каждого допуска', () => {
    const { s, go } = mk();
    go(...exact, ...exact, ...fail, ...exact, ...fail); // дважды сорвался с 0,2
    expect(s.closedToleranceSec).toBe(0.2);
    go(...exact, ...exact);
    expect(s.currentToleranceSec).toBe(0.3);
  });
});

describe('допуск от самого эталона, одним числом', () => {
  it('начинает с 0,8 и спускается по 0,1, пока время реакции помещается', () => {
    const s = new Scorer({ toleranceSteps: STEPS });
    cycles(40).forEach((c) => s.addCycle(c));
    expect(s.currentToleranceSec).toBe(0.8);
    for (let i = 0; i < 40; i++) expect(ex(s, i * 10 + 4 + 0.33)!.outcome).toBe('ok');
    expect(s.currentToleranceSec).toBe(0.4); // 0,3 меньше реакции 0,33
  });
});

describe('допуск сужается, даже если следующий шаг ещё не по силам', () => {
  const mk = (toleranceTries?: number, n = 80) => {
    const s = new Scorer({ toleranceSteps: STEPS, toleranceTries, tolerancePush: true });
    cycles(n).forEach((c) => s.addCycle(c));
    let i = 0;
    const go = (...devs: number[]) => devs.map((d) => ex(s, i++ * 10 + 4 + d)!.outcome);
    return { s, go };
  };
  const four = (d: number) => [d, d, d, d];

  it('4 подряд — сразу на самый узкий шаг, где все они были бы «в ритме»', () => {
    const { s, go } = mk();
    go(0.33, 0.35, 0.31);
    expect(s.currentToleranceSec).toBe(0.8);
    go(0.38);
    expect(s.currentToleranceSec).toBe(0.4);
  });

  it('не укладывается в следующий шаг — всё равно на шаг уже; два сбоя — обратно, и так сколько угодно раз', () => {
    const { s, go } = mk();
    go(...four(0.35));
    for (let k = 0; k < 6; k++) {
      expect(s.currentToleranceSec).toBe(0.4);
      go(...four(0.35));
      expect(s.currentToleranceSec).toBe(0.3);
      expect(go(0.35, 0.35)).toEqual(['late', 'late']);
    }
    expect(s.closedToleranceSec).toBeNull();
  });

  it('журналы 25.12 с двумя попытками: через закрытый шаг не перепрыгивает', () => {
    const { s, go } = mk(2);
    go(...four(0.35), ...four(0.35), 0.35, 0.35, ...four(0.35), 0.35, 0.35); // 0,3 закрыт
    go(...four(0.05));
    expect(s.currentToleranceSec).toBe(0.4);
  });

  it('на самом узком шаге дальше некуда', () => {
    const { s, go } = mk();
    go(...four(0), ...four(0));
    expect(s.currentToleranceSec).toBe(0);
  });
});

describe('допуск по лучшим выдохам человека', () => {
  const mk = () => {
    const s = new Scorer({ toleranceAdapt: CONFIG.toleranceAdapt, earlyFails: true });
    cycles(40).forEach((c) => s.addCycle(c));
    let i = 0;
    const go = (...devs: number[]) => devs.map((d) => ex(s, i++ * 10 + 4 + d)!.outcome);
    return { s, go };
  };

  it('три выдоха точнее 0,8 — допуск равен худшему из них, без округления до 0,1', () => {
    const { s, go } = mk();
    expect(s.currentToleranceSec).toBe(0.8);
    go(0.434, 0.464);
    expect(s.currentToleranceSec).toBe(0.8);
    go(0.442);
    expect(s.currentToleranceSec).toBeCloseTo(0.464, 6);
  });

  it('три лучших — не обязательно подряд: один сбой счёт не обнуляет', () => {
    const { s, go } = mk();
    go(0.45, 0.45, 0.45);
    go(0.4, 0.6, 0.42, 0.6, 0.41);
    expect(s.currentToleranceSec).toBeCloseTo(0.42, 6);
  });

  it('два сбоя подряд — допуск равен худшему из них; один или через выдох «в ритме» — не меняется', () => {
    const { s, go } = mk();
    go(0.4, 0.4, 0.4);
    go(0.55, 0.3, 0.55);
    expect(s.currentToleranceSec).toBeCloseTo(0.4, 6);
    go(0.5);
    expect(s.currentToleranceSec).toBeCloseTo(0.55, 6);
  });

  it('шире начального не бывает', () => {
    const { s, go } = mk();
    go(0.4, 0.4, 0.4, 2, 1.5);
    expect(s.currentToleranceSec).toBe(0.8);
  });

  it('выдох раньше эталона — сбой, даже на 0,05 с; два таких подряд допуск не меняют', () => {
    const { s, go } = mk();
    go(0.4, 0.4, 0.4);
    expect(go(-0.05, -0.1)).toEqual(['early', 'early']);
    expect(s.currentToleranceSec).toBeCloseTo(0.4, 6);
  });

  it('поспешил и опоздал подряд — допуск по опозданию', () => {
    const { s, go } = mk();
    go(0.4, 0.4, 0.4, -0.05, 0.5);
    expect(s.currentToleranceSec).toBeCloseTo(0.5, 6);
  });

  it('пример целиком: после каждого нового допуска — новая серия', () => {
    const { s, go } = mk();
    go(0.33, 0.44, 0.37);
    expect(s.currentToleranceSec).toBeCloseTo(0.44, 6);
    expect(go(0.35, 0.38, 0.55, 0.39)).toEqual(['ok', 'ok', 'late', 'ok']);
    expect(s.currentToleranceSec).toBeCloseTo(0.39, 6);
    expect(go(0.32, 0.36, 0.4, 0.45)).toEqual(['ok', 'ok', 'late', 'late']);
    expect(s.currentToleranceSec).toBeCloseTo(0.45, 6);
    go(0.35, 0.34); // 0,32 и 0,36 до расширения не в счёт
    expect(s.currentToleranceSec).toBeCloseTo(0.45, 6);
    go(0.37);
    expect(s.currentToleranceSec).toBeCloseTo(0.37, 6);
  });

  it('занятие 28.12: ровное дыхание у своего предела — сигнал не звучит без остановки', () => {
    const devs = [0.465, 0.455, 0.485, 0.465, 0.445, 0.435, 0.425, 0.425, 0.435, 0.445, 0.455, 0.455, 0.485, 0.475, 0.485];
    const run = (loosenToWorst: boolean) => {
      const s = new Scorer({ toleranceAdapt: { ...CONFIG.toleranceAdapt, loosenToWorst }, earlyFails: true });
      cycles(20).forEach((c) => s.addCycle(c));
      return devs.map((d, i) => ex(s, i * 10 + 4 + d)!.outcome).slice(9);
    };
    expect(run(false)).toEqual(Array(6).fill('late')); // как было
    expect(run(true).filter((o) => o === 'late').length).toBeLessThanOrEqual(4);
  });

  it('нерасслышанный цикл между сбоями их не разрывает; результат хранит допуск своего цикла', () => {
    const { s } = mk();
    [0, 1, 2].forEach((i) => ex(s, i * 10 + 4.4));
    expect(s.results.get(2)!.toleranceSec).toBe(0.8);
    ex(s, 34.6);
    s.advance(50);
    expect(s.results.get(4)!.outcome).toBe('missed');
    ex(s, 54.5);
    expect(s.currentToleranceSec).toBeCloseTo(0.6, 6);
  });
});
