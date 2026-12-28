import { CONFIG } from './config';
import { micChoice, micErrorText, openMicFor } from './devices';
import { KEYS, PRESETS, RANGES, customParams, decode, encode, saveCustom, type SoundParams } from './lab-sound';
import { SESSION_SOUNDS, SOUNDS, type SoundKey } from './sounds';
import { BreathPlayer, setAudioSession } from './synth';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const LS_MINE = 'br.mySounds';

// ---------- звук ----------
let params: SoundParams = decode(location.hash) ?? { ...customParams() };
let sound: SoundKey = 'custom';
let part: 'all' | 'in' | 'ex' = 'all';
let ctx: AudioContext | null = null;
let player: BreathPlayer | null = null;
let stream: MediaStream | null = null;
let turn = 0;

function stop() {
  turn++;
  player?.stop();
  ctx?.close();
  ctx = player = null;
  $('btnPlay').textContent = '▶ Слушать';
}

async function play() {
  stop();
  const mine = turn;
  $('error').hidden = true;
  setAudioSession(stream ? 'auto' : 'playback');
  // новый движок каждый раз: он узнаёт, на какой частоте телефон играет сейчас
  const c = (ctx = new AudioContext());
  $('btnPlay').textContent = '■ Остановить';
  await Promise.race([c.resume(), new Promise((r) => setTimeout(r, CONFIG.audioWakeWaitSec * 1000))]);
  if (mine !== turn) return;
  if (c.state !== 'running') {
    stop();
    return fail('Звук не включился. Обновите страницу.');
  }
  const p = (player = new BreathPlayer(c));
  p.sound = sound;
  p.only = part === 'all' ? null : part;
  p.lookaheadSec = 0.3;
  p.custom = () => params;
  p.start();
  $('rate').textContent = `Частота звука: ${c.sampleRate} Гц, микрофон ${stream ? `включён («${micChoice?.used || 'без названия'}»)` : 'выключен'}`;
}
function fail(text: string) {
  $('error').textContent = text;
  $('error').hidden = false;
}
const replay = () => player && play();

$('btnPlay').addEventListener('click', () => (ctx ? stop() : play()));
$<HTMLInputElement>('mic').addEventListener('change', async (e) => {
  const box = e.target as HTMLInputElement;
  const was = ctx !== null;
  stop();
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  box.disabled = true;
  try {
    if (box.checked) {
      setAudioSession('auto');
      // тот же выбор микрофона, что на занятии: встроенный вместо микрофона беспроводных наушников
      const src = {
        async openMic(deviceId?: string) {
          stream?.getTracks().forEach((t) => t.stop());
          const audio: MediaTrackConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
          if (deviceId) audio.deviceId = { exact: deviceId };
          stream = await navigator.mediaDevices.getUserMedia({ audio });
          return stream.getAudioTracks()[0];
        },
      };
      await openMicFor(src, document.createElement('select'));
    }
    if (was) await play();
  } catch (err) {
    box.checked = false;
    stream = null;
    fail(micErrorText(err));
  } finally {
    box.disabled = false;
  }
});
document.addEventListener('visibilitychange', () => document.hidden && stop());

// ---------- переключатели ----------
function seg(el: HTMLElement, items: [string, string][], cur: string, pick: (k: string) => void) {
  el.innerHTML = '';
  for (const [key, label] of items) {
    const b = document.createElement('button');
    b.textContent = label;
    b.className = key === cur ? 'on' : '';
    b.onclick = () => pick(key);
    el.append(b);
  }
}
function drawSegs() {
  seg($('partSeg'), [['all', 'Весь цикл'], ['in', 'Только вдох'], ['ex', 'Только выдох']], part, (k) => {
    part = k as typeof part;
    drawSegs();
    replay();
  });
  seg($('presetSeg'), Object.entries(PRESETS).map(([k, v]) => [k, v.name]), sound === 'custom' ? (Object.entries(PRESETS).find(([, v]) => encode(v.p) === encode(params))?.[0] ?? '') : '', (k) => {
    setParams(PRESETS[k as keyof typeof PRESETS].p);
    play();
  });
  const fixed = (['breath', 'wind', 'pad', 'hum', 'bowl'] as const).map((k): [string, string] => [k, SOUNDS[k].name]);
  seg($('fixedSeg'), fixed, sound, (k) => {
    sound = k as SoundKey;
    drawSegs();
    play();
  });
}

