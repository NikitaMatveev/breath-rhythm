/**
 * Звуки эталонного дыхания. Огибающая громкости у всех одна (см. synth.ts), поэтому начало выдоха слышно одинаково
 * быстро и допуск между звуками сравним; отличается только то, что звучит внутри неё.
 */
export interface Phase {
  /** Сюда приходит звук фазы; громкость поверх него ведёт BreathPlayer */
  out: AudioNode;
  /** Движение тембра за одну фазу: начало и длина, с */
  move?: (start: number, dur: number) => void;
}
export interface Voice {
  inhale: Phase;
  exhale: Phase;
  sources: AudioScheduledSourceNode[];
}
export interface BreathSound {
  name: string;
  /** Поправки громкости вдоха и выдоха: на слух (дБА) все звуки равны обычному дыханию */
  inGain: number;
  exGain: number;
  build: (ctx: BaseAudioContext, noise: AudioBuffer) => Voice;
}

function loop(ctx: BaseAudioContext, noise: AudioBuffer) {
  const s = ctx.createBufferSource();
  s.buffer = noise;
  s.loop = true;
  return s;
}
function filter(ctx: BaseAudioContext, type: BiquadFilterType, hz: number, q = 0.7) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = hz;
  f.Q.value = q;
  return f;
}
/** Плавно провести параметр через значения за фазу */
function glide(p: AudioParam, start: number, dur: number, ...v: number[]) {
  p.setValueAtTime(v[0], start);
  v.slice(1).forEach((x, i) => p.exponentialRampToValueAtTime(x, start + (dur * (i + 1)) / (v.length - 1)));
}

/** Тоны: [частота, громкость] с лёгкой расстройкой, чтобы звук был живым */
function tones(ctx: BaseAudioContext, list: [number, number][], type: OscillatorType = 'sine') {
  const out = ctx.createGain();
  const osc: OscillatorNode[] = [];
  for (const [hz, amp] of list)
    for (const cents of [-4, 4]) {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = hz;
      o.detune.value = cents;
      const g = ctx.createGain();
      g.gain.value = amp / 2;
      o.connect(g).connect(out);
      osc.push(o);
    }
  return { out, osc };
}

export const SOUNDS = {
  breath: {
    name: 'Обычное дыхание',
    inGain: 1,
    exGain: 1,
    build(ctx, noise) {
      const src = loop(ctx, noise);
      const inBp = filter(ctx, 'bandpass', 2400, 0.7);
      const exBp = filter(ctx, 'bandpass', 550, 0.6);
      // Q по умолчанию (1), как было до появления других звуков
      const exLp = filter(ctx, 'lowpass', 1600, 1);
      src.connect(inBp);
      src.connect(exBp).connect(exLp);
      return { inhale: { out: inBp }, exhale: { out: exLp }, sources: [src] };
    },
  },
  waves: {
    name: 'Прибой',
    inGain: 2,
    exGain: 1.02,
    build(ctx, noise) {
      const src = loop(ctx, noise);
      // вдох — волна отступает и набирается, выдох — накатывает и растекается
      const a = filter(ctx, 'lowpass', 500);
      const b = filter(ctx, 'lowpass', 1800);
      src.connect(a);
      src.connect(b);
      return {
        inhale: { out: a, move: (t, d) => glide(a.frequency, t, d, 250, 900) },
        exhale: { out: b, move: (t, d) => glide(b.frequency, t, d, 1800, 700, 220) },
        sources: [src],
      };
    },
  },
  wind: {
    name: 'Ветер',
    inGain: 3.7,
    exGain: 3.4,
    build(ctx, noise) {
      const src = loop(ctx, noise);
      const a = filter(ctx, 'bandpass', 700, 9);
      const b = filter(ctx, 'bandpass', 600, 9);
      src.connect(a);
      src.connect(b);
      return {
        inhale: { out: a, move: (t, d) => glide(a.frequency, t, d, 450, 1100) },
        exhale: { out: b, move: (t, d) => glide(b.frequency, t, d, 850, 600, 280) },
        sources: [src],
      };
    },
  },
  pad: {
    name: 'Мягкий аккорд',
    inGain: 0.27,
    exGain: 0.28,
    build(ctx) {
      // вдох — выше и напряжённее, выдох — ниже и устойчивее
      const a = tones(ctx, [[293.66, 1], [440, 0.6], [587.33, 0.3]]);
      const b = tones(ctx, [[196, 1], [293.66, 0.6], [392, 0.45], [493.88, 0.25]]);
      return { inhale: { out: a.out }, exhale: { out: b.out }, sources: [...a.osc, ...b.osc] };
    },
  },
  hum: {
    name: 'Гудение',
    inGain: 0.53,
    exGain: 0.44,
    build(ctx) {
      // похоже на голос с закрытым ртом: вдох скользит вверх, выдох — вниз
      const voice = (hz: number) => {
        const t = tones(ctx, [[hz, 1]], 'sawtooth');
        const lp = filter(ctx, 'lowpass', 650, 0.7);
        t.out.connect(lp);
        return { out: lp, osc: t.osc };
      };
      const a = voice(180), b = voice(220);
      const move = (osc: OscillatorNode[], ...hz: number[]) => (t: number, d: number) => osc.forEach((o) => glide(o.frequency, t, d, ...hz));
      return {
        inhale: { out: a.out, move: move(a.osc, 165, 247) },
        exhale: { out: b.out, move: move(b.osc, 220, 196, 147) },
        sources: [...a.osc, ...b.osc],
      };
    },
  },
  bowl: {
    name: 'Поющая чаша',
    inGain: 0.35,
    exGain: 0.4,
    build(ctx) {
      // негармонические обертоны, как у металла; медленное биение
      const bowl = (hz: number, beat: number) => {
        const t = tones(ctx, [[hz, 1], [hz * 2.71, 0.35], [hz * 5.15, 0.08]]);
        const g = ctx.createGain();
        g.gain.value = 0.8;
        const lfo = ctx.createOscillator();
        lfo.frequency.value = beat;
        const depth = ctx.createGain();
        depth.gain.value = 0.2;
        lfo.connect(depth).connect(g.gain);
        t.out.connect(g);
        return { out: g, osc: [...t.osc, lfo] };
      };
      const a = bowl(329.63, 3), b = bowl(220, 1.6);
      return { inhale: { out: a.out }, exhale: { out: b.out }, sources: [...a.osc, ...b.osc] };
    },
  },
} satisfies Record<string, BreathSound>;

export type SoundKey = keyof typeof SOUNDS;
