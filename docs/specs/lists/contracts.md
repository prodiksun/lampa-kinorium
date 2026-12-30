# Списки Кинориума в меню Lampa — контракты (v2.29)

Проект: `lampa-kinorium` · Фича: v2.29 «Списки Кинориума в меню Lampa» · Дата: 28.12.2026 · Автор: субагент **spec** · Статус: готово к ревью · Входы: фича-`spec.md`, `plan.md`, `data-model.md`; базовый `contracts.md`

Соглашения (§1.1 базового: same-origin, JSON, таймауты), формат ошибок (§1.2 базового), изоляция кэшей по fp8 (§1.4 базового), покрытие инвариантов (§7 базового) — **наследуются**, не дублируются. Настоящий документ additive: новый эндпоинт (§1), новые upstream-контракты (§2.9–§2.12 — продолжение нумерации базового §2), плагин↔прокси (§3), дополнение покрытия инвариантов (§4).

## 1. Новый эндпоинт `GET /kinorium/lists/{list}` (дополнение базового §1.3)

### 1.1 Параметры

| Параметр | Тип | Обяз. | Ограничение |
|---|---|---|---|
| `list` (path) | string | да | строго `future` \| `done` \| `favorites` \| `favorites_serial` (FR-27, «Любимые сериалы»; строчные; сервер нормализует Trim/ToLowerInvariant — регистр не ошибка, клиент всегда шлёт строчные); иначе → `400 invalid_params` |
| `page` (query) | int | нет | ≥ 1, default **1** |
| `perpage` (query) | int | нет | 1–**50**, default **50** (максимум upstream 50 — проверено 28.12.2026; NFR-9) |
| `type` (query) | string | нет | фильтр типа контента (FR-24): `all` (default) \| `movie` \| `serial`; применим к future/done; upstream НЕ фильтрует по типу (проверено) — прокси full-scan + фильтрация по is_serial + честный total; кэш full-списка `kinorium:listscan:<fp8>:<list>:<type>` (TTL lists_min), кэш lists-ответа += `:<type>` |
| `order` (query) | string | нет | сортировка (FR-21): `date` (default, дата статуса) \| `year` (новые первыми — проверено живьём: 2028, 2027…) \| `-year` (старые первыми: 1973, 1976…); прочие значения → 400 invalid_params. Применима к future/done; для коллекций favorites/favorites_serial игнорируется |
| `years_min` / `years_max` (query) | int | нет | 1900–2100; фильтр по годам (FR-20). Прокси передаёт их upstream как `years_min`/`years_max` (проверено живьём 28.12.2026: future 371 → 2020-е 146, 2026 12, 2000-е 67). Применимы к `future`/`done` (тот же getStatusList); для коллекций `favorites`/`favorites_serial` (myCollection) игнорируются. Некорректные значения → 400 invalid_params |

Авторизация: data-эндпоинт — обязателен заголовок `X-Kinorium-Auth` (базовый §1.1): нет/пуст → `401 auth_required`. Поведение плагина: явный клик по меню «Кинориум» без авторизации → Noty «Войдите в Кинориум (настройки)» (FR-14); фоновые вызовы → тихий режим (базовый §7.1).

### 1.2 Ответ 200

```jsonc
{
  "ok": true,
  "list": "future",                 // эхо параметра
  "total": 371,                     // future/done: result.total (upstream); favorites: result.count (myCollection)
  "page": 1,
  "perpage": 50,
  "items": [
    {
      "movie_id": 10933834,         // int > 0 (data-movieId)
      "name": "Дюна: Часть третья", // string (data-movieName; fallback — title ссылки a.poster)
      "name_orig": "Dune: Part Three", // string|null — ОРИГИНАЛЬНОЕ название (.item__name-orig / filmList__small-text, текст до года); у отечественных/нет → null
      "poster_url": "https://ru-images-s.kinorium.com/movie/180/10933834.jpg?1793678715", // string|null (img src внутри .posterWrap)
      "status": "future",           // string (data-status; fallback — класс status_*)
      "rating": null,               // int 1–10 | null (data-rating; пусто → null)
      "is_serial": false,           // bool (data-isSerial: непустое и ≠ "false" → true)
      "is_episode": false           // bool (data-isEpisode == "true")
    }
  ]
}
```

