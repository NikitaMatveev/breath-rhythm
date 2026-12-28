import { CONFIG } from './config';

// Оценка сбоев — без звука, только числа. Таблица «Что считается сбоем» из ТЗ.

/** Старые журналы: после стольких «в ритме» подряд задержка подстраивалась (в новых сессиях задержки нет) */
const LAG_ADAPT_AFTER = 3;
/** Старые журналы, допуск по шагам: столько «в ритме» подряд — уже, столько сбоев подряд — шире */
const STEP_TIGHTEN_AFTER = 4;
const STEP_LOOSEN_AFTER = 2;

export interface ToleranceAdapt {
  tightenAfter: number;
  loosenAfter: number;
  /** После сбоев подряд допуск = худший из них; нет поля (журналы 28.12.2026) — лучший */
  loosenToWorst?: boolean;
}

export type Outcome = 'ok' | 'early' | 'late' | 'missed';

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
  /** Задержка, от которой считали отклонение; есть, только если она подстраивается */
  lagSec?: number;
  /** Допуск в этом цикле, ± с; есть, только если он подстраивается */
  toleranceSec?: number;
}

export interface ScorerOptions {
  windowSec?: number;
  toleranceSec?: number;
  /** Любой выдох раньше эталона — «поспешил», допуск действует только на опоздание. Не задано — допуск в обе стороны (журналы до 28.12.2026) */
  earlyFails?: boolean;
  /** Допуск подстраивается по лучшим выдохам человека, начиная с toleranceSec (см. CONFIG.toleranceAdapt) */
  toleranceAdapt?: ToleranceAdapt;
  /** Журналы до 28.12.2026: допуск подстраивается по этим шагам, от широкого к узкому; начинаем с первого. Не задано — постоянный toleranceSec */
  toleranceSteps?: readonly number[];
  /** Ожидаемый момент = начало выдоха эталона + lagSec. В новых сессиях 0; нужна для повтора журналов 17–24.12.2026 */
  lagSec?: number;
  /** Задержка подстраивается под человека в пределах lagMinSec…lagSec. Не задано — постоянная (старые журналы) */
  lagMinSec?: number;
  /** Верхний предел подстройки; не задано — lagSec */
  lagMaxSec?: number;
  /** По скольким последним выдохам считать медиану; не задано — lagAdaptAfter */
  lagWindow?: number;
  /** Попыток на шаг допуска за сессию; не задано — без ограничения */
  toleranceTries?: number;
  /** Сужать допуск, даже если выдохи ещё не укладываются в следующий шаг, а если укладываются — сразу через несколько. Не задано — по-старому (журналы до 25.12.2026) */
  tolerancePush?: boolean;
  /** Сколько ждать подтверждения выдоха после границы, прежде чем решить «не расслышан» */
  finalizeDelaySec?: number;
  promptAfter?: number;
}

export class Scorer {
  readonly windowSec: number;
  /** Начальный допуск */
  readonly toleranceSec: number;
  readonly toleranceSteps: readonly number[] | null;
  readonly earlyFails: boolean;
  readonly toleranceAdapt: ToleranceAdapt | null;
  /** Допуск сейчас, если он подстраивается по лучшим выдохам */
  private adaptedSec: number;
  /** С последней смены допуска: выдохи точнее него и сбои подряд («поспешил» — с минусом), с */
  private better: number[] = [];
  private misses: number[] = [];
  private step = 0;
  /** Реакция в выдохах «в ритме» подряд на этом шаге допуска, с */
  private streak: number[] = [];
  private failRun = 0;
  /** По шагам допуска: сколько раз сорвался и удержался ли хоть раз (STEP_TIGHTEN_AFTER «в ритме» подряд) */
  private drops: number[] = [];
  private held: boolean[] = [];
  /** Начальная задержка */
  readonly lagSec: number;
  readonly lagMinSec: number | null;
  readonly lagMaxSec: number;
  readonly lagWindow: number;
  readonly toleranceTries: number;
  readonly tolerancePush: boolean;
  /** Задержка сейчас */
  currentLagSec: number;
  /** Реакция (выдох − выдох эталона) в последних циклах «в ритме» подряд, с */
  private reactions: number[] = [];
  readonly finalizeDelaySec: number;
  readonly promptAfter: number;
  /** Отсортированы по началу выдоха */
  cycles: ScoreCycle[] = [];
  results = new Map<number, CycleResult>();
  paused = false;
  private missedRun = 0;

  /** Новый результат (для сигнала сбоя) */
  onResult: (r: CycleResult) => void = () => {};
  /** N нерасслышанных оцениваемых циклов подряд (и снова через каждые N, пока дыхание не слышно) */
  onNotHeard: () => void = () => {};
  /** Снова услышан выдох после подсказки «Не слышу дыхание» */
  onHeardAgain: () => void = () => {};
  private prompted = false;

  constructor(o: ScorerOptions = {}) {
    this.windowSec = o.windowSec ?? CONFIG.windowSec;
    this.toleranceSteps = o.toleranceSteps ?? null;
    this.toleranceSec = this.toleranceSteps?.[0] ?? o.toleranceSec ?? CONFIG.toleranceSec;
    this.earlyFails = o.earlyFails ?? false;
    this.toleranceAdapt = o.toleranceAdapt ?? null;
    this.adaptedSec = this.toleranceSec;
    this.lagSec = o.lagSec ?? 0;
    this.lagMinSec = o.lagMinSec ?? null;
    this.lagMaxSec = o.lagMaxSec ?? this.lagSec;
    this.lagWindow = o.lagWindow ?? LAG_ADAPT_AFTER;
    this.toleranceTries = o.toleranceTries ?? Infinity;
    this.tolerancePush = o.tolerancePush ?? false;
    this.currentLagSec = this.lagSec;
    this.finalizeDelaySec = o.finalizeDelaySec ?? CONFIG.minExhaleSec + 0.1;
    this.promptAfter = o.promptAfter ?? CONFIG.notHeardPromptAfter;
  }

  /** Выдох, равный допуску, — «в ритме»: без запаса исход решала бы ошибка округления. Прежние журналы — без запаса */
  private get epsSec() {
    return this.toleranceAdapt?.loosenToWorst ? 1e-6 : 0;
  }

  /** Допуск сейчас */
  get currentToleranceSec() {
    if (this.toleranceAdapt) return this.adaptedSec;
    return this.toleranceSteps?.[this.step] ?? this.toleranceSec;
  }

  /** Допуск меняется во время занятия */
  get toleranceVaries() {
    return this.toleranceAdapt !== null || this.toleranceSteps !== null;
  }

  /** Шаг закрыт до конца сессии: попытки кончились, а удержаться ни разу не вышло. */
  private closed(step: number) {
    return !this.held[step] && (this.drops[step] ?? 0) >= this.toleranceTries;
  }

  /** Допуск, на который больше не пускают в этой сессии, или null */
  get closedToleranceSec(): number | null {
    return this.toleranceSteps?.find((_, i) => this.closed(i)) ?? null;
  }

  addCycle(c: ScoreCycle) {
    this.cycles.push(c);
    this.cycles.sort((a, b) => a.exhaleStart - b.exhaleStart);
  }

  /** Подтверждённый выдох, начавшийся в момент start. */
  exhale(start: number, now: number): CycleResult | null {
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
    const outcome: Outcome = Math.abs(dev) <= this.currentToleranceSec + this.epsSec && !(this.earlyFails && dev < 0) ? 'ok' : dev < 0 ? 'early' : 'late';
    const r = this.decide({
      cycleId: best.id,
      outcome,
      deviation: dev,
      far: Math.abs(dev) > this.windowSec,
      exhaleAt: start,
      decidedAt: now,
      scored: best.scored,
      ...(this.lagMinSec === null ? {} : { lagSec: this.currentLagSec }),
      ...(this.toleranceVaries ? { toleranceSec: this.currentToleranceSec } : {}),
    });
    this.adaptLag(r, start - best.exhaleStart);
    if (this.toleranceAdapt) this.adaptToBest(r, this.toleranceAdapt);
    else this.adaptTolerance(r, start - best.exhaleStart);
    return r;
  }

  /** Несколько раз подряд «в ритме» — ожидаемый момент сдвигается к обычной реакции человека. Сбой начинает счёт заново. */
  private adaptLag(r: CycleResult, reaction: number) {
    if (this.lagMinSec === null || !r.scored) return;
    if (r.outcome !== 'ok') {
      this.reactions = [];
      return;
    }
    this.reactions.push(reaction);
    if (this.reactions.length > this.lagWindow) this.reactions.shift();
    if (this.reactions.length < LAG_ADAPT_AFTER) return;
    const median = [...this.reactions].sort((a, b) => a - b)[Math.floor(this.reactions.length / 2)];
    this.currentLagSec = Math.min(this.lagMaxSec, Math.max(this.lagMinSec, median));
  }

  /**
   * Допуск по лучшим выдохам: несколько выдохов точнее допуска (можно не подряд) — допуск = худший из них;
   * сбои подряд — допуск = худшее из опозданий среди них (loosenToWorst), не шире начального. «Поспешил» — тоже сбой, но на сколько
   * расширить, не говорит: если поспешили все, допуск прежний. После каждой смены допуска счёт начинается заново.
   * Нерасслышанные циклы ничего не меняют.
   */
  private adaptToBest(r: CycleResult, a: ToleranceAdapt) {
    if (!r.scored || r.deviation === null) return;
    const dev = r.deviation;
    let to = this.adaptedSec;
    if (r.outcome === 'ok') {
      this.misses = [];
      if (dev < 0 || dev >= this.adaptedSec - this.epsSec) return;
      this.better.push(dev);
      if (this.better.length < a.tightenAfter) return;
      to = Math.max(...this.better);
    } else {
      this.misses.push(dev);
      if (this.misses.length < a.loosenAfter) return;
      const late = this.misses.filter((d) => d > 0);
      this.misses = [];
      if (!late.length) return;
      to = Math.min(this.toleranceSec, a.loosenToWorst ? Math.max(...late) : Math.min(...late));
    }
    this.adaptedSec = to;
    this.better = [];
  }

  /** Журналы до 28.12.2026. Несколько точных выдохов подряд — допуск уже; сбои подряд — шире. Нерасслышанные циклы ничего не меняют. */
  private adaptTolerance(r: CycleResult, reaction: number) {
    if (!this.toleranceSteps || !r.scored) return;
    if (r.outcome !== 'ok') {
      this.streak = [];
      if (++this.failRun >= STEP_LOOSEN_AFTER) {
        this.failRun = 0;
        if (this.step > 0) {
          this.drops[this.step] = (this.drops[this.step] ?? 0) + 1;
          this.step--;
        }
      }
      return;
    }
    this.failRun = 0;
    this.streak.push(reaction);
    if (this.streak.length > STEP_TIGHTEN_AFTER) this.streak.shift();
    if (this.streak.length < STEP_TIGHTEN_AFTER) return;
    this.held[this.step] = true;
    const open = (step: number) => step < this.toleranceSteps!.length && !this.closed(step);
    const fits = (step: number) => this.streak.every((x) => Math.abs(x - this.currentLagSec) <= this.toleranceSteps![step]);
    let to = this.step + 1;
    if (!open(to)) return;
    if (this.tolerancePush) {
      // сразу на самый узкий шаг, где все эти выдохи были бы «в ритме»; нет такого — всё равно на шаг уже
      while (open(to + 1) && fits(to + 1)) to++;
    } else if (!fits(to)) return;
    this.step = to;
    this.streak = [];
  }

  /** Время идёт: закрывает циклы, к которым выдох уже не может относиться → «не расслышан». */
  advance(now: number) {
    for (let i = 0; i < this.cycles.length; i++) {
      const c = this.cycles[i];
      if (this.results.has(c.id)) continue;
      if (now - this.boundary(i) < this.finalizeDelaySec) break;
      this.decide({ cycleId: c.id, outcome: 'missed', deviation: null, far: false, exhaleAt: null, decidedAt: now, scored: c.scored });
    }
  }

  /** Ожидаемый момент начала выдоха человека. */
  private target(c: ScoreCycle) {
    return c.exhaleStart + this.currentLagSec;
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
      } else {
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
