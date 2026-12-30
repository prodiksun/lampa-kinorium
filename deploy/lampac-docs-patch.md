# Замена текстов в README.md / AGENT.md репозитория lampac (tasks.md T4.5)

> **M1-РЕВИЗЫ 25.12.2026:** блоки 1–4 уже ВСТАВЛЕНЫ в `/opt/lampac/README.md` и `/opt/lampac/AGENT.md`
> в СТАРОЙ (доstateless) редакции — в них остались формулировки про `auth.json`/cookie владельца.
> Это НЕ добавление, а **ЗАМЕНА**: для каждого места ниже явно указано, какой СТАРЫЙ блок удалить
> (по заголовку + границам + опознавательным маркерам) и на какой НОВЫЙ заменить.
> Правило lampac §9: замена — в той же ревизии/коммите, что и файлы модуля+плагина.
> Файлы `/opt/lampac/README.md` и `/opt/lampac/AGENT.md` dev НЕ правил (жёсткая граница брифа) —
> применяет координатор вручную при коммите деплоя (или отдельным коммитом сразу после
> `deploy/deploy.sh`).

Границы проверены по состоянию `/opt/lampac/README.md` и `/opt/lampac/AGENT.md` на 25.12.2026
(номера строк ориентировочные — ищи по заголовкам/маркерам, не по номерам).

---

## Замена 1. README.md → строка `kinorium` в таблице «Сейчас подключены»

**УДАЛИТЬ** старую строку таблицы (секция `### Сейчас подключены`, после строки `TelegramAuthBot`;
~строка 152). Опознавательные маркеры старого текста: `история просмотра, статусы
(search/movie/history/setStatus/delStatus)` и ОТСУТСТВИЕ `login`/`X-Kinorium-Auth`:

