const HEADSET_RE = /earpods|headset|гарнитур|headphone|наушник|usb|lightning|external|внешн|wired|hands-free|jack|разъ[её]м/i;
const BUILTIN_RE = /macbook|built-in|встроен|internal|webcam|камер|facetime|iphone|airpods|bluetooth/i;

/** Похоже ли название микрофона на проводную гарнитуру. На Mac гарнитура в разъёме 3,5 мм — «External Microphone (Built-in)». */
export function looksLikeHeadset(label: string) {
  return /external|внешн/i.test(label) || (HEADSET_RE.test(label) && !BUILTIN_RE.test(label));
}

export function micErrorText(e: unknown) {
  const err = e as DOMException;
  if (err.name === 'NotAllowedError')
    return 'Доступ к микрофону запрещён. Микрофон нужен, чтобы слышать ваш выдох; звук никуда не отправляется. Разрешите доступ: значок замка слева от адреса → «Микрофон» → «Разрешить», затем обновите страницу.';
  if (err.name === 'NotFoundError') return 'Микрофон не найден. Подключите проводные наушники с микрофоном.';
  return `Не удалось открыть микрофон: ${err.name} ${err.message}`;
}
