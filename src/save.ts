/**
 * Сохранить файл. На iPhone — через «Поделиться»: обычное скачивание там открывает временный адрес blob:,
 * ссылка на который работает только в этом же Safari.
 */
export async function saveFile(blob: Blob, name: string) {
  if (/iPhone|iPad/.test(navigator.userAgent) && navigator.canShare) {
    const file = new File([blob], name, { type: blob.type });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return;
      } catch (e) {
        if ((e as DOMException).name === 'AbortError') return; // человек закрыл окно
      }
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
