import { CONFIG } from './config';
import { calibrate, detect, levels, match, passes, type Calibration, type Levels, type MatchResult } from './analysis';
import { store, type SessionJournal, type SessionLabels } from './store';
import { decodeWav } from './wav';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const VARIANTS = CONFIG.analysisVariants;
type VariantId = (typeof VARIANTS)[number]['id'];

interface VariantAnalysis {
  id: VariantId;
  name: string;
  levels: Levels;
  calib: Calibration;
  dets: number[];
}
interface Analysis {
  sampleRate: number;
  samples: Float32Array;
  duration: number;
  variants: VariantAnalysis[];
  /** огибающая для рисования: мин/макс на шаг */
  wmin: Float32Array;
  wmax: Float32Array;
  peak: number;
}

const analyses = new Map<string, Analysis>();
let journals: SessionJournal[] = [];
let labelsById = new Map<string, SessionLabels>();

let cur: null | { j: SessionJournal; a: Analysis; labels: number[]; complete: boolean } = null;
let variantId: VariantId = VARIANTS[1]?.id ?? VARIANTS[0].id;
let viewSec = 20;
let viewStart = 0;
let cursor = 0;

// ---------- анализ ----------
async function analyse(j: SessionJournal): Promise<Analysis> {
  const cached = analyses.get(j.id);
  if (cached) return cached;
  const blob = await store.getAudio(j.id);
  if (!blob) throw new Error('Аудио записи не найдено');
  const { samples, sampleRate } = decodeWav(await blob.arrayBuffer());
  const calFrom = j.sessionOffsetSec + CONFIG.calibSkipSec;
  const variants = VARIANTS.map((v) => {
    const l = levels(samples, sampleRate, CONFIG.meterHopSec, v.hpHz, CONFIG.hpSections, v.lpHz);
    const calib = calibrate(l, calFrom, j.warmupEndSec);
    return { id: v.id, name: v.name, levels: l, calib, dets: detect(l, calib.thresholdDb) };
  });
  const hop = Math.round(CONFIG.meterHopSec * sampleRate);
  const n = Math.floor(samples.length / hop);
  const wmin = new Float32Array(n), wmax = new Float32Array(n);
  const abs: number[] = [];
  for (let i = 0; i < n; i++) {
    let lo = 0, hi = 0;
    for (let k = i * hop; k < (i + 1) * hop; k++) {
      const s = samples[k];
      if (s < lo) lo = s;
      if (s > hi) hi = s;
    }
    wmin[i] = lo;
    wmax[i] = hi;
    abs.push(Math.max(hi, -lo));
  }
  abs.sort((a, b) => a - b);
  const peak = Math.max(1e-4, abs[Math.floor(abs.length * 0.999)] ?? 1);
  const a: Analysis = { sampleRate, samples, duration: samples.length / sampleRate, variants, wmin, wmax, peak };
  analyses.set(j.id, a);
  return a;
}

/** Та же запись, но пороги — из другой записи (для проверки утечки: в ней самой нет выдохов). */
function withThresholdsOf(a: Analysis, other: Analysis): Analysis {
  return {
    ...a,
    variants: a.variants.map((v, i) => {
      const calib = other.variants[i].calib;
      return { ...v, calib, dets: detect(v.levels, calib.thresholdDb) };
    }),
  };
}

const thrFrom = $<HTMLSelectElement>('thrFrom');
function fillThrFrom(id: string) {
  thrFrom.innerHTML = '';
  thrFrom.add(new Option('по этой записи', ''));
  for (const j of journals) if (j.id !== id) thrFrom.add(new Option(`из записи ${new Date(j.createdAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}`, j.id));
}
thrFrom.addEventListener('change', async () => {
  if (!cur) return;
  const c = cur, id = thrFrom.value;
  const other = journals.find((j) => j.id === id);
  const own = await analyse(c.j);
  const a = other ? withThresholdsOf(own, await analyse(other)) : own;
  if (cur !== c || thrFrom.value !== id) return; // за время анализа выбрали другое
  c.a = a;
  renderOne();
  draw();
});

