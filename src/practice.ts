// /practice/ — приложение после «Get started»: экраны из TZ-onboarding.md. Логика — в mic-pick, practice-flow и practice-session.
import { CONFIG } from './config';
import { listAudioDevices, type AudioDevice } from './devices';
import { SessionAudio } from './engine';
import { isWiredHeadset, candidateMics, listedMics, micStep, platformOf, type Mic, type MicKind } from './mic-pick';
import type { StopReason } from './practice-flow';
import { PracticeSession, type LiveScreen } from './practice-session';
import { Beeper, BreathPlayer } from './synth';

declare function setTheme(): void;

type PrepScreen = 'allow' | 'denied' | 'phonePick' | 'ask' | 'pick' | 'plug' | 'noMic' | 'ready' | 'complete' | 'paused';
type Screen = PrepScreen | LiveScreen;

const P = CONFIG.practice;
const LS_MINUTES = 'whoo.minutes';
const platform = platformOf(navigator);
const main = document.getElementById('screens')!;
const say = document.getElementById('say')!;
const stopBtn = document.getElementById('stop') as HTMLButtonElement;

let audio: SessionAudio | null = null;
let player: BreathPlayer;
let beeper: Beeper;
let live: PracticeSession | null = null;
let screen: Screen = 'allow';
let kind: MicKind | null = null;
let chosen: { id: string; label: string; wired: boolean } | null = null;
/** Микрофонов не было совсем: разрешение ещё не спрашивали, спросим, когда подключат */
let needAccess = false;
/** Доступ запрещён, а не микрофон занят */
let blocked = false;
const isBlocked = (e: unknown) => (e as DOMException).name === 'NotAllowedError';
let mics: Mic[] = [];
let outs: AudioDevice[] = [];
/** Название системного вывода, если браузер его сообщает */
let defaultOut = '';
let sink = '';
let pausedBy: StopReason = 'left';
let busy = false;
const savedMinutes = Math.round(Number(localStorage.getItem(LS_MINUTES)));
let minutes = savedMinutes >= P.minutesMin && savedMinutes <= P.minutesMax ? savedMinutes : P.defaultMinutes;

// ---------- вид ----------
type Child = Node | string | null | false;
function h(tag: string, cls = '', ...children: Child[]) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  el.append(...children.filter((c): c is Node | string => !!c));
  return el;
}
// невидимый знак перед тире: строка не должна с него начинаться
const sub = (text: string) => h('p', 'sub', text.replace('—', '\u2060—'));
const row = (...b: Child[]) => h('div', 'buttons', ...b);

function button(text: string, onClick: () => unknown, filled = false, ...content: Child[]) {
  const b = h('button', filled ? 'btn filled' : 'btn', ...(content.length ? content : [text])) as HTMLButtonElement;
  b.type = 'button';
  b.onclick = async () => {
    if (busy) return;
    busy = true;
    try {
      await onClick();
    } finally {
      busy = false;
      void devicesChanged(); // устройства могли смениться, пока ждали
    }
  };
  return b;
}

interface Item {
  value: string;
  text: string;
}
/** Список как строка текста. placeholder — строка, пока ничего не выбрано. */
function pick(name: string, items: Item[], value: string, onPick: (v: string) => unknown, placeholder?: string) {
  const s = h('select') as HTMLSelectElement;
  s.setAttribute('aria-label', name);
  if (placeholder) {
    const o = new Option(placeholder, '', true, true);
    o.disabled = true;
    s.add(o);
  }
  for (const i of items) s.add(new Option(i.text, i.value, false, !placeholder && i.value === value));
  s.onchange = () => onPick(s.value);
  return s;
}
const micItems = (list: Mic[]): Item[] => list.map((m) => ({ value: m.deviceId, text: m.label || 'Microphone' }));

function bar() {
  return h('div', 'bar', h('i'), h('b'));
}

/** «Change mic»: пока список открыт, экран не сменяется, иначе он закрылся бы под рукой. */
let picking: { until: number } | null = null;
let waiting: Screen | null = null;
function changeMic() {
  const list = listedMics(mics).filter((m) => m.deviceId !== live?.mic.id);
  if (!list.length) return null;
  const close = () => {
    if (!picking) return;
    picking = null;
    live?.holdAlert(false);
    const next = waiting;
    waiting = null;
    if (next) render(next);
  };
  const s = pick('Change mic', micItems(list), '', (id) => {
    const m = list.find((x) => x.deviceId === id)!;
    chosen = { id, label: m.label, wired: isWiredHeadset(m.label) };
    void live?.changeMic(id, m.label);
    close();
    s.selectedIndex = 0;
  }, 'Change mic');
  const open = () => {
    if (picking) return;
    const mine = (picking = { until: performance.now() + P.pickHoldSec * 1000 });
    live?.holdAlert(true);
    setTimeout(() => picking === mine && close(), P.pickHoldSec * 1000);
  };
  s.addEventListener('pointerdown', open);
  s.addEventListener('keydown', (e) => e.key !== 'Tab' && open());
  s.addEventListener('blur', close);
  return h('p', 'small pick', s);
}

const cantHear = () => [
  bar(),
  sub(live?.mic.wired ? 'Bring the mic closer to your mouth—try sliding the cord adjuster up.' : 'Move closer to the mic.'),
  changeMic(),
];
const QUIETER = 'Try moving to a quieter spot or reducing background noise.';
const CLOSE_EYES = 'Now close your eyes and follow my breath';
const REASONS: Record<StopReason, string> = {
  notHeard: 'I still can’t hear your breath.',
  noisy: 'It’s still too noisy here.',
  headphones: 'Your headphones disconnected.',
  mic: 'Your mic disconnected.',
  left: 'You left this page.',
};
const KIND_NAME: Record<MicKind, string> = { device: 'device mic', external: 'external mic', wired: 'wired headphones' };

function choice(k: MicKind, name: string, rest: string) {
  return button('', () => ask(k), false, h('b', '', name), ` ${rest}`);
}

const SCREENS: Record<Screen, () => { title: string; body?: Child[] }> = {
  allow: () => ({
    title: 'Allow microphone access',
    body: [sub('Whoo needs your mic to listen to your breath rhythm'), row(button('Allow microphone', access, true))],
  }),
  denied: () => ({
    title: 'Microphone access is off',
    body: BrowserMic && blocked
      ? [sub('Whoo needs your mic to listen to your breath rhythm'), row(browserMicButton())]
      : [
          sub(blocked ? 'If your browser doesn’t ask, open the icon next to the site address and allow the microphone.' : 'Another app may be using it. Close it, then try again.'),
          row(button(blocked ? 'Allow access' : 'Try again', access, true)),
        ],
  }),
  phonePick: () => ({ title: 'Select your phone’s microphone', body: [selectMic()] }),
  ask: () => ({
    title: 'Can you use one of these microphones?',
    body: [
      h('div', 'buttons choices',
        choice('device', 'Device mic', 'built into your computer'),
        choice('external', 'External mic', 'plugged into your device'),
        choice('wired', 'Wired headphones', 'mic on the cable'),
        button('', () => { kind = null; render('noMic'); }, false, h('b', '', 'No'))),
    ],
  }),
  pick: () => ({ title: `Please select your ${KIND_NAME[kind!]}`, body: [selectMic(), row(button('Back', back))] }),
  plug: () => ({ title: 'I can’t see it yet', body: [sub('Plug it in and it will show up here.'), row(button('Back', back))] }),
  noMic: () => ({
    title: 'Whoo needs a mic to hear your breath',
    body: [sub('Please switch to a phone or laptop to continue.'), platform === 'computer' && row(button('Back', back))],
  }),
  ready: () => ({
    title: 'Put on your headphones',
    body: [
      sub('Start with low volume—adjust anytime.'),
      h('p', 'minutes pick', pick('Duration', minuteItems(), String(minutes), (v) => {
        minutes = Number(v);
        localStorage.setItem(LS_MINUTES, v);
      })),
      h('p', 'small pick', 'Mic: ', pick('Mic', micItems(readyMics()), chosen?.id ?? '', (id) => use(readyMics().find((m) => m.deviceId === id)!))),
      !!audio?.canChooseOutput && outs.length > 0 &&
        h('p', 'small pick', 'Headphones: ', pick('Headphones', outs.map((d) => ({ value: d.deviceId, text: d.label || 'Headphones' })), currentOut(), setSink)),
      row(button('Start practice', start, true)),
    ],
  }),
  complete: () => ({ title: 'Session complete. How do you feel?', body: [row(button('Repeat', ready, true))] }),
  paused: () => ({ title: 'Paused', body: [sub(REASONS[pausedBy]), row(button('Repeat', ready, true))] }),

  follow: () => ({ title: 'Follow my breathing rhythm', body: [sub('Adjust the volume until it’s comfortable.')] }),
  rhythm: () => ({ title: 'Follow my breathing rhythm' }),
  purse: () => ({ title: 'Exhale through pursed lips so I can hear your breath', body: [bar()] }),
  notHeard: () => ({ title: 'Can’t hear your breath', body: cantHear() }),
  noisy: () => ({ title: 'It might be too noisy here', body: [sub(QUIETER)] }),
  great: () => ({ title: 'You’re doing great!' }),
  signal: () => ({ title: 'If you lose my rhythm, I’ll play this sound' }),
  close: () => ({ title: CLOSE_EYES }),
  eyesNotHeard: () => ({ title: 'Can’t hear your breath', body: cantHear() }),
  eyesNoisy: () => ({ title: 'It’s a bit too noisy here', body: [sub(QUIETER)] }),
};

function minuteItems(): Item[] {
  return Array.from({ length: P.minutesMax - P.minutesMin + 1 }, (_, i) => P.minutesMin + i).map((m) => ({
    value: String(m),
    text: `${m} minutes`,
  }));
}
function selectMic() {
  const list = candidateMics(mics, platform);
  return h('p', 'minutes pick', pick('Microphone', micItems(list), '', (id) => use(list.find((m) => m.deviceId === id)!), 'Select'));
}
/** Включённый микрофон в списке есть всегда */
function readyMics(): Mic[] {
  const list = listedMics(mics);
  return !chosen || list.some((m) => m.deviceId === chosen!.id) ? list : [{ deviceId: chosen.id, label: chosen.label }, ...list];
}

/** quiet — тот же экран с новыми списками: без проявления и объявления */
function render(s: Screen, quiet = false) {
  if (picking && live) {
    waiting = s;
    return;
  }
  screen = s;
  const { title, body = [] } = SCREENS[s]();
  const h1 = h('h1', '', title);
  h1.tabIndex = -1;
  const next = h('section', quiet ? 'still on' : '', h1, ...body);
  const old = main.querySelector<HTMLElement>('section:not(.past)');
  const hadFocus = !!old?.contains(document.activeElement);
  if (old && quiet) old.remove();
  else if (old) {
    old.className = 'past';
    old.inert = true;
    setTimeout(() => old.remove(), 800);
  }
  main.append(next);
  stopBtn.hidden = !live;
  document.body.classList.toggle('live', !!live);
  if (hadFocus) h1.focus({ preventScroll: true });
  if (quiet) return;
  void next.offsetWidth; // чтобы проявление началось с прозрачного
  next.className = 'on';
  const text = next.querySelector('.sub')?.textContent?.replace('\u2060', '');
  say.textContent = text ? `${title}. ${text}` : title;
}

// ---------- микрофон ----------
async function ensureAudio() {
  audio ??= await SessionAudio.create();
  await audio.ctx.resume();
  if (!player) {
    player = new BreathPlayer(audio.ctx);
    player.sound = P.breathSound;
  }
  beeper ??= new Beeper(audio.ctx);
}

async function readDevices() {
  const all = await listAudioDevices();
  mics = all.filter((d) => d.kind === 'audioinput' && d.deviceId);
  const o = all.filter((d) => d.kind === 'audiooutput');
  defaultOut = o.find((d) => d.deviceId === 'default')?.label ?? '';
  outs = o.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  // выбранный вывод отключили — возвращаемся к системному
  if (!live && sink && !outs.some((d) => d.deviceId === sink)) {
    sink = '';
    await audio?.setOutput('').catch(() => {});
  }
}

/**
 * Кнопка самого браузера (Chrome и Edge с версии 153): снова спрашивает о микрофоне даже после отказа.
 * Надпись и язык выбирает браузер. <usermedia> не подходит: он просит и камеру.
 */
const BrowserMic = 'HTMLMicrophoneElement' in window;
function browserMicButton() {
  const m = h('microphone', 'btn filled') as HTMLElement & { track?: MediaStreamTrack };
  m.addEventListener('track', () => {
    // этот микрофон браузер выбрал сам и со своей обработкой — открываем свой
    m.track?.stop();
    void allowed();
  });
  // разрешение могло появиться и без дорожки: микрофон занят
  m.addEventListener('error', async () => {
    const p = await navigator.permissions.query({ name: 'microphone' as PermissionName });
    if (p.state === 'granted') void allowed();
  });
  return m;
}
async function allowed() {
  if (busy) return;
  busy = true;
  try {
    await access();
  } finally {
    busy = false;
  }
}

/** Запросить доступ и решить, какой микрофон взять. */
async function access() {
  try {
    // Повторно — сразу, без ожиданий: Safari снова спросит после отказа, только если запрос идёт прямо из нажатия
    const mic = audio?.openMic();
    await Promise.all([mic, ensureAudio()]);
    if (!mic) await audio!.openMic();
  } catch (e) {
    needAccess = (e as DOMException).name === 'NotFoundError';
    blocked = isBlocked(e);
    // микрофонов нет совсем: на компьютере спрашиваем, какой человек может подключить
    const to = !needAccess ? 'denied' : platform !== 'computer' || kind === 'device' ? 'noMic' : kind ? 'plug' : screen === 'noMic' ? 'noMic' : 'ask';
    if (to !== screen || to === 'denied') render(to);
    return;
  }
  needAccess = false;
  await readDevices();
  // вернули доступ после занятия — берём тот микрофон, что был
  const same = chosen && mics.find((m) => m.deviceId === chosen!.id);
  if (same) await use(same);
  else await route(kind);
}

/** Перейти туда, куда велит список микрофонов. */
async function route(k: MicKind | null) {
  const step = micStep(mics, platform, k);
  if (step.to === 'ready') {
    await use(step.mic, k);
    return;
  }
  // браузер сам включил какой-то микрофон, возможно, беспроводной: не держим его
  audio?.closeMic();
  chosen = null;
  render(step.to, step.to === screen);
}

const trackIs = (m: { id: string; label: string }) => {
  const t = audio?.track;
  return !!t && t.readyState === 'live' && t.label === m.label && t.getSettings().deviceId === m.id;
};

/** Включить микрофон и показать экран готовности. */
async function use(m: Mic, k: MicKind | null = kind) {
  const next = { id: m.deviceId, label: m.label, wired: k ? k === 'wired' : isWiredHeadset(m.label) };
  try {
    if (!trackIs(next)) await audio!.openMic(next.id);
  } catch (e) {
    chosen = null;
    blocked = isBlocked(e);
    render('denied');
    return;
  }
  chosen = { ...next, label: audio!.track!.label || next.label };
  await readDevices();
  render('ready', screen === 'ready');
}

async function ask(k: MicKind) {
  kind = k;
  if (needAccess) await access();
  else await route(k);
}
function back() {
  kind = null;
  render('ask');
}

/** «Repeat» и «Stop» на разогреве. */
async function ready() {
  if (!audio?.track) {
    // прямо из нажатия, без ожиданий: так Safari включает микрофон, не спрашивая, или спрашивает снова
    try {
      await audio!.openMic(chosen?.id);
    } catch (e) {
      if (isBlocked(e)) {
        blocked = true;
        render('denied');
        return;
      }
      await access(); // этого микрофона больше нет или он занят
      return;
    }
  }
  await readDevices();
  if (chosen && mics.some((m) => m.deviceId === chosen!.id)) render('ready');
  else await route((kind = null));
}

// ---------- вывод звука ----------
const currentOut = () =>
  sink || (outs.find((d) => d.label && defaultOut.endsWith(d.label)) ?? outs[0])?.deviceId || '';
async function setSink(id: string) {
  try {
    await audio!.setOutput(id);
    sink = id;
  } catch {
    render('ready', true);
  }
}

// ---------- устройства сменились ----------
let checking = false, again = false;
async function devicesChanged() {
  if (live) {
    void live.devicesChanged();
    // список «Change mic» — из свежих устройств
    await readDevices();
    return;
  }
  if (busy || checking) {
    again = checking;
    return;
  }
  checking = true;
  try {
    do {
      again = false;
      await refresh();
    } while (again && !live);
  } finally {
    checking = false;
  }
}

async function refresh() {
  if (needAccess) {
    if ((await listAudioDevices()).some((d) => d.kind === 'audioinput')) await access();
    return;
  }
  if (!audio || !['phonePick', 'pick', 'plug', 'noMic', 'ready'].includes(screen)) return;
  const before = JSON.stringify([mics, outs, defaultOut]);
  await readDevices();
  const changed = JSON.stringify([mics, outs, defaultOut]) !== before;
  if (screen === 'ready') {
    if (!chosen || !mics.some((m) => m.deviceId === chosen!.id)) await route((kind = null));
    else if (!trackIs(chosen)) await use({ deviceId: chosen.id, label: chosen.label });
    else if (changed) render('ready', true);
  } else if (!changed) return;
  else if (screen === 'noMic' && platform === 'computer') {
    if (micStep(mics, platform).to === 'ready') await route(null);
  } else await route(kind);
}
navigator.mediaDevices?.addEventListener('devicechange', () => void devicesChanged());
// до разрешения событие может не прийти, а отключённый микрофон замечаем и без него
setInterval(() => {
  if (needAccess || (screen === 'ready' && audio?.track?.readyState === 'ended') || (live && audio?.track?.readyState === 'ended')) void devicesChanged();
}, P.noMicPollSec * 1000);

// ---------- занятие ----------
async function start() {
  if (!audio || !chosen) return;
  const mic = chosen;
  try {
    // телефон мог усыпить звук или сменить микрофон, пока человек был в другом приложении
    await audio.wake(() => audio!.openMic(mic.id));
    if (!trackIs(mic)) await audio.openMic(mic.id);
  } catch (e) {
    if (e instanceof DOMException) {
      blocked = isBlocked(e);
      render('denied');
    }
    return; // звук не проснулся — остаёмся здесь, кнопку можно нажать ещё раз
  }
  if (document.hidden) return;
  const session = new PracticeSession(audio, player, beeper, minutes, { id: mic.id, wired: mic.wired }, {
    platform,
    sink,
    openMic: (id) => audio!.openMic(id),
    onScreen: (s) => live === session && render(s),
    onEnd: (reason) => {
      if (live !== session) return;
      finish();
      audio!.closeMic(); // занятие кончилось — больше не слушаем; «Repeat» включит снова
      if (reason) pausedBy = reason;
      render(reason ? 'paused' : 'complete');
    },
  });
  live = session;
  await session.start();
  requestAnimationFrame(drawBar);
}

function finish() {
  live = null;
  picking = waiting = null;
}

stopBtn.onclick = async () => {
  const s = live;
  if (!s) return;
  const focused = document.activeElement === stopBtn;
  if (!(await s.stopPressed())) {
    finish();
    await ready();
  }
  if (focused) main.querySelector<HTMLElement>('section.on h1')?.focus({ preventScroll: true });
};

document.addEventListener('visibilitychange', () => {
  if (document.hidden) live?.leave();
  else setTheme();
});
addEventListener('pagehide', () => live?.leave());

function drawBar() {
  if (!live) return;
  const el = main.querySelector('section.on .bar');
  if (el) {
    const v = live.guide.view(live.core.thresholdDb);
    const fill = el.firstElementChild as HTMLElement;
    fill.style.width = `${(v?.fill ?? 0) * 100}%`;
    fill.classList.toggle('good', v?.good ?? false);
    (el.lastElementChild as HTMLElement).style.left = `${(v?.mark ?? CONFIG.calibMinMarginDb / CONFIG.guide.rangeDb) * 100}%`;
  }
  requestAnimationFrame(drawBar);
}

setInterval(setTheme, 60_000);
render('allow');
