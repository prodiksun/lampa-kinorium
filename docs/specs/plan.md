# Интеграция Кинориума в Lampa/Lampac — план (plan.md)

Проект: `lampa-kinorium` · Дата: 25.12.2026 · Автор: субагент **spec** · Статус: готово к ревью · Входы: `spec.md`

## 1. Архитектура (целевая)

```mermaid
flowchart LR
  U[Пользователь] --> C[Браузер: Lampa 3.4.7 + плагин kinorium.js]
  C -->|"same-origin /kinorium/*<br/>+ X-Kinorium-Auth (cookie устройства)"| M[Модуль Lampac 'kinorium'<br/>mods/kinorium: Controller.cs<br/>STATELESS: cookie не хранит]
  M --> KC[KinoriumClient.cs<br/>HTTP + Cookie auth per-request<br/>+ LoginAsync (authInternal)]
  M --> HP[HistoryParser.cs<br/>HTML → JSON]
  KC --> K[(ru.kinorium.com<br/>handlers/*)]
  C -.-> S[("Lampa.Storage:<br/>kinorium_auth + kinorium_auth_fp,<br/>карта TMDB→Kinorium, кэши, дедуп")]
```

> rev. 25.12.2026 (stateless, `contracts.md` §1.1): узел `auth.json` на сервере УПРАЗДНЁН —
> вход по email/паролю (`POST /kinorium/login` → `authInternal` upstream) возвращает cookie
> устройству; плагин хранит её в `Lampa.Storage` и nosит в `X-Kinorium-Auth`; сервер пробрасывает
> cookie в upstream и изолирует кэши по fp8. Legacy-схема с cookie владельца на сервере — история.

Два артефакта развёртываются в `/opt/lampac`:

| Артефакт | Источник (репо lampa-kinorium) | Цель на VM | Механизм |
|---|---|---|---|
| Модуль `kinorium` | `server/kinorium/` | `/opt/lampac/mods/kinorium/` → в контейнере `/lampac/mods/kinorium/` (bind-mount `./mods` уже в compose) | Roslyn-компиляция при старте контейнера; новые файлы = `docker compose restart lampac` |
| Плагин `kinorium.js` | `client/kinorium.js` | `/opt/lampac/plugins/kinorium.js` → в контейнере `/lampac/wwwroot/plugins/kinorium.js` | статика, без рестарта; автозагрузка через `LampaWeb.customPlugins` в `init.conf` |

## 2. Решения (ADR-стиль)

### D1. Серверная часть — пользовательский модуль Lampac `kinorium`, а не отдельный сервис

| Вариант | Плюсы | Минусы | Вердикт |
|---|---|---|---|
| **A. Модуль в `mods/kinorium`** | same-origin `/kinorium/*` → CORS не нужен; готовый конвейер Roslyn (паттерны 5 существующих модулей: `Tracks` и др.); конфиг через `ModuleConf`/`init.conf` (runtime-горячая перечитка через `EventListener.UpdateInitFile`); WAF `limit_map` из `ModInit`; деплой — обычный путь репозитория lampac | привязка к версии образа lampac (Roslyn) | **принято** |
| B. Отдельный Docker-сервис (python/fastapi и т.п.) | независимый цикл разработки | второй контейнер, своя сеть/порт; CORS или ещё один reverse-proxy; дублирование деплоя; cookie-файл вне уже смонтированных каталогов | отклонено |
| C. Плагин бьёт в Кинориум напрямую из браузера | нет серверной части | **cookie-секрет уезжает в браузерный JS** (нарушение NFR-3); CORS блокирует; cookie не обновляется без пересборки плагина | отклонено (нарушение безопасности) |

Следствия: модуль — тонкий прокси (валидация → upstream → нормализация JSON); вся логика парсинга/кэша/ограничений — в нём; клиент — тонкий (см. D2).

### D2. Парсинг истории `getStatusList` (HTML→JSON) — на сервере (C#)

Upstream отдаёт историю как HTML-фрагмент (`result.html` с дивами `.statusWidgetData` и `data-*`-атрибутами).

| Вариант | Плюсы | Минусы | Вердикт |
|---|---|---|---|
| **A. Сервер, C# (`HistoryParser.cs`)** | одна точка интеграции с upstream (все handlers — в модуле); изменение вёрстки правится в одном файле и покрывается интеграционным тестом (curl → JSON); клиент остаётся тонким; клиентские node-тесты не требуют эмуляции DOM | парсер на C# покрыть integration-тестом (не unit) | **принято** |
| B. Клиент, JS (DOMParser/regex) | «всё в одном файле» | в браузере можно, но юнит-тестировать DOM-парсинг в `node --test` без npm-зависимостей (jsdom) нельзя → нарушение NFR-5; изменение вёрстки = пересборка/редирект плагина; дублирование знаний об upstream в двух местах | отклонено |

