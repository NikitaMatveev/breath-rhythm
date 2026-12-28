import { CONFIG } from './config';
import { saveFile } from './save';
import { renderChart } from './chart';
import { LevelGuide } from './guide';
import { goneDevices, isBuiltinMic, micChoice, type MicChoice, listAudioDevices, looksLikeHeadset, micErrorText, micProcessed, openMicFor, type AudioDevice } from './devices';
import { SessionAudio } from './engine';
import { newSeed, planSession, type PlannedCycle } from './sequence';
import { SessionCore, replay, type CoreEvent, type CalibDecision } from './session-core';
import { summarize, type CycleResult, type ScoreCycle, type ToleranceAdapt } from './scoring';
import { customParams, encode } from './lab-sound';
import { SESSION_SOUNDS, SOUNDS, type SoundKey } from './sounds';
import { BreathPlayer, Beeper, setAudioSession, playChime, type CycleInfo } from './synth';
import { decodeWav, encodeWavInt16 } from './wav';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
type SharpKey = keyof typeof CONFIG.sharpness;

const LS = {
  sound: 'br.sound',
  labSound: 'br.labSound',
  minutes: 'br.minutes',
  debug: 'br.debug',
  sharp: 'br.sharpness',
  // новый ключ: допуск теперь считается от самого эталона, прежние числа значили другое
  tol: 'br.toleranceFromReference',
  dizzySeen: 'br.dizzySeen',
};

// ---------- журнал ----------
/** Что браузер сообщает о микрофоне */
interface MicState {
  at: number;
  label: string;
  state: string;
  muted: boolean;
  sampleRate?: number;
  processed: boolean;
}

interface DeviceChange {
  at: number;
  devices: string[];
  microphone: string;
  action: string;
}

export interface Journal {
  app: 'breath-rhythm';
  version: 2;
  createdAt: string;
  seed: number;
  sharpness: SharpKey;
  minutes: number;
  sampleRate: number;
  hop: number;
  hpHz: number;
  /** Срез ВЧ, Гц; 0 или нет поля (старые журналы) — без среза */
  lpHz: number;
  sections: number;
  microphone: string;
  /** Как выбирался микрофон (нет поля: не записывали) */
  micChoice?: MicChoice | null;
  /** Звук эталона (нет поля: обычное дыхание) */
  breathSound?: SoundKey;
  /** Код звука «Свой» (открывается на sounds.html#код) */
  customSound?: string;
  /** Микрофон на старте и при каждой его смене: at — время записи, с (для отладки, в оценку не идёт) */
  micLog?: MicState[];
  /** Браузер сообщил о смене устройств: что в списке, какой микрофон работает и что сделала программа */
  deviceLog?: DeviceChange[];
  referenceVolume: number;
  /** Допуск «в ритме», ± с (нет в журналах до 17.12.2026: тогда 1) */
  toleranceSec: number;
  /** Любой выдох раньше эталона — сбой (нет в журналах до 28.12.2026: допуск в обе стороны) */
  earlyFails?: boolean;
  /** Допуск подстраивался по лучшим выдохам (с 28.12.2026) */
  toleranceAdapt?: ToleranceAdapt;
  /** Допуск подстраивался по этим шагам; только в журналах 24–27.12.2026. Нет обоих полей: постоянный */
  toleranceSteps?: number[];
  /** Попыток на шаг допуска; только в журналах 24–25.12.2026 (нет поля: без ограничения) */
  toleranceTries?: number;
  /** Допуск сужался, даже если выдохи не укладывались в следующий шаг (нет поля: только если укладывались) */
  tolerancePush?: boolean;
  /** Предел и окно подстройки задержки (нет полей: lagSec и 3 выдоха) */
  lagMaxSec?: number;
  lagWindow?: number;
  /** Ожидаемый момент после эталона, с: в новых сессиях 0, допуск считается от самого эталона */
  lagSec: number;
  /** Задержка подстраивалась под человека до этого значения, с (нет в журналах до 24.12.2026: постоянная) */
  lagMinSec?: number;
  /** Порог подстраивался под шум (нет в журналах до 24.12.2026: постоянный) */
  noiseAdapt?: boolean;
  /** Порог подстраивался и под громкость выдохов (нет поля: нет) */
  exhaleAdapt?: boolean;
  events: CoreEvent[];
  thresholdDb: number | null;
  calibs: CalibDecision[];
  detections: { start: number; confirmed: number }[];
  cycles: ScoreCycle[];
  results: CycleResult[];
  stoppedEarly: boolean;
  /** Сессия остановлена приложением: причина (подсказка не помогла) */
  stoppedReason?: string;
  config: typeof CONFIG;
}

// ---------- состояние страницы ----------
let audio: SessionAudio | null = null;
let player: BreathPlayer | null = null;
let beeper: Beeper | null = null;
let minutes = Number(localStorage.getItem(LS.minutes)) || CONFIG.sessionMinutes[0];
let sharp: SharpKey = (localStorage.getItem(LS.sharp) as SharpKey) || 'low';
let debug = localStorage.getItem(LS.debug) === '1';
const savedTol = Number(localStorage.getItem(LS.tol));
/** null — автоматический; постоянный действует только в режиме отладки */
let fixedTolerance: number | null = (CONFIG.toleranceOptions as readonly number[]).includes(savedTol) ? savedTol : null;
const savedSound = localStorage.getItem(LS.sound) as SoundKey;
/** Звук, выбранный в лаборатории кнопкой «Использовать на занятии»; действует, пока не выбран один из двух основных */
const savedLab = localStorage.getItem(LS.labSound);
const labSound: SoundKey | null = savedLab && savedLab in SOUNDS && !SESSION_SOUNDS.includes(savedLab as SoundKey) ? (savedLab as SoundKey) : null;
/** Звук эталона */
let breathSound: SoundKey = labSound ?? (SESSION_SOUNDS.includes(savedSound) ? savedSound : 'breath');
let live: LiveSession | null = null;
let lastDownload: { wav: Blob | null; journal: Journal } | null = null;

