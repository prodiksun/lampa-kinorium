# Интеграция Кинориума в Lampa/Lampac — контракты (contracts.md)

Проект: `lampa-kinorium` · Дата: 25.12.2026 · Автор: субагент **spec** · Входы: `spec.md`, `plan.md`, `data-model.md`

Статус: готово к ревью. Раздел 7 — обязательное покрытие инвариантов проекта (деградация, секреты, миграции/схема, форматы ошибок, тесты, документация).

## 1. REST-контракт прокси `/kinorium/*` (модуль Lampac `kinorium`)

### 1.1 Общие соглашения

- База: `https://<lampa-host>/kinorium/…` (same-origin для веб-клиента; с VM — `http://127.0.0.1:80/kinorium/…`). CORS не требуется (plan D1).
- Таймауты (M4; M6-ревью 25.12.2026): клиентский XHR — **15 с** (§3); серверный upstream-вызов — `timeout_sec` (дефолт 5, init.conf от deploy.sh), ретраи ≤1 → суммарно ≤ ~10–12 с (NFR-2). Очередь upstream ГЛОБАЛЬНАЯ (1 запрос/с на все устройства): при мультиюзерной нагрузке и холодных кэшах открытие карточки = 3-4 upstream-вызова (search + enrich + movie) — клиентский таймаут 15 с покрывает очередь; серверный ретрай после таймаута клиента не доставляется (осознанное расхождение).
- Все ответы — `application/json; charset=utf-8`.
- Успех: `{ "ok": true, …поля эндпоинта }`.
- Ошибка: см. §1.2. Поле `ok` присутствует всегда — клиенту не нужно парсить HTTP-текст.
- Авторизация прокси: **отсутствует** (закрытый контур: доверенная сеть без WAF, как остальные модули lampac — AGENT.md lampac §10). Доступ к `/kinorium/status` (POST) и `/kinorium/status/delete/{id}` — из этой же сети; предупреждение в README.
- **STATELESS-авторизация устройств (мультипользовательский режим, 25.12.2026)**: сервер НЕ хранит cookie Кинориума. Каждое устройство входит само (`POST /kinorium/login` — §1.3) и хранит cookie в `Lampa.Storage` браузера (`kinorium_auth`), неся её в заголовке **`X-Kinorium-Auth: <значение cookie auth>`** каждого data-запроса (`search`, `movie`, `history`, `POST status`, `POST status/delete/{id}`). Нет/пуст заголовок → `401 auth_required`. `health` и `login` — публичные (без заголовка). Значение cookie канонизируется сервером (urlencoded JSON / сырой JSON / form-стиль → urlencoded JSON, §2).
- Все параметры — query (GET) или JSON-body (POST). Числа — int, без leading zeros.

### 1.2 Формат ошибок и коды

```jsonc
{
  "ok": false,
  "error": {
    "code": "auth_expired",          // машинный код (стабильный контракт)
    "message": "Сессия Кинориума истекла — войдите заново",  // ru, для человека
    "details": null                  // опц.: доп. контекст (id запроса и т.п.), без секретов
  }
}
```

| `code` | HTTP | Когда | Поведение плагина (матрица — §7.1) |
|---|---|---|---|
| `invalid_params` | 400 | невалидные/отсутствующие параметры (пустой `str`, `rating` вне 1–10, неизвестный `status`) | не показывать, лог в консоль |
| `not_found` | 404 | фильм не найден в Кинориуме (поиск пуст ИЛИ `movie/{id}` не отвечает) | скрыть рейтинг, кэшировать негатив |
| `favorites_unavailable` | 404 | только `POST /kinorium/favorite` (v2.29 FR-26/FR-27): коллекция «Любимые фильмы»/«Любимые сериалы» недоступна аккаунту — нет `ulist_id` ни в `collection_cache`, ни в `listCollection` (фича-контракты §1.6) | Noty с человекочитаемым сообщением (действие пользователя, не фоновый вызов) |
| `favorites_unavailable` | 404 | только `POST /kinorium/favorite` (v2.29 FR-26/FR-27): коллекция «Любимые фильмы»/«Любимые сериалы» недоступна аккаунту — нет `ulist_id` ни в `collection_cache`, ни в `listCollection` (фича-контракты §1.6) | Noty с человекочитаемым сообщением (действие пользователя) |
| `auth_required` | 401 | data-эндпоинт без заголовка `X-Kinorium-Auth` (устройство не авторизовано) | **тихий режим**: скрыть рейтинг/бейдж/кнопку/меню, БЕЗ Noty |
| `disabled` | 503 | модуль выключен (`enable:false`) | тихая деградация (без уведомления) |
| `auth_expired` | 503 | ТОЛЬКО (W2-ревью 25.12.2026): upstream вернул **HTTP 401** ИЛИ в error-тексте ЯВНЫЙ маркер сессии (`сесс[ия]… истекла`, `unauthorized`, `нужно войти`, `войдите`… — узкий список, общие `invalid/forbidden/denied/auth` НЕ считаются). HTTP 403/HTML/прочее — НЕ auth_expired (→ `upstream_error`/`rate_limited`); пустые данные (total:0, user:null) ≠ auth_expired! | очистить локальную cookie (`kinorium_auth`) + `Noty` «Сессия истекла — войдите заново»; 1 раз за сессию |
| `upstream_error` | 502 | upstream вернул `{"error":"request_error","code":-1}`, HTTP 403 (без маркера rate/limit), HTML вместо JSON или иную ошибку/не-JSON | 1 ретрай, затем скрыть |
| `upstream_timeout` | 504 | нет ответа за `timeout_sec` | скрыть |
| `rate_limited` | 429 | сработал WAF `limit_map` модуля, собственный счётчик интервала ИЛИ rate-limit входа (5/10 мин/IP) | скрыть, без ретрая; на login — Noty «Слишком много попыток» |
| `internal_error` | 500 | необработанное исключение модуля | скрыть; в логах контейнера — stacktrace без секретов |
| `auth_failed` | 401 | только `POST /kinorium/login`: upstream отклонил вход (неверные email/пароль) | Noty «Неверный email/пароль»; пароль НЕ стирается |
| `confirm_email` | 401 | только `POST /kinorium/login`: upstream требует подтверждения почты (`result.send_email`) | Noty «Подтвердите email на сайте Кинориума и повторите» |

