import { CONFIG } from './config';

/** Детерминированный генератор случайных чисел (mulberry32): одно зерно — одна последовательность. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function newSeed(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

export interface PlannedCycle {
  index: number;
  phase: 'warmup' | 'main';
  /** Начало цикла (вдоха) от начала сессии, с */
  start: number;
  lengthSec: number;
  /** Начало выдоха от начала сессии, с */
  exhaleStart: number;
  /** С этого цикла начался новый темп */
  tempoChange: null | 'faster' | 'slower';
}

export interface PlanOptions {
  warmupSec: number;
  mainSec: number;
  warmupCycleSec?: number;
  cycleMin?: number;
  cycleMax?: number;
  changeEveryMin?: number;
  changeEveryMax?: number;
  stepMin?: number;
  stepMax?: number;
  /** Выдох, с: начало выдоха = конец цикла − выдох */
  exhaleSec?: number;
  /** Доля времени основной части на длинных паузах (цикл длиннее середины диапазона) */
  longShare?: number;
  /** Длина цикла разогрева может быть продлена: сколько дополнительных циклов разогрева */
  extraWarmupCycles?: number;
}

/** Вся последовательность циклов строится до старта из зерна. */
export function planSession(seed: number, o: PlanOptions): PlannedCycle[] {
  const warmLen = o.warmupCycleSec ?? CONFIG.warmupCycleSec;
  const min = o.cycleMin ?? CONFIG.cycleMinSec;
  const max = o.cycleMax ?? CONFIG.cycleMaxSec;
  const eMin = o.changeEveryMin ?? CONFIG.changeEveryMin;
  const eMax = o.changeEveryMax ?? CONFIG.changeEveryMax;
  const sMin = o.stepMin ?? CONFIG.stepMinSec;
  const sMax = o.stepMax ?? CONFIG.stepMaxSec;
  const exSec = o.exhaleSec ?? CONFIG.exhaleSec;
  const r = rng(seed);
  const between = (a: number, b: number) => a + r() * (b - a);
  const intBetween = (a: number, b: number) => a + Math.floor(r() * (b - a + 1));

  const out: PlannedCycle[] = [];
  let t = 0;
  const push = (phase: PlannedCycle['phase'], len: number, change: PlannedCycle['tempoChange']) => {
    out.push({ index: out.length, phase, start: t, lengthSec: len, exhaleStart: t + len - exSec, tempoChange: change });
    t += len;
  };

  const warmCount = Math.max(1, Math.round(o.warmupSec / warmLen)) + (o.extraWarmupCycles ?? 0);
  for (let i = 0; i < warmCount; i++) push('warmup', warmLen, null);

  const mainStart = t;
  let len = Math.min(max, Math.max(min, warmLen));
  // Баланс длинных и коротких пауз по времени. Цикл с длинной паузой и длится дольше, поэтому при равных шансах
  // длинные паузы занимают ~58% времени. Планировщик следит за долей и подталкивает к нужной.
  const target = o.longShare ?? CONFIG.longPauseShare;
  const mid = (min + max) / 2;
  let longT = 0, shortT = 0;
  const share = () => (longT + shortT > 0 ? longT / (longT + shortT) : target);
  const changeTempo = (): PlannedCycle['tempoChange'] => {
    // шаг не больше, чем позволяет диапазон хотя бы в одну сторону
    const room = Math.max(max - len, len - min);
    const step = Math.min(between(sMin, sMax), room);
    const pDown = share() >= target ? 1 - BALANCE_PUSH : BALANCE_PUSH;
    let dir = r() < pDown ? -1 : 1;
    if (len + dir * step > max + 1e-9 || len + dir * step < min - 1e-9) dir = -dir;
    const next = Math.round((len + dir * step) * 100) / 100;
    const c = next < len ? 'faster' : 'slower';
    len = next;
    return c;
  };
  // Первая смена — сразу на старте основной части: ровный темп только на разогреве.
  // Перебор длинных: длинная пауза держится меньше всего, короткая — дольше всего. Иначе — случайно.
  const hold = () => {
    const over = share() >= target;
    if (len > mid && over) return eMin;
    if (len < mid && over) return eMax;
    return intBetween(eMin, eMax);
  };
  let change = changeTempo();
  let left = hold();
  while (t - mainStart < o.mainSec) {
    if (len > mid) longT += len;
    else if (len < mid) shortT += len;
    push('main', len, change);
    change = null;
    if (--left === 0) {
      change = changeTempo();
      left = hold();
    }
  }
  return out;
}

/** Вероятность шага «в нужную сторону» — меньше 1, чтобы направление оставалось непредсказуемым. */
const BALANCE_PUSH = 0.25;