// ---------- браузер ----------
{
  const ua = navigator.userAgent;
  const mobile = /Android|iPhone|iPad|Mobile/.test(ua);
  const chrome = /Chrome\//.test(ua) && !/Edg\/|OPR\/|YaBrowser|SamsungBrowser/.test(ua);
  const w = $('browserWarn');
  if (mobile) w.textContent = 'Телефоны не поддерживаются: нужен компьютер с Chrome и проводными наушниками.';
  else if (!chrome) w.textContent = 'Приложение сделано для Chrome на компьютере. В этом браузере работа не гарантирована.';
  w.hidden = !mobile && chrome;
}
$('micDist').textContent = CONFIG.micDistanceCm;

// ---------- настройки на старте ----------
function seg(el: HTMLElement, items: { key: string; label: string }[], cur: string, onPick: (k: string) => void) {
  el.innerHTML = '';
  for (const it of items) {
    const b = document.createElement('button');
    b.textContent = it.label;
    b.className = it.key === cur ? 'on' : '';
    b.onclick = () => {
      el.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      onPick(it.key);
    };
    el.append(b);
  }
}
seg($('durSeg'), CONFIG.sessionMinutes.map((m) => ({ key: String(m), label: `${m} мин` })), String(minutes), (k) => {
  minutes = Number(k);
  localStorage.setItem(LS.minutes, k);
});
seg(
  $('sharpSeg'),
  (Object.keys(CONFIG.sharpness) as SharpKey[]).map((k) => {
    const p = CONFIG.sharpness[k];
    return { key: k, label: `${p.name} (${fmtNum(p.stepMin)}–${fmtNum(p.stepMax)} с)` };
  }),
  sharp,
  (k) => {
    sharp = k as SharpKey;
    localStorage.setItem(LS.sharp, k);
  },
);
seg(
  $('tolSeg'),
  [{ key: 'auto', label: 'Сам' }, ...CONFIG.toleranceOptions.map((v) => ({ key: String(v), label: `${fmtNum(v)} с` }))],
  fixedTolerance === null ? 'auto' : String(fixedTolerance),
  (k) => {
    fixedTolerance = k === 'auto' ? null : Number(k);
    localStorage.setItem(LS.tol, k);
  },
);
seg(
  $('soundSeg'),
  [...SESSION_SOUNDS, ...(labSound ? [labSound] : [])].map((k) => ({ key: k, label: k === labSound ? `Из лаборатории: ${SOUNDS[k].name}` : SOUNDS[k].name })),
  breathSound,
  (k) => {
    breathSound = k as SoundKey;
    if (k === labSound) localStorage.setItem(LS.labSound, k);
    else {
      localStorage.setItem(LS.sound, k);
      localStorage.removeItem(LS.labSound);
    }
    // сразу слышно новый звук, если прослушивание уже идёт
    if (clean) startTry(clean.player, clean.beeper);
    else if (player?.playing && !live) startTry(player, beeper!);
  },
);
const debugToggle = $<HTMLInputElement>('debugToggle');
debugToggle.checked = debug;
$('debugBlock').hidden = !debug;
debugToggle.addEventListener('change', () => {
  debug = debugToggle.checked;
  localStorage.setItem(LS.debug, debug ? '1' : '0');
  $('debugBlock').hidden = !debug;
});
$('dizzy').hidden = localStorage.getItem(LS.dizzySeen) === '1';

// ---------- микрофон ----------
$('btnPermit').addEventListener('click', async () => {
  stopTry(); // прослушивание без микрофона держит телефон в режиме «только воспроизведение»
  $('permitError').hidden = true;
  try {
    await ensureAudio();
    await openMic();
    $('btnPermit').hidden = true;
    $('micBlock').hidden = false;
    $('setupBlock').classList.remove('locked');
  } catch (e) {
    $('permitError').textContent = micErrorText(e);
    $('permitError').hidden = false;
  }
});

async function ensureAudio() {
  audio ??= await SessionAudio.create();
  await audio.ctx.resume();
  player ??= new BreathPlayer(audio.ctx);
  beeper ??= new Beeper(audio.ctx);
}

