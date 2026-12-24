import { describe, expect, it } from 'vitest';
import { activeMicIndex, micProcessed, phoneMicInstead } from '../src/devices';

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