Правило: **ни один ответ не содержит значение cookie/ukey/signature, КРОМЕ успешного
`POST /kinorium/login`** (он отдаёт cookie ЗНАЧЕНИЕ запросившему устройству — это его
credential; по закрытому контуру §1.1; пароль при этом нигде не сохраняется). В `details` —
только нечувствительные идентификаторы; в логах — только fingerprint (SHA-256[0:8]).

### 1.3 Эндпоинты

#### `GET /kinorium/health`

Без параметров; для deploy-smoke. Публичный (без `X-Kinorium-Auth`). Кэшируется 0.

```jsonc
{
  "ok": true,
  "version": "1.0.0",            // из manifest/константы модуля
  "upstream": "ok",              // ok | degraded | timeout | not_checked | unknown (результат последней фоновой проверки GET /handlers/Search/?str=test — ПУБЛИЧНЫЙ вызов без cookie, TTL 5 мин)
  "cache": { "search": 12, "movie": 40, "history": 2 }  // размеров кэшей, для отладки
}
```

Полей `auth`/`auth_fingerprint` БОЛЬШЕ НЕТ (stateless: авторизация — per-request, на сервере
нечего проверять). Статус авторизации устройство знает из своего `Storage` (`kinorium_auth` +
`kinorium_auth_fp`) — см. плагин. `503 disabled` — только при `enable:false`.

#### `GET /kinorium/search`

| Параметр | Тип | Обяз. | Ограничение |
|---|---|---|---|
| `str` | string | да | 1–128 символов |
| `limit` | int | нет | 1–10, default 5 |

Ответ (пример — реальные данные upstream, блок `user` только если запрос авторизован):

```jsonc
{
  "ok": true,
  "query": "Видеть",
  "items": [
    {
      "id": 1681187,
      "name": "Видеть",
      "name_orig": "See",
      "year": 2019,
      "year_serial_b": 2019,
      "year_serial_e": 2022,
      "is_serial": true,
      "mixtype": "movie",
      "runtime": 60,
      "poster": "https://ru-images-s.kinorium.com/movie/XXX/1681187.jpg",
      "show_status": "Ended",
      "rating_kr": 7.0
    }
  ],
  "user": { "1681187": { "user_id": 123456, "status": "done", "rating": 9, "is_now": false } }
}
```

Нормализация upstream→контракт: `year_serial_b/e` — int|null; `is_serial = (mixtype != "movie" || isSerial)`; `rating_kr = result.ratingData.kr.rating` (float|null). Пустая выдача upstream → `items: []` (200, не 404).

#### `GET /kinorium/movie/{id}`

| Параметр | Тип | Обяз. |
|---|---|---|
| `id` (path) | int | да, > 0 |

Ответ (пример на «Видеть», id 1681187; структура — нормализация `movieTooltip`):

```jsonc
{
  "ok": true,
  "movie": {
    "id": 1681187,
    "name": "Видеть",
    "name_orig": "See",
    "year": 2019,
    "year_serial_b": 2019,
    "year_serial_e": 2022,
    "is_serial": true,
    "runtime": 60,
    "runtime_h": 1,
    "poster": "https://ru-images-s.kinorium.com/movie/XXX/1681187.jpg",
    "genres": ["драма", "фантастика"],
    "countries": ["США"],
    "description": "…",
    "show_status": "Ended",
    "ratings": {
      "kr":     { "rating": 7.0, "cnt": 3189 },
      "imdb":   { "rating": 7.6, "cnt": null },
      "kp":     { "rating": 7.3, "cnt": null },
      "future": { "rating": null, "cnt": null },
      "mc":     { "rating": 40, "cnt": null }
    },
    "seasons": 3,
    "user": {
      "status": "done",
      "rating": 9,
      "is_now": false,
      "main_comment": null,
      "ulist": [
        { "ulist_id": 1, "obj_type": "movie", "title": "favorites", "special": "favorites" }
      ]
    }
  }
}
```