// ---------- ползунки ----------
const hz = (v: number) => `${v} Гц`;
const pct = (v: number) => `${Math.round(v * 100)}%`;
const num = (v: number) => String(+v.toFixed(2)).replace('.', ',');
const SLIDERS: Record<keyof SoundParams, [box: string, name: string, show: (v: number) => string]> = {
  inFrom: ['slIn', 'Высота в начале', hz],
  inTo: ['slIn', 'Высота в конце', hz],
  inQ: ['slIn', 'Свист', num],
  inAir: ['slIn', 'Воздух', pct],
  exFrom: ['slEx', 'Высота в начале', hz],
  exTo: ['slEx', 'Высота в конце', hz],
  exQ: ['slEx', 'Свист', num],
  exAir: ['slEx', 'Воздух', pct],
  low: ['slAll', 'Убрать гул ниже', hz],
  ripple: ['slAll', 'Рябь', pct],
  tone: ['slAll', 'Аккорд', pct],
  attack: ['slAll', 'Плавность начала', num],
  bands: ['slAll', 'Шёпот', pct],
};
const inputs = {} as Record<keyof SoundParams, { el: HTMLInputElement; out: HTMLElement }>;
for (const k of KEYS) {
  const [box, name, show] = SLIDERS[k];
  const [min, max, step] = RANGES[k];
  const row = document.createElement('label');
  row.className = 'slider';
  const el = Object.assign(document.createElement('input'), { type: 'range', min: String(min), max: String(max), step: String(step), id: `p_${k}` });
  const out = document.createElement('span');
  out.className = 'mono';
  const title = document.createElement('span');
  title.textContent = name;
  row.append(title, el, out);
  $(box).append(row);
  el.addEventListener('input', () => {
    params = { ...params, [k]: Number(el.value) };
    out.textContent = show(params[k]);
  });
  // отпустили ползунок — сразу слышно, с начала
  el.addEventListener('change', () => {
    sound = 'custom';
    changed();
    replay();
  });
  inputs[k] = { el, out };
}
function setParams(p: SoundParams) {
  params = { ...p };
  sound = 'custom';
  changed();
}
function changed() {
  for (const k of KEYS) {
    inputs[k].el.value = String(params[k]);
    inputs[k].out.textContent = SLIDERS[k][2](params[k]);
  }
  history.replaceState(null, '', `#${encode(params)}`);
  $('saved').textContent = '';
  drawSegs();
}

$('btnRandom').addEventListener('click', () => {
  // разброс — в пределах того, что ещё похоже на дыхание, ветер и воду
  const r = (a: number, b: number) => a + Math.random() * (b - a);
  const p: SoundParams = {
    inFrom: r(400, 1500), inTo: r(700, 2200), inQ: r(3, 12), inAir: Math.random() < 0.7 ? 0 : r(0, 0.4),
    exFrom: r(700, 2000), exTo: r(250, 900), exQ: r(3, 12), exAir: Math.random() < 0.7 ? 0 : r(0, 0.4),
    low: r(80, 400), ripple: Math.random() < 0.5 ? 0 : r(0.1, 0.5), tone: Math.random() < 0.6 ? 0 : r(0.1, 0.5), attack: 0.7, bands: Math.random() < 0.4 ? 0 : r(0.2, 1),
  };
  setParams(decode(encode(p))!);
  play();
});

// ---------- сохранить и поделиться ----------
const link = () => `${location.origin}${location.pathname}#${encode(params)}`;
$('btnUse').addEventListener('click', () => {
  if (sound === 'custom') saveCustom(params);
  if (SESSION_SOUNDS.includes(sound)) {
    localStorage.setItem('br.sound', sound);
    localStorage.removeItem('br.labSound');
  } else localStorage.setItem('br.labSound', sound);
  $('saved').textContent = `Готово: на занятии в этом браузере будет «${SOUNDS[sound].name}».`;
});
$('btnCopy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(link());
    $('saved').textContent = 'Ссылка скопирована: её можно открыть на другом устройстве.';
  } catch {
    $('saved').textContent = link();
  }
});
interface Mine {
  name: string;
  code: string;
}
function loadMine(): Mine[] {
  try {
    const v = JSON.parse(localStorage.getItem(LS_MINE) ?? '[]');
    return Array.isArray(v) ? v.filter((m) => typeof m?.name === 'string' && decode(String(m.code))) : [];
  } catch {
    return [];
  }
}
let mine = loadMine();
function drawMine() {
  localStorage.setItem(LS_MINE, JSON.stringify(mine));
  $('mine').innerHTML = '';
  mine.forEach((m, i) => {
    const b = document.createElement('button');
    b.textContent = `▶ ${m.name}`;
    b.onclick = () => {
      setParams(decode(m.code)!);
      play();
    };
    const x = document.createElement('button');
    x.textContent = '✕';
    x.title = 'Удалить';
    x.onclick = () => {
      mine.splice(i, 1);
      drawMine();
    };
    const s = document.createElement('span');
    s.className = 'seg';
    s.append(b, x);
    $('mine').append(s);
  });
}
$('btnSave').addEventListener('click', () => {
  const name = $<HTMLInputElement>('mineName').value.trim() || `Звук ${mine.length + 1}`;
  mine.push({ name, code: encode(params) });
  $<HTMLInputElement>('mineName').value = '';
  drawMine();
});
addEventListener('hashchange', () => {
  const p = decode(location.hash);
  if (p) setParams(p);
});

changed();
drawMine();