async function openMic(deviceId?: string) {
  if (!audio) return;
  const track = await openMicFor(audio, $<HTMLSelectElement>('micSelect'), deviceId);
  const devs = await navigator.mediaDevices.enumerateDevices();
  $('micWarn').hidden = looksLikeHeadset(track.label);
  $('micWarn').textContent = isBuiltinMic(track.label)
    ? `Дыхание слушает встроенный микрофон: с ним звук в беспроводных наушниках чище. Сядьте так, чтобы микрофон был близко ко рту — лучше всего в ${CONFIG.micDistanceCm} см.`
    : 'В названии микрофона нет признаков гарнитуры. Проверьте, что выбран нужный микрофон.';
  $('micInfo').textContent = micChoice
    ? `Микрофоны: ${micChoice.mics.join('; ')}. Браузер включил «${micChoice.opened}», работает «${micChoice.used}»${micChoice.byHand ? ' (выбран вручную)' : ''}.`
    : '';
  $('procWarn').hidden = !micProcessed(track.getSettings());
  $('macHint').hidden = !/Macintosh/.test(navigator.userAgent);
  if (audio.canChooseOutput) {
    const outs = devs.filter((d) => d.kind === 'audiooutput');
    const os = $<HTMLSelectElement>('outSelect');
    const prev = os.value;
    os.innerHTML = '';
    for (const d of outs) os.add(new Option(d.label || 'Устройство без названия', d.deviceId, false, d.deviceId === prev));
    $('outLabel').hidden = outs.length < 2;
  }
}
$('micSelect').addEventListener('change', (e) => openMic((e.target as HTMLSelectElement).value));
$('outSelect').addEventListener('change', (e) => audio?.setOutput((e.target as HTMLSelectElement).value).catch((err) => alert(String(err))));

/**
 * Разбудить звук и микрофон: пока человек был в другом приложении, iPhone их усыпляет, и сами они не просыпаются.
 * Вызывать из нажатия кнопки, иначе Safari не разрешит звук.
 */
async function wakeAudio() {
  const { ctx } = audio!;
  await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, CONFIG.audioWakeWaitSec * 1000))]);
  const t = audio!.track;
  if (!t || t.readyState !== 'live' || t.muted) await openMic($<HTMLSelectElement>('micSelect').value || undefined);
  if (ctx.state !== 'running') throw new Error('звук не включился. Обновите страницу и разрешите микрофон ещё раз.');
}

/**
 * Прослушивание совсем без микрофона (отладка): свой звуковой движок и режим «только воспроизведение». Просто закрыть микрофон мало:
 * iPhone мог бы остаться в режиме разговора, и сравнение ничего бы не показало.
 */
let clean: { ctx: AudioContext; player: BreathPlayer; beeper: Beeper } | null = null;
const rates: { mic?: number; clean?: number } = {};

function showRates() {
  $('rateInfo').textContent = [
    rates.mic && `с микрофоном — ${rates.mic} Гц`,
    rates.clean && `без микрофона — ${rates.clean} Гц`,
  ].filter(Boolean).join(', ').replace(/^(?=.)/, 'Частота звука: ');
}

function stopTry() {
  player?.stop();
  beeper?.cancel();
  if (clean) {
    clean.player.stop();
    clean.ctx.close();
    clean = null;
    setAudioSession('auto');
  }
  $('btnTry').textContent = '▶ Послушать';
  $('btnTryNoMic').textContent = '▶ Послушать без микрофона';
}

function startTry(p: BreathPlayer, b: Beeper) {
  b.cancel();
  p.sound = breathSound;
  p.nextCycleLen = () => CONFIG.warmupCycleSec;
  // сигнал сбоя тоже слышен: громкость на компьютере настраивается сразу для обоих
  p.onCycle = (c) => b.play(c.exhaleStart + CONFIG.leakBeepOffsetSec);
  p.onFinished = () => {};
  p.lookaheadSec = 1.5;
  p.start();
}

let tryBusy = false;
async function toggleTry(btn: string, withMic: boolean) {
  if ((withMic && !audio) || live || tryBusy) return;
  const wasPlaying = $(btn).textContent!.startsWith('■');
  stopTry();
  if (wasPlaying) return;
  tryBusy = true;
  $('startError').hidden = true;
  try {
    if (withMic) {
      await wakeAudio();
      // новый движок узнаёт частоту, на которой устройство играет сейчас; у старого она прежняя
      const probe = new AudioContext();
      rates.mic = probe.sampleRate;
      probe.close();
      startTry(player!, beeper!);
    } else {
      audio?.closeMic();
      audio?.ctx.suspend();
      setAudioSession('playback');
      const ctx = new AudioContext();
      clean = { ctx, player: new BreathPlayer(ctx), beeper: new Beeper(ctx) };
      await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, CONFIG.audioWakeWaitSec * 1000))]);
      if (ctx.state !== 'running') throw new Error('звук не включился. Обновите страницу.');
      const out = $<HTMLSelectElement>('outSelect').value;
      if (out && 'setSinkId' in ctx) await (ctx as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(out);
      rates.clean = ctx.sampleRate;
      startTry(clean.player, clean.beeper);
    }
    showRates();
    $(btn).textContent = '■ Остановить';
  } catch (e) {
    stopTry();
    showStartError(e);
  } finally {
    tryBusy = false;
  }
}
const startErrorText = (e: unknown) => (e instanceof DOMException ? micErrorText(e) : `Не получилось: ${(e as Error).message}`);
function showStartError(e: unknown) {
  $('startError').textContent = startErrorText(e);
  $('startError').hidden = false;
}
$('btnTry').addEventListener('click', () => toggleTry('btnTry', true));
$('btnTryNoMic').addEventListener('click', () => toggleTry('btnTryNoMic', false));

// ---------- экраны ----------
function show(id: 'scrStart' | 'scrRun' | 'scrSummary') {
  for (const s of ['scrStart', 'scrRun', 'scrSummary']) $(s).hidden = s !== id;
  window.scrollTo(0, 0);
}

/** Подсказка на экране сессии: текст + серия сигналов (см. LiveSession.alert). */
function showNotice(text: string | null) {
  $('notice').hidden = text === null;
  if (text !== null) $('noticeText').textContent = text;
}