`user` — `null`, если пользовательский блок пуст или запрос разавторизован. `cnt` может отсутствовать у upstream → `null` (пример: у `imdb/kp/mc` в tooltip cnt приходит не всегда).

> **Обогащение `movie.user` (fix 25.12.2026):** upstream `movieTooltip` НЕ содержит per-movie
> статус/рейтинг пользователя (в tooltip есть только `user.mainComment`/`export`). Прокси обогащает
> ответ: выполняет `Search` по `name_orig` фильма (fallback — `name`, русское); если в `list` есть
> элемент с запрошенным `id`, а в блоке `user` того же ответа есть запись по этому id — подставляет
> `user.status`, `user.rating`, `user.is_now` (additive-поле, `bool|null`). `main_comment`/`ulist`
> enrichment не затирает (источник — tooltip). Сбой обогащения (timeout/`auth_expired`/нет совпадения)
> НЕ превращает ответ в ошибку: `movie` отдаётся как есть (без status/rating), без 503.
> Freshness: обогащение выполняется на промахе movie-кэша (TTL 6 ч, результат кэшируется вместе с
> movie) + movie-кэш инвалидируется после `POST status` / `POST status/delete` (§1.3 W3); отдельного кэша для
> enrich-search нет (+1 upstream-вызов на промах кэша, очередь/интервал FR-9 соблюдается).

#### `GET /kinorium/history`

| Параметр | Тип | Default | Ограничение |
|---|---|---|---|
| `page` | int | 1 | ≥ 1 |
| `perpage` | int | 25 | 1–50 |
| `status` | string | — | `now\|done\|future\|never`; без него — вся история |

> **M3 (total при фильтре):** upstream `getStatusList` не поддерживает серверную фильтрацию по
> status (в §2.3 такого параметра нет), прокси фильтрует разобранные элементы локально. Поэтому
> при заданном `?status=` поле `total` = число элементов **после фильтрации на текущей странице**
> (а не вся история), без фильтра `total` = агрегат upstream (вся история). Пагинация при
> фильтрации условна — v1-поведение зафиксировано здесь намеренно.

Ответ (пример — фрагмент реальных данных; `log_id`/`timestamp` сокращены):

```jsonc
{
  "ok": true,
  "total": 152, "page": 1, "perpage": 25,
  "items": [
    {
      "log_id": 123456,
      "movie_id": 2461016,
      "movie_name": "Чёрная птица",
      "status": "done",
      "rating": 9,
      "timestamp": 1735000000,
      "is_episode": false
    }
  ],
  "counts": { "now": { "count": 2 }, "done": { "count": 140 }, "future": { "count": 8 }, "never": { "count": 2 } }
}
```

Парсинг `result.html` (дивы `.statusWidgetData`) — на сервере (plan D2); см. §2.4.

#### `POST /kinorium/status`

Body (JSON):

```jsonc
{
  "movie_id": 1681187,          // обязателен, int > 0
  "status": "done",             // опц.: now|done|future|never
  "rating": 9,                  // опц.: 1..10
  "comment": "",                // опц., v1 всегда пустая (запись комментариев — out of scope)
  "season": null,               // опц., v1 НЕ используется (episode-level — out of scope); если передан — invalid_params
  "episode_of": null            // опц., v1 НЕ используется; то же
}
```

Валидация: хотя бы одно из `status`/`rating` непусто (иначе `invalid_params` — зеркало guard upstream); `rating` ∈ 1..10. Прокси сам добавляет `isNow=""`, `group_key=<unix ms>`, `share/reply_to_log_id` не передаёт.

Ответ (успех — нормализация `result`; точный состав `new_badges`/`counters` уточняется при первом live-вызове, dev фиксирует в PR; на состав полей контракта не ссылаемся):

```jsonc
{ "ok": true, "log_id": 123457, "upstream_result": { "new_badges": null, "counters": null } }
```

Ошибка upstream (`{"error":"…"}`) → `502 upstream_error`, текст upstream в `details` (без секретов).

#### `POST /kinorium/status/delete/{movie_id}`

> **Почему POST, а не DELETE:** ядро Lampac (middleware `BaseMod`, до routing) пропускает
> только GET/POST/HEAD (+OPTIONS для CORS) — DELETE/PUT/PATCH молча отбрасываются (пустой 200).
> Маршрут исторически был `DELETE /kinorium/status/{id}`; 25.12.2026 заменён на POST.

