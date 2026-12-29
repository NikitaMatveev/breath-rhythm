import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/config';
import { SpeechWatch, WarmupFlow, type StopReason, type WarmupScreen } from '../src/practice-flow';
import { SessionCore, replay, type CoreEvent } from '../src/session-core';
import { closeEyesExhales, planSession } from '../src/sequence';

const CY = CONFIG.warmupCycleSec;
const EX = CY - CONFIG.exhaleSec;

/** Разогрев на модели: sounds(k) — когда в цикле k начинались звуки (от начала цикла), margin — слышен ли он вообще. */
function run(sounds: (k: number) => number[], o: { until?: number; close?: number; restartAt?: number } = {}) {
  const log: [number, WarmupScreen][] = [];
  let stop: [number, StopReason] | null = null, heardFrom: number | null = null, signals = 0, mainAt: number | null = null, now = 0;
  const all: number[] = [];
  const flow = new WarmupFlow(
    {
      listen: (from, to) => {
        const starts = all.filter((s) => s >= from && s < to - CONFIG.minExhaleSec);
        return { starts, marginDb: starts.length ? 15 : 2 };
      },
      onScreen: (s) => log.push([Math.round(now * 10) / 10, s]),
      onHeard: (from) => (heardFrom = from),
      onSignal: () => signals++,
      onStop: (r) => (stop = [now, r]),
    },
    o.close ?? 3,
  );
  let next = 0, good = -Infinity, restarted = false;
  for (let i = 0; i < (o.until ?? 200) * 20 && !stop && mainAt === null; i++) {
    now = i / 20;
    if (now >= next * CY - 1.5) {
      if (flow.mainReady) {
        mainAt = next * CY;
        break;
      }
      flow.addCycle({ start: next * CY, exhaleStart: next * CY + EX, end: (next + 1) * CY });
      all.push(...sounds(next).map((s) => next * CY + s));
      next++;
    }
    if (all.some((s) => now >= s + 0.5 && now < s + 1)) good = now;
    if (o.restartAt && !restarted && now >= o.restartAt) {
      restarted = true;
      flow.restart(now);
    }
    flow.tick(now, good);
  }
  return { log, screens: log.map((x) => x[1]), stop: stop as [number, StopReason] | null, heardFrom, signals, mainAt };
}
const breath = [EX + 0.4];

describe('разогрев', () => {
  it('обычный путь: 4 → 5 → 6 → 7 → тренировка', () => {
    const r = run(() => breath, { close: 4 });
    expect(r.screens).toEqual(['purse', 'great', 'signal', 'close']);
    expect(r.log[0][0]).toBe(16); // первые 2 дыхания — «Follow my breathing rhythm»
    expect(r.log[1][0]).toBeCloseTo(24.6, 0);
    expect(r.heardFrom).toBe(8); // порог — по двум последним циклам
    expect(r.signals).toBe(1);
    // «закройте глаза» на 34,6-й секунде, до тренировки — ровно 4 выдоха эталона
    expect(r.mainAt).toBe(64);
  });
  it('выдох чуть раньше и на 0,8 с позже эталона — в ритме, на 1 с позже — нет', () => {
    expect(run((k) => [EX + (k % 2 ? -0.7 : 0.75)]).screens).toContain('great');
    expect(run(() => [EX + 1]).screens).not.toContain('great');
  });
  it('громкий вдох не считается за второй выдох и не мешает', () => {
    const r = run((k) => (k < 2 ? [] : [0.2, EX + 0.4]));
    expect(r.log.find((x) => x[1] === 'great')![0]).toBeCloseTo(32.6, 0);
  });
  it('тишина: 4а через 2 цикла, 4б через 15 с, стоп через 60 с', () => {
    const r = run(() => []);
    expect(r.screens).toEqual(['purse', 'notHeard', 'noisy']);
    expect(r.log[1][0]).toBeCloseTo(32.6, 0);
    expect(r.log[2][0] - r.log[1][0]).toBeCloseTo(15, 0);
    expect(r.stop![1]).toBe('notHeard');
    expect(r.stop![0] - r.log[1][0]).toBeCloseTo(60, 0);
  });
  it('после 4а задышал правильно — «шумно» не показываем', () => {
    const r = run((k) => (k < 4 ? [] : breath));
    expect(r.screens).toEqual(['purse', 'notHeard', 'purse', 'great', 'signal', 'close']);
  });
  it('с 4б — тоже сразу обратно', () => {
    expect(run((k) => (k < 6 ? [] : breath)).screens).toEqual(['purse', 'notHeard', 'noisy', 'purse', 'great', 'signal', 'close']);
  });
  it('слышно через раз — подсказка есть, и разогрев не бесконечный', () => {
    const r = run((k) => (k % 2 ? breath : []));
    expect(r.screens).toContain('notHeard');
    expect(r.screens).not.toContain('great');
    expect(r.stop![0]).toBeCloseTo(16 + CONFIG.practice.listenMaxSec, 0);
  });
  it('слышно, но не в ритме — просим следовать ритму, а не «не слышу»', () => {
    const r = run((k) => (k < 5 ? [1.5] : breath));
    expect(r.screens.slice(0, 3)).toEqual(['purse', 'rhythm', 'great']);
  });
  it('речь: не «отлично», а «шумно»; стихла — продолжаем', () => {
    const talk = [0.3, 2, 3.5, EX + 0.3, 6];
    const r = run(() => talk);
    expect(r.screens).toEqual(['purse', 'noisy']);
    expect(r.stop![1]).toBe('noisy');
    expect(run((k) => (k < 5 ? talk : breath)).screens).toEqual(['purse', 'noisy', 'purse', 'great', 'signal', 'close']);
  });
  it('сменили микрофон — прежние выдохи не считаются', () => {
    const r = run(() => breath, { restartAt: 20 });
    expect(r.heardFrom).toBe(24);
  });
});