Компромисс, принятый в NFR-5: **чистые** функции (эвристика матчинга, сборка payload, дедупликация, LRU) — на клиенте и покрываются `node --test`; **парсинг/HTTP** — на сервере и покрываются интеграционными скриптами после деплоя.

### D3. Маппинг TMDB→Kinorium — на клиенте, кэш в двух слоях

Прямого маппинга нет (spec §2). Цепочка: карточка Lampa (`name`, `original_name`/`name_orig`, `release_date`/`first_air_date`, `media_type`) → `GET /kinorium/search?str=<name>` → эвристика выбора.

| Аспект | Решение |
|---|---|
| Где эвристика | клиент, чистые функции `pickBestMatch(card, searchItems)` — тестируемы в node. Причина: у плагина есть все поля карточки; сервер не знает TMDB-типа и не должен |
| Эвристика (порядок правил) | 1) точное совпадение нормализованного имени (lowercase, без ё/регистра/пунктации); 2) `isSerial`/`mixtype` ↔ `media_type` (tv↔serial, movie↔movie); 3) год: точное совпадение > ±1 (для сериалов — `year_serial_b`); 4) совпадение по `name_orig`; 5) при равенстве — больший kr-рейтинг/голоса. Порог: если лучший кандидат не прошёл правила 1–3 → «не найдено» (не показывать рейтинг) |
| Кэш-слой 1 (клиент) | `Lampa.Storage`: `kinorium_id_map` — `{<tmdb>: {kinorium_id, name, year, ts}}`, LRU ≤ 200 записей, TTL 30 дней. Не зависит от серверного кэша и переживает его сброс |
| Кэш-слой 2 (сервер) | in-memory `hybridCache`/`Staticache`-паттерн Lampac: search 24 ч, movie 6 ч, history 5 мин (ключи — `contracts.md` §1.4) |
| Негативный кэш | «не найдено» тоже кэшируется (TTL 7 дней), чтобы не долбить upstream на каждый запуск карточки |

### D4. Триггеры скоринга

| Кандидат | Сигнал в Lampa 3.4.7 | Оценка |
|---|---|---|
| Старт плеера | `Player.listener.follow('start', data => …)` (подтверждено в `app.min.js`; `data.card`/`data.title`/`data.url`) | шумно: открыл ≠ досмотрел; серия подряд даёт лавину `now`-статусов |
| **«Просмотрено»** | событие ядра `viewed` (`Listener.send('viewed', …)` в `app.min.js`) + отметка «просмотрено» в истории Lampa | **надёжный сигнал завершения** |
| Ручное меню карточки | `Listener.follow('full', e => e.type == 'complite')` → `e.object.activity.render()` (jQuery-доступ к вёрстке); образец — плагин `logo.js` | всегда доступен, без шума |

**Решение:** настройки `kinorium_trigger`:
- `viewed` (**default**) — при событии `viewed`/отметке «просмотрено» отправляем `status=done` (+рейтинг, если `auto_rating`);
- `start` — при старте плеера отправляем `status=now` (оптимистично; при следующем срабатывании `viewed` статус обновится до `done`);
- `manual` — только ручное меню.
Плюс независимый `kinorium_enabled` (master-switch). Дедупликация (FR-5): ключ `kinorium_id+status+rating`, TTL 24 ч в `Lampa.Storage.kinorium_last_sent`; рейтинг пересылается и при изменении значения.
Episode-level — вне v1 (spec §4): `season`/`episode_of` не отправляем, `is_episode` не выставляем.

### D5. Дистрибуция плагина

| Канал | Механизм | Решение |
|---|---|---|
| Автозагрузка | секция `LampaWeb.customPlugins` в `init.conf`: запись `{"url":"{localhost}/plugins/kinorium.js","status":1,"name":"Kinorium"}` → попадает в `/lampainit.js` через watcher (~1 с), без рестарта | **используем** (основной канал) |
| Каталог «Плагины» | запись в `plugins/extensions.json` (секция «Разное») + после правки сбросить кэш `/lampac/cache/static/59` (bucket `/extensions`) | добавляем (видимость в store-каталоге), не блокирует |
| Файл | `client/kinorium.js` → `/opt/lampac/plugins/kinorium.js` (host-mount `./plugins` → `/lampac/wwwroot/plugins/`) | единственный файл плагина |

## 3. Этапы работ (детали — `tasks.md`)

| Этап | Содержание | Готово когда |
|---|---|---|
| 1. Сервер | `server/kinorium/`: manifest, Controller, ModInit, ModuleConf, KinoriumClient, HistoryParser (`auth.json.example` — исторически, УДАЛЁН при stateless-ревизии 25.12.2026) | модуль компилируется и грузится на VM, `/kinorium/health` = 200 (без поля `auth`) |
| 2. Клиент | `client/kinorium.js` (настройки, карточка, скоринг-хуки, маппинг) + dual-mode export для тестов | плагин загружается в Lampa, рейтинг отображается |
| 3. Тесты | `client/test/*.test.js` (node --test), `tests/` (интеграция против live-прокси), `tests/SMOKE.md` | юнит-сьют зелёный; интеграционный прогон после деплоя проходит |
| 4. Деплой | `deploy/deploy.sh` (копирование, extensions.json, customPlugins, рестарт, проверки) | smoke-чеклист зелёный на VM |
| 5. Документация | README.md/AGENT.md проекта; допки в README.md/AGENT.md репозитория lampac (правило lampac §9) | документация отражает финальную архитектуру |

Порядок жёсткий: 1 → 2 → 3 (юниты) → деплой (только координатор/ops) → 3 (интеграция live) → 5. GitLab-проект `lampa/lampa-kinorium` создавать **после** того, как всё заработает (вне этой фичи).

## 4. Риски и митигации

| Риск | Вероятность | Влияние | Митигация |
|---|---|---|---|
| Upstream изменит формат handlers/HTML (не публичный API) | средняя | высокая | вся интеграция — в 2 файлах модуля (`KinoriumClient`, `HistoryParser`); интеграционные тесты падают первыми (до пользовательных жалоб); контракт зафиксирован в `contracts.md` §2 |
| Сессия протухла / блокировка аккаунта (per-device, rev. 25.12.2026) | средняя | высокая | `auth_expired` (только 401/явный маркер сессии — W2-ревью) → деградация + повторный вход в UI (Настройки → Kinorium → Вход в Кинориум); не ретраить auth-ошибки (не плодить трафик); 403/HTML — НЕ auth_expired (ложный «разлогин» исключён) |
| Лимиты/бан upstream при активном просмотре | средняя | средняя | интервал 1 с (очередь), кэши (D3), ретраи ≤1, без фоновой синхронизации; WAF `limit_map` на `/kinorium/*` от клиентского флуда |
| Roslyn-несовместимость после обновления образа lampac | низкая | средняя | код без внешних NuGet; после каждого обновления образа — smoke (правило lampac: точный digest) |
| DOM Lampa изменится | низкая | низкая | рейтинг/бейджи — косметика, плагин молча деградирует; скоринг не зависит от DOM (события ядра) |
| Конфликт имён/маршрутов с другими модулями lampac | низкая | низкая | префикс `/kinorium/` уникален; проверка `SkipModules`/`LoadModules` (пусто) |
| Тесты write-эндпоинтов испортят реальную историю владельца | средняя | высокое | интеграционные write-тесты — opt-in флаг, обязательный restore (GET до → POST тест → delStatus → сверка) |

## 5. План отката

Всё аддитивно; откат по уровням, каждый — без потери данных:

1. **Плагин**: убрать запись из `LampaWeb.customPlugins` (или `status:0`) → watcher, ~1 с, без рестарта. Файл `plugins/kinorium.js` можно оставить.
2. **Модуль**: `"Kinorium": {"enable": false}` в `init.conf` (runtime-фильтр) → `docker compose restart lampac`; либо `"enable": false` в `manifest.json`. Удаление каталога `mods/kinorium/` — крайний случай (данных в каталоге нет: сервер stateless, cookie не хранится; legacy `auth.json`, если ещё остался, — удалить).
3. **Каталог store**: удалить запись из `extensions.json` + сбросить кэш `/lampac/cache/static/59`.
4. Данные: состояние Кинориума не откатывается (статусы уже отправлены) — это внешняя система; при необходимости чистить вручную через `POST /kinorium/status/delete/{id}`.
5. Git: правки lampac репозитория — revert-коммит (правило: пуш в GitLab `внутренний GitLab`, не в GitHub).