| Параметр | Тип | Обяз. |
|---|---|---|
| `movie_id` (path) | int | да |
| `season` (query) | int | нет; v1 не используется |

Ответ: `{ "ok": true, "status": null, "rating": null }` — после удаления статус считается снятым (эндпоинт upstream возвращает `{"result":{"rating","status"}}`; если upstream вернул остаточные значения — прокси прокидывает их как есть).

#### `POST /kinorium/login` (фича «вход по email/паролю», stateless, 25.12.2026)

Вход в Кинориум по email/паролю из настроек плагина Lampa. Upstream — `POST /handlers/authInternal/` (§2.8).
**Сервер НЕ сохраняет результат входа** — cookie-значение возвращается ЗАПРОСИВШЕМУ устройству.

Body (JSON):

```jsonc
{
  "email": "user@example.com",   // обязателен: строка с '@' (непустые части по обе стороны), ≤254
  "password": "…"                // обязателен: непустая строка, ≤1024; ОДНОРАЗОВЫЙ — не хранится, не логируется
}
```

Защита и ограничения:

- невалидные email/password (или не-JSON тело) → `400 invalid_params`;
- **rate-limit**: in-memory sliding-window — ≤ **5 попыток / 10 мин на IP** (IP = `HttpContext.Connection.RemoteIpAddress`; `X-Forwarded-For` ИГНОРИРУЕТСЯ — W3-ревью 25.12.2026: reverse-proxy перед контейнером нет, первый элемент XFF подделываем клиентом → обход rate-limit и гонка пароля в upstream); при превышении → `429 rate_limited`. Счётчик per-process (сбрасывается рестартом контейнера) — для закрытого контура §1.1 приемлемо;
- **НЕ кэшируется**; публичный (без `X-Kinorium-Auth` — это способ её получить); при `enable:false` → `503 disabled`;
- HTTP без шифрования на участке браузер→прокси принято осознанно (закрытый контур доверенной сети §1.1); пароль уходит в тело запроса один раз и нигде не сохраняется.

Успех (200) — cookie в канонической форме (URL-encoded JSON, §2) уходит устройству:

```jsonc
{
  "ok": true,
  "auth": "%7B%22email%22%3A%22user%40example.com%22%2C%22user_id%22%3A…",  // ЗНАЧЕНИЕ cookie auth (credential устройства)
  "fingerprint": "1a2b3c4d"     // SHA-256(cookie)[0:8] — для сверки/статуса в UI
}
```

Плагин сохраняет `auth` в `Lampa.Storage('kinorium_auth')` устройства (localStorage браузера),
`fingerprint` — в `kinorium_auth_fp`; дальше несёт cookie в заголовке `X-Kinorium-Auth`.
На сервере не остаётся НИЧЕГО (per-device вход: каждое устройство входит отдельно;
смена пароля/выход на Кинориуме → сессия протухает на каждом устройстве → повторный вход).

Ошибки:

| HTTP | `code` | Когда |
|---|---|---|
| 400 | `invalid_params` | email/password отсутствуют или невалидны, тело не-JSON |
| 401 | `auth_failed` | upstream отклонил вход (`{"error":…}` или пустой ответ без auth-cookie); message — из upstream, безопасный |
| 401 | `confirm_email` | upstream требует подтверждения почты (`result.send_email`) |
| 429 | `rate_limited` | собственный rate-limit ИЛИ upstream вернул 429 |
| 502 | `upstream_error` | 5xx/сеть upstream authInternal (ретraев НЕТ — вход одноразовый) |
| 504 | `upstream_timeout` | нет ответа за `timeout_sec` |
| 500 | `internal_error` | необработанное исключение |

Сообщения 401/429/5xx — ru, без секретов; пароль не логируется (в логах — маскированный email `i***@domain`, результат, fingerprint cookie).

### 1.4 Кэши прокси (ключи)

**ИЗОЛЯЦИЯ ПОЛЬЗОВАТЕЛЕЙ (stateless):** ключи включают `fp8 = SHA256(cookie запроса)[0:8]`
— иначе устройство A увидело бы user-блок/историю устройства B:

`kinorium:search:<fp8>:<urlencoded str>:<limit>` · `kinorium:movie:<fp8>:<id>` ·
`kinorium:history:<fp8>:<page>:<perpage>:<status>`

TTL из `init.conf` (data-model §3.4). Ошибки не кэшируются. `auth_expired` не кэшируется
(после повторного входа следующий запрос должен пройти). Инвалидация W3 после
`POST status` / `POST status/delete` чистят ключ `kinorium:movie:<fp8>:<id>` ТЕКУЩЕГО запроса.
Зеркало формата — чистая функция `cacheKey()` в `client/kinorium.js` (юнит-тест изоляции).

## 2. Контракт upstream (зависимость; риск изменения — plan §4)

