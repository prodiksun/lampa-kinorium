# Списки Кинориума в меню Lampa — план (v2.29)

Проект: `lampa-kinorium` · Фича: v2.29 «Списки Кинориума в меню Lampa» · Дата: 28.12.2026 · Автор: субагент **spec** · Статус: готово к ревью · Входы: фича-`spec.md`, базовый `plan.md` (решения D1–D5)

## 1. Архитектура (дельта к базовому `plan.md` §1)

```
Левое меню Lampa: пункт «Кинориум» (FR-14, паттерн kinopoisk.js)
  └─ компонент 'kinorium' — экран выбора: 3 плитки + количество (FR-15)
       └─ Lampa.Activity.push → компонент 'kinorium_list' (InteractionCategory, FR-16)
            ├─ request('GET', 'lists/<list>?page=N&perpage=50')   [client/kinorium.js, request() ~строка 742]
            │    └─ GET /kinorium/lists/{list}  (НОВЫЙ маршрут, FR-11)
            │         ├─ future|done → KinoriumClient.StatusListByFilterAsync → ListParser.ParseStatusListItems
            │         ├─ favorites  → collcache (ulist_id, D8) → KinoriumClient.MyCollectionAsync → ListParser
            │         └─ кэши: kinorium:lists:<fp8>:<list>:<page>:<perpage> (10 мин), kinorium:collcache:<fp8> (6 ч)
            └─ клик по элементу → маппинг (FR-17/D10): kinorium_card_map → TMDB search → авто/топ-5/Noty
                 └─ Lampa.Activity.push({component:'full', id:<tmdb_id>, method:'movie'|'tv', source:'tmdb'})
```

Два артефакта развёртываются в `/opt/lampac` (механизм — базовый plan §1, не меняется):

| Артефакт | Источник (репо `lampa-kinorium`) | Цель на VM | Изменения v2.29 |
|---|---|---|---|
| Модуль `kinorium` | `server/kinorium/` | `/opt/lampac/mods/kinorium/` → в контейнере `/lampac/mods/kinorium/` | новый `ListParser.cs` (+ дерево в `manifest.json`), расширения `KinoriumClient.cs`/`Controller.cs`/`Models.cs`/`ModuleConf.cs` — нужен рестарт контейнера |
| Плагин `kinorium.js` | `client/kinorium.js` | `/opt/lampac/plugins/kinorium.js` → `/lampac/wwwroot/plugins/` | меню, два компонента, маппинг, версия 2.29 — без рестарта; после копирования ВСЕГДА сброс кэша `docker exec lampac rm -rf /lampac/cache/static/59` |
| Тесты/фикстуры | `client/test/lists.test.js`, `tests/integration/test_lists.py`, `client/test/fixtures/lists_*.html` | — | новые; фикстуры готовит координатор (инвариант 7, задача L0) |

## 2. Решения (ADR-стиль; нумерация продолжается базовые D1–D5)

### D6. Источник данных списков — отдельные методы `KinoriumClient`, существующие инвариантны

| Вариант | Плюсы | Минусы | Вердикт |
|---|---|---|---|
| A. Расширить `StatusListAsync(page, perpage, cookie)` опциональными параметрами | один метод | риск регрессии `/kinorium/history` (существующий вызов должен остаться байт-в-байт); M2-семантика истории (фильтрация локально) путается с серверной | отклонено |
| **B. Отдельные методы `StatusListByFilterAsync` + `MyCollectionAsync`** | нулевой риск для истории; разная сборка URL; общие `Gate`/`CallAsync` (очередь/интервал/ретраи/таймаут — наследуются FR-9) | дублирование ~10 строк кода | **принято** |
| C. Отдельный модуль/сервис | изоляция | дублирование контракта/кэшей/авторизации; нарушение инварианта 3 (единая точка интеграции) | отклонено |

Детали `StatusListByFilterAsync(filterStatus, page, perpage, cookie)`: URL `getStatusList/?filter%5Bstatus%5D%5B%5D=<status>&type=self&user_id=<uid>&mode=movie&perpage=<n>&order=date&page=<n>&requestMode=onlyList`; `user_id` — `ParseAuthUserId(CanonicalizeCookie(…))` (уже существует, ~строка 588 `KinoriumClient.cs`); если `null` — параметр НЕ передаётся (upstream выводит self из cookie — проверено; сайт передаёт явно, поэтому передаём, когда доступен). `MyCollectionAsync(collectionId, page, perpage, cookie)`: `myCollection/?collection_id=<id>&obj_type=movie&page=<n>&perpage=<n>`. Оба — через `CallAsync` (~строка 178).

### D7. Парсер — новый `ListParser.cs`, не расширение `HistoryParser`

| Вариант | Плюсы | Минусы | Вердикт |
|---|---|---|---|
| A. Расширить `HistoryParser.cs` | переиспользование `AttrRx` | риск регрессии истории (SC-15); иная структура элементов (`.item`-обёртка + `posterWrap` + `img` vs чистые дивы `statusWidgetData` в истории) | отклонено |
| **B. Новый файл `ListParser.cs`** | единая ответственность; паттерн `AttrRx` (пробелы вокруг `=`, кавычки, entities — базовый contracts §2.4) переиспользуется копия; фикстуры покрывают оба парсера | небольшой дубинг regex-хелперов | **принято** |

Следствия: `manifest.json` tree += `ListParser.cs`; фикстуры — инвариант 7: реальные фрагменты готовит **координатор** (задача L0), dev пишет код/тесты на них.

### D8. `favorites`: резолв `ulist_id` через `collection_cache` (per fp8)

- Источник: скрытый див `collection_cache` в `result.html` **любого** ответа getStatusList (фича-контракты §2.11). Для минимума трафика резолв выполняется вызовом `StatusListByFilterAsync('future', 1, 1, cookie)` (`perpage=1`). Риск: пустой `result.html` может не содержать `collection_cache` — fallback: повторить с `'done'`; если и там нет → пустой список (NFR-8), не ошибка.
- Кэш `kinorium:collcache:<fp8>` (разобранный `ulist[]` → map по special), TTL 6 ч (выравнено с movie-кэшем — состав пользовательских коллекций меняется редко).
- `myCollection` «Неверный запрос» (upstream-ошибка) → инвалидировать `collcache` → повторный резолв → повтор вызова **один раз** (итого ≤3 upstream-вызова на холодном кэше: collcache + myCollection + возможный повтор).
- Нет элемента `special=='favorites' && obj_type=='movie'` → `200 {total:0, items:[]}` (NFR-8). **Захардкодить `ulist_id` нельзя** — ИННДИВИДУАЛЬНЫ per-user (749678 — значение владельца от 28.12.2026, справочно).

### D9. UI — два компонента + пункт меню (паттерн `kinopoisk.js`)

- **Пункт меню**: `li.menu__item.selector` + SVG-иконка + `.menu__text` «Кинориум», акцент #2e9bcb (стиль плагина); `$('.menu .menu__list').eq(0).append(button)`; `button.on('hover:enter', …)`; инициализация `window.appready` / `Lampa.Listener.follow('app', … type=='ready')` (kinopoisk.js ~строки 306–323).
- **Видимость пункта — решение**: пункт виден ВСЕГДА (при включённом плагине); клик без авторизации → Noty «Войдите в Кинориум (настройки)». Альтернатива «скрывать пункт без авторизации» — отклонена: фича становится невидимой, а требование пользователя — «в меню»; Noty здесь — явная реакция на действие пользователя (в отличие от тихого режима фоновых вызовов — базовый contracts §7.1 сохранён).
- **Компонент `kinorium` (экран выбора)**: собственный build — 3 плитки (заголовок + количество; фон — постер опционально). Количество: `kinorium_lists_meta` (TTL 10 мин) → при промахе `request('GET','lists/<list>?perpage=1')` ×3; плитки рендерятся сразу, количество подгружается асинхронно (без Noty/блокировки). Клик → `Lampa.Activity.push({url:'', component:'kinorium_list', list:'future'|'favorites'|'done', title:'Буду смотреть'|'Любимые фильмы'|'Просмотрено'})`.
- **Компонент `kinorium_list` (сетка)**: `new Lampa.InteractionCategory(object)` + переопределения (паттерн kinopoisk.js: `comp.create`, метод пагинации). **ВАЖНО (проверено в `app.min.js` 28.12.2026)**: имя метода пагинации в ядре Lampa 3.4.7 — `nextPageReuest` (историческая опечатка ядра; `nextPageRequest` в ядре НЕТ; kinopoisk.js повторяет опечатку) — dev обязан воспроизвести опечатку. Формат данных `oncomplete` — `{secuses, page, results}` (паттерн kinopoisk.js; точные ключи dev подтверждает в `app.min.js`). `InteractionCategory` эмитит warning «deprecated», но работает (образец — kinopoisk.js); **fallback** (если перехват клика окажется ненадёжным): собственная сборка сетки + ручная пагинация (`Lampa.Infinite`/scroll) + собственный `hover:enter`.
- **Требование (фиксировано при любом варианте)**: клик по элементу вызывает маппинг (D10), а НЕ дефолтное открытие карточки ядра для объекта без tmdb id; приёмка — SC-12.

### D22. Режим стороннего клиента (FR-29)

- Сервер: helper CORS-заголовков + choke-point в Raw/Err (все ответы); catch-all [HttpOptions("kinorium/{*rest}")] → 204 + заголовки (OPTIONS пропускается ядром Lampac — NOTE 25.12.2026); integration: curl с Origin → ACAO present; preflight → 204.
- Клиент: kinoriumApiRoot(): настройка kinorium_proxy_base (не пусто → она) ИЛИ авто same-origin '/kinorium'; пробник при старте GET same-origin /kinorium/health: ok → тихо; 404/405/сеть → ОДИН Noty-подсказкой доменно-нейтрального текста, корень НЕ меняется (захардкоженных доменов нет — запрос пользователя 28.12.2026); request()/все URL = root + '/' + path; детект асинхронный, до его завершения дефолт same-origin (типичный случай).
- Настройки: поле init.conf/settings kinorium_proxy_base (string, пусто = авто; корень нашего прода — `https://<lampa-host>/kinorium`).
- Тесты: чистые (kinoriumApiRoot с инжектом probe-результата), plugin.test.js (fallback при 404; override из настройки), integration (CORS-заголовки/preflight).

### D21. Клиентский кэш списков (FR-28)

- Чистый модуль `kinoriumListCache`: get(list, paramsKey, page) / put(...) / evictByLists([lists]) / учёт размера (JSON.stringify().length) / LRU (поле used) / trimItem (whitelist полей). Хранилище `kinorium_list_cache`: {v:1, entries:{<list>:<ymin>-<ymax>:<order>:<type>:<page>: {ts, used, list, page, total_pages, total, items}}} — суффиксы параметров КАК у серверного кэша (фильтры не пересекаются).
- `kinoriumFetchList`: до запроса — hit (fresh) → oncomplete из кэша (без прокси); miss/stale → request → успех → put (trim + лимиты + LRU; try/catch: quota → урезать лимит вдвое + повтор один раз → при неудаче выключить кэш на сессию + один console.warn).
- Инвалидация: успех kinoriumMenuAction (статус) → evict future+done; успех favorite → evict favorites+favorites_serial; meta-счётчики плиток не трогаем.
- Кнопка «Обновить» (empty-состояние) и stale-запись → сеть.
- Тесты: чистые (get/put/LRU/лимиты/trim/quota-повтор), plugin.test.js (второе открытие списка БЕЗ запроса — hit; мутация статуса → evict; quota → warn один раз).

### D20. «Любимые сериалы» + контекстная цель (FR-27)

- Сервер: ResolveFavoritesUlistId параметризовать special ('favorites' | 's_favorites'); lists/{list}: допустимое значение favorites_serial → myCollection с ulist_id special=s_favorites (fallback listCollection); кэш-ключи lists += имя списка (уже включены); favorite-endpoint: special = is_serial ? 's_favorites' : 'favorites' (obj_type уже movie/serial); ошибки/already — как D19.
- Клиент: LISTS экрана-выбора += {id:'favorites_serial', title:'Любимые сериалы'} после favorites; listTitle/filters по аналогии favorites (без годов/типа/сортировки); пункт меню: title = is_serial ? 'В любимые сериалы' : 'В любимые фильмы' (where kinorium_fav); Noty по типу.
- Тесты: plugin.test.js (4 плитки; заголовок пункта по is_serial movie/serial); integration секция: add serial → favorites_serial содержит kid; add movie → favorites содержит; remove каждого; 400 favorites_serial валиден как list.

### D19. «В любимые фильмы» из меню карточки (FR-26)

- Клиент: injectKinoriumItems — пункт {title:'В любимые фильмы', where:'kinorium_fav'} после kinorium_delete; kinoriumMenuAction: where kinorium_fav → request(POST, 'favorite', {movie_id: kid, is_serial, add:true}); is_serial из TMDB-матча карточки (method tv → true); Noty по результату (ok/already/ошибка через handleErr); styleKinoriumBlock: n=min(kids.length,6), --last у i===5.
- Сервер: KinoriumClient.AddItemToCollectionAsync(movieId, add, objType, collectionId, cookie) → POST upstream addItemtoCollection/removeItemfromCollection; ListCollectionAsync(objType, objId, cookie) для fallback-резолва; Controller [Route kinorium/favorite]: AuthGate → parse body (movie_id>0, is_serial bool?, add bool?) → objType = is_serial?serial:movie → ulistId = ResolveFavoritesUlistId ?? ListCollection(special=favorites) → Add/Remove → ответ {ok:true, already?} (коды 115/116 → already:true); ошибки upstream как в SetStatus.
- Тесты: plugin.test.js (пункт меню +路由 + POST favorite); lists.test.js/compile не нужны клиент; compile_check обязателен (сервер); integration test_lists.py секция [10]: add → favorites содержит kid → remove → не содержит; 400; SKIP без cookie.

### D18. Мобильный вход и закрытие (FR-25)

- FAB: создаётся в start() компонента (только list=future + touch-детект), fixed right:0 top:50% translateY(-50%), .kinorium-fab (3.2em, rgba(0,0,0,.6), #2e9bcb, border-radius .8em 0 0 .8em, z-index 30); click+touchend → kinoriumOpenDrawer (идемпотентно: openFlag). Удаление в pause()/destroy() вместе с триггером (тот же хук).
- Тап вне панели: в kinoriumOpenDrawer — openTs=Date.now(); document.addEventListener('click', onOutside, true): если Date.now()-openTs<350 → ignore; если e.target.closest('.kinorium-drawer') → ignore; иначе kinoriumCloseDrawer(). Слушатель снимается в close/pause/destroy (без утечек). На ТВ/десктопе тоже работает (клик мышью вне панели).
- Плитка «Меню»: overlay.addEventListener('touchend', open) помимо click (open идемпотентен — второй вызов no-op).
- CSS: .kinorium-drawer{max-width:90vw}; .kinorium-fab{...}.
- Тесты (plugin.test.js vm-стабы): FAB создаётся при touch+future / НЕ при done / НЕ при non-touch; тап FAB → панель; тап вне (>350мс) → закрытие; тап вне (<350мс) → игнор; тап по опции панели → не закрывает ngoài apply.

### D17. Двухуровневое правое меню + конец-сетки триггер + тип-фильтр (FR-23/FR-24)

- Head-кнопки FR-20/21 удаляются (код+тесты+CSS-хвосты); состояние списка (years/order/type) живёт в том же модульном state.
- Панель: уровень 1 — два пункта («Фильтрация», «Сортировка») с текущим состоянием в лейбле; уровень 2 — опции соответствующей секции (для «Фильтрация»: подсекции «Годы» и «Тип»; ✓ на текущих); Enter применяет (replace) и закрывает; Back/Esc — вверх/закрытие + возврат фокуса; навигация Up/Down единым списком видимых опций.
- Триггеры панели: (1) псевдо-карточка «≡ Меню» в конце сетки (page==total_pages → append pseudo-element в results; cardRender-хук рисует её и подменяет onEnter на открытие панели; клик мыши = hover:enter); (2) правый ввод у края с кодами {39, 22, 5} + ignore repeat (как FR-22, набор расширен).
- Тип-фильтр: прокси full-scan (см. contracts §1 `type`): cold-стоимость ceil(total/50) upstream-вызовов через Gate (1/с) — клиентский таймаут 15 с покрывает; повторные запросы — кэш listscan + lists; integration-тесты: type=movie → все items is_serial=false и total==count(is_serial=false по scan); type=serial — зеркально; type=all — как без параметра.
- Тесты: чистые (уровни панели/лейблы состояния/псевдо-элемент results), plugin.test.js (удаление head-кнопок, два уровня, конец-сетки триггер, apply+replace), lists.test.js (type-параметры URL/кэш-ключей).

### D16. Правое выезжающее меню у правого края (FR-22)

- Триггер: document keydown (capture) на экране kinorium_list(future): key ArrowRight/Enter? — ТОЛЬКО правый ввод (ArrowRight; TV right-код через Lampa Controller не перехватываем — слушаем document keydown как диалог оценки) при условии края: (a) сфокусированный элемент (.focus в scroll-контейнере) — последняя .card коллекции, ИЛИ (b) scrollLeft+clientWidth >= scrollWidth - 4px. Тогда открыть панель.
- Панель: собственный DOM (fixed right, transform translateX(100%)→0, transition .25s, фон rgba тёмный Lampa, секции-заголовки + опции .selector); фокус-менеджмент собственный (idx + класс focus), как в kinRate-диалоге: keydown Up/Down/Enter/Back/Left/Esc; Enter → применить (years/order) → Activity.replace (существующий механизм kinoriumApplyListState/ReplaceParams) → закрыть; Back/Left/Esc → закрыть, вернуть фокус сетке (Lampa.Controller.toggle/фокус на прежний элемент).
- Во время панели: свой keydown-хендлер с stopPropagation+preventDefault (сетка не листается); при закрытии — снять.
- Head-кнопки остаются (быстрый доступ мышью); панель дублирует те же Select-опции (чистые функции yearDecadeRange/ORDER_FILTERS уже есть).
- Тесты: чистые функции триггера (edge-detection по focused-index/scroll-метрикам — чистая `isRightEdge(focusIndex, totalCards, scrollMetrics)`), поведение панели (открыть/закрыть/применить) в plugin.test.js vm-стабах.

### D15. Сортировка по годам (FR-21)

- Upstream (проверено живьём 28.12.2026): `order=year` → новые первыми (2028, 2027…), `order=-year` → старые первыми (1973, 1976…), `order=date` → дата статуса (default сайта). Прокси валидирует allowlist {date, year, -year} (400 иначе), пробрасывает в StatusListByFilterAsync; кэш-ключ += суффикс order.
- UI: вторая head-кнопка (иконка сортировки) экрана kinorium_list (только future) → Select из трёх опций → Activity.replace({..., order, years_min, years_max}); метка в заголовке («· год ↓» / «· год ↑» / без метки при date). Комбинация с фильтром годов сохраняется (оба параметра в replace).

### D14. Фильтр по годам «Буду смотреть» (FR-20)

- Upstream: `getStatusList` принимает `years_min`/`years_max` (проверено живьём: 371 → 146/12/67) — фильтрация СЕРВЕРНАЯ, пагинация и total корректны; прокси пробрасывает параметры (валидация 1900–2100), кэш-ключ += суффикс годов.
- UI: кнопка-фильтр в `.head__actions` экрана `kinorium_list` (инлайн-svg, hover:enter/click как у ядровых head-кнопок) только для list=future; клик → Lampa.Select (Все годы / десятилетия / Раньше) → `Lampa.Activity.replace({component:'kinorium_list', list, title, years_min, years_max})` → новый instance с фильтром; заголовок += «· 2020-е» и т.п.; сброс фильтра → replace без параметров.
- Фильтр не персистится (stateless-модуль, FR-18-политика кэшей); повторное открытие списка — без фильтра.

### D13. Постеры сетки — TMDB через ядровый Lampa.TMDB.image (FR-19)

- Ядро (app.min.js): `TMDB.image(url)` строит URL `image.tmdb.org/<path>` и при `Storage.proxy_tmdb`+`tmdb_proxy_image`/`IMG.current()` — через пользовательский прокси; `TMDB.api()` уважает `tmdb_proxy_api`. Плагины НЕ хардкодят image.tmdb.org — зовут ядровый хелпер.
- Реализация: grid рендерится сразу с poster_url (CDN Кинориума); фоновый резолв kid→TMDB пачками (батчи ~8, без блокировки рендера) по текущей странице; при матче — подмена img src на Lampa.TMDB.image(poster_path, w500-размер сверить с ядровыми category-карточками); кэш kinorium_card_map (+poster_path); негатив 7 дн; fallback — CDN Кинориума (тихо).
- Побочный эффект: prefetch-маппинг делает клики (D10) мгновенными при cache-hit.

### D10. Маппинг TMDB: поиск → скоринг → авто/кандидаты/Noty

- Предпосылки: внешних ID у Кинориума НЕТ (проверено: `movieTooltip` v=5, SSR+JSON-LD, IMDb-блок — не ссылка) → единственный путь — поиск TMDB по названию. В элементах списков год ЕСТЬ (int|null, §2.12: `.item__name-orig` / `filmList__small-text` / `alt` постера) → правило «год ±1» применяется когда год ИЗВЕСТЕН (item.year либо `kinorium_card_map` при повторных открытиях).
- Механизм: TMDB multi-search (`query=<name>`); результаты — `.type`/`.media_type` (movie|tv), `id`, `title`/`name`, `release_date`/`first_air_date`. Точный публичный API для плагина (`Lampa.Api.sources.tmdb.search` vs `TMDB.search`) — dev подтверждает в `app.min.js` (якорь: модуль TMDB, `search: function search(params, oncomplete)`).
- Скоринг — **чистые функции** (dual-mode ядро, инвариант 5): `scoreTmdbCandidates(item, results)` / `pickBestTmdb(item, results)`:
  1. точное совпадение = **оригинальное (английское) название + год** (запрос пользователя 28.12.2026): `normalizeName(item.name_orig || item.name)` == `normalizeName(candidate.original_title || candidate.title)` (у иностранных работ оригинальное = английское название, у отечественных — русское, т.е. name) **И** годы равны (год кандидата из release_date/first_air_date; если `item.year` null — НЕ сильный матч, идёт в кандидаты); **+** совпадение типа (`is_serial ↔ tv`, иначе movie) → **сильный матч (автооткрытие)**;
  2. частичное совпадение названия / `original_title` — кандидат;
  3. год ±1 — бонус, не фильтр (когда годы не совпадают или неизвестны);
  4. tie-break — popularity.
  Запрос поиска: `name_orig || name` (оригинальное название индексируется TMDB лучше); при 0 результатов — повтор по `name`.
- Ветвления: ровно один сильный матч → **автооткрытие**; несколько кандидатов → **топ-5** (`Lampa.Select`: название+год+тип) → push; ни одного → **Noty** «Не найдено в TMDB: <name>» + негативный кэш (7 дней).
- Открытие: `Lampa.Activity.push({url:'', component:'full', id:<tmdb_id>, method:'movie'|'tv', source:'tmdb'})` — **`source:'tmdb'` явно** (в ru-локали ядро местами prefers `cub` — cub НЕ трогаем). Параметр `card` не передаём — ядро грузит карточку само.
- Кэш `kinorium_card_map` (data-model §3.2): LRU 200 / TTL 30 дней / негатив 7 дней — паттерн `kinorium_id_map` (`client/kinorium.js` ~строки 92–96: `CAP_MAP=200`, `TTL_MAP=30д`).

### D11. Кэши и `init.conf` (additive)

| Кэш | Ключ | TTL | Обоснование |
|---|---|---|---|
| Сервер: списки | `kinorium:lists:<fp8>:<list>:<page>:<perpage>` | `cache.lists_min`, default **10** | списки меняются реже истории (5 мин): 10 мин срезают ~2× upstream-вызовов за сессию просмотра (27 страниц «Просмотрено»); очередь `Gate` глобальна (1 запрос/с) — кэш главная мера вежливости; ошибки НЕ кэшируются |
| Сервер: collcache | `kinorium:collcache:<fp8>` | `cache.collcache_min`, default **360** (6 ч) | состав коллекций пользователя меняется редко; выровнено с movie-кэшем (6 ч) |
| Клиент: карта карточек | `kinorium_card_map` (Storage) | LRU 200 / TTL 30 дн / негатив 7 дн | повторные открытия не дёргают TMDB; паттерн `kinorium_id_map` |
| Клиент: количество | `kinorium_lists_meta` (Storage) | TTL 10 мин | экран выбора: 3 вызова `perpage=1` — не чаще раза в 10 мин |

`init.conf`: новые **опциональные** поля `cache.lists_min`/`cache.collcache_min` (дефолты — в `ModuleConf.CacheConf`: работа НЕ требует правки `init.conf`; hot-reload через `EventListener.UpdateInitFile`). Изоляция fp8 — базовый contracts §1.4; зеркало формата ключа — чистая функция `cacheKey()` в `client/kinorium.js` (паттерн базового проекта).

### D12. Версия 2.29, миграция, откат

- `KINORIUM_PLUGIN_VERSION` → `'2.29 (28.12.2026, «Списки Кинориума в меню»)'` (~строка ~433 `client/kinorium.js`; диагностика через console-маркер — AGENT.md).
- **Миграций НЕТ** (наследование NFR-4/базовый data-model §0): всё additive — новый маршрут, новые Storage-ключи (`kinorium_card_map`, `kinorium_lists_meta`), новые серверные ключи кэша, опциональные поля `init.conf`. `/kinorium/history`, существующие ключи/маршруты/форматы — **инвариантны** (регрессия SC-15).
- Откат — базовый `plan.md` §5: плагин — `customPlugins status:0` (~1 с, без рестарта); модуль — `enable:false` + рестарт. Новые маршруты покрыты WAF `limit_map ^/kinorium/` (`ModInit.cs` — правки не требуются).
- Политика комментариев (как v2.27/v2.28): русские комментарии с маркерами «(v2.29, 28.12.2026)» и обоснованием неочевидных решений (опечатка `nextPageReuest`, `source:'tmdb'`, `perpage≤50`, fallback `collcache`); коммит — `v2.29: <суть>` (задача L4.3).

## 3. Этапы работ (детали — фича-`tasks.md`)

| Этап | Содержание | Готово когда |
|---|---|---|
| 0. Фикстуры | координатор: реальные фрагменты future/done/myCollection + `collection_cache` (L0) | фикстуры в `client/test/fixtures/`, без cookie |
| 1. Сервер | `ListParser.cs`, методы клиента, маршрут Controller, ModuleConf, `test_lists.py` (L1) | код готов, reviewer одобрил; компиляция — на деплое (logs) |
| 2. Клиент | меню, два компонента, маппинг, версия 2.29, `lists.test.js` (L2) | `node --check`/`node --test` зелёные |
| 3. Ревью | diff против инвариантов (L3) | вердикт «одобрено» |
| 4. Деплой+live+доки | `deploy.sh`, smoke-чеклист, commit+push, README/AGENT, синк мака (L4) | SC-10..SC-15 зелёные |

Порядок жёсткий: 0 → 1 → 2 → 3 → 4 (деплой — только координатор/ops).

## 4. Риски и митигации

| Риск | Вероятность | Влияние | Митигация |
|---|---|---|---|
| **Изменение неофициальных upstream-контрактов** (`getStatusList` с фильтром, `myCollection`, `collection_cache` — публичного API у Кинориума нет) | средняя | высокая | вся интеграция — `KinoriumClient`+`ListParser` (инвариант 3); контракты зафиксированы (§2.9–§2.12); фикстуры координатора (L0); integration-тесты падают первыми (до пользовательных жалоб); быстрая правка 1–2 файлов |
| Промахи поиска TMDB: русское название «Дюна: Часть третья» vs `original_title`/`title` TMDB; ремейки/однофамильцы | средняя | средняя | multi-search + скоринг (D10) + негативный кэш; Noty вместо неверной карточки (NFR-10); ограничение задокументировано (внешних ID у Кинориума нет — проверено 28.12.2026) |
| Пустой favorites (текущее состояние, count=0) | — (факт) | низкая | NFR-8: `200 total=0` + спокойный UX; SC-14 |
| Большие списки (1334 → 27 страниц × 50) | средняя | низкая | пагинация + кэш 10 мин; без фоновой синхронизации; `Gate` — глобальная очередь |
| Дрейф/потеря `ulist_id` (collcache) | низкая | средняя | per-fp8 резолв (D8); повторный резолв при «Неверный запрос» (1 раз); TTL 6 ч |
| Отличия API ядра Lampa: опечатка `nextPageReuest` (подтверждена в `app.min.js`), deprecated-warning `InteractionCategory`, механизм вызова TMDB | низкая | средняя | уточнено по `app.min.js` (28.12.2026: опечатка — в ядре; формат `{secuses, page, results}` — kinopoisk.js); образец kinopoisk.js; fallback D9 (собственная сетка) |
| Постер-CDN `ru-images-s.kinorium.com` недоступен / нет `src` | низкая | низкая | `poster_url` может быть null; `InteractionCategory` деградирует (placeholder); список работает |
| Storage переполнен/недоступен | низкая | низкая | существующий паттерн: плагин работает без кэшей (доп. вызовы прокси/TMDB; базовый contracts §7.1) |

## 5. План верификации

1. **Юнит-тесты** (`node --test client/test/`, новый `client/test/lists.test.js`): `scoreTmdbCandidates`/`pickBestTmdb` (точный матч → авто; несовпадение типа → отказ; неоднозначность → топ-5; пустая выдача → null; год ±1 при известном годе; `normalizeName`), `kinorium_card_map` LRU/TTL/негатив, `kinorium_lists_meta` TTL. Внешний upstream НЕ дёргается (инвариант 5). DoD: 0 падений на VM.
2. **Integration** (`tests/integration/test_lists.py`, read-only; cookie из env `KINORIUM_TEST_COOKIE`): три списка → 200 + поля + totals (371/1334/favorites ≥ 0); без заголовка → 401; `list=xxx`/`perpage=51`/`page=0` → 400; пустой favorites → 200 total=0; **регрессия**: `/kinorium/history` — формат инвариантен (`test_proxy.py` зелёный). DoD: `python3 -m py_compile` чистый; прогон на VM после деплоя — exit 0.
3. **Live-smoke чеклист** (фича-`tasks.md` L4.2; дополнение в `tests/SMOKE.md`): (1) логи `compilation kinorium` → `loaded module: kinorium`, 0 ошибок; (2) `curl 127.0.0.1:80/kinorium/lists/future` (с cookie-заголовком) → total=371±; (3) `lists/done` → 1334±; (4) `lists/favorites` → 200 (0 или фактический); (5) браузер: меню → плитки (количества) → сетка → пагинация; (6) **карточка фильма** — автооткрытие; (7) **карточка сериала** — открытие, `method='tv'`; (8) неоднозначность → топ-5; (9) не найдено → Noty; (10) пустой favorites — спокойное состояние; (11) без авторизации → Noty «Войдите в Кинориум (настройки)»; (12) регрессия: история/бейджи/рейтинги/вход/триггер «Смотреть».
