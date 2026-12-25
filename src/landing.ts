// Лендинг: экраны-абзацы сменяют друг друга от небольшой прокрутки, фон — по местному времени.
// Часы дня и setTheme — в landing/index.html: фон нужен до первой отрисовки.
declare function setTheme(choice?: string): void;

const LOCK_MS = 1200;   // пока экран сменяется, прокрутка не листает дальше
const WHEEL_PX = 30;    // сколько прокрутить колесом или тачпадом
const SWIPE_PX = 40;    // сколько провести пальцем
const WHEEL_GAP_MS = 150; // тишина дольше — новое движение

const main = document.querySelector('main')!;
const screens = [...main.querySelectorAll('section')];
let cur = 0;
let freeAt = 0;

function go(i: number) {
  i = Math.max(0, Math.min(screens.length - 1, i));
  if (i === cur) return;
  cur = i;
  freeAt = performance.now() + LOCK_MS;
  screens.forEach((s, k) => {
    s.classList.toggle('on', k === i);
    s.classList.toggle('past', k < i);
  });
}

// ---------- колесо и тачпад: одно движение — один экран ----------
let lastT = -Infinity, lastAbs = 0, lastSign = 0, same = 0, acc = 0, spent = false;

addEventListener('wheel', (e) => {
  if (e.ctrlKey) return; // масштаб
  e.preventDefault();
  const t = performance.now();
  const d = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? innerHeight : 1);
  if (!d) return;
  const abs = Math.abs(d), sign = Math.sign(d);
  same = abs === lastAbs ? same + 1 : 0;
  // Тачпад после движения ещё долго шлёт затухающие события. Новое движение — после тишины, в другую сторону,
  // если скорость снова выросла, или если крутят колесо мыши (шаги одинаковые, не затухают).
  const again = t > freeAt && (abs > lastAbs * 1.3 + 4 || (same >= 3 && abs >= 50));
  if (t - lastT > WHEEL_GAP_MS || sign !== lastSign || again) { acc = 0; spent = false; }
  lastT = t; lastAbs = abs; lastSign = sign;
  if (spent || t < freeAt) return;
  acc += d;
  if (Math.abs(acc) >= WHEEL_PX) { spent = true; go(cur + sign); }
}, { passive: false });

// ---------- палец ----------
let startY: number | null = null;
main.addEventListener('touchstart', (e) => { startY = e.touches.length === 1 ? e.touches[0].clientY : null; }, { passive: true });
main.addEventListener('touchmove', (e) => {
  if (startY === null || e.touches.length !== 1) return;
  const d = startY - e.touches[0].clientY;
  if (Math.abs(d) < SWIPE_PX || performance.now() < freeAt) return;
  startY = null;
  go(cur + Math.sign(d));
}, { passive: true });

// ---------- клавиатура и ссылки ----------
addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || (e.target as Element).closest('button')) return;
  const to: Record<string, number> = {
    ArrowDown: cur + 1, PageDown: cur + 1, ArrowUp: cur - 1, PageUp: cur - 1,
    ' ': cur + (e.shiftKey ? -1 : 1), Home: 0, End: screens.length - 1,
  };
  if (!(e.key in to)) return;
  e.preventDefault();
  if (!e.repeat || performance.now() > freeAt) go(to[e.key]);
});
// Tab на кнопку другого экрана показывает этот экран
main.addEventListener('focusin', (e) => go(screens.indexOf((e.target as Element).closest('section')!)));
main.addEventListener('click', (e) => {
  if (!(e.target as Element).closest('a[href="#more"]')) return;
  e.preventDefault();
  go(1);
});

// ---------- фон ----------
let choice = '';
setInterval(() => setTheme(choice), 60_000);
document.addEventListener('visibilitychange', () => setTheme(choice));

const themes = document.getElementById('themes')!;
themes.hidden = !new URLSearchParams(location.search).has('preview');
themes.addEventListener('click', (e) => {
  const b = (e.target as Element).closest('button');
  if (!b) return;
  choice = b.dataset.choice!;
  setTheme(choice);
  themes.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
});