// ---------- живая сессия ----------
type Meta = { phase: 'warmup' | 'main'; tempoChange: PlannedCycle['tempoChange']; scored: boolean; item?: PlannedCycle; firstMain?: boolean };

class LiveSession {
  core!: SessionCore;
  events: CoreEvent[] = [];
  state: 'warmup' | 'main' | 'paused' | 'done' = 'warmup';
  zeroCtx = 0;
  seed = newSeed();
  mainQueue: PlannedCycle[];
  warmLeft: number;
  extended = false;
  aborted = false;
  meta: Meta | null = null;
  cycleId = 0;
  unscoredLeft = 0;
  scheduledMain: { item: PlannedCycle; start: number }[] = [];
  lastEnd = 0;
  endRec: number | null = null;
  warmStartRec: number | null = null;
  wakeLock: WakeLockSentinel | null = null;
  /** Подсказка с сигналами: 3 сигнала — ждём — 3 сигнала — ждём — если не исправилось, стоп (когда stopMessage задан) */
  alert: { text: string; stopMessage: string | null; t0: number; series: number; inNotice: boolean; showGuide: boolean } | null = null;
  /** Вступительные надписи: таймеры, слышно ли дыхание, следующая проверка (время записи) */
  introTimers: number[] = [];
  heardOk = false;
  nextHeardCheck: number | null = null;
  introDone = false;
  readonly guide = new LevelGuide();
  /** Порог посчитан в конце разогрева; дальше разогрев может продлеваться, только чтобы досказать надписи */
  calibOk = false;
  heardCount = 0;
  frozenRemain = 0;
  readonly micLog: MicState[] = [];
  private nextMicCheck = 0;
  readonly deviceLog: DeviceChange[] = [];
  /** Устройства и микрофон, с которыми занятие началось (или продолжилось после паузы) */
  private devices: AudioDevice[] = [];
  private micLabel = '';
  private micReopens = 0;
  private checkingDevices = false;
  private checkDevicesAgain = false;

  constructor(
    private a: SessionAudio,
    private p: BreathPlayer,
    private b: Beeper,
    /** Микрофон, выбранный в списке на старте */
    private micId: string | undefined,
  ) {
    const sp = CONFIG.sharpness[sharp];
    const plan = planSession(this.seed, { warmupSec: CONFIG.warmupSec, mainSec: minutes * 60, stepMin: sp.stepMin, stepMax: sp.stepMax });
    this.warmLeft = plan.filter((c) => c.phase === 'warmup').length;
    this.mainQueue = plan.filter((c) => c.phase === 'main');
  }

  private log(e: CoreEvent) {
    this.events.push(e);
    return this.core.apply(e);
  }

  async start() {
    const a = this.a, p = this.p;
    const hop = Math.round(CONFIG.meterHopSec * a.ctx.sampleRate);
    const tol = debug && fixedTolerance !== null ? { toleranceSec: fixedTolerance } : { toleranceAdapt: CONFIG.toleranceAdapt };
    this.core = new SessionCore(hop, a.ctx.sampleRate, { ...tol, earlyFails: true, lagSec: 0 }, true, true);
    this.core.scorer.onResult = (r) => {
      if (r.scored && (r.outcome === 'early' || r.outcome === 'late')) this.b.play();
    };
    this.core.scorer.onNotHeard = () => {
      if (this.core.isNoisy()) {
        this.startAlert(
          'Стало шумно: выдохи не отличить от фона. Уберите шум или перейдите в тихое место.',
          'Сессия остановлена: стало шумно, и выдохи не отличить от фона. Начните заново в тихом месте или когда шум стихнет — порог подстроится на разогреве.',
          true,
          false,
        );
        return;
      }
      this.startAlert(
        'Не слышу дыхание. Выдыхайте ртом, пульт с микрофоном — у подбородка.',
        'Сессия остановлена: дыхание не было слышно. Проверьте, что выбран микрофон проводных наушников, пульт — у подбородка в 5–10 см от рта, и выдыхайте ртом.',
      );
    };
    a.onLevel = (i, rms) => this.onLevel(i, rms);
    await this.rememberDevices();
    this.zeroCtx = await a.start({ hopSec: CONFIG.meterHopSec, hpHz: CONFIG.detectorHpHz, lpHz: CONFIG.detectorLpHz, sections: CONFIG.hpSections, record: debug });

    p.stop();
    this.b.cancel();
    p.lookaheadSec = 1.5;
    p.nextCycleLen = () => this.nextLen();
    p.onCycle = (c) => this.onCycle(c);
    p.onFinished = (endCtx) => (this.endRec = endCtx - this.zeroCtx);
    p.start(a.ctx.currentTime + 0.4);
    this.startIntro();
    try {
      this.wakeLock = await navigator.wakeLock?.request('screen');
    } catch {
      /* не критично */
    }
  }

