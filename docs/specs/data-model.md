# Интеграция Кинориума в Lampa/Lampac — модель данных (data-model.md)

Проект: `lampa-kinorium` · Дата: 25.12.2026 · Автор: субагент **spec** · Статус: готово к ревью · Входы: `spec.md`, `plan.md`

## 0. Общие принципы

- В v1 **нет БД и миграций**: персистентны `Lampa.Storage` (клиент, localStorage браузера —
  включая cookie авторизации устройства `kinorium_auth`, stateless с 25.12.2026; серверных
  секретов НЕТ — `auth.json` упразднён, §2.3). Всё остальное — TTL-кэши, потеря которых безопасна (NFR-4).
- Все формы ниже — нормализованные (после прокси); «сырые» формы upstream зафиксированы только в `contracts.md` §2 как зависимость.
- Имена полей — snake_case в JSON-контрактах; в C#-коде модуля — PascalCase с сериализацией в snake_case (или явные атрибуты — на усмотрение dev; в контракты не влияет).

## 1. Сущности upstream-домена (нормализованные прокси)

### 1.1 `KinoriumMovie` — фильм/сериал

```jsonc
{
  "id": 1681187,                 // kinorium_id, int (обязателен во всех ответах)
  "name": "Видеть",              // ru-название
  "name_orig": "See",            // оригинальное название
  "year": 2019,                  // год (фильм) ИЛИ год начала сериала
  "year_serial_b": 2019,         // для сериалов: год начала  (null у фильмов)
  "year_serial_e": 2022,         // для сериалов: год конца / «текущий»
  "is_serial": true,             // нормализация mixtype/isSerial: movie|serial|—
  "mixtype": "movie",            // как отдал upstream: "movie" | "tv" (сохранять для отладки)
  "runtime": 60,                 // минуты, int|null
  "runtime_h": 1,                // часы, int|null (из tooltip)
  "poster": "https://ru-images-s.kinorium.com/movie/…jpg",
  "show_status": "Ended",        // id статуса сериала от upstream (напр. Ended|…); null у фильмов/если нет
  "genres": ["драма", "фантастика"],
  "countries": ["США"],
  "description": "…"
}
```

> **Поле `user` в ответе `movie/{id}` (fix 25.12.2026):** в схеме выше не показано намеренно —
> это составной блок, собираемый прокси. Источники: `status`, `rating`, `is_now` — из
> **user-map ответа `Search`** (по `name_orig`/`name` фильма; upstream `movieTooltip` per-movie
> статус/рейтинг НЕ содержит — только `user.mainComment`/`export`); `main_comment`, `ulist` —
> из `movieTooltip`. Сбой обогащения не влияет на ответ (movie отдаётся без status/rating).
> Формы — `StatusRecord` (§1.3) и `KinoriumUserRef` (§1.5); контракт прокси — contracts §1.3.

### 1.2 `KinoriumRatings` — рейтинги (блок tooltip)

```jsonc
{
  "kr":     { "rating": 7.0, "cnt": 3189 },   // рейтинг Кинориума — главный в фиче
  "imdb":   { "rating": 7.6, "cnt": 12345 },
  "kp":     { "rating": 7.3, "cnt": 2345 },
  "future": { "rating": 8.1, "cnt": 100 },    // «ожидаемый» рейтинг
  "mc":     { "rating": 40,  "cnt": 50 }      // метаcritic, 0–100
  // любой блок может отсутствовать → null
}
```

Правило нормализации: `rating` — float|null (upstream отдаёт строкой `"7.0"`; `mc` — уже int), `cnt` — int|null. Отсутствующий блок → `null`, не пустой объект.

### 1.3 `StatusRecord` — статус+оценка пользователя на фильме (только чтение из upstream)