Все вызовы: `GET/POST https://ru.kinorium.com<handler>` с заголовками:
`User-Agent: <браузерный, из конфига>`, `Cookie: auth=<значение>` — значение берётся из
заголовка `X-Kinorium-Auth` КАЖДОГО запроса клиента (stateless, §1.1; сервер cookie не хранит),
`X-Requested-With: XMLHttpRequest` (без него часть handlers отдаёт `{"error":"request_error","code":-1}`), для POST — `Content-Type: application/x-www-form-urlencoded`. Проверено 25.12.2026 с IP VM. Публичного API нет — это внутренние handlers фронтенда.

**Формат cookie `auth` (важно, прод-грабли 25.12.2026):** значение — **URL-encoded JSON-объект**
`{"email":…,"user_id":…,"ukey":…,"signature":…}` → в заголовке `%7B%22email%22%3A%22…%22%2C…%7D`
(ровно как браузерная cookie `auth`). Form-строка `email=…&user_id=…&ukey=…&signature=…`
upstream **молча игнорирует**: запрос обрабатывается как неавторизованный — `Search` отвечает
`{"result":{"total":0,"statuses":[]}}` без ошибок, `movieTooltip` — без блока `user`,
`getStatusList` — с пустой `result.html`. Обнаружено живыми curl-запросами с VM 25.12.2026.

### 2.1 `GET /handlers/Search/?str=<query>`

```jsonc
{
  "list": [
    { "id": 1681187, "name": "Видеть", "name_orig": "See",
      "poster": "https://ru-images-s.kinorium.com/movie/XXX/1681187.jpg",
      "face": { "…": "…" },
      "isSerial": true, "year_serial_b": "2019", "year_serial_e": "2022", "year": "2019",
      "runtime": "60", "ratingData": { "kr": { "rating": "7.0" } },
      "show_status": { "id": "Ended", "title": "Завершён" },
      "mixtype": "movie", "favorite": false }
  ],
  "user": { "<movie_id>": { "status": "done", "isNow": true, "rating": "9" } }
}
```

Годы/рейтинги — **строки**; `user` — только авторизован. `face`/`favorite` прокси не нормализует (не используются).

### 2.2 `GET /handlers/movieTooltip/?id=<kinorium_id>&v=5`

```jsonc
{ "result": {
    "name": "…", "name_orig": "…", "year": "…", "cast": { "…": "…" },
    "poster": "…", "genre_list": […], "country_list": […], "description": "…",
    "runtime": "…", "runtime_h": 1, "ages": "…", "premierData": "…", "trailers": […],
    "seasons": […], "episodes": […], "year_serial_b": "…", "year_serial_e": "…",
    "ratings": {
      "future": { "rating": "…", "cnt": "…" },
      "imdb":   { "rating": "7.6", "cnt": "…" },
      "kp":     { "rating": "7.3", "cnt": "…" },
      "kr":     { "rating": "7.0", "cnt": "3189" },
      "mc":     { "rating": 40, "cnt": null }
    },
    "user": { "mainComment": "…", "export": "…" },
    "ulist": [ { "ulist_id": 1, "obj_type": "movie", "title": "…", "special": "favorites|rewatch|like|…" } ]
} }
```

`v=5` — фиксированный параметр версии (передавать как есть). Состав `seasons/episodes` в v1 не используется (кроме `seasons: <count>` если это int в живом ответе — иначе `null`).

### 2.3 `GET /handlers/getStatusList/?perpage=<n>&page=<n>&type=self`

```jsonc
{ "result": {
    "html": "<div class='item statusWidgetData log_123456' rel='2461016' id='log_123456' data-movieId = '2461016' data-log = '123456' data-timestamp = '1735000000' data-status = 'done' data-rating = '9' data-isEpisode = 'false' data-movieName = 'Чёрная птица'>…</div>",
    "total": 152, "page": 1, "perpage": 25,
    "statuses": { "now": { "…": "…" }, "done": { "…": "…" }, "future": { "…": "…" }, "never": { "…": "…" } }
} }
```

Данные истории — в `data-атрибутах` HTML (единственный источник). `type=self` — история текущего (авторизованного) пользователя.

### 2.4 Правила парсинга `result.html` (контракт для `HistoryParser.cs`)

- Регуляркой/по dom-подобию извлекать дивы с классом `statusWidgetData`; поля: `data-movieId`→`movie_id`, `data-log`→`log_id`, `data-timestamp`→`timestamp`, `data-status`→`status`, `data-rating`→`rating` (пусто → null), `data-isEpisode`→`is_episode`, `data-movieName`→`movie_name`.
- Атрибуты в HTML могут содержать пробелы вокруг `=` (`data-movieId = '…'`) — парсер обязан это учитывать.
- Значения в одинарных кавычках; HTML-entities декодировать (`&quot;` и т.п.).
- Див без `data-movieId` — пропустить (не падать).
- `counts` брать из `result.statuses` (численность — поле уточняется по живому ответу при первом тесте; если состава нет — `{"count": null}`).

