import { CONFIG } from './config';
import { goneDevices, listAudioDevices, micProcessed, type AudioDevice } from './devices';
import type { SessionAudio } from './engine';
import { LevelGuide } from './guide';
import { newSeed, planSession, type PlannedCycle } from './sequence';
import { SessionCore, type CoreEvent } from './session-core';
import type { ScorerOptions } from './scoring';
import type { BreathPlayer, Beeper, CycleInfo } from './synth';

/** Что браузер сообщает о микрофоне */
export interface MicState {
  at: number;
  label: string;
  state: string;
  muted: boolean;
  sampleRate?: number;
  processed: boolean;
}

export interface DeviceChange {
  at: number;
  devices: string[];
  microphone: string;
  action: string;
}

export type Meta = { phase: 'warmup' | 'main'; tempoChange: PlannedCycle['tempoChange']; scored: boolean; item?: PlannedCycle; firstMain?: boolean };

export interface LiveOptions {
  minutes: number;
  stepMin: number;
  stepMax: number;
  record: boolean;
  scoring: ScorerOptions;
}

/** Почему занятие нельзя продолжать */
export type DeviceTrouble = { kind: 'gone'; device: AudioDevice } | { kind: 'micEnded' } | { kind: 'micSwitched'; label: string };

/** Подсказка с сигналами: 3 сигнала — ждём — 3 сигнала — ждём — если не исправилось, стоп (когда stop задан) */
export interface Alert {
  text: string;
  stop: string | null;
  t0: number;
  series: number;
  inNotice: boolean;
  showGuide: boolean;
  /** До этого момента отсчёт стоит: человек выбирает микрофон */
  heldUntil: number;
  seenAt: number;
}

/**
 * Ход занятия без привязки к странице: эталон, уровень, оценка, сигналы, смена устройств.
 * Порядок разогрева и надписи — у наследников: LiveSession (index.html) и PracticeSession (/practice/).
 */
export abstract class LiveBase {
  core!: SessionCore;
  events: CoreEvent[] = [];
  state: 'warmup' | 'main' | 'paused' | 'done' = 'warmup';
  zeroCtx = 0;
  seed = newSeed();
  mainQueue: PlannedCycle[];
  /** Циклов разогрева по плану */
  protected warmPlanned: number;
  protected aborted = false;
  protected meta: Meta | null = null;
  protected cycleId = 0;
  protected scheduledMain: { item: PlannedCycle; start: number }[] = [];
  protected lastEnd = 0;
  protected endRec: number | null = null;
  protected warmStartRec: number | null = null;
  protected wakeLock: WakeLockSentinel | null = null;
  alert: Alert | null = null;
  guide = new LevelGuide();
  readonly micLog: MicState[] = [];
  private nextMicCheck = 0;
  readonly deviceLog: DeviceChange[] = [];
  /** Устройства и микрофон, с которыми занятие началось (или продолжилось после паузы) */
  protected devices: AudioDevice[] = [];
  protected micLabel = '';
  private micReopens = 0;
  private checkingDevices = false;
  private checkDevicesAgain = false;

  constructor(
    protected a: SessionAudio,
    protected p: BreathPlayer,
    protected b: Beeper,
    protected o: LiveOptions,
  ) {
    const plan = planSession(this.seed, { warmupSec: CONFIG.warmupSec, mainSec: o.minutes * 60, stepMin: o.stepMin, stepMax: o.stepMax });
    this.warmPlanned = plan.filter((c) => c.phase === 'warmup').length;
    this.mainQueue = plan.filter((c) => c.phase === 'main');
  }

  // ---------- у каждой страницы своё ----------
  protected abstract nextLen(): number | null;
  protected abstract onFrame(): void;
  /** Подсказка появилась или исчезла */
  protected abstract onAlert(al: Alert | null): void;
  /** Подсказка не помогла */
  protected abstract onAlertStop(message: string): void;
  protected abstract onTrouble(t: DeviceTrouble): void;
  protected abstract reopenMic(): Promise<unknown>;
  /** Какая из пропаж важна; по умолчанию — любая */
  protected findLost(gone: AudioDevice[], _now: AudioDevice[]): AudioDevice | null {
    return gone[0] ?? null;
  }
  protected onMicReopened() {}
  protected onMicLogged() {}

  protected log(e: CoreEvent) {
    this.events.push(e);
    return this.core.apply(e);
  }

  /** Создать ядро, запустить отсчёт уровня и эталон. */
  protected async begin(setup: () => void) {
    const a = this.a, p = this.p;
    const hop = Math.round(CONFIG.meterHopSec * a.ctx.sampleRate);
    this.core = new SessionCore(hop, a.ctx.sampleRate, { ...this.o.scoring, earlyFails: true, lagSec: 0 }, true, true);
    setup();
    a.onLevel = (i, rms) => {
      this.core.frame(i, rms);
      this.checkMic();
      this.onFrame();
    };
    await this.rememberDevices();
    this.zeroCtx = await a.start({ hopSec: CONFIG.meterHopSec, hpHz: CONFIG.detectorHpHz, lpHz: CONFIG.detectorLpHz, sections: CONFIG.hpSections, record: this.o.record });
    if (this.aborted) return;
    p.stop();
    this.b.cancel();
    p.lookaheadSec = 1.5;
    p.nextCycleLen = () => this.nextLen();
    p.onCycle = (c) => this.onCycle(c);
    p.onFinished = (endCtx) => (this.endRec = endCtx - this.zeroCtx);
    p.start(a.ctx.currentTime + 0.4);
  }

  protected async keepAwake() {
    try {
      this.wakeLock = await navigator.wakeLock?.request('screen');
      if (this.state === 'done') this.wakeLock?.release().catch(() => {});
    } catch {
      /* не критично */
    }
  }

  protected onCycle(c: CycleInfo) {
    const m = this.meta!;
    const start = c.start - this.zeroCtx;
    if (this.warmStartRec === null) this.warmStartRec = start;
    const cycle = {
      id: this.cycleId++,
      start,
      exhaleStart: c.exhaleStart - this.zeroCtx,
      lengthSec: c.end - c.start,
      tempoChange: m.phase === 'main' ? m.tempoChange : null,
      scored: m.scored,
      phase: m.phase,
    };
    this.log({ at: this.core.lastT, type: 'cycle', cycle });
    this.lastEnd = c.end - this.zeroCtx;
    if (m.item) this.scheduledMain.push({ item: m.item, start });
    return cycle;
  }

  /** Полоска: первые секунды разогрева не в счёт, как и в калибровке */
  protected pushGuide() {
    if (this.warmStartRec !== null && this.core.lastT >= this.warmStartRec + CONFIG.calibSkipSec)
      this.guide.push(this.core.lastT, this.core.db[this.core.db.length - 1], this.core.thresholdDb);
  }

  /** Эталон доиграл до конца */
  protected get played() {
    return this.state === 'main' && this.endRec !== null && this.core.lastT >= this.endRec + 0.7;
  }

  // ---------- микрофон и устройства ----------
  /** Раз в секунду: не сменился ли микрофон. Телефон может переключить его сам. */
  private checkMic() {
    if (this.core.lastT < this.nextMicCheck) return;
    this.nextMicCheck = this.core.lastT + 1;
    const t = this.a.track;
    if (!t) return;
    const s = t.getSettings();
    const now: MicState = { at: this.core.lastT, label: t.label, state: t.readyState, muted: t.muted, sampleRate: s.sampleRate, processed: micProcessed(s) };
    const last = this.micLog[this.micLog.length - 1];
    if (last && JSON.stringify({ ...last, at: 0 }) === JSON.stringify({ ...now, at: 0 })) return;
    this.micLog.push(now);
    this.onMicLogged();
  }

  protected async rememberDevices() {
    this.micLabel = this.a.track?.label ?? '';
    this.devices = await listAudioDevices();
  }

  /**
   * Браузер сообщил о смене устройств или микрофон отключился. Само событие ничего не значит: на iPhone оно приходит и оттого,
   * что мы переключили микрофон. Останавливаемся, только если пропало устройство или нужный микрофон не вернуть.
   */
  async devicesChanged() {
    await this.exclusive(() => this.checkDevices());
  }