  private nextLen(): number | null {
    if (this.aborted) return null;
    if (this.warmLeft > 0) {
      this.warmLeft--;
      this.meta = { phase: 'warmup', tempoChange: null, scored: false };
      return CONFIG.warmupCycleSec;
    }
    if (this.state === 'warmup' && !this.calibOk) {
      const from = Math.max((this.warmStartRec ?? 0) + CONFIG.calibSkipSec, this.core.lastT - CONFIG.warmupSec);
      const d = this.log({ at: this.core.lastT, type: 'calib', from }) as CalibDecision;
      if (!d.ok) {
        if (!this.extended) {
          this.extended = true;
          this.warmLeft = Math.round(CONFIG.warmupExtendSec / CONFIG.warmupCycleSec) - 1;
          this.clearAlert();
          this.startAlert('Плохо слышно выдохи. Поднесите микрофон наушников ближе ко рту и выдыхайте ртом.', null);
          this.meta = { phase: 'warmup', tempoChange: null, scored: false };
          return CONFIG.warmupCycleSec;
        }
        setTimeout(() =>
          this.abort(
            'Не удалось уверенно расслышать выдохи на разогреве. Проверьте, что выбран микрофон проводных наушников, поднесите пульт ближе ко рту (5–10 см) и выдыхайте ртом в микрофон.',
          ),
        );
        return null;
      }
      this.calibOk = true;
      this.clearAlert();
      // порог есть, а быстрая проверка ещё не сказала «слышно» — говорим сейчас
      if (!this.heardOk) this.markHeard();
    }
    if (this.state === 'warmup') {
      // Все надписи должны успеть показаться: пока вступление не досказано, разогрев продлевается на цикл.
      if (!this.introDone) {
        this.meta = { phase: 'warmup', tempoChange: null, scored: false };
        return CONFIG.warmupCycleSec;
      }
      this.state = 'main';
      this.p.lookaheadSec = CONFIG.scheduleLookaheadSec;
      const item = this.mainQueue.shift()!;
      this.meta = { phase: 'main', tempoChange: item.tempoChange, scored: true, item, firstMain: true };
      return item.lengthSec;
    }
    const item = this.mainQueue.shift();
    if (!item) return null;
    let scored = true;
    if (this.unscoredLeft > 0) {
      this.unscoredLeft--;
      scored = false;
    }
    this.meta = { phase: 'main', tempoChange: item.tempoChange, scored, item };
    return item.lengthSec;
  }

