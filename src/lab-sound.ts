/**
 * Звук дыхания из ползунков: «ветер» (узкая полоса шума, которая скользит) + «воздух» (широкий шум, как само дыхание) + мягкий тон.
 * Одним и тем же кодом звучат готовые звуки и то, что собрано на sounds.html.
 */
import type { BreathSound, Phase } from './sounds';

export interface SoundParams {
  /** Вдох: полоса скользит от inFrom к inTo, Гц */
  inFrom: number;
  inTo: number;
  /** Свист: насколько полоса узкая; 0,4 — шорох, 12 — свист */
  inQ: number;
  /** Доля широкого шума, 0..1 */
  inAir: number;
  exFrom: number;
  exTo: number;
  exQ: number;
  exAir: number;
  /** Всё, что ниже, убрано, Гц: меньше гула — нежнее */
  low: number;
  /** Рябь: медленные неровности громкости, 0..1 */
  ripple: number;
  /** Доля мягкого аккорда, 0..1 */
  tone: number;
  /** Нарастание: 0,4 — сразу, 1 — медленно. Меняет и момент, когда выдох становится слышен */
  attack: number;
  /** Шёпот: доля двух узких полос выше основной, 0..1. Напоминает дыхание, не делая звук широким */
  bands: number;
}

/** Порядок полей — это порядок чисел в коде звука (ссылке); новые добавлять только в конец */
export const RANGES: Record<keyof SoundParams, [min: number, max: number, step: number]> = {
  inFrom: [200, 3000, 10],
  inTo: [200, 3000, 10],
  inQ: [0.4, 12, 0.1],
  inAir: [0, 1, 0.01],
  exFrom: [200, 3000, 10],
  exTo: [200, 3000, 10],
  exQ: [0.4, 12, 0.1],
  exAir: [0, 1, 0.01],
  low: [60, 1200, 10],
  ripple: [0, 1, 0.01],
  tone: [0, 1, 0.01],
  attack: [0.4, 1, 0.01],
  bands: [0, 1, 0.01],
};
export const KEYS = Object.keys(RANGES) as (keyof SoundParams)[];

export const PRESETS = {
  sigh: { name: 'Дыхание 2', p: { inFrom: 620, inTo: 780, inQ: 9, inAir: 0, exFrom: 640, exTo: 460, exQ: 9, exAir: 0, low: 300, ripple: 0, tone: 0, attack: 0.7, bands: 0 } },
  whisper: { name: 'Шёпот', p: { inFrom: 700, inTo: 880, inQ: 9, inAir: 0, exFrom: 620, exTo: 470, exQ: 9, exAir: 0, low: 300, ripple: 0, tone: 0, attack: 0.7, bands: 0.6 } },
  softwhisper: { name: 'Мягкий шёпот', p: { inFrom: 780, inTo: 950, inQ: 6, inAir: 0, exFrom: 680, exTo: 500, exQ: 6, exAir: 0, low: 300, ripple: 0, tone: 0, attack: 0.7, bands: 0.4 } },
  windbreath: { name: 'Дыхание + ветер', p: { inFrom: 650, inTo: 1300, inQ: 3, inAir: 0.45, exFrom: 900, exTo: 380, exQ: 2.6, exAir: 0.45, low: 120, ripple: 0, tone: 0, attack: 0.7, bands: 0 } },
  tide: { name: 'Тихий прилив', p: { inFrom: 1500, inTo: 900, inQ: 0.6, inAir: 0.3, exFrom: 1900, exTo: 650, exQ: 0.6, exAir: 0.2, low: 350, ripple: 0.35, tone: 0, attack: 0.7, bands: 0 } },
  breeze: { name: 'Лёгкий бриз', p: { inFrom: 800, inTo: 1500, inQ: 1.5, inAir: 0.2, exFrom: 1200, exTo: 500, exQ: 1.5, exAir: 0.2, low: 250, ripple: 0.15, tone: 0, attack: 0.7, bands: 0 } },
  windtone: { name: 'Ветер с аккордом', p: { inFrom: 600, inTo: 1200, inQ: 4, inAir: 0.3, exFrom: 850, exTo: 350, exQ: 4, exAir: 0.3, low: 120, ripple: 0, tone: 0.35, attack: 0.7, bands: 0 } },
} satisfies Record<string, { name: string; p: SoundParams }>;

export const encode = (p: SoundParams) => KEYS.map((k) => +p[k].toFixed(2)).join('_');
/** Код звука → ползунки; null — это не код */
export function decode(code: string): SoundParams | null {
  const v = code.trim().replace(/^.*#/, '').split('_').map((x) => (x === '' ? NaN : Number(x)));
  // ссылки, сделанные до появления «Шёпота»
  if (v.length === KEYS.length - 1) v.push(0);
  if (v.length !== KEYS.length || v.some((x) => !Number.isFinite(x))) return null;
  return Object.fromEntries(KEYS.map((k, i) => [k, Math.min(RANGES[k][1], Math.max(RANGES[k][0], v[i]))])) as unknown as SoundParams;
}

const LS_CUSTOM = 'br.customSound';
let custom: SoundParams | null = null;
/** Звук «Свой»: последний сохранённый на sounds.html в этом браузере */
export function customParams(): SoundParams {
  return (custom ??= decode(globalThis.localStorage?.getItem(LS_CUSTOM) ?? '') ?? { ...PRESETS.windbreath.p });
}
export function saveCustom(p: SoundParams) {
  custom = { ...p };
  localStorage.setItem(LS_CUSTOM, encode(p));
}

// ---------- громкость: на слух любой звук равен обычному дыханию ----------
/** Чувствительность слуха (кривая А), по мощности */
function aWeight(f: number) {
  const q = f * f;
  const r = (12194 ** 2 * q * q) / ((q + 20.6 ** 2) * Math.sqrt((q + 107.7 ** 2) * (q + 737.9 ** 2)) * (q + 12194 ** 2));
  return (r * 1.2589) ** 2;
}
/** Частоты поровну на октаву: у розового шума в каждой доле одинаковая мощность */
const FREQS = Float32Array.from({ length: 160 }, (_, i) => 20 * 1000 ** ((i + 0.5) / 160));
const AW = FREQS.map(aWeight);

/** Громкость (действующее значение, дБА → множитель) розового шума с уровнем rms после цепочки фильтров */
function loudness(chain: BiquadFilterNode[], rms: number) {
  const pow = new Float32Array(FREQS.length).fill(1);
  const mag = new Float32Array(FREQS.length);
  for (const f of chain) {
    f.getFrequencyResponse(FREQS, mag, new Float32Array(FREQS.length));
    mag.forEach((m, i) => (pow[i] *= m * m));
  }
  return rms * Math.sqrt(pow.reduce((s, x, i) => s + x * AW[i], 0) / FREQS.length);
}

const filter = (ctx: BaseAudioContext, type: BiquadFilterType, hz: number, q: number) => {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = hz;
  f.Q.value = q;
  return f;
};

/** Выше этого звук в режиме разговора телефона всё равно пропадает или хрипит */
const TOP_HZ = 3200;
/** Полосы «Шёпота»: [во сколько раз выше основной, доля мощности] — как призвуки рта при выдохе */
const BANDS = [[1.9, 0.4], [3.1, 0.2]];
const CHORD = { in: [[293.66, 1], [440, 0.6]], ex: [[196, 1], [293.66, 0.6], [392, 0.4]] };

/** Настройки читаются в начале каждой фазы: ползунок слышен со следующего вдоха или выдоха */
export function paramSound(name: string, get: () => SoundParams): BreathSound {
  return {
    name,
    inGain: 1,
    exGain: 1,
    attack: () => get().attack,
    build(ctx, noise) {
      const d = noise.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < d.length; i++) sum += d[i] * d[i];
      const rms = Math.sqrt(sum / d.length);
      const src = ctx.createBufferSource();
      src.buffer = noise;
      src.loop = true;
      // тот же шум со сдвигом: слои не складываются в один
      const shift = ctx.createDelay(1);
      shift.delayTime.value = 0.7;
      src.connect(shift);
      const shifts = BANDS.map((_, i) => {
        const d = ctx.createDelay(1);
        d.delayTime.value = 0.25 + 0.2 * i;
        src.connect(d);
        return d;
      });
      const sources: AudioScheduledSourceNode[] = [src];

      const phase = (kind: 'in' | 'ex'): Phase => {
        const main = filter(ctx, 'bandpass', 800, 1);
        const air = kind === 'in' ? filter(ctx, 'bandpass', 1900, 0.6) : filter(ctx, 'bandpass', 700, 0.5);
        const low = filter(ctx, 'highpass', 100, 0);
        const top = filter(ctx, 'lowpass', TOP_HZ, 0);
        const gMain = ctx.createGain(), gAir = ctx.createGain(), gTone = ctx.createGain(), out = ctx.createGain();
        src.connect(main).connect(gMain).connect(low);
        shift.connect(air).connect(gAir).connect(low);
        const extra = shifts.map((s) => {
          const f = filter(ctx, 'bandpass', 1500, 9);
          const g = ctx.createGain();
          s.connect(f).connect(g).connect(low);
          return { f, g };
        });
        low.connect(top).connect(out);
        gTone.connect(out);
        for (const [hz, amp] of CHORD[kind])
          for (const cents of [-4, 4]) {
            const o = ctx.createOscillator();
            o.frequency.value = hz;
            o.detune.value = cents;
            const g = ctx.createGain();
            g.gain.value = amp / 2;
            o.connect(g).connect(gTone);
            sources.push(o);
          }
        // рябь: два медленных колебания с некратными частотами — не похоже на метроном
        const depth = ctx.createGain();
        depth.gain.value = 0;
        depth.connect(out.gain);
        for (const hz of [0.83, 1.9]) {
          const lfo = ctx.createOscillator();
          lfo.frequency.value = hz;
          lfo.connect(depth);
          sources.push(lfo);
        }

        const target =
          kind === 'in'
            ? loudness([filter(ctx, 'bandpass', 2400, 0.7)], rms)
            : loudness([filter(ctx, 'bandpass', 550, 0.6), filter(ctx, 'lowpass', 1600, 1)], rms);
        const toneLoud = Math.sqrt(CHORD[kind].reduce((s, [hz, a]) => s + (a * a * aWeight(hz)) / 4, 0));

        return {
          out,
          move(start, dur) {
            const p = get();
            const [from, to, q, airPart] = kind === 'in' ? [p.inFrom, p.inTo, p.inQ, p.inAir] : [p.exFrom, p.exTo, p.exQ, p.exAir];
            const lowNow = filter(ctx, 'highpass', p.low, 0);
            // громкость скользящей полосы — средняя по её пути
            const band = (a: number, b: number) => {
              const path = [0, 0.25, 0.5, 0.75, 1].map((x) => loudness([filter(ctx, 'bandpass', a * (b / a) ** x, q), lowNow, top], rms));
              return Math.sqrt(path.reduce((s, x) => s + x * x, 0) / path.length);
            };
            const mainLoud = band(from, to);
            const narrow = (1 - p.tone) * (1 - airPart);
            const upper = BANDS.reduce((s, [, part]) => s + part, 0) * p.bands;
            extra.forEach(({ f, g }, i) => {
              const [k, part] = BANDS[i];
              const a = Math.min(from * k, TOP_HZ), b = Math.min(to * k, TOP_HZ);
              f.frequency.setValueAtTime(a, start);
              f.frequency.exponentialRampToValueAtTime(b, start + dur);
              f.Q.setValueAtTime(q, start);
              g.gain.setValueAtTime((target * Math.sqrt(narrow * part * p.bands)) / band(a, b), start);
            });
            const airLoud = loudness([air, lowNow, top], rms);
            const noisePart = 1 - p.tone;
            main.frequency.setValueAtTime(from, start);
            main.frequency.exponentialRampToValueAtTime(to, start + dur);
            main.Q.setValueAtTime(q, start);
            low.frequency.setValueAtTime(p.low, start);
            gMain.gain.setValueAtTime((target * Math.sqrt(narrow * (1 - upper))) / mainLoud, start);
            gAir.gain.setValueAtTime((target * Math.sqrt(noisePart * airPart)) / airLoud, start);
            gTone.gain.setValueAtTime((target * Math.sqrt(p.tone)) / toneLoud, start);
            depth.gain.setValueAtTime(p.ripple * 0.4, start);
          },
        };
      };
      return { inhale: phase('in'), exhale: phase('ex'), sources };
    },
  };
}
