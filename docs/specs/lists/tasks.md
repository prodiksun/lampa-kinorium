# Списки Кинориума в меню Lampa — задачи (v2.29)

Проект: `lampa-kinorium` · Фича: v2.29 «Списки Кинориума в меню Lampa» · Дата: 28.12.2026 · Автор: субагент **spec** · Статус: готово к ревью · Входы: фича-`spec.md`, `plan.md`, `data-model.md`, `contracts.md`; базовый `tasks.md`

## 0. Границы ответственности (наследование базового `tasks.md` §0 — жёстко; специфика v2.29)

| Роль | Что делает (v2.29) | Чего НЕ делает |
|---|---|---|
| **координатор (main)/ops** | L0: фикстуры; L4: деплой, live-smoke, commit+push, доки, синк мака | — |
| **dev** (субагент) | L1: сервер (`KinoriumClient`+`ListParser`+`Controller`+`ModuleConf`+`test_lists.py`); L2: клиент (меню, компоненты, маппинг, `lists.test.js`); гоняет `node --check`/`node --test`/`python3 -m py_compile`/`python3 -m json.tool` | НЕ деплоит, НЕ пушит, НЕ трогает `/opt/lampac` руками (только чтение), НЕ коммитит, не ставит пакеты на VM, без NuGet, без изменений ядра Lampa |
| **reviewer** | L3: ревью diff против инвариантов (базовый contracts §7 + фича contracts §4) | НЕ чинит код |
| **docs** | в рамках L4.4: допки README.md/AGENT.md проекта | — |

Порядок жёсткий: **L0 → L1 → L2 → L3 → L4**. Все пути — относительно корня репозитория `lampa-kinorium`. Инварианты (AGENT.md 1–8) обязательны для всех ролей; специфичные для фичи — NFR-8..NFR-10 (spec §7).

## L0. Фикстуры (координатор — ДО этапа dev)

Инвариант 7: фикстуры — **реальные данные**, готовит координатор; dev НЕ переписывает. Реальные данные пользователя допустимы (приватный репозиторий — прецедент W4, AGENT.md); **cookie в фикстурах НЕТ** (инвариант 1).

| # | Файл | Содержание | DoD |
|---|---|---|---|
| L0.1 | `client/test/fixtures/lists_future_fragment.html` | Реальный фрагмент `result.html` ответа getStatusList с `filter[status][]=future` (2–3 элемента `.item` c `posterWrap`/`statusWidgetData`/`collectionWidget`) **+ скрытый див `collection_cache` с `data-cache`** (источник для отладки парсера §2.11) | Фрагмент соответствует живому ответу; `collection_cache` присутствует; cookie нет |
| L0.2 | `client/test/fixtures/lists_done_fragment.html` | То же для `filter[status][]=done` — элементы с непустым `data-rating` (проверка нормализации rating) | То же |
| L0.3 | `client/test/fixtures/mycollection_fragment.html` | Фрагмент `result.html` ответа myCollection (`obj_type=movie`). **НЮАНС**: favorites владельца сейчас пуст (count=0). Если на момент подготовки все коллекции пользователя пусты: (а) фрагмент непустой ЛЮБОЙ коллекции аналогичной структуры (напр. `rewatch`/`like` — разметка идентична, в шапке фикстуры пометить источник), либо (б) пустой результат + разметка постера фиксируется живьём на L4 (координатор сохраняет фрагмент обратно в фикстуры) | Фикстура существует; разметка постера подтверждена (живьём или от аналогичной коллекции) |
| L0.4 | (опц.) `client/test/fixtures/collection_cache_sample.json` | Разобранный `ulist[]` из `data-cache` владельца (реальные `ulist_id` — не секрет, per-user значения) для наглядности формата §2.11 | Опционально |

## L1. Сервер (`server/kinorium/`) — dev

