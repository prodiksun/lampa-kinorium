# AGENT.md — правила работы с проектом lampa-kinorium

Интеграция Кинориума в Lampa/Lampac. Человек и ИИ-агенты читают ответы **только на русском**.
Проект живёт на VM `внутренняя VM`: `/opt/lampa-kinorium` (этот репозиторий, ветка `main`,
remote `origin → github.com/prodiksun/lampa-kinorium` (SSH-порт 222); `github →
github.com/prodiksun/lampa-kinorium` — публичный orphan-снимок). Локальный клон —
`/Users/prodik/Project/homelab/lampa-kinorium`. Развёртывание — `/opt/lampac`
(Lampac 1.93.2, контейнер `lampac`; репозиторий/правила — `AGENT.md` того проекта).

## Источники правды (порядок приоритета)

1. `docs/specs/` — spec.md (цели/FR/NFR/SC), plan.md (архитектура/решения D1–D5/риски),
   data-model.md (сущности/конфиг/кэши), contracts.md (REST-контракты + инварианты §7),
   tasks.md (задачи/границы ответственности).
2. Живой контейнер: `docker exec lampac sh -c '...'` (модуль, конфиги, логи).
3. Шаблоны Lampac для C#: `/lampac/module/DLNA/`, `mods/Tracks` (локальный клон
   `/Users/prodik/Project/llm/Lampac`), HTTP-API — только те, что видны в шаблонах.
4. Логи: `docker logs lampac`.

## Spec Kit (SDD) — процесс новой разработки

- Установлен `specify-cli` (`uv tool install specify-cli`); репозиторий инициализирован:
  `specify init --here --integration opencode --script sh`.
- Команды агента (OpenCode): `.opencode/commands/speckit.*.md` —
  `/speckit.constitution`, `/speckit.specify`, `/speckit.plan`, `/speckit.tasks`,
  `/speckit.implement` + опциональные `/speckit.clarify`, `/speckit.analyze`,
  `/speckit.checklist`.
- Конституция проекта: `.specify/memory/constitution.md` (принципы: spec-first,
  самодостаточный плагин, чистая логика/IO, test-first, тихая деградация, забота о ТВ).
- Шаблоны: `.specify/templates/`; скрипты: `.specify/scripts/bash/`
  (create-new-feature.sh, setup-plan.sh, setup-tasks.sh, check-prerequisites.sh).
- Артефакты фич — в `specs/NNN-<имя>/` (spec.md, plan.md, data-model.md, tasks.md).
  Первая фича: `specs/001-tile-visuals/` (FR-33 — цветные плитки списков).
- Исторические спеки FR-1…FR-32 (`docs/specs/lists/`) остаются источником правды по
  контрактам/инвариантам (§7); новые фичи оформляются в формате spec-kit со
  ссылками на contracts.md.

## Границы ответственности (tasks.md §0 — жёстко)

| Роль | Может | Не может |
|---|---|---|
| **dev** (субагент) | писать код+тесты в этом репозитории; гонять `node --test`, `node --check`, `bash -n`, `python3 -m py_compile`; писать `deploy/deploy.sh` (НЕ запускать) | деплоить; пушить; трогать `/opt/lampac` руками (только чтение); коммитить в lampac; создавать GitLab-проект; ставить пакеты на VM |
| **reviewer** | ревью diff против инвариантов (spec §7, contracts §7), до деплоя | чинить код |
| **координатор (main)/ops** | запускать `deploy/deploy.sh` на VM; коммит+push в этот репозиторий и в lampac; live-проверка логов/health; обновление cookie; интеграционные тесты live (в т.ч. `--write`) | — |

Git в этом репозитории: коммитит координатор. Правила lampac для push применяются и здесь
(remote — GitLab (внутренний адрес, SSH-порт 222): `-c user.name=prodik -c user.email=prodik@sbk`,
`GIT_SSH_COMMAND="ssh -i /root/.ssh/id_rsa_prodik -p 222" git push origin main`).

## Субагенты (обязательно делегировать)

Координатор (main) НЕ делает работу сам — делегирует субагентам по ролям (таблица выше):

- **dev** — весь код + тесты в этом репозитории (`client/`, `server/`, тесты; `node --check`,
  `node --test`). Не деплоит, не пушит, не трогает `/opt/lampac` (только чтение).
- **reviewer** — независимое ревью diff против инвариантов (spec §7, contracts §7) до деплоя.
- **explore / explorer** — read-only поиск и диагностика (код, спеки, логи, метрики, инфраструктура).
- **qa** — верификация (тест-сьют, линтер, контракт-проверки, live-smoke); не чинит.
- **docs** — синхронизация README/AGENT/specs/контрактов после изменений кода.

Координатор ставит субагенту задачу с полным контекстом (пути файлов, якоря правок,
инварианты, команды проверки) и принимает результат. Деплой, коммит и push — координатор.
Мелкие правки доков (≤ нескольких строк) допустимо делать прямо; код / фичи / фиксы —
только через dev-субагента.

## Инварианты (нарушение = не готово)

1. **Секреты (NFR-3, stateless с 25.12.2026)**: сервер НЕ хранит cookie Кинориума —
   авторизация per-request (заголовок `X-Kinorium-Auth`), cookie живёт в браузере устройства
   (`Lampa.Storage`: `kinorium_auth`/`kinorium_auth_fp`); `auth.json`/`auth.json.example`
   УДАЛЕНЫ из репозитория. Пароль входа одноразовый: не логируется (допустимы: маскированный
   email, результат), не сохраняется, затирается в Storage после успеха. Проверка:
   `git grep -iE "ukey|signature"` — только спеки/README с плейсхолдерами и описанием формата.
   В логах, тестах, фикстурах cookie нет; допустимо: длина + SHA-256 fingerprint (8 hex).
   Cookie из integration-тестов — только env `KINORIUM_TEST_COOKIE` (не в репозитории).