### 2.5 `POST /handlers/setStatus/` (form-urlencoded)

Поля: `movie_id=<int>`, `status=<now|done|future|never>`, `rating=<1-10|пусто>`, `isNow=<пусто>`, `comment=<текст|пусто>`, `group_key=<unix ms>`, опц.: `season`, `episode_of`, `share`, `reply_to_log_id`.

Guard upstream: хотя бы одно из `status`/`rating`/`isNow`/`comment` непустое — прокси валидирует это до вызова (§1.3).

```jsonc
// успех
{ "result": { "log_id": 123457, "new_badges": { "…": "…" }, "counters": { "…": "…" } } }
// ошибка
{ "error": "…" }   // или { "error": "request_error", "code": -1 }
```

### 2.6 `GET /handlers/delStatus/?movie_id=<id>&season=<…>&del_type=<…>&group_key=<unix ms>&episode_of=<…>`

```jsonc
{ "result": { "rating": "…", "status": "…" } }
```

Точный набор обязательных query-параметров (`del_type` и пр.) фиксируется dev по живому ответу; прокси подставляет константы и логирует полный form/query запроса БЕЗ cookie.

### 2.7 Прочее

- Страница фильма: `https://ru.kinorium.com/<id>/` (для ссылок в UI — опц.).
- Постеры: `https://ru-images-s.kinorium.com/movie/<size>/<id>.jpg`.
- Тестовые данные: «Видеть»/See (сериал, 2019) = `1681187`, kr 7.0; «Чёрная птица» = `2461016` (status=done, rating=9 у владельца).
- Лимиты не документированы → FR-9 (кэш, интервал 1 с, ретраи ≤1) — обязательная часть контракта.

### 2.8 `POST /handlers/authInternal/` (form-urlencoded) — вход по email/паролю

Добавлено 25.12.2026 (фича «вход из настроек плагина»; реализация — `KinoriumClient.LoginAsync`).

Поля: `email=<email>`, `password=<пароль>`, `internal=true`. Заголовки: браузерный `User-Agent` (из конфига), `X-Requested-With: XMLHttpRequest`, `Accept`, `Referer`; **Cookie auth НЕ передаётся** (свежий вход). Тело — `application/x-www-form-urlencoded` (форма встроенной `.intAuth`-формы сайта: разведка по JS-бандлам `static-s.kinorium.com` → `authWindow({email, password, internal:true})`, jQuery `$.post`). Капчи в JS-форме нет; **серверный антибот теоретически возможен** (живьём не проверен) — все ветки ответа обрабатываются gracefully.

Успех (ожидаемый формат; ТОЧНЫЙ вид НЕ проверен живьём — код defensive): в `Set-Cookie` присутствует cookie **`auth=<значение>`**, где значение — urlencoded JSON `{"email","user_id","ukey","signature"}` (ровно та cookie, что используется всеми handlers — см. шапку §2). Модуль нормализует urlencoded JSON / сырой JSON / form-стиль в каноническую форму и **возвращает её клиенту** в ответе `POST /kinorium/login` (поле `auth`) — на сервере ничего не сохраняется (stateless, §1.1). Признак успеха один: `auth=` в `Set-Cookie` (любой статус-код < 500, в т.ч. 3xx — редиректы отключены, заголовки видны).

Неуспех (нет `auth=` в `Set-Cookie`) — маппинг тела ответа:

| Ответ upstream | Код прокси |
|---|---|
| `{"error": "…"}` | `auth_failed` (message из upstream, ≤200 симв., без секретов); «подтверд…/confirm/verify» → `confirm_email` |
| `result.send_email` (truthy) | `confirm_email` |
| HTTP 429 | `rate_limited` |
| HTTP 5xx / не-JSON / HTML | `upstream_error` (502) |
| timeout | `upstream_timeout` (504) |
| прочее | `auth_failed` (общий message) |

Ретraев нет (вход одноразовый); защита от флуда — rate-limit прокси (§1.3 login) + серверный антибот upstream. Риск изменения формата — как у всех handlers (§2, plan §4): точка интеграции единственная — `KinoriumClient.LoginAsync`.

## 3. Контракт плагин ↔ прокси

