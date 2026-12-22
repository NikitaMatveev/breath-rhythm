import { describe, expect, it } from 'vitest';
import { micProcessed } from '../src/devices';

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
