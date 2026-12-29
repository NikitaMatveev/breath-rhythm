import { CONFIG } from './config';

// Переходы между экранами занятия на /practice/ — без звука и страницы, только время и числа.

const P = CONFIG.practice;
/** Звук подтверждается через minExhaleSec после начала: раньше этого цикл не судим */
const CONFIRM_SEC = CONFIG.minExhaleSec + 0.1;

export interface FlowCycle {
  start: number;
  exhaleStart: number;
  end: number;
}

export type WarmupScreen = 'follow' | 'purse' | 'rhythm' | 'notHeard' | 'noisy' | 'great' | 'signal' | 'close';
export type StopReason = 'notHeard' | 'noisy' | 'headphones' | 'mic' | 'left';

export interface WarmupHost {
  /** Начала звуков, похожих на выдох, и зазор над фоном на отрезке */
  listen(from: number, to: number): { starts: number[]; marginDb: number };
  onScreen(s: WarmupScreen): void;
  /** Дыхание слышно: порог — по отрезку от from до текущего момента */
  onHeard(from: number): void;
  /** Пора дать послушать сигнал сбоя */
  onSignal(): void;
  onStop(r: StopReason): void;
}

/** Разогрев: экраны 3–7 из ТЗ. */
export class WarmupFlow {
  screen: WarmupScreen = 'follow';
  /** Когда появилось «закройте глаза» */
  closeAt = Infinity;
  private cycles: FlowCycle[] = [];
  private judged = 0;
  /** Отсюда слушаем: начало разогрева или последняя смена микрофона */
  private since = -Infinity;
  private screenAt = 0;
  private listenAt = 0;
  private silentFrom: number | null = null;
  /** «Шумно» — из-за речи (звуков много), а не тишины */
  private speech = false;
  private stopped = false;

  constructor(private host: WarmupHost, private closeExhales: number) {}

  addCycle(c: FlowCycle) {
    this.cycles.push(c);
  }

  /** Идёт проверка «слышно ли» */
  get listening() {
    return this.screen === 'purse' || this.screen === 'rhythm' || this.screen === 'notHeard' || this.screen === 'noisy';
  }

  /** Следующий цикл эталона — уже тренировка */
  get mainReady() {
    return this.screen === 'close' && this.cycles.filter((c) => c.exhaleStart >= this.closeAt).length >= this.closeExhales;
  }

  /** Микрофон сменили: всё услышанное раньше не считается. */
  restart(t: number) {
    this.since = t;
    if (!this.listening) return;
    this.listenAt = t;
    this.silentFrom = null;
    this.go('purse', t);
  }

  /** lastGoodAt — когда звук последний раз держался не ниже отметки на полоске */
  tick(t: number, lastGoodAt: number) {
    if (this.stopped) return;
    if (this.screen === 'follow' && this.cycles.length > P.followCycles && t >= this.cycles[P.followCycles].start) {
      this.listenAt = t;
      this.go('purse', t);
    }
    while (this.judged < this.cycles.length && t >= this.cycles[this.judged].end + CONFIRM_SEC) {
      if (this.listening) this.judge(this.judged, t);
      this.judged++;
    }
    if (this.listening) this.tickListening(t, lastGoodAt);
    else if (this.screen === 'great' && t - this.screenAt >= CONFIG.introStepSec) {
      this.go('signal', t);
      this.host.onSignal();
    } else if (this.screen === 'signal' && t - this.screenAt >= Math.max(CONFIG.introStepSec, 2 * CONFIG.beepSec + P.signalGapSec + 1)) {
      this.go('close', t);
      this.closeAt = t;
    }
  }

  private go(s: WarmupScreen, t: number, speech = false) {
    this.speech = speech;
    this.screenAt = t;
    if (s === this.screen) return;
    this.screen = s;
    this.host.onScreen(s);
  }

  private stop(r: StopReason) {
    this.stopped = true;
    this.host.onStop(r);
  }

  /** Цикл i закончился: судим по нему и предыдущим. */
  private judge(i: number, t: number) {
    // выдохи первого экрана тоже считаются, но хотя бы один цикл человек видит просьбу про губы
    const last = this.cycles.slice(Math.max(0, i + 1 - P.heardCycles), i + 1);
    if (i < P.followCycles || last.length < P.heardCycles || last[0].start < this.since) return;
    const from = last[0].start;
    const { starts, marginDb } = this.host.listen(from, t);
    const sounds = last.map((c) => (marginDb < CONFIG.calibMinMarginDb ? [] : starts.filter((s) => s >= c.start && s < c.end)));
    const inRhythm = (c: FlowCycle, k: number) =>
      sounds[k].length < P.speechSounds && sounds[k].some((s) => Math.abs(s - c.exhaleStart) <= P.rhythmSec);
    if (last.every(inRhythm)) {
      this.go('great', t);
      this.host.onHeard(from);
      return;
    }
    if (sounds.every((s) => s.length >= P.speechSounds)) {
      if (!(this.screen === 'noisy' && this.speech)) this.go('noisy', t, true);
      return;
    }
    if (this.screen === 'noisy' && this.speech && sounds[sounds.length - 1].length < P.speechSounds) {
      this.go('purse', t);
      return;
    }
    if (this.screen !== 'purse' && this.screen !== 'rhythm') return;
    const whole = this.cycles.slice(0, i + 1).filter((c) => c.start >= this.screenAt - 0.05).length;
    if (whole < P.notHeardCycles) return;
    if (sounds.some((s) => !s.length)) {
      this.silentFrom ??= t;
      this.go('notHeard', t);
    } else if (sounds.every((s) => s.length < P.speechSounds)) this.go('rhythm', t); // слышно, но не в ритме: «не слышу» было бы неправдой
  }

  private tickListening(t: number, lastGoodAt: number) {
    const quiet = this.screen === 'notHeard' || (this.screen === 'noisy' && !this.speech);
    if (quiet && lastGoodAt > this.screenAt) this.go('purse', t);
    else if (quiet && t - Math.max(this.silentFrom!, lastGoodAt) >= P.silentStopSec) this.stop('notHeard');
    else if (this.screen === 'notHeard' && t - this.screenAt >= P.noisyAfterSec) this.go('noisy', t);
    if (!this.stopped && t - this.listenAt >= P.listenMaxSec) this.stop(this.speech || this.screen === 'rhythm' ? 'noisy' : 'notHeard');
  }
}

/** Речь и музыка с закрытыми глазами: много звуков за цикл. По одному вызову на закончившийся цикл. */
export class SpeechWatch {
  private run = 0;
  private waited: number | null = null;

  /** 'start' — показать подсказку, 'clear' — убрать, 'stop' — не исправилось */
  cycle(sounds: number): 'start' | 'clear' | 'stop' | null {
    if (sounds < P.speechSounds) {
      const was = this.waited !== null;
      this.reset();
      return was ? 'clear' : null;
    }
    if (this.waited !== null) return ++this.waited >= P.speechWaitCycles ? 'stop' : null;
    if (++this.run < P.speechCycles) return null;
    this.waited = 0;
    return 'start';
  }

  reset() {
    this.run = 0;
    this.waited = null;
  }
}