```jsonc
{
  "movie_id": 2461016,
  "status": "done",          // now | done | future | never
  "rating": 9,               // 1..10 | null (рейтинг не выставлен)
  "timestamp": 1735000000,   // unix, момент фиксации статуса
  "log_id": 123456,          // id записи лога upstream (для отладки/del)
  "is_episode": false,       // запись по сериалу или по серии (v1: только false)
  "movie_name": "Чёрная птица"
}
```

Допустимые `status` (модель upstream): `now` — смотрю; `done` — просмотрено; `future` — буду смотреть; `never` — не буду. Пользовательский рейтинг (1–10) **независим** от рейтингов сайта (§1.2).

### 1.4 `HistoryItem` — элемент истории = `StatusRecord`

История (`/kinorium/history`) — это пагинированный список `StatusRecord` + счётчики:

```jsonc
{
  "total": 152, "page": 1, "perpage": 25,
  "items": [ /* StatusRecord */ ],
  "counts": {
    "now":    { "count": 2 },
    "done":   { "count": 140 },
    "future": { "count": 8 },
    "never":  { "count": 2 }
  }
}
```

`counts` — агрегат upstream (блок `result.statuses`), нормализуется в `{"count": int}`.

### 1.5 `KinoriumUserRef` — пользовательский блок из `Search/` (для списков)

```jsonc
{ "user_id": 123456, "status": "done", "rating": 9, "is_now": false }
```

Upstream отдаёт блок `user` только авторизованным запросам; прокси прокидывает его в ответе `search` как `user: { "<movie_id>": KinoriumUserRef }`.

## 2. Настройки и конфигурация

### 2.1 `Settings` — клиентские ключи `Lampa.Storage` (всё с префиксом `kinorium_`)

| Ключ | Тип | Default | Назначение |
|---|---|---|---|
| `kinorium_enabled` | bool | `true` | master-switch плагина (настройки UI) |
| `kinorium_show_rating` | bool | `true` | показывать kr-рейтинг/бейдж/кнопку оценки на full-карточке |
| `kinorium_trigger` | `'viewed'\|'start'\|'manual'` | `'viewed'` | авто-триггер скоринга (plan D4) |
| `kinorium_auto_rating` | bool | `false` | слать ли рейтинг вместе со статусом |
| `kinorium_rating` | int 0–10 | `0` | рейтинг по умолчанию; `0` = не слать |
| `kinorium_auth` | string | `''` | **cookie auth устройства** (stateless, 25.12.2026): urlencoded JSON из `POST /kinorium/login`; ходит заголовком `X-Kinorium-Auth`; СЕКРЕТ — на сервере не хранится; при `auth_expired` плагин очищает ключ |
| `kinorium_auth_fp` | string | `''` | fingerprint (SHA-256[0:8]) cookie выше — для статуса в настройках (не секрет) |
| `kinorium_login_email` | string | `''` | email для входа (не секрет, хранится) |
| `kinorium_login_password` | string | `''` | пароль — ОДНОРАЗОВЫЙ: затирается сразу после успешного входа; нигде не хранится |
| `kinorium_id_map` | JSON | `{}` | кэш маппинга (см. §3.1) |
| `kinorium_movie_cache` | JSON | `{}` | снапшоты карточек (см. §3.2; содержит user-блок — устройствный, ок) |
| `kinorium_last_sent` | JSON | `{}` | дедупликация отправки (см. §3.3) |

UI-настройки оформляются через `Lampa.SettingsApi.addComponent({component:'kinorium'})` + `addParam` (select/input); ключи Storage и имена параметров совпадают.

### 2.2 Секция `init.conf` `"Kinorium"` (серверная конфигурация модуля)

Секреты в секции **запрещены** (правило lampac §10; NFR-3). Пример:

```jsonc
"Kinorium": {
  "enable": true,                      // runtime-фильтр загрузки (фильтр 4 из AGENT.md lampac §2)
  "base_url": "https://ru.kinorium.com",
  "timeout_sec": 10,                   // таймаут одного upstream-вызова (NFR-2)
  "min_request_interval_ms": 1000,     // вежливый интервал между запросами к upstream (FR-9)
  "user_agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "cache": {
    "search_min": 1440,                // 24 ч
    "movie_min": 360,                  // 6 ч
    "history_min": 5                   // 5 мин
  }
}
```

Чтение — через `ModuleInvoke.Init("Kinorium", …)` в `ModInit.cs` (паттерн `Tracks/ModInit.cs`); hot-reload — через `EventListener.UpdateInitFile`.

### 2.3 `auth.json` — файл секрета (сервер) — ⚠ УСТАРЕЛ (25.12.2026, stateless)

> **DEPRECATED:** раздел описывает LEGACY-архитектуру (единая cookie владельца на сервере).
> С 25.12.2026 прокси STATELESS: сервер cookie НЕ хранит; авторизация per-request —
> cookie устройства в заголовке `X-Kinorium-Auth`, хранится в `Lampa.Storage` браузера
> (`kinorium_auth`/`kinorium_auth_fp`, см. §2.1); `auth.json`/`auth.json.example` удалены
> из репозитория, файл на сервере — удалить после деплоя. Формат ЗНАЧЕНИЯ cookie (urlencoded
> JSON) не изменился. Актуальный контракт — `contracts.md` §1.1/§1.3/§4. Ниже — историческая справка.

Исторический путь: `/opt/lampac/mods/kinorium/auth.json` (в контейнере — тот же). Правило
`.gitignore` lampac (`mods/kinorium/auth.json`) было обязательным; осталось в репозитории
lampac как безвредная legacy-строка. Формат (исторический):

```jsonc
{
  "cookie": {
    "email": "<EMAIL>",
    "user_id": "<USER_ID>",
    "ukey": "<UKEY>",
    "signature": "<SIGNATURE>"
  },
  "updated_at": "2026-12-25T12:00:00+03:00",
  "note": "объектная форма (рекомендовалась): модуль сериализовал в URL-encoded JSON; строчная форма = точное значение cookie 'auth' браузера (начинается с %7B)"
}
```

- `cookie` — значение cookie `auth` как в заголовке браузера: **URL-encoded JSON-объект**
  (`%7B%22email%22%3A%22…%22%2C%22user_id%22%3A%22…%22%2C%22ukey%22%3A%22…%22%2C%22signature%22%3A%22…%22%7D`,
  т.е. urlencoded `{"email":…,"user_id":…,"ukey":…,"signature":…}`). Поддерживались две формы записи:
  (а) **объект** `{"cookie": {"email":…,"user_id":…,"ukey":…,"signature":…}}`; (б) **строка** — точное
  значение браузерной cookie `auth` (начинается с `%7B`). ВНИМАНИЕ (прод-грабли 25.12.2026, актуально
  и для stateless): form-строка `email=…&user_id=…&ukey=…&signature=…` upstream **молча игнорирует** —
  запрос считается неавторизованным (пустая история, `user=null`, без ошибок); прокси такую строку
  автоматически конвертирует в URL-encoded JSON (`CanonicalizeCookie`).
- Модуль перечитывал файл при каждом запросе (mtime-проверка) — УСТАРЕЛО: с 25.12.2026 файл не читается.
- В git проекта `lampa-kinorium` исторически коммился только `server/kinorium/auth.json.example`
  с плейсхолдерами `<EMAIL>`, `<USER_ID>`, `<UKEY>`, `<SIGNATURE>` — **ФАЙЛ УДАЛЁН** из репозитория
  (stateless, 25.12.2026).
- Реальные значения не попадали и не попадают: в git, в логи (допустимо — длина + fingerprint
  SHA-256, первые 8 hex), в ответы API (кроме cookie, возвращаемой устройству на входе),
  в `init.conf`, в `extensions.json`.

## 3. Кэши и жизненный цикл

