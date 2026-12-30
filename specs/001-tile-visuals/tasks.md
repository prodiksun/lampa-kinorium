---
description: Task list for feature 001-tile-visuals (FR-33) implementation
---

# Tasks: Цветные плитки списков Кинориума (FR-33)

**Input**: Design documents from `/specs/001-tile-visuals/`

**Prerequisites**: plan.md (required), spec.md (required), data-model.md (палитра)

**Tests**: ТРЕБУЮТСЯ (конституция IV): новые юнит-тесты ДО/ВМЕСТЕ с кодом.

**Organization**: задачи сгруппированы по user story (US1 цвет, US2 декор, US3
фокус/регрессия); кодом пишет dev-субагент, коммит/деплой/доки — координатор.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: можно параллелить (разные файлы/области, без зависимостей)
- **[Story]**: US1/US2/US3
- Пути — реальные: `client/kinorium.js`, `client/test/lists.test.js`,
  `client/test/plugin.test.js`

## Phase 1: Setup

**Purpose**: точка отсчёта

- [ ] T001 Прогнать базовый сьют и зафиксировать «до»: `node --check client/kinorium.js`,
      `node --test client/test/` (ожидание 208 pass, 0 fail)

---

## Phase 2: Foundational

**Purpose**: чистая палитра — общий фундамент для US1/US2

- [ ] T010 [P] Чистая функция `kinoriumTileTheme(list)` в `client/kinorium.js`
      (рядом с другими чистыми функциями, до IO-секции): `{mod, glyph}` по таблице
      data-model.md; неизвестный ключ → `{mod:null, glyph:''}`; экспорт в test-объект
- [ ] T011 [P] Юнит-тесты темы в `client/test/lists.test.js`: 4 ключа → разные mod
      и непустые glyph; неизвестный ключ → {null,''}; таблица совпадает с data-model.md

---

## Phase 3: User Story 1 - Цветовая идентификация (Priority: P1) 🎯 MVP

**Goal**: плитки получают градиентные фоны; текст читаем; геометрия не меняется

**Independent Test**: браузер — 4 разных оттенка; юнит-стенд — модификаторы на плитках

### Implementation for User Story 1

- [ ] T020 [US1] CSS в `kinoriumListsCss()`: правила `.kinorium-tile__bg`,
      4 модификатора `.kinorium-tile--<list> .kinorium-tile__bg{background:linear-gradient(...)}`,
      `.kinorium-tile__scrim`, `.kinorium-tile__body{z-index:1}`,
      `.kinorium-tile__count{color:rgba(255,255,255,.85)}` (замена #2e9bcb);
      `-webkit-` префиксы где нужно (data-model.md)
- [ ] T021 [US1] DOM в `create()` компонента выбора: `bg`-слой + модификатор
      `theme.mod` на tile (если не null); порядок appendChild bg → … → body
- [ ] T022 [P] [US1] Тесты в `client/test/plugin.test.js`: стенд выбора — у каждой
      из 4 плиток есть `__bg`, модификатор по ключу; неизвестный ключ (подстановка
      в LISTS-стенд, если возможно) → нет модификатора, базовый класс цел

**Checkpoint**: MVP — цветные плитки видны в браузере, подпись/счёт читаемы

---

## Phase 4: User Story 2 - Декоративный слой (Priority: P2)

**Goal**: глиф темы + скрим; 0 новых запросов

**Independent Test**: браузер — глифы видны; счётчик запросов — 0 дельта

### Implementation for User Story 2

- [ ] T030 [US2] CSS: `.kinorium-tile__art` (top-right, 4.2em, opacity .32),
      `.kinorium-tile__scrim` (градиент к низу) — в том же блоке `kinoriumListsCss()`
- [ ] T031 [US2] DOM в `create()`: `art`-слой (textContent=glyph; при '' не
      добавляется) + `scrim`-слой; порядок bg → art → scrim → body
- [ ] T032 [P] [US2] Тесты в `client/test/plugin.test.js`: `__art` с глифом по
      ключу на каждой плитке; при unknown-глифе art-слоя нет; счётчик сетевых
      запросов на рендер выбора = 0 (стенд)

---

## Phase 5: User Story 3 - Фокус и регрессии (Priority: P3)

**Goal**: focus виден на цветном; существующее поведение целое

**Independent Test**: focus-рамка на плитке; весь сьют зелёный

### Implementation for User Story 3

- [ ] T040 [US3] CSS focus: существующий `.kinorium-tile.focus{box-shadow:inset…}`
      сохраняется; опционально `-webkit-filter:brightness(1.06)` на `.focus`
- [ ] T041 [P] [US3] Регрессионные тесты в `client/test/plugin.test.js`: focus-класс
      ставится/снимается как прежде; счётчики «…»→число не сломаны; пагинация/планы
      FR-28/30/32 не затронуты (существующие тесты проходят без правок)

---

## Phase 6: Polish & Cross-Cutting

**Purpose**: доки, проверка, деплой (координатор)

- [ ] T050 [P] Прогон: `node --check` + `node --test client/test/` (208 + новые, 0 fail)
- [ ] T051 Локальный докер: контейнер `ghcr.io/lampac-nextgen/lampac:1.93.2` с
      смонтированными `client/kinorium.js` + `server/kinorium/`; integration
      `tests/integration/test_lists.py --base http://127.0.0.1:<port>` (read-only;
      write — только с `KINORIUM_TEST_COOKIE` env)
- [ ] T052 [P] Доки: README.md + AGENT.md + docs/specs/lists/spec.md (FR-33),
      SMOKE.md — пункт про цветные плитки (координатор)
- [ ] T053 Деплой на VM + сброс static/59 + живая проверка: 4 оттенка, глифы,
      focus, 0 новых запросов (координатор, browse)
- [ ] T054 Синк GitHub-снимка (orphan + нейтрализация доков) — координатор

---

## Dependencies & Execution Order

- T001 → T010/T011 → T020/T021/T022 → T030/T031/T032 → T040/T041 → T050…
- [P]-задачи внутри фазы параллельны; US-фазы последовательны (общий файл
  `client/kinorium.js` — параллельный доступ исключён).

## Implementation Strategy

### MVP First (US1)

1. T001–T011 (фундамент) → T020–T022 (цвет) → STOP/валидация в браузере.

### Incremental

2. + T030–T032 (декор) → + T040–T041 (фокус/регрессия) → T050–T054 (проверки/деплой).

## Notes

- Код — только dev-субагент (AGENT.md «Границы ответственности»); координатор —
  ревью/коммит/деплой/доки/снимок.
- внутренние домены в diff не добавлять; UI-строки на русском.