// ---------- список ----------
async function loadList() {
  journals = (await store.listJournals()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  labelsById = new Map((await store.listLabels()).map((l) => [l.id, l]));
  renderList();
  renderAll();
}

function renderList() {
  $('noSessions').hidden = journals.length > 0;
  const t = $('sessions');
  t.innerHTML = journals.length
    ? '<tr><th>Запись</th><th class="num">Длительность</th><th class="num">Циклов</th><th class="num">Отметок</th><th>Разметка</th></tr>'
    : '';
  for (const j of journals) {
    const l = labelsById.get(j.id);
    const tr = document.createElement('tr');
    tr.className = cur?.j.id === j.id ? 'cur' : '';
    tr.innerHTML = `<td>${new Date(j.createdAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}${j.stoppedEarly ? ' <span class="muted">(остановлена)</span>' : ''}</td>
      <td class="num">${fmtTime(j.durationSec)}</td><td class="num">${j.cycles.length}</td>
      <td class="num">${l?.exhales.length ?? 0}</td><td>${l?.complete ? '<span class="good">✓ закончена</span>' : '<span class="muted">—</span>'}</td>`;
    tr.onclick = () => (location.hash = j.id);
    (t.querySelector('tbody') ?? t).append(tr);
  }
}

// ---------- открытие записи ----------
async function openSession(id: string) {
  const j = journals.find((x) => x.id === id);
  if (!j) return;
  stopPlay();
  $('editor').hidden = false;
  $('edTitle').textContent = 'Загрузка и анализ…';
  const a = await analyse(j);
  const l = labelsById.get(id);
  cur = { j, a, labels: [...(l?.exhales ?? [])].sort((x, y) => x - y), complete: l?.complete ?? false };
  viewStart = Math.max(0, j.sessionOffsetSec - 1);
  cursor = viewStart;
  fillThrFrom(id);
  $('edTitle').textContent = `Запись от ${new Date(j.createdAt).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })} · ${fmtTime(j.durationSec)} · ${j.microphone}`;
  ($('complete') as HTMLInputElement).checked = cur.complete;
  renderList();
  renderOne();
  draw();
}

window.addEventListener('hashchange', () => openSession(location.hash.slice(1)));

// ---------- сохранение разметки ----------
let saveTimer: number | null = null;
function labelsChanged() {
  if (!cur) return;
  cur.labels.sort((a, b) => a - b);
  const rec: SessionLabels = { id: cur.j.id, exhales: cur.labels.map((x) => Math.round(x * 1000) / 1000), complete: cur.complete, updatedAt: new Date().toISOString() };
  labelsById.set(rec.id, rec);
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => store.saveLabels(rec), 300);
  renderOne();
  renderList();
  renderAll();
  draw();
}

$('complete').addEventListener('change', (e) => {
  if (!cur) return;
  cur.complete = (e.target as HTMLInputElement).checked;
  labelsChanged();
});
$('btnClear').addEventListener('click', () => {
  if (!cur || !cur.labels.length) return;
  if (!confirm(`Удалить все ${cur.labels.length} отметок этой записи?`)) return;
  cur.labels = [];
  labelsChanged();
});
$('btnDelete').addEventListener('click', async () => {
  if (!cur) return;
  if (!confirm('Удалить запись, её звук и разметку из этого браузера? Отменить будет нельзя.')) return;
  stopPlay();
  const id = cur.j.id;
  await store.deleteSession(id);
  analyses.delete(id);
  cur = null;
  $('editor').hidden = true;
  history.replaceState(null, '', location.pathname);
  await loadList();
});

// ---------- экспорт / импорт ----------
$('btnExport').addEventListener('click', async () => {
  if (!cur) return;
  const wav = await store.getAudio(cur.j.id);
  const doc = {
    journal: cur.j,
    labels: labelsById.get(cur.j.id) ?? { id: cur.j.id, exhales: cur.labels, complete: cur.complete },
    analysis: cur.a.variants.map((v) => ({ id: v.id, calib: v.calib, detections: v.dets.map((x) => Math.round(x * 1000) / 1000) })),
  };
  download(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `${cur.j.id}.json`);
  if (wav) setTimeout(() => download(wav, `${cur!.j.id}.wav`), 300);
});