### 3.1 `kinorium_id_map` (клиент, Storage)

```jsonc
{
  "tmdb:tv:10001":    { "kinorium_id": 1681187, "name": "Видеть", "year": 2019, "ts": 1766649600 },
  "tmdb:movie:10002": { "kinorium_id": 2461016, "name": "Чёрная птица", "year": 2024, "ts": 1766649600 }
}
```

(Ключи `tmdb:*:10001/10002` — условные id; в живом тесте — реальные TMDB-ид карточек Lampa.)

- Ключ: `<media_type>:<tmdb_id>`; значение + `ts` (unix фиксации).
- **LRU ≤ 200 записей** (вытеснение по старейшему `ts`), **TTL 30 дней** (просроченная запись → повторный поиск).
- Негативный результат хранится как `{"kinorium_id": null, "ts": …, "neg": true}`, TTL 7 дней.
- Инвалидация: TTL; ручной сброс — настройка «Сбросить кэш маппинга» (удаляет ключ).

### 3.2 `kinorium_movie_cache` (клиент, Storage)

`{ "<kinorium_id>": { …KinoriumMovie, …KinoriumRatings, "user": StatusRecord|null, "ts": … } }` — снапшот для мгновенного рендера карточки до ответа прокси. TTL **24 ч**, объём ≤ 50 записей (LRU). Не является источником истины: при ответе прокси перезаписывается.

### 3.3 `kinorium_last_sent` (клиент, Storage) — дедупликация

`{ "<kinorium_id>": { "status": "done", "rating": 9, "ts": … } }`. Повторная отправка того же `(status, rating)` запрещена в течение **24 ч**; изменение `rating` (при `auto_rating`) — разрешено немедленно. LRU ≤ 100, TTL 24 ч.

### 3.4 Кэши модуля (сервер, in-memory)

| Ключ | TTL | Инвалидация |
|---|---|---|
| `kinorium:search:<fp8>:<query>:<limit>` | `cache.search_min` (24 ч) | TTL; рестарт контейнера |
| `kinorium:movie:<fp8>:<id>` | `cache.movie_min` (6 ч) | TTL; рестарт |
| `kinorium:history:<fp8>:<page>:<perpage>:<status>` | `cache.history_min` (5 мин) | TTL |
| очередь upstream (интервал `min_request_interval_ms`) | — | on-demand, per-module semaphore (ГЛОБАЛЬНАЯ на все устройства) |

`fp8` = SHA256(cookie запроса)[0:8] — изоляция кэшей по авторизациям устройств (stateless,
contracts §1.4): данные разных юзеров не смешиваются; смена cookie устройства = новые ключи
(старые истекают по TTL). Реализация — `hybridCache`/`Staticache`-паттерны Lampac (см. `Tracks/Controller.cs`). Персистентность не требуется: кэш — оптимизация, не данные.

### 3.5 Жизненный цикл статуса (сводно)

| Событие | Действие | Хранилище |
|---|---|---|
| Триггер `viewed`/`start` или ручное меню | `POST /kinorium/status` → upstream `setStatus` (upsert по `movie_id`, новый `log_id`) | внешний (Kinorium) + `kinorium_last_sent` |
| «Убрать статус» | `POST /kinorium/status/delete/{id}` → upstream `delStatus` | внешний |
| Открытие карточки | `GET /kinorium/movie/{id}` → рендер kr + user-блок; параллельно чтение снапшота из `kinorium_movie_cache` | клиентские кэши |
| Вход/повторный вход на устройстве | `POST /kinorium/login` → cookie в `Lampa.Storage` устройства; сервер не хранит; кэши прокси изолированы по fp8 cookie | устройство (localStorage) |
| `auth_expired` (сессия протухла) | прокси не кэширует ошибку; плагин чистит `kinorium_auth` + Noty «войдите заново» (1 раз/сессию); до повторного входа — тихий режим | устройство |
