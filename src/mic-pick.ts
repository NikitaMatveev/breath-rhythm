import { isBuiltinMic, looksLikeHeadset, type AudioDevice } from './devices';

// Выбор микрофона для /practice/: в приоритете встроенный. На index.html — прежнее правило, deviceMicInstead в devices.ts.

export type Mic = Pick<MediaDeviceInfo, 'deviceId' | 'label'>;
export type Platform = 'ios' | 'android' | 'computer';
/** Ответ на «Can you use one of these microphones?» */
export type MicKind = 'device' | 'external' | 'wired';

/** iPad в Safari представляется как Mac, но у Mac нет сенсорного экрана. */
export function platformOf(n: { userAgent: string; maxTouchPoints: number }): Platform {
  if (/Android/.test(n.userAgent)) return 'android';
  if (/iPhone|iPad|iPod/.test(n.userAgent) || (/Macintosh/.test(n.userAgent) && n.maxTouchPoints > 1)) return 'ios';
  return 'computer';
}

const APPLE_PHONE_RE = /iphone|ipad/i;
const VIRTUAL_RE = /virtual|виртуал|zoomaudio|teams|blackhole|soundflower|loopback|vb-audio|voicemeeter|krisp|stereo mix|стерео микшер/i;
const USB_ID_RE = /\([0-9a-f]{4}:[0-9a-f]{4}\)/i;

export const isWireless = (label: string) => /bluetooth|airpods|buds|hands-free/i.test(label);
export const isVirtual = (label: string) => VIRTUAL_RE.test(label);

/** Микрофон на проводе наушников: ему нужна другая подсказка. «Headset earpiece» на Android — это сам телефон. */
export const isWiredHeadset = (label: string) => looksLikeHeadset(label) && !/earpiece|usb/i.test(label) && !USB_ID_RE.test(label);

/** Настоящие микрофоны: «default» и «communications» — повторы. Беспроводных нет: они ловят эталон и портят звук. */
export const listedMics = (mics: Mic[]) =>
  mics.filter((m) => m.deviceId !== 'default' && m.deviceId !== 'communications' && !isWireless(m.label));

/** Из чего выбирать, когда встроенный не узнали: без виртуальных и без iPhone рядом с компьютером. */
export const candidateMics = (mics: Mic[], p: Platform) =>
  listedMics(mics).filter((m) => !isVirtual(m.label) && !(p === 'computer' && APPLE_PHONE_RE.test(m.label)));

/** Встроенный микрофон устройства или null — не узнали. */
export function ownMic(mics: Mic[], p: Platform): Mic | null {
  const real = candidateMics(mics, p);
  const find = (ok: (label: string) => boolean) => real.find((m) => ok(m.label)) ?? null;
  if (p === 'ios') return find((l) => APPLE_PHONE_RE.test(l));
  // названия — из CommunicationDeviceSelector.java в исходном коде Chrome
  if (p === 'android') return find((l) => /^speakerphone$/i.test(l)) ?? find((l) => /^headset earpiece$/i.test(l));
  return find((l) => (isBuiltinMic(l) || /digital microphone/i.test(l)) && !/usb/i.test(l) && !USB_ID_RE.test(l));
}

export type MicStep = { to: 'ready'; mic: Mic } | { to: 'phonePick' | 'ask' | 'pick' | 'plug' | 'noMic' };

/** Куда идти после разрешения; kind — что человек ответил на компьютере (null — ещё не спрашивали). */
export function micStep(mics: Mic[], p: Platform, kind: MicKind | null = null): MicStep {
  const list = candidateMics(mics, p);
  if (kind) {
    if (list.length === 1) return { to: 'ready', mic: list[0] };
    // встроенный микрофон не подключить: «Plug it in» здесь не поможет
    return { to: list.length ? 'pick' : kind === 'device' ? 'noMic' : 'plug' };
  }
  const own = ownMic(mics, p);
  if (own) return { to: 'ready', mic: own };
  if (p === 'computer') return { to: 'ask' };
  return { to: list.length ? 'phonePick' : 'noMic' };
}

/**
 * Что значит пропажа устройств для занятия; null — ничего, продолжаем.
 * sink — вывод, который человек выбрал сам ('' — системный). after — список после пропажи.
 */
export function lostDevice(gone: AudioDevice[], after: AudioDevice[], o: { platform: Platform; micId: string; micWired: boolean; sink: string }): 'headphones' | 'mic' | null {
  // Chrome показывает системный вывод строкой «default»; другим браузерам верим по любой пропаже
  const hasDefault = [...gone, ...after].some((d) => d.kind === 'audiooutput' && d.deviceId === 'default');
  let mic = false;
  for (const d of gone) {
    if (d.kind === 'audiooutput') {
      if (o.sink ? d.deviceId === o.sink : !hasDefault || d.deviceId === 'default') return 'headphones';
    } else if (d.deviceId === o.micId) {
      if (o.micWired) return 'headphones';
      mic = true;
    } else if (isWireless(d.label) || isWiredHeadset(d.label)) return 'headphones';
    else if (isVirtual(d.label) || (o.platform === 'computer' && APPLE_PHONE_RE.test(d.label))) continue;
    // без строки «default» пропажу наушников видно только по их микрофону, а названо оно может быть как угодно
    else if (o.platform !== 'computer' || !hasDefault) return 'headphones';
  }
  return mic ? 'mic' : null;
}
