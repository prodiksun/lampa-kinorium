# lampa-kinorium Constitution

Конституция проекта интеграции Кинориума в Lampa/Lampac. Документ фиксирует
незылемые принципы; шаблоны spec-kit и все спеки проекта подчинены ей.

## Core Principles

### I. Spec-first (SDD через spec-kit)

Каждая фича проходит цикл `spec → plan → tasks → implement` (команды
`/speckit.specify`, `/speckit.plan`, `/speckit.tasks`, `/speckit.implement`;
опционально `/speckit.clarify`, `/speckit.analyze`, `/speckit.checklist`).
Артефакты новой разработки — в `specs/NNN-<имя>/` (spec.md, plan.md, data-model.md,
tasks.md). Исторические FR-спеки (FR-1…FR-32) живут в `docs/specs/lists/` и
остаются источником правды по контрактам/инвариантам §7. Код без спеки не пишется.

### II. Самодостаточный плагин (NFR-7)

Плагин — ОДИН файл `client/kinorium.js` (ES5, dual-mode `module.exports`): без
внешних ассетов, без запросов сверх прокси `/kinorium/*`, без правок ядра
Lampa/Lampac (только bind-mount `plugins/`, `mods/`, `config/`). Любая графика —
inline (CSS-градиенты, data-URI, шрифты системные).

### III. Чистая логика отдельно от IO (инвариант 5)

Все ЧИСТЫЕ решения (валидация, URL, скоринг, кэши, палитры, планы) — функции в
верхней части файла, покрытые `node --test client/test/` без npm-зависимостей;
IO/DOM — только в компонентах внизу. Внешний upstream в юнит-тестах НЕ дёргается.

### IV. Test-first (инвариант 5 / NFR-5)

Новое поведение = новые тесты ДО или ВМЕСТЕ с кодом; перед коммитом
`node --check client/kinorium.js` + `node --test client/test/` — зелёные.
Серверная часть покрыта integration-скриптами `tests/integration/` (read-only по
умолчанию; write — только `--write` с обязательным restore).

### V. Тихая деградация (NFR-1)

Любой сбой ветки Kinorium (модуль не загружен, 401/403/5xx, протухшая сессия,
изменение upstream) НЕ ломает Lampa: ошибки ветки тихие, UI деградирует без
Noty/исключений; CSS/DOM-инъекции обёрнуты в try/catch.

### VI. Забота о ТВ (память и рендер)

Кэши ограничены: ≤300 items / ≤320 КБ, LRU, quota-инвариант. UI — ES5 + `-webkit-`
префиксы (старые webview Android TV); тяжёлая графика (фильтры, теневые стопки,
картинки по сети) — запрещена без обоснования в спеке. Все UI-строки — на русском
(NFR-6).

## Additional Constraints

- **Секреты (NFR-3)**: сервер stateless; cookie — только в браузере устройства
  (`Lampa.Storage`) и в env `KINORIUM_TEST_COOKIE` для integration-тестов; в
  репозитории, логах и фикстурах cookie нет.
- **Публичный снимок**: GitHub-зеркало (`prodiksun/lampa-kinorium`) — orphan-снимок
  с нейтрализованными доками (карта замен в AGENT.md); prodik.ru-домены во ВТОRENнем
  репозитории (GitLab) хранятся как есть; фикстура с PII — только во внутреннем.
- **Контракты**: `/kinorium/*` и формы ошибок — ровно `docs/specs/lists/contracts.md`
  (§1, инварианты §7); upstream — §2, единственная точка интеграции `KinoriumClient.cs`.
- **Вежливость к upstream (FR-9)**: 1 параллельный запрос, интервал, ретраи ≤1
  только на timeout/5xx; новые клиентские фичи не добавляют upstream-запросов сверх
  существующих планов (SWR-планы FR-30/FR-32 инвариантны).

## Development Workflow

- **Роли** (AGENT.md «Границы ответственности»): dev-субагент пишет код+тесты;
  reviewer ревьюит diff против инвариантов; координатор коммитит/пушит/деплоит/ведёт
  доки и GitHub-снимок; qa верифицирует (тест-сьют, integration, live-smoke).
- **Git**: коммитит координатор (`-c user.name=prodik -c user.email=prodik@sbk`);
  push в `origin` (GitLab `git.prodik.ru`, порт 222); GitHub — отдельный orphan-снимок.
- **Деплой**: VM `192.168.88.243`, `/opt/lampac` (контейнер `lampac`), сброс
  `/lampac/cache/static/59` после смены клиента; серверные `.cs` — `docker restart lampac`.
- **Локальный докер**: образ `ghcr.io/lampac-nextgen/lampac:1.93.2` — изолированный
  прогон integration/браузер-регрессии до деплоя на VM.

## Governance

Конституция выше любых шаблонов и конвенций по умолчанию; противоречие спеки
конституции блокирует `/speckit.implement`. Поправки — отдельным коммитом с
обоснованием в теле; сложность (новые зависимости, сетевые ассеты, правки ядра)
обосновывается в Complexity Tracking плана._runtime guidance — AGENT.md.

**Version**: 1.0.0 | **Ratified**: 2026-12-29 | **Last Amended**: 2026-12-29