$('importFiles').addEventListener('change', async (e) => {
  const files = [...((e.target as HTMLInputElement).files ?? [])];
  const jsons = files.filter((f) => f.name.endsWith('.json'));
  const wavs = new Map(files.filter((f) => f.name.endsWith('.wav')).map((f) => [f.name.replace(/\.wav$/, ''), f]));
  let n = 0;
  for (const f of jsons) {
    try {
      const doc = JSON.parse(await f.text());
      const j: SessionJournal = doc.journal;
      const wav = wavs.get(j.id) ?? wavs.get(f.name.replace(/\.json$/, ''));
      if (!wav) {
        alert(`Для ${f.name} не выбран WAV-файл с тем же именем.`);
        continue;
      }
      await store.saveSession(j, wav);
      if (doc.labels) await store.saveLabels(doc.labels);
      analyses.delete(j.id);
      n++;
    } catch (err) {
      alert(`Не удалось загрузить ${f.name}: ${err}`);
    }
  }
  (e.target as HTMLInputElement).value = '';
  if (n) await loadList();
});

// ---------- метрики ----------
const pct = (v: number) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');
const sec = (v: number) => (Number.isFinite(v) ? `${v.toFixed(2)} с` : '—');
const cls = (ok: boolean) => (ok ? 'good' : 'badv');

function metricsRows(rows: { name: string; m: MatchResult; extra?: string }[], withCalib: VariantAnalysis[] | null) {
  const head = `<tr><th>Анализ</th>${withCalib ? '<th class="num">Порог</th><th class="num">Зазор выдох−фон</th>' : ''}
    <th class="num">Отметок</th><th class="num">Найдено из отмеченных</th><th class="num">Ложных (на 20)</th>
    <th class="num">Ошибка начала: медиана / 90% / макс</th><th class="num">Сдвиг</th><th>Итог</th></tr>`;
  return (
    head +
    rows
      .map(({ name, m }, i) => {
        const p = passes(m);
        const ok = p.recall && p.falses && p.onset;
        const c = withCalib?.[i]?.calib;
        return `<tr><td>${name}</td>
        ${c ? `<td class="num">${c.thresholdDb.toFixed(1)} дБ</td><td class="num">${c.marginDb.toFixed(1)} дБ</td>` : ''}
        <td class="num">${m.labels}</td>
        <td class="num ${cls(p.recall)}">${m.labels - m.missed.length} · ${pct(m.recall)}</td>
        <td class="num ${cls(p.falses)}">${m.falses.length} · ${Number.isFinite(m.falsePer20) ? m.falsePer20.toFixed(1) : '—'}</td>
        <td class="num ${cls(p.onset)}">${sec(m.errMedian)} / ${sec(m.errP90)} / ${sec(m.errMax)}</td>
        <td class="num">${Number.isFinite(m.bias) ? `${m.bias > 0 ? '+' : ''}${m.bias.toFixed(2)} с` : '—'}</td>
        <td>${m.labels ? (ok ? '<span class="good">✓ проходит</span>' : '<span class="badv">✕</span>') : ''}</td></tr>`;
      })
      .join('')
  );
}

function renderOne() {
  if (!cur) return;
  const c = cur;
  $('labCount').textContent = `отметок: ${c.labels.length}`;
  if (!c.labels.length && thrFrom.value) {
    $('metricsOne').innerHTML =
      '<tr><th>Анализ</th><th class="num">Порог</th><th class="num">Найдено без отметок (ложных)</th></tr>' +
      c.a.variants
        .map((v) => {
          const n = v.dets.filter((t) => t >= c.j.sessionOffsetSec).length;
          return `<tr><td>${v.name}</td><td class="num">${v.calib.thresholdDb.toFixed(1)} дБ</td><td class="num ${cls(n === 0)}">${n}</td></tr>`;
        })
        .join('');
    return;
  }
  if (!c.labels.length) {
    $('metricsOne').innerHTML = '<tr><td class="muted">Поставьте отметки, и здесь появится сравнение.</td></tr>';
    return;
  }
  $('metricsOne').innerHTML = metricsRows(
    c.a.variants.map((v) => ({ name: v.name, m: match(c.labels, v.dets) })),
    c.a.variants,
  );
}

let allSeq = 0;
async function renderAll() {
  const seq = ++allSeq;
  $('cRecall').textContent = pct(CONFIG.passRecall);
  $('cFalse').textContent = String(CONFIG.passFalsePer20);
  $('cErr').textContent = String(CONFIG.passOnsetErrorSec).replace('.', ',');
  const done = journals.filter((j) => labelsById.get(j.id)?.complete);
  if (!done.length) {
    $('metricsAll').innerHTML = '';
    $('allNote').textContent = 'Пока нет записей с законченной разметкой. Отметьте «Разметка этой записи закончена».';
    return;
  }
  $('allNote').textContent = 'Считаю…';
  const per = new Map<VariantId, MatchResult[]>();
  for (const j of done) {
    const a = await analyse(j);
    const labs = labelsById.get(j.id)!.exhales;
    for (const v of a.variants) {
      const arr = per.get(v.id) ?? [];
      arr.push(match(labs, v.dets));
      per.set(v.id, arr);
    }
  }
  if (seq !== allSeq) return;
  const rows = VARIANTS.map((v) => ({ name: v.name, m: pool(per.get(v.id) ?? []) }));
  $('metricsAll').innerHTML = metricsRows(rows, null);
  $('allNote').textContent = `Записей с законченной разметкой: ${done.length}${done.length < 3 ? ' — для решения нужно хотя бы 3' : ''}.`;
}

/** Объединяет результаты нескольких записей в один. */
function pool(ms: MatchResult[]): MatchResult {
  const pairs = ms.flatMap((m) => m.pairs.map(([a, b]) => [a, b] as [number, number]));
  const labels = ms.reduce((s, m) => s + m.labels, 0);
  const missed = ms.flatMap((m) => m.missed);
  const falses = ms.flatMap((m) => m.falses);
  const errs = pairs.map(([a, b]) => Math.abs(b - a)).sort((x, y) => x - y);
  const q = (p: number) => (errs.length ? errs[Math.min(errs.length - 1, Math.floor(p * errs.length))] : NaN);
  return {
    labels,
    detections: ms.reduce((s, m) => s + m.detections, 0),
    pairs,
    missed,
    falses,
    recall: labels ? pairs.length / labels : NaN,
    falsePer20: labels ? (falses.length / labels) * 20 : NaN,
    errMedian: q(0.5),
    errP90: q(0.9),
    errMax: errs.length ? errs[errs.length - 1] : NaN,
    bias: pairs.length ? pairs.reduce((s, [a, b]) => s + (b - a), 0) / pairs.length : NaN,
  };
}

// ---------- управление видом ----------
const variantSel = $<HTMLSelectElement>('variantSel');
for (const v of VARIANTS) variantSel.add(new Option(v.name, v.id, false, v.id === variantId));
variantSel.addEventListener('change', () => {
  variantId = variantSel.value as VariantId;
  draw();
});
$('showDet').addEventListener('change', draw);

{
  const z = $('zoom');
  for (const s of [10, 20, 40, 80]) {
    const b = document.createElement('button');
    b.textContent = `${s} с`;
    b.className = s === viewSec ? 'on' : '';
    b.onclick = () => {
      const center = viewStart + viewSec / 2;
      viewSec = s;
      setView(center - s / 2);
      z.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    };
    z.append(b);
  }
}

function setView(start: number) {
  if (!cur) return;
  viewStart = Math.max(0, Math.min(start, Math.max(0, cur.a.duration - viewSec)));
  draw();
}

// ---------- воспроизведение ----------
let actx: AudioContext | null = null;
let play: null | { src: AudioBufferSourceNode; from: number; at: number } = null;