  private onCycle(c: CycleInfo) {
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
    if (m.firstMain) playChime(this.a.ctx, c.start - 0.05);
  }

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
    if (debug) $('runMic').textContent = `Микрофон: ${this.micLog.map((m) => `${m.label || 'без названия'}${m.muted ? ' (молчит)' : ''}`).join(' → ')}`;
  }

  private async rememberDevices() {
    this.micLabel = this.a.track?.label ?? '';
    this.devices = await listAudioDevices();
  }

  /**
   * Браузер сообщил о смене устройств или микрофон отключился. Само событие ничего не значит: на iPhone оно приходит и оттого,
   * что мы переключили микрофон. Останавливаемся, только если пропало устройство или нужный микрофон не вернуть.
   */
  async devicesChanged() {
    if (this.checkingDevices) {
      this.checkDevicesAgain = true;
      return;
    }
    this.checkingDevices = true;
    try {
      do {
        this.checkDevicesAgain = false;
        await this.checkDevices();
      } while (this.checkDevicesAgain);
    } finally {
      this.checkingDevices = false;
    }
  }

  private get running() {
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
    if (gone.length) {
      log('стоп: пропало устройство');
      this.pause(gone[0].label ? `отключилось или сменилось устройство «${gone[0].label}»` : 'сменилось аудиоустройство');
      return;
    }
    const ended = !track || track.readyState !== 'live';
    if (!ended && track.label === this.micLabel) {
      log('продолжаем');
      return;
    }
    if (this.state === 'main' || this.micReopens >= CONFIG.micReopenTries) {
      log('стоп: микрофон');
      this.pause(ended ? 'микрофон отключился' : `микрофон переключился на «${track.label}»`);
      return;
    }
    // разогрев: сами возвращаем нужный микрофон; пока он открывается, в запись идёт тишина, часы не сбиваются
    log('включаем микрофон заново');
    this.micReopens++;
    try {
      await openMic(this.micId);
    } catch {
      this.pause('микрофон отключился');
      return;
    }
    this.checkDevicesAgain = true;
  }

  private onLevel(i: number, rms: number) {
    this.core.frame(i, rms);
    this.checkMic();
    // любой распознанный выдох — дыхание снова слышно
    if (this.core.detections.length !== this.heardCount) {
      this.heardCount = this.core.detections.length;
      if (this.alert?.stopMessage) this.clearAlert();
    }
    if (this.warmStartRec !== null && this.core.lastT >= this.warmStartRec + CONFIG.calibSkipSec)
      this.guide.push(this.core.lastT, this.core.db[this.core.db.length - 1], this.core.thresholdDb);
    this.tickBetter();
    this.tickHeard();
    this.tickAlert();
    if (this.state === 'main' && this.endRec !== null && this.core.lastT >= this.endRec + 0.7) this.finish(false);
  }

  /** inNotice = false: текст уже стоит в надписях экрана, отдельная подсказка не нужна — только сигналы. */
  /** showGuide = false: при шуме полоска не поможет — выдохнуть громче мало. */
  private startAlert(text: string, stopMessage: string | null, inNotice = true, showGuide = true) {
    if (this.alert || this.state === 'done' || this.state === 'paused') return;
    this.alert = { text, stopMessage, t0: this.core.lastT, series: 1, inNotice, showGuide };
    if (inNotice) showNotice(text);
    this.beepSeries();
  }

  private clearAlert() {
    this.alert = null;
    showNotice(null);
  }

  // ---------- вступительные надписи и проверка «слышно ли» ----------
  private setText(text: string) {
    $('runText').textContent = text;
  }

  /** Тексты по очереди через introStepSec; then — после последнего. */
  private queueTexts(texts: readonly string[], firstDelaySec: number, then?: () => void) {
    texts.forEach((text, k) =>
      this.introTimers.push(window.setTimeout(() => this.setText(text), (firstDelaySec + k * CONFIG.introStepSec) * 1000)),
    );
    if (then) this.introTimers.push(window.setTimeout(then, (firstDelaySec + (texts.length - 1) * CONFIG.introStepSec) * 1000));
  }

  private startIntro() {
    this.queueTexts(CONFIG.intro.start, 0);
  }

  private stopIntro() {
    this.introTimers.forEach((t) => clearTimeout(t));
    this.introTimers = [];
  }

  private markHeard() {
    this.heardOk = true;
    this.stopIntro();
    this.setText(CONFIG.intro.heard);
    this.queueTexts(CONFIG.intro.after, CONFIG.introStepSec, () => (this.introDone = true));
  }

  /** Полоска нужна, пока проверяется звук или висит подсказка. */
  get guideVisible() {
    return (this.state === 'warmup' && !this.heardOk) || (this.alert?.showGuide ?? false);
  }

  /** Выдох дошёл до отметки — сразу говорим об этом, не дожидаясь проверки. */
  private tickBetter() {
    const al = this.alert;
    if (!al || al.stopMessage || this.guide.lastGoodAt <= al.t0) return;
    this.clearAlert();
    if (!this.heardOk) this.setText(CONFIG.intro.better);
  }

  /** На разогреве: после heardCheckCycles циклов и затем каждую секунду — слышно ли дыхание. */
  private tickHeard() {
    if (this.state !== 'warmup' || this.heardOk || this.warmStartRec === null) return;
    const cyc = CONFIG.warmupCycleSec;
    this.nextHeardCheck ??= this.warmStartRec + CONFIG.heardCheckCycles * cyc + CONFIG.minExhaleSec + 0.1;
    const t = this.core.lastT;
    if (t < this.nextHeardCheck) return;
    this.nextHeardCheck += CONFIG.heardCheckEverySec;
    const from = Math.max(this.warmStartRec + CONFIG.calibSkipSec, t - CONFIG.heardCheckCycles * cyc);
    if (this.core.heardCheck(from, t).ok) {
      this.clearAlert();
      this.markHeard();
    } else if (!this.alert && t - this.guide.lastGoodAt > CONFIG.betterHoldSec) {
      this.stopIntro();
      this.setText(CONFIG.intro.notHeard);
      this.startAlert(CONFIG.intro.notHeard, null, false);
    }
  }

  private beepSeries() {
    const now = this.a.ctx.currentTime + 0.02;
    for (let k = 0; k < CONFIG.alertBeeps; k++) this.b.play(now + k * CONFIG.alertBeepGapSec);
  }

  /** Время по часам записи: серия, ожидание, вторая серия, ожидание, стоп. */
  private tickAlert() {
    const al = this.alert;
    if (!al) return;
    const period = (CONFIG.alertBeeps - 1) * CONFIG.alertBeepGapSec + CONFIG.beepSec + CONFIG.alertWaitSec;
    const elapsed = this.core.lastT - al.t0;
    if (al.series < CONFIG.alertSeries && elapsed >= al.series * period) {
      al.series++;
      this.beepSeries();
    } else if (al.series >= CONFIG.alertSeries && elapsed >= al.series * period && al.stopMessage) {
      const msg = al.stopMessage;
      this.clearAlert();
      this.finish(true, msg);
    }
  }

  remaining(): number {
    if (this.state === 'paused') return this.frozenRemain;
    const now = this.a.ctx.currentTime - this.zeroCtx;
    const queued = this.warmLeft * CONFIG.warmupCycleSec + this.mainQueue.reduce((s, c) => s + c.lengthSec, 0);
      return Math.max(0, this.lastEnd - now) + queued;
  }

  pause(reason: string) {
    if (this.state === 'warmup') {
      this.abort(`Разогрев прерван: ${reason}. Начните заново.`);
      return;
    }
    if (this.state !== 'main') return;
    this.frozenRemain = this.remaining();
    this.p.stop();
    const t = this.core.lastT;
    this.log({ at: t, type: 'pause', reason });
    // циклы, которые ещё не начались, вернутся в очередь
    const back = this.scheduledMain.filter((s) => s.start > t).map((s) => s.item);
    this.scheduledMain = this.scheduledMain.filter((s) => s.start <= t);
    this.mainQueue.unshift(...back);
    this.lastEnd = t;
    this.endRec = null;
    this.state = 'paused';
    $('pauseReason').textContent = reason[0].toUpperCase() + reason.slice(1) + '.';
    $('pauseBox').hidden = false;
    this.clearAlert();
    $('runMsg').textContent = '';
  }

  async resume() {
    if (this.state !== 'paused') return;
    try {
      await wakeAudio();
      // тот же микрофон, что выбран на старте, а не системный по умолчанию
      if (this.a.track?.label !== this.micLabel) await openMic($<HTMLSelectElement>('micSelect').value || undefined);
    } catch (e) {
      $('pauseReason').textContent = startErrorText(e);
      return;
    }
    if (!this.mainQueue.length) {
      this.finish(true);
      return;
    }
    await this.rememberDevices();
    if (this.state !== 'paused') return;
    $('pauseBox').hidden = true;
    this.unscoredLeft = CONFIG.resumeUnscoredCycles;
    this.log({ at: this.core.lastT, type: 'resume' });
    this.state = 'main';
    this.p.lookaheadSec = CONFIG.scheduleLookaheadSec;
    this.p.start(this.a.ctx.currentTime + 0.5);
    try {
      this.wakeLock = await navigator.wakeLock?.request('screen');
    } catch {
      /* не критично */
    }
  }

  async stopPressed() {
    if (this.state === 'warmup') {
      await this.teardown();
      show('scrStart');
      return;
    }
    this.finish(true);
  }

  private async teardown() {
    this.aborted = true;
    this.state = 'done';
    this.p.stop();
    this.a.onLevel = () => {};
    this.clearAlert();
    this.stopIntro();
    const chunks = await this.a.stop();
    this.wakeLock?.release().catch(() => {});
    live = null;
    return chunks;
  }

  async abort(message: string) {
    if (this.state === 'done') return;
    await this.teardown();
    $('startError').textContent = message;
    $('startError').hidden = false;
    show('scrStart');
  }

  /** reason — сессию остановило приложение: итог не показывается, на старте — причина и кнопка «Начать». */
  async finish(early: boolean, reason?: string) {
    if (this.state === 'done') return;
    this.log({ at: this.core.lastT, type: 'stop' });
    const chunks = await this.teardown();
    const sc = this.core.scorer;
    const journal: Journal = {
      app: 'breath-rhythm',
      version: 2,
      createdAt: new Date().toISOString(),
      seed: this.seed,
      sharpness: sharp,
      minutes,
      sampleRate: this.a.ctx.sampleRate,
      hop: this.core.hop,
      hpHz: CONFIG.detectorHpHz,
      lpHz: CONFIG.detectorLpHz,
      sections: CONFIG.hpSections,
      microphone: this.a.track?.label ?? '',
      micChoice,
      breathSound: this.p.sound,
      customSound: this.p.sound === 'custom' ? encode(customParams()) : undefined,
      micLog: this.micLog,
      deviceLog: this.deviceLog,
      referenceVolume: CONFIG.referenceVolume,
      toleranceSec: this.core.scorer.toleranceSec,
      earlyFails: this.core.scorer.earlyFails,
      toleranceAdapt: this.core.scorer.toleranceAdapt ?? undefined,
      lagSec: this.core.scorer.lagSec,
      noiseAdapt: this.core.noiseAdapt,
      exhaleAdapt: this.core.exhaleAdapt,
      events: this.events,
      thresholdDb: this.core.thresholdDb,
      calibs: this.core.calibs,
      detections: this.core.detections,
      cycles: sc.cycles,
      results: sc.cycles.map((c) => sc.results.get(c.id)!).filter(Boolean),
      stoppedEarly: early,
      stoppedReason: reason,
      config: CONFIG,
    };
    lastDownload = { wav: debug && chunks.length ? encodeWavInt16(chunks, journal.sampleRate) : null, journal };
    if (reason) {
      $('startError').textContent = reason;
      $('startError').hidden = false;
      $('abortDl').hidden = !debug;
      show('scrStart');
      return;
    }
    showSummary(this.core, journal, null);
  }
}

