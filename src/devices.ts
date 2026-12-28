const HEADSET_RE = /earpods|headset|гарнитур|headphone|наушник|usb|lightning|external|внешн|wired|hands-free|jack|разъ[её]м/i;
const BUILTIN_RE = /macbook|built-in|встроен|internal|webcam|камер|facetime|iphone|airpods|bluetooth/i;

/** Беспроводные наушники. Chrome сам дописывает «(Bluetooth)» к названию устройства */
const WIRELESS_RE = /bluetooth|airpods|buds|hands-free/i;
/** Chrome дописывает USB-устройствам номер: «Yeti Stereo Microphone (046d:0ab7)» */
const USB_RE = /\([0-9a-f]{4}:[0-9a-f]{4}\)/i;
/** Микрофон, встроенный в компьютер. «External Microphone (Built-in)» — это гарнитура в разъёме 3,5 мм, не он */
const COMPUTER_MIC_RE = /macbook|imac|built-in|встроен|internal|microphone array|(массив|набор) микрофонов/i;

export const isBuiltinMic = (label: string) => COMPUTER_MIC_RE.test(label) && !/external|внешн/i.test(label) && !WIRELESS_RE.test(label);

/** Похоже ли название микрофона на проводную гарнитуру. На Mac гарнитура в разъёме 3,5 мм — «External Microphone (Built-in)». */
export function looksLikeHeadset(label: string) {
  return /external|внешн/i.test(label) || (HEADSET_RE.test(label) && !BUILTIN_RE.test(label) && !WIRELESS_RE.test(label));
}

/**
 * Браузер обрабатывает звук микрофона? undefined — нет данных, не предупреждаем.
 * echoCancellation по спецификации бывает и строкой ("all", "remote-only") — это тоже «включено».
 */
export function micProcessed(s: { noiseSuppression?: unknown; echoCancellation?: unknown; autoGainControl?: unknown }) {
  return [s.noiseSuppression, s.echoCancellation, s.autoGainControl].some(Boolean);
}

export function micErrorText(e: unknown) {
  const err = e as DOMException;
  if (err.name === 'NotAllowedError')
    return 'Доступ к микрофону запрещён. Микрофон нужен, чтобы слышать ваш выдох; звук никуда не отправляется. Разрешите доступ: значок замка слева от адреса → «Микрофон» → «Разрешить», затем обновите страницу.';
  if (err.name === 'NotFoundError') return 'Микрофон не найден. Подключите проводные наушники с микрофоном.';
  return `Не удалось открыть микрофон: ${err.name} ${err.message}`;
}

type Mic = Pick<MediaDeviceInfo, 'deviceId' | 'label'>;

/**
 * Какой микрофон из списка работает на самом деле; −1 — в списке его нет.
 * Верим названию трека: Safari на iPhone может включить микрофон наушников, а deviceId не совпасть ни с одним в списке.
 */
export function activeMicIndex(mics: Mic[], label: string, deviceId?: string) {
  const byId = mics.findIndex((m) => m.deviceId === deviceId);
  if (byId >= 0 && (!label || !mics[byId].label || mics[byId].label === label)) return byId;
  const byLabel = label ? mics.findIndex((m) => m.label === label) : -1;
  return byLabel >= 0 || label ? byLabel : byId;
}

/** Список микрофонов, в котором выбран тот, что работает. Если его в списке нет — добавляем строкой, а не показываем чужой. */
export function fillMicSelect(sel: HTMLSelectElement, mics: Mic[], track: MediaStreamTrack) {
  const id = track.getSettings().deviceId;
  const at = activeMicIndex(mics, track.label, id);
  sel.innerHTML = '';
  mics.forEach((m, i) => sel.add(new Option(m.label || 'Микрофон без названия', m.deviceId, false, i === at)));
  if (at < 0) sel.add(new Option(track.label || 'Микрофон без названия', id ?? '', false, true), 0);
}

/**
 * Микрофон самого устройства, если браузер включил микрофон беспроводных наушников: у них он рядом с динамиком и ловит эталон,
 * а звук в наушниках, пока он включён, становится хуже. Проводная гарнитура остаётся: её микрофон ближе ко рту.
 * На компьютере меняем и всё незнакомое (микрофон iPhone рядом, виртуальный от Zoom), кроме USB: это может быть настольный микрофон.
 */
export function deviceMicInstead(mics: Mic[], label: string): Mic | null {
  const phone = /iphone|ipad/i;
  const real = mics.filter((m) => m.deviceId !== 'default' && m.deviceId !== 'communications');
  const builtin = real.find((m) => isBuiltinMic(m.label));
  if (builtin) return isBuiltinMic(label) || looksLikeHeadset(label) || USB_RE.test(label) ? null : builtin;
  if (phone.test(label) || looksLikeHeadset(label)) return null;
  return real.find((m) => phone.test(m.label)) ?? null;
}

export type AudioDevice = Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>;

export const listAudioDevices = async (): Promise<AudioDevice[]> =>
  (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind !== 'videoinput');

/**
 * Какие устройства пропали. Порядок и новые устройства не важны: Safari переставляет список, когда меняется микрофон по умолчанию.
 * Chrome показывает вывод по умолчанию отдельной строкой «default»: сменилось её название — звук пошёл в другое место.
 */
export function goneDevices(before: AudioDevice[], after: AudioDevice[]): AudioDevice[] {
  const key = (d: AudioDevice) => `${d.kind}|${d.deviceId}|${d.kind === 'audiooutput' && d.deviceId === 'default' ? d.label : ''}`;
  const now = new Set(after.map(key));
  return before.filter((d) => !now.has(key(d)));
}

interface MicSource {
  openMic(deviceId?: string): Promise<MediaStreamTrack>;
}

const listMics = async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');

/** Как выбрали микрофон в последний раз: что есть в списке, что включил браузер и на что переключили (для отладки) */
export interface MicChoice {
  mics: string[];
  opened: string;
  used: string;
  byHand: boolean;
}
export let micChoice: MicChoice | null = null;

/** Открыть микрофон: выбранный человеком или, если не выбран, подходящий; список показывает тот, что включился. */
export async function openMicFor(src: MicSource, sel: HTMLSelectElement, deviceId?: string): Promise<MediaStreamTrack> {
  let track = await src.openMic(deviceId);
  let mics = await listMics();
  const opened = track.label;
  const own = deviceId ? null : deviceMicInstead(mics, track.label);
  if (own) {
    track = await src.openMic(own.deviceId);
    mics = await listMics();
  }
  fillMicSelect(sel, mics, track);
  micChoice = { mics: mics.map((m) => m.label), opened, used: track.label, byHand: !!deviceId };
  return track;
}
