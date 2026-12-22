// AudioWorklet: квантует микрофон в 16 бит, считает уровень после среза НЧ и ВЧ,
// по желанию пересылает сэмплы для записи. Отсчёт идёт от команды start.
import { LevelMeter, quantize16 } from './dsp';

declare const sampleRate: number;
declare const currentTime: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

interface StartMsg {
  type: 'start';
  hopSec: number;
  hpHz: number;
  lpHz: number;
  sections: number;
  record: boolean;
}

class LevelProcessor extends AudioWorkletProcessor {
  private meter: LevelMeter | null = null;
  private record = false;
  private buf = new Int16Array(8192);
  private bufLen = 0;
  private pendingStart: StartMsg | null = null;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent) => {
      const d = e.data;
      if (d.type === 'start') this.pendingStart = d;
      else if (d.type === 'stop') {
        this.flush();
        this.meter = null;
        this.record = false;
        this.port.postMessage({ type: 'stopped' });
      }
    };
  }

  private flush() {
    if (this.bufLen) {
      this.port.postMessage({ type: 'audio', data: this.buf.slice(0, this.bufLen) });
      this.bufLen = 0;
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    if (this.pendingStart) {
      const s = this.pendingStart;
      this.pendingStart = null;
      this.meter = new LevelMeter(sampleRate, s.hopSec, s.hpHz, s.sections, s.lpHz);
      this.record = s.record;
      this.bufLen = 0;
      // первый сэмпл этого блока — ноль времени записи
      this.port.postMessage({ type: 'started', t: currentTime, sampleRate });
    }
    const out = outputs[0]?.[0];
    if (out) out.fill(0);
    const m = this.meter;
    if (!m) return true;
    const ch = inputs[0]?.[0];
    const frames = out ? out.length : 128;
    for (let i = 0; i < frames; i++) {
      // нет входа (микрофон переподключается) — пишем тишину, чтобы время записи не сбилось
      const q = quantize16(ch ? ch[i] : 0);
      const rms = m.push(q);
      if (rms >= 0) this.port.postMessage({ type: 'level', i: m.index - 1, rms });
      if (this.record) {
        this.buf[this.bufLen++] = q;
        if (this.bufLen === this.buf.length) this.flush();
      }
    }
    return true;
  }
}

registerProcessor('level-processor', LevelProcessor);