$('btnStart').addEventListener('click', async () => {
  if (!audio || !player || !beeper || live || tryBusy) return;
  tryBusy = true;
  $('startError').hidden = true;
  stopTry();
  try {
    await wakeAudio();
    // телефон мог сменить микрофон уже после выбора: в списке один, а работает другой
    const chosen = $<HTMLSelectElement>('micSelect').selectedOptions[0]?.text;
    if (audio.track?.label && chosen && audio.track.label !== chosen) await openMic($<HTMLSelectElement>('micSelect').value || undefined);
  } catch (e) {
    showStartError(e);
    return;
  } finally {
    tryBusy = false;
  }
  localStorage.setItem(LS.dizzySeen, '1');
  $('dizzy').hidden = true;
  player.sound = breathSound;
  live = new LiveSession(audio, player, beeper, $<HTMLSelectElement>('micSelect').value || undefined);
  $('pauseBox').hidden = true;
  $('abortDl').hidden = true;
  showNotice(null);
  $('runMsg').textContent = '';
  $('runText').textContent = '';
  $('runMic').textContent = '';
  show('scrRun');
  await live.start();
  tick();
});

$('btnStop').addEventListener('click', () => live?.stopPressed());
$('btnResume').addEventListener('click', () => live?.resume());

function tick() {
  if (!live) return;
  $('runPhase').textContent = live.state === 'paused' ? 'Пауза' : '';
  drawGuide(live);
  requestAnimationFrame(tick);
}

function drawGuide(s: LiveSession) {
  $('guide').hidden = !s.guideVisible;
  if (!s.guideVisible) return;
  const v = s.guide.view(s.core.thresholdDb);
  const fill = $('guideFill');
  fill.style.width = `${(v?.fill ?? 0) * 100}%`;
  fill.classList.toggle('good', v?.good ?? false);
  $('guideMark').style.left = `${(v?.mark ?? CONFIG.calibMinMarginDb / CONFIG.guide.rangeDb) * 100}%`;
}

// пауза: вкладка в фоне, смена аудиоустройства, отключение микрофона
document.addEventListener('visibilitychange', () => {
  if (document.hidden) live?.pause('вкладка ушла в фон');
});
navigator.mediaDevices?.addEventListener('devicechange', () => live?.devicesChanged());
setInterval(() => {
  if (live && audio?.track && audio.track.readyState === 'ended') live.devicesChanged();
}, 500);

