import { describe, expect, it } from 'vitest';
import { activeMicIndex, goneDevices, micProcessed, phoneMicInstead } from '../src/devices';

describe('предупреждение об обработке звука', () => {
  it('включена любая обработка, в том числе строкой', () => {
    expect(micProcessed({ noiseSuppression: true, echoCancellation: false, autoGainControl: false })).toBe(true);
    expect(micProcessed({ echoCancellation: 'remote-only' })).toBe(true);
  });
  it('выключена или нет данных — не предупреждаем', () => {
    expect(micProcessed({ noiseSuppression: false, echoCancellation: false, autoGainControl: false })).toBe(false);
    expect(micProcessed({})).toBe(false);
  });
});

describe('какой микрофон работает', () => {
  const mics = [
    { deviceId: 'a', label: 'iPhone Microphone' },
    { deviceId: 'b', label: 'realme Buds T200' },
  ];
  it('верим названию трека, а не первой строке списка', () => {
    expect(activeMicIndex(mics, 'realme Buds T200', 'другой')).toBe(1);
    expect(activeMicIndex(mics, 'realme Buds T200', 'a')).toBe(1);
    expect(activeMicIndex(mics, 'iPhone Microphone', 'a')).toBe(0);
    expect(activeMicIndex(mics, 'Неизвестный', 'x')).toBe(-1);
  });
  it('iPhone: вместо беспроводных наушников — микрофон телефона, проводные и компьютер не трогаем', () => {
    expect(phoneMicInstead(mics, 'realme Buds T200')?.deviceId).toBe('a');
    expect(phoneMicInstead(mics, 'iPhone Microphone')).toBeNull();
    expect(phoneMicInstead(mics, 'EarPods')).toBeNull();
    expect(phoneMicInstead([{ deviceId: 'c', label: 'MacBook Air Microphone' }], 'realme Buds T200')).toBeNull();
  });
});

describe('сменились устройства', () => {
  const mic = (deviceId: string, label = deviceId) => ({ kind: 'audioinput' as const, deviceId, label });
  const out = (deviceId: string, label = deviceId) => ({ kind: 'audiooutput' as const, deviceId, label });
  it('другой порядок и новое устройство — ничего не пропало', () => {
    expect(goneDevices([mic('T200'), mic('iPhone')], [mic('iPhone'), mic('T200')])).toEqual([]);
    expect(goneDevices([mic('iPhone')], [mic('iPhone'), mic('T200')])).toEqual([]);
  });
  it('наушники отключились', () => {
    expect(goneDevices([mic('iPhone'), mic('T200')], [mic('iPhone')])).toEqual([mic('T200')]);
  });
  it('Chrome: звук по умолчанию пошёл в другое место', () => {
    expect(goneDevices([out('default', 'EarPods')], [out('default', 'Динамики')])).toHaveLength(1);
  });
});
