# Списки Кинориума в меню Lampa — модель данных (v2.29)

Проект: `lampa-kinorium` · Фича: v2.29 · Дата: 28.12.2026 · Автор: субагент **spec** · Статус: готово к ревью · Входы: фича-`spec.md`, `plan.md`; базовый `data-model.md`

## 0. Общие принципы

Наследуются базовый `data-model.md` §0: **нет БД и миграций** (NFR-4); всё additive; snake_case в JSON-контрактах, PascalCase→snake_case в C#-коде модуля; формы нормализованы прокси (сырые формы upstream — только в фича-`contracts.md` §2 как зависимость). Персистентны `Lampa.Storage` (клиент) и in-memory кэши (сервер; потеря при рестарте безопасна — NFR-4). Секреты: сервер cookie НЕ хранит (stateless; авторизация per-request через `X-Kinorium-Auth`).

## 1. Сущности

### 1.1 `KinoriumListItem` — элемент списка (прокси → плагин)

```jsonc
{
  "movie_id": 10933834,         // kinorium id (data-movieId), int > 0
  "name": "Дюна: Часть третья", // data-movieName (fallback: title ссылки a.poster); HTML-entities декодированы
  "name_orig": "Dune: Part Three", // string|null: ОРИГИНАЛЬНОЕ название (.item__name-orig / filmList__small-text, текст до года); отечественные/нет → null
  "poster_url": "https://ru-images-s.kinorium.com/movie/180/10933834.jpg?1793678715", // img src внутри .posterWrap; нет src → null
  "status": "future",            // data-status (fallback: класс status_*); future | done (значение upstream)
  "rating": null,                // data-rating: int 1–10 | null (пусто → null); у «Просмотрено» — оценка пользователя
  "year": 2026,                 // int|null: 4-значный год в .item__name-orig / filmList__small-text / alt постера; сериалы — начальный год диапазона
  "is_serial": false,            // data-isSerial: непустое и ≠ "false" → true (fallback: span «Сериал»)
  "is_episode": false            // data-isEpisode == "true"
}
```

**Поле `year`: int|null** — извлекается из HTML элемента (фича-контракты §2.12: `.item__name-orig small` / `filmList__small-text` / `alt` постера; у сериалов — начальный год диапазона; нет → null). Используется в скоринге TMDB-маппинга (plan D10); отображение в UI опционально. `timestamp`/`log_id` в контракт не включены (для UI списков не нужны; `HistoryParser` оставляет их для истории). Типы в C#: `KinoriumListItem` (`Models.cs`, сериализация snake_case).

### 1.2 `UlistEntry` — коллекция пользователя (`collection_cache`, фича-контракты §2.11)

```jsonc
{
  "ulist_id": 749678,      // int — id коллекции для myCollection (ИНДИВИДУАЛЕН per-user!)
  "obj_type": "movie",     // movie | serial | …
  "title": "Любимые фильмы",
  "special": "favorites",  // special-ключ: future|like|internet|rewatch|favorites|s_favorites|subscribes|…
  "cnt": 0,                // число записей (upstream; в контракте v2.29 не используется)
  "sequence": 1            // порядок сортировки (в v2.29 не используется)
}
```

Справочно (владелец, 28.12.2026 — **НЕ хардкодить**): future=749674, like=749675 («Избранное»), internet=749676, rewatch=749677, favorites=749678 («Любимые фильмы»), s_favorites=749679, subscribes=15310742. ВНИМАНИЕ: `like` («Избранное») ≠ `favorites` («Любимые фильмы») — разные коллекции; фича v2.29 использует только `favorites` + `obj_type=='movie'`.

### 1.3 `ListsResponse` — ответ прокси `GET /kinorium/lists/{list}`

Полная форма — фича-`contracts.md` §1: `{ok, list, total, page, perpage, items: KinoriumListItem[]}`. `total` ← `result.total` (future/done) | `result.count` (favorites, myCollection).

## 2. Настройки и конфигурация

### 2.1 Секция `init.conf "Kinorium"` — additive-поля (v2.29)

```jsonc
"Kinorium": {
  "enable": true,
  "base_url": "https://ru.kinorium.com",
  "timeout_sec": 5,
  "min_request_interval_ms": 1000,
  "user_agent": "Mozilla/5.0 (X11; Linux x86_64) …",
  "cache": {
    "search_min": 1440,
    "movie_min": 360,
    "history_min": 5,
    "lists_min": 10,        // NEW (v2.29): кэш списков, минуты (default в ModuleConf.CacheConf)
    "collcache_min": 360    // NEW (v2.29): кэш collection_cache/ulist_id, минуты (default 360)
  }
}
```