| Событие в Lampa | Вызов прокси | Условие |
|---|---|---|
| Загрузка плагина | `GET /kinorium/health` | `enabled=true`; при 404/недоступности — **тихий режим БЕЗ уведомления** (§1.2, §7.1); `Noty` «сессия истекла — войдите заново» — только при `auth_expired` (1 раз/сессию; плагин при этом чистит локальную cookie); при `upstream_error`/`upstream_timeout` — 1 раз/сессию «Kinorium временно недоступен» (M11, US-5). Поля `auth` в health БОЛЬШЕ НЕТ (stateless) |
| `Listener.follow('full', e => e.type=='complite')` | `GET /kinorium/movie/{id}` (id — из карты маппинга; при отсутствии — `GET /kinorium/search?str=<name>` + `pickBestMatch`) | `show_rating=true` AND `hasLocalAuth()` (локальная cookie устройства); рендер: kr + vote count + user-бейдж; при `401 auth_required` — тихий режим (UI скрыт, без Noty) |
| Триггер `viewed` (или `Player.listener 'start'` при `trigger=start`) | `POST /kinorium/status` (`status=done`, либо `now`; `rating` — при `auto_rating`) | `hasLocalAuth()`; дедупликация `kinorium_last_sent` (24 ч; чистится при смене аккаунта/сессии — M4) |
| Меню карточки «Kinorium» | `POST /kinorium/status` / `POST /kinorium/status/delete/{id}` | `enabled=true` AND `hasLocalAuth()` (без локальной авторизации пункты не добавляются) |
| Кнопка ряда карточки «Kinorium» (крайняя справа, перед «...») | `POST /kinorium/status` (через диалог 1–10 `manualRate`) | `show_rating=true`; клик → Select-оценка |
| Настройки: кнопка «Войти в Кинориум» | `POST /kinorium/login` | по действию пользователя; при успехе пароль затирается в Storage, cookie СОХРАНЯЕТСЯ НА УСТРОЙСТВЕ (`kinorium_auth`), сервер ничего не хранит (§1.3 login) |
| Открытие истории (v2) | `GET /kinorium/history` | вне v1 |

Правила вызова: таймаут XHR 15 с (M6-ревью: глобальная очередь сервера 1 запрос/с — при 2+ устройствах с холодным кэшем одно открытие карточки = 3-4 upstream-вызова); параллельно не более 1 запроса к `/kinorium/*` (очередь на клиенте — вежливость); при `5xx/timeout` — молчаливая деградация (§7.1); карта маппинга пишется в Storage по успешному матчу (data-model §3.1).

## 4. Формат `auth.json` — УДАЛЁН (stateless, 25.12.2026)

`auth.json` больше НЕ используется: сервер не хранит cookie Кинориума. Авторизация —
per-request: cookie устройства в заголовке `X-Kinorium-Auth` (§1.1), хранится в
`Lampa.Storage` браузера (`kinorium_auth`/`kinorium_auth_fp`). Файл
`mods/kinorium/auth.json` на сервере — legacy (координатор удаляет после деплоя);
`auth.json.example` из репозитория удалён. Формат значения cookie — прежний (§2,
urlencoded JSON), меняется только МЕСТО хранения (устройство, а не сервер).

## 5. Формат секции `init.conf` `"Kinorium"`

См. `data-model.md` §2.2. Инварианты: JSON без trailing comma (проверка `python3 -m json.tool`); секреты запрещены; `enable` — runtime-фильтр (AGENT.md lampac §2); hot-reload через `EventListener.UpdateInitFile`.

## 6. Форматы записи каталога и автозагрузки

### 6.1 `plugins/extensions.json` (запись в секции «Разное»)

```jsonc
{
  "name": "Kinorium",
  "author": "prodik",
  "link": "{localhost}/plugins/kinorium.js",
  "descr": "Рейтинги Кинориума и история просмотра в Lampa",
  "available_lampa": 1
}
```

Правка идемпотентна (deploy.sh проверяет наличие по `link`); после правки — сброс кэша `/lampac/cache/static/59` (AGENT.md lampac §4.1).

### 6.2 `LampaWeb.customPlugins` (init.conf)

```jsonc
"customPlugins": [
  { "url": "{localhost}/tg-notify.js", "status": 1, "name": "Tg-notify" },
  { "url": "{localhost}/plugins/kinorium.js", "status": 1, "name": "Kinorium" }
]
```

Runtime-параметр: плагин появляется в `/lampainit.js` через ~1 с после записи, без рестарта (AGENT.md lampac §5).

## 7. Покрытие инвариантов проекта (обязательный раздел)

### 7.1 Деградация вместо падения

| Сбой | Прокси | Плагин | Lampa в целом |
|---|---|---|---|
| Модуль не загружен/выключен | 404 (роутинг Lampac) | тихий режим (health недоступен → `Noty` не показываем, рейтинг скрыт) | без изменений |
| Устройство не авторизовано (нет `X-Kinorium-Auth`) | `401 auth_required` на data-эндпоинтах | **тихий режим**: рейтинг/бейдж/кнопка/меню скрыты, БЕЗ Noty (гейты `hasLocalAuth()`) | без изменений |
| Сессия Кинориума протухла (upstream вернул 401 ИЛИ явный маркер сессии в тексте — W2-ревью; 403/HTML НЕ auth_expired) | `503 auth_expired` (не кэшируется) | очистить `kinorium_auth` + `Noty` «Сессия истекла — войдите заново» (1 раз/сессию), скоринг выключен | без изменений |
| Upstream 5xx/timeout/изменил формат | `502/504`, 1 ретрай; `HistoryParser` на неожиданном HTML → `502 upstream_error` (не 500) | рейтинг скрыт, просмотр не блокируется; `Noty` «Kinorium временно недоступен» — 1 раз/сессию (M11) | без изменений |
| Поиск ничего не дал / у юзера нет истории | `200 items:[]` / `items:[]` (пустые данные ≠ auth_expired) | негативный кэш 7 дней (search), рейтинг скрыт | без изменений |
| Хранилище Storage переполнено/недоступно | — | плагин работает без кэшей (лишние запросы к прокси) | без изменений |

