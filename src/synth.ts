import { CONFIG } from './config';
import { paramSound, type SoundParams } from './lab-sound';
import { SOUNDS, type BreathSound, type SoundKey, type Voice } from './sounds';

/** Safari: в каком режиме телефон ведёт звук. В других браузерах этого нет. */
export function setAudioSession(type: 'auto' | 'playback') {
  const as = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (as) as.type = type;
}

export interface CycleInfo {
  index: number;
  start: number; // начало вдоха
  exhaleStart: number; // начало выдоха
  end: number;
}

function pinkNoise(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const n = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, n, ctx.sampleRate);
  const d = buf.getChannelData(0);
  // Пол Келлет, упрощённый розовый шум
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  // плавная склейка конца с началом, чтобы цикл буфера не щёлкал
  const fade = Math.floor(ctx.sampleRate * 0.05);
  for (let i = 0; i < fade; i++) {
    const k = i / fade;
    d[i] = d[i] * k + d[n - fade + i] * (1 - k);
  }
  return buf;
}

/** Огибающая фазы: плавный подъём и спад без щелчков, пик в первой трети. */
function envelope(peak: number, attack = 0.7, points = 256): Float32Array {
  const c = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const x = i / (points - 1);
    c[i] = peak * Math.pow(Math.sin(Math.PI * Math.pow(x, attack)), 1.3);
  }
  c[0] = 0;
  c[points - 1] = 0;
  return c;
}

/** Эталонное дыхание: звук из SOUNDS с огибающей. Вдох — выше и тише, выдох — ниже и громче. */
export class BreathPlayer {
  private master: GainNode;
  private noise: AudioBuffer;
  /** Каким звуком дышит эталон; действует со следующего start() */
  sound: SoundKey = 'breath';
  /** Лаборатория: звук «Свой» — из этих ползунков, а не из сохранённых */
  custom: (() => SoundParams) | null = null;
  /** Лаборатория: только вдохи или только выдохи подряд */
  only: 'in' | 'ex' | null = null;
  private voice: Voice | null = null;
  private inGain: GainNode | null = null;
  private exGain: GainNode | null = null;
  private timer: number | null = null;
  private nextStart = 0;
  private index = 0;
  private inhaleEnv = envelope(0.35);
  private exhaleEnv = envelope(1.0);

  onCycle: (c: CycleInfo) => void = () => {};
  /** Насколько вперёд планировать циклы, с */
  lookaheadSec = 1.5;
  /** Длина следующего цикла; null — эталон закончился. */
  nextCycleLen: () => number | null = () => CONFIG.warmupCycleSec;
  onFinished: (endTime: number) => void = () => {};

  constructor(private ctx: AudioContext) {
    this.master = ctx.createGain();
    this.master.gain.value = CONFIG.referenceVolume;
    this.master.connect(ctx.destination);
    this.noise = pinkNoise(ctx, 6);
  }

  setVolume(v: number) {
    this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
  }

  get playing() {
    return this.voice !== null;
  }

  start(at = this.ctx.currentTime + 0.15) {
    this.stop();
    const ctx = this.ctx;
    const sound: BreathSound = this.sound === 'custom' && this.custom ? paramSound('Свой', this.custom) : SOUNDS[this.sound];
    const attack = sound.attack?.();
    this.inhaleEnv = envelope(0.35, attack);
    this.exhaleEnv = envelope(1.0, attack);
    const voice = (this.voice = sound.build(ctx, this.noise));
    const phase = (out: AudioNode, level: number) => {
      const trim = ctx.createGain();
      trim.gain.value = level;
      const g = ctx.createGain();
      g.gain.value = 0;
      out.connect(trim).connect(g).connect(this.master);
      return g;
    };
    this.inGain = phase(voice.inhale.out, sound.inGain);
    this.exGain = phase(voice.exhale.out, sound.exGain);
    voice.sources.forEach((x) => x.start(at));

    this.nextStart = at;
    this.index = 0;
    this.schedule();
    this.timer = window.setInterval(() => this.schedule(), 100);
  }

  /** Планировщик с упреждением: таймер страницы только будит, время — по часам аудиодвижка. */
  private schedule() {
    if (!this.inGain || !this.exGain) return;
    while (this.only && this.nextStart < this.ctx.currentTime + this.lookaheadSec) {
      const inhale = this.only === 'in';
      const dur = inhale ? CONFIG.inhaleSec : CONFIG.exhaleSec;
      (inhale ? this.inGain : this.exGain).gain.setValueCurveAtTime(inhale ? this.inhaleEnv : this.exhaleEnv, this.nextStart, dur);
      (inhale ? this.voice?.inhale : this.voice?.exhale)?.move?.(this.nextStart, dur);
      this.nextStart += dur + 0.7;
    }
    while (this.nextStart < this.ctx.currentTime + this.lookaheadSec) {
      const len = this.nextCycleLen();
      if (len === null) {
        const end = this.nextStart;
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        this.onFinished(end);
        return;
      }
      const start = this.nextStart;
      // вдох — пауза (len − вдох − выдох) — выдох; выдох кончается вместе с циклом
      const end = start + len;
      const inDur = Math.min(CONFIG.inhaleSec, len / 2);
      const exDur = Math.min(CONFIG.exhaleSec, len - inDur);
      const exhaleStart = end - exDur;
      this.inGain.gain.setValueCurveAtTime(this.inhaleEnv, start, inDur);
      this.exGain.gain.setValueCurveAtTime(this.exhaleEnv, exhaleStart, exDur);
      this.voice?.inhale.move?.(start, inDur);
      this.voice?.exhale.move?.(exhaleStart, exDur);
      this.onCycle({ index: this.index++, start, exhaleStart, end });
      this.nextStart = end;
    }
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const t = this.ctx.currentTime;
    for (const g of [this.inGain, this.exGain]) {
      if (!g) continue;
      g.gain.cancelScheduledValues(t);
      g.gain.setValueAtTime(g.gain.value, t);
      g.gain.linearRampToValueAtTime(0, t + 0.05);
    }
    for (const x of this.voice?.sources ?? []) {
      x.stop(t + 0.06);
      x.onended = () => x.disconnect();
    }
    this.voice = this.inGain = this.exGain = null;
  }
}

/** Сигнал сбоя: короткий мягкий тон, не похожий на шум дыхания. */
export class Beeper {
  private out: GainNode;
  private pending = new Set<GainNode>();
  constructor(private ctx: AudioContext) {
    this.out = ctx.createGain();
    this.out.gain.value = CONFIG.beepVolume;
    this.out.connect(ctx.destination);
  }
  setVolume(v: number) {
    this.out.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }
  play(at = this.ctx.currentTime + 0.02) {
    const ctx = this.ctx;
    const dur = CONFIG.beepSec;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, at);
    env.gain.linearRampToValueAtTime(0.6, at + CONFIG.beepAttackSec);
    env.gain.exponentialRampToValueAtTime(0.001, at + dur);
    env.connect(this.out);
    this.pending.add(env);
    // слабый второй тон: без него сигнал глухой, с сильным — звонкий
    for (const [mult, amp] of [[1, 1], [2, 0.1]] as const) {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = CONFIG.beepHz * mult;
      const g = ctx.createGain();
      g.gain.value = amp;
      o.connect(g).connect(env);
      o.start(at);
      o.stop(at + dur + 0.02);
      o.onended = () => { o.disconnect(); g.disconnect(); };
    }
    setTimeout(() => {
      env.disconnect();
      this.pending.delete(env);
    }, (at - ctx.currentTime + dur + 0.1) * 1000);
  }
  /** Убрать сигналы, которые ещё не прозвучали. */
  cancel() {
    for (const env of this.pending) env.disconnect();
    this.pending.clear();
  }
}

/** Короткий мягкий звук перехода от разогрева к основной части: два тона вверх, не похож на сигнал сбоя. */
export function playChime(ctx: AudioContext, at: number, volume: number = CONFIG.chimeVolume) {
  const out = ctx.createGain();
  out.gain.value = volume;
  out.connect(ctx.destination);
  [523.25, 783.99].forEach((hz, i) => {
    const t = at + i * 0.18;
    const o = ctx.createOscillator();
    o.type = 'triangle';
    o.frequency.value = hz;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.5, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + 0.65);
  });
  setTimeout(() => out.disconnect(), (at - ctx.currentTime + 1.2) * 1000);
}
