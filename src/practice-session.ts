import { CONFIG } from './config';
import type { AudioDevice } from './devices';
import type { SessionAudio } from './engine';
import { LevelGuide } from './guide';
import { LiveBase, type Alert, type DeviceTrouble } from './live';
import { isWiredHeadset, lostDevice, type Platform } from './mic-pick';
import { SpeechWatch, WarmupFlow, type FlowCycle, type StopReason, type WarmupScreen } from './practice-flow';
import { closeEyesExhales } from './sequence';
import type { BreathPlayer, Beeper, CycleInfo } from './synth';

/** Экран занятия: разогрев (3–7) или подсказка с закрытыми глазами (8а, 8б). Сама тренировка — экран «close». */
export type LiveScreen = WarmupScreen | 'eyesNotHeard' | 'eyesNoisy';

export interface PracticeMic {
  id: string;
  /** Человек сказал, что это микрофон на проводе, или так видно по названию */
  wired: boolean;
}

export interface PracticeHost {
  platform: Platform;
  /** Вывод, который человек выбрал сам; '' — системный */
  sink: string;
  openMic(id: string): Promise<unknown>;
  onScreen(s: LiveScreen): void;
  /** null — занятие закончилось само или кнопкой */
  onEnd(reason: StopReason | null): void;
}

const P = CONFIG.practice;

/** Занятие на /practice/: разогрев по WarmupFlow, затем тренировка без объявления. Страницы не касается. */
export class PracticeSession extends LiveBase {
  readonly flow: WarmupFlow;
  private speech = new SpeechWatch();
  private cycles: FlowCycle[] = [];
  private judged = 0;
  private missedRun = 0;
  private heardCount = 0;
  private lost: 'headphones' | 'mic' = 'headphones';
  /** Микрофон сменили при закрытых глазах: порог нужно найти заново */
  private relisten: { from: number; waited: number } | null = null;

  constructor(a: SessionAudio, p: BreathPlayer, b: Beeper, minutes: number, public mic: PracticeMic, private host: PracticeHost) {
    const { stepMin, stepMax } = CONFIG.sharpness.low;
    super(a, p, b, { minutes, stepMin, stepMax, record: false, scoring: { toleranceAdapt: CONFIG.toleranceAdapt } });
    this.flow = new WarmupFlow(
      {
        listen: (from, to) => this.core.listen(from, to),
        onScreen: () => this.show(),
        onHeard: (from) => this.log({ at: this.core.lastT, type: 'calib', from, minExhales: P.heardCycles }),
        onSignal: () => {
          const at = this.a.ctx.currentTime + 0.5;
          this.b.play(at);
          this.b.play(at + CONFIG.beepSec + P.signalGapSec);
        },
        onStop: (r) => this.end(r),
      },
      closeEyesExhales(this.seed),
    );
  }

  get screen(): LiveScreen {
    if (this.alert) return this.alert.showGuide ? 'eyesNotHeard' : 'eyesNoisy';
    return this.flow.screen;
  }

  private show() {
    if (this.state !== 'done') this.host.onScreen(this.screen);
  }

  async start() {
    this.show();
    await this.begin(() => {
      this.core.scorer.onResult = (r) => {
        if (r.scored && (r.outcome === 'early' || r.outcome === 'late')) this.b.play();
        const c = this.core.scorer.cycles.find((x) => x.id === r.cycleId);
        if (!c || c.exhaleStart < this.flow.closeAt || this.relisten) return;
        this.missedRun = r.outcome === 'missed' ? this.missedRun + 1 : 0;
        if (this.missedRun < CONFIG.notHeardPromptAfter) return;
        this.missedRun = 0;
        this.warn(this.core.isNoisy() ? 'noisy' : 'notHeard');
      };
    });
    await this.keepAwake();
  }

  private warn(why: 'noisy' | 'notHeard', autoStop = true) {
    this.startAlert(why, autoStop ? why : null, true, why === 'notHeard');
  }

  protected nextLen(): number | null {
    if (this.aborted) return null;
    if (this.state === 'warmup' && !this.flow.mainReady) {
      this.meta = { phase: 'warmup', tempoChange: null, scored: false };
      return CONFIG.warmupCycleSec;
    }
    if (this.state === 'warmup') {
      this.state = 'main';
      this.p.lookaheadSec = CONFIG.scheduleLookaheadSec;
    }
    const item = this.mainQueue.shift();
    if (!item) return null;
    this.meta = { phase: 'main', tempoChange: item.tempoChange, scored: true, item };
    return item.lengthSec;
  }

  protected onCycle(c: CycleInfo) {
    const cycle = super.onCycle(c);
    const f = { start: cycle.start, exhaleStart: cycle.exhaleStart, end: cycle.start + cycle.lengthSec };
    this.cycles.push(f);
    this.flow.addCycle(f);
    return cycle;
  }