  /** Проверка устройств и смена микрофона не должны идти одновременно. false — занято, проверка повторится сама. */
  protected async exclusive(fn: () => Promise<void>): Promise<boolean> {
    if (this.checkingDevices) {
      this.checkDevicesAgain = true;
      return false;
    }
    this.checkingDevices = true;
    try {
      this.checkDevicesAgain = false;
      await fn();
      while (this.checkDevicesAgain) {
        this.checkDevicesAgain = false;
        await this.checkDevices();
      }
    } finally {
      this.checkingDevices = false;
    }
    return true;
  }

  get running() {
    return this.state === 'warmup' || this.state === 'main';
  }

  private async checkDevices() {
    if (!this.running) return;
    let now = await listAudioDevices();
    let gone = goneDevices(this.devices, now);
    if (gone.length) {
      await new Promise((r) => setTimeout(r, CONFIG.deviceGoneWaitSec * 1000));
      now = await listAudioDevices();
      gone = goneDevices(this.devices, now);
    }
    if (!this.running) return;
    const track = this.a.track;
    const log = (action: string) =>
      this.deviceLog.push({ at: this.core.lastT, devices: now.map((d) => `${d.kind}: ${d.label}`), microphone: track?.label ?? '', action });
    const lost = this.findLost(gone, now);
    if (lost) {
      log('стоп: пропало устройство');
      this.onTrouble({ kind: 'gone', device: lost });
      return;
    }
    // пропало постороннее — больше его не ждём; новые устройства помним, чтобы заметить их пропажу
    if (gone.length) this.devices = now;
    const ended = !track || track.readyState !== 'live';
    if (!ended && track.label === this.micLabel) {
      log('продолжаем');
      return;
    }
    if (this.state === 'main' || this.micReopens >= CONFIG.micReopenTries) {
      log('стоп: микрофон');
      this.onTrouble(ended ? { kind: 'micEnded' } : { kind: 'micSwitched', label: track.label });
      return;
    }
    // разогрев: сами возвращаем нужный микрофон; пока он открывается, в запись идёт тишина, часы не сбиваются
    log('включаем микрофон заново');
    this.micReopens++;
    try {
      await this.reopenMic();
    } catch {
      this.onTrouble({ kind: 'micEnded' });
      return;
    }
    this.onMicReopened();
    this.checkDevicesAgain = true;
  }

  // ---------- подсказки с сигналами ----------
  /** inNotice = false: текст уже стоит в надписях экрана, отдельная подсказка не нужна — только сигналы. */
  /** showGuide = false: при шуме полоска не поможет — выдохнуть громче мало. */
  protected startAlert(text: string, stop: string | null, inNotice = true, showGuide = true) {
    if (this.alert || !this.running) return;
    const t = this.core.lastT;
    this.alert = { text, stop, t0: t, series: 1, inNotice, showGuide, heldUntil: -Infinity, seenAt: t };
    this.onAlert(this.alert);
    this.beepSeries();
  }

  protected clearAlert() {
    this.alert = null;
    this.onAlert(null);
  }

  private beepSeries() {
    const now = this.a.ctx.currentTime + 0.02;
    for (let k = 0; k < CONFIG.alertBeeps; k++) this.b.play(now + k * CONFIG.alertBeepGapSec);
  }

  /** Время по часам записи: серия, ожидание, вторая серия, ожидание, стоп. */
  protected tickAlert() {
    const al = this.alert;
    if (!al) return;
    const t = this.core.lastT;
    if (t < al.heldUntil) al.t0 += t - al.seenAt;
    al.seenAt = t;
    const period = (CONFIG.alertBeeps - 1) * CONFIG.alertBeepGapSec + CONFIG.beepSec + CONFIG.alertWaitSec;
    const elapsed = t - al.t0;
    if (al.series < CONFIG.alertSeries && elapsed >= al.series * period) {
      al.series++;
      this.beepSeries();
    } else if (al.series >= CONFIG.alertSeries && elapsed >= al.series * period && al.stop) {
      const msg = al.stop;
      this.clearAlert();
      this.onAlertStop(msg);
    }
  }

  protected async teardown() {
    this.aborted = true;
    this.state = 'done';
    this.p.stop();
    this.a.onLevel = () => {};
    this.clearAlert();
    const chunks = await this.a.stop();
    this.wakeLock?.release().catch(() => {});
    return chunks;
  }
}