Новые поля **опциональны**: дефолты задаются в `ModuleConf.CacheConf` (`lists_min=10`, `collcache_min=360`) — работа НЕ требует правки `init.conf` на VM; hot-reload через `EventListener.UpdateInitFile` (`ModInit.cs` без правок). Секреты в секции запрещены (NFR-3, наследуется). Проверка JSON — `python3 -m json.tool` (правило проекта).

### 2.2 Клиентские настройки

Новых настроек v2.29 НЕТ (без тумблеров): master-switch `kinorium_enabled`, авторизация (`kinorium_auth`/`kinorium_auth_fp`), UI-настройки — наследуются (базовый data-model §2.1). Существующая настройка «Сбросить кэш маппинга» расширяется: очищает также `kinorium_card_map` (задача L2.5).

## 3. Кэши и жизненный цикл

### 3.1 Серверные кэши (in-memory; паттерн `hybridCache`/`Staticache` Lampac)

| Ключ | TTL | Инвалидация |
|---|---|---|
| `kinorium:lists:<fp8>:<list>:<page>:<perpage>` | `cache.lists_min` (default 10 мин) | TTL; рестарт контейнера |
| `kinorium:collcache:<fp8>` (разобранный `ulist[]` → map по special) | `cache.collcache_min` (default 6 ч) | TTL; рестарт; повторный резолв при «Неверный запрос» myCollection (plan D8) |

`fp8` = SHA256(cookie запроса)[0:8] — изоляция по устройствам (базовый contracts §1.4): данные разных пользователей не смешиваются. **Ошибки не кэшируются** (FR-9/NFR- наследование); `auth_expired` не кэшируется (базовый контракт). Персистентность не требуется: кэш — оптимизация, не данные (NFR-4).

### 3.2 `kinorium_card_map` (клиент, Storage) — NEW (v2.29)

```jsonc
{
  "10933834": { "tmdb_id": 569094, "method": "movie", "name": "Дюна: Часть третья", "year": 2026, "ts": 1766908800 },
  "9999999":  { "tmdb_id": null, "neg": true, "ts": 1766908800 }
}
```