2. **Деградация (NFR-1)**: любой сбой ветки Kinorium (модуль не загружен, 404, 5xx, протухшая
   сессия, изменение upstream) НЕ влияет на базовую работу Lampa. Формат ошибок прокси —
   только единый из contracts.md §1.2 (коды: invalid_params/not_found/disabled/auth_required/
   auth_expired/upstream_error/upstream_timeout/rate_limited/internal_error/auth_failed/
   confirm_email).
3. **Контракты**: `/kinorium/*` и формы ошибок — ровно contracts.md §1; upstream-контракты —
   §2 (изменение формата чинится в `KinoriumClient.cs`/`HistoryParser.cs` — единственной
   точке интеграции — и в контрактах там же).
4. **Вежливость к upstream (FR-9)**: очередь 1 параллельный запрос, интервал
   `min_request_interval_ms`, кэши (search 24 ч / movie 6 ч / history 5 мин), ретраи ≤1
   только на timeout/5xx. Ошибки и `auth_expired` не кэшируются.
5. **Тесты (NFR-5)**: клиентская логика — чистые функции в `client/kinorium.js` (dual-mode:
   `module.exports` до обращения к window/Lampa) + `node --test client/test/` без npm-зависимостей;
   парсинг/HTTP — на сервере, покрыт integration-скриптами `tests/integration/` (read-only по
   умолчанию; write — только `--write` с обязательным restore). Внешний upstream в юнит-тестах
   НЕ дёргается.
6. **Язык (NFR-6)**: все UI-строки плагина и документация — на русском.
7. **Фикстуры** `client/test/fixtures/` — реальные данные (созданы координатором), НЕ переписывать.
8. **Совместимость (NFR-7)**: C# — без внешних NuGet (только то, что есть в образе lampac:
   Shared, Newtonsoft.Json, System.*); плагин — без изменений ядра Lampa/lampac.

## Исключение: PII в фикстуре истории (решение координатора, W4)

`client/test/fixtures/history_fragment.html` содержит **реальные данные просмотра владельца**
(user_id, имена, комментарии, даты). Это принято сознательно: репозиторий `lampa-kinorium` —
**приватный** (свой GitLab), данные принадлежат владельцу. Следствия:

- репозиторий обязан оставаться приватным;
- при переезде на публичный хост (или открытии доступа) — фикстуру **вычистить/заменить
  синтетикой** до первого публичного коммита;
- упоминания в tasks.md/contracts.md «фикстуры — реальные данные» считать согласованными.

## Команды

```bash
# юнит-тесты (node ≥ 20; на VM установлен /usr/bin/node v20.19.2)
node --check client/kinorium.js
node --test client/test/        # ожидалось: 53+ pass, 0 fail

# синтаксис скриптов
bash -n deploy/deploy.sh
python3 -m py_compile tests/integration/*.py
python3 -m json.tool server/kinorium/manifest.json   # и любой JSON репозитория

# деплой — ТОЛЬКО координатор/ops:
bash deploy/deploy.sh            # на VM; внутри — проверки, git commit+push /opt/lampac
bash deploy/deploy.sh --no-git   # без git-шага
```

## Диагностика

- `docker logs lampac | grep -i kinorium` → ожидаются `compilation kinorium`, `loaded module: kinorium`,
  0 ошибок; cookie в логах нет по построению (stateless: только fingerprint при входе);
- `curl -s http://127.0.0.1:80/kinorium/health` → `{"ok":true,…,"upstream":…}` (поля `auth` БОЛЬШЕ НЕТ);
- `401 auth_required` на `/kinorium/search|movie|history|status` — НОРМАЛЬНО для устройства без
  заголовка `X-Kinorium-Auth` (не вошёл в Кинориум); плагин в тихом режиме (без Noty);
- `503 disabled` — `enable:false`; `503 auth_expired` — сессия Кинориума протухла (лечится
  повторным входом на устройстве: плагин чистит `kinorium_auth` и просит войти заново);
- модуль «не найден» (404 на всех `/kinorium/*`) — чеклист AGENT.md lampac §6 (фильтры,
  манифест, рестарт после добавления каталога в `mods/`);
- плагин не виден в браузере — HTTP-статус `http://127.0.0.1:80/plugins/kinorium.js`, запись
  в `LampaWeb.customPlugins`, кэш `/extensions` (`docker exec lampac rm -rf /lampac/cache/static/59`);
- версия плагина — в console браузера: строка `[kinorium] plugin v2.x …` (маркер
  `KINORIUM_PLUGIN_VERSION` в `client/kinorium.js`). Нужен чтобы отловить устаревший кэш Lampa,
  который отдаёт старую ревизию `plugins/kinorium.js` (лечится сбросом `/lampac/cache/static/59`
  + жёсткой перезагрузкой браузера);
- диалог оценки — изолированный оверлей `.kinorium-rate-dialog` (свой CSS, НЕ ядровой
  `L.Select`). Если после оценки клавиши «умирают» или панель невидима/не закрывается — в первую
  очередь проверить версию плагина в console (см. выше): скорее всего закэширована старая
  ревизия с ядровым Select;
- полный чеклист после деплоя — `tests/SMOKE.md`.

## Хук меню «Избранное» и статус-бейдж (v2.17–v2.18, 28.12.2026)

- Статусы Кинориума ставятся из меню «Избранное» Lampa через чисто клиентскую обёртку
  `Lampa.Select.show` (см. README). Lampac НЕ меняем — иначе слетит при обновлении.
- Детект меню — по заголовкам (`title_book`/`title_like` через `Lampa.Lang.translate`):
  в текущем билде app.min.js пункты меню «Избранное» несут только `title`, без `where`.
- Бейдж статуса на карточке (v2.16–v2.17): рендерится только при наличии status или
  rating; шрифт 1.3em, отступ снизу 10px (запрос 28.12.2026).
- ОГРАНИЧЕНИЕ UPSTREAM: per-movie статус/рейтинг берётся из user-map ответа Search
  (Controller.EnrichUserFromSearch). Для части тайтлов (напр. сериал 9871945
  «Гарри Поттер» 2026) upstream в user-map не включает id — бейдж не загорится, даже
  если статус успешно установлен (POST ok). Это ограничение данных Кинориума, не баг.

## Проверка: код Lampac не изменён + подключение плагина (28.12.2026)

- По запросу пользователя проверено (git-история `/opt/lampac`, образ контейнера):
  интеграция Kinorium НЕ меняет код Lampac/Lampa.
- Kinorium-коммиты в `/opt/lampac` (6a10a3d, 6d27158, ef3c245, 2663f0c, 102d3cc) трогают
  только новые файлы: `mods/kinorium/*`, `plugins/kinorium.js`, `plugins/extensions.json`,
  доки (README/AGENT/.gitignore). `lampa-main/` (клиент) и встроенные `module/*` не тронуты.
- Единственное изменение внутри образа контейнера — встроенный модуль
  `module/TorrServer/Controller.cs` (1 строка кода + комментарий: префикс `/ts` для
  веб-морды TorrServer — отдельная задача, не Kinorium; бэкап `.bak.20261228`;
  при обновлении образа правка пропадёт).
- Все компоненты Kinorium лежат в bind-mount каталогах (`plugins/`, `mods/`, `config/`) —
  переживают обновление Lampac. Хук меню «Избранное» и бейдж — чисто клиентские (плагин);
  статусы/рейтинги/вход идут через серверный модуль-прокси `mods/kinorium/`
  (отдельный каталог, не ядро).
- Подключение плагина в Lampa: Настройки → Плагины, путь до GitLab-репы
  `https://github.com/prodiksun/lampa-kinorium` (raw: `.../-/raw/main/client/kinorium.js`);
  рабочая альтернатива — копия, выдаваемая Lampac: `http://<lampa-host>/plugins/kinorium.js`.
  Нюанс: репозиторий приватный (анонимный web/raw → 302 sign_in / 404) — для подключения
  по URL с чистого Lampa нужен доступ к репозиторию либо URL, выдаваемый Lampac.
  Push-remote на VM: `git@github.com:prodiksun/lampa-kinorium.git` (GitLab,
  SSH-порт 222; на порт 22 ключ id_rsa_prodik не принимается).
- Публичный снимок GitHub (`github.com/prodiksun/lampa-kinorium`, orphan main): строится
  с VM из текущего дерева; ДОКИ в снимке нейтрализуются (внутренний GitLab / <lampa-host> /
  внутренняя VM → нейтральные формулировки + github-зеркало), КОД снимка идентичен
  внутреннему дереву (запрос пользователя 28.12.2026: для GitHub отдельно нужны только
  README/доки). Ручная операция координатора; историю public-репозитория чистим
  orphan-коммитом (внутренние домены не должны светиться в публичной ИСТОРИИ).

## «Смотрю» = флаг isNow, а не status='now' (v2.22–v2.23, 28.12.2026)

КЛЮЧЕВАЯ НАХОДКА (диагностика «нажал Смотреть — статус не проставился»):
- На сайте Кинориума «Смотрю» — это флаг **isNow** (orthogonal к status), а не
  значение status. JS сайта (knrm.defer.min): `isNow && (user.status = "now")`,
  `isNow ? "now" : "no_status"` — статус «Смотрю» выводится из isNow.
  Живой setStatus с `isNow=1` → `result.isNow=true`; `status='now'` сайт ИГНОРИРУЕТ.
- Прокси (KinoriumClient.SetStatusAsync) раньше слал `isNow=""` зашитым + `status='now'`
  → «Смотрю» не ставилось НИ из меню, НИ из триггера. ИСПРАВЛЕНО (v2.22): для
  status='now' шлём `isNow=1` и пустой status; для done/future/never — как раньше.
- Бейдж плагина (v2.23): приоритет `is_now` (или status='now') → «Kinorium: Смотрю»,
  затем рейтинг («Kinorium: N»), затем имя статуса. Иначе фильм с is_now + рейтингом
  показывал бы «Kinorium: <рейтинг>» вместо «Смотрю».
- Триггер «Смотреть» (v2.23): шлёт чистый now БЕЗ рейтинга (наличие рейтинга на сайте
  превращает запись в «Оценка»/done и конфликтует с «Смотрю»). autoScoreStart не
  дублирует уже установленный is_now.
- delStatus снимает status, но НЕ is_now и НЕ rating (проверено).
- Временный артефакт диагностики: у kid 9871945 (Гарри Поттер 2026) остался rating=7
  (от авто-отправки до фикса; в diagnostic-тестах v2.27–v2.28 менялся 6→7, через API
  не снимается); status/is_now сброшены — рейтинг снимается только на сайте Кинориума.

## Центрирование экрана выбора списков (FR-36, 30.12.2026)

- Запрос пользователя 30.12.2026: «сделай по центру страницы… текст по центру и
  чтобы уместились в одну строку, если нужно расширь плитки».
- `.kinorium-chooser` → flex-колонка + `align-items:center` (заголовок и ряд по центру);
- `.kinorium-grid` → `justify-content:center`;
- `.kinorium-tile` → 15em → **18em** по ширине (высота 15em), чтобы подписи
  «Любимые фильмы»/«Любимые сериалы» умещались в одну строку;
- `.kinorium-tile__body` → `text-align:center`; `.kinorium-tile__title` → `white-space:nowrap`;
- Спека FR-008 обновлена (ограничение «квадрат 15em» снято FR-36); версия 2.33.
- Живьём (прод, браузер): gapL=112/gapR=112 (симметрия), все 4 заголовка lines:1,
  overflow:false, align:center, nowrap; плитки 547×456 (18em×15em). Тесты 224/224.

## Центрирование меню фильтра/сортировки (FR-35, 29.12.2026)

- Запрос пользователя 29.12.2026: «сделай это меню посередине» (панель была у
  верхнего края). Обёртка `.kinorium-drawer__inner` (min-height:100% + flex
  justify-content:center — безопасный паттерн: уровень 1 центрируется, длинный
  уровень 2 растягивается и скроллится без обрезки верха); padding перенесён с
  `.kinorium-drawer` на обёртку; опции/секции добавляются в обёртку (clearBody
  чистит её). Живьём: центр блока 638 vs центр вьюпорта 653 (паддинги),
  display:flex/justify-content:center. Тесты 224/224.

## Компактные настройки Кинориума (FR-34, 29.12.2026)

- Запрос пользователя 29.12.2026: «тут много пунктов и можно сократить» (скриншот
  настроек: Email/Пароль/Войти/Статус с дублирующими описаниями).
- Спека spec-kit `specs/002-settings-trim/` (spec/plan/tasks).
- Реализация (client/kinorium.js): чистая `kinoriumSettingsVariant(authed)`
  (authed — компактный: функциональные + статус + «Выйти»; anon — полный с блоком
  входа); общая таблица `kinoriumSettingsDefs()` (title-параметр удалён,
  описания-дубли убраны, добавлен `kinorium_logout_button`; пароль values:{}
  сохранён); `initSettings(variant)`; `kinoriumReconfigureSettings()` —
  removeComponent/removeParams (ядро 1.93.2 имеет) + регистрация по
  variantFromAuth(); фолбэк без remove* — полный набор SETTINGS_ALL (деградация
  v2.31); button-слушатель идемпотентный; «Выйти» стирает auth/fp + Noty;
  успешный вход → reconfigure в authed; стартовый initSettings по variantFromAuth().
- Тесты 221/221 (+9: варианты/старты/logout/вход→authed/fallback); live на проде
  (авторизован): 7 строк, блок входа отсутствует, «Статус» + «Выйти»; anon
  (локальный стенд): 9 строк с блоком входа.
- Само-ревью по пути поймало неопределённый `api` в reconfigure (remove* молча
  пропускались → дубли параметров на реальном ядре) — исправлено.
- Ревью 29.12.2026: `variantFromAuth()` переведён на sanity-гейт `hasLocalAuth()`
  (мусорная cookie не выбирает authed-набор); reconfigure обёрнут в try/catch
  (NFR-1); версия плагина 2.32 (маркер устаревшего кэша); тесты 223/223.
- Live-баг 29.12.2026 (пользователь: «нажал выйти, ничего не произошло»):
  `Lampa.Storage.remove` в ядрах Lampa НЕ трогает localStorage — Noty была, а
  cookie оставалась. Фикс: `kinoriumWipeAuth()` (Storage.remove + прямой
  `localStorage.removeItem`, best-effort) в logout и notifyAuthExpired;
  тесты 224/224.

## Цветные плитки списков v2.31 (FR-33, 29.12.2026)

- Запрос пользователя 29.12.2026: «нужно сделать либо цветные, либо использовать
  какие нибудь фото для списков Кинориум» (скриншот: 4 одинаковые тёмные плитки).
  Выбран ЦВЕТНОЙ вариант: фото потребовали бы сетевых ассетов (нарушение
  самодостаточности/памяти ТВ); фото — возможна отдельной фичей позже.
- Спека — spec-kit-фича `specs/001-tile-visuals/` (spec/plan/data-model/tasks);
  палитра 4 градиентов + глифы + fallback — в `data-model.md`.
- Реализация (client/kinorium.js, v2.31): TILE_THEMES + чистая
  `kinoriumTileTheme(list)` → {mod, glyph} (гейт `hasOwnProperty` — наследуемые
  ключи типа constructor/__proto__ НЕ проходят; неизвестный ключ → {null, ''});
  `kinoriumTileNode(list, doc)` — DOM-билдер слоёв bg→art→scrim→body. CSS:
  4 `linear-gradient(160deg)` (плоский цвет темы убран — edge case «webview без
  градиента» даёт базовый #262829), скрим к низу, глиф top-right opacity .32,
  счётчик белый .85; focus: inset #2e9bcb + ::after z-index 2 + brightness(1.06);
  геометрия 15em/wrap НЕ тронута; ноль сетевых запросов.
- Тесты: 212/212 (+4 к базовым 208). Интеграционный `test_lists.py` read-only
  PASS=17/FAIL=0 на локальном стенде `tests/local/docker-lampac.sh` (образ
  ghcr.io/lampac-nextgen/lampac:1.93.2; ядро lampa-main в образ ОТСУТСТВУЕТ —
  монтируется, KINORIUM_LOCAL_CORE).
- Ревью: APPROVED (все 4 замечания закрыты: наследуемые ключи палитры, проверка
  0-запросов после флеша очереди, DOM-тест unknown-ключа, fallback без градиента).
- Живая проверка на проде (координатор): 4 градиента / глифы / focus-рамка /
  0 запросов на повторном открытии экрана списков.

## Списки Кинориума v2.30 (28.12.2026): кэш количеств + scroll-to-focus панели

- FR-30 (запрос пользователя: «кешировать кол-во элементов в списках, чтобы постоянно не
  грузить»): stale-while-revalidate количеств на плитках экрана выбора поверх
  `kinorium_lists_meta` — плитка ВСЕГДА показывает последнее известное total («…» только
  если записи нет); запрос количеств уходит лишь при отсутствии записи (fg) либо если
  данным старше TTL_META_REFRESH=1ч / они инвалидированы мутацией (ts=0) — фоновый (bg)
  запрос обновляет плитку по успеху, при ошибке молчит (старое число остаётся, без Noty);
  чистые listsMetaEntry/listsMetaPlan/listsMetaInvalidate + kinoriumInvalidateListsMeta
  (мутации favorite/status — те же множества, что kinoriumListCache.evictByLists);
  +11 тестов (plan/entry/invalidate + стенд: stale сразу без запросов, bg, fg,
  инвалидация). Live (координатор 28.12.2026): все 4 количества видны СРАЗУ (302 мс,
  из кэша), ноль запросов perpage=1 при открытии экрана выбора.
- live-баг 7 (28.12.2026, «не нашёл фильмы/сериалы в меню фильтрации»): секция «Тип»
  ниже сгиба (замеры живьём: scrollHeight=1675 vs clientHeight=1260; после 10×ArrowDown
  scrollTop=0, фокус «Фильмы» вне видимой области) — панель НЕ скроллилась за фокусом,
  пользователь не видел «Фильмы/Сериалы» (на ТВ недоступна вовсе). ФИКС:
  kinoriumDrawerScrollIntoView(doc, el) в setIdx после обновления классов (поле 8px у
  краёв, инстантно, best-effort); offsetParent=doc (position:fixed); чистая функция +
  тесты (в окне/над/под/границы ±8). Live: после 10×Down фокус «Фильмы», scrollTop=199,
  пункт в видимой области.
- Версия 2.30. Тесты 199/199. Деплой координатором 28.12.2026 (клиент + сброс
  /lampac/cache/static/59; md5 совпадает, версия в выдаче плагина — 2.30).
- FR-32 (запрос пользователя 28.12.2026: «нужно сделать кеширование всех списков»):
  stale-while-revalidate содержимого списков — кэш FR-28 работал только в пределах
  10 мин; теперь `kinoriumListPlan` → fresh (≤10 мин, 0 запросов) / stale (≤24 ч:
  рендер из кэша СРАЗУ + 1 фоновый запрос на ключ, in-flight-guard, по успеху put
  без перерендера, по ошибке тихо) / none (нет записи / >24 ч / после мутации —
  загрузка+запрос); `getStale` в createListCache, лимиты/LRU/quota инвариантны;
  пагинация покрыта. Тесты 208/208 (+7); live: stale-рендер 103 мс + 1 bg,
  ts кэша обновлён по успеху.
- FR-31 (запрос пользователя 28.12.2026, скриншот панели): секция «Годы» урезана до
  «Все годы / 2020-е / 2010-е / 2000-е / Старше 2000» (1980-е/1970-е/1960-е/«Раньше»
  убраны из YEAR_FILTERS); «1990-е» заменено на ОТКРЫТУЮ снизу «Старше 2000»
  (min=null, max=1999 — до 1999 включительно; запрос пользователя: «1990-е»
  скрывала более старые); уровень 2 «Фильтрация» = 8 элементов вместо 12 (меньше
  прокрутки); серверная валидация годов не тронута.

## Списки Кинориума в меню Lampa (v2.29, 28.12.2026)

- Запрос пользователя: пункт «Кинориум» в ЛЕВОМ меню Lampa со списками аккаунта
  (Буду смотреть / Любимые фильмы / Просмотрено) и переходом из элемента списка
  в карточку Lampa для просмотра. Решения пользователя: ровно три списка;
  экран-выбор — квадратные плитки, количество снизу; переход в карточку — авто
  при точном совпадении оригинального названия+года, иначе выбор из топ-5.
- Контракт прокси: `GET /kinorium/lists/{list}?page=&perpage=` (list ∈ future|done|
  favorites; perpage ≤ 50) — docs/specs/lists/contracts.md §1; ошибки — единый §1.2;
  кэши `kinorium:lists:<fp8>:<list>:<page>:<perpage>` (10 мин) и
  `kinorium:collcache:<fp8>` (ulist_id favorites, 6 ч).
- Upstream (проверено живьём 28.12.2026): `getStatusList` с `filter[status][]=future|
  done&type=self[&user_id=]&order=date&requestMode=onlyList` (будущее 371, просмотрено
  1334 у владельца); `myCollection?collection_id=<ulist_id>&obj_type=movie`
  (`special=` НЕ принимается); `ulist_id` special «favorites» резолвится per-user из
  `collection_cache` (скрытый див в result.html; D8, хардкод запрещён; у владельца
  список favorites ПУСТ — count=0, это нормально, NFR-8: 200 total:0).
- Элементы списков богаче истории: `name_orig` (оригинальное название из
  `.item__name-orig` / `filmList__small-text`), `year` (ПЕРВЫЙ 4-значный год; у
  сериалов — начало диапазона = TMDB first_air_date), `is_serial` (+span «Сериал»),
  несколько img-постеров у done. Парсер — НОВЫЙ `ListParser.cs` (D7; HistoryParser
  и /kinorium/history не тронуты); фикстуры L0: lists_future_fragment.html,
  lists_done_fragment.html, mycollection_fragment.html (реальный HTML upstream;
  PII-оговорка та же, что для history_fragment.html — данные владельца, принято
  сознательно).
- Внешних ID у Кинориума НЕТ (movieTooltip v=5, SSR+JSON-LD, IMDb-блок — не ссылка;
  проверено) → маппинг kid→карточка только поиском: TMDB `search/multi` через
  `Lampa.Api.sources.tmdb` (query пред-энкодим — ядро не энкодит само), запрос
  `name_orig || name`, повтор по `name` при 0 результатов; сильный матч = точное
  совпадение оригинальных названий + равенство годов + тип (D10); открытие
  `Activity.push({component:'full', id, method, source:'tmdb'})`.
- UI: пункт меню — паттерн kinopoisk.js (`menu__ico`, иконка = favicon Кинориума
  data-URI PNG 64×64 + CSS `filter:none !important` против инверсии ядра);
  компоненты `kinorium` (плитки) и `kinorium_list` (`Lampa.InteractionCategory`;
  пагинация — метод ядра `nextPageReuest`, опечатка 3.4.7 подтверждена в
  app.min.js; хук клика — `cardRender`-подмена `card.onEnter`); без авторизации
  пункт виден, клик → Noty (FR-14).
- FR-23/FR-24 (запросы пользователя 28.12.2026): head-кнопки фильтра/сортировки
  УДАЛЕНЫ; правое меню ДВУХУРОВНЕВОЕ (уровень 1 «Фильтрация»/«Сортировка» с текущим
  состоянием в лейблах; уровень 2: секции «Годы»+«Тип» / три опции сортировки;
  Back-мемория уровня 1); детерминированный триггер — псевдо-карточка «≡ Меню
  фильтров» в конце сетки (только на последней странице, только future; onEnter+click)
  + правый ввод {39,22,5} у края; фильтр типа «фильм/сериал»: upstream НЕ поддерживает
  (проверено: obj_type/type-варианты не меняют total) → прокси full-scan страниц
  (кэш kinorium:listscan:<fp8>:<list>:<ymin>-<ymax>:<order>:<type>, TTL lists_min) +
  фильтрация по is_serial + честный total; холодный скан future ≈8–12 с — клиентский
  request() получил опциональный timeout (30 с для type≠all) + один тихий retry при
  timeout/network (иначе empty-состояние на первом применении); title-метки
  («· 2020-е · Фильмы · год ↓») пересчитываются при apply/replace; тесты 152+;
  live-проверено координатором: type=movie → total=253, serials=0 в выдаче.
- live-баг 5 (28.12.2026, «нажимаю вправо до конца, панель не выходит»): ArrowRight
  в Lampa перемещает фокус ТОЛЬКО внутри ряда (в конце ряда фокус встаёт —
  воспроизведено серией keydown в браузере: путь фокуса [0→5, замирание]), поэтому
  триггер FR-22 «фокус на последней карточке сетки» для клавиатуры/ТВ НЕДОСТИЖИМ.
  ФИКС: (a) «уперся вправо» = ПРАВОЙ КОНЕЦ РЯДА (kinoriumIsRowEnd/kinoriumAtRowEnd по
  offsetTop/offsetLeft отрендеренных карточек; чистая функция + vm-тест с геометрией) —
  правый ввод в тупиковом направлении открывает панель, прежние условия края — как OR;
  (b) FAB «≡» разгейчен по touch (запрос «видимая кнопка везде»): виден на всех
  устройствах экрана future, биндинги click/touchend/hover:enter. Тесты 180/180;
  live: десктоп FAB виден и кликом открывает; right в конце ряда открывает; середина
  ряда — нет.
- live-баг 6 (28.12.2026, «когда выбираю фильтрацию или сортировку — как будто сам
  нажимает и быстро переходит на карточку фильма»): ядро Lampa обрабатывает Enter на
  KEYUP, а не keydown (init$1u: window keyup → isEnter({13,29443,117,65385}) &&
  !defaultPrevented → Sound + Controller.enter() → открывает карточку под фокусом,
  app.min.js:367866-367929). Панель ловила ТОЛЬКО keydown — keyup того же нажатия
  Enter доходя до ядра (на уровне 1 панель ещё открыта, после применения — уже
  закрыта) и открывал карточку; live-репродукция (dispatch keydown+keyup на document):
  Enter на «Фильтрация» → мгновенно Activity.push {comp:'full'}. Прежние синтетические
  проверки слали только keydown — потому баг и не воспроизводился. ФИКС двухслойный:
  (a) пока панель открыта — ГЛОТАЕМ все keyup (onKeyUp capture на document, снимается
  в close); (b) после закрытия на применении — плагин-level guard (kinoriumGlobalKeyUp,
  биндится один раз, document capture): 1.2 с глотать keyup Enter-кодов (keyup
  отпускания того же нажатия приходит позже закрытия; не-Enter коды guard не трогает —
  ядро на них keyup не активит). Тесты 188/188 (новый кейс: keyup открытой панели
  съеден; guard после применения; вне окна проходит — навигация Lampa не сломана).
- FR-26/FR-27/FR-28 (запросы пользователя 28.12.2026): (1) меню карточки «Избранное» —
  6-й пункт «В любимые фильмы/сериалы» → POST kinorium/favorite → upstream
  addItemtoCollection/removeItemfromCollection (knrm.min.js function I; codes 115/116 =
  already; ulist_id special favorites/s_favorites per-user, fallback listCollection);
  (2) 4-я плитка «Любимые сериалы» (list=favorites_serial, special s_favorites);
  (3) клиентский кэш страниц списков kinorium_list_cache (TTL 10 мин, лимиты 300 items /
  320 КБ, LRU, quota-повтор + тихое выключение, инвалидация при мутациях). LIVE-БАГ
  (координатор): заголовок пункта для сериалов не переключался — у реальной формы
  e.data.movie НЕТ media_type/method (dump 28.12.2026: type='Scripted',
  first_air_date, number_of_seasons); ФИКС: kinoriumCardSerialFlag() — флаг из
  pushTmdbCard (метод детерминирован, сверка TMDB id против устаревшего флага) +
  эвристика по реальной форме; юнит-тесты переведены на реалистичную форму карточки;
  179/179; live: сериал → «В любимые сериалы», фильм → «В любимые фильмы»;
  favorites add/already/remove и favorites_serial — проверены живьём через прокси.
- live-баг 4 (28.12.2026, краш пользователя: стрелка вниз на экране выбора): ядро
  Lampa 3.4.7 НЕ экспортирует Navigator в window.Lampa (внутренний модуль; в браузере
  проверено — Lampa.Navigator === undefined), а хендлеры Controller экрана выбора
  (kinoriumChooser: left/right/up/down) звали `Lampa.Navigator.canmove/move` без guard
  → ЛЮБАЯ стрелка роняла страницу (TypeError reading 'canmove', kinorium.js:2565).
  Юнит-тесты не ловили: стаб определелял Navigator на Lampa. ФИКС: canNav()-guard +
  ручной фокус плиток через Controller.collectionFocus (экспортирован, работает) как
  fallback; down — no-op (сетка в одну строку, как ядро при canmove==false). Стабы
  plugin.test.js: захват Controller.add/toggle/collectionFocus + регресс «стрелки без
  Navigator» (161/161). Live (координатор): Down/Up/Left/Right на экране выбора — без
  краша, экран цел.
- FR-25/D18 (запрос пользователя 28.12.2026 «не работает на мобилке»): на ТЕЧ-
  устройствах экрана kinorium_list(future) — плавающая кнопка «≡» (.kinorium-fab,
  fixed right:0/top:50%, z-index 30 ниже панели 40; создаётся в start(), снимается в
  pause/destroy; click+touchend → open, идемпотентно); тап ВНЕ панели закрывает её без
  применения (document click capture, guard 350 мс от момента открытия — тап-открывашка
  не захлопывает панель; target внутри панели игнорируется; закрывающий тап не
  пробрасывается в сетку); плитка «≡ Меню» получила touchend-биндинг; панель
  max-width:90vw. LIVE-БАГ (найден координатором, стек-трейс removeChild): ядро Lampa
  на клик по '.selector'-элементу синтезирует hover:enter (click → setTimeout
  (trigger_click,20) → trigger, app.min.js:57537/:5322) — биндинг click+hover:enter на
  опциях панели давал ДВОЙНОЙ onPick (клик → ур.2, +20мс hover:enter → ур.2 close+apply
  с элементом ур.1 kind='filter' → ранний return): панель захлопывалась БЕЗ применения
  (мышь+тап; Enter шёл через onKey — не воспроизводился, юнит-тесты на click не падали).
  ФИКС: hover:enter-биндинг с опций панели УБРАН (только click + onKey); регресс-тест
  «двойной fire» в plugin.test.js. Итого тесты 160/160; live (координатор 28.12.2026,
  эмуляция тач): FAB → панель → «Фильтрация» → «2020-е» → заголовок «· 2020-е», годы в
  диапазоне; «Фильмы» → «· 2020-е · Фильмы», serials=0; тап вне — закрытие без применения.
- FR-22/D16 (запрос пользователя 28.12.2026): правое выезжающее меню фильтра/сортировки
  у правого края сетки «Буду смотреть»: триггер — правый ввод (ArrowRight/TV-код 5,
  ignore repeat) при фокусе на последней отрендеренной карточке ИЛИ прокрутке у края
  (допуск 4px; чистая `isRightEdge`); панель fixed 22em, slide-in .25s, z-index 40
  (выше activity(1), ниже selectbox(55)/noty(99)); Up/Down единый список опций,
  Enter — применить (Activity.replace с обоими состояниями) и закрыть, Back/Esc/Left —
  закрыть с возвратом фокуса; собственный keydown (сетка не листается), слушатели
  снимаются в pause/destroy; head-кнопки сохранены; тесты 143/143; live-проверено.
- FR-20/FR-21 (запросы пользователя 28.12.2026): фильтр по годам и сортировка в
  «Буду смотреть»: upstream `getStatusList` принимает `years_min`/`years_max`
  (371 → 146/12/67 — проверено живьём) и `order` (date|year|-year: новые/старые
  первыми — проверено живьём); прокси валидирует (400), пробрасывает, кэш-ключ +=
  `:<ymin>-<ymax>:<order>`; UI — две head-кнопки экрана списка (`Lampa.Head.addElement`,
  только future) → Lampa.Select → `Activity.replace` с ОБОИМИ состояниями (replace
  сливает поля — якорь app.min.js:56579); состояния модульные, не персистятся;
  тесты: 135 pass (124 + 11 FR-20/21) + integration-секции [6]/[7] test_lists.py.
- FR-19/D13 (запрос пользователя 28.12.2026): постеры сетки — из TMDB через ядровый
  хелпер (ядровая category-карточка: `Api.img(poster_path)`, размер из настройки
  poster_size пользователя; прокси TMDB учитывается ядром). Рендер сетки не
  блокируется: CDN Кинориума сразу → фоновый резолв kid→TMDB пачками по 8 → подмена
  img (onerror-fallback на CDN, чтобы ядровый img_broken.svg не показывался при
  недоступном TMDB). Кэш kinorium_card_map += poster_path; негатив 7 дн; частичные
  матчи не кэшируются (клик покажет топ-5). Тесты: 124 pass.
- Кэши клиента: `kinorium_lists_meta` (10 мин) и `kinorium_card_map` (LRU 200 /
  TTL 30 дн / негатив 7 дн; значение включает `name_orig`); сброс auth-кэша чистит
  card_map.
- Тесты: 104 юнит-кейса (58 существующих + 46 lists: параметры/URL, кэши LRU+TTL+
  негатив, скоринг TMDB incl. name_orig/null-случаи, запросы TMDB); integration
  `tests/integration/test_lists.py` — read-only, cookie только из env
  `KINORIUM_TEST_COOKIE` (без env auth-секции SKIP-ятся).
- Ревью (независимое, 28.12.2026): вердикт «готово с неблокирующими»; закрыто в
  коде: #1 лог user_id → fp8, #6 комментарий cardRender; проверено live: #3
  страница за последней → 200 items:[] (guard не нужен); #4/#7/#8 ушли в доки
  (contracts/data-model).
- Деплой v2.29 выполнен координатором 28.12.2026 (рестарт контейнера + сброс
  /lampac/cache/static/59; `loaded module: kinorium`, 0 ошибок компиляции).
  UI-смоундотчёт: координатор, в работе (сетка списков — доводка рендера dev;
  квадратные плитки — по запросу пользователя).

## «Смотреть» всегда отправляет «Смотрю» (v2.28, 28.12.2026)

- Запрос пользователя: нажатие «Смотреть» должно менять статус на «Смотрю» и
  отправлять его на сайт при ЛЮБОМ текущем статусе (в т.ч. пустом и
  done/future/never) — прежнее «ставится только при пустом статусе» ОТМЕНЕНО.
- autoScoreStart: убраны gates v2.22–v2.23 — предпроверка GET movie/{kid}
  (!siteOk → skip), u.is_now → skip, startScoreAction(done/future/never → skip).
  Теперь триггер ВСЕГДА вызывает sendStartStatus(kid); in-flight-защита
  __kinStartPending сохранена (sendStartStatus возвращает промис, release на
  всех путях, включая sync throw buildStatusPayload).
- startScoreAction оставлена экспортированной (покрывается тестами, как
  needSend/statusCacheGet — legacy-ядро), в потоке триггера не используется.
- Сайт (проверено живьём): setStatus isNow=1 с пустым status/rating ставит
  is_now и САМ снимает списочный статус future/never (чистое переключение);
  rating не трогает (рейтинг = «Оценка» — отдельное измерение). Поэтому
  серверных правок не потребовалось: SetStatusAsync('now') → isNow=1 уже корректен.
- Live-проверка: «Женская месть» (kid 14282337) со status=future → нажатие
  «Смотреть» → на сайте status=null, is_now=true.

## «Удалить статус» в «Избранном» + сброс is_now на сайте (v2.27, 28.12.2026)

- По запросу пользователя: убраны пункты «Kinorium: поставить оценку» и «Kinorium:
  убрать статус» из меню «...» (весь options-listener удалён; оценка — через
  звёздочку-кнопку на карточке, статусы — через меню «Избранное»).
- В секцию Kinorium меню «Избранное» добавлен 4-й пункт «Удалить статус»
  (where='kinorium_delete') → kinoriumMenuAction → POST /kinorium/status/delete/{kid};
  ветка удаления чистит в локальном кэше is_now=false (бейдж гаснет сразу) и
  дедуп-метку kinorium_last_sent (manualRemove удалён как мёртвый код).
- Корень бага «убирается локально, но не на сайте»: «Смотрю» на Кинориуме — флаг
  isNow, delStatus(del_type=status) его НЕ трогает. Фикс: DelStatusAsync теперь
  делает ДВА вызова — del_type=status + del_type=now (через DelStatusTypeAsync);
  измерения ортогональны и идемпотентны (повтор → 200, no-op).
- Live-проверено (28.12.2026): del_type=now сбрасывает is_now (оракул setStatus:
  before→true, after→absent; счётчик now 10→9); isNow=0/пусто/false НЕ сбрасывают;
  setStatus с пустым status + ненулевым rating → сайт навешивает done (осторожно
  с оракулами). E2E через UI: «Удалить статус» → status=null на сайте + Noty;
  статус future возвращён после проверки.

## Авто-рейтинг удалён; оценка только вручную (v2.25, 28.12.2026)

- По запросу пользователя убрана автоматическая отправка оценки: удалены мёртвые
  `sAutoRating()`/`sRating()` и параметры настроек `kinorium_auto_rating`
  («Автоотправка рейтинга») / `kinorium_rating` («Рейтинг по умолчанию»).
- Оценка ставится ТОЛЬКО вручную — диалог 1–10 (кнопка-звезда ★ на карточке,
  `manualRate`/`showRateDialog`); он отправляет `done` + выбранную пользователем оценку.
- Триггер «Смотреть» и меню «Избранное» ставят статусы БЕЗ оценки (чистый now/future/never).
- `isOn` не тронут (используется `sEnabled`/`sShowRating`). На устройствах могут остаться
  осиротевшие значения `kinorium_auto_rating`/`kinorium_rating` в Storage — безвредны,
  нигде не читаются. Исторические спеки (docs/specs/) про авто-рейтинг/триггер viewed
  не синхронизированы (зафиксировать при следующем docs-проходе).

## Имена статусов в UI (v2.15, 28.12.2026)

- Метки статусов в плагине обязаны совпадать с сайтом Кинориума (скриншот
  пользователя): `done`=«Оценка», `now`=«Смотрю», `future`=«Буду смотреть»,
  `never`=«Не буду смотреть» — `statusLabel()` в `client/kinorium.js`.
- В диалоге оценки (кнопка Kinorium) пункты «Буду смотреть» / «Не буду
  смотреть» отправляют `future`/`never` без рейтинга; значения value — строки
  'future'/'never' (числа 1–10 = `done`+рейтинг, 0 = `done` без оценки).

## Заметка по триггеру «start» (v2.14, 28.12.2026)

- Основной хук — нажатие кнопки «Смотреть» (`.button--play` full-карточки,
  `hookPlayButton` в `client/kinorium.js`): статус «now» ставится в момент нажатия,
  до выбора источника (торренты/онлайн). Причина: событие
  `Player.listener.follow('start')` не срабатывает во всех сборках Lampa (и
  `data.card` может не приходить) — подтверждено пользователем 28.12.2026.
- `Player 'start'` оставлен fallback-ом; двойную отправку гасят кэш статусов
  (`kinorium_status_cache`) и in-flight `__kinStartPending` per kid.
- «Смотрю» ставится только при пустом статусе (`startScoreAction`); отметки
  пользователя «смотрел»/«отложено»/«не буду» не меняются. **УДАЛЕНО в v2.28** —
  «Смотреть» теперь всегда отправляет «Смотрю» при любом статусе (см. заметку выше).

## Известные открытые вопросы (зафиксированы dev, 25.12.2026)

1. **«Досмотрено» в ядре Lampa не эмитится глобально**: `emit('viewed')` — только локальный
   listener Notice; автоматического сигнала завершения просмотра нет (`history` добавляется при
   СТАРТЕ плеера). Триггер `viewed` (отметка «Просмотрено» через `state:changed
   {target:'favorite', type:'viewed'}`) **удалён в v2.24** по запросу пользователя; дефолтный
   триггер — `start` (кнопка «Смотреть»). Историческая разведка — в шапке `client/kinorium.js`.
2. **delStatus**: query-параметры upstream подтверждены живьём (28.12.2026): `del_type=status` снимает списочный статус, `del_type=now` снимает is_now (оракул setStatus: before→true, after→absent); оба идемпотентны (200, no-op).
   (`knrm.defer.min.*.js`: `{movie_id, season, del_type=status, group_key[, episode_of]}`),
   но не проверен live-вызовом (нужна cookie) — проверить интеграционным `--write`-тестом.
3. **Состав `upstream_result`** (`new_badges`/`counters`) в ответе `POST /kinorium/status` —
   passthrough без гарантий; уточняется при первом live-вызове (contracts §1.3).
4. **Рейтинг `mc`** в tooltip приходит int (не строкой) — нормализация через decimal покрывает
   оба случая; подтвердить на живом ответе.