function playhead() {
  return play && actx ? play.from + (actx.currentTime - play.at) : cursor;
}
function startPlay(from: number) {
  if (!cur) return;
  stopPlay();
  actx ??= new AudioContext();
  const { samples, sampleRate, peak } = cur.a;
  const buf = actx.createBuffer(1, samples.length, sampleRate);
  buf.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
  const src = actx.createBufferSource();
  src.buffer = buf;
  const g = actx.createGain();
  g.gain.value = Math.min(30, 0.5 / peak); // тихое дыхание делаем слышным
  src.connect(g).connect(actx.destination);
  const at = actx.currentTime + 0.05;
  src.start(at, Math.max(0, from));
  src.onended = () => {
    if (play?.src === src) stopPlay();
  };
  play = { src, from, at };
  $('btnPlay').textContent = '■ Пауза';
  loop();
}
function stopPlay() {
  if (play) {
    cursor = Math.max(0, playhead());
    play.src.onended = null;
    play.src.stop();
    play = null;
  }
  $('btnPlay').textContent = '▶ Слушать';
}
$('btnPlay').addEventListener('click', () => (play ? stopPlay() : startPlay(cursor)));

function loop() {
  if (!play) return;
  const p = playhead();
  if (p > viewStart + viewSec * 0.9 || p < viewStart) setView(p - viewSec * 0.1);
  else draw();
  requestAnimationFrame(loop);
}

