# Модуль Lampac `kinorium` — серверная часть

STATELESS-прокси для [Lampa/Lampac](https://github.com/lampac-nextgen/lampac), который ходит в
внутренние handlers Кинориума (`https://ru.kinorium.com`) и отдаёт нормализованный JSON по
маршрутам `/kinorium/*` (контракты — `../../docs/specs/contracts.md`).

**Мультипользовательский режим (25.12.2026):** сервер НЕ хранит авторизацию. Каждое устройство
(браузер с Lampa) входит в Кинориум само — по email/паролю из настроек плагина — и хранит
cookie У СЕБЯ (localStorage); прокси пробрасывает её в upstream из заголовка `X-Kinorium-Auth`
каждого запроса. Никто не видит чужие рейтинги/историю без своего логина.

## Состав

| Файл | Назначение |
|---|---|
| `manifest.json` | манифест модуля (`enable`, `dynamic`, список файлов Roslyn-компиляции) |
| `ModInit.cs` | загрузка модуля: конфиг `Kinorium` из `init.conf`, WAF `limit_map` для `^/kinorium/` |
| `ModuleConf.cs` | конфиг модуля (секция `"Kinorium"` в `init.conf`) |
| `Models.cs` | нормализованные типы ответов (snake_case JSON) + `LoginResult` |
| `KinoriumClient.cs` | HTTP-клиент upstream: cookie per-request, вход `LoginAsync` (authInternal), очередь (интервал 1 с, ГЛОБАЛЬНАЯ на все устройства), ретраи ≤1, определение `auth_expired`, fingerprint вместо секрета в логах |
| `HistoryParser.cs` | парсинг `result.html` ответа `getStatusList` (дивы `.statusWidgetData`, `data-*`-атрибуты) |
| `Controller.cs` | маршруты `/kinorium/*`, stateless-гейт `X-Kinorium-Auth` (401 auth_required), кэши с изоляцией по fp8, rate-limit входа, единый формат ошибок |

## Маршруты

- `GET /kinorium/health` — живость (публичный): `upstream`, размеры кэшей. Поля `auth` БОЛЬШЕ НЕТ;
- `GET /kinorium/search?str=<запрос>&limit=5` — поиск (нормализованный список + блок `user`);
- `GET /kinorium/movie/{id}` — карточка с рейтингами (kr/imdb/kp/future/mc) и user-блоком;
- `GET /kinorium/history?page=1&perpage=25&status=` — история просмотра (HTML парсится на сервере);
- `GET /kinorium/lists/{list}?page=&perpage=` — списки Кинориума (v2.29; `list` ∈ future|done|favorites|favorites_serial — FR-27 «Любимые сериалы»; фича-контракты `docs/specs/lists/contracts.md` §1);
- `GET /kinorium/lists/{list}?page=&perpage=` — списки Кинориума (v2.29; `list` ∈ future|done|favorites|favorites_serial — FR-27 «Любимые сериалы»; фича-контракты `docs/specs/lists/contracts.md` §1);
- `POST /kinorium/status` — `{movie_id, status?, rating?, comment?}` → upstream `setStatus`;
- `POST /kinorium/status/delete/{movie_id}` — upstream `delStatus` (`del_type=status`); ядро Lampac не пропускает HTTP DELETE (BaseMod: только GET/POST/HEAD);
- `POST /kinorium/favorite` — `{movie_id, is_serial?, add?}` → добавление/удаление из «Любимых фильмов»/«Любимых сериалов» (v2.29 FR-26/FR-27; upstream `addItemtoCollection`/`removeItemfromCollection`/`listCollection`; фича-контракты §1.6/§2.13/§2.14);
- `POST /kinorium/favorite` — `{movie_id, is_serial?, add?}` → добавление/удаление из «Любимых фильмов»/«Любимых сериалов» (v2.29 FR-26/FR-27; upstream `addItemtoCollection`/`removeItemfromCollection`/`listCollection`; фича-контракты §1.6/§2.13/§2.14);
- `POST /kinorium/login` — `{email, password}` → вход (upstream `authInternal`, contracts §2.8):
  cookie-значение возвращается КЛИЕНТУ (сервер ничего не сохраняет); rate-limit 5 попыток / 10 мин на IP.

Data-эндпоинты (search/movie/history/status) требуют заголовок **`X-Kinorium-Auth: <cookie>`**;
без него — `401 auth_required` (плагин уходит в тихий режим). `health` и `login` — публичные.

Формат ошибок и коды — строго `contracts.md` §1.2. Авторизации у прокси НЕТ (закрытый
контур доверенной сети) — не открывайте `/kinorium/*` в интернет без WAF/BasicAuth.

## Установка

1. Скопировать каталог в `/opt/lampac/mods/kinorium/` (в контейнере — `/lampac/mods/kinorium/`):
   ```bash
   cp -r server/kinorium/. /opt/lampac/mods/kinorium/
   ```
2. Ничего кроме того создавать НЕ нужно: `auth.json` больше не используется (stateless).
   Legacy-файл `mods/kinorium/auth.json`, если остался на сервере, — удалить (координатор,
   после деплоя); строка `.gitignore` в lampac безвредна, можно оставить.
3. Добавить секцию в `/opt/lampac/config/init.conf` (проверить `python3 -m json.tool`):
   ```json
   "Kinorium": {
     "enable": true,
     "base_url": "https://ru.kinorium.com",
     "timeout_sec": 5,
     "min_request_interval_ms": 1000,
     "user_agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
     "cache": { "search_min": 1440, "movie_min": 360, "history_min": 5 }
   }
   ```
   Все поля кроме `enable` опциональны (значения по умолчанию — здесь же). Секреты в секции
   запрещены. `timeout_sec=5`: две попытки × 5 с = 10 с ≤ 12 с суммарного бюджета прокси (NFR-2);
   клиентский таймаут плагина — 15 с (M6-ревью 25.12.2026: глобальная очередь 1 запрос/с — при
   2+ устройствах с холодным кэшем одно открытие карточки = 3-4 upstream-вызова).
4. `docker compose restart lampac` (новый каталог в `mods/` требует рестарта).
5. Проверка: `docker logs lampac | grep kinorium` → `compilation kinorium`, `loaded module: kinorium`;
   `curl -s http://127.0.0.1:80/kinorium/health` → `{"ok":true,…,"upstream":…}`.

Готовый сценарий — `deploy/deploy.sh` в корне репозитория (копирует, правит `init.conf` и
`extensions.json`, перезапускает, проверяет; запускает координатор/ops, не dev).

> **Про троттлинг (M12):** WAF `limit_map` для `^/kinorium/` (30 req/s) применяется только
> если в `base.conf` включён WAF (`WAF.enable=true`) — при `WAF.enable=false` он инертен.
> Независимо от WAF модуль сам бережёт upstream: очередь на 1 параллельный запрос +
> интервал `min_request_interval_ms` — ГЛОБАЛЬНАЯ очередь на все устройства (домашний сервер,
> несколько юзеров; кэши с изоляцией по fp8 гасят majority запросов).

## Вход по логину/паролю (POST /kinorium/login) — авторизация УСТРОЙСТВА

Вход в Кинориум по email/паролю прямо из настроек плагина Lampa
(секция «Kinorium» → блок «Вход в Кинориум»). Каждое устройство входит отдельно —
сервер авторизацию НЕ хранит.

Как это работает:

1. Плагин отправляет `POST /kinorium/login {email, password}` (same-origin, HTTP без
   шифрования на участке браузер→прокси — осознанно для закрытого контура доверенной сети);
2. Модуль делает ОДИН запрос `POST https://ru.kinorium.com/handlers/authInternal/`
   (form-urlencoded: `email`, `password`, `internal=true`; браузерный UA +
   `X-Requested-With`; БЕЗ cookie auth — свежий вход; ретraев нет);
3. Успех = в `Set-Cookie` ответа есть cookie `auth=<urlencoded JSON {email,user_id,ukey,signature}>`
   — модуль нормализует её в каноническую форму и **возвращает клиенту**;
4. Ответ: `{ok:true, auth:"<значение cookie>", fingerprint:"xxxxxxxx"}` — на сервере НЕ
   остаётся ничего;
5. Плагин сохраняет cookie в `Lampa.Storage('kinorium_auth')` этого браузера (localStorage
   устройства), fingerprint — в `kinorium_auth_fp`, пароль НЕМЕДЛЕННО затирает и показывает Noty.

Дальнейшие запросы плагина несут `X-Kinorium-Auth: <cookie>`; прокси подставляет её как
`Cookie: auth=<value>` в upstream и изолирует кэши по `fp8 = SHA256(cookie)[0:8]`
(contracts §1.4 — данные устройств не смешиваются).

Гарантии контура секретов (NFR-3):

- **пароль не хранится нигде**: не пишется в логи, не возвращается в ответах, в Storage
  браузера живёт до момента отправки (после успеха затирается; при ошибке НЕ стирается —
  чтобы пользователь исправил опечатку);
- в логах — только маскированный email (`i***@domain`), результат и fingerprint cookie;
- cookie живёт в браузере устройства (риск localStorage принят осознанно: закрытый контур;
  сессия протухла → повторный вход на каждом устройстве).

Ограничения и защита:

- **rate-limit**: ≤5 попыток входа / 10 мин на IP (in-memory sliding-window,
  IP = `RemoteIpAddress`; `X-Forwarded-For` игнорируется — reverse-proxy нет, XFF
  подделываем; счётчик per-process — сбрасывается рестартом контейнера). Превышение → `429 rate_limited`;
- ошибки входа: `401 auth_failed` (неверные email/пароль), `401 confirm_email`
  (upstream требует подтверждения почты), `502/504` (upstream недоступен);
- формат `authInternal` не документирован (разведка по JS-бандлам сайта) и мог измениться —
  точка интеграции единственная: `KinoriumClient.LoginAsync` + контракты §2.8.

Пример ручной проверки (пароль из env, не из командной строки!):

```bash
curl -s -X POST http://127.0.0.1:80/kinorium/login \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$KINORIUM_LOGIN_EMAIL\",\"password\":\"$KINORIUM_LOGIN_PASSWORD\"}"
# → {"ok":true,"auth":"%7B%22email%22…","fingerprint":"…"}
# ВАЖНО: значение auth — секрет (cookie устройства); в логи/тикет не копировать

# проверка data-эндпоинта с полученной cookie:
curl -s 'http://127.0.0.1:80/kinorium/history?perpage=5' \
  -H "X-Kinorium-Auth: $COOKIE"   # → 200, items; без заголовка → 401 auth_required
```

**Fallback — ручная cookie из DevTools**: если вход сломался (антибот upstream, изменился
формат, требуется подтверждение почты), можно получить значение cookie `auth` вручную
(ru.kinorium.com → DevTools → Application/Storage → Cookies → `auth`, значение должно
начинаться с `%7B`) и использовать его в `X-Kinorium-Auth` / подставить в `kinorium_auth`
браузера устройства. Формат значения — urlencoded JSON (form-строка `email=…&ukey=…`
upstream МОЛЧА игнорирует — прод-грабли 25.12.2026; модуль form-строку канонизирует,
но полагаться не стоит).

## Диагностика

- `401 auth_required` — нет/пуст заголовок `X-Kinorium-Auth` (устройство не авторизовано —
  это НОРМАЛЬНО для невошедшего устройства; плагин при этом в тихом режиме, без Noty);
- `503 disabled` — модуль выключен (`enable:false`);
- `503 auth_expired` — сессия Кинориума протухла (смена пароля, logout везде) → плагин чистит
  локальную cookie и просит войти заново (1 раз за сессию);
- `502 upstream_error` / `504 upstream_timeout` — проблема на стороне Кинориума (ретраи ≤1 уже
  сделаны модулем);
- `429 rate_limited` — флуд на `/kinorium/*` (WAF/интервал) либо >5 попыток входа за 10 мин;
- логи контейнера: `docker logs lampac | grep -i kinorium` — cookie там нет по построению
  (только fingerprint); в логах входа — маскированный email.

Upstream — внутренние handlers без публичного API: при их изменении правятся `KinoriumClient.cs`
и `HistoryParser.cs` (единственная точка интеграции), контракты — `docs/specs/contracts.md` §2.