  protected onFrame() {
    const t = this.core.lastT;
    this.pushGuide();
    if (this.state === 'warmup') this.flow.tick(t, this.guide.lastGoodAt);
    if (this.core.detections.length !== this.heardCount) {
      this.heardCount = this.core.detections.length;
      // подсказку о речи любой звук не снимает: из-за звуков она и появилась
      if (this.alert?.stop) this.clearAlert();
    }
    while (this.running && this.judged < this.cycles.length && t >= this.cycles[this.judged].end + CONFIG.minExhaleSec + 0.1)
      this.judge(this.cycles[this.judged++], t);
    if (!this.running) return;
    this.tickAlert();
    if (this.played) this.end(null);
  }

  /** Цикл эталона закончился, глаза закрыты: сколько было звуков. */
  private judge(c: FlowCycle, t: number) {
    if (this.relisten) {
      this.judgeNewMic(c, t, this.relisten);
      return;
    }
    if (c.exhaleStart < this.flow.closeAt) return;
    const sounds = this.core.detections.filter((d) => d.start >= c.start && d.start < c.end).length;
    const s = this.speech.cycle(sounds);
    if (s === 'start') {
      if (this.alert) this.clearAlert();
      this.warn('noisy', false);
    } else if (s === 'clear') this.clearAlert();
    else if (s === 'stop') this.end('noisy');
  }

  private judgeNewMic(c: FlowCycle, t: number, r: { from: number; waited: number }) {
    if (c.start < r.from) return;
    const { starts, marginDb } = this.core.listen(c.start, t);
    const sounds = marginDb < CONFIG.calibMinMarginDb ? 0 : starts.filter((s) => s >= c.start && s < c.end).length;
    if (sounds > 0 && sounds < P.speechSounds) {
      this.log({ at: t, type: 'calib', from: c.start, minExhales: 1 });
      this.relisten = null;
      this.missedRun = 0;
      if (this.alert) this.clearAlert();
    } else if (++r.waited >= P.micWaitCycles) {
      const why = sounds ? 'noisy' : 'notHeard';
      if (this.alert) this.end(why);
      else {
        r.waited = 0;
        this.warn(why, false);
      }
    }
  }

  // ---------- микрофон и устройства ----------
  protected findLost(gone: AudioDevice[], now: AudioDevice[]): AudioDevice | null {
    const lost = lostDevice(gone, now, { platform: this.host.platform, micId: this.mic.id, micWired: this.mic.wired, sink: this.host.sink });
    if (!lost) return null;
    this.lost = lost;
    return gone[0];
  }

  protected onTrouble(t: DeviceTrouble) {
    this.end(t.kind === 'gone' ? this.lost : this.mic.wired ? 'headphones' : 'mic');
  }

  protected reopenMic() {
    return this.host.openMic(this.mic.id);
  }

  protected onMicReopened() {
    if (!this.running) return;
    const t = this.core.lastT;
    this.log({ at: t, type: 'mic' });
    this.guide = new LevelGuide();
    this.flow.restart(t);
    this.speech.reset();
    this.missedRun = 0;
    if (this.flow.listening || this.flow.screen === 'follow') return;
    this.relisten = { from: t, waited: 0 };
    if (this.alert) this.alert.stop = null; // остановит judgeNewMic, если и новый микрофон не слышит
  }

  /** «Change mic» во время занятия: эталон не прерывается, слышимость проверяется заново. */
  async changeMic(id: string, label: string) {
    const change = async () => {
      if (!this.running || id === this.mic.id) return;
      this.mic = { id, wired: isWiredHeadset(label) };
      try {
        await this.reopenMic();
      } catch {
        this.end('mic');
        return;
      }
      await this.rememberDevices();
      this.onMicReopened();
    };
    while (this.running && !(await this.exclusive(change))) await new Promise((r) => setTimeout(r, 100));
  }

  /** Человек открыл список микрофонов (или закрыл): отсчёт до остановки стоит. */
  holdAlert(on: boolean) {
    if (this.alert) this.alert.heldUntil = on ? this.core.lastT + P.pickHoldSec : -Infinity;
  }

  protected onAlert(_al: Alert | null) {
    this.show();
  }

  protected onAlertStop(why: string) {
    this.end(why as StopReason);
  }

  // ---------- конец ----------
  leave() {
    this.end('left');
  }

  /** Разогрев — вернуться к настройкам (false), тренировка — конец занятия (true). */
  async stopPressed(): Promise<boolean> {
    const main = this.state === 'main';
    if (main) this.end(null);
    else if (this.state === 'warmup') {
      this.b.cancel();
      await this.teardown();
    }
    return main;
  }

  private end(reason: StopReason | null) {
    if (this.state === 'done') return;
    this.log({ at: this.core.lastT, type: 'stop' });
    this.b.cancel();
    void this.teardown();
    this.host.onEnd(reason);
  }
}
