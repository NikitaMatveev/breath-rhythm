import { CONFIG } from './config';
import workletUrl from './level-worklet.ts?worker&url';

type Ctx = AudioContext & { setSinkId?: (id: string) => Promise<void> };

export interface StartOptions {
  hopSec: number;
  hpHz: number;
  lpHz: number;
  sections: number;
  record: boolean;
}

/** Аудио сессии: один AudioContext (одни часы), постоянный worklet уровня, переподключаемый микрофон. */
export class SessionAudio {
  readonly ctx: Ctx;
  readonly node: AudioWorkletNode;
  private source: MediaStreamAudioSourceNode | null = null;
  private stream: MediaStream | null = null;
  track: MediaStreamTrack | null = null;
  private chunks: Int16Array[] = [];
  private waiters: Record<string, (d: any) => void> = {};
  onLevel: (i: number, rms: number) => void = () => {};

  private constructor(ctx: Ctx, node: AudioWorkletNode) {
    this.ctx = ctx;
    this.node = node;
    node.port.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'level') this.onLevel(d.i, d.rms);
      else if (d.type === 'audio') this.chunks.push(d.data);
      else this.waiters[d.type]?.(d);
    };
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(ctx.destination);
  }

  static async create(): Promise<SessionAudio> {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(ctx, 'level-processor', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    return new SessionAudio(ctx, node);
  }

  get canChooseOutput() {
    return typeof this.ctx.setSinkId === 'function';
  }
  async setOutput(id: string) {
    await this.ctx.setSinkId?.(id);
  }

  async openMic(deviceId?: string): Promise<MediaStreamTrack> {
    this.closeMic();
    const audio: MediaTrackConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
    if (deviceId) audio.deviceId = { exact: deviceId };
    this.stream = await navigator.mediaDevices.getUserMedia({ audio });
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.source.connect(this.node);
    this.track = this.stream.getAudioTracks()[0];
    return this.track;
  }

  /**
   * Разбудить звук и микрофон: пока человек был в другом приложении, iPhone их усыпляет, и сами они не просыпаются.
   * Вызывать из нажатия кнопки, иначе Safari не разрешит звук.
   */
  async wake(reopenMic: () => Promise<unknown>) {
    await Promise.race([this.ctx.resume(), new Promise((r) => setTimeout(r, CONFIG.audioWakeWaitSec * 1000))]);
    const t = this.track;
    if (!t || t.readyState !== 'live' || t.muted) await reopenMic();
    if (this.ctx.state !== 'running') throw new Error('звук не включился. Обновите страницу и разрешите микрофон ещё раз.');
  }

  closeMic() {
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.source = null;
    this.stream = null;
    this.track = null;
  }

  private wait<T>(type: string): Promise<T> {
    return new Promise((res) => (this.waiters[type] = res));
  }

  /** Начинает отсчёт уровня (и запись). Возвращает время аудиодвижка, равное нулю записи. */
  async start(o: StartOptions): Promise<number> {
    this.chunks = [];
    const p = this.wait<{ t: number }>('started');
    this.node.port.postMessage({ type: 'start', ...o });
    return (await p).t;
  }

  async stop(): Promise<Int16Array[]> {
    const p = this.wait('stopped');
    this.node.port.postMessage({ type: 'stop' });
    await Promise.race([p, new Promise((r) => setTimeout(r, 1000))]);
    const c = this.chunks;
    this.chunks = [];
    return c;
  }
}
