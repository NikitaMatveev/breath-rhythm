import { CONFIG } from './config';
import { calibrateValues, type Calibration } from './analysis';
import { ExhaleDetector, stats, toDb, type Stats } from './detector';
import { looksLikeHeadset } from './devices';
import { hopCenter } from './dsp';
import { SessionAudio } from './engine';
import { BreathPlayer, Beeper, type CycleInfo } from './synth';
import { encodeWavInt16 } from './wav';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const MIN_DB = -100, MAX_DB = 0;
const fmt = (db: number) => (Number.isFinite(db) ? `${db.toFixed(1)} дБ` : '—');

// ---------- состояние ----------
type Check = 'pending' | 'ok' | 'bad';
type MeasureKind = 'silence' | 'inhale' | 'exhale';

let engine: SessionAudio | null = null;
let breath: BreathPlayer | null = null;
let beeper: Beeper | null = null;
let track: MediaStreamTrack | null = null;

const measures: Partial<Record<MeasureKind, Stats & { values: number[] }>> = {};
let measuring: { kind: MeasureKind; until: number; values: number[]; el: HTMLElement } | null = null;

let thresholdDb = -50;
let thresholdManual = false;
const detector = new ExhaleDetector(thresholdDb);
let exhaleCount = 0;

let leak: null | {
  phase: 'baseline' | 'play';
  baseline: number[];
  play: number[];
  playUntil: number;
  playFrom: number;
  det: ExhaleDetector;
  falseExhales: number[];
  crossings: number;
  wasAbove: boolean;
} = null;
let leakResult: Record<string, unknown> | null = null;

const checks: Record<1 | 2 | 3, Check> = { 1: 'pending', 2: 'pending', 3: 'pending' };
let recording = false;

// для графика
const WINDOW_SEC = 20;
const frames: { t: number; db: number }[] = [];
const refExhales: { from: number; to: number }[] = [];
const detMarks: number[] = [];
const beepMarks: number[] = [];

// ---------- проверка браузера ----------
{
  const ua = navigator.userAgent;
  const isChrome = /Chrome\//.test(ua) && !/Edg\/|OPR\/|YaBrowser/.test(ua);
  const isMobile = /Android|iPhone|iPad|Mobile/.test(ua);
  $('browserWarn').hidden = isChrome && !isMobile;
}
$('micDist').textContent = CONFIG.micDistanceCm;
$('mSec').textContent = String(CONFIG.measureSec);
$('leakCycles').textContent = String(CONFIG.leakTestCycles);

// ---------- шаг 1: доступ и устройства ----------

$('btnPermit').addEventListener('click', async () => {
  $('permitError').hidden = true;
  try {
    engine ??= await SessionAudio.create();
    await engine.ctx.resume();
    breath ??= new BreathPlayer(engine.ctx);
    beeper ??= new Beeper(engine.ctx);
    breath.onCycle = onRefCycle;
    breath.nextCycleLen = () => Number(($('cycleSlider') as HTMLInputElement).value);
    await openMic();
    await startMeter(false);
    navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
    $('btnPermit').hidden = true;
    $('devices').hidden = false;
    document.querySelectorAll('section.locked').forEach((s) => s.classList.remove('locked'));
    requestAnimationFrame(draw);
  } catch (e) {
    const err = e as DOMException;
    const msg =
      err.name === 'NotAllowedError'
        ? 'Доступ к микрофону запрещён. Микрофон нужен, чтобы слышать ваш выдох; звук никуда не отправляется. Разрешите доступ: значок замка слева от адреса → «Микрофон» → «Разрешить», затем обновите страницу.'
        : err.name === 'NotFoundError'
          ? 'Микрофон не найден. Подключите проводные наушники с микрофоном.'
          : `Не удалось открыть микрофон: ${err.name} ${err.message}`;
    $('permitError').textContent = msg;
    $('permitError').hidden = false;
  }
});

/** Уровень считает тот же worklet и с теми же настройками, что и на занятии. */
async function startMeter(record: boolean) {
  const e = engine!;
  const hop = Math.round(CONFIG.meterHopSec * e.ctx.sampleRate);
  const zero = await e.start({ hopSec: CONFIG.meterHopSec, hpHz: CONFIG.detectorHpHz, lpHz: CONFIG.detectorLpHz, sections: CONFIG.hpSections, record });
  e.onLevel = (i, rms) => onLevel(zero + hopCenter(i, hop, e.ctx.sampleRate), toDb(rms));
}

async function openMic(deviceId?: string) {
  if (!engine) return;
  track = await engine.openMic(deviceId);
  await refreshDevices();
  detector.reset();
  renderTrackSettings();
}

async function refreshDevices() {
  const devs = await navigator.mediaDevices.enumerateDevices();
  const mics = devs.filter((d) => d.kind === 'audioinput');
  const outs = devs.filter((d) => d.kind === 'audiooutput');
  const currentMic = track?.getSettings().deviceId;

  const micSel = $<HTMLSelectElement>('micSelect');
  micSel.innerHTML = '';
  for (const d of mics) {
    const o = new Option(d.label || 'Микрофон без названия', d.deviceId, false, d.deviceId === currentMic);
    micSel.add(o);
  }

  const outSel = $<HTMLSelectElement>('outSelect');
  $('outLabel').hidden = !engine?.canChooseOutput;
  const prevOut = outSel.value;
  outSel.innerHTML = '';
  for (const d of outs) outSel.add(new Option(d.label || 'Устройство без названия', d.deviceId, false, d.deviceId === prevOut));

  const label = track?.label ?? '';
  $('micWarn').hidden = looksLikeHeadset(label);

  // трек пропал (выдернули наушники)
  if (track && track.readyState === 'ended') renderTrackSettings();
}

$('micSelect').addEventListener('change', (e) => openMic((e.target as HTMLSelectElement).value));
$('outSelect').addEventListener('change', async (e) => {
  try {
    await engine?.setOutput((e.target as HTMLSelectElement).value);
  } catch (err) {
    alert(`Не удалось переключить вывод: ${err}`);
  }
});

function renderTrackSettings() {
  if (!track || !engine) return;
  const s = track.getSettings() as MediaTrackSettings & { latency?: number };
  const off = (v: unknown) => v === false;
  const rows: [string, string, boolean | null][] = [
    ['Устройство', track.label || '—', null],
    ['Состояние', track.readyState === 'live' ? 'запись идёт' : 'отключено', track.readyState === 'live'],
    ['Шумоподавление', s.noiseSuppression === undefined ? 'нет данных' : s.noiseSuppression ? 'ВКЛЮЧЕНО' : 'выключено', off(s.noiseSuppression)],
    ['Эхоподавление', s.echoCancellation === undefined ? 'нет данных' : s.echoCancellation ? 'ВКЛЮЧЕНО' : 'выключено', off(s.echoCancellation)],
    ['Автогромкость', s.autoGainControl === undefined ? 'нет данных' : s.autoGainControl ? 'ВКЛЮЧЕНА' : 'выключена', off(s.autoGainControl)],
    ['Частота', `${s.sampleRate ?? engine.ctx.sampleRate} Гц (движок ${engine.ctx.sampleRate} Гц)`, null],
    ['Задержка вывода', `${Math.round(((engine.ctx.outputLatency || 0) + engine.ctx.baseLatency) * 1000)} мс`, null],
  ];
  $('trackSettings').innerHTML = rows
    .map(([k, v, ok]) => `<tr><td>${k}</td><td class="${ok === null ? '' : ok ? 'good' : 'badv'}">${escapeHtml(v)}</td></tr>`)
    .join('');
  const processingOff = off(s.noiseSuppression) && off(s.echoCancellation) && off(s.autoGainControl);
  setCheck(1, track.readyState === 'live' && processingOff ? 'ok' : 'bad');
}

// ---------- поток уровня ----------
function onLevel(t: number, db: number) {
  frames.push({ t, db });
  while (frames.length && frames[0].t < t - WINDOW_SEC - 1) frames.shift();

  const ev = detector.push(t, db);
  if (ev) {
    exhaleCount++;
    detMarks.push(ev.start);
  }

  if (measuring) {
    measuring.values.push(db);
    if (t >= measuring.until) finishMeasure();
  }

  if (leak) leakStep(t, db);
}

// ---------- шаг 2: замеры ----------
document.querySelectorAll<HTMLElement>('.measure').forEach((el) => {
  el.querySelector('button')!.addEventListener('click', () => {
    if (!engine || measuring || leak) return;
    const kind = el.dataset.kind as MeasureKind;
    measuring = { kind, until: engine.ctx.currentTime + CONFIG.measureSec, values: [], el };
    el.classList.add('running');
    el.querySelector('.res')!.textContent = 'идёт замер…';
  });
});

function finishMeasure() {
  if (!measuring) return;
  const { kind, values, el } = measuring;
  measuring = null;
  el.classList.remove('running');
  const s = stats(values);
  measures[kind] = { ...s, values };
  el.querySelector('.res')!.textContent =
    kind === 'silence' ? `фон: медиана ${fmt(s.median)}, 95% ${fmt(s.p95)}` : `громкость (90%): ${fmt(s.p90)}, макс ${fmt(s.max)}`;
  updateThresholdFromMeasures();
  evaluateCheck2();
}

/** Замеры вместе — как минута разогрева: тишина, вдохи и выдохи. Калибровка та же, что в сессии. */
function calibFromMeasures(): Calibration | null {
  const { silence, inhale, exhale } = measures;
  if (!silence || !exhale) return null;
  return calibrateValues([...silence.values, ...(inhale?.values ?? []), ...exhale.values]);
}

function updateThresholdFromMeasures() {
  const c = calibFromMeasures();
  if (c && !thresholdManual) setThreshold(c.thresholdDb, 'по замерам');
}

function evaluateCheck2() {
  const c = calibFromMeasures(), i = measures.inhale;
  const v = $('verdict2');
  if (!c || !i) {
    v.textContent = 'Нужны все три замера.';
    v.className = 'verdict muted';
    return;
  }
  const margin = c.marginDb;
  const inhaleOk = i.p90 < thresholdDb;
  const marginOk = margin >= CONFIG.calibMinMarginDb;
  const parts = [
    `Выдох громче фона на ${margin.toFixed(1)} дБ (нужно ≥ ${CONFIG.calibMinMarginDb}) — ${marginOk ? 'да' : 'нет'}.`,
    `Вдох ${inhaleOk ? 'ниже' : 'ВЫШЕ'} порога (${fmt(i.p90)} при пороге ${fmt(thresholdDb)}).`,
  ];
  v.textContent = parts.join(' ');
  v.className = `verdict ${marginOk && inhaleOk ? 'good' : 'badv'}`;
  setCheck(2, marginOk && inhaleOk ? 'ok' : 'bad');
}

// ---------- порог ----------
const thrSlider = $<HTMLInputElement>('thrSlider');
function setThreshold(db: number, source: string) {
  thresholdDb = Math.round(db * 2) / 2;
  detector.thresholdDb = thresholdDb;
  thrSlider.value = String(thresholdDb);
  $('thrVal').textContent = fmt(thresholdDb);
  $('thrSrc').textContent = source;
  $('meterThr').style.left = `${dbToPct(thresholdDb)}%`;
}
thrSlider.addEventListener('input', () => {
  thresholdManual = true;
  setThreshold(Number(thrSlider.value), 'вручную');
  if (measures.silence && measures.exhale && measures.inhale) evaluateCheck2();
});
$('thrSrc').addEventListener('dblclick', () => {
  thresholdManual = false;
  updateThresholdFromMeasures();
});
setThreshold(thresholdDb, 'по умолчанию — сделайте замеры');

// ---------- шаг: эталон и сигнал ----------
const cycleSlider = $<HTMLInputElement>('cycleSlider');
cycleSlider.min = String(CONFIG.cycleMinSec);
cycleSlider.max = String(CONFIG.cycleMaxSec);
cycleSlider.value = String(CONFIG.warmupCycleSec);
const syncCycle = () => ($('cycleVal').textContent = `${Number(cycleSlider.value).toFixed(1)} с`);
cycleSlider.addEventListener('input', syncCycle);
syncCycle();

const refVol = $<HTMLInputElement>('refVol');
refVol.value = String(CONFIG.referenceVolume);
const syncRefVol = () => {
  $('refVolVal').textContent = `${Math.round(Number(refVol.value) * 100)}%`;
  breath?.setVolume(Number(refVol.value));
};
refVol.addEventListener('input', syncRefVol);
syncRefVol();

const beepVol = $<HTMLInputElement>('beepVol');
beepVol.value = String(CONFIG.beepVolume);
const syncBeepVol = () => {
  $('beepVolVal').textContent = `${Math.round(Number(beepVol.value) * 100)}%`;
  beeper?.setVolume(Number(beepVol.value));
};
beepVol.addEventListener('input', syncBeepVol);
syncBeepVol();

$('btnRef').addEventListener('click', () => {
  if (!breath || leak) return;
  if (breath.playing) stopRef();
  else {
    breath.setVolume(Number(refVol.value));
    breath.start();
    $('btnRef').textContent = '■ Остановить эталон';
  }
});
function stopRef() {
  breath?.stop();
  $('btnRef').textContent = '▶ Эталонное дыхание';
  // убрать будущие отметки, которые уже не прозвучат
  const now = engine?.ctx.currentTime ?? 0;
  for (const r of refExhales) if (r.to > now) r.to = Math.max(r.from, now);
}

$('btnBeep').addEventListener('click', () => {
  if (!beeper || !engine) return;
  const at = engine.ctx.currentTime + 0.02;
  beeper.setVolume(Number(beepVol.value));
  beeper.play(at);
  beepMarks.push(at);
});

let onCycleExtra: ((c: CycleInfo) => void) | null = null;
function onRefCycle(c: CycleInfo) {
  refExhales.push({ from: c.exhaleStart, to: c.end });
  onCycleExtra?.(c);
}

// ---------- шаг 3: утечка эталона в микрофон ----------
$('btnLeak').addEventListener('click', () => {
  if (!engine || !breath || !beeper || leak) return;
  if (measuring) return;
  stopRef();
  leakResult = null;
  $('leakResult').hidden = true;
  $('leakAdvice').hidden = true;
  ($('btnLeak') as HTMLButtonElement).disabled = true;
  leak = {
    phase: 'baseline',
    baseline: [],
    play: [],
    playFrom: engine.ctx.currentTime + 3,
    playUntil: Infinity,
    det: new ExhaleDetector(thresholdDb),
    falseExhales: [],
    crossings: 0,
    wasAbove: false,
  };
  setTimeout(startLeakPlayback, 3000);
});

function startLeakPlayback() {
  if (!leak || !engine || !breath || !beeper) return;
  const cycleLen = Number(cycleSlider.value);
  let n = 0;
  const startAt = engine.ctx.currentTime + 0.1;
  leak.phase = 'play';
  leak.playFrom = startAt;
  leak.playUntil = startAt + cycleLen * CONFIG.leakTestCycles + 1.5; // хвост на затухание
  breath.nextCycleLen = () => cycleLen;
  onCycleExtra = (c) => {
    if (n++ >= CONFIG.leakTestCycles) return;
    const at = c.exhaleStart + CONFIG.leakBeepOffsetSec;
    beeper!.play(at);
    beepMarks.push(at);
  };
  breath.setVolume(Number(refVol.value));
  beeper.setVolume(Number(beepVol.value));
  breath.start(startAt);
  $('btnRef').textContent = '■ Остановить эталон';
  // остановить эталон ровно после N циклов
  const stopIn = (startAt + cycleLen * CONFIG.leakTestCycles - engine.ctx.currentTime) * 1000;
  setTimeout(() => {
    onCycleExtra = null;
    stopRef();
    breath!.nextCycleLen = () => Number(cycleSlider.value);
  }, stopIn);
}

function leakStep(t: number, db: number) {
  if (!leak) return;
  if (leak.phase === 'baseline') {
    leak.baseline.push(db);
    $('leakProgress').textContent = `тишина… ${Math.max(0, leak.playFrom - t).toFixed(0)} с`;
    return;
  }
  if (t < leak.playFrom) return;
  leak.play.push(db);
  const above = db >= thresholdDb;
  if (above && !leak.wasAbove) leak.crossings++;
  leak.wasAbove = above;
  const ev = leak.det.push(t, db);
  if (ev) leak.falseExhales.push(ev.start - leak.playFrom);
  $('leakProgress').textContent = `эталон играет… ${Math.max(0, leak.playUntil - t).toFixed(0)} с`;
  if (t >= leak.playUntil) finishLeak();
}

function finishLeak() {
  if (!leak) return;
  const base = stats(leak.baseline);
  const play = stats(leak.play);
  const pass = leak.falseExhales.length === 0;
  const margin = thresholdDb - play.max;
  leakResult = {
    pass,
    thresholdDb,
    referenceVolume: Number(refVol.value),
    beepVolume: Number(beepVol.value),
    cycleSec: Number(cycleSlider.value),
    baselineP95Db: round(base.p95),
    playP95Db: round(play.p95),
    playMaxDb: round(play.max),
    leakageDb: round(play.p95 - base.p95),
    marginToThresholdDb: round(margin),
    thresholdCrossings: leak.crossings,
    falseExhalesAtSec: leak.falseExhales.map(round),
  };
  const rows: [string, string, boolean | null][] = [
    ['Ложных выдохов', String(leak.falseExhales.length), pass],
    ['Пересечений порога (любых)', String(leak.crossings), leak.crossings === 0 ? true : null],
    ['Фон в тишине (95%)', fmt(base.p95), null],
    ['Фон при эталоне (95%)', fmt(play.p95), null],
    ['Подъём фона от эталона', `${(play.p95 - base.p95).toFixed(1)} дБ`, null],
    ['Максимум при эталоне', fmt(play.max), null],
    ['Запас до порога', `${margin.toFixed(1)} дБ`, margin >= 3 ? true : margin >= 0 ? null : false],
  ];
  $('leakResult').innerHTML = rows
    .map(([k, v, ok]) => `<tr><td>${k}</td><td class="${ok === null ? '' : ok ? 'good' : 'badv'}">${v}</td></tr>`)
    .join('');
  $('leakResult').hidden = false;
  $('leakAdvice').hidden = pass && margin >= 0;
  $('leakProgress').textContent = pass ? (margin < 3 ? 'пройдено, но запас мал' : 'пройдено') : 'не пройдено';
  ($('btnLeak') as HTMLButtonElement).disabled = false;
  setCheck(3, pass ? 'ok' : 'bad');
  leak = null;
}

// ---------- итог ----------
function setCheck(n: 1 | 2 | 3, s: Check) {
  checks[n] = s;
  const b = $(`b${n}`);
  b.className = `badge ${s === 'ok' ? 'ok' : s === 'bad' ? 'bad' : ''}`;
  b.textContent = s === 'ok' ? '✓' : s === 'bad' ? '✕' : String(n);
  renderSummary();
}

function renderSummary() {
  const names = {
    1: 'Chrome видит микрофон наушников и пишет без обработки',
    2: 'Выдох ртом заметно громче фона, вдох носом почти не слышен',
    3: 'Эталон и сигнал на рабочей громкости не переходят порог',
  } as const;
  $('summary').innerHTML = ([1, 2, 3] as const)
    .map((n) => {
      const s = checks[n];
      const mark = s === 'ok' ? '<span class="good">✓</span>' : s === 'bad' ? '<span class="badv">✕</span>' : '<span class="muted">○</span>';
      return `<li>${mark} ${names[n]}</li>`;
    })
    .join('');
}
renderSummary();

function buildReport() {
  const s = track?.getSettings();
  return {
    stage: 0,
    date: new Date().toISOString(),
    userAgent: navigator.userAgent,
    microphone: track?.label,
    trackSettings: s && {
      echoCancellation: s.echoCancellation,
      noiseSuppression: s.noiseSuppression,
      autoGainControl: s.autoGainControl,
      sampleRate: s.sampleRate,
    },
    contextSampleRate: engine?.ctx.sampleRate,
    checks,
    thresholdDb,
    thresholdSource: thresholdManual ? 'manual' : 'measured',
    levelFilter: { hpHz: CONFIG.detectorHpHz, lpHz: CONFIG.detectorLpHz, sections: CONFIG.hpSections },
    calibration: calibFromMeasures(),
    measures: Object.fromEntries(
      Object.entries(measures).map(([k, v]) => [k, { median: round(v!.median), p90: round(v!.p90), p95: round(v!.p95), max: round(v!.max) }]),
    ),
    leakTest: leakResult,
    config: CONFIG,
  };
}

$('btnCopy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(JSON.stringify(buildReport(), null, 2));
  $('btnCopy').textContent = 'Скопировано';
  setTimeout(() => ($('btnCopy').textContent = 'Скопировать отчёт'), 1500);
});
$('btnReport').addEventListener('click', () => {
  download(new Blob([JSON.stringify(buildReport(), null, 2)], { type: 'application/json' }), `stage0-report-${stamp()}.json`);
});
$('btnRec').addEventListener('click', async () => {
  if (!engine || measuring || leak) return; // запись перезапускает отсчёт уровня
  if (!recording) {
    await startMeter(true);
    recording = true;
    $('btnRec').textContent = '■ Остановить и скачать';
    $('recState').textContent = 'идёт запись микрофона';
  } else {
    recording = false;
    download(encodeWavInt16(await engine.stop(), engine.ctx.sampleRate), `stage0-mic-${stamp()}.wav`);
    await startMeter(false);
    $('btnRec').textContent = '● Записать WAV';
    $('recState').textContent = '';
  }
});

// ---------- отрисовка ----------
function dbToPct(db: number) {
  return Math.max(0, Math.min(100, ((db - MIN_DB) / (MAX_DB - MIN_DB)) * 100));
}

const canvas = $<HTMLCanvasElement>('graph');
const g = canvas.getContext('2d')!;
function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function draw() {
  requestAnimationFrame(draw);
  if (!engine) return;
  const last = frames[frames.length - 1];
  if (last) {
    $('meterFill').style.width = `${dbToPct(last.db)}%`;
    $('meterDb').textContent = fmt(last.db);
  }
  const lamp = $('lamp');
  lamp.className = `lamp ${detector.isConfirmed ? 'on' : detector.isAbove ? 'above' : ''}`;
  $('exCount').textContent = String(exhaleCount);

  // холст в реальных пикселях
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(canvas.clientWidth * dpr), H = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  const now = engine.ctx.currentTime;
  const t0 = now - WINDOW_SEC;
  const x = (t: number) => ((t - t0) / WINDOW_SEC) * W;
  const y = (db: number) => H - (dbToPct(db) / 100) * H;

  g.clearRect(0, 0, W, H);

  // выдохи эталона
  g.fillStyle = cssVar('--ref');
  for (const r of refExhales) if (r.to > t0 && r.from < now) g.fillRect(x(r.from), 0, x(Math.min(r.to, now)) - x(r.from), H);
  while (refExhales.length && refExhales[0].to < t0 - 5) refExhales.shift();

  // сетка
  g.strokeStyle = cssVar('--line');
  g.fillStyle = cssVar('--muted');
  g.lineWidth = 1;
  g.font = `${11 * dpr}px ui-monospace, Menlo, monospace`;
  for (let db = -80; db <= -10; db += 10) {
    g.beginPath();
    g.moveTo(0, y(db));
    g.lineTo(W, y(db));
    g.stroke();
    g.fillText(`${db}`, 4 * dpr, y(db) - 2 * dpr);
  }

  // уровень
  g.strokeStyle = cssVar('--fg');
  g.lineWidth = 1.5 * dpr;
  g.beginPath();
  let started = false;
  for (const f of frames) {
    if (f.t < t0) continue;
    if (!started) {
      g.moveTo(x(f.t), y(f.db));
      started = true;
    } else g.lineTo(x(f.t), y(f.db));
  }
  g.stroke();

  // порог
  g.strokeStyle = cssVar('--thr');
  g.lineWidth = 1.5 * dpr;
  g.setLineDash([6 * dpr, 4 * dpr]);
  g.beginPath();
  g.moveTo(0, y(thresholdDb));
  g.lineTo(W, y(thresholdDb));
  g.stroke();
  g.setLineDash([]);

  // найденные выдохи и сигналы
  const vmark = (t: number, color: string, w: number) => {
    if (t < t0 || t > now) return;
    g.fillStyle = color;
    g.fillRect(x(t) - (w * dpr) / 2, 0, w * dpr, H);
  };
  for (const t of detMarks) vmark(t, cssVar('--det'), 3);
  for (const t of beepMarks) vmark(t, cssVar('--beep'), 2);
  while (detMarks.length && detMarks[0] < t0 - 5) detMarks.shift();
  while (beepMarks.length && beepMarks[0] < t0 - 5) beepMarks.shift();
}

// ---------- мелочи ----------
function round(v: number) {
  return Math.round(v * 10) / 10;
}
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}
function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

// Вкладка ушла в фон или трек оборвался — показать состояние
document.addEventListener('visibilitychange', () => renderTrackSettings());
setInterval(() => {
  if (track && track.readyState === 'ended') renderTrackSettings();
}, 1000);
