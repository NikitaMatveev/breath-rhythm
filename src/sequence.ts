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
  const changeTempo = (): PlannedCycle['tempoChange'] => {
    // шаг не больше, чем позволяет диапазон хотя бы в одну сторону
    const room = Math.max(max - len, len - min);
    const step = Math.min(between(sMin, sMax), room);
    let dir = r() < 0.5 ? -1 : 1;
    if (len + dir * step > max + 1e-9 || len + dir * step < min - 1e-9) dir = -dir;
    const next = Math.round((len + dir * step) * 100) / 100;
    const c = next < len ? 'faster' : 'slower';
    len = next;
    return c;
  };
  // Первая смена — сразу на старте основной части: ровный темп только на разогреве.
  let change = changeTempo();
  let left = intBetween(eMin, eMax);
  while (t - mainStart < o.mainSec) {
    push('main', len, change);
    change = null;
    if (--left === 0) {
      left = intBetween(eMin, eMax);
      change = changeTempo();
    }
  }
  return out;
}
