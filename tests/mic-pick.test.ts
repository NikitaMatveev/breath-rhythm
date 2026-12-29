import { describe, expect, it } from 'vitest';
import { candidateMics, isWiredHeadset, listedMics, lostDevice, micStep, ownMic, platformOf } from '../src/mic-pick';

const m = (...labels: string[]) => labels.map((label) => ({ deviceId: label, label }));
const labels = (l: { label: string }[]) => l.map((x) => x.label);

describe('встроенный микрофон по названию', () => {
  it.each([
    ['ios', 'iPhone Microphone'],
    ['ios', 'iPad Microphone'],
    ['ios', 'Микрофон iPhone'],
    ['computer', 'MacBook Air Microphone (Built-in)'],
    ['computer', 'iMac Microphone'],
    ['computer', 'Built-in Microphone'],
    ['computer', 'Microphone Array (Realtek(R) Audio)'],
    ['computer', 'Internal Microphone (Conexant)'],
    ['computer', 'Digital Microphone (Realtek)'],
    ['android', 'Speakerphone'],
    ['android', 'Headset earpiece'],
  ] as const)('%s: %s', (p, label) => {
    expect(ownMic(m('EarPods', 'AirPods Pro (Bluetooth)', label), p)?.label).toBe(label);
  });
  it('Android: Speakerphone важнее Headset earpiece; гарнитуры — не встроенные', () => {
    expect(ownMic(m('Headset earpiece', 'Speakerphone'), 'android')?.label).toBe('Speakerphone');
    expect(ownMic(m('Wired headset', 'Bluetooth headset', 'USB audio'), 'android')).toBeNull();
  });
  it('не угадываем: iPhone рядом с Mac, Realtek, гарнитура в разъёме, виртуальный, настольный USB', () => {
    expect(ownMic(m('iPhone Microphone', 'Microphone (Realtek(R) Audio)', 'External Microphone (Built-in)', 'ZoomAudioDevice (Virtual)', 'Digital Microphone (046d:0ab7)'), 'computer')).toBeNull();
  });
});

describe('куда идти после разрешения', () => {
  it('встроенный важнее проводных и USB, даже если браузер включил их', () => {
    const mics = m('EarPods', 'Yeti Stereo Microphone (046d:0ab7)', 'MacBook Air Microphone (Built-in)');
    expect(micStep(mics, 'computer')).toEqual({ to: 'ready', mic: mics[2] });
  });
  it('не узнали: телефон — список, компьютер — вопрос', () => {
    expect(micStep(m('Wired headset', 'Bluetooth headset'), 'android').to).toBe('phonePick');
    expect(micStep(m('Microphone (Realtek)'), 'computer').to).toBe('ask');
  });
  it('единственный беспроводной не включаем ни при каком ответе', () => {
    const only = m('AirPods Pro (Bluetooth)');
    expect(micStep(only, 'ios').to).toBe('noMic');
    expect(micStep(only, 'computer').to).toBe('ask');
    expect(micStep(only, 'computer', 'external').to).toBe('plug');
    expect(micStep(only, 'computer', 'wired').to).toBe('plug');
    expect(micStep(only, 'computer', 'device').to).toBe('noMic');
  });
  it('после ответа: один — берём, несколько — список; виртуальный и iPhone рядом не предлагаем', () => {
    const one = m('iPhone Microphone', 'Microsoft Teams Audio', 'Microphone (Realtek)');
    expect(micStep(one, 'computer', 'wired')).toEqual({ to: 'ready', mic: one[2] });
    expect(micStep(one.slice(0, 2), 'computer', 'external').to).toBe('plug');
    expect(micStep(m('Microphone (Realtek)', 'EarPods'), 'computer', 'wired').to).toBe('pick');
  });
  it('телефон: проводные наушники с микрофоном в списке есть', () => {
    expect(labels(candidateMics(m('Wired headset', 'USB audio', 'Bluetooth headset'), 'android'))).toEqual(['Wired headset', 'USB audio']);
  });
  it('список «Mic»: без повторов и беспроводных', () => {
    expect(labels(listedMics([{ deviceId: 'default', label: 'Default - A' }, { deviceId: 'communications', label: 'A' }, ...m('A', 'realme Buds T200')]))).toEqual(['A']);
  });
});

it('iPad в Safari представляется как Mac', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605';
  expect(platformOf({ userAgent: mac, maxTouchPoints: 5 })).toBe('ios');
  expect(platformOf({ userAgent: mac, maxTouchPoints: 0 })).toBe('computer');
  expect(platformOf({ userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/140 Mobile', maxTouchPoints: 5 })).toBe('android');
});

it('микрофон на проводе', () => {
  for (const l of ['EarPods', 'Wired headset', 'External Microphone (Built-in)']) expect(isWiredHeadset(l), l).toBe(true);
  for (const l of ['Headset earpiece', 'Speakerphone', 'USB audio', 'Yeti (046d:0ab7)', 'AirPods Pro (Bluetooth)']) expect(isWiredHeadset(l), l).toBe(false);
});

describe('что пропало во время занятия', () => {
  const mic = (label: string) => ({ kind: 'audioinput' as const, deviceId: label, label });
  const out = (deviceId: string, label = deviceId) => ({ kind: 'audiooutput' as const, deviceId, label });
  const o = { platform: 'computer' as const, micId: 'mac', micWired: false, sink: '' };
  const def = out('default', 'Динамики');
  it('системный вывод сменился или пропали наушники с микрофоном', () => {
    expect(lostDevice([out('default', 'EarPods')], [def], o)).toBe('headphones');
    expect(lostDevice([mic('AirPods Pro (Bluetooth)')], [def], o)).toBe('headphones');
    expect(lostDevice([mic('WH-1000XM4')], [], { ...o, platform: 'ios' })).toBe('headphones');
    expect(lostDevice([mic('WH-1000XM4')], [], o)).toBe('headphones');
  });
  it('пропал рабочий микрофон; на проводе — значит, наушники', () => {
    expect(lostDevice([mic('mac')], [def], o)).toBe('mic');
    expect(lostDevice([mic('mac')], [def], { ...o, micWired: true })).toBe('headphones');
  });
  it('постороннее не мешает', () => {
    expect(lostDevice([], [def], o)).toBeNull();
    expect(lostDevice([mic('iPhone Microphone'), mic('ZoomAudioDevice (Virtual)'), mic('Yeti (046d:0ab7)'), out('hdmi')], [def], o)).toBeNull();
  });
  it('вывод выбран вручную: важен только он', () => {
    expect(lostDevice([out('default', 'EarPods')], [def], { ...o, sink: 'bt' })).toBeNull();
    expect(lostDevice([out('bt')], [def], { ...o, sink: 'bt' })).toBe('headphones');
  });
});
