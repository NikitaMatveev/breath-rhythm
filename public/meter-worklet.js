// Считает RMS и пик микрофона шагами по hopSec, по часам аудиодвижка.
// Если включена запись — пересылает сырые сэмплы.
class MeterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const hopSec = (options.processorOptions && options.processorOptions.hopSec) || 0.01;
    this.hop = Math.max(128, Math.round(hopSec * sampleRate));
    this.sumSq = 0;
    this.peak = 0;
    this.n = 0;
    this.recording = false;
    this.batch = new Float32Array(4096);
    this.batchLen = 0;
    this.batchT = 0;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'record') {
        if (!e.data.on) this.flush();
        this.recording = !!e.data.on;
        if (!this.recording) this.port.postMessage({ type: 'recordStopped' });
      }
    };
  }
  flush() {
    if (this.batchLen) {
      this.port.postMessage({ type: 'samples', t: this.batchT, data: this.batch.slice(0, this.batchLen) });
      this.batchLen = 0;
    }
  }
  process(inputs, outputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        const s = ch[i];
        this.sumSq += s * s;
        const a = s < 0 ? -s : s;
        if (a > this.peak) this.peak = a;
        this.n++;
        if (this.n >= this.hop) {
          // время конца шага
          const t = currentTime + (i + 1) / sampleRate;
          this.port.postMessage({ type: 'level', t, rms: Math.sqrt(this.sumSq / this.n), peak: this.peak });
          this.sumSq = 0; this.peak = 0; this.n = 0;
        }
      }
      if (this.recording) {
        // t — время первого сэмпла пачки по часам аудиодвижка
        if (this.batchLen === 0) this.batchT = currentTime;
        if (this.batchLen + ch.length > this.batch.length) {
          this.flush();
          this.batchT = currentTime;
        }
        this.batch.set(ch, this.batchLen);
        this.batchLen += ch.length;
      }
    }
    // выход молчит: в наушники микрофон не идёт
    if (outputs[0] && outputs[0][0]) outputs[0][0].fill(0);
    return true;
  }
}
registerProcessor('meter-processor', MeterProcessor);
