import { CONFIG } from './config';

// Оценка сбоев — без звука, только числа. Таблица «Что считается сбоем» из ТЗ.

/**
 * early — только в журналах до 22.12.2026 (ignoreEarly = false).
 * skipped — в цикле был только ранний звук (сглатывание или ранний выдох): не сбой и не «не расслышан», в итог не идёт.
 */
export type Outcome = 'ok' | 'early' | 'late' | 'missed' | 'skipped';

export interface ScoreCycle {
  id: number;
  /** Начало цикла (вдоха), с */
  start: number;
  /** Начало выдоха эталона, с */
  exhaleStart: number;
  lengthSec: number;
  tempoChange: null | 'faster' | 'slower';
  /** false — разогрев или первые циклы после паузы: результат не идёт в итог и без сигнала */
  scored: boolean;
}

export interface CycleResult {
  cycleId: number;
  outcome: Outcome;
  /** Отклонение начала выдоха человека от ожидаемого момента (эталон + lagSec), с: + позже, − раньше */
  deviation: number | null;
  /** Выдох был вне всех окон («далеко») */
  far: boolean;
  exhaleAt: number | null;
  decidedAt: number;
  scored: boolean;
}

export interface ScorerOptions {
  windowSec?: number;
  toleranceSec?: number;
  /** Постоянная задержка распознанного выдоха, с: ожидаемый момент = начало выдоха эталона + lagSec */
  lagSec?: number;
  /** Звук раньше допуска не занимает цикл: «поспешил» не отслеживается */
  ignoreEarly?: boolean;
  /** Сколько ждать подтверждения выдоха после границы, прежде чем решить «не расслышан» */
  finalizeDelaySec?: number;
  promptAfter?: number;
}

export class Scorer {
  readonly windowSec: number;
  readonly toleranceSec: number;
  readonly lagSec: number;
  readonly ignoreEarly: boolean;
  readonly finalizeDelaySec: number;
  readonly promptAfter: number;
  /** Отсортированы по началу выдоха */
  cycles: ScoreCycle[] = [];
  results = new Map<number, CycleResult>();
  paused = false;
  private missedRun = 0;
  /** Ранний звук в цикле, у которого ещё нет результата: id цикла → начало звука */
  private earlySound = new Map<number, number>();

  /** Новый результат (для сигнала сбоя) */
  onResult: (r: CycleResult) => void = () => {};
  /** N нерасслышанных оцениваемых циклов подряд (и снова через каждые N, пока дыхание не слышно) */
  onNotHeard: () => void = () => {};
  /** Снова услышан выдох после подсказки «Не слышу дыхание» */
  onHeardAgain: () => void = () => {};
  private prompted = false;

  constructor(o: ScorerOptions = {}) {
    this.windowSec = o.windowSec ?? CONFIG.windowSec;
    this.toleranceSec = o.toleranceSec ?? CONFIG.toleranceSec;
    this.lagSec = o.lagSec ?? CONFIG.lagSec;
    this.ignoreEarly = o.ignoreEarly ?? CONFIG.ignoreEarly;
    this.finalizeDelaySec = o.finalizeDelaySec ?? CONFIG.minExhaleSec + 0.1;
    this.promptAfter = o.promptAfter ?? CONFIG.notHeardPromptAfter;
  }

  addCycle(c: ScoreCycle) {
    this.cycles.push(c);
    this.cycles.sort((a, b) => a.exhaleStart - b.exhaleStart);
  }

