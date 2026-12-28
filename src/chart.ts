import { CONFIG } from './config';
import type { CycleResult, ScoreCycle } from './scoring';

const NS = 'http://www.w3.org/2000/svg';

/** График итога: по горизонтали — время основной части, по вертикали — отклонение (вверх «опоздал», вниз «поспешил»). */
export function renderChart(
  el: HTMLElement,
  results: (CycleResult & { cycle: ScoreCycle })[],
  changes: { t: number; kind: 'faster' | 'slower' }[],
  from: number,
  to: number,
  tol: number = CONFIG.toleranceSec,
  /** Раньше эталона — всегда сбой: полоса допуска только вверх от нуля */
  earlyFails = false,
) {
  const W = 900, H = 340, L = 64, R = 16, T = 28, B = 66;
  const lim = CONFIG.windowSec;
  const x = (t: number) => L + ((t - from) / Math.max(1, to - from)) * (W - L - R);
  const y = (d: number) => T + ((lim - d) / (2 * lim)) * (H - T - B);
  const parts: string[] = [];
  const add = (s: string) => parts.push(s);

  // полоса допуска; если он менялся — ступеньками, по циклам
  const band = (t0: number, t1: number, v: number) =>
    add(`<rect class="band" x="${x(t0)}" y="${y(v)}" width="${x(t1) - x(t0)}" height="${y(earlyFails ? 0 : -v) - y(v)}"/>`);
  const known = results.filter((r) => r.toleranceSec !== undefined);
  if (known.length)
    known.forEach((r, i) => band(i ? r.cycle.start : from, known[i + 1]?.cycle.start ?? to, r.toleranceSec!));
  else band(from, to, tol);
  for (const d of [-4, -2, 0, 2, 4].filter((v) => Math.abs(v) <= lim)) {
    add(`<line class="${d === 0 ? 'zero' : 'axis'}" x1="${L}" x2="${W - R}" y1="${y(d)}" y2="${y(d)}"/>`);
    add(`<text x="${L - 8}" y="${y(d) + 4}" text-anchor="end">${d > 0 ? '+' : ''}${d} с</text>`);
  }
  add(`<text x="${L}" y="${T - 10}">↑ опоздал</text>`);
  add(`<text x="${L}" y="${H - B + 18}">↓ поспешил</text>`);

  // время
  const span = to - from;
  const stepT = span > 420 ? 120 : 60;
  for (let s = 0; s <= span + 0.1; s += stepT) {
    add(`<text x="${x(from + s)}" y="${H - B + 36}" text-anchor="middle">${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}</text>`);
  }

  for (const c of changes) {
    if (c.t < from || c.t > to) continue;
    add(`<line class="change" x1="${x(c.t)}" x2="${x(c.t)}" y1="${T}" y2="${H - B}"/>`);
    add(`<text x="${x(c.t) + 3}" y="${T + 10}" font-size="11">${c.kind === 'faster' ? 'быстрее' : 'медленнее'}</text>`);
  }

  for (const r of results) {
    const cx = x(r.cycle.exhaleStart);
    if (r.outcome === 'missed') {
      const cy = y(0), s = 5;
      add(`<path class="miss" d="M${cx - s} ${cy - s}L${cx + s} ${cy + s}M${cx - s} ${cy + s}L${cx + s} ${cy - s}"><title>не расслышан</title></path>`);
      continue;
    }
    const d = r.deviation ?? 0;
    const tip = `${d > 0 ? '+' : ''}${d.toFixed(2)} с`;
    if (r.outcome === 'ok') {
      add(`<circle class="ok" cx="${cx}" cy="${y(d)}" r="5"><title>в ритме, ${tip}</title></circle>`);
    } else if (r.far) {
      // за пределом графика: на краю, стрелка наружу
      const up = d > 0;
      const ey = y(up ? lim : -lim);
      const dir = up ? -1 : 1;
      add(`<path class="fail" d="M${cx - 7} ${ey}L${cx + 7} ${ey}L${cx} ${ey + dir * 11}Z"><title>далеко, ${tip}</title></path>`);
      add(`<rect class="fail" x="${cx - 7}" y="${up ? ey : ey - 3}" width="14" height="3"/>`);
    } else {
      // треугольник острием в сторону отклонения
      const cy = y(d), dir = d > 0 ? -1 : 1;
      add(`<path class="fail" d="M${cx - 6} ${cy - dir * 5}L${cx + 6} ${cy - dir * 5}L${cx} ${cy + dir * 6}Z"><title>${d > 0 ? 'опоздал' : 'поспешил'}, ${tip}</title></path>`);
    }
  }

  // легенда
  const ly = H - 12;
  add(`<g class="legend">
    <circle class="ok" cx="${L + 6}" cy="${ly - 4}" r="5"/><text x="${L + 16}" y="${ly}">в ритме</text>
    <path class="fail" d="M${L + 96} ${ly - 9}L${L + 108} ${ly - 9}L${L + 102} ${ly + 2}Z"/><text x="${L + 114}" y="${ly}">сбой</text>
    <path class="fail" d="M${L + 166} ${ly - 1}L${L + 180} ${ly - 1}L${L + 173} ${ly - 12}Z"/><rect class="fail" x="${L + 166}" y="${ly - 1}" width="14" height="3"/><text x="${L + 186}" y="${ly}">далеко (за пределом)</text>
    <path class="miss" d="M${L + 336} ${ly - 9}L${L + 346} ${ly + 1}M${L + 336} ${ly + 1}L${L + 346} ${ly - 9}"/><text x="${L + 352}" y="${ly}">не расслышан</text>
    <rect class="band" x="${L + 460}" y="${ly - 10}" width="18" height="12"/><text x="${L + 484}" y="${ly}">допуск${known.length ? '' : ` ${String(tol).replace('.', ',')} с`}</text>
  </g>`);

  el.innerHTML = `<svg xmlns="${NS}" viewBox="0 0 ${W} ${H}" role="img" aria-label="График отклонений по циклам">${parts.join('')}</svg>`;
}
