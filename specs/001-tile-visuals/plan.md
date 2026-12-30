# Implementation Plan: Цветные плитки списков Кинориума (FR-33)

**Branch**: `001-tile-visuals` | **Date**: 2026-12-29 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/specs/001-tile-visuals/spec.md`

## Summary

Четыре плитки экрана «Кинориум — списки» получают индивидуальные градиентные фоны
+ полупрозрачный глиф темы + скрим под текст; focus-рамка и геометрия сохраняются.
Технический подход: чистая функция палитры `kinoriumTileTheme(list)` (dual-mode,
покрыта юнит-тестами) + CSS-модификаторы `.kinorium-tile--<list>` в существующем
`kinoriumListsCss()` + два дочерних слоя (`.kinorium-tile__bg`, `.kinorium-tile__art`,
`.kinorium-tile__scrim`) в `create()` компонента выбора списков. Ноль сетевых
запросов, ноль внешних ассетов, ядро не трогаем.

## Technical Context

**Language/Version**: ES5 (browser, старые webview Android TV); `-webkit-` префиксы
как во всём файле.

**Primary Dependencies**: нет (только DOM/CSS; Lampa `$` — как в существующем коде).

**Storage**: не затрагивается (кэши FR-28/30/32 инвариантны).

**Testing**: `node --test client/test/` (без npm-зависимостей); integration
`tests/integration/test_lists.py`; живая проверка в браузере.

**Target Platform**: Lampa/Lampac 1.93.2 (TV webview), прокси `/kinorium/*` не меняется.

**Project Type**: браузерный плагин (один файл) + C#-модуль прокси (не меняется).

**Performance Goals**: рендер плиток без изменений (добавлены только CSS-слои);
0 новых запросов.

**Constraints**: ≤300 items/≤320 КБ кэши инвариантны; один файл; ES5; русский UI;
тихая деградация (NFR-1).

**Scale/Scope**: 4 ключа списка; ~40–60 строк кода + тесты.

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

- I. Spec-first — да (этот комплект артефактов).
- II. Самодостаточность — да: только CSS-градиенты/inline-глиф, ноль ассетов/запросов.
- III. Чистая логика — да: `kinoriumTileTheme` чистая, экспортируется в test-объект.
- IV. Test-first — да: новые тесты в tasks.md (тема/fallback/слои/0 запросов).
- V. Деградация — да: fallback #262829; CSS в существующем try/catch; отсутствие
  поддержки gradient — прогрессивное улучшение.
- VI. ТВ — да: ES5, без фильтров/тяжёлой графики; память не затрагивается.

Нарушений нет; Complexity Tracking не заполняется.

## Project Structure

### Documentation (this feature)

```text
specs/001-tile-visuals/
├── spec.md              # это требование (готово)
├── plan.md              # этот файл
├── data-model.md        # палитра/глифы (Phase 1)
└── tasks.md             # задачи (Phase 2)
```

### Source Code (repository root)

```text
client/
├── kinorium.js          # палитра (чистая) + CSS + слои в create()
└── test/
    ├── lists.test.js    # чистые тесты темы/fallback/границ
    └── plugin.test.js   # стенд: классы/слои плиток, 0 новых запросов
```

**Structure Decision**: правки только в существующем плагине и его тестах;
`server/`, контракты, deploy — не затрагиваются.

## Реализация (дизайн Phase 1)

1. **Чистая функция** (верх файла, рядом с другими чистыми):
   `kinoriumTileTheme(list)` → `{ mod: 'kinorium-tile--future'|…, glyph: '🎬'|… }`;
   неизвестный ключ → `{ mod: null, glyph: '' }` (fallback). Экспорт в test-объект.
2. **CSS** в `kinoriumListsCss()` (тот же guard/try/catch):
   - `.kinorium-tile__bg{position:absolute;top:0;right:0;bottom:0;left:0}` +
     модификаторы `.kinorium-tile--future .kinorium-tile__bg{background:linear-gradient(...)}` и т.д. (4 палитры — data-model.md);
   - `.kinorium-tile__scrim{position:absolute;top:0;right:0;bottom:0;left:0;background:linear-gradient(180deg,rgba(0,0,0,0) 45%,rgba(0,0,0,.6) 100%)}`;
   - `.kinorium-tile__art{position:absolute;top:.7em;right:.9em;font-size:4.2em;line-height:1;opacity:.32;-webkit-user-select:none;user-select:none}`;
   - `.kinorium-tile.focus{...}` — существующая inset-рамка остаётся (работает
     поверх любого фона); опционально `-webkit-filter:brightness(1.06)` на `.focus`;
   - `.kinorium-tile__count{color:rgba(255,255,255,.85)}` (было #2e9bcb — на
     цветном фоне белый контрастнее; на fallback-плитке тоже читаемо);
   - `.kinorium-tile__body{...;z-index:1}` и слоям bg/scrim/art — нижний z-index
     (порядокappendChild: bg → art → scrim → body).
3. **DOM** в `create()` (компонент выбора): перед `inner` добавить
   `bg` (`kinorium-tile__bg`), `art` (`kinorium-tile__art`, textContent=glyph),
   `scrim` (`kinorium-tile__scrim`); на tile навесить модификатор
   `theme.mod` если не null; глиф при пустом — слой не добавляется.
4. **Fallback**: модификатор absent → фон #262829 базового правила (как сейчас).
5. **Тесты**:
   - lists.test.js: `kinoriumTileTheme` для 4 ключей (mod/glyph различны),
     неизвестный ключ → {null,''}; глифы непустые для LISTS.
   - plugin.test.js: стенд выбора — у каждой плитки есть `__bg/__scrim`,
     модификатор по ключу, `__art` с глифом; счётчик запросов — 0 новых при
     рендере выбора; focus-класс по-прежнему ставится ядром/код(ом) — регрессия.

## Research (Phase 0, кратко)

- Скриншот 29.12.2026 подтверждает: плитки #262829 без визуальных различий.
- `linear-gradient` + `-webkit-` префиксы — безопасно для webview Android TV
  (Chrome-семейство); прогрессивное улучшение: при неподдержке остаётся базовый фон.
- Фото-вариант отклонён: потребовал бы сети/кэша/внешних файлов (FR-006, конституция II).
- Эмодзи на Android TV рендерятся;color-emoji шрифт системный; запасной вариант —
  inline-SVG data-URI (dev выбирает по рендеру; требование SC: глиф виден).

## Complexity Tracking

> Не требуется: нарушений конституции нет.