Нормализация полей — data-model §1.1 (`KinoriumListItem`). **Поле `year`: int|null** — извлекается из HTML элемента (правила — §2.12): ПЕРВЫЙ 4-значный год (1900–2100) в `.item__name-orig small` / `filmList__small-text` / `alt` постера; у сериалов текст содержит диапазон («Ozark, 2017 — 2022») — берётся начальный год (равен TMDB `first_air_date`, на нём строится strong-матч D10); нет → null. Используется для скоринга TMDB-маппинга (plan D10); в UI опционально. Пустая выдача upstream → `items: []` (200, не 404 — базовый паттерн search).

### 1.3 Пустой список (NFR-8)

```jsonc
{ "ok": true, "list": "favorites", "total": 0, "page": 1, "perpage": 50, "items": [] }
```

**Не** `404`, **не** `auth_expired` (пустые данные ≠ протухшая сессия — базовый §1.2). Текущее состояние favorites владельца (28.12.2026): count=0 — нормально; то же для `favorites_serial` (FR-27). Плагин показывает спокойное пустое состояние (пустая сетка / Noty «Список пуст»).

### 1.4 Ошибки (формат — базовый §1.2, единый)

| HTTP | `code` | Когда (специфика эндпоинта) |
|---|---|---|
| 400 | `invalid_params` | `list ∉ {future, done, favorites, favorites_serial}`; `page < 1`; `perpage < 1` или `> 50`; не-цлые значения |
| 401 | `auth_required` | нет заголовка `X-Kinorium-Auth` |
| 503 | `disabled` | модуль `enable:false` |
| 503 | `auth_expired` | только при HTTP 401 upstream ИЛИ явном маркере сессии (базовый §1.2, W2-ревью); 403/HTML — НЕ auth_expired |
| 502 | `upstream_error` | ошибка upstream; «Неверный запрос» (myCollection) в т.ч. после повторного резолва `collcache` (plan D8); не-JSON/HTML; `ListParser` на неожиданном HTML |
| 504 | `upstream_timeout` | нет ответа за `timeout_sec`; ретраи ≤1 (базовый FR-9) |
| 429 | `rate_limited` | WAF `limit_map ^/kinorium/` / собственный счётчик интервала |
| 500 | `internal_error` | необработанное исключение (stacktrace в логах контейнера — без секретов) |

Латентность: favorites на холодном кэше = **2 upstream-вызова** (резолв `collection_cache` + `myCollection`; при «Неверный запрос» — до 3, D8); очередь глобальная (1 запрос/с) — клиентский таймаут 15 с покрывает (базовый §1.1, M6-ревью). Худший случай (холодный кэш + «Неверный запрос» + сменившийся ulist_id) — до **4 вызовов** (probe + myCollection + re-probe + retry); покрывается тем же таймаутом (ревью 28.12.2026, non-blocking #4).

### 1.5 Кэши (дополнение базового §1.4)

- Ключ: `kinorium:lists:<fp8>:<list>:<page>:<perpage>:<ymin>-<ymax>:<order>` (суффиксы additive; пустые order → `date`) (суффикс годов additive: пустые → `-`); TTL `cache.lists_min` (default **10 мин** — обоснование: plan D11, data-model §3.1). Имя списка в ключе разделает `favorites` и `favorites_serial` (FR-27) — записи не пересекаются.
- **Инвалидация после записи (FR-26)**: успешный `POST /kinorium/favorite` удаляет ВСЕ ключи `kinorium:lists:<fp8>:favorites*` (префикс накрывает обе коллекции) + ключ карточки `kinorium:movie:<fp8>:<kid>` (паттерн W3) — иначе GET lists вернул бы устаревший состав до lists_min.
- `kinorium:collcache:<fp8>` (`ulist_id` коллекций favorites): TTL `cache.collcache_min` (default **6 ч**); повторный резолв при «Неверный запрос» (D8). Кэш ОБЩИЙ для special 'favorites' и 's_favorites' (FR-27): хранится разборный `ulist[]` ЦЕЛИКОМ, фильтр special применяется при чтении (`ListParser.FindUlistBySpecial`).
- Ошибки **не** кэшируются; `auth_expired` не кэшируется (базовый контракт). `fp8` = SHA256(cookie)[0:8]. Зеркало формата ключа — чистая функция `cacheKey()` в `client/kinorium.js` (юнит-тест изоляции — базовый паттерн).

### 1.6 `POST /kinorium/favorite` (FR-26/FR-27 — «В любимые фильмы/сериалы» из меню карточки)

Добавление/удаление объекта из коллекций «Любимые фильмы» (`favorites`) / «Любимые сериалы»
(`s_favorites`, FR-27). Upstream — `addItemtoCollection`/`removeItemfromCollection` (§2.14;
якорь — `knrm.min.js` функция I, разведано живьём 28.12.2026). Авторизация — `X-Kinorium-Auth`
(401 `auth_required` без него).

Тело запроса:

```jsonc
{
  "movie_id": 10933834,   // int > 0 — kid Кинориума; иначе 400 invalid_params
  "is_serial": false,     // bool? — default false; obj_type = is_serial ? "serial" : "movie";
                          // не-булев тип → 400 invalid_params
  "add": true             // bool? — default true; false = удаление из коллекции
}
```

Поведение:

- `ulist_id` коллекции резолвится per-user: `collection_cache` (plan D8, special `favorites` /
  `s_favorites`) → fallback `listCollection` (§2.13: `result.ulist[]` → special == нужный;
  ТОЧНОЕ совпадение — `p_favorites` и прочие special НЕ затрагиваются);
- `add:true` + `listCollection` ДО вызова показал членство (fallback-путь) → `already:true`
  БЕЗ вызова upstream (поведение сайта: функция I лишь правит UI);
- `addItemtoCollection` с code **115/116** («элемент уже в коллекции») — НЕ ошибка: успех с
  `already:true`;
- после РЕАЛЬНОЙ записи — инвалидация кэшей `lists` (обе favorites-коллекции, §1.5) и
  карточки `movie/<kid>` (паттерн W3).

Ответ 200:

```jsonc
{ "ok": true, "already": false }   // already — элемент БЫЛ в коллекции (добавление)
```

Ошибки (формат — базовый §1.2): 400 `invalid_params` (movie_id/add/is_serial);
401 `auth_required`; **404 `favorites_unavailable`** — коллекция недоступна аккаунту
(нет `ulist_id` ни в кэше, ни в `listCollection`) — человекочитаемое сообщение;
502/503/504/429 — маппинг upstream КАК у `POST status` (базовый §1.2, `MapUpstream`).

### 1.7 CORS (FR-29, режим стороннего клиента)

Все ответы /kinorium/* несут `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Headers: X-Kinorium-Auth, Content-Type`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Max-Age: 86400`; preflight `OPTIONS /kinorium/{*}` → `204` с теми же заголовками. Авторизация — per-request заголовок `X-Kinorium-Auth` (cookie устройства), не cookie-сессия: ACAO:* не даёт чужому сайту выполнить запрос от имени пользователя (cookie лежит в localStorage origin'а Lampa-инстанса). Клиент стороннего инстанса (нет own-модуля) детектит same-origin 404 и показывает один раз Noty-подсказку; корень прокси задаётся настройкой `kinorium_proxy_base` (в коде захардкоженных доменов нет — запрос пользователя 28.12.2026; корень нашего прода — `https://<lampa-host>/kinorium`).

## 2. Контракты upstream (дополнение; продолжение нумерации базового §2)

Все вызовы — базовые заголовки (шапка базового §2): браузерный `User-Agent` (из конфига), `Cookie: auth=<значение из X-Kinorium-Auth запроса>`, `X-Requested-With: XMLHttpRequest`. **Проверено живьём с IP VM 28.12.2026 (координатор). Неофициальные контракты — риск изменения (plan §4); точка интеграции единственная: `KinoriumClient.cs` + `ListParser.cs` (инвариант 3).**

### 2.9 `GET /handlers/getStatusList/` — с фильтром по статусу (списки «Буду смотреть»/«Просмотрено»)

Query-параметры:

| Параметр | Значение | Примечания |
|---|---|---|
| `filter[status][]` | `future` | `done` | URL-энкодинг: `filter%5Bstatus%5D%5B%5D=future`; сайт может передавать несколько значений — прокси передаёт одно |
| `type` | `self` | списки текущего (авторизованного) пользователя |
| `user_id` | int | парсится из cookie (`CanonicalizeCookie` + `ParseAuthUserId` — уже есть в `KinoriumClient.cs`, ~строка ~588`); **рекомендуется передавать** (сайт передаёт явно); если не парсится — параметр НЕ передаётся (upstream выводит self из cookie — проверено) |
| `mode` | `movie` | |
| `perpage` | ≤ 50 | default сайта 50; максимум 50 — проверено 28.12.2026 |
| `order` | `date` | |
| `page` | ≥ 1 | |
| `requestMode` | `onlyList` | |

Эталонный запрос (проверено 28.12.2026): `GET https://ru.kinorium.com/handlers/getStatusList/?filter%5Bstatus%5D%5B%5D=future&type=self&user_id=266976&mode=movie&perpage=50&order=date&page=1&requestMode=onlyList` → 200.

```jsonc
{ "result": {
    "total": 371,        // проверено: future=371, done=1334 (28.12.2026, user 266976)
    "page": 1, "perpage": 50,
    "html": "<div class='item user-status-list status_future'>…</div>…",  // элементы — §2.12
    "statuses": { "…": "…" }   // в v2.29 не используется
} }
```

Эталонные URL сайта: `/user/<uid>/watchlist/` (future), `/user/<uid>/ratings/?mode=movie` (done). Базовый `getStatusList` без фильтра (§2.3 базового — история) **инвариантен**; новый метод отдельный (plan D6) — `/kinorium/history` не затрагивается.

### 2.10 `GET /handlers/myCollection/` — коллекция пользователя («Любимые фильмы»)

| Параметр | Значение | Примечания |
|---|---|---|
| `collection_id` | int | числовой `ulist_id` (§2.11). **`special=favorites` НЕ принимается** — upstream отвечает «Неверный запрос» (проверено 28.12.2026) |
| `obj_type` | `movie` | |
| `page` | ≥ 1 | |
| `perpage` | ≤ 50 | дефолт сайта 50; максимум официально не документирован — принимается 50 (NFR-9) |

```jsonc
{ "result": {
    "html": "…",        // элементы — §2.12 (структура аналогична: statusWidgetData + collectionWidget; разметка постера фиксируется фикстурами — L0)
    "genres": […], "countries": […], "years": […], "obj_ids": […],   // в v2.29 не используются
    "count": 0          // total → поле total контракта §1.2
} }
```

### 2.11 `collection_cache` — скрытый див в ответе getStatusList (источник `ulist_id`)

- Расположение: внутри `result.html` **любого** ответа `getStatusList` (§2.9, также базовый §2.3): `<div class='collection_cache' style='display:none' data-cache='{…}'>…</div>`.
- `data-cache` — JSON (возможна HTML-энкодинг-обёртка; парсер — паттерн `AttrRx`: пробелы вокруг `=` допустимы):

```jsonc
{
  "ulist": [
    { "ulist_id": 749678, "obj_type": "movie", "title": "Любимые фильмы",
      "sequence": 1, "special": "favorites", "cnt": 0 }
    // … остальные коллекции пользователя
  ]
}
```

- special-ключи (владелец, 28.12.2026 — **справочно, НЕ хардкодить**): `future`=749674, `like`=749675 («Избранное»), `internet`=749676, `rewatch`=749677, **`favorites`=749678 («Любимые фильмы»)**, **`s_favorites`=749679 («Любимые сериалы», FR-27 — special списка `favorites_serial`)**, `subscribes`=15310742. ВНИМАНИЕ: `like` ≠ `favorites`; `p_favorites`/`s_favorites`/прочие special — ТОЧНОЕ совпадение, НЕ затрагивать (ListParser.FindUlistBySpecial / Controller.FindUlistIdBySpecial).
- **`ulist_id` ИННДИВИДУАЛЬНЫ для каждого пользователя**: резолвить из его же cookie (per-fp8), кэш `kinorium:collcache:<fp8>` TTL 6 ч (plan D8, data-model §3.1).
- Правила парсинга (`ListParser.ParseCollectionCache`): извлечь атрибут `data-cache` → JSON → массив `ulist[]` → найти элемент `special=='favorites' && obj_type=='movie'` → `ulist_id`. Нет элемента / парсинг не удался → favorites = пустой список (NFR-8), **не** ошибка. Риск: пустой `result.html` может не содержать `collection_cache` — fallback: повторить с ответом `done` (D8).

### 2.12 Структура элемента списков (`result.html`, §2.9/§2.10)

Реальный фрагмент (список future, скорочёно — «Дюна: Часть третья», 28.12.2026):

```html
<div class='item user-status-list status_future'>
  <span class='filmList__sequence sequence '>1</span>
  <div class="posterWrap">
    <a title='Дюна: Часть третья' href='/10933834/' rel="10933834" class='poster'>
      <div class="favorite_m_10933834 hide"><div class="favoriteIcon" title="В любимых"></div></div>
      <div class='statusWidget bookmark active' rel="10933834" data-shortcut='future' title='Буду смотреть'></div>
      <img src='https://ru-images-s.kinorium.com/movie/180/10933834.jpg?1793678715' class=''>
    </a>
    <div class='collectionWidget collectionWidgetData' rel="movie_10933834" data-obj_type='movie' data-obj_id='10933834' ...>...</div>
    <div href='/10933834/' rel="10933834" class='statusWidgetData statusWidget future'
      data-movieId = "10933834" data-movieName = "Дюна: Часть третья" data-isSerial = "" data-status = "future"
      data-rating = "" data-isNow = "" data-isEpisode=false data-timestamp = "..." data-log = "...">
      <span class='valueBg'></span>
    </div>
  </div>
</div>
```

Поля для `ListParser.cs` (правила парсинга — наследуются базового §2.4 + дополнения):

| Поле контракта | Источник | Нормализация |
|---|---|---|
| `movie_id` | `data-movieId` (fallback: `rel`/`href` у `a.poster`) | int > 0; див без `data-movieId` — **пропустить** (не падать) |
| `name` | `data-movieName` (fallback: `title` у `a.poster`) | string; HTML-entities декодировать (`&quot;` и т.п.) |
| `name_orig` | текст `.item__name-orig small` (getStatusList) / `filmList__small-text` (myCollection) ДО запятой/года | string|null: оригинальное название («Dune: Part Three», «Encanto»); год-единственное значение → null; HTML-entities декодировать |
| `poster_url` | `img src` внутри `.posterWrap` (в `a.poster`) | string|null (нет src/пусто → null); CDN `ru-images-s.kinorium.com` — публичный, без auth |
| `status` | `data-status` (fallback: класс `status_*` обёртки `.item`) | string |
| `rating` | `data-rating` | int 1–10|null (пусто → null); у элементов `done` — оценка пользователя |
| `is_serial` | `data-isSerial` | bool (непустое и ≠ "false" → true; `""` → false); fallback: span `status-list__serial_text` («Сериал») в элементе → true |
| `is_episode` | `data-isEpisode` | bool (`=="true"` → true; в реальном фрагменте **без пробелов вокруг `=`**) |
| `year` | ПЕРВЫЙ 4-значный год (1900–2100) в `.item__name-orig small` (getStatusList) / `filmList__small-text` или `alt` постера (myCollection); у сериалов — начальный год диапазона («Ozark, 2017 — 2022» → 2017 = TMDB first_air_date) | int|null |

Риски (наследуются базового §2.4): пробелы вокруг `=` в атрибутах (`data-movieId = "…"`), одинарные/двойные кавычки, HTML-entities — `ListParser` переиспользует паттерн `AttrRx` из `HistoryParser`. **Год извлекается (int|null)** — правило в таблице выше; подтверждено L0-фикстурами (28.12.2026): getStatusList — `.item__name-orig small` («Dune: Part Three, 2026», у сериалов «Ozark, 2017 — 2022»), myCollection — `filmList__small-text` и `alt` постера («Мультфильм «Энканто» (2021)»). У элементов `done` в `.posterWrap` НЕСКОЛЬКО `img` (poster1/2/3) — брать первый непустой `src`. Маркер сериала: span `status-list__serial_text` («Сериал»). `filmList__sequence`, `collectionWidget`, `favorite_*` — в v2.29 не используются. Элементы `myCollection` структурно аналогичны (`statusWidgetData` + `collectionWidget` присутствуют); разметка постера фиксируется фикстурами (L0, координатор).

### 2.13 `POST /handlers/listCollection/` — коллекции объекта и членство (FR-26/FR-27)

Form-urlencoded: `obj_type` (`movie`|`serial`), `obj_id` (kid Кинориума). Ответ:

```jsonc
{
  "result": {
    "ulist": [ { "ulist_id": 749678, "special": "favorites", "title": "…", … }, … ],  // коллекции пользователя
    "items": { "10933834": [749678, 749675] }   // <obj_id> → ulist_id-коллекции, где лежит объект
  }
}
```

Использование (только `POST /kinorium/favorite`): (a) FALLBACK-резолв `ulist_id` — если
`collection_cache` не отдал special (`favorites`/`s_favorites`); (b) проверка членства ДО
`addItemtoCollection` при `add:true` (fallback-путь) → `already:true` без вызова upstream.
Точное совпадение special (OrdinalIgnoreCase); `p_favorites` и прочие — НЕ затрагиваются.
Разведано живьём 28.12.2026 (координатор, `knrm.min.js` функция I).

### 2.14 `POST /handlers/addItemtoCollection/` и `POST /handlers/removeItemfromCollection/` — запись в коллекцию (FR-26/FR-27)

Form-urlencoded (обе; remove — зеркало add):

| Параметр | Значение |
|---|---|
| `obj_type` | `movie` \| `serial` (по is_serial объекта) |
| `obj_id` | kid Кинориума |
| `collection_id` | ЧИСЛОВОЙ `ulist_id` (§2.11/§2.13; `special=` НЕ принимается — как myCollection §2.10) |
| `current_collection_id` | пустая строка (сайт шлёт именно так) |

Ответ: успех — `code` 0/отсутствует; **«уже в коллекции» — code 115 или 116** (элемент в
коллекции уже есть; сайт лишь правит UI) — прокси считает это УСПЕХОМ с `already:true`
(`EnsureJsonCollection` в `KinoriumClient.cs`: code 115/116 — не ошибка, даже с полем error;
code может быть на верхнем уровне или внутри `result`). Иной error/code — маппинг как у
`setStatus` (базовый §1.2: `auth_expired`/`upstream_error`/`upstream_timeout`/`rate_limited`).
Разведано живьём 28.12.2026 (координатор, `knrm.min.js` функция I).

## 3. Плагин ↔ прокси (дополнение базового §3)

| Событие в Lampa | Вызов прокси | Условие |
|---|---|---|
| Меню «Кинориум» (`hover:enter`) | — (клиент) | нет `kinorium_auth` → Noty «Войдите в Кинориум (настройки)»; есть → `Activity.push` компонент `kinorium` (FR-14) |
| Построение экрана выбора (компонент `kinorium`) | `GET /kinorium/lists/{list}?perpage=1` × 4 (`future`, `favorites`, `favorites_serial`, `done`) — только fg (нет записи меты) либо bg (>FRTTL_META_REFRESH=1ч / инвалидация мутацией); плитки рендерятся сразу, количество СРАЗУ из `kinorium_lists_meta` (FR-30 stale-while-revalidate: show всегда, fetch fg/none/bg по плану); серверный кэш 10 мин (FR-15; FR-27 — 4-я плитка «Любимые сериалы» СРАЗУ ПОСЛЕ «Любимых фильмов») |
| Клик плитки | — | `Activity.push({url:'', component:'kinorium_list', list:'future'|'favorites'|'favorites_serial'|'done', title:'Буду смотреть'|'Любимые фильмы'|'Любимые сериалы'|'Просмотрено'})` |
| Пагинация сетки (`nextPageReuest` — имя метода ядра с опечаткой, подтверждено в `app.min.js`) | `GET /kinorium/lists/<list>?page=<N>&perpage=50` | через существующий `request()` (`client/kinorium.js` ~строка 742`): `X-Kinorium-Auth` проставляется автоматически, клиентская очередь ≤ 1 параллельный, таймаут 15 с (базовый §3) |
| Клик по элементу сетки | — (клиентский маппинг, D10) | `kinorium_card_map` → при промахе TMDB search → автооткрытие / топ-5 / Noty (FR-17); дефолтное открытие карточки ядра для объекта без tmdb id НЕ должно срабатывать |
| Открытие карточки | — | `Lampa.Activity.push({url:'', component:'full', id:<tmdb_id>, method:'movie'|'tv', source:'tmdb'})` — `source` явно `tmdb` (D10) |
| Меню «Избранное» карточки → «В любимые фильмы/сериалы» (`kinorium_fav`) | `POST /kinorium/favorite` `{movie_id, is_serial, add:true}` (FR-26/FR-27) | kid+is_serial из `kinorium_id_map` (расширен полем is_serial); заголовок пункта — по `media_type` карточки; Noty: «добавлено в любимые фильмы/сериалы» / «уже в любимых»; успех → инвалидация клиентского кэша списков favorites (FR-28) |

Правила вызова — наследуются базового §3: таймаут XHR 15 с; ≤ 1 параллельного запроса к `/kinorium/*`; при `5xx/timeout` — молчаливая деградация (Noty — 1 раз/сессию, базовый §7.1); при `401 auth_required` фоновых вызовов — тихий режим.

## 4. Покрытие инвариантов (дополнение базового §7)

### 4.1 Деградация вместо падения (строки к матрице базового §7.1)

| Сбой | Прокси | Плагин | Lampa в целом |
|---|---|---|---|
| Нет авторизации на `lists` | `401 auth_required` | явный клик → Noty «Войдите в Кинориум (настройки)»; фоновые вызовы — тихий режим | без изменений |
| Пустой favorites / нет элемента `ulist` / нет `collection_cache` | `200 {total:0, items:[]}` | спокойное пустое состояние (пустая сетка / Noty «Список пуст») — NFR-8 | без изменений |
| myCollection «Неверный запрос» после резолва `ulist_id` | повторный резолв `collcache` 1 раз (D8) → если снова ошибка: `502 upstream_error` | Noty «Kinorium временно недоступен» (1 раз/сессию); экран выбора работает (другие списки) | без изменений |
| Промах/неоднозначность поиска TMDB | — | Noty «Не найдено в TMDB: <name>» + негативный кэш 7 дней; список остаётся открыт — NFR-10 | без изменений |
| Upstream изменил формат элементов списков | `ListParser` на неожиданном HTML → `502 upstream_error` (не 500); битые дивы пропускаются | список деградирует (ошибка/пусто); история/бейджи/рейтинги не затрагиваются | без изменений |
| Storage переполнен/недоступен | — | плагин работает без кэшей `card_map`/`lists_meta` (доп. вызовы прокси/TMDB) | без изменений |

### 4.2 Миграции / схема данных

Новых таблиц/колонок нет (наследование базового §7.2). Всё additive: новый маршрут, новые JSON-формы (§1), новые Storage-ключи (`kinorium_card_map`, `kinorium_lists_meta` — data-model §3.2–3.3), новые серверные ключи кэша (§1.5), опциональные поля `init.conf` (§2.1 data-model). `/kinorium/history` и существующие ключи/форматы — **инвариантны** (регрессия SC-15; `test_proxy.py` зелёный).

### 4.3 Безопасность секретов

Cookie — per-request как прежде (`X-Kinorium-Auth`); эндпоинт `lists` новых секретов НЕ добавляет. Записи `collection_cache`/`ulist` (id/названия коллекций пользователя) — не секреты; в логах — только fingerprint (базовый §7.3). Фикстуры: инвариант 7 + прецедент W4 (приватный репозиторий) — реальные данные допустимы, **cookie в фикстурах/логах/тестах НЕТ** (integration-cookie — только env `KINORIUM_TEST_COOKIE`). Review-чек: `git grep -iE "ukey|signature"` — пусто (базовый SC-9); `ulist_id` не захардкожен (per-fp8 резолв).

### 4.4 Тесты (строки покрытия — дополнение базового §7.4)

| Сценарий | Unit (`client/test/lists.test.js`, `node --test`) | Integration (`tests/integration/test_lists.py`, read-only) | Manual smoke |
|---|---|---|---|
| Скоринг маппинга `scoreTmdbCandidates`/`pickBestTmdb` (точный → авто; несовпадение типа; неоднозначность → топ-5; пустая выдача; год ±1 при известном годе) | да | — | да (SC-12/13) |
| `kinorium_card_map`/`kinorium_lists_meta`: LRU + TTL + негатив | да | — | — |
| списки: четыре списка (200 + поля + totals; favorites_serial — FR-27); пустой favorites → total=0 | — | да | да (SC-10/14) |
| списки: `400` (неверный `list`/`page`/`perpage`), `401` (без заголовка) | — | да | да (SC-15, без авторизации) |
| `ListParser` на реальных фрагментах (сервер) | — (C# — node-тесты неприменимы) | да (через живые эндпоинты; фикстуры — L0) | — |
| резолв кэша коллекций (favorites: collcache → myCollection) | — | да (через `lists/favorites`) | — |
| регрессия `/kinorium/history` | — | да (`test_proxy.py` — существующий) | да (SC-15) |

Внешний upstream в юнит-тестах клиента НЕ дёргается (инвариант 5). Integration — против live-прокси (контур VM), read-only по умолчанию; секция [10] `test_lists.py` (favorite, FR-26/FR-27) — write-часть ТОЛЬКО с `--write` (инвариант 5), самовосстанавливающийся + restore в finally; клиентский кэш страниц списков `kinorium_list_cache` (FR-28) — чистые юнит-тесты `createListCache` (hit/stale, LRU items/bytes, trimItem, evictByLists, quota-повтор, выключение).

### 4.5 Документация

Фича-`tasks.md` L4.4: `README.md` + `AGENT.md` (корень проекта) — раздел v2.29 (списки, эндпоинт `lists/{list}`, маппинг kid→TMDB, кэши, диагностика через console-маркер версии плагина). Документация lampac — НЕ требуется (изменений ядра Lampa/lampac нет, NFR-7).