  /** Подтверждённый выдох, начавшийся в момент start; gapSec — сколько перед ним было тихо. */
  exhale(start: number, now: number, gapSec = Infinity): CycleResult | null {
    if (this.paused || !this.cycles.length) return null;
    let best: ScoreCycle | null = null;
    let bestD = Infinity;
    for (const c of this.cycles) {
      const d = Math.abs(start - this.target(c));
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    if (!best) return null;
    // В окне или «далеко» — результат получает ближайший цикл, если у него ещё нет результата.
    // Окна соседних циклов не пересекаются, поэтому ближайший цикл — это и цикл, в окне которого выдох.
    if (this.results.has(best.id)) return null;
    const dev = start - this.target(best);
    if (this.ignoreEarly) {
      const early = this.earlySound.has(best.id);
      // Ранний выдох с провалом громкости — всё ещё тот же выдох, а не опоздание.
      if (early && gapSec < CONFIG.earlyJoinGapSec) return null;
      if (dev < -this.toleranceSec) {
        if (!early) this.earlySound.set(best.id, start);
        return null;
      }
    }
    const outcome: Outcome = Math.abs(dev) <= this.toleranceSec ? 'ok' : dev < 0 ? 'early' : 'late';
    return this.decide({
      cycleId: best.id,
      outcome,
      deviation: dev,
      far: Math.abs(dev) > this.windowSec,
      exhaleAt: start,
      decidedAt: now,
      scored: best.scored,
    });
  }

  /** Время идёт: закрывает циклы, к которым выдох уже не может относиться → «не расслышан». */
  advance(now: number) {
    for (let i = 0; i < this.cycles.length; i++) {
      const c = this.cycles[i];
      if (this.results.has(c.id)) continue;
      if (now - this.boundary(i) < this.finalizeDelaySec) break;
      const early = this.earlySound.get(c.id);
      this.decide({
        cycleId: c.id,
        outcome: early === undefined ? 'missed' : 'skipped',
        deviation: early === undefined ? null : early - this.target(c),
        far: false,
        exhaleAt: early ?? null,
        decidedAt: now,
        scored: c.scored,
      });
    }
  }

  /** Ожидаемый момент начала выдоха человека. */
  private target(c: ScoreCycle) {
    return c.exhaleStart + this.lagSec;
  }

  /** После этой точки любой выдох ближе к следующему циклу, чем к этому. */
  private boundary(i: number) {
    const c = this.target(this.cycles[i]), next = this.cycles[i + 1];
    return next ? Math.max(c + this.windowSec, (c + this.target(next)) / 2) : c + this.windowSec;
  }

  private decide(r: CycleResult): CycleResult {
    this.results.set(r.cycleId, r);
    if (r.scored) {
      if (r.outcome === 'missed') {
        if (++this.missedRun >= this.promptAfter) {
          this.missedRun = 0;
          this.prompted = true;
          this.onNotHeard();
        }
      } else if (r.outcome !== 'skipped') {
        // skipped счёт не меняет: сглатывание не доказывает, что дыхание слышно
        this.missedRun = 0;
        if (this.prompted) {
          this.prompted = false;
          this.onHeardAgain();
        }
      }
    }
    this.onResult(r);
    return r;
  }

  /** Пауза: циклы, которые ещё не начались или не получили результат, отменяются. */
  pause(t: number) {
    this.paused = true;
    this.missedRun = 0;
    this.prompted = false;
    this.dropUndecided(t);
  }

  resume() {
    this.paused = false;
  }

  /** Стоп посреди сессии: в итог идут только решённые циклы. */
  stop(t: number) {
    this.dropUndecided(t);
  }

  private dropUndecided(t: number) {
    this.cycles = this.cycles.filter((c) => {
      const keep = c.start <= t && this.results.has(c.id);
      if (!keep) this.results.delete(c.id);
      return keep;
    });
  }

  /** Результаты оцениваемых циклов по порядку. */
  scoredResults(): (CycleResult & { cycle: ScoreCycle })[] {
    return this.cycles
      .filter((c) => c.scored && this.results.has(c.id))
      .map((c) => ({ ...this.results.get(c.id)!, cycle: c }));
  }
}

export interface Summary {
  total: number;
  heard: number;
  fails: number;
  early: number;
  late: number;
  far: number;
  ok: number;
  notHeard: number;
  longestStreak: number;
  unreliable: boolean;
}

export function summarize(rs: { outcome: Outcome; far: boolean }[]): Summary {
  let streak = 0, longest = 0;
  const s: Summary = { total: rs.length, heard: 0, fails: 0, early: 0, late: 0, far: 0, ok: 0, notHeard: 0, longestStreak: 0, unreliable: false };
  for (const r of rs) {
    if (r.outcome === 'missed') {
      s.notHeard++;
      continue; // не прерывает и не удлиняет серию
    }
    if (r.outcome === 'skipped') continue;
    s.heard++;
    if (r.outcome === 'ok') {
      s.ok++;
      longest = Math.max(longest, ++streak);
    } else {
      s.fails++;
      if (r.outcome === 'early') s.early++;
      else s.late++;
      if (r.far) s.far++;
      streak = 0;
    }
  }
  s.longestStreak = longest;
  s.unreliable = rs.length > 0 && s.notHeard / rs.length > CONFIG.unreliableNotHeardShare;
  return s;
}