- Ключ: `<kinorium movie_id>` (строка); значение: `{tmdb_id, method:'movie'|'tv', name, name_orig:string|null, year:int|null, poster_path:string|null, ts}` (additive поля `name_orig`, `poster_path` — ревью 28.12.2026 #7 и FR-19; poster_path = TMDB-постер для Lampa.TMDB.image); негатив — `{tmdb_id:null, neg:true, ts}`.
- **LRU ≤ 200** (`CAP_MAP`, паттерн `kinorium_id_map`), **TTL 30 дней** (`TTL_MAP`); негатив — **TTL 7 дней** (базовый data-model §3.1). Реализация — существующие `lruPut`/`storageGetJson`/`storageSetJson` (`client/kinorium.js`).
- `method` — для `Activity.push({component:'full', method})`: `movie|tv` (тип кандидата TMDB, сверенный с `is_serial`).
- `year` — опционально (из кандидата TMDB при успешном матче); используется правилом «год ±1» при повторных открытиях (D10).
- Инвалидация: TTL; сброс — настройка «Сбросить кэш маппинга» (вместе с `kinorium_id_map`).

### 3.3 `kinorium_lists_meta` (клиент, Storage) — NEW (v2.29)

```jsonc
{ "future": { "total": 371, "ts": 1766908800 }, "done": { "total": 1334, "ts": 1766908800 },
  "favorites": { "total": 0, "ts": 1766908800 }, "favorites_serial": { "total": 0, "ts": 1766908800 } }
```

Количества для плиток экрана выбора (FR-15; FR-27 — 4-я плитка `favorites_serial`). **TTL 10 мин** (константа `TTL_LISTS`), объём ≤ 4 записи. Потеря ключа безопасна: количества перезапрашиваются (серверный кэш 10 мин сгладит).

**FR-30 (v2.30) — stale-while-revalidate**: значение показывается плитке ВСЕГДА (даже просроченное); `listsMetaPlan(entry, now)`: нет записи → `{show:null, fetch:'fg'}`; ≤10 мин → `{show, 'none'}`; 10 мин..1ч → `{show, 'none'}`; >`TTL_META_REFRESH`(1ч) или ts≤0 (инвалидация мутацией) → `{show, 'bg'}` (фоновое обновление, ошибка молчит). Инвалидация: `listsMetaInvalidate` → `{total: старое, ts: 0}`; вызывается при favorite/status-мутациях. Битый ts → 0 (план даст 'bg' — запись исправится).

### 3.4 `kinorium_list_cache` (клиент, Storage) — NEW (v2.29 FR-28/D21)

```jsonc
{ "v": 1, "entries": {
    "future:---:date:all:1": {            // ключ: <list>:<ymin>-<ymax>:<order>:<type>:<page>
      "ts": 1766908800,                    // момент записи (TTL-база)
      "used": 1766908900,                  // LRU-метка (обновляется при get-hit)
      "list": "future", "page": 1,
      "total_pages": 8, "total": 371,
      "items": [ { "movie_id": 10933834, "name": "…", "name_orig": "…",   // trimItem-whitelist:
                   "year": 2026, "is_serial": false, "poster_url": "…",   // movie_id/name/name_orig/
                   "poster_path": null, "rating": null, "status": "" } ]  // year/is_serial/poster_url/
  }                                                            // poster_path/rating/status
} }
```

Кэш СТРАНИЦ списков (зеркало серверного lists-кэша): **TTL 10 мин** (`LIST_CACHE_TTL`),
лимиты — **≤300 items суммарно** (`LIST_CACHE_MAX_ITEMS`) и **≤320 КБ** JSON хранилища
(`LIST_CACHE_MAX_BYTES`); вытеснение — **LRU по `used`** (сначала по items-лимиту, затем
по bytes-лименту до fit). **Квота**: `storageSetJson` бросает → лимиты вдвое → ПОВТОР ОДИН;
второй отказ → кэш выключен на сессию + ОДИН `console.warn('[kinorium] list cache disabled')`
(ТВ с малой памятью — запрос пользователя 28.12.2026). Пустые страницы НЕ кэшируются
(кнопка «Обновить» в empty-состоянии идёт в сеть). Инвалидация: успех статуса →
`evictByLists(['future','done'])`; успех favorite → `evictByLists(['favorites','favorites_serial'])`;
`kinorium_lists_meta` (счётчики плиток) НЕ затрагивается. Реализация — чистая фабрика
`createListCache` (инъекция store/persist/now/лимитов — юнит-тесты без window/Lampa).
Потеря ключа безопасна: страницы перезапрашиваются (серверный кэш 10 мин сгладит).

### 3.5 Жизненный цикл (сводно)

| Событие | Действие | Хранилище |
|---|---|---|
| Клик меню «Кинориум» | проверка авторизации: нет `kinorium_auth` → Noty «Войдите в Кинориум (настройки)»; есть → компонент `kinorium` | `kinorium_auth` (чтение) |
| Построение экрана выбора | промах `kinorium_lists_meta` → 3× `lists/<list>?perpage=1` (серверный кэш 10 мин) | `kinorium_lists_meta` |
| Клик плитки | `Activity.push` → `kinorium_list` (стр. 1, `perpage=50`) | — |
| Прокрутка сетки (пагинация) | `nextPageReuest` → `lists/<list>?page=N+1`; hit `kinorium_list_cache` (TTL 10 мин) → рендер БЕЗ сети | `kinorium_list_cache` + серверный кэш |
| Успех статуса / favorite (меню «Избранное») | `evictByLists(['future','done'])` / `evictByLists(['favorites','favorites_serial'])` — следующее открытие с запросом | `kinorium_list_cache` |
| Клик по элементу | промах `kinorium_card_map` → TMDB search → авто/топ-5/Noty → запись в карту; hit → сразу `Activity.push full` | `kinorium_card_map` |
| `auth_expired` | наследуется: очистить `kinorium_auth` + Noty (1 раз/сессию); списки недоступны до повторного входа | устройство |
| Storage переполнен/недоступен | плагин работает без кэшей (доп. вызовы прокси/TMDB; базовый contracts §7.1) | — |

## 4. Состояние `Lampa.Storage` (все ключи `kinorium_*`, сводно)

| Ключ | Тип | v2.29 |
|---|---|---|
| `kinorium_enabled`, `kinorium_show_rating`, `kinorium_trigger` | настройки | инвариантны |
| `kinorium_auto_rating`, `kinorium_rating` | настройки | инвариантны (осиротевшие с v2.25 — не читаются) |
| `kinorium_auth`, `kinorium_auth_fp`, `kinorium_login_email`, `kinorium_login_password` | авторизация | инвариантны (stateless; пароль одноразовый) |
| `kinorium_id_map`, `kinorium_movie_cache`, `kinorium_last_sent`, `kinorium_status_cache` | кэши/дедуп | инвариантны |
| **`kinorium_card_map`** | JSON | **NEW**: карта kid→карточка TMDB (§3.2) |
| **`kinorium_lists_meta`** | JSON | **NEW**: количества списков (§3.3) |
| **`kinorium_list_cache`** | JSON | **NEW (FR-28)**: кэш страниц списков — 300 items/320 КБ/LRU/квота-повтор (§3.4) |

Удалений/переименований ключей НЕТ (additive — D12; регрессия SC-15).
