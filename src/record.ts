import { CONFIG } from './config';
import { AudioEngine } from './audio';
import { toDb } from './detector';
import { looksLikeHeadset, micErrorText } from './devices';
import { newSeed, planSession, type PlannedCycle } from './sequence';
import { store, type SessionJournal } from './store';
import { BreathPlayer, playChime } from './synth';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const VOL_KEY = 'br.referenceVolume';

let engine: AudioEngine | null = null;
let breath: BreathPlayer | null = null;
let track: MediaStreamTrack | null = null;
let minutes: number = CONFIG.recordMinutes[CONFIG.recordMinutes.length - 1];
let lastDb = -Infinity;

let run: null | {
  seed: number;
  plan: PlannedCycle[];
  sessionStartCtx: number;
  offset: number;
  endCtx: number;
  finishing: boolean;
  wakeLock: WakeLockSentinel | null;
} = null;

$('micDist').textContent = CONFIG.micDistanceCm;

// ---------- длительность ----------
{
  const seg = document.createElement('div');
  seg.className = 'seg';
  for (const m of CONFIG.recordMinutes) {
    const b = document.createElement('button');
    b.textContent = `${m} мин`;
    b.className = m === minutes ? 'on' : '';
    b.onclick = () => {
      minutes = m;
      seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    };
    seg.append(b);
  }
  const label = document.createElement('span');
  label.className = 'muted';
  label.textContent = '+ 1 мин разогрева';
  $('durations').append('Основная часть ', seg, label);
}

// ---------- громкость ----------
const refVol = $<HTMLInputElement>('refVol');
refVol.value = localStorage.getItem(VOL_KEY) ?? String(CONFIG.referenceVolume);
const syncVol = () => {
  $('refVolVal').textContent = `${Math.round(Number(refVol.value) * 100)}%`;
  localStorage.setItem(VOL_KEY, refVol.value);
  breath?.setVolume(Number(refVol.value));
};
refVol.addEventListener('input', syncVol);
syncVol();

// ---------- микрофон ----------
$('btnPermit').addEventListener('click', async () => {
  $('permitError').hidden = true;
  try {
    engine ??= await AudioEngine.create();
    await engine.ctx.resume();
    breath ??= new BreathPlayer(engine.ctx);
    engine.onLevel = (f) => {
      lastDb = toDb(f.rms);
      if (run && !run.finishing && f.t >= run.endCtx) finish(false);
    };
    await openMic();
    navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
    $('btnPermit').hidden = true;
    $('form').hidden = false;
    requestAnimationFrame(draw);
  } catch (e) {
    $('permitError').textContent = micErrorText(e);
    $('permitError').hidden = false;
  }
});

async function openMic(deviceId?: string) {
  if (!engine) return;
  track = await engine.openMic(deviceId);
  const mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const sel = $<HTMLSelectElement>('micSelect');
  sel.innerHTML = '';
  const cur = track.getSettings().deviceId;
  for (const d of mics) sel.add(new Option(d.label || 'Микрофон без названия', d.deviceId, false, d.deviceId === cur));
  $('micWarn').hidden = looksLikeHeadset(track.label);
}
$('micSelect').addEventListener('change', (e) => openMic((e.target as HTMLSelectElement).value));

async function onDeviceChange() {
  // наушники выдернули во время записи — сохраняем то, что есть
  if (run && track?.readyState === 'ended') finish(true, 'Микрофон отключился, запись остановлена.');
}

// ---------- пробное прослушивание ----------
$('btnTry').addEventListener('click', () => {
  if (!breath || run) return;
  if (breath.playing) {
    breath.stop();
    $('btnTry').textContent = '▶ Послушать эталон';
  } else {
    breath.nextCycleLen = () => CONFIG.warmupCycleSec;
    breath.setVolume(Number(refVol.value));
    breath.start();
    $('btnTry').textContent = '■ Остановить';
  }
});