```markdown
| `kinorium` | `/kinorium/*` — прокси к Кинориуму: рейтинги (kr/imdb/kp/mc), история просмотра, статусы (search/movie/history/setStatus/delStatus) | `"Kinorium": { "enable": true }` |
```

**ВСТАВИТЬ ВМЕСТО НЕЁ** новую строку:

```markdown
| `kinorium` | `/kinorium/*` — прокси к Кинориуму: рейтинги (kr/imdb/kp/mc), история просмотра, статусы (search/movie/history/setStatus/delStatus/login); stateless: cookie устройства в заголовке `X-Kinorium-Auth` | `"Kinorium": { "enable": true }` |
```

## Замена 2. README.md → раздел «Kinorium: рейтинги Кинориума и история просмотра»

**УДАЛИТЬ ВЕСЬ СТАРЫЙ РАЗДЕЛ**: от заголовка `## Kinorium: рейтинги Кинориума и история просмотра`
(~строка 329) и ДО (не включая) заголовка `## Обновление Lampac` (~строка 357; между ними пустая
строка). Опознавательные маркеры старого текста (их в новой версии НЕТ):
`от имени одного аккаунта владельца`, `cookie Кинориума живёт ТОЛЬКО в mods/kinorium/auth.json`,
`обновление cookie — без рестарта: заменить mods/kinorium/auth.json (mtime-перечитка)`.

**ВСТАВИТЬ ВМЕСТО НЕГО** новый раздел:

```markdown
## Kinorium: рейтинги Кинориума и история просмотра

Модуль `mods/kinorium/` (исходники и деплой — репозиторий `lampa-kinorium`, remote
`https://github.com/prodiksun/lampa-kinorium`) — тонкий STATELESS-прокси к внутренним
handlers `ru.kinorium.com` (мультипользовательский режим):

- маршруты `/kinorium/*`: `health`, `search`, `movie/{id}`, `history`, `POST /kinorium/status`,
  `POST /kinorium/status/delete/{id}`, `POST /kinorium/login` (контракты — `docs/specs/contracts.md`
  в репозитории проекта);
- секция `"Kinorium"` в `config/init.conf` (enable, base_url, timeout_sec,
  min_request_interval_ms, user_agent, cache.*); все поля кроме `enable` опциональны;
- **stateless-авторизация**: cookie Кинориума на сервере НЕ хранится (auth.json не
  используется). Каждое устройство входит само: `POST /kinorium/login {email, password}`
  (upstream `authInternal`) → прокси возвращает cookie ЗНАЧЕНИЕ клиенту; плагин хранит её
  в `Lampa.Storage` браузера устройства и несёт в заголовке `X-Kinorium-Auth` каждого
  запроса. Нет заголовка → `401 auth_required` (плагин деградирует тихо, без Noty);
  протухшая сессия → `503 auth_expired` (плагин чистит локальную cookie и просит войти);
- **изоляция кэшей по пользователям**: ключи search/movie/history включают
  `fp8 = SHA256(cookie)[0:8]` запроса — данные разных устройств не смешиваются;
- клиентский плагин `plugins/kinorium.js`: рейтинг Кинориума, user-бейдж и кнопка оценки
  в ряду full-карточки, автоскоринг просмотра (триггеры viewed/start/manual), ручное меню
  оценок, форма входа в настройках; автозагрузка — запись в `LampaWeb.customPlugins`;
  каталог store — запись в `plugins/extensions.json` («Разное»);
- **секреты**: пароль входа одноразовый (не логируется, не сохраняется); cookie-значение
  в логах/ответах API не светится (допустимо: fingerprint 8 hex); cookie живёт в браузере
  устройства (localStorage) — риск осознан для закрытого контура;
- деплой/откат — `deploy/deploy.sh` и `tests/SMOKE.md` репозитория проекта (запускает ops);
  откат: `"Kinorium": {"enable": false}` + restart, плагин — `status:0` в customPlugins;
- диагностика: `docker logs lampac | grep kinorium` (`compilation kinorium` →
  `loaded module: kinorium`), `curl -s http://127.0.0.1:80/kinorium/health`.

Upstream — внутренние handlers без публичного API (post 2020 г. «API полузакрыт»): при
изменении форматов правятся `KinoriumClient.cs`/`HistoryParser.cs` (единственная точка
интеграции), проверка — `tests/integration/` репозитория проекта.
```

## Замена 3. AGENT.md → пункт «### 15. Kinorium» в «Ключевых правилах»

**УДАЛИТЬ СТАРЫЙ ПУНКТ ЦЕЛИКОМ**: от заголовка `### 15. Kinorium (модуль mods/kinorium + плагин
plugins/kinorium.js)` (~строка 266) и ДО (не включая) заголовка `## Размещение на сервере
(обновлено 06.10.2026)`. Опознавательные маркеры старого текста (их в новой версии НЕТ):
`cookie Кинориума — только mods/kinorium/auth.json`, `Обновление cookie без рестарта: заменить
auth.json (модуль перечитывает по mtime)`, `сначала auth.json`.

**ВСТАВИТЬ ВМЕСТО НЕГО** новый пункт (тот же номер 15):

```markdown
### 15. Kinorium (модуль `mods/kinorium` + плагин `plugins/kinorium.js`)

- Исходники и деплой — отдельный репозиторий `lampa-kinorium` (`github.com/prodiksun/lampa-kinorium`);
  в lampac лежат только артефакты: `mods/kinorium/` (Roslyn-компиляция при старте) и
  `plugins/kinorium.js` (статика). Правки — в репозитории проекта, перенос — `deploy/deploy.sh`.
- Секция `"Kinorium"` в `config/init.conf`; runtime-фильтр `enable`. Секреты в секции запрещены.
- **STATELESS-авторизация (с 25.12.2026)**: cookie Кинориума на сервере НЕ хранится
  (`mods/kinorium/auth.json` больше не читается/не пишется; legacy-строка `.gitignore`
  `mods/kinorium/auth.json` безвредна — можно оставить). Каждое устройство входит само
  (`POST /kinorium/login` → cookie возвращается клиенту) и несёт её в заголовке
  `X-Kinorium-Auth`; cookie живёт в браузере устройства (Lampa.Storage/localStorage).
- Деградация: нет заголовка `X-Kinorium-Auth` → data-эндпоинты = `401 auth_required`
  (плагин тихо скрывает UI); протухшая сессия upstream → `503 auth_expired` (не кэшируется;
  плагин чистит локальную cookie и просит войти заново). Контейнер стартует всегда.
- Кэши прокси изолированы по пользователям: ключи включают `fp8 = SHA256(cookie)[0:8]`
  запроса (иначе данные устройств смешиваются). Cookie-значение в логах нет (только fp8).
- Диагностика: `docker logs lampac | grep -i kinorium`; `curl -s http://127.0.0.1:80/kinorium/health`;
  интеграционные тесты — `tests/integration/` в репозитории проекта (read-only по умолчанию;
  data-проверки требуют заголовка `X-Kinorium-Auth` из env `KINORIUM_TEST_COOKIE`).
- Плагин раздаётся из `plugins/` (host-mount в `/lampac/wwwroot/plugins`), автозагрузка —
  `LampaWeb.customPlugins` в init.conf (runtime, без рестарта); после правки
  `plugins/extensions.json` сбрасывать кэш: `docker exec lampac rm -rf /lampac/cache/static/59`.
- Не открывать `/kinorium/*` в интернет: прокси не авторизуется на уровне прокси (закрытый
  контур, см. §10); вход по паролю гоняет пароль по HTTP внутри контура (осознанное решение).
```

## Замена 4. README.md → строка `/kinorium/*` в разделе «Безопасность»

**УДАЛИТЬ** две СТАРЫЕ строки списка «Безопасность» (после строки про `/adminpanel`, `/weblog`, …;
~строки 446–447). Опознавательные маркеры старого текста: `с cookie-авторизацией владельца`,
`секреты — mods/kinorium/auth.json, в git не попадают`:

```markdown
- `/kinorium/*` — прокси к внешнему Кинориуму с cookie-авторизацией владельца: только доверенная
  сеть, не публиковать (секреты — `mods/kinorium/auth.json`, в git не попадают).
```

**ВСТАВИТЬ ВМЕСТО НИХ** новые строки:

```markdown
- `/kinorium/*` — прокси к внешнему Кинориуму, STATELESS (cookie устройства — в заголовке
  `X-Kinorium-Auth`, на сервере не хранится): только доверенная сеть, не публиковать
  (вход по паролю гоняет пароль по HTTP внутри контура — осознанное решение 25.12.2026).
```

---

### Чеклист reviewer (T4.5, M1-ревизия)

- [ ] Замена 1: строка `kinorium` в таблице «Сейчас подключены» (README.md) заменена (есть `login`/`X-Kinorium-Auth`);
- [ ] Замена 2: раздел «Kinorium…» (README.md) заменён целиком (между ним и `## Обновление Lampac`);
- [ ] Замена 3: пункт «### 15. Kinorium» (AGENT.md) заменён целиком (до `## Размещение на сервере`);
- [ ] Замена 4: строка `/kinorium/*` в «Безопасности» (README.md) заменена;
- [ ] **СТАРЫЕ формулировки про auth.json УДАЛЕНЫ**: `grep -n "auth.json" /opt/lampac/README.md /opt/lampac/AGENT.md`
      даёт ТОЛЬКО упоминания «не хранится/не используется/legacy-строка gitignore» (новые формулировки);
      фраз `живёт ТОЛЬКО в mods/kinorium/auth.json`, `заменить auth.json`, `mtime-перечитка`,
      `auth.json.example` — не встречается НИГДЕ;
- [ ] `grep -c "X-Kinorium-Auth" /opt/lampac/README.md /opt/lampac/AGENT.md` > 0 в обоих файлах;
- [ ] `.gitignore` lampac содержит `mods/kinorium/auth.json` (legacy-строка, остаётся как есть;
      `deploy/deploy.sh` её больше не трогает — stateless-ревизия);
- [ ] всё это — в той же ревизии/коммите, что и файлы модуля+плагина (правило lampac §9).