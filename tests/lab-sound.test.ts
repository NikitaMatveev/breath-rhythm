import { describe, expect, it } from 'vitest';
import { KEYS, PRESETS, RANGES, decode, encode } from '../src/lab-sound';

describe('код звука из лаборатории', () => {
  it('туда и обратно без потерь, в том числе из целой ссылки', () => {
    for (const { p } of Object.values(PRESETS)) {
      expect(decode(encode(p))).toEqual(p);
      expect(decode(`https://example.com/sounds.html#${encode(p)}`)).toEqual(p);
    }
  });
  it('готовые звуки — в пределах ползунков', () => {
    for (const { p } of Object.values(PRESETS))
      for (const k of KEYS) {
        expect(p[k]).toBeGreaterThanOrEqual(RANGES[k][0]);
        expect(p[k]).toBeLessThanOrEqual(RANGES[k][1]);
      }
  });
  it('ссылка до появления «Шёпота» открывается, шёпота в ней нет', () => {
    expect(decode('1500_900_0.6_0.3_1000_650_0.6_0.2_350_0.35_0_0.7')).toMatchObject({ inFrom: 1500, attack: 0.7, bands: 0 });
  });
  it('чужой текст — не код; числа за пределами прижимаются к краям', () => {
    for (const bad of ['', '#', 'abc', '1_2_3', encode(PRESETS.tide.p) + '_', encode(PRESETS.tide.p).replace(/^\d+/, 'x')]) expect(decode(bad)).toBeNull();
    expect(decode(KEYS.map(() => '99999').join('_'))!.inQ).toBe(RANGES.inQ[1]);
  });
});
