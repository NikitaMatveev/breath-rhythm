import { describe, expect, it } from 'vitest';
import { activeMicIndex, goneDevices, micProcessed, deviceMicInstead } from '../src/devices';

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
  it('iPhone: вместо беспроводных наушников — микрофон телефона, проводные не трогаем', () => {
    expect(deviceMicInstead(mics, 'realme Buds T200')?.deviceId).toBe('a');
    expect(deviceMicInstead(mics, 'iPhone Microphone')).toBeNull();
    expect(deviceMicInstead(mics, 'EarPods')).toBeNull();
  });
});

describe('компьютер: вместо беспроводных наушников — встроенный микрофон', () => {
  const mac = [
    { deviceId: 'default', label: 'Default - AirPods Pro (Bluetooth)' },
    { deviceId: 'i', label: 'iPhone Microphone' },
    { deviceId: 'a', label: 'AirPods Pro (Bluetooth)' },
    { deviceId: 'e', label: 'External Microphone (Built-in)' },
    { deviceId: 'm', label: 'MacBook Air Microphone (Built-in)' },
  ];
  it('Mac и Windows', () => {
    expect(deviceMicInstead(mac, 'Default - AirPods Pro (Bluetooth)')?.deviceId).toBe('m');
    expect(deviceMicInstead(mac, 'realme Buds T200')?.deviceId).toBe('m');
    expect(deviceMicInstead(mac, 'iPhone Microphone')?.deviceId).toBe('m');
    expect(deviceMicInstead(mac, 'ZoomAudioDevice (Virtual)')?.deviceId).toBe('m');
    const win = [
      { deviceId: 'communications', label: 'Communications - Microphone Array (Intel® Smart Sound)' },
      { deviceId: 'w', label: 'Microphone Array (Intel® Smart Sound)' },
    ];
    expect(deviceMicInstead(win, 'Headset (T200 Hands-Free AG Audio) (Bluetooth)')?.deviceId).toBe('w');
  });
  it('проводные, настольный и сам встроенный не трогаем; встроенного нет — тоже', () => {
    for (const l of ['External Microphone (Built-in)', 'EarPods', 'Yeti Stereo Microphone (046d:0ab7)', 'MacBook Air Microphone (Built-in)'])
      expect(deviceMicInstead(mac, l)).toBeNull();
    expect(deviceMicInstead([{ deviceId: 'a', label: 'AirPods Pro (Bluetooth)' }], 'AirPods Pro (Bluetooth)')).toBeNull();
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
