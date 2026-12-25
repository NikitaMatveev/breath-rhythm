import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/config';
import { LevelMeter, quantize16 } from '../src/dsp';
import { planSession } from '../src/sequence';
import { SessionCore, replay, type CoreEvent } from '../src/session-core';
import { summarize } from '../src/scoring';

/** Подстройка допуска, как на занятии */
const extra = { toleranceSteps: [...CONFIG.toleranceSteps], toleranceTries: CONFIG.toleranceTries, tolerancePush: true };

/** Имитация живой сессии: worklet (квантование + уровень) и события с меткой времени последнего шага. */
function simulate(seed: number, opts: { lpHz?: number; noiseFrom?: number; lateAt?: number[]; pauseAt?: number; silentFrom?: number; noiseAmp?: number; adapt?: boolean; quietWarmup?: number }) {
  const sr = 16000;
  const hop = Math.round(CONFIG.meterHopSec * sr);
  const plan = planSession(seed, { warmupSec: 60, mainSec: 120 });
  const off = 0.4;
  const dur = off + plan.reduce((s, c) => s + c.lengthSec, 0) + 2;
  const x = new Float32Array(Math.floor(dur * sr));
  let r = seed + 1;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let i = 0; i < x.length; i++) x[i] = 0.02 * Math.sin((2 * Math.PI * 60 * i) / sr) + 0.0005 * rnd();
  plan.forEach((c, k) => {
    if (opts.silentFrom !== undefined && k >= opts.silentFrom) return;
    const shift = opts.lateAt?.includes(k) ? 2 : 0;
    const on = off + c.exhaleStart + shift;
    const len = c.lengthSec * 0.5;
    // quietWarmup — на разогреве микрофон дальше, выдох тише
    const amp = opts.quietWarmup && c.phase === 'warmup' ? opts.quietWarmup : 0.01;
    for (let i = Math.floor(on * sr); i < Math.min(x.length, (on + len) * sr); i++) x[i] += amp * rnd();
  });

  if (opts.noiseFrom !== undefined) for (let i = Math.floor(opts.noiseFrom * sr); i < x.length; i++) x[i] += (opts.noiseAmp ?? 0.02) * rnd();

  const core = opts.adapt ? new SessionCore(hop, sr, { ...extra }, true, true) : new SessionCore(hop, sr);
  const events: CoreEvent[] = [];
  const log = (e: CoreEvent) => {
    events.push(e);
    return core.apply(e);
  };
  const beeps: number[] = [];
  /** Подсказки: было ли шумно в этот момент */
  const prompts: boolean[] = [];
  core.scorer.onNotHeard = () => prompts.push(core.isNoisy());
  core.scorer.onResult = (res) => {
    if (res.scored && res.outcome !== 'ok' && res.outcome !== 'missed') beeps.push(res.decidedAt);
  };
  // планировщик: цикл «добавляется», когда время доходит до его начала минус упреждение
  let next = 0, id = 0, calibrated = false, paused = false;
  const m = new LevelMeter(sr, CONFIG.meterHopSec, CONFIG.detectorHpHz, CONFIG.hpSections, opts.lpHz ?? 0);
  const wav = new Float32Array(x.length);
  for (let k = 0; k < x.length; k++) {
    const q = quantize16(x[k]);
    wav[k] = q / 32768;
    const rms = m.push(q);
    if (rms < 0) continue;
    core.frame(m.index - 1, rms);
    const t = core.lastT;
    while (next < plan.length) {
      const c = plan[next];
      const look = c.phase === 'warmup' ? 1.5 : CONFIG.scheduleLookaheadSec;
      if (off + c.start > t + look) break;
      if (c.phase === 'main' && !calibrated) {
        log({ at: t, type: 'calib', from: off + CONFIG.calibSkipSec });
        calibrated = true;
      }
      log({ at: t, type: 'cycle', cycle: { id: id++, start: off + c.start, exhaleStart: off + c.exhaleStart, lengthSec: c.lengthSec, tempoChange: c.tempoChange, scored: c.phase === 'main', phase: c.phase } });
      next++;
    }
    if (opts.pauseAt !== undefined && !paused && t >= opts.pauseAt) {
      log({ at: t, type: 'pause', reason: 'тест' });
      log({ at: t, type: 'resume' });
      paused = true;
    }
  }
  log({ at: core.lastT, type: 'stop' });
  return { core, events, wav, sr, hop, beeps, prompts };
}

describe('режим повтора даёт тот же итог', () => {
  for (const [name, opts] of Object.entries({
    'ровно с эталоном': {},
    'с опозданиями': { lateAt: [8, 11, 14] },
    'с паузой': { pauseAt: 110 },
    'с тишиной в конце': { silentFrom: 14 },
    'со срезом ВЧ': { lpHz: 4000, lateAt: [8, 11] },
    'с подстройкой, шумом и паузой': { lpHz: 4000, adapt: true, noiseFrom: 100, noiseAmp: 0.002, pauseAt: 130 },
    'со срезом ВЧ и паузой': { lpHz: 4000, pauseAt: 110 },
  } as Record<string, Parameters<typeof simulate>[1]>)) {
    it(name, () => {
      const live = simulate(77, opts);
      const sc = live.core.scorer;
      const j = { hop: live.hop, hpHz: CONFIG.detectorHpHz, sections: CONFIG.hpSections, events: live.events, toleranceSec: sc.toleranceSec, lagSec: sc.lagSec, ...(opts.adapt ? { noiseAdapt: true, exhaleAdapt: true, ...extra } : {}), ...(opts.lpHz ? { lpHz: opts.lpHz } : {}) }; // без lpHz — как старый журнал
      const rep = replay(j, live.wav, live.sr);
      const res = (c: SessionCore) => c.scorer.cycles.map((x) => c.scorer.results.get(x.id));
      expect(rep.thresholdDb).toBe(live.core.thresholdDb);
      expect(rep.detections).toEqual(live.core.detections);
      expect(res(rep)).toEqual(res(live.core));
      expect(live.core.thresholdDb).not.toBeNull();
    });
  }

  it('ровное дыхание — почти всё в ритме; опоздания на 2 с — сбои с сигналом', () => {
    const ok = summarize(simulate(77, {}).core.scorer.scoredResults());
    expect(ok.fails).toBe(0);
    expect(ok.notHeard).toBe(0);
    const late = simulate(77, { lateAt: [8, 11, 14] });
    const s = summarize(late.core.scorer.scoredResults());
    expect(s.late).toBe(3);
    expect(late.beeps).toHaveLength(3);
  });

  it('перестал дышать: ложных выдохов нет, подсказка — «не слышу», а не «шумно»', () => {
    const s = simulate(77, { silentFrom: 14 });
    const last = s.core.scorer.cycles[13];
    expect(s.core.detections.filter((d) => d.start > last.start + last.lengthSec)).toHaveLength(0);
    expect(s.prompts.length).toBeGreaterThan(0);
    expect(s.prompts).not.toContain(true);
  });

  it('фон стал громче порога: подсказка — «шумно»', () => {
    const s = simulate(77, { noiseFrom: 100 });
    expect(s.prompts.length).toBeGreaterThan(0);
    expect(s.prompts).not.toContain(false);
  });

  describe('порог следует за шумом', () => {
    // шум втрое-вчетверо громче прежнего фона, но тише выдоха (0,01)
    const noisy = { noiseFrom: 90, noiseAmp: 0.0035 };
    it('шум вырос, но выдох громче: с подстройкой слышно, без неё — нет', () => {
      const off = summarize(simulate(77, noisy).core.scorer.scoredResults());
      const on = simulate(77, { ...noisy, adapt: true });
      const rs = on.core.scorer.scoredResults();
      const s = summarize(rs);
      expect(off.notHeard).toBeGreaterThan(3);
      expect(s.notHeard).toBeLessThanOrEqual(2);
      // допуск сам сужается почти до нуля и даёт сбои на сотых долях — здесь важно, что выдох распознан вовремя
      expect(rs.filter((r) => r.deviation !== null && Math.abs(r.deviation) > CONFIG.toleranceSteps[0]).length).toBeLessThanOrEqual(1);
      expect(on.core.thresholdDb!).toBeGreaterThan(on.core.calibs[0].calib.thresholdDb);
    });
    it('шум громче выдоха: по-прежнему «шумно»', () => {
      const s = simulate(77, { noiseFrom: 100, adapt: true });
      expect(s.prompts.length).toBeGreaterThan(0);
      expect(s.prompts).not.toContain(false);
    });
    it('после разогрева выдохи стали громче — порог поднимается за ними', () => {
      const q = { quietWarmup: 0.002 };
      const off = simulate(77, q).core, on = simulate(77, { ...q, adapt: true }).core;
      expect(off.thresholdDb).toBe(off.calibs[0].calib.thresholdDb);
      expect(on.thresholdDb! - on.calibs[0].calib.thresholdDb).toBeGreaterThan(3);
      expect(summarize(on.scorer.scoredResults()).notHeard).toBe(0);
    });
    it('человек перестал дышать: порог почти не меняется и ложных выдохов не даёт', () => {
      const s = simulate(77, { silentFrom: 14, adapt: true });
      expect(Math.abs(s.core.thresholdDb! - s.core.calibs[0].calib.thresholdDb)).toBeLessThan(1);
      expect(s.prompts).not.toContain(true);
    });
  });

  it('проверка «слышно ли» на разогреве: дыхание — да, тишина — нет', () => {
    const at = 0.4 + 2 * CONFIG.warmupCycleSec + 0.6;
    const yes = simulate(77, {}).core.heardCheck(0.4 + CONFIG.calibSkipSec, at);
    expect(yes.ok).toBe(true);
    const no = simulate(77, { silentFrom: 0 }).core.heardCheck(0.4 + CONFIG.calibSkipSec, at);
    expect(no.ok).toBe(false);
  });
});