document.addEventListener('keydown', (e) => {
  if (!cur || (e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'SELECT') return;
  if (e.code === 'Space') {
    e.preventDefault();
    play ? stopPlay() : startPlay(cursor);
  } else if (e.code === 'KeyM') {
    cur.labels.push(playhead());
    labelsChanged();
  } else if (e.code === 'ArrowRight') setView(viewStart + viewSec / 2);
  else if (e.code === 'ArrowLeft') setView(viewStart - viewSec / 2);
});

// ---------- холст: события ----------
const wave = $<HTMLCanvasElement>('wave');
const over = $<HTMLCanvasElement>('overview');
const xToT = (x: number) => viewStart + (x / wave.clientWidth) * viewSec;
const tToX = (t: number) => ((t - viewStart) / viewSec) * wave.clientWidth;

function nearestLabel(x: number): number {
  if (!cur) return -1;
  let best = -1, bestD = 7;
  cur.labels.forEach((t, i) => {
    const d = Math.abs(tToX(t) - x);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

let drag: number | null = null;
wave.addEventListener('mousedown', (e) => {
  if (!cur || e.button !== 0) return;
  const x = e.offsetX;
  const i = nearestLabel(x);
  if (e.altKey) {
    if (i >= 0) {
      cur.labels.splice(i, 1);
      labelsChanged();
    }
    return;
  }
  if (i >= 0) {
    drag = i;
  } else {
    cur.labels.push(xToT(x));
    drag = cur.labels.length - 1;
  }
  cursor = xToT(x);
  draw();
});
window.addEventListener('mousemove', (e) => {
  if (drag === null || !cur) return;
  const r = wave.getBoundingClientRect();
  cur.labels[drag] = Math.max(0, Math.min(cur.a.duration, xToT(e.clientX - r.left)));
  draw();
});
window.addEventListener('mouseup', () => {
  if (drag === null) return;
  drag = null;
  labelsChanged();
});
wave.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!cur) return;
  const i = nearestLabel(e.offsetX);
  if (i >= 0) {
    cur.labels.splice(i, 1);
    labelsChanged();
  }
});
wave.addEventListener('wheel', (e) => {
  if (!cur) return;
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  e.preventDefault();
  setView(viewStart + (d / wave.clientWidth) * viewSec);
}, { passive: false });
over.addEventListener('mousedown', (e) => {
  if (!cur) return;
  const t = (e.offsetX / over.clientWidth) * cur.a.duration;
  cursor = t;
  setView(t - viewSec / 2);
});

// ---------- холст: рисование ----------
function css(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
function fit(c: HTMLCanvasElement) {
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(c.clientWidth * dpr), H = Math.round(c.clientHeight * dpr);
  if (c.width !== W || c.height !== H) {
    c.width = W;
    c.height = H;
  }
  return { W, H, dpr };
}
const LAB_COLOR = () => (matchMedia('(prefers-color-scheme: dark)').matches ? '#fb923c' : '#c2410c');

function draw() {
  if (!cur) return;
  drawOverview();
  const { j, a } = cur;
  const v = a.variants.find((x) => x.id === variantId)!;
  const g = wave.getContext('2d')!;
  const { W, H, dpr } = fit(wave);
  const x = (t: number) => ((t - viewStart) / viewSec) * W;
  const t1 = viewStart + viewSec;
  g.clearRect(0, 0, W, H);

  const waveH = Math.round(H * 0.5);
  const levTop = waveH + 6 * dpr, levH = H - levTop;

  // выдохи эталона
  g.fillStyle = css('--ref');
  for (const c of j.cycles) {
    const end = c.startRec + c.lengthSec;
    if (end < viewStart || c.exhaleStartRec > t1) continue;
    g.fillRect(x(c.exhaleStartRec), 0, x(end) - x(c.exhaleStartRec), H);
  }
  // смены темпа
  g.fillStyle = css('--muted');
  g.font = `${11 * dpr}px system-ui, sans-serif`;
  for (const c of j.cycles) {
    if (c.tempoChange && c.startRec >= viewStart && c.startRec <= t1) {
      g.fillRect(x(c.startRec), 0, 1 * dpr, 10 * dpr);
      g.fillText(c.tempoChange === 'faster' ? 'быстрее' : 'медленнее', x(c.startRec) + 3 * dpr, 10 * dpr);
    }
  }
  // конец разогрева
  if (j.warmupEndSec >= viewStart && j.warmupEndSec <= t1) {
    g.fillRect(x(j.warmupEndSec), 0, 1 * dpr, H);
    g.fillText('конец разогрева', x(j.warmupEndSec) + 3 * dpr, 22 * dpr);
  }

  // форма волны
  const hopSec = CONFIG.meterHopSec;
  const mid = waveH / 2;
  const scale = (mid * 0.95) / a.peak;
  g.fillStyle = css('--fg');
  g.globalAlpha = 0.55;
  const i0 = Math.max(0, Math.floor(viewStart / hopSec)), i1 = Math.min(a.wmin.length, Math.ceil(t1 / hopSec));
  const perPx = (i1 - i0) / W;
  for (let px = 0; px < W; px++) {
    const s = i0 + Math.floor(px * perPx), e = Math.max(s + 1, i0 + Math.floor((px + 1) * perPx));
    let lo = 0, hi = 0;
    for (let i = s; i < e && i < i1; i++) {
      if (a.wmin[i] < lo) lo = a.wmin[i];
      if (a.wmax[i] > hi) hi = a.wmax[i];
    }
    const top = Math.max(0, mid - hi * scale), bot = Math.min(waveH, mid - lo * scale);
    g.fillRect(px, top, 1, Math.max(1, bot - top));
  }
  g.globalAlpha = 1;

  // уровень выбранного варианта
  const lv = v.levels;
  const lo = Math.min(v.calib.noiseDb - 10, v.calib.thresholdDb - 15);
  const hi = Math.max(v.calib.exhaleDb + 10, lo + 30);
  const y = (db: number) => levTop + levH - ((Math.max(lo, Math.min(hi, db)) - lo) / (hi - lo)) * levH;
  g.strokeStyle = css('--line');
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(0, levTop);
  g.lineTo(W, levTop);
  g.stroke();
  g.fillStyle = css('--muted');
  g.fillText(`${v.name}: уровень, дБ`, 4 * dpr, levTop + 12 * dpr);
  g.strokeStyle = css('--accent');
  g.lineWidth = 1.2 * dpr;
  g.beginPath();
  let started = false;
  const step = Math.max(1, Math.floor(perPx / 2));
  for (let i = i0; i < i1; i += step) {
    const px = x(lv.t[i]), py = y(lv.db[i]);
    if (!started) {
      g.moveTo(px, py);
      started = true;
    } else g.lineTo(px, py);
  }
  g.stroke();
  g.strokeStyle = css('--thr');
  g.setLineDash([6 * dpr, 4 * dpr]);
  g.beginPath();
  g.moveTo(0, y(v.calib.thresholdDb));
  g.lineTo(W, y(v.calib.thresholdDb));
  g.stroke();
  g.setLineDash([]);
  g.fillStyle = css('--thr');
  g.fillText(`порог ${v.calib.thresholdDb.toFixed(1)}`, W - 80 * dpr, y(v.calib.thresholdDb) - 3 * dpr);

  // найденные и отметки
  const m = match(cur.labels, v.dets);
  const missed = new Set(m.missed), falses = new Set(m.falses);
  if (($('showDet') as HTMLInputElement).checked) {
    for (const t of v.dets) {
      if (t < viewStart || t > t1) continue;
      const isFalse = cur.labels.length > 0 && falses.has(t);
      g.fillStyle = isFalse ? css('--thr') : css('--det');
      g.fillRect(x(t) - 1.5 * dpr, levTop, 3 * dpr, levH);
      g.beginPath();
      g.moveTo(x(t) - 6 * dpr, levTop);
      g.lineTo(x(t) + 6 * dpr, levTop);
      g.lineTo(x(t), levTop + 9 * dpr);
      g.fill();
      if (isFalse) g.fillText('ложный', x(t) + 5 * dpr, levTop + levH - 4 * dpr);
    }
  }
  for (const t of cur.labels) {
    if (t < viewStart || t > t1) continue;
    g.fillStyle = LAB_COLOR();
    g.fillRect(x(t) - 1.5 * dpr, 0, 3 * dpr, waveH);
    g.beginPath();
    g.arc(x(t), 4 * dpr, 4 * dpr, 0, Math.PI * 2);
    g.fill();
    if (($('showDet') as HTMLInputElement).checked && missed.has(t)) g.fillText('пропущен', x(t) + 5 * dpr, waveH - 4 * dpr);
  }

  // курсор / воспроизведение
  const p = playhead();
  if (p >= viewStart && p <= t1) {
    g.fillStyle = css('--fg');
    g.fillRect(x(p), 0, 1 * dpr, H);
  }
  $('clock').textContent = `${fmtTime(p, true)} / ${fmtTime(a.duration)}`;
}

function drawOverview() {
  if (!cur) return;
  const { a, j } = cur;
  const g = over.getContext('2d')!;
  const { W, H } = fit(over);
  g.clearRect(0, 0, W, H);
  g.fillStyle = css('--bg');
  g.fillRect(0, 0, W, H);
  const per = a.wmax.length / W;
  g.fillStyle = css('--muted');
  for (let px = 0; px < W; px++) {
    let hi = 0;
    for (let i = Math.floor(px * per); i < Math.floor((px + 1) * per); i++) hi = Math.max(hi, a.wmax[i], -a.wmin[i]);
    const h = Math.min(1, hi / a.peak) * (H - 4);
    g.fillRect(px, (H - h) / 2, 1, Math.max(1, h));
  }
  const x = (t: number) => (t / a.duration) * W;
  g.fillStyle = LAB_COLOR();
  for (const t of cur.labels) g.fillRect(x(t), 0, 1, 6);
  g.fillStyle = css('--fg');
  g.fillRect(x(j.warmupEndSec), 0, 1, H);
  g.strokeStyle = css('--accent');
  g.lineWidth = 2;
  g.strokeRect(x(viewStart), 1, Math.max(4, x(viewStart + viewSec) - x(viewStart)), H - 2);
}

window.addEventListener('resize', draw);

// ---------- мелочи ----------
function fmtTime(s: number, tenths = false) {
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${tenths ? r.toFixed(1).padStart(4, '0') : String(Math.floor(r)).padStart(2, '0')}`;
}
function download(blob: Blob, name: string) {
  const el = document.createElement('a');
  el.href = URL.createObjectURL(blob);
  el.download = name;
  el.click();
  setTimeout(() => URL.revokeObjectURL(el.href), 2000);
}

// ---------- старт ----------
loadList().then(() => {
  const id = location.hash.slice(1);
  if (id) openSession(id);
});