describe('три звука за цикл на тренировке', () => {
  const feed = (...n: number[]) => {
    const w = new SpeechWatch();
    return n.map((x) => w.cycle(x));
  };
  it('два цикла подряд — подсказка; тихий цикл её убирает', () => {
    expect(feed(3, 1, 4, 3, 2)).toEqual([null, null, null, 'start', 'clear']);
  });
  it('дыхание с громким вдохом (2 звука) не срабатывает', () => {
    expect(feed(2, 2, 2, 2)).toEqual([null, null, null, null]);
  });
  it('ждём два полных цикла, потом стоп', () => {
    expect(feed(3, 3, 3, 3)).toEqual([null, 'start', null, 'stop']);
  });
});

describe('число выдохов до тренировки', () => {
  it('3–6, все встречаются, по зерну повторяется', () => {
    const got = Array.from({ length: 500 }, (_, s) => closeEyesExhales(s));
    expect([...new Set(got)].sort()).toEqual([3, 4, 5, 6]);
    expect(closeEyesExhales(42)).toBe(closeEyesExhales(42));
  });
  it('последовательность у прежних зёрен та же', () => {
    const o = { warmupSec: 64, mainSec: 120 };
    const before = JSON.stringify(planSession(42, o));
    closeEyesExhales(42);
    expect(JSON.stringify(planSession(42, o))).toBe(before);
  });
});

describe('порог по двум выдохам — в ядре', () => {
  const RATE = 8000, HOP = 80;
  /** Шум −60 дБ и выдохи в ритме; amp меняется — другой микрофон */
  function sound(sec: number, amp: (t: number) => number) {
    let a = 1;
    const x = new Float32Array(sec * RATE);
    for (let i = 0; i < x.length; i++) {
      a = (a * 48271) % 2147483647;
      const t = i / RATE, p = t % CY;
      x[i] = Math.round((a / 2147483647 - 0.5) * (p > EX + 0.3 && p < CY - 0.3 ? amp(t) : 0.002) * 32768) / 32768;
    }
    return x;
  }
  const at = (t: number) => Math.round(t / 0.01) * 0.01 + 0.005;
  const J = { hop: HOP, hpHz: 0, sections: 2, noiseAdapt: true, exhaleAdapt: true, earlyFails: true, toleranceSec: 0.8 };
  const cyc = (k: number): CoreEvent => ({ at: -1, type: 'cycle', cycle: { id: k, start: k * CY, exhaleStart: k * CY + EX, lengthSec: CY, tempoChange: null, scored: k > 2, phase: k > 2 ? 'main' : 'warmup' } });
  it('2 выдоха хватает с minExhales: 2, а без него — по-прежнему нужно 4', () => {
    const x = sound(17, () => 0.05);
    const core = (minExhales?: number) => {
      const c: SessionCore = replay({ ...J, events: [cyc(0), cyc(1)] }, x, RATE);
      c.apply({ at: c.lastT, type: 'calib', from: 0, minExhales });
      return c.calibs[0].ok;
    };
    expect(core(2)).toBe(true);
    expect(core()).toBe(false);
  });
  it('после смены микрофона порог ищется заново, повтор это понимает', () => {
    const x = sound(48, (t) => (t < 24 ? 0.2 : 0.02));
    const first = replay({ ...J, events: Array.from({ length: 6 }, (_, k) => cyc(k)) }, x, RATE);
    const T = first.t; // настоящие метки шагов
    const near = (t: number) => T.find((v) => v >= at(t))!;
    const events: CoreEvent[] = [
      ...Array.from({ length: 6 }, (_, k) => cyc(k)),
      { at: near(16.6), type: 'calib', from: 0, minExhales: 2 },
      { at: near(24), type: 'mic' },
      { at: near(32.6), type: 'calib', from: 24.1, minExhales: 1 },
    ];
    const core = replay({ ...J, events }, x, RATE);
    expect(core.calibs.map((c) => c.ok)).toEqual([true, true]);
    expect(core.calibs[1].calib.thresholdDb).toBeLessThan(core.calibs[0].calib.thresholdDb - 3);
    expect(core.detections.filter((d) => d.start > 33)).toHaveLength(2);
  });
});
