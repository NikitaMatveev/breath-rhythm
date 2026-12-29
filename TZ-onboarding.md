# ТЗ: экраны после «Get started»

Статус на 29.12.2026: итоговая схема на утверждении, в коде ещё не сделано. Стиль — как у лендинга, тексты на английском. Основа — то, что уже работает в `src/app.ts`.

## 1. Выбор микрофона: что исправить в программе

Правило: **в приоритете встроенный микрофон устройства**.

1. **Есть только микрофон беспроводных наушников — не использовать его молча.** Сейчас `deviceMicInstead` (`src/devices.ts`) возвращает `null`,
   и занятие идёт с ним. Нужно: предложить другой микрофон, а если его нет — перейти на телефон или ноутбук.
2. **Стационарный компьютер, беспроводные наушники и отдельный микрофон (USB, камера) — не оставаться на микрофоне наушников.** Сейчас программа на отдельный не переключается.
3. **Подключены проводные наушники, а браузер включил встроенный микрофон — оставить встроенный.** Так и работает, менять не нужно.
4. **Браузер сам включил микрофон проводных наушников, а встроенный есть — переходить на встроенный** (решено 29.12.2026). Сейчас остаётся микрофон наушников.
   USB-микрофон, включённый браузером, при этом тоже уступает встроенному; сменить можно на экране перед началом.
5. **Узнавать больше встроенных микрофонов по названию**, чтобы реже спрашивать человека. Не узнали — сразу даём выбрать (раздел 2).

   | Устройство | Названия | Сейчас |
   |---|---|---|
   | iPhone, iPad | iPhone / iPad Microphone | узнаём |
   | Mac | MacBook … Microphone, iMac Microphone, Built-in Microphone | узнаём |
   | Windows | Microphone Array (…), Internal Microphone (…) | узнаём |
   | Windows | Digital Microphone (…) | добавить |
   | Android, Chrome | Speakerphone (берём его), Headset earpiece — сам телефон | добавить; «Headset earpiece» сейчас ошибочно считается гарнитурой |
   | Android, Chrome | Wired headset, Bluetooth headset, USB audio — не встроенные | учесть |
   | Windows | Microphone (Realtek …) — и встроенный, и разъём для гарнитуры | не угадываем, спрашиваем |

   Android — по [исходному коду Chrome](https://chromium.googlesource.com/chromium/src/media/+/refs/heads/main/base/android/java/src/org/chromium/media/CommunicationDeviceSelector.java) (29.12.2026):
   других названий на телефонах нет, они одинаковы на всех моделях и не переводятся. По умолчанию при Bluetooth-наушниках Chrome берёт микрофон наушников, поэтому «Speakerphone» выбираем сами.

   **Проверить на живом Android с беспроводными наушниками:** остаётся ли звук в наушниках, когда выбран «Speakerphone». Chrome на телефоне переключает микрофон и звук парой;
   касается ли это нашего звука (обработка микрофона у нас выключена), из кода не ясно. Если звук уходит в динамик, на Android беспроводные наушники со встроенным микрофоном не работают.

## 2. Подготовка

Схема от 29.12.2026, последняя версия:

1. «Allow microphone access. Whoo needs your mic to listen to your breath rhythm» [Allow microphone]. Встроенный микрофон узнали — сразу шаг 5.
2. Доступ не дан: «Microphone access is off. Turn it on for this site in your browser settings, then try again» [Try again].
3. Телефон, встроенный микрофон не узнали: «Which one is your phone's microphone?» [список].
4. Компьютер, встроенный микрофон не узнали: «Can you use one of these microphones?» — Device mic (built into your computer), External mic (plugged into your device),
   Wired headphones (mic on the cable), No.
   - Первые три: «Please select your {device mic / external mic / wired headphones}» [список] [Back], затем шаг 5. Узнанных беспроводных микрофонов в списке нет.
     Если в списке один микрофон, экран пропускаем и берём его.
   - No: «Please switch to a phone or laptop to continue». Кнопок нет.
5. «Put on your headphones to begin» — длительность 1–20 минут, «Set your volume low for now. You can adjust it once we begin», мелко микрофон и наушники
   (наушники — только если браузер даёт выбрать) [Begin practice]. Когда подключились наушники, списки обновляются, а микрофон остаётся выбранным.

«Try again» на шаге 2: доступа всё ещё нет — остаёмся на том же экране.

После удачного «Try again» — та же проверка микрофона, что и после первого разрешения (шаги 3–5).
Варианты шага 4 — четыре кнопки, а не выпадающий список.
Список после шага 4 пуст — «I can't see it yet. Plug it in and it will show up here» [Back], список обновляется сам.

## 3. Разогрев

1. «Follow my breathing rhythm. Adjust the volume until it's comfortable» — первые 2 дыхания. Громкость сразу такая, как задал человек, занижать не нужно.
2. «Exhale through pursed lips so I can hear your breath» — полоска громкости с целью.
   - Не слышно: «Can't hear your breath». Микрофон на проводе — «Bring the mic closer to your mouth—try sliding the cord adjuster up», другой — «Move closer to the mic».
     Ниже, мелко, как дополнительная подсказка — «Change mic».
   - Шумно: «It's a bit too noisy here. Try moving to a quieter spot or reducing background noise». Стихло — продолжаем сами, отдельной проверки тишины нет.
3. «You're doing great!»
4. «If you lose my rhythm, I'll play this sound» — сигнал дважды, пауза 2 с.
5. «Now close your eyes and follow my breath» — ещё 3–6 выдохов эталона (число случайное), в это время уточняется порог. Потом тренировка начинается без объявления.

## 4. Тренировка и конец

- Надпись та же, что в конце разогрева, и кнопка «Stop».
- Звука в конце нет: дыхание Whoo прекращается, этого достаточно.
- «Session complete. How do you feel?», кнопка «Repeat» ведёт на экран перед началом.
- Предупреждения о головокружении нет.
- Телефоны поддерживаются: надпись «Телефоны не поддерживаются» убрать. Android ещё не проверен.

Сбои во время тренировки:

- Не слышно 2 выдоха подряд или стало шумно — 3 сигнала и подсказка, как на разогреве. Исправилось — подсказка исчезает.
- Не исправилось за ~12 с — «Paused» с причиной: «I still can't hear your breath» / «It's still too noisy here».
- Отключились наушники или ушли со страницы — сразу «Paused»: «Your headphones disconnected» / «You left this page».
- На «Paused» одна кнопка — «Repeat», она ведёт на экран перед началом, как и после «Session complete».

Проверки «Whoo слышит сам себя» нет.