// ---------- итог ----------
function showSummary(core: SessionCore, j: Journal, replay: null | { matches: boolean; details: string }) {
  const results = core.scorer.scoredResults();
  const s = summarize(results);
  $('sumTitle').textContent = replay ? 'Итог повтора' : 'Итог';
  const main = core.scorer.cycles.filter((c) => c.scored);
  const from = core.scorer.cycles.find((c) => (c as ScoreCycle & { phase?: string }).phase === 'main')?.start ?? main[0]?.start ?? 0;
  const lastC = core.scorer.cycles[core.scorer.cycles.length - 1];
  const to = lastC ? lastC.start + lastC.lengthSec : from + 60;
  $('sumSub').textContent = `${j.stoppedEarly ? 'Сессия остановлена · ' : ''}основная часть ${fmtTime(Math.max(0, to - from))} · ${s.total} ${plural(s.total, 'цикл', 'цикла', 'циклов')}`;
  $('sumFails').textContent = `${s.fails} из ${s.heard}`;
  $('sumStreak').textContent = String(s.longestStreak);
  $('sumNotHeard').textContent = String(s.notHeard);
  $('sumEarly').textContent = String(s.early);
  $('sumLate').textContent = String(s.late);
  const sc = core.scorer;
  $('sumTol').textContent = sc.toleranceVaries
    ? `Допуск: начали с ${fmtNum(sc.toleranceSec)} с, закончили на ${fmtNum(Number(sc.currentToleranceSec.toFixed(2)))} с. Чем меньше, тем точнее вы дышали.${sc.closedToleranceSec === null ? '' : ` Допуск ${fmtNum(sc.closedToleranceSec)} с не удержали ${sc.toleranceTries} раза — дальше в этой сессии он не включался.`}`
    : `Допуск: ${fmtNum(sc.toleranceSec)} с.`;
  $('sumWarn').hidden = !s.unreliable;
  // Когда темп меняется каждый цикл, отметки смен только закрывают график; нужны старым журналам.
  const everyCycle = main.length > 0 && main.every((c) => c.tempoChange);
  const changes = everyCycle ? [] : core.scorer.cycles.filter((c) => c.tempoChange).map((c) => ({ t: c.start, kind: c.tempoChange! }));
  renderChart($('chart'), results, changes, from, to, core.scorer.toleranceSec, core.scorer.earlyFails);
  const rm = $('replayMatch');
  rm.hidden = !replay;
  if (replay) {
    rm.className = `callout ${replay.matches ? 'good' : 'badv'}`;
    rm.textContent = replay.details;
  }
  $('btnDlWav').hidden = replay !== null || !lastDownload?.wav;
  $('btnDlJournal').hidden = replay !== null || !debug;
  show('scrSummary');
}

$('btnAgain').addEventListener('click', () => show('scrStart'));
$('btnAbortWav').addEventListener('click', () => $('btnDlWav').click());
$('btnAbortJournal').addEventListener('click', () => $('btnDlJournal').click());
$('btnDlWav').addEventListener('click', () => lastDownload?.wav && saveFile(lastDownload.wav, `session-${stamp(lastDownload.journal)}.wav`));
$('btnDlJournal').addEventListener('click', () => {
  if (!lastDownload) return;
  saveFile(new Blob([JSON.stringify(lastDownload.journal)], { type: 'application/json' }), `session-${stamp(lastDownload.journal)}.json`);
});

// ---------- режим повтора ----------
$('replayFiles').addEventListener('change', async (ev) => {
  const files = [...((ev.target as HTMLInputElement).files ?? [])];
  (ev.target as HTMLInputElement).value = '';
  const jf = files.find((f) => f.name.endsWith('.json'));
  const wf = files.find((f) => f.name.endsWith('.wav'));
  if (!jf || !wf) {
    $('replayState').textContent = 'Нужны оба файла одной сессии: WAV и JSON.';
    return;
  }
  $('replayState').textContent = 'Считаю…';
  await new Promise((r) => setTimeout(r, 30));
  try {
    const j = JSON.parse(await jf.text()) as Journal;
    const { samples, sampleRate } = decodeWav(await wf.arrayBuffer());
    const core = replay(j, samples, sampleRate);
    const got = core.scorer.cycles.map((c) => core.scorer.results.get(c.id)).filter(Boolean);
    const same = JSON.stringify(got) === JSON.stringify(j.results) && core.thresholdDb === j.thresholdDb;
    const s1 = summarize(core.scorer.scoredResults());
    const details = same
      ? `Повтор совпадает с живой сессией: порог ${core.thresholdDb?.toFixed(1)} дБ, ${core.detections.length} выдохов, итог ${s1.fails} из ${s1.heard}.`
      : `Повтор НЕ совпадает с живой сессией. Порог: живая ${j.thresholdDb?.toFixed(2)}, повтор ${core.thresholdDb?.toFixed(2)}; выдохов: ${j.detections.length} и ${core.detections.length}; результатов: ${j.results.length} и ${got.length}.`;
    $('replayState').textContent = '';
    lastDownload = null;
    showSummary(core, j, { matches: same, details });
  } catch (err) {
    $('replayState').textContent = `Не удалось: ${err}`;
  }
});

// ---------- мелочи ----------
function fmtTime(s: number) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
function plural(n: number, one: string, few: string, many: string) {
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return one;
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return few;
  return many;
}
function fmtNum(v: number) {
  return String(v).replace('.', ',');
}
function stamp(j: Journal) {
  return j.createdAt.replace(/[:.]/g, '-').slice(0, 19);
}