| # | Файл/блок | Содержание | DoD (критерии готовности) |
|---|---|---|---|
| L1.1 | `KinoriumClient.cs` | `StatusListByFilterAsync(string filterStatus, int page, int perpage, string cookie)`: URL `getStatusList/?filter%5Bstatus%5D%5B%5D=<status>&type=self&user_id=<uid>&mode=movie&perpage=<n>&order=date&page=<n>&requestMode=onlyList` (фича-контракты §2.9); `user_id` — `ParseAuthUserId(CanonicalizeCookie(…))` (~строка ~588`); если `null` — параметр не передаётся. `MyCollectionAsync(long collectionId, int page, int perpage, string cookie)`: `myCollection/?collection_id=<id>&obj_type=movie&page=<n>&perpage=<n>` (§2.10). Оба — через `CallAsync` (~строка 178: Gate/интервал/ретраи ≤1/таймаут — наследуются). **Существующий `StatusListAsync(page, perpage, cookie)` (~строка 348) НЕ ТРОГАЕТСЯ** — регрессия `/kinorium/history` (SC-15). Русские комментарии с маркером «(v2.29, 28.12.2026)» — политика v2.27/v2.28 | Код готов; reviewer подтвердил additive-ность (существующие методы/форматы инвариантны); компиляция — на L4 (логи `compilation kinorium` → `loaded module: kinorium`, 0 ошибок) |
| L1.2 | `ListParser.cs` (новый) + `manifest.json` | `ParseStatusListItems(string html)` → `List<KiniumListItem>`: правила фича-контрактов §2.12 (дивы `statusWidgetData`; паттерн `AttrRx` — пробелы вокруг `=`/кавычки/entities; див без `data-movieId` — пропустить; `data-rating` пусто→null; `data-isSerial`/`data-isEpisode` нормализация; `poster_url` — `img src` внутри `.posterWrap`). `ParseCollectionCache(string html)` → `List<UlistEntry>` (атрибут `data-cache` → JSON → `ulist[]`, §2.11). `FindFavoritesUlist(entries)` → `ulist_id|null` (`special=='favorites' && obj_type=='movie'`). В дерево `manifest.json` (`tree`) добавить `"ListParser.cs"` | На фикстурах L0 — корректный разбор; на мусоре — пустой список, не исключение; `manifest.json` — валидный JSON (`python3 -m json.tool`) |
| L1.3 | `Models.cs` | `KinoriumListItem` (snake_case JSON — data-model §1.1), `UlistEntry` (§1.2) | Формы совпадают с фича-контрактами §1.2/§2.11 |
| L1.4 | `Controller.cs` | `[Route("kinorium/lists/{list}")]` (паттерн существующих маршрутов, ~строка 221+): валидация (`list ∈ {future,done,favorites}`, `page ≥ 1`, `perpage 1–50` → `400 invalid_params`; NFR-9); авторизация обязательна (`401 auth_required` — паттерн существующих data-эндпоинтов); `future/done` → `StatusListByFilterAsync` + `ListParser`; `favorites` → collcache (кэш/резолв: `StatusListByFilterAsync('future',1,1,cookie)` → `ParseCollectionCache` → `FindFavoritesUlist`; fallback `'done'` — plan D8) → `MyCollectionAsync`; «Неверный запрос» → инвалидировать collcache + повторный резолв 1 раз; кэши `kinorium:lists:<fp8>:<list>:<page>:<perpage>` (TTL `cache.lists_min`) и `kinorium:collcache:<fp8>` (TTL `cache.collcache_min`); ошибки — единый формат (базовый §1.2); `total` ← `result.total`/`result.count`; пусто → `200 {total:0, items:[]}` (NFR-8); в логах — только fingerprint (без cookie) | Smoke после деплоя: три списка отвечают в формате контракта; `400/401` — правильные коды; favorites пустой → 200; `/kinorium/history` инвариантен |
| L1.5 | `ModuleConf.cs` | В `CacheConf` добавить `lists_min` (default 10) и `collcache_min` (default 360) (data-model §2.1) | Секция читается через `ModuleInvoke.Init("Kinorium", …)`; дефолты работают без правки `init.conf`; hot-reload не сломан |
| L1.6 | `tests/integration/test_lists.py` (новый; read-only; паттерн `test_proxy.py`; python3 + curl/urllib, без pip-зависимостей; cookie из env `KINORIUM_TEST_COOKIE`) | `lists/future` → 200 + поля + `total>0`; `lists/done` → 200; `lists/favorites` → 200 (`total ≥ 0`, может быть 0); без заголовка → 401; `list=xxx`/`perpage=51`/`page=0` → 400; **регрессия**: `history` → 200, формат инвариантен | `python3 -m py_compile` чистый; прогон на VM после деплоя (L4) — exit 0 |

## L2. Клиент (`client/kinorium.js`) — dev

Паттерн dual-mode наследуется: чистые функции ДО обращения к `window`/`Lampa`; `module.exports` (ядро core, ~строка 411`) расширить новыми чистыми функциями; browser-IIFE под guard `window.__kinorium` (~строка 419`). Все UI-строки — на русском (NFR-6).

| # | Файл/блок | Содержание | DoD |
|---|---|---|---|
| L2.1 | Пункт меню «Кинориум» | Паттерн `kinopoisk.js` (~строки 306–323`): `li.menu__item.selector` + SVG-иконка + `.menu__text`; акцент #2e9bcb; `$('.menu .menu__list').eq(0).append(button)`; `button.on('hover:enter', …)`; инициализация `window.appready` / `Lampa.Listener.follow('app', … type=='ready')`. Клик: нет `kinorium_auth` → Noty «Войдите в Кинориум (настройки)»; есть → `Activity.push` компонент `kinorium` (FR-14) | Пункт виден в левом меню; клик работает; без авторизации — Noty; Lampa не ломается |
| L2.2 | Компонент `kinorium` (экран выбора) | `Lampa.Component.add('kinorium', fn)`; собственный build: 3 плитки «Буду смотреть»/«Любимые фильмы»/«Просмотрено» + количество; количества: `kinorium_lists_meta` (TTL 10 мин) → при промахе `request('GET','lists/<list>?perpage=1')` ×3 (асинхронно, плитки рендерятся сразу); клик → `Activity.push({url:'', component:'kinorium_list', list, title})` (FR-15) | Экран открывается; количества появляются; «назад» работает |
| L2.3 | Компонент `kinorium_list` (сетка) | `Lampa.Component.add('kinorium_list', fn)`; `new Lampa.InteractionCategory(object)` + переопределения (паттерн kinopoisk.js: `comp.create`; пагинация — метод **`nextPageReuest` (опечатка ядра — подтверждено в `app.min.js` 28.12.2026; правильное написание ядром НЕ вызывается)**); формат `oncomplete` — `{secuses, page, results}` (паттерн kinopoisk.js; ключи dev подтверждает в `app.min.js`); данные: `request('GET','lists/'+list+'?page='+page+'&perpage=50')` → `results` из items (`{title:name, poster:poster_url, …+kid}`); пустой список → спокойное пустое состояние (NFR-8); `5xx/timeout` → тихая деградация + Noty 1 раз/сессию. **Перехват клика по элементу**: клик вызывает маппинг (L2.4), а не дефолтное открытие карточки ядра (механизм dev подтверждает в `app.min.js`; fallback — собственная сетка, plan D9) | SC-11: сетка + пагинация (страница 2 грузится); SC-12: клик → карточка; пустой favorites — спокойное состояние |
| L2.4 | Маппинг kid→TMDB→карточка (чистое ядро + browser) | Чистые функции (экспорт в core для тестов): `scoreTmdbCandidates(item, results)` / `pickBestTmdb(item, results)` — скоринг D10 (`normalizeName` существующая; `is_serial ↔ media_type`; год ±1 только если год известен; tie-break popularity). Карта: `kinorium_card_map` (LRU 200 / TTL 30 дн / негатив 7 дн — паттерн `kinorium_id_map`, ~строки 92–96`; `lruPut`/`storageGetJson`/`storageSetJson` существующие). `openKinoriumCard(item)`: hit карты → `Activity.push({url:'', component:'full', id:tmdb_id, method, source:'tmdb'})`; miss → TMDB multi-search `query=name` (механизм dev подтверждает в `app.min.js`: `Lampa.Api.sources.tmdb.search` vs `TMDB.search`; якорь `search: function search(params, oncomplete)`); сильный матч → авто-push; неоднозначно → `Lampa.Select` топ-5 (название+год+тип) → push; не найдено → Noty «Не найдено в TMDB: <name>» + запись негатива (FR-17, NFR-10). **`source:'tmdb'` явно** (cub не трогаем) | SC-12/13; `node --test` зелёный; live-upstream в юнит-тестах нет (инвариант 5) |
| L2.5 | Версия + настройка сброса | `KINORIUM_PLUGIN_VERSION` → `'2.29 (28.12.2026, «Списки Кинориума в меню»)'` (~строка ~433`); настройка «Сбросить кэш маппинга» дополнительно очищает `kinorium_card_map` | Console-маркер `[kinorium] plugin v2.29 …` (диагностика — AGENT.md); сброс чистит обе карты |

Итоговый DoD L2: `node --check client/kinorium.js` чистый; `node --test client/test/` — зелёные (существующие 53+ кейсы + новые); все UI-строки на русском; dual-mode (инвариант 5); изменений ядра Lampa нет (NFR-7).

## L3. Ревью (reviewer)

| # | Проверка | DoD |
|---|---|---|
| L3.1 | Diff против инвариантов: базовый contracts §7 + фича contracts §4 (деградация, секреты, миграции/additive-ность, форматы ошибок, тесты); NFR-1..NFR-10 | Вердикт «одобрено» / список замечаний |
| L3.2 | Совместимость `/kinorium/history`: `StatusListAsync`/`HistoryParser`/маршрут history — инвариантны (diff только additive); SC-15 | Подтверждено по diff |
| L3.3 | Секреты: `git grep -iE "ukey|signature"` — пусто; cookie нет в фикстурах/логах/тестах; `ulist_id` не захардкожен (per-fp8 резолв) | Подтверждено |
| L3.4 | Лимиты и язык: `perpage ≤ 50` принудительно на сервере (NFR-9); UI-строки на русском (NFR-6); без NuGet/изменений ядра (NFR-7); dual-mode (инвариант 5); пустой список → 200, не ошибка (NFR-8) | Подтверждено |

Reviewer НЕ чинит код — замечания dev через координатора.

## L4. Деплой + live + доки (координатор)

| # | Шаг | DoD |
|---|---|---|
| L4.1 | `bash deploy/deploy.sh` на VM (новые файлы модуля → рестарт `docker compose restart lampac`; копирование плагина → ВСЕГДА сброс `docker exec lampac rm -rf /lampac/cache/static/59`); проверка логов: `compilation kinorium` → `loaded module: kinorium`, 0 ошибок | Модуль загружен; плагин v2.29 (console-маркер); health 200 |
| L4.2 | Live-smoke — чеклист plan.md §5 (12 пунктов): три списка (totals 371/1334/favorites), **карточка фильма** (автооткрытие), **карточка сериала** (`method='tv'`), неоднозначность → топ-5, не найдено → Noty, пустой favorites, без авторизации → Noty, регрессия (история/бейджи/рейтинги/вход/триггер «Смотреть»); прогон `tests/integration/test_lists.py` + `test_proxy.py` | Все пункты отмечены (SC-10..SC-15); фикстуры L0.3 — подтверждены/дополнены живьём |
| L4.3 | Commit+push в репозиторий `lampa-kinorium`: формат `v2.29: «Списки Кинориума в меню Lampa» (FR-11–FR-18, D6–D12)`; политика комментариев v2.27/v2.28 — русские комментарии с маркерами «(v2.29, 28.12.2026)» и обоснованием неочевидных решений; правила push: `-c user.name=prodik -c user.email=prodik@sbk`, `GIT_SSH_COMMAND="ssh -i /root/.ssh/id_rsa_prodik -p 222" git push origin main`. Репозиторий lampac — `deploy.sh` коммитит сам (`mods/kinorium/`, `plugins/kinorium.js`) | `git log` содержит v2.29; push успешен |
| L4.4 | Доки: `README.md` + `AGENT.md` (корень проекта) — раздел v2.29 (списки, эндпоинт `lists/{list}`, маппинг kid→TMDB, кэши `kinorium_card_map`/`kinorium_lists_meta`, диагностика через маркер версии); доки lampac — НЕ требуются (NFR-7: ядро не менялось) | README/AGENT отражают финальное состояние (правило: доки дополняются при изменениях проекта) |
| L4.5 | Синк мака: если на маке есть локальный клон `lampa-kinorium` — pull актуального `main` (спеки+код); сверить консистентность (детали — координатору) | Клон соответствует `origin/main` |

## 5. Итоговый чеклист приёмки (reviewer/qa)

- [ ] SC-10..SC-15 (фича-`spec.md` §8) пройдены; регрессия SC-1..SC-9 — зелёная.
- [ ] `node --test client/test/` — 0 падений (существующие 53+ плюс новые `lists.test.js`); `python3 -m py_compile tests/integration/test_lists.py`; integration read-only — 0 падений (включая регрессию `test_proxy.py`).
- [ ] `/kinorium/history`: формат инвариантен (additive-ность подтверждена diff и тестом).
- [ ] Секреты: `git grep -iE "ukey|signature"` пусто; cookie нет в фикстурах/логах; `ulist_id` не захардкожен.
- [ ] Деградация: без авторизации / пустой favorites / промах TMDB / выключенный модуль — Lampa работает (NFR-1, NFR-8..NFR-10).
- [ ] Доки: README/AGENT — раздел v2.29; коммит `v2.29: …` запушен; синк мака выполнен.
