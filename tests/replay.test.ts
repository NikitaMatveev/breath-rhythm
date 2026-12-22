import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/config';
import { LevelMeter, quantize16 } from '../src/dsp';
import { planSession } from '../src/sequence';
import { SessionCore, replay, type CoreEvent } from '../src/session-core';
import { summarize } from '../src/scoring';

/** Имитация живой сессии: worklet (квантование + уровень) и события с меткой времени последнего шага. */
function simulate(seed: number, opts: { swallowAt?: number[]; ignoreEarly?: boolean; lateAt?: number[]; pauseAt?: number; silentFrom?: number }) {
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
    for (let i = Math.floor(on * sr); i < Math.min(x.length, (on + len) * sr); i++) x[i] += 0.01 * rnd();
  });

  // сглатывание: громкий звук 0,6 с за 1,5 с до выдоха
  for (const k of opts.swallowAt ?? []) {
    const on = off + plan[k].exhaleStart - 1.5;
    for (let i = Math.floor(on * sr); i < (on + 0.6) * sr; i++) x[i] += 0.01 * rnd();
  }

  const core = new SessionCore(hop, sr, { ignoreEarly: opts.ignoreEarly });
  const events: CoreEvent[] = [];
  const log = (e: CoreEvent) => {
    events.push(e);
    return core.apply(e);
  };
  const beeps: number[] = [];
  core.scorer.onResult = (res) => {
    if (res.scored && res.outcome !== 'ok' && res.outcome !== 'missed') beeps.push(res.decidedAt);
  };
  // планировщик: цикл «добавляется», когда время доходит до его начала минус упреждение
  let next = 0, id = 0, calibrated = false, paused = false;
  const m = new LevelMeter(sr, CONFIG.meterHopSec, CONFIG.detectorHpHz, CONFIG.hpSections);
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
  return { core, events, wav, sr, hop, beeps };
}

describe('режим повтора даёт тот же итог', () => {
  for (const [name, opts] of Object.entries({
    'ровно с эталоном': {},
    'с опозданиями': { lateAt: [8, 11, 14] },
    'с паузой': { pauseAt: 110 },
    'с тишиной в конце': { silentFrom: 14 },
    'со сглатыванием': { swallowAt: [10, 13] },
    'старый журнал, «поспешил» — сбой': { swallowAt: [10, 13], ignoreEarly: false },
  })) {
    it(name, () => {
      const live = simulate(77, opts);
      const sc = live.core.scorer;
      const j = { hop: live.hop, hpHz: CONFIG.detectorHpHz, sections: CONFIG.hpSections, events: live.events, toleranceSec: sc.toleranceSec, lagSec: sc.lagSec, ...(sc.ignoreEarly ? { ignoreEarly: true } : {}) };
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

  it('сглатывание перед выдохом — не сбой и без сигнала', () => {
    const now = simulate(77, { swallowAt: [10, 13] });
    expect(summarize(now.core.scorer.scoredResults())).toMatchObject({ fails: 0, notHeard: 0 });
    expect(now.beeps).toHaveLength(0);
    const before = simulate(77, { swallowAt: [10, 13], ignoreEarly: false });
    expect(summarize(before.core.scorer.scoredResults()).early).toBe(2);
  });

  it('проверка «слышно ли» на разогреве: дыхание — да, тишина — нет', () => {
    const at = 0.4 + 2 * CONFIG.warmupCycleSec + 0.6;
    const yes = simulate(77, {}).core.heardCheck(0.4 + CONFIG.calibSkipSec, at);
    expect(yes.ok).toBe(true);
    const no = simulate(77, { silentFrom: 0 }).core.heardCheck(0.4 + CONFIG.calibSkipSec, at);
    expect(no.ok).toBe(false);
  });
});
