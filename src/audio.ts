import { CONFIG } from './config';
import { encodeWav } from './wav';

export interface LevelFrame {
  t: number;
  rms: number;
  peak: number;
}

type AudioContextWithSink = AudioContext & { setSinkId?: (id: string) => Promise<void> };

/** Аудиодвижок: один AudioContext — одни часы для эталона, сигнала и анализа микрофона. */
export class AudioEngine {
  readonly ctx: AudioContextWithSink;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private meter: AudioWorkletNode | null = null;
  private recordChunks: Float32Array[] = [];
  private recordStopResolve: (() => void) | null = null;
  /** Время аудиодвижка, соответствующее первому сэмплу записи */
  recordStartTime: number | null = null;
  onLevel: (f: LevelFrame) => void = () => {};

  private constructor(ctx: AudioContext) {
    this.ctx = ctx as AudioContextWithSink;
  }

  static async create(): Promise<AudioEngine> {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule(`${import.meta.env.BASE_URL}meter-worklet.js`);
    return new AudioEngine(ctx);
  }

  get canChooseOutput() {
    return typeof this.ctx.setSinkId === 'function';
  }

  async setOutput(deviceId: string) {
    if (this.ctx.setSinkId) await this.ctx.setSinkId(deviceId);
  }

  async openMic(deviceId?: string): Promise<MediaStreamTrack> {
    this.closeMic();
    const audio: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    this.stream = await navigator.mediaDevices.getUserMedia({ audio });
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.meter = new AudioWorkletNode(this.ctx, 'meter-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { hopSec: CONFIG.meterHopSec },
    });
    this.meter.port.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'level') this.onLevel(d);
      else if (d.type === 'samples') {
        if (this.recordStartTime === null) this.recordStartTime = d.t;
        this.recordChunks.push(d.data);
      } else if (d.type === 'recordStopped') this.recordStopResolve?.();
    };
    // Выход worklet'а — тишина; подключаем через нулевое усиление, чтобы граф его «тянул».
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.source.connect(this.meter).connect(mute).connect(this.ctx.destination);
    return this.stream.getAudioTracks()[0];
  }

  closeMic() {
    this.meter?.disconnect();
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = this.source = this.meter = null;
  }

  startRecording() {
    this.recordChunks = [];
    this.recordStartTime = null;
    this.meter?.port.postMessage({ type: 'record', on: true });
  }

  /** Останавливает запись и дожидается последней пачки сэмплов из worklet'а. */
  async stopRecording(): Promise<{ wav: Blob; seconds: number }> {
    const done = new Promise<void>((r) => (this.recordStopResolve = r));
    this.meter?.port.postMessage({ type: 'record', on: false });
    await Promise.race([done, new Promise((r) => setTimeout(r, 500))]);
    this.recordStopResolve = null;
    const n = this.recordChunks.reduce((a, c) => a + c.length, 0);
    const wav = encodeWav(this.recordChunks, this.ctx.sampleRate);
    this.recordChunks = [];
    return { wav, seconds: n / this.ctx.sampleRate };
  }
}