### 7.2 Миграции / схема данных

Новых таблиц/колонок нет (v1 — без БД; data-model §0). «Схема» = формы JSON контрактов §1 и ключи `Lampa.Storage` (data-model §2.1, §3): изменение формы — только additive (новые поля optional), удаление/переименование — отдельная фича с версией `version` в health.

### 7.3 Безопасность секретов (stateless, 25.12.2026)

- Cookie (`ukey`/`signature`) — **на сервере НЕ хранится**; живёт в браузере каждого
  устройства (`Lampa.Storage`/localStorage: `kinorium_auth`). Риск localStorage-компромиссации
  принят осознанно (закрытый контур доверенной сети §1.1; сессия протухает — повторный вход).
- Пароль входа: одноразовый — не логируется (ни целиком, ни частями; допустимы факты:
  маскированный email, длина/факт отправки), не сохраняется, не возвращается в ответах.
- Логи модуля и контейнера: cookie не логируется; допустимы fingerprint (SHA-256[0:8])
  и длина; в логах входа — только маскированный email (`i***@domain`) и результат.
- Ответы API: ни `cookie`, ни `ukey`, ни `signature`, КРОМЕ успешного `POST /kinorium/login`
  (cookie-значение — запросившему устройству, это его credential); ошибки — только
  `code/message/details` (§1.2).
- `init.conf`/`extensions.json`: секретов нет (правило lampac §10).
- Review-чек (SC-9): `git grep -E "ukey|signature|<реальные значения>"` по обоим репозиториям —
  пусто (в тестах cookie берётся из env `KINORIUM_TEST_COOKIE`, в репозиторий не клаётся).

### 7.4 Тесты (какие сценарии чем покрыты)

| Сценарий | Unit (node --test, `client/test/`) | Integration (python/bash+curl, `tests/`, после деплоя) | Manual smoke (`tests/SMOKE.md`) |
|---|---|---|---|
| SC-2 search | — (эвристика — на клиенте) | да | — |
| Эвристика `pickBestMatch` (нормализация, isSerial↔media_type, год ±1, name_orig, негативный кейс) | да | — | — |
| SC-3/SC-4 movie/history (включая парсинг HTML) | — | да (read-only) | выборочно |
| SC-5 set/del-status + restore | сборка payload, валидация rating 1–10, guard «хотя бы одно поле» | да (opt-in флаг, restore обязателен) | да (SC-6) |
| Вход по email/паролю (§1.3 login, §2.8) | `buildLoginPayload`: валидный/пустой email/без @/пустой пароль/пробелы | да (`test_login.py`: 400/401/5xx, wrong-password safe-тест; `--live-login` opt-in через env; cookie в ответе НЕ печатается) | да (safe-тест неверного пароля + браузерный вход) |
| Дедупликация 24 ч, LRU-кэши, изоляция ключей кэша по fp8 | да (`cacheKey`: разные fp8 → разные ключи) | — | — |
| SC-1 health/деплой | — | да (health без поля auth) | да |
| Stateless-гейт (401 auth_required без `X-Kinorium-Auth`) | — | да (`test_proxy.py` §2: search/movie/history/POST status/status-delete без cookie → 401) | да |
| SC-8 протухшая сессия (upstream ЯВНО вернул ошибку) | — | да (503 auth_expired; плагин чистит `kinorium_auth`) | да |
| Формат ошибок §1.2 (все коды, где дёшево достижимы) | — | да | — |

Внешний upstream в юнит-тестах клиента не дёргается (только чистые функции); integration-тесты — против live-прокси (контур VM), read-only по умолчанию.

### 7.5 Документация (что обновить по одному файлу/разделу)

| Файл | Раздел | Когда |
|---|---|---|
| `lampa-kinorium/README.md` | архитектура, установка cookie (процедура обновления), запуск тестов | после реализации |
| `lampa-kinorium/AGENT.md` | правила модуля/плагина, диагностика (`loaded module: kinorium`), границы деплоя | после реализации |
| `lampac/README.md` | новый модуль `kinorium`, секция `init.conf`, плагин `kinorium.js` | в той же ревизии правок lampac (правило lampac §9) |
| `lampac/AGENT.md` | строка про модуль/секцию/плагин, особенности (stateless-авторизация `X-Kinorium-Auth`, gitignore legacy) | в той же ревизии |