// ---------- сессия ----------
$('btnStart').addEventListener('click', async () => {
  if (!engine || !breath || run) return;
  breath.stop();
  $('btnTry').textContent = '▶ Послушать эталон';
  const seed = newSeed();
  const plan = planSession(seed, { warmupSec: CONFIG.warmupSec, mainSec: minutes * 60 });

  engine.startRecording();
  // ждём первую пачку сэмплов, чтобы знать время начала записи
  const t0 = performance.now();
  while (engine.recordStartTime === null && performance.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 20));
  if (engine.recordStartTime === null) {
    await engine.stopRecording();
    alert('Микрофон не отдаёт звук. Проверьте подключение наушников.');
    return;
  }
  const sessionStartCtx = engine.ctx.currentTime + 0.5;
  const last = plan[plan.length - 1];
  run = {
    seed,
    plan,
    sessionStartCtx,
    offset: sessionStartCtx - engine.recordStartTime,
    endCtx: sessionStartCtx + last.start + last.lengthSec + 1.0,
    finishing: false,
    wakeLock: null,
  };
  try {
    run.wakeLock = await navigator.wakeLock?.request('screen');
  } catch {
    /* не критично */
  }

  let i = 0;
  breath.nextCycleLen = () => plan[i++]?.lengthSec ?? null;
  breath.onCycle = () => {};
  breath.onFinished = () => {};
  breath.setVolume(Number(refVol.value));
  breath.start(sessionStartCtx);
  const firstMain = plan.find((c) => c.phase === 'main');
  if (firstMain) playChime(engine.ctx, sessionStartCtx + firstMain.start - 0.05);

  $('setup').hidden = true;
  $('done').hidden = true;
  $('running').hidden = false;
});

$('btnStop').addEventListener('click', () => finish(true));

async function finish(early: boolean, note = '') {
  if (!run || !engine || !breath || run.finishing) return;
  run.finishing = true;
  breath.stop();
  const r = run;
  const { wav, seconds } = await engine.stopRecording();
  r.wakeLock?.release().catch(() => {});

  const cycles = r.plan
    .map((c) => ({ ...c, startRec: round3(r.offset + c.start), exhaleStartRec: round3(r.offset + c.exhaleStart) }))
    .filter((c) => c.exhaleStartRec < seconds);
  const warm = r.plan.filter((c) => c.phase === 'warmup');
  const lastWarm = warm[warm.length - 1];
  const journal: SessionJournal = {
    id: `s-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
    createdAt: new Date().toISOString(),
    seed: r.seed,
    sampleRate: engine.ctx.sampleRate,
    durationSec: round3(seconds),
    warmupEndSec: round3(r.offset + lastWarm.start + lastWarm.lengthSec),
    sessionOffsetSec: round3(r.offset),
    cycles,
    microphone: track?.label ?? '',
    referenceVolume: Number(refVol.value),
    stoppedEarly: early,
    config: CONFIG,
  };
  await store.saveSession(journal, wav);
  run = null;

  $('running').hidden = true;
  $('done').hidden = false;
  $('doneText').textContent =
    `${note ? note + ' ' : ''}Длительность ${fmtTime(seconds)}, циклов эталона: ${cycles.length}${early ? ' (остановлено раньше)' : ''}.`;
  ($('toLabel') as HTMLAnchorElement).href = `./label.html#${journal.id}`;
  renderSaved();
}

$('btnAgain').addEventListener('click', () => {
  $('done').hidden = true;
  $('setup').hidden = false;
});

// ---------- отрисовка ----------
const pct = (db: number) => Math.max(0, Math.min(100, ((db + 90) / 90) * 100));
function draw() {
  requestAnimationFrame(draw);
  $('meterFill').style.width = `${pct(lastDb)}%`;
  $('meterFill2').style.width = `${pct(lastDb)}%`;
  $('meterDb').textContent = Number.isFinite(lastDb) ? `${lastDb.toFixed(1)} дБ` : '— дБ';
  if (run && engine) {
    const now = engine.ctx.currentTime;
    const firstMain = run.plan.find((c) => c.phase === 'main');
    const mainAt = run.sessionStartCtx + (firstMain?.start ?? 0);
    $('phase').textContent = now < run.sessionStartCtx ? 'Приготовьтесь' : now < mainAt ? 'Разогрев' : 'Основная часть';
    $('remain').textContent = fmtTime(Math.max(0, run.endCtx - 1 - now));
  }
}

async function renderSaved() {
  const js = await store.listJournals();
  const labels = new Map((await store.listLabels()).map((l) => [l.id, l]));
  $('savedList').textContent = js.length
    ? `${js.length} ${plural(js.length, 'запись', 'записи', 'записей')}, размечено полностью: ${js.filter((j) => labels.get(j.id)?.complete).length}.`
    : 'Пока ничего. Нужно 3–5 сессий.';
}
renderSaved();

function fmtTime(s: number) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
function round3(v: number) {
  return Math.round(v * 1000) / 1000;
}
function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
