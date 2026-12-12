# Phase 1 — Рекогносцировка: прогрев guest-sync, PLL-темп и гибридный `clientStep`

HEAD: `7e66d92` «feat(audio,lite): add native Web Audio synth backend for Hard-Lite», дерево чистое.
Дев-сервер уже висел на :43117 — пробы гонялись против него. Код не трогали.

## 0. Базовые прогоны (baseline)

| Проба | Прогон | Вердикт | Сигнатуры |
|---|---|---|---|
| `step-trace-probe.mjs` | 1 | PASS | guest stamps s4/s8 точно; `wireStepMs=126.1` (номинал 125); `oneWayMs=101`; drift ≤0.19 |
| `step-trace-probe.mjs` | 2 | **FAIL(3)** | `C→8 \|visual−aud\| 0.21`; `D: mean stamp error 1.00`; `D: guest drift worst 0.77`; `wireStepMs=158.6`; `oneWayMs` 107→132 |
| `guest-sync-check.mjs` | 1 | PASS с флагом | `yanks=1` — скачок 0.52 шага ~2.2 с после старта (15.29→15.81); 20 pulses / 4 pongs за 9 с |

Прогон 2 воспроизвёл все три симптома брифа одновременно:

- `wireStepMs` отравлен: **158.6 мс** против истинных 125 мс (+27% ошибки темпа);
- дрейф-шлейф `guest|css − hostAud|`: `0.41, 0.65, 0.56, 0.76, 0.77, 0.66, 0.64, 0.09` — не сходится, а сидит на плато ~0.65–0.77;
- оба гостевых тапа застемпились на шаг раньше: `→4 → s3`, `→8 → s7` (`lagMs` в caps: 107→132 — медиана ещё гуляла).

Провал недетерминирован — зависит от жеребьёвки джиттера. Механика ниже объясняет все три.

## Блок A — ping/pong, oneWayMs, жизненный цикл guestClock

### Таймлайн прогрева (факты)

- `socket.ping(Date.now())` при создании вью (`src/views/controller.js` ~1364) уходит **до** join → сервер дропает (`controller:ping` требует `role==='controller'`, server.js:233-239).
- После join-ack пинг переармится на +0 и +700 мс (~1931-1932); дальше `setInterval(3200)` (~1365). Итого в первые ~1.4 с: RTT-сэмплов ≈ 2–3.
- Путь RTT честный: `controller:ping` → host (server.js:233-239, whitelist `{t0, peerId}`), host `socket.on(EVENTS.ping)` → `socket.pong(peerId, t0)` (host.js ~5312), `host:pong` → адресному гостю (server.js:241-248). Pong летит volatile (socket.js:383-386).
- Pong-хендлер (controller.js ~1356-1363): `rttSamples` медиана-5, `oneWayMs = median/2`, клэмп ≤300 мс; `socket.lagProvider = () => oneWayMs` (~1355).
- Первый `host:pulse` на `peer:join` — host зовёт `pulseNow(true)` — приходит гостю через ~1 downlink-хоп, т.е. почти всегда **раньше первого pong** (ему нужен полный RTT).

### Корень прогрев-лагa

В pulse-хендлере `target = step + lagSteps`, `lagSteps = guestOneWaySteps() = oneWayMs/stepMs` (клэмп ≤3, ~1141).
Первый pulse ставит якорь с `oneWayMs=0` → `guestClock` стартует с систематическим отставанием ≈ one-way ≈ 0.5–1.1 шага при 120 bpm. **На первый pong нет rebase** — смещение выедается обычным slew 25%/pulse (~0.24 шага за тик, сходимость ~95% за 4 пульса ≈ 2 с). Плюс jitter гоняет и саму медиану (107→132 в прогоне 2).

- `syncGuestTransport` (~1181-1189) на рестарте сбрасывает `lastWireStep=-1`; `guestClock` на stop не чистится — всё гейтится `state.transportRunning`.
- `guestClockPos()` (~1264-1267): `base + (now−at)/stepMs` — абсолютный домен шагов, та же шкала, что у хостовского `#posNow()` — шкалы совместимы, `clientStep` осуществим.
- `guestStepTimer`/`driveGuest` (~1286-1297) гоняют `applyPulseStep(guestClockPos(), …)` каждый rAF, когда `pulseVisualsNeeded()`.

## Блок B — `wireStepMs` vs `pulse.bpm` + PLL; механика `yanks=1`

### wireStepMs (controller.js ~1312-1320)

`ms = dMs/dStep` между принятыми пульсами, гейты `0.5<dStep<12`, `200<dMs<3000`; EMA k=0.5 первые 6 сэмплов, дальше 0.15.

При джиттере 120±50 мс одиночный сэмпл `ms ∈ [100,150]`; k=0.5 гоняет EMA за жеребьёвкой → наблюдали 126.1 и 158.6. При 158.6 экстраполяция отстаёт на `(158.6−125)/158.6 ≈ 21%` → за интервал 500 мс часы теряют ~0.85 шага, slew забирает четверть → плато ~0.64-0.77 — точно наблюдаемый шлейф. Плюс `guestOneWaySteps()` делит на тот же отравленный `stepMs` → занижает `lagSteps` → двойной вклад.

### `pulse.bpm` как номинал

`socket.pulse(absolute, {bpm: displayBpm()})` (host.js ~1070 живой тик, ~1066 `pulseNow`). `displayBpm` может врать транспорту:
- tap-tempo `onPreview` публикует preview-bpm, не трогая транспорт — вранье длится до третьего тапа (секунды);
- `previewSharedBpm` → `engine.previewBpm` рампит транспорт ≤~20 мс — пренебрежимо;
- `commitSharedBpm`/`hydrateSession` — согласовано.

Честный источник темпа для часов — `transport.bpm.value` в момент эмита. Рекомендация: добавить в pulse отдельное поле `rate` (см. план Phase 2; `bpm` остаётся для цифр гостя, `rate` для часов; fallback `rate ?? bpm`).

### `yanks=1` — механизм

Носитель — WAAPI translateX (`rhythm-strip.js` `applyPhase` ~983-993): фаза меняется только записью `anim.currentTime` при |implied−driven|>10 мс или retune (смена `--loop-seconds`, ~1012-1022). В drive-режиме `driveGuest` каждый rAF зовёт `applyPulseStep(guestClockPos(),…)` → `strip.tick(drivePos)` → `applyPhase` — т.е. **любой скачок guestClock >~10 мс виден как yank в следующем кадре**.

Наблюденный скачок 0.52 шага ~2.2 с: `0.25 · ~2.1` — консистентно с первым прыжком `target`, когда `oneWayMs` впервые приземлился (якорь пересчитали +lagSteps ≈ +0.9) поверх шумного `wireStepMs`. Второй кандидат — retune-запись при коррекции `--loop-seconds` (дефолт 96 bpm/16 шагов до прихода `host:state` 120/32, комментарий ~1017-1020). Оба лечатся одним: кап пер-пульсовой коррекции часов ≤~0.45 шага с размазыванием остатка — boundary-snap на reliable оставить (probe разрешает ретюны на границах).

## Блок C — путь стемпа, фильтрация полей, краевые случаи

### Гость → провод

- `sendTouch(touchPayload(point))` на down/move/up (~1971/1988/2005): `{...touch, clientTime: Date.now(), ...#lagPayload()}` — move volatile, down/up reliable (socket.js:299-304).
- `sendControl({sampleHit})`/`{sampleRelease}` (~1650-1653) и `controller-loop` (`{loop:'record'|'stop'|'clear'}` → host.js:5345-5361) — reliable; `#lagPayload()` мержится в `sendControl` (311) и в `#flushControls` (349-352) — **в каждый** контрол-пакет при `oneWayMs>0`.
- `clientTime` — Date.now гостя, кросс-машинно бесполезен; `clientStep` должен быть в степ-домене хоста.

### Сервер — фильтрация (server.js, verified)

| Событие | Реле | Новые поля |
|---|---|---|
| `controller:touch` (191-205) | `...payload` + `peerId/name/serverTime`; move→volatile | **проходят автоматически** |
| `controller:control` (207-228) | `...payload` + `peerId/name` | **проходят**, но см. квирк ниже |
| `controller:ping` (233-239) | whitelist `{t0, peerId}` | нужно дописывать |
| `host:pong` (241-248) | whitelist `{t0}` | нужно дописывать |
| `host:pulse` (250-272) | whitelist `{step, running, bpm?, reliable?}` | **новое поле `rate` надо добавить в tick-сборку** |

**Квирк (существующий):** `lagMs` не в `CONTINUOUS_CONTROL_KEYS` (control-slot.js:12-20) и не в `ROUTING_FIELDS` (23). Классификатор server.js:215 `keys.every(CONTINUOUS_CONTROL_KEYS.has)` → с появлением `lagMs` все continuous-контролы фактически летят reliable; `lagMs` также попадает в `tailSlot`. Если `clientStep` добавить так же в каждый контрол — тот же эффект. Вариант: внести `lagMs`/`clientStep`/`clientTime` в `ROUTING_FIELDS` и исключать их из volatile-классификации — тогда continuous-контролы вернут настоящий volatile-канал.

### Хост — стемп

- `handleTouch` префиксит `peerId:` → `soundTouch` (~4996): `payload={...data,…}` → `recorderFor(playerId).capture(payload, gesture)` — `clientStep` доедет в spread.
- `handleControl` (5194+): `sampleHit`→`fireSample(peerId,id,{lagMs})`→`captureHit(sample,lagMs)`; `sampleRelease`→`captureRelease(id,data.lagMs)`; `loop`→`recorder.start/stop/clear` (5345-5361).
- `PerformanceRecorder` (synth.js:1412): `#posNow()` — `transport.getTicksAtTime(engine.audibleTime())/48` — та же audible-база, абсолютный домен, не заворачивается. `#lagSteps(lagMs)` (~1617) — мс→шаги по тик-таймлайну, клэмп 600 мс. `capture` (~1927-1940): `pos=max(0, #posNow()−#lagSteps(lagMs))`, `attackAbs=floor(pos/s+0.35)*s`; `#closeStep` клэмпит `upAbs` в `[segAbs+1, segAbs+loopSteps−1]` (~2558). `openTakes` (~2689) — абсолютный домен.

### Почему стемпирует на шаг раньше

`posNow − lagSteps` предполагает транзит = медиане. При джиттере uplink-packet быстрее медианы → вычитание улетает назад; `floor(pos+0.35)` ловит границу → s(n−1). В прогоне 2 это усугубил дрейф часов (~0.7): гость тапнул «в 4» по своему плейхеду, но по хосту это было ~3.3 — и медиана отняла ещё ~1 шаг.

### Коридор `clientStep`

Единая точка в `PerformanceRecorder` — например `#capturePos(lagMs, clientStep)`:

```
hostEst = #posNow() − #lagSteps(lagMs)
pos = (Number.isFinite(clientStep) && |clientStep − hostEst| ≤ 1.5) ? clientStep : hostEst
pos = max(0, pos)
```

Использовать в `capture` (down/move/up), `captureHit`, `captureRelease` — покрывает тач и сэмплер одинаково. Коридор вокруг **hostEst** (не голого posNow) — обе оценки компенсируют одно и то же, расхождение = ошибка оценок транзита; ±1.5 шага ≈ 3.5σ джиттера при 120 bpm.

Края (все сводятся к «коридор отвергнет → fallback = сегодняшнее поведение»):
- restart/park/rewind: абсолютная шкала расходится на целые лупы → отвергается. `syncGuestTransport` и reliable-пульсы переякорят часы, и следующий `clientStep` снова валиден.
- старый touch в полёте после рестарта — отвергается.
- reconnect (`reopenSession` host.js:5521): рекордеры стёрты, эпоха новая — коридор.
- `up` без валидного clientStep → fallback, тейк всегда закрывается; `up−down` может смешать базисы — длительность гуляет ≤1.5 шага, приемлемо.
- `move` — volatile/переупорядочим, но каждый несёт свой clientStep; коридор тот же.
- LAN (RTT 1–5 мс): `oneWayMs→~0-3`, `lagSteps≈0`, `clientStep≈posNow` — коридор тривиально держится; бёрст-пинги завершаются за <10 мс (интервал бёрста не проблема).
- `sampleHit`/`sampleRelease` — те же поля через `sendControl`.

Гостевой гейт `clientClockReady()` (иначе не шлём поле вообще):
`transportRunning && guestClock && pongs≥1 && now−lastPulseAt < min(8000, 8·stepMs) && now−lastPongAt < 7000 && visibilityState==='visible'`.
Скрытый таб: пульсы копятся, часы устаревают → гейт закрывает; на visible первый свежий пульс + slew возвращают в коридор.

## Блок D — аудит проб

| Проба | Что меряет | Гэп для Phase 2 |
|---|---|---|
| `step-trace-probe.mjs` §D | Инжектит `120+rand·100−50` мс на guest-in (`host:pulse`/`host:pong`) и host-in (`controller:touch`/`controller:ping`) через `sock.onevent`; открывает notes-шит (rAF drive); ассерты stamp≤1, mean<0.6, drift worst ≤0.6, growth ≤0.3 | Дрейф меряется только на тапах (конец прогона). **Добавить фазу cold-start**: сэмплы дрейфа t≈0.5/1/1.5/2 с после join до первого тапа; и кейс с асимметричным джиттером (uplink быстрее даунлинка) — прямой удар по s(n−1) |
| `guest-sync-check.mjs` | rAF-сэмплит carrier matrix; yank = межкадровый >0.5 шага; бюджет ≤2 | Цель Phase 2: `yanks===0` |
| `verify-live-overlay.mjs` | Граница оверлея = `__jam.dbg.clock − attackAbs +3` | `clientStep` шевелит `attackAbs` ≤1.5 шага внутри коридора — проверить допуски |
| `recorder-quantize-check.mjs` | Чистый Node-тест `PerformanceRecorder` | Добавить кейсы: clientStep внутри/вне коридора, negative, `up` после отвергнутого `down` |
| `transport-sync-probe.mjs` | join/start/stop/rewind синк | Регрессия: рестарты с clientStep |
| `bpm-stuck-check.mjs` | BPM-рампы | Регрессия: `rate` следует рампе |

## План Phase 2

### Файлы и константы

1. **`src/network/socket.js`** — `stepProvider` рядом с `lagProvider`; `#lagPayload()` → `#stampPayload()` = `{lagMs?, clientStep?}` в `sendTouch`/`sendControl`/`#flushControls`. `pulse()` принимает `rate` в payload.
2. **`src/views/controller.js`** —
   - Бёрст: после join-ack `PING_BURST = [0, 180, 380]` мс (3 пинга), `PING_INTERVAL=3200` без изменений.
   - `oneWayMs`: warmup = min(первые 3 RTT)/2 (min — классика: очередь только добавляет задержку); steady — нижний квартиль/min с гистерезисом по окну ~8: вниз быстро, вверх медленно. Клэмп 300 мс оставить.
   - Первый-pong re-anchor: флаг `clockUngauged` на snap при `oneWayMs===0`; на первом pong `base += lagSteps` с капом ≤0.45 шага за тик, остаток в slew.
   - Темп: `stepMs = (60000/(4·bpm)) · (1+trim)`, `bpm = pulse.rate ?? pulse.bpm`; `trim` PLL ∈ [−0.015, +0.015]…0.03 — обновление `trim += kP·((dMs/dStep) − nominal)/nominal` по принятым пульсам, сброс на reliable и на |Δbpm|>0.5%. Все читатели `wireStepMs` (`guestClockPos`, `ensureGuestDrive`, `syncStrip`, `guestOneWaySteps`) → новый `stepMs()`. `wireStepMs` убить.
   - Кап коррекции: `base += clamp((target−pos)·0.25, −0.45, +0.45)` на volatile-пульсах → yanks→0.
   - `socket.stepProvider = () => clientClockReady() ? guestClockPos() : null`.
   - `dbg`: `trim`, `stepMs`, `clientStep`, `clockReady`.
3. **`src/views/host.js`** — `pulseNow` + живой тик: `rate: transport.bpm.value` рядом с `bpm: displayBpm()`; `soundTouch`/`handleControl` пропускают `data.clientStep` в `capture`/`captureHit`/`captureRelease`.
4. **`src/audio/synth.js`** — `#capturePos(lagMs, clientStep)` с `CORRIDOR=1.5`; задействовать в `capture`/`captureHit`/`captureRelease`; `Math.max(0,·)` оставить.
5. **`server/server.js`** — whitelist `host:pulse`: добавить `rate`. Опционально: `ROUTING_FIELDS += lagMs/clientStep` в `control-slot.js` + исключить их в volatile-классификаторе (чинит существующий квирк continuous-контролов).
6. **Пробы** — `guest-sync-check`: `yanks===0`; `step-trace-probe`: cold-start фаза + uplink-only джиттер; `recorder-quantize-check`: юниты коридора.

### Формулы (сводно)

```
nominal = 60000 / (4 · clamp(pulse.rate ?? pulse.bpm, 40, 200))
stepMs  = nominal · (1 + trim),  trim ∈ ±0.015..0.03
target  = step + oneWayMs/stepMs        // на пульсе
base   += clamp((target − pos)·0.25, −0.45, +0.45)
clientStep (guest) = guestClockPos()    // если clientClockReady()
accept (host) iff |clientStep − (posNow − lagSteps(lagMs))| ≤ 1.5
```

### Тест-матрица

- LAN без инжекций — регрессия всех проб;
- 120±50 мс обе стороны ×N прогонов (недетерминизм → ≥3 рана);
- асимметрия uplink/downlink;
- BPM-рампа во время игры (`bpm-stuck-check`);
- stop/park/rewind/reconnect во время записи;
- hidden-tab симуляция (видимость + freshness-гейты);
- чистый LAN-хост + Render-путь не ломать (пинги reliable, pong volatile — без изменений каналов).

### Открытые вопросы / решения для Phase 2

- `pulse.rate` vs переиспользовать `bpm`: если менять `bpm` на транспортный — цифры гостя начнут показывать честную рампу (косметика); если отдельное поле — нужен апдейт whitelist на сервере. Рекомендация: **отдельное `rate`**, `bpm` остаётся display.
- `trim` на ±1.5% или ±3%: tap-tempo-окно может врать до ±50% — ни один trim не покроет, поэтому правильный фикс именно `rate`; trim — только остаточный джиттер-шум (±3% безопаснее для рамп, ±1.5% стабильнее). Решить по измерениям.
- Размер `yank`-скачка после капа: при `clockUngauged`-rebase остаток >0.45 размазывается через следующие пульсы — допустимо (видно как быстрый догон, не как скачок >0.5).
- `clientStep` для `move`: шлём всегда (удешевлённое поле ~6 байт), коридор на хосте единый — упрощает кодовые пути.
