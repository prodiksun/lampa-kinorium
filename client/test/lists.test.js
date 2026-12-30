/**
 * Юнит-тесты чистого ядра плагина kinorium — фича v2.29 «Списки Кинориума в меню Lampa»
 * (docs/specs/lists/tasks.md L2, spec FR-11..FR-18, план D9–D11, §5 «План верификации» п.1).
 *
 * Запуск: `node --test client/test/` (node ≥ 20, без npm-зависимостей).
 *
 * Покрываются ТОЛЬКО чистые функции (инвариант 5): валидация параметров списков,
 * построение URL, кэши kinorium_lists_meta / kinorium_card_map (LRU + TTL + негатив),
 * скоринг кандидатов TMDB (scoreTmdbCandidates / pickBestTmdb).
 * Внешний upstream (Кинориум/TMDB) в тестах НЕ дёргается; фикстуры списков
 * (client/test/fixtures/lists_*.html) — для серверного ListParser.cs (integration).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../kinorium.js');

const {
  normalizeName,
  getYear,
  lruPut,
  lruGet,
  LISTS,
  LISTS_PERPAGE,
  LIST_TITLES,
  TTL_LISTS_META,
  TTL_CARD_MAP,
  TTL_CARD_NEG,
  CAP_CARD_MAP,
  listTitle,
  // FR-33 — визуальная тема плиток списков (чистая; specs/001-tile-visuals)
  kinoriumTileTheme,
  kinoriumTileNode,
  normalizeListsParams,
  buildListsPath,
  listsMetaGet,
  listsMetaSet,
  // FR-30 — stale-while-revalidate количеств на плитках экрана выбора (чистые)
  TTL_META_REFRESH,
  listsMetaEntry,
  listsMetaPlan,
  listsMetaInvalidate,
  // v2.29 FR-28/D21 — клиентский кэш страниц списков (чистые; createListCache — фабрика)
  LIST_CACHE_TTL,
  LIST_CACHE_STALE_TTL,
  LIST_CACHE_MAX_ITEMS,
  LIST_CACHE_MAX_BYTES,
  LIST_CACHE_ITEM_FIELDS,
  listCacheTrimItem,
  listCacheFilterKey,
  listCacheKey,
  createListCache,
  // FR-32 — stale-while-revalidate содержимого списков (чистая план-функция)
  kinoriumListPlan,
  cardMapGet,
  cardMapSet,
  tmdbCandidateType,
  tmdbSearchQuery,
  tmdbRetryQuery,
  scoreTmdbCandidates,
  pickBestTmdb,
  kinoriumCardObject,
  buildBadgeParts,
  planPosterBatch,
  kinoriumPosterFor,
  applyTmdbPoster,
  // v2.29 FR-20/D14 (фильтр годов) + FR-21/D15 (сортировка по годам)
  YEAR_FILTERS,
  yearDecadeRange,
  yearFilterLabel,
  kinoriumYearBound,
  kinoriumReadYears,
  ORDER_VALUES,
  ORDER_FILTERS,
  kinoriumReadOrder,
  kinoriumListTitle,
  isRightEdge,
  // v2.29 FR-23/D17 (двухуровневое правое меню + конец-сетки триггер)
  drawerFilterLabel,
  drawerOrderLabel,
  buildDrawerModel,
  appendMenuTile,
  // live-баг 7 — прокрутка панели фильтра за фокусом (чистая)
  kinoriumDrawerScrollIntoView,
  // v2.29 FR-24/D17 (фильтр типа «фильм/сериал»)
  TYPE_VALUES,
  TYPE_FILTERS,
  kinoriumReadType,
  typeShortLabel,
  kinoriumListStateFor,
  kinoriumApplyListState,
  kinoriumReplaceParams,
  // v2.29 FR-29/D22 (режим стороннего клиента: база прокси)
  KINORIUM_LOCAL_ROOT,
  kinoriumApiRoot,
  // FR-34 — варианты состава настроек Кинориума (чистая функция)
  kinoriumSettingsVariant
} = core;

const NOW = 1766908800000;   // 2025-12-28T00:00:00Z — фиксированное «сейчас»

/* ================= параметры списков (NFR-9, FR-16) ================= */

test('LISTS: четыре списка — future/favorites/favorites_serial/done (spec §1 + FR-27)', () => {
  // FR-27 (запрос 28.12.2026): «Любимые сериалы» — СРАЗУ ПОСЛЕ «Любимых фильмов»;
  // порядок LISTS = порядок плиток экрана-выбора
  assert.deepStrictEqual(LISTS, ['future', 'favorites', 'favorites_serial', 'done']);
  assert.deepStrictEqual(LISTS.slice().sort(), ['done', 'favorites', 'favorites_serial', 'future']);
  assert.strictEqual(LISTS.length, 4);
});

test('LIST_TITLES/listTitle: названия как на сайте Кинориума (NFR-6)', () => {
  assert.strictEqual(listTitle('future'), 'Буду смотреть');
  assert.strictEqual(listTitle('favorites'), 'Любимые фильмы');
  assert.strictEqual(listTitle('favorites_serial'), 'Любимые сериалы');   // FR-27
  assert.strictEqual(listTitle('done'), 'Просмотрено');
  assert.strictEqual(LIST_TITLES.future, 'Буду смотреть');
  assert.strictEqual(listTitle('rewatch'), 'Кинориум');   // неизвестный ключ — безопасный дефолт
  assert.strictEqual(listTitle(null), 'Кинориум');
});

test('FR-33: kinoriumTileTheme — 4 ключа → разные mod + глифы; неизвестный → {null,""}', () => {
  // таблица — specs/001-tile-visuals/data-model.md (mod + глиф по ключу)
  assert.deepStrictEqual(kinoriumTileTheme('future'), { mod: 'kinorium-tile--future', glyph: '🎬' });
  assert.deepStrictEqual(kinoriumTileTheme('favorites'), { mod: 'kinorium-tile--favorites', glyph: '❤️' });
  assert.deepStrictEqual(kinoriumTileTheme('favorites_serial'), { mod: 'kinorium-tile--favorites_serial', glyph: '📺' });
  assert.deepStrictEqual(kinoriumTileTheme('done'), { mod: 'kinorium-tile--done', glyph: '✅' });

  // модификаторы РАЗНЫЕ для всех четырёх ключей; глифы непустые (видимый декор)
  const mods = LISTS.map((l) => kinoriumTileTheme(l).mod);
  assert.strictEqual(new Set(mods).size, 4, 'четыре разных css-модификатора');
  LISTS.forEach((l) => {
    const t = kinoriumTileTheme(l);
    assert.ok(t.glyph && t.glyph.length > 0, 'глиф непустой: ' + l);
    assert.strictEqual(t.mod, 'kinorium-tile--' + l, 'mod = префикс + ключ: ' + l);
  });

  // неизвестный ключ → fallback (FR-005): без исключений, mod null, глиф пустой
  assert.deepStrictEqual(kinoriumTileTheme('rewatch'), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme('xxx'), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme(null), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme(undefined), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme(''), { mod: null, glyph: '' });
  // результат — новый объект (тема не персистится, мутация вызывающим НЕ ломает палитру)
  const t = kinoriumTileTheme('done');
  t.mod = 'взлом';
  assert.strictEqual(kinoriumTileTheme('done').mod, 'kinorium-tile--done');
});

test('FR-33: kinoriumTileTheme — НАСЛЕДУЕМЫЕ ключи палитры НЕ проходят (ревью: constructor/__proto__…)', () => {
  // TILE_THEMES — обычный объект: без hasOwnProperty-гейта TILE_THEMES['constructor']
  // вернул бы унаследованное значение → {mod:undefined, glyph:undefined} (нарушение FR-005)
  ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'isPrototypeOf',
    'propertyIsEnumerable', 'toLocaleString'].forEach((k) => {
    assert.deepStrictEqual(kinoriumTileTheme(k), { mod: null, glyph: '' },
      'наследуемый ключ "' + k + '" → fallback {null,""}');
  });
  // не-строковые ключи — тоже fallback, без исключений
  assert.deepStrictEqual(kinoriumTileTheme(null), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme(undefined), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme(0), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme(42), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme({}), { mod: null, glyph: '' });
  assert.deepStrictEqual(kinoriumTileTheme([]), { mod: null, glyph: '' });
});

/** Стад document для чистого билдера плитки (инъектируемый document — паттерн createListCache). */
function mkTileDocStub() {
  return {
    createElement: function () {
      return {
        children: [], className: '', textContent: '',
        appendChild: function (c) { this.children.push(c); return c; }
      };
    }
  };
}

test('FR-33: kinoriumTileNode — слои/тема по ключу; unknown и наследуемый ключ → fallback (FR-005)', () => {
  const doc = mkTileDocStub();

  // известный ключ: модификатор + слои bg → art → scrim → body (порядок data-model.md)
  const n = kinoriumTileNode('future', doc);
  assert.strictEqual(n.el.className, 'selector kinorium-tile kinorium-tile--future');
  assert.strictEqual(n.el.children.length, 4, 'четыре слоя');
  assert.ok(n.el.children[0].className.indexOf('kinorium-tile__bg') >= 0, 'первый слой — bg');
  assert.strictEqual(n.el.children[1].className, 'kinorium-tile__art', 'второй слой — art');
  assert.strictEqual(n.el.children[1].textContent, '🎬', 'глиф темы');
  assert.ok(n.el.children[2].className.indexOf('kinorium-tile__scrim') >= 0, 'третий слой — scrim');
  assert.strictEqual(n.el.children[3].className, 'kinorium-tile__body', 'четвёртый слой — body');
  assert.strictEqual(n.title.textContent, 'Буду смотреть', 'подпись = listTitle');
  assert.strictEqual(n.count.textContent, '…', 'счётчик — «…» до загрузки');

  // все 4 ключа LISTS — собственный модификатор + непустой глиф
  LISTS.forEach((l) => {
    const t = kinoriumTileNode(l, doc);
    assert.ok(t.el.className.indexOf('kinorium-tile--' + l) >= 0, 'модификатор ' + l);
    assert.strictEqual(t.el.children.length, 4, 'слои ' + l);
    assert.ok(t.el.children[1].textContent.length > 0, 'глиф непустой: ' + l);
  });

  // неизвестный ключ → fallback: БЕЗ модификатора, БЕЗ art-слоя, базовый класс цел, без исключений
  const u = kinoriumTileNode('rewatch', doc);
  assert.strictEqual(u.el.className, 'selector kinorium-tile', 'базовые классы целы, модификатора нет');
  assert.strictEqual(u.el.children.length, 3, 'слои bg → scrim → body (art нет)');
  assert.ok(u.el.children[0].className.indexOf('kinorium-tile__bg') >= 0);
  assert.ok(u.el.children[1].className.indexOf('kinorium-tile__scrim') >= 0);
  assert.strictEqual(u.el.children[2].className, 'kinorium-tile__body');
  assert.strictEqual(u.title.textContent, 'Кинориум', 'подпись unknown-ключа — дефолт listTitle');

  // наследуемый ключ ('constructor') — тот же fallback (гейт hasOwnProperty в теме)
  const c = kinoriumTileNode('constructor', doc);
  assert.strictEqual(c.el.className, 'selector kinorium-tile');
  assert.strictEqual(c.el.children.length, 3, 'art-слоя нет (глиф пустой)');

  // без document (и без глобального) — null, без исключений (защита)
  assert.strictEqual(kinoriumTileNode('future', null), null);
});

test('normalizeListsParams: валидный список нормализуется (строчные, пробелы)', () => {
  assert.deepStrictEqual(normalizeListsParams('future', 2, 50), { list: 'future', page: 2, perpage: 50 });
  assert.deepStrictEqual(normalizeListsParams(' DONE ', '3', '25'), { list: 'done', page: 3, perpage: 25 });
});

test('normalizeListsParams: list ∉ {future,done,favorites,favorites_serial} → null (NFR-9)', () => {
  assert.deepStrictEqual(normalizeListsParams(' FAVORITES_SERIAL ', 1, 50),
    { list: 'favorites_serial', page: 1, perpage: 50 });              // FR-27: валиден, нормализуется
  assert.strictEqual(normalizeListsParams('xxx', 1, 50), null);
  assert.strictEqual(normalizeListsParams('like', 1, 50), null);     // special-коллекция вне scope v2.29
  assert.strictEqual(normalizeListsParams('s_favorites', 1, 50), null);  // special-имя ≠ имя списка
  assert.strictEqual(normalizeListsParams('', 1, 50), null);
  assert.strictEqual(normalizeListsParams(null, 1, 50), null);
  assert.strictEqual(normalizeListsParams(undefined, 1, 50), null);
});

test('normalizeListsParams: page < 1 / нецелый → 1; perpage вне 1–50 → границы', () => {
  assert.strictEqual(normalizeListsParams('future', 0, 50).page, 1);
  assert.strictEqual(normalizeListsParams('future', -3, 50).page, 1);
  assert.strictEqual(normalizeListsParams('future', 'abc', 50).page, 1);
  assert.strictEqual(normalizeListsParams('future', null, 50).page, 1);
  assert.strictEqual(normalizeListsParams('future', 7, 51).perpage, 50);   // максимум upstream
  assert.strictEqual(normalizeListsParams('future', 7, 0).perpage, 50);
  assert.strictEqual(normalizeListsParams('future', 7, -1).perpage, 50);
  assert.strictEqual(normalizeListsParams('future', 7, null).perpage, 50);
  assert.strictEqual(LISTS_PERPAGE, 50);
});

test('buildListsPath: формат lists/<list>?page=N&perpage=M (contracts §3)', () => {
  assert.strictEqual(buildListsPath('future', 1, 50), 'lists/future?page=1&perpage=50');
  assert.strictEqual(buildListsPath('done', 27, 50), 'lists/done?page=27&perpage=50');
  assert.strictEqual(buildListsPath('favorites', 1, 1), 'lists/favorites?page=1&perpage=1');
  // FR-27: счётчик плитки «Любимые сериалы» — lists/favorites_serial?page=1&perpage=1
  assert.strictEqual(buildListsPath('favorites_serial', 1, 1), 'lists/favorites_serial?page=1&perpage=1');
});

test('buildListsPath: невалидный list → null (запрос на сервер не уходит)', () => {
  assert.strictEqual(buildListsPath('xxx', 1, 50), null);
  assert.strictEqual(buildListsPath(null, 1, 50), null);
});

/* ================= FR-20/D14 + FR-21/D15: фильтр годов и сортировка «Буду смотреть» ================= */

test('buildListsPath: years → &years_min/&years_max (только валидные границы)', () => {
  // обе границы
  assert.strictEqual(buildListsPath('future', 1, 50, { min: 2020, max: 2029 }),
    'lists/future?page=1&perpage=50&years_min=2020&years_max=2029');
  // одна граница (параметры years произвольные внутри 1900–2100 — меню годов их не ограничивает)
  assert.strictEqual(buildListsPath('future', 1, 50, { min: null, max: 1969 }),
    'lists/future?page=1&perpage=50&years_max=1969');
  // «Старше 2000» (открытая нижняя граница — запрос 28.12.2026): только years_max=1999
  assert.strictEqual(buildListsPath('future', 1, 50, { min: null, max: 1999 }),
    'lists/future?page=1&perpage=50&years_max=1999');
  assert.strictEqual(buildListsPath('future', 1, 50, { min: 1990, max: null }),
    'lists/future?page=1&perpage=50&years_min=1990');
  // пустой фильтр → без параметров (обратная совместимость)
  assert.strictEqual(buildListsPath('future', 1, 50, null), 'lists/future?page=1&perpage=50');
  assert.strictEqual(buildListsPath('future', 1, 50, {}), 'lists/future?page=1&perpage=50');
  // невалидные значения игнорируются (сервер валидирует принудительно — клиент не срывается)
  assert.strictEqual(buildListsPath('future', 1, 50, { min: 1899, max: 2101 }),
    'lists/future?page=1&perpage=50');
  // min > max → фильтр игнорируется ЦЕЛИКОМ (защита; сервер вернул бы 400)
  assert.strictEqual(buildListsPath('future', 1, 50, { min: 2025, max: 2020 }),
    'lists/future?page=1&perpage=50');
  // favorites: годы НЕ шлются (myCollection без фильтра годов — сервер игнорирует)
  assert.strictEqual(buildListsPath('favorites', 1, 50, { min: 2020, max: 2029 }),
    'lists/favorites?page=1&perpage=50');
  // FR-27: favorites_serial — коллекция myCollection: годы НЕ шлются (как favorites)
  assert.strictEqual(buildListsPath('favorites_serial', 1, 50, { min: 2020, max: 2029 }),
    'lists/favorites_serial?page=1&perpage=50');
  // строковые значения парсятся
  assert.strictEqual(buildListsPath('future', 2, 50, { min: '2010', max: '2019' }),
    'lists/future?page=2&perpage=50&years_min=2010&years_max=2019');
});

test('buildListsPath: order → &order= (строгий allowlist date|year|-year)', () => {
  assert.strictEqual(buildListsPath('future', 1, 50, null, 'year'),
    'lists/future?page=1&perpage=50&order=year');
  assert.strictEqual(buildListsPath('future', 1, 50, null, '-year'),
    'lists/future?page=1&perpage=50&order=-year');
  assert.strictEqual(buildListsPath('future', 1, 50, null, 'date'),
    'lists/future?page=1&perpage=50&order=date');
  // пустой/невалидный order → не шлётся (сервер поставит дефолт date)
  assert.strictEqual(buildListsPath('future', 1, 50, null, null), 'lists/future?page=1&perpage=50');
  assert.strictEqual(buildListsPath('future', 1, 50, null, 'bogus'), 'lists/future?page=1&perpage=50');
  assert.strictEqual(buildListsPath('future', 1, 50, null, 'YEAR'), 'lists/future?page=1&perpage=50');
  // комбинация years + order (FR-20+FR-21 независимы)
  assert.strictEqual(buildListsPath('future', 3, 50, { min: 2020, max: 2029 }, 'year'),
    'lists/future?page=3&perpage=50&years_min=2020&years_max=2029&order=year');
  // favorites: order НЕ шлётся (сервер игнорирует)
  assert.strictEqual(buildListsPath('favorites', 1, 50, null, 'year'),
    'lists/favorites?page=1&perpage=50');
  // FR-27: favorites_serial — order НЕ шлётся (как favorites)
  assert.strictEqual(buildListsPath('favorites_serial', 1, 50, null, 'year'),
    'lists/favorites_serial?page=1&perpage=50');
});

test('yearDecadeRange / yearFilterLabel: десятилетия ↔ метки (FR-20, план D14)', () => {
  // запрос пользователя 28.12.2026 (скриншот + «Старше 2000»): меню = Все годы + 2020-е/2010-е/2000-е/Старше 2000
  assert.deepStrictEqual(YEAR_FILTERS.map((f) => f.title),
    ['Все годы', '2020-е', '2010-е', '2000-е', 'Старше 2000']);
  assert.deepStrictEqual(yearDecadeRange('2020-е'), { min: 2020, max: 2029 });
  assert.deepStrictEqual(yearDecadeRange('2010-е'), { min: 2010, max: 2019 });
  assert.deepStrictEqual(yearDecadeRange('2000-е'), { min: 2000, max: 2009 });
  // открытая нижняя граница: всё от самых старых до 1999 включительно (запрос 28.12.2026)
  assert.deepStrictEqual(yearDecadeRange('Старше 2000'), { min: null, max: 1999 });
  assert.deepStrictEqual(yearDecadeRange('Все годы'), { min: null, max: null });
  // убранные опции (1980-е/1970-е/1960-е/Раньше/1990-е) — неизвестные метки → null
  assert.strictEqual(yearDecadeRange('1990-е'), null);
  assert.strictEqual(yearDecadeRange('1960-е'), null);
  assert.strictEqual(yearDecadeRange('Раньше'), null);
  assert.strictEqual(yearDecadeRange('2030-е'), null);   // вне меню
  assert.strictEqual(yearDecadeRange(null), null);

  assert.strictEqual(yearFilterLabel(2020, 2029), '2020-е');
  assert.strictEqual(yearFilterLabel(null, 1999), 'Старше 2000');
  assert.strictEqual(yearFilterLabel(null, null), 'Все годы');
  // убранные/нестандартные границы → null (меток в меню больше нет)
  assert.strictEqual(yearFilterLabel(1990, 1999), null);
  assert.strictEqual(yearFilterLabel(null, 1969), null);
  assert.strictEqual(yearFilterLabel(1960, 1969), null);
  assert.strictEqual(yearFilterLabel(2015, 2018), null);  // нестандартная комбинация
  // round-trip: label → range → label
  for (const f of YEAR_FILTERS) {
    assert.strictEqual(yearFilterLabel(f.min, f.max), f.title);
  }
});

test('kinoriumYearBound: диапазон 1900–2100, прочее → null', () => {
  assert.strictEqual(kinoriumYearBound(1900), 1900);
  assert.strictEqual(kinoriumYearBound(2100), 2100);
  assert.strictEqual(kinoriumYearBound(2026), 2026);
  assert.strictEqual(kinoriumYearBound('2020'), 2020);
  assert.strictEqual(kinoriumYearBound(1899), null);
  assert.strictEqual(kinoriumYearBound(2101), null);
  assert.strictEqual(kinoriumYearBound(null), null);
  assert.strictEqual(kinoriumYearBound('abc'), null);
  assert.strictEqual(kinoriumYearBound(undefined), null);
});

test('kinoriumReadYears: object activity → {min,max}|null (FR-20)', () => {
  assert.deepStrictEqual(kinoriumReadYears({ years_min: 2020, years_max: 2029 }), { min: 2020, max: 2029 });
  assert.deepStrictEqual(kinoriumReadYears({ years_min: null, years_max: 1969 }), { min: null, max: 1969 });
  assert.strictEqual(kinoriumReadYears({}), null);                       // нет ключей → без фильтра
  assert.strictEqual(kinoriumReadYears({ years_min: null, years_max: null }), null);
  assert.strictEqual(kinoriumReadYears({ years_min: 'abc', years_max: '2029' }), null);  // невалид → игнор
  assert.strictEqual(kinoriumReadYears({ years_min: 2025, years_max: 2020 }), null);     // min>max → игнор
  assert.strictEqual(kinoriumReadYears(null), null);
});

test('kinoriumReadOrder: allowlist {date,year,-year}, прочее → date (FR-21)', () => {
  assert.strictEqual(kinoriumReadOrder({ order: 'year' }), 'year');
  assert.strictEqual(kinoriumReadOrder({ order: '-year' }), '-year');
  assert.strictEqual(kinoriumReadOrder({ order: 'date' }), 'date');
  assert.strictEqual(kinoriumReadOrder({}), 'date');            // нет ключа → дефолт
  assert.strictEqual(kinoriumReadOrder({ order: 'bogus' }), 'date');
  assert.strictEqual(kinoriumReadOrder({ order: 'YEAR' }), 'date');
  assert.strictEqual(kinoriumReadOrder(null), 'date');
});

test('kinoriumListTitle: метки состояний через « · » (FR-20+FR-21, план D15)', () => {
  assert.strictEqual(kinoriumListTitle('future', { years: null, order: 'date' }), 'Буду смотреть');
  assert.strictEqual(kinoriumListTitle('future', { years: { min: 2020, max: 2029 }, order: 'date' }),
    'Буду смотреть · 2020-е');
  assert.strictEqual(kinoriumListTitle('future', { years: { min: 2020, max: 2029 }, order: 'year' }),
    'Буду смотреть · 2020-е · год ↓');
  assert.strictEqual(kinoriumListTitle('future', { years: null, order: 'year' }),
    'Буду смотреть · год ↓');
  // опция «Раньше» убрана из меню (запрос 28.12.2026) → комбинация нестандартная: без летней метки
  assert.strictEqual(kinoriumListTitle('future', { years: { min: null, max: 1969 }, order: '-year' }),
    'Буду смотреть · год ↑');
  // «Старше 2000» — открытая нижняя граница (запрос 28.12.2026): метка проходит как есть
  assert.strictEqual(kinoriumListTitle('future', { years: { min: null, max: 1999 }, order: 'date' }),
    'Буду смотреть · Старше 2000');
  // нестандартная комбинация лет → без летней метки, сортировка сохраняется
  assert.strictEqual(kinoriumListTitle('future', { years: { min: 2015, max: 2018 }, order: '-year' }),
    'Буду смотреть · год ↑');
  // другие списки — свои базовые заголовки
  assert.strictEqual(kinoriumListTitle('done', { years: null, order: 'date' }), 'Просмотрено');
  assert.strictEqual(kinoriumListTitle('favorites', { years: null, order: 'date' }), 'Любимые фильмы');
});

test('kinoriumListTitle: метка ТИПА (live-баг 2, live 28.12.2026) — «· Фильмы»/«· Сериалы»', () => {
  // без type/с type='all' метки НЕТ (прежнее поведение)
  assert.strictEqual(kinoriumListTitle('future', { years: null, order: 'date', type: 'all' }), 'Буду смотреть');
  assert.strictEqual(kinoriumListTitle('future', { years: null, order: 'date' }), 'Буду смотреть');
  // type-метка сама по себе
  assert.strictEqual(kinoriumListTitle('future', { years: null, order: 'date', type: 'movie' }),
    'Буду смотреть · Фильмы');
  assert.strictEqual(kinoriumListTitle('future', { years: null, order: 'date', type: 'serial' }),
    'Буду смотреть · Сериалы');
  // полный порядок меток: годы → тип → сортировка
  assert.strictEqual(kinoriumListTitle('future',
    { years: { min: 2020, max: 2029 }, order: 'year', type: 'movie' }),
    'Буду смотреть · 2020-е · Фильмы · год ↓');
  assert.strictEqual(kinoriumListTitle('future',
    { years: { min: null, max: 1969 }, order: '-year', type: 'serial' }),
    'Буду смотреть · Сериалы · год ↑');   // «Раньше» убрана из меню → без летней метки
  // невалидный type → без метки (защита, как order/type в replaceParams)
  assert.strictEqual(kinoriumListTitle('future', { years: null, order: 'date', type: 'bogus' }),
    'Буду смотреть');
});

test('ORDER_VALUES / ORDER_FILTERS: 3 опции, default date (FR-21, contracts §1)', () => {
  assert.deepStrictEqual(ORDER_VALUES, ['date', 'year', '-year']);
  assert.strictEqual(ORDER_FILTERS.length, 3);
  assert.deepStrictEqual(ORDER_FILTERS.map((f) => f.value), ['date', 'year', '-year']);
  assert.ok(ORDER_FILTERS.every((f) => typeof f.title === 'string' && f.title.length > 0));
});

test('kinoriumListStateFor / kinoriumApplyListState / kinoriumReplaceParams: состояние экрана', () => {
  // свежее открытие (нет ключей replace) → дефолты + сброс модульного состояния
  let st = kinoriumListStateFor('future', { url: '', component: 'kinorium_list', list: 'future', page: 1 });
  assert.deepStrictEqual(st, { years: null, order: 'date', type: 'all' });
  // replace-параметры (ключи ВСЕГДА присутствуют, в т.ч. null) → состояние из object
  st = kinoriumListStateFor('future', { years_min: 2020, years_max: 2029, order: 'year', type: 'movie' });
  assert.deepStrictEqual(st, { years: { min: 2020, max: 2029 }, order: 'year', type: 'movie' });
  // сброс: явные null → дефолты (FR-24: type='all')
  st = kinoriumListStateFor('future', { years_min: null, years_max: null, order: 'date', type: 'all' });
  assert.deepStrictEqual(st, { years: null, order: 'date', type: 'all' });
  // FR-24: невалидный type в replace-параметрах → 'all' (дефолт, как order='bogus' → 'date')
  st = kinoriumListStateFor('future', { type: 'bogus' });
  assert.deepStrictEqual(st, { years: null, order: 'date', type: 'all' });

  // патч состояния: только переданные поля (FR-24: type патчится независимо)
  kinoriumListStateFor('done', {});
  let patched = kinoriumApplyListState('done', { order: '-year' });
  assert.deepStrictEqual(patched, { years: null, order: '-year', type: 'all' });
  patched = kinoriumApplyListState('done', { years: { min: 1990, max: 1999 } });
  assert.deepStrictEqual(patched, { years: { min: 1990, max: 1999 }, order: '-year', type: 'all' });
  patched = kinoriumApplyListState('done', { type: 'serial' });
  assert.deepStrictEqual(patched, { years: { min: 1990, max: 1999 }, order: '-year', type: 'serial' });

  // replaceParams: ВСЕ состояния + явные null/'date'/'all' при сбросе (replace сливает
  // поля — app.min.js:56579)
  const p1 = kinoriumReplaceParams('future', { years: { min: 2020, max: 2029 }, order: 'year', type: 'movie' });
  assert.strictEqual(p1.component, 'kinorium_list');
  assert.strictEqual(p1.list, 'future');
  assert.strictEqual(p1.page, 1);
  assert.strictEqual(p1.years_min, 2020);
  assert.strictEqual(p1.years_max, 2029);
  assert.strictEqual(p1.order, 'year');
  assert.strictEqual(p1.type, 'movie');
  assert.strictEqual(p1.title, 'Буду смотреть · 2020-е · Фильмы · год ↓',
    'live-баг 2: порядок меток годы → тип → сортировка');
  const p2 = kinoriumReplaceParams('future', { years: null, order: 'date', type: 'all' });
  assert.strictEqual(p2.years_min, null);
  assert.strictEqual(p2.years_max, null);
  assert.strictEqual(p2.order, 'date');
  assert.strictEqual(p2.type, 'all');
  assert.strictEqual(p2.title, 'Буду смотреть');
  // невалидный order/type в состоянии → нормализуем в 'date'/'all' (защита)
  const p3 = kinoriumReplaceParams('future', { years: null, order: 'bogus', type: 'bogus' });
  assert.strictEqual(p3.order, 'date');
  assert.strictEqual(p3.type, 'all');
});

/* ================= кэш количеств kinorium_lists_meta (data-model §3.3) ================= */

test('listsMeta: запись → чтение в пределах TTL 10 мин', () => {
  let meta = {};
  meta = listsMetaSet(meta, 'future', 371, NOW);
  assert.strictEqual(listsMetaGet(meta, 'future', NOW), 371);
  assert.strictEqual(listsMetaGet(meta, 'future', NOW + TTL_LISTS_META), 371);   // граница — ещё живо
  assert.strictEqual(listsMetaGet(meta, 'done', NOW), null);                     // другого списка нет
});

test('listsMeta: просрочка (> 10 мин) → null', () => {
  const meta = listsMetaSet({}, 'done', 1334, NOW);
  assert.strictEqual(listsMetaGet(meta, 'done', NOW + TTL_LISTS_META + 1), null);
});

test('listsMeta: пустой список (total=0) — валидное значение, НЕ промах (NFR-8)', () => {
  const meta = listsMetaSet({}, 'favorites', 0, NOW);
  assert.strictEqual(listsMetaGet(meta, 'favorites', NOW), 0);
  assert.notStrictEqual(listsMetaGet(meta, 'favorites', NOW), null);
});

test('listsMeta: битые данные → null (не падаем)', () => {
  assert.strictEqual(listsMetaGet(null, 'future', NOW), null);
  assert.strictEqual(listsMetaGet({}, 'future', NOW), null);
  assert.strictEqual(listsMetaGet({ future: 'мусор' }, 'future', NOW), null);
  assert.strictEqual(listsMetaGet({ future: { total: 'abc', ts: NOW } }, 'future', NOW), null);
});

/* ================= FR-30: stale-while-revalidate количеств на плитках экрана выбора ================= */

test('listsMetaEntry: сырая запись ЛЮБОЙ давности; битый total → null; битый ts → 0', () => {
  const old = NOW - 5 * 60 * 60 * 1000;   // 5 часов — давность НЕ важна
  const meta = listsMetaSet({}, 'future', 371, old);
  assert.deepStrictEqual(listsMetaEntry(meta, 'future'), { total: 371, ts: old });
  assert.strictEqual(listsMetaEntry(meta, 'done'), null);            // записи нет
  assert.strictEqual(listsMetaEntry(null, 'future'), null);
  assert.strictEqual(listsMetaEntry({}, 'future'), null);
  assert.strictEqual(listsMetaEntry({ future: 'мусор' }, 'future'), null);
  assert.strictEqual(listsMetaEntry({ future: { total: 'abc', ts: NOW } }, 'future'), null); // битый total
  // битый ts → 0: listsMetaPlan даст 'bg' — фоновое обновление исправит запись
  assert.deepStrictEqual(listsMetaEntry({ future: { total: 5, ts: 'zzz' } }, 'future'), { total: 5, ts: 0 });
});

test('listsMetaPlan: нет записи → { show: null, fetch: fg } (плитка «…», fg-загрузка)', () => {
  assert.deepStrictEqual(listsMetaPlan(null, NOW), { show: null, fetch: 'fg' });
  assert.deepStrictEqual(listsMetaPlan(listsMetaEntry({}, 'future'), NOW), { show: null, fetch: 'fg' });
});

test('listsMetaPlan: свежая запись (≤ 10 мин) → { show: total, fetch: none }', () => {
  assert.deepStrictEqual(listsMetaPlan({ total: 371, ts: NOW - 5 * 60 * 1000 }, NOW), { show: 371, fetch: 'none' });
  // граница: ровно TTL_LISTS_META — ещё свежая (entry.ts ≥ now - TTL)
  assert.deepStrictEqual(listsMetaPlan({ total: 0, ts: NOW - TTL_LISTS_META }, NOW), { show: 0, fetch: 'none' });
});

test('listsMetaPlan: 30 мин (10 мин..1 час) → { show: total, fetch: none } (stale показываем, сеть НЕ трогаем)', () => {
  assert.deepStrictEqual(listsMetaPlan({ total: 1334, ts: NOW - 30 * 60 * 1000 }, NOW), { show: 1334, fetch: 'none' });
  // граница: ровно TTL_META_REFRESH — ещё НЕ «>» → none
  assert.deepStrictEqual(listsMetaPlan({ total: 7, ts: NOW - TTL_META_REFRESH }, NOW), { show: 7, fetch: 'none' });
});

test('listsMetaPlan: старше 1 часа ИЛИ инвалидация (ts=0) → { show: total, fetch: bg }', () => {
  // 2 часа — фоновое обновление, старое total на плитке СРАЗУ
  assert.deepStrictEqual(listsMetaPlan({ total: 1334, ts: NOW - 2 * 60 * 60 * 1000 }, NOW), { show: 1334, fetch: 'bg' });
  // инвалидация мутацией: ts=0 — любое «сейчас» → bg
  assert.deepStrictEqual(listsMetaPlan({ total: 371, ts: 0 }, NOW), { show: 371, fetch: 'bg' });
  // граница: ровно TTL_META_REFRESH + 1 мс → bg
  assert.deepStrictEqual(listsMetaPlan({ total: 7, ts: NOW - TTL_META_REFRESH - 1 }, NOW), { show: 7, fetch: 'bg' });
});

test('listsMetaInvalidate: total сохранён + ts=0; нет записи — no-op', () => {
  const meta = listsMetaSet(listsMetaSet({}, 'future', 371, NOW), 'favorites', 12, NOW);
  listsMetaInvalidate(meta, 'favorites');
  assert.deepStrictEqual(meta.favorites, { total: 12, ts: 0 });   // total сохранён — плитка покажет сразу
  assert.deepStrictEqual(meta.future, { total: 371, ts: NOW });   // другие списки НЕ задеты
  // инвалидированная запись при следующем открытии → bg (старое число + фоновое обновление)
  assert.deepStrictEqual(listsMetaPlan(listsMetaEntry(meta, 'favorites'), NOW + 1), { show: 12, fetch: 'bg' });
  // нет записи — no-op
  const empty = {};
  listsMetaInvalidate(empty, 'done');
  assert.deepStrictEqual(empty, {});
  assert.strictEqual(listsMetaInvalidate(null, 'done'), null);
});

/* ================= кэш карточек kinorium_card_map (data-model §3.2) ================= */

test('cardMap: позитив — чтение и LRU/TTL 30 дней', () => {
  let map = {};
  map = cardMapSet(map, 10933834, { tmdb_id: 569094, method: 'movie', name: 'Дюна: Часть третья', year: 2026 }, NOW);
  const entry = cardMapGet(map, 10933834, NOW);
  assert.strictEqual(entry.tmdb_id, 569094);
  assert.strictEqual(entry.method, 'movie');
  assert.strictEqual(entry.year, 2026);
  assert.ok(entry.ts > 0);
  // ключ — строка movie_id (как в data-model §3.2)
  assert.ok(Object.prototype.hasOwnProperty.call(map, '10933834'));
  // в пределах TTL читается и через 29 дней
  assert.ok(cardMapGet(map, 10933834, NOW + TTL_CARD_MAP - 1000));
  // после 30 дней — просрочка и удаление записи
  assert.strictEqual(cardMapGet(map, 10933834, NOW + TTL_CARD_MAP + 1), null);
  assert.strictEqual(Object.keys(map).length, 0);
});

test('cardMap: негатив живёт 7 дней (TTL_CARD_NEG), не 30 (NFR-10)', () => {
  let map = {};
  map = cardMapSet(map, 9999999, { tmdb_id: null, neg: true }, NOW);
  assert.ok(cardMapGet(map, 9999999, NOW + TTL_CARD_NEG - 1000));                 // ещё негатив
  assert.strictEqual(cardMapGet(map, 9999999, NOW + TTL_CARD_NEG + 1), null);     // просрочен
  assert.ok(TTL_CARD_NEG < TTL_CARD_MAP);
});

test('cardMap: LRU-вытеснение по CAP_CARD_MAP=200 (старейшие записи)', () => {
  assert.strictEqual(CAP_CARD_MAP, 200);
  let map = {};
  for (let i = 0; i < CAP_CARD_MAP + 20; i++) {
    map = cardMapSet(map, i, { tmdb_id: 1000 + i, method: 'movie' }, NOW + i);
  }
  assert.strictEqual(Object.keys(map).length, CAP_CARD_MAP);
  assert.strictEqual(cardMapGet(map, 0, NOW + CAP_CARD_MAP), null);        // вытеснен
  assert.ok(cardMapGet(map, CAP_CARD_MAP + 19, NOW + CAP_CARD_MAP));       // свежий на месте
});

test('cardMap: обновление существующего ключа не растит размер и обновляет ts', () => {
  let map = {};
  map = cardMapSet(map, 1, { tmdb_id: 11, method: 'movie' }, NOW);
  map = cardMapSet(map, 2, { tmdb_id: 22, method: 'tv' }, NOW);
  map = cardMapSet(map, 1, { tmdb_id: 111, method: 'tv' }, NOW + 1000);
  assert.strictEqual(Object.keys(map).length, 2);
  assert.strictEqual(cardMapGet(map, 1, NOW + 1000).tmdb_id, 111);
});

test('cardMap: битые значения / пустая карта → null (не падаем)', () => {
  assert.strictEqual(cardMapGet(null, 1, NOW), null);
  assert.strictEqual(cardMapGet({}, 1, NOW), null);
  assert.strictEqual(cardMapGet({ 1: 'мусор' }, 1, NOW), null);
  assert.strictEqual(cardMapGet({ 1: { tmdb_id: 5 } }, 1, NOW), null);   // без ts → просрочка
});

/* ================= скоринг кандидатов TMDB (FR-17, план D10, редакция c1b41de) =================
 * СИЛЬНЫЙ МАТЧ (автооткрытие) = оригинальное название + РАВНЫЕ годы + совпадение типа.
 * Точное совпадение считается по name_orig (у отечественных null → по русскому name). */

/** Кандидат TMDB multi-search (форма ответа api.themoviedb.org/3/search/multi). */
function tmdb(over) {
  return Object.assign({
    id: 569094,
    media_type: 'movie',
    title: 'Дюна: Часть третья',
    name: null,
    original_title: 'Dune: Part Three',
    original_name: null,
    release_date: '2026-12-18',
    first_air_date: null,
    popularity: 1200.5
  }, over || {});
}

/** Элемент списка Кинориума (форма прокси, contracts §1.2 + name_orig из c1b41de). */
function kinItem(over) {
  return Object.assign({
    movie_id: 10933834,
    name: 'Дюна: Часть третья',
    name_orig: 'Dune: Part Three',
    poster_url: 'https://ru-images-s.kinorium.com/movie/180/10933834.jpg',
    status: 'future',
    rating: null,
    year: 2026,
    is_serial: false,
    is_episode: false
  }, over || {});
}

test('scoreTmdbCandidates: точное совпадение ОРИГИНАЛЬНОГО названия + равный год + тип → сильный', () => {
  const scored = scoreTmdbCandidates(kinItem(), [tmdb()]);
  assert.strictEqual(scored.length, 1);
  assert.strictEqual(scored[0].exact, true);
  assert.strictEqual(scored[0].yearEqual, true);
  assert.strictEqual(scored[0].typeMatch, true);
  assert.strictEqual(scored[0].strong, true);
});

test('scoreTmdbCandidates: normalizeName — регистр/пунктуация/ё не мешают точному совпадению', () => {
  const a = normalizeName('Dune: Part Three');
  const b = normalizeName('dune part three');
  assert.strictEqual(a, b);
  const scored = scoreTmdbCandidates(kinItem(), [tmdb({ original_title: 'DUNE PART THREE', release_date: '2026-01-01' })]);
  assert.strictEqual(scored[0].exact, true);
  assert.strictEqual(scored[0].strong, true);
});

test('scoreTmdbCandidates: name_orig=null (отечественные) → сравнение по русскому name', () => {
  // «Туман» (2010): у Кинориума оригинального названия нет → name_orig null,
  // у TMDB original_title = русское название → сильный матч по году + типу.
  const item = kinItem({ movie_id: 725762, name: 'Туман', name_orig: null, year: 2010 });
  const cand = tmdb({ id: 123456, title: 'Туман', original_title: 'Туман', release_date: '2010-01-01' });
  const scored = scoreTmdbCandidates(item, [cand]);
  assert.strictEqual(scored.length, 1);
  assert.strictEqual(scored[0].exact, true);
  assert.strictEqual(scored[0].strong, true);
  assert.strictEqual(pickBestTmdb(item, [cand]).id, 123456);
});

test('scoreTmdbCandidates: ГОДЫ НЕ РАВНЫ → НЕ сильный матч (кандидат топ-5)', () => {
  const scored = scoreTmdbCandidates(kinItem({ year: 2026 }), [tmdb({ release_date: '2024-12-18' })]);
  assert.strictEqual(scored.length, 1);
  assert.strictEqual(scored[0].exact, true);        // название совпало
  assert.strictEqual(scored[0].yearEqual, false);
  assert.strictEqual(scored[0].strong, false);      // но год не совпал → не авто
  assert.strictEqual(pickBestTmdb(kinItem({ year: 2026 }), [tmdb({ release_date: '2024-12-18' })]), null);
});

test('scoreTmdbCandidates: item.year=null → НЕ сильный матч (даже при точном названии)', () => {
  const scored = scoreTmdbCandidates(kinItem({ year: null }), [tmdb()]);
  assert.strictEqual(scored[0].exact, true);
  assert.strictEqual(scored[0].yearEqual, false);
  assert.strictEqual(scored[0].strong, false);
  assert.strictEqual(pickBestTmdb(kinItem({ year: null }), [tmdb()]), null);
});

test('scoreTmdbCandidates: русское совпадение при НЕсовпадении оригинала → кандидат, НЕ авто', () => {
  // TMDB вернул другую оригинальную надпись, но русский title совпал с name элемента
  const scored = scoreTmdbCandidates(kinItem(), [
    tmdb({ original_title: 'Dune: Part Three (Collector)', title: 'Дюна: Часть третья', release_date: '2026-12-18' })
  ]);
  assert.strictEqual(scored.length, 1);
  assert.strictEqual(scored[0].exact, false);
  assert.strictEqual(scored[0].ruExact, true);
  assert.strictEqual(scored[0].strong, false);
  assert.strictEqual(pickBestTmdb(kinItem(), [
    tmdb({ original_title: 'Dune: Part Three (Collector)', title: 'Дюна: Часть третья', release_date: '2026-12-18' })
  ]), null);
});

test('scoreTmdbCandidates: частичное совпадение — кандидат, но НЕ точный (не авто)', () => {
  const scored = scoreTmdbCandidates(kinItem(), [tmdb({ original_title: 'Dune 3', title: 'Дюна 3', release_date: '2026-12-18' })]);
  assert.strictEqual(scored.length, 1);
  assert.strictEqual(scored[0].exact, false);
  assert.strictEqual(scored[0].strong, false);
  assert.strictEqual(pickBestTmdb(kinItem(), [tmdb({ original_title: 'Dune 3', title: 'Дюна 3', release_date: '2026-12-18' })]), null);
});

test('partialNameMatch: подстрока и первый токен; чужие названия — нет', () => {
  assert.strictEqual(core.partialNameMatch('дюна часть третья', 'дюна'), true);
  assert.strictEqual(core.partialNameMatch('дюна часть третья', 'дюна 3'), true);
  assert.strictEqual(core.partialNameMatch('дюна часть третья', 'дюна часть'), true);
  assert.strictEqual(core.partialNameMatch('дюна часть третья', 'оппенгеймер'), false);
  assert.strictEqual(core.partialNameMatch('дюна часть третья', ''), false);
  assert.strictEqual(core.partialNameMatch('', 'дюна'), false);
});

test('scoreTmdbCandidates: нет совпадения названия → пусто (порог D10)', () => {
  const foreign = [tmdb({ title: 'Оппенгеймер', original_title: 'Oppenheimer', release_date: '2023-07-21' })];
  assert.deepStrictEqual(scoreTmdbCandidates(kinItem(), foreign), []);
  assert.strictEqual(pickBestTmdb(kinItem(), foreign), null);
});

test('scoreTmdbCandidates: несовпадение ИЗВЕСТНОГО типа → отказ (фильм ≠ сериал)', () => {
  // фильм из списка, а TMDB предлагает сериал с тем же оригинальным названием → не наш
  const asSeries = [tmdb({ media_type: 'tv', release_date: null, first_air_date: '2026-01-01' })];
  assert.deepStrictEqual(scoreTmdbCandidates(kinItem({ is_serial: false }), asSeries), []);

  // сериал из списка, а TMDB предлагает фильм → тоже отказ
  const asMovie = [tmdb({ media_type: 'movie' })];
  assert.deepStrictEqual(scoreTmdbCandidates(kinItem({ is_serial: true }), asMovie), []);
});

test('scoreTmdbCandidates: тип кандидата неизвестен → не фильтруем, но и НЕ сильный', () => {
  const unknown = [tmdb({ media_type: undefined, release_date: null, first_air_date: null })];
  const scored = scoreTmdbCandidates(kinItem(), unknown);
  assert.strictEqual(scored.length, 1);
  assert.strictEqual(scored[0].typeMatch, null);
  assert.strictEqual(scored[0].strong, false);      // тип не подтверждён → автооткрытия нет
  assert.strictEqual(pickBestTmdb(kinItem(), unknown), null);
});

test('tmdbCandidateType: media_type приоритетнее дат; fallback по release_date/first_air_date', () => {
  assert.strictEqual(tmdbCandidateType(tmdb({ media_type: 'tv' })), 'tv');
  assert.strictEqual(tmdbCandidateType(tmdb({ media_type: 'movie' })), 'movie');
  assert.strictEqual(tmdbCandidateType(tmdb({ media_type: undefined, release_date: '2026-01-01', first_air_date: null })), 'movie');
  assert.strictEqual(tmdbCandidateType(tmdb({ media_type: undefined, release_date: null, first_air_date: '2017-07-21' })), 'tv');
  assert.strictEqual(tmdbCandidateType(tmdb({ media_type: undefined, release_date: null, first_air_date: null })), null);
  assert.strictEqual(tmdbCandidateType(null), null);
});

test('scoreTmdbCandidates: год ±1 — бонус, НЕ фильтр (и не делает матч сильным)', () => {
  const plus1 = scoreTmdbCandidates(kinItem({ year: 2025 }), [tmdb({ release_date: '2026-12-18' })])[0];
  const minus1 = scoreTmdbCandidates(kinItem({ year: 2027 }), [tmdb({ release_date: '2026-12-18' })])[0];
  const exact = scoreTmdbCandidates(kinItem({ year: 2026 }), [tmdb({ release_date: '2026-12-18' })])[0];
  assert.strictEqual(plus1.yearNear, true);
  assert.strictEqual(minus1.yearNear, true);
  assert.strictEqual(exact.yearEqual, true);
  assert.ok(exact.score > plus1.score);              // равный год выше, чем ±1
  assert.ok(plus1.score > 0);
  assert.strictEqual(plus1.strong, false);           // ±1 — НЕ сильный матч (нужны равные годы)

  // год далеко — кандидат остаётся (год не фильтр), но без годового бонуса
  const far = scoreTmdbCandidates(kinItem({ year: 1999 }), [tmdb({ release_date: '2026-12-18' })])[0];
  assert.strictEqual(far.yearNear, false);
  assert.ok(far.score < plus1.score);
});

test('scoreTmdbCandidates: год неизвестен у элемента списка → год не влияет на кандидат', () => {
  const scored = scoreTmdbCandidates(kinItem({ year: null }), [tmdb({ release_date: '1984-06-01' })]);
  assert.strictEqual(scored.length, 1);
  assert.strictEqual(scored[0].yearEqual, false);
  assert.strictEqual(scored[0].yearNear, false);
});

test('scoreTmdbCandidates: tie-break — популярность (слабая добавка к score)', () => {
  const low = scoreTmdbCandidates(kinItem(), [tmdb({ id: 1, popularity: 1 })])[0];
  const high = scoreTmdbCandidates(kinItem(), [tmdb({ id: 2, popularity: 5000 })])[0];
  assert.ok(high.score > low.score);
});

test('scoreTmdbCandidates: сортировка по убыванию score (топ-5 для UI)', () => {
  const results = [
    tmdb({ id: 1, original_title: 'Dune: Part Three', title: 'Дюна: Часть третья', release_date: '2026-12-18' }),
    tmdb({ id: 2, original_title: 'Dune: Part Three — фанатский монтаж', title: 'Дюна 3', release_date: '2020-01-01' }),
    tmdb({ id: 3, original_title: 'Dune', title: 'Дюна', release_date: '1984-12-01' }),
    tmdb({ id: 4, original_title: 'Oppenheimer', title: 'Оппенгеймер', release_date: '2023-07-21' })
  ];
  const scored = scoreTmdbCandidates(kinItem(), results);
  assert.ok(scored.length >= 2);
  for (let i = 1; i < scored.length; i++) {
    assert.ok(scored[i - 1].score >= scored[i].score, 'порядок по убыванию score');
  }
  assert.strictEqual(scored[0].candidate.id, 1);
  assert.strictEqual(scored.slice(0, 5).length, Math.min(5, scored.length));
});

test('pickBestTmdb: ровно один сильный матч → автооткрытие (id + метод movie)', () => {
  const best = pickBestTmdb(kinItem(), [tmdb({ id: 569094, media_type: 'movie' })]);
  assert.ok(best);
  assert.strictEqual(best.id, 569094);
  assert.strictEqual(tmdbCandidateType(best), 'movie');
});

test('pickBestTmdb: сериал → метод tv (is_serial ↔ media_type tv, равный год)', () => {
  const series = kinItem({ movie_id: 1622750, name: 'Озарк', name_orig: 'Ozark', is_serial: true, year: 2017 });
  const best = pickBestTmdb(series, [
    tmdb({ id: 67766, media_type: 'tv', title: 'Озарк', original_title: 'Ozark', release_date: null, first_air_date: '2017-07-21' })
  ]);
  assert.ok(best);
  assert.strictEqual(best.id, 67766);
  assert.strictEqual(tmdbCandidateType(best), 'tv');
  assert.strictEqual(getYear(best), 2017);
});

test('pickBestTmdb: НЕСКОЛЬКО сильных матчей → null (неоднозначно → топ-5 в UI)', () => {
  const results = [
    tmdb({ id: 10, original_title: 'Dune: Part Three', release_date: '2026-12-18' }),
    tmdb({ id: 11, original_title: 'Dune: Part Three', release_date: '2026-05-05', popularity: 9000 })
  ];
  assert.strictEqual(pickBestTmdb(kinItem(), results), null);
  assert.strictEqual(scoreTmdbCandidates(kinItem(), results).filter((s) => s.strong).length, 2);
});

test('pickBestTmdb: пустая выдача / null / мусор → null (не падаем)', () => {
  assert.strictEqual(pickBestTmdb(kinItem(), []), null);
  assert.strictEqual(pickBestTmdb(kinItem(), null), null);
  assert.strictEqual(pickBestTmdb(null, [tmdb()]), null);
  assert.strictEqual(pickBestTmdb(kinItem(), [null, {}, { id: null }, { id: 5, title: '' }]), null);
});

test('pickBestTmdb: кандидат без id отбрасывается', () => {
  assert.strictEqual(pickBestTmdb(kinItem(), [{ media_type: 'movie', original_title: 'Dune: Part Three', release_date: '2026-12-18' }]), null);
});

test('скоринг: входной массив кандидатов не мутируется', () => {
  const results = [tmdb({ id: 7 })];
  const before = JSON.stringify(results);
  scoreTmdbCandidates(kinItem(), results);
  assert.strictEqual(JSON.stringify(results), before);
});

/* ================= запрос поиска TMDB: name_orig || name (+ повтор по name) ================= */

test('tmdbSearchQuery: приоритет name_orig, иначе name (plan D10 c1b41de)', () => {
  assert.strictEqual(tmdbSearchQuery(kinItem()), 'Dune: Part Three');
  assert.strictEqual(tmdbSearchQuery(kinItem({ name_orig: null })), 'Дюна: Часть третья');
  assert.strictEqual(tmdbSearchQuery(kinItem({ name_orig: '', name: 'Туман' })), 'Туман');
  assert.strictEqual(tmdbSearchQuery(null), '');
  assert.strictEqual(tmdbSearchQuery({}), '');
});

test('tmdbRetryQuery: повтор по name, если он отличается от первого запроса', () => {
  assert.strictEqual(tmdbRetryQuery(kinItem()), 'Дюна: Часть третья');          // name ≠ name_orig
  assert.strictEqual(tmdbRetryQuery(kinItem({ name_orig: null })), null);       // одинаковые → повторять нечего
  assert.strictEqual(tmdbRetryQuery(null), null);
});

/* ================= ФИКСТУРЫ L0: name_orig/year из реального HTML (правило ListParser) =================
 * node-раннер C# не запускает, поэтому правило извлечения name_orig
 * (ListParser.NameOrigFromText: текст .item__name-orig / filmList__small-text ДО запятой
 * или до года; только год → null) закреплено ЗДЕСЬ на РЕАЛЬНЫХ фикстурах L0 (инвариант 7 —
 * фикстуры не переписываем). Серверная сторона того же правила проверяется интеграционным
 * тестом tests/integration/test_lists.py (значения для конкретных movie_id после деплоя). */

const FIXTURES = path.join(__dirname, 'fixtures');

/** Зеркало ListParser.NameOrigFromText (C#). */
function nameOrigFromText(text) {
  if (!text || !String(text).trim()) return null;
  let cut = text.length;
  const comma = text.indexOf(',');
  if (comma >= 0 && comma < cut) cut = comma;
  const y = /(?<!\d)(?:19|20)\d{2}(?!\d)/.exec(text);
  if (y && y.index < cut) cut = y.index;
  const orig = text.slice(0, cut).trim().replace(/^[\s,.–—-]+|[\s,.–—-]+$/g, '').trim();
  if (!/[A-Za-zА-Яа-яЁё]/.test(orig)) return null;   // только цифры/пунктуация → null
  return orig;
}

/** Первый 4-значный год 1900–2100 (зеркало ListParser.FirstYear). */
function firstYearText(text) {
  if (!text) return null;
  const m = /(?<!\d)(?:19|20)\d{2}(?!\d)/g;
  let x;
  while ((x = m.exec(text)) !== null) {
    const v = parseInt(x[0], 10);
    if (v >= 1900 && v <= 2100) return v;
  }
  return null;
}

function stripTags(h) {
  return String(h).replace(/<[^>]+>/g, ' ').replace(/&mdash;/g, '—').replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

/** Области элементов списка (зеркало ListParser: корень = <div class='… item …'>). */
function fixtureRegions(file) {
  const html = fs.readFileSync(path.join(FIXTURES, file), 'utf8');
  const roots = [];
  const re = /<div\b[^>]*?\bclass\s*=\s*(['"])([^'"]*)\1/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (/(^|\s)item(\s|$)/.test(m[2])) roots.push(m.index);
  }
  return roots.map((start, i) => html.slice(start, i + 1 < roots.length ? roots[i + 1] : html.length));
}

/** По области элемента: movie_id, name_orig и year (правила ListParser). */
function fixtureItem(region) {
  const idm = /data-movieId\s*=\s*"(\d+)"/.exec(region);
  if (!idm) return null;
  const no = /<a\b[^>]*?\bclass\s*=\s*(['"])[^'"]*item__name-orig[^'"]*\1[^>]*>([\s\S]*?)<\/a>/i.exec(region);
  const st = /<span\b[^>]*?filmList__small-text[^>]*>([\s\S]*?)<\/span>/i.exec(region);
  const noText = no ? stripTags(no[2]) : null;
  const stText = st ? stripTags(st[1]) : null;
  return {
    movie_id: parseInt(idm[1], 10),
    name_orig: nameOrigFromText(noText) || nameOrigFromText(stText),
    year: firstYearText(noText) !== null ? firstYearText(noText) : firstYearText(stText)
  };
}

test('ФИКСТУРА lists_future: name_orig «Dune: Part Three»+2026 и null-кейс «Туман»+2010', () => {
  const items = fixtureRegions('lists_future_fragment.html').map(fixtureItem).filter(Boolean);
  assert.strictEqual(items.length, 2);
  assert.deepStrictEqual(items[0], { movie_id: 10933834, name_orig: 'Dune: Part Three', year: 2026 });
  assert.deepStrictEqual(items[1], { movie_id: 725762, name_orig: null, year: 2010 });
});

test('ФИКСТУРА lists_done: name_orig «MobLand»/«Ozark» (сериалы — текст до запятой)', () => {
  const items = fixtureRegions('lists_done_fragment.html').map(fixtureItem).filter(Boolean);
  assert.strictEqual(items.length, 2);
  assert.deepStrictEqual(items[0], { movie_id: 10955330, name_orig: 'MobLand', year: 2025 });
  assert.deepStrictEqual(items[1], { movie_id: 1622750, name_orig: 'Ozark', year: 2017 });
});

test('ФИКСТУРА mycollection: name_orig «Encanto»+2021 и null-кейс «Чемпион мира»+2021', () => {
  const items = fixtureRegions('mycollection_fragment.html').map(fixtureItem).filter(Boolean);
  assert.strictEqual(items.length, 2);
  assert.deepStrictEqual(items[0], { movie_id: 706592, name_orig: 'Encanto', year: 2021 });
  assert.deepStrictEqual(items[1], { movie_id: 2036941, name_orig: null, year: 2021 });
});

test('ФИКСТУРЫ → маппинг: name_orig ведёт к сильному матчу, null-кейс — по русскому name', () => {
  // «Дюна: Часть третья» (name_orig «Dune: Part Three», 2026) → TMDB original_title + год
  const dune = { movie_id: 10933834, name: 'Дюна: Часть третья', name_orig: 'Dune: Part Three', year: 2026, is_serial: false };
  const duneBest = pickBestTmdb(dune, [tmdb({ id: 569094, media_type: 'movie', original_title: 'Dune: Part Three', title: 'Дюна: Часть третья', release_date: '2026-12-18' })]);
  assert.ok(duneBest, 'сильный матч по оригинальному названию + году');
  assert.strictEqual(duneBest.id, 569094);

  // «Озарк» (сериал, name_orig «Ozark», 2017) → tv + равный год
  const ozark = { movie_id: 1622750, name: 'Озарк', name_orig: 'Ozark', year: 2017, is_serial: true };
  const ozarkBest = pickBestTmdb(ozark, [tmdb({ id: 67766, media_type: 'tv', original_title: 'Ozark', title: 'Озарк', release_date: null, first_air_date: '2017-07-21' })]);
  assert.ok(ozarkBest);
  assert.strictEqual(tmdbCandidateType(ozarkBest), 'tv');

  // «Туман»/«Чемпион мира» (name_orig null) → русский title TMDB + равный год
  const tumhan = { movie_id: 725762, name: 'Туман', name_orig: null, year: 2010, is_serial: false };
  const tumhanBest = pickBestTmdb(tumhan, [tmdb({ id: 999, media_type: 'movie', original_title: 'Туман', title: 'Туман', release_date: '2010-03-04' })]);
  assert.ok(tumhanBest);
  assert.strictEqual(tumhanBest.id, 999);

  // «Энканто» (name_orig «Encanto», 2021) → сильный матч
  const encanto = { movie_id: 706592, name: 'Энканто', name_orig: 'Encanto', year: 2021, is_serial: false };
  const encantoBest = pickBestTmdb(encanto, [tmdb({ id: 337404, media_type: 'movie', original_title: 'Encanto', title: 'Энканто', release_date: '2021-11-24' })]);
  assert.ok(encantoBest);
  assert.strictEqual(encantoBest.id, 337404);
});

test('dual-mode v2.29: новые чистые функции экспортируются без window/Lampa', () => {
  const exported = ['LISTS', 'LIST_TITLES', 'LISTS_PERPAGE', 'TTL_LISTS_META', 'TTL_CARD_MAP',
    'TTL_CARD_NEG', 'CAP_CARD_MAP', 'listTitle', 'kinoriumTileTheme', 'kinoriumTileNode', 'normalizeListsParams', 'buildListsPath',
    'listsMetaGet', 'listsMetaSet',
    // FR-30 (stale-while-revalidate количеств на плитках) + live-баг 7 (прокрутка панели)
    'TTL_META_REFRESH', 'listsMetaEntry', 'listsMetaPlan', 'listsMetaInvalidate',
    'kinoriumDrawerScrollIntoView',
    'cardMapGet', 'cardMapSet', 'tmdbCandidateType',
    'partialNameMatch', 'tmdbSearchQuery', 'tmdbRetryQuery', 'scoreTmdbCandidates', 'pickBestTmdb',
    // v2.29 горячий фикс (бейджи/клики) и FR-19/D13 (постеры из TMDB)
    'kinoriumCardObject', 'buildBadgeParts', 'planPosterBatch', 'kinoriumPosterFor', 'applyTmdbPoster',
    // v2.29 FR-20/D14 (фильтр годов «Буду смотреть») + FR-21/D15 (сортировка по годам)
    'YEAR_FILTERS', 'yearDecadeRange', 'yearFilterLabel', 'kinoriumYearBound', 'kinoriumReadYears',
    'ORDER_VALUES', 'ORDER_FILTERS', 'kinoriumReadOrder', 'kinoriumListTitle', 'isRightEdge',
    // v2.29 FR-23/D17 (двухуровневое меню + псевдо-карточка) + FR-24/D17 (тип контента)
    'drawerFilterLabel', 'drawerOrderLabel', 'buildDrawerModel', 'appendMenuTile',
    'TYPE_VALUES', 'TYPE_FILTERS', 'kinoriumReadType', 'typeShortLabel',
    'kinoriumListStateFor', 'kinoriumApplyListState', 'kinoriumReplaceParams',
    // v2.29 FR-27 («Любимые сериалы»: коллекции myCollection)
    'isCollectionList',
    // v2.29 FR-28/D21 (клиентский кэш страниц списков) + FR-32 (stale-while-revalidate)
    'LIST_CACHE_TTL', 'LIST_CACHE_STALE_TTL', 'LIST_CACHE_MAX_ITEMS', 'LIST_CACHE_MAX_BYTES', 'LIST_CACHE_ITEM_FIELDS',
    'listCacheTrimItem', 'listCacheFilterKey', 'listCacheKey', 'createListCache', 'kinoriumListPlan',
    // v2.29 FR-29/D22 (режим стороннего клиента: база прокси)
    'KINORIUM_LOCAL_ROOT', 'kinoriumApiRoot'];
  for (const name of exported) {
    assert.ok(core[name] !== undefined, 'экспорт ' + name + ' отсутствует');
  }
  // существующее ядро не сломано (регрессия v2.28)
  assert.strictEqual(typeof core.normalizeName, 'function');
  assert.strictEqual(typeof core.pickBestMatch, 'function');
  assert.strictEqual(typeof core.buildStatusPayload, 'function');
  assert.strictEqual(typeof core.lruPut, 'function');
  assert.strictEqual(core.CAP_MAP, 200);
  assert.strictEqual(core.TTL_MAP, TTL_CARD_MAP);
});

/* ================= совместимость кэшей с существующим ядром ================= */

test('cardMap совместим с lruPut/lruGet (тот же формат записей, что kinorium_id_map)', () => {
  let map = {};
  map = lruPut(map, '10933834', { tmdb_id: 569094, method: 'movie', ts: NOW }, CAP_CARD_MAP, TTL_CARD_MAP, NOW);
  assert.ok(cardMapGet(map, 10933834, NOW));                 // читается и новым API
  const legacy = lruGet(map, '10933834', TTL_CARD_MAP, NOW);
  assert.strictEqual(legacy.tmdb_id, 569094);                // и старым
});

/* ================= бейджи ячейки сетки (горячий фикс 28.12.2026, задачи B/C) ================= */

test('kinoriumCardObject: kinorium_* поля + kinorium_item (ссылка на сырой элемент прокси)', () => {
  const raw = {
    movie_id: 10955330, name: 'Гангстерленд', name_orig: 'MobLand',
    rating: 10, year: 2025, is_serial: true
  };
  const el = kinoriumCardObject(raw, 'done');
  assert.strictEqual(el.kinorium_id, 10955330);
  assert.strictEqual(el.kinorium_item, raw, 'сырой элемент прокси — по ссылке');
  assert.strictEqual(el.kinorium_rating, 10);
  assert.strictEqual(el.kinorium_serial, true);
  assert.strictEqual(el.title, 'Гангстерленд');
  assert.strictEqual(el.name, 'Гангстерленд');
  assert.strictEqual(el.release_date, '2025');
});

test('buildBadgeParts: элемент БЕЗ top-level полей, но с kinorium_item.rating → бейдж строится', () => {
  // кейс координатора (задача C): kinorium_rating/kinorium_serial отсутствуют,
  // есть только сырой элемент прокси в kinorium_item
  assert.deepStrictEqual(buildBadgeParts({ kinorium_item: { rating: 9, is_serial: false } }), ['★9']);
  assert.deepStrictEqual(buildBadgeParts({ kinorium_item: { rating: 10, is_serial: true } }), ['★10', 'сериал']);
  // строковый rating (прокси может отдать строкой) — тоже парсится
  assert.deepStrictEqual(buildBadgeParts({ kinorium_item: { rating: '8', is_serial: true } }), ['★8', 'сериал']);
});

test('buildBadgeParts: fallback на kinorium_rating/kinorium_serial (нет kinorium_item)', () => {
  assert.deepStrictEqual(buildBadgeParts({ kinorium_rating: 7, kinorium_serial: true }), ['★7', 'сериал']);
  // сырой rating пуст → берём top-level
  assert.deepStrictEqual(buildBadgeParts({ kinorium_item: { rating: null }, kinorium_rating: 5 }), ['★5']);
  // top-level полей нет и в сыром пусто → пустой бейдж
  assert.deepStrictEqual(buildBadgeParts({ kinorium_item: { rating: null, is_serial: null } }), []);
});

test('buildBadgeParts: пустой/вырожденный вход → [] (без исключений)', () => {
  assert.deepStrictEqual(buildBadgeParts(null), []);
  assert.deepStrictEqual(buildBadgeParts(undefined), []);
  assert.deepStrictEqual(buildBadgeParts('строка'), []);
  assert.deepStrictEqual(buildBadgeParts({}), []);
  assert.deepStrictEqual(buildBadgeParts({ kinorium_item: { rating: 0, is_serial: false } }), []);
});

/* ================= FR-19/D13: постеры сетки из TMDB (чистые функции) ================= */

const POSTER_NOW = 1766908800000;   // фиксированное «сейчас» — детерминизм TTL

/** Обёртка элемента списка как её строит kinoriumCardObject (полная форма). */
function posterElement(kid, name, orig, year, serial) {
  return {
    kinorium_id: kid,
    kinorium_list: 'done',
    kinorium_item: { movie_id: kid, name: name, name_orig: orig, year: year, is_serial: serial, rating: 8 },
    kinorium_rating: 8,
    kinorium_serial: !!serial,
    name: name,
    title: name,
    poster: 'https://ru-images-s.kinorium.com/movie/180/' + kid + '.jpg',
    release_date: String(year)
  };
}

test('planPosterBatch: промах / просрочка / позитив без poster_path → resolve', () => {
  const el = posterElement(111, 'А', 'A orig', 2020, false);

  // промах кэша
  let plan = planPosterBatch([el], {}, POSTER_NOW);
  assert.strictEqual(plan.resolve.length, 1);
  assert.strictEqual(plan.resolve[0].kid, 111);
  assert.strictEqual(plan.cached.length + plan.skip.length, 0);

  // позитив БЕЗ poster_path (старая запись валидна, data-model §3.2) → резолвим заново
  plan = planPosterBatch([el], { '111': { tmdb_id: 5, method: 'movie', ts: POSTER_NOW } }, POSTER_NOW);
  assert.strictEqual(plan.resolve.length, 1);
  assert.strictEqual(plan.cached.length, 0);

  // позитив просрочен (> TTL_CARD_MAP) → резолвим
  plan = planPosterBatch([el],
    { '111': { tmdb_id: 5, poster_path: '/x.jpg', ts: POSTER_NOW - TTL_CARD_MAP - 1 } }, POSTER_NOW);
  assert.strictEqual(plan.resolve.length, 1);
});

test('planPosterBatch: свежий позитив с poster_path → cached; негатив → skip; просроченный негатив → resolve', () => {
  const el = posterElement(222, 'Б', 'B orig', 2021, true);

  const plan = planPosterBatch([el],
    { '222': { tmdb_id: 7, method: 'tv', name: 'Б', name_orig: 'B orig', year: 2021, poster_path: '/b.jpg', ts: POSTER_NOW } },
    POSTER_NOW);
  assert.strictEqual(plan.cached.length, 1);
  assert.strictEqual(plan.cached[0].posterPath, '/b.jpg');
  assert.strictEqual(plan.cached[0].kid, 222);
  assert.strictEqual(plan.resolve.length + plan.skip.length, 0);

  // свежий негатив (NFR-10, 7 дней) → skip: ни поиска, ни подмены
  const planNeg = planPosterBatch([el], { '222': { tmdb_id: null, neg: true, ts: POSTER_NOW } }, POSTER_NOW);
  assert.deepStrictEqual(planNeg.skip, [222]);
  assert.strictEqual(planNeg.resolve.length + planNeg.cached.length, 0);

  // негатив просрочен (> TTL_CARD_NEG) → резолвим снова
  const planNegOld = planPosterBatch([el],
    { '222': { tmdb_id: null, neg: true, ts: POSTER_NOW - TTL_CARD_NEG - 1 } }, POSTER_NOW);
  assert.strictEqual(planNegOld.resolve.length, 1);
});

test('planPosterBatch: элементы без kid и мусор игнорируются', () => {
  const plan = planPosterBatch([null, undefined, {}, { kinorium_item: {} }], {}, POSTER_NOW);
  assert.deepStrictEqual(plan, { cached: [], skip: [], resolve: [] });
  assert.deepStrictEqual(planPosterBatch(null, {}, POSTER_NOW), { cached: [], skip: [], resolve: [] });
});

test('kinoriumPosterFor: матч → imageFn(poster_path); негатив / нет path / нет imageFn → null', () => {
  const el = posterElement(333, 'В', 'C orig', 2022, false);
  const calls = [];
  const imageFn = function (p) { calls.push(p); return 'https://image.tmdb.org/t/p/w500' + p; };
  const map = { '333': { tmdb_id: 9, method: 'movie', poster_path: '/c.jpg', ts: POSTER_NOW } };

  // сильный кейс: подмена через внедрённый хелпер
  assert.strictEqual(kinoriumPosterFor(el, map, imageFn, POSTER_NOW), 'https://image.tmdb.org/t/p/w500/c.jpg');
  assert.deepStrictEqual(calls, ['/c.jpg'], 'хелпер вызван именно с poster_path');

  // негатив → НЕ подменяем (NFR-10: CDN остаётся)
  assert.strictEqual(kinoriumPosterFor(el, { '333': { tmdb_id: null, neg: true, ts: POSTER_NOW } }, imageFn, POSTER_NOW), null);
  // позитив без poster_path → null (fallback CDN)
  assert.strictEqual(kinoriumPosterFor(el, { '333': { tmdb_id: 9, ts: POSTER_NOW } }, imageFn, POSTER_NOW), null);
  // imageFn недоступен (dual-mode / хелпера ядра нет) → null
  assert.strictEqual(kinoriumPosterFor(el, map, undefined, POSTER_NOW), null);
  // просрочка → null
  assert.strictEqual(kinoriumPosterFor(el, { '333': { tmdb_id: 9, poster_path: '/c.jpg', ts: POSTER_NOW - TTL_CARD_MAP - 1 } }, imageFn, POSTER_NOW), null);
  // сырой item прокси (без обёртки) — совместимость: kid из movie_id
  assert.strictEqual(kinoriumPosterFor(el.kinorium_item, map, imageFn, POSTER_NOW), 'https://image.tmdb.org/t/p/w500/c.jpg');
  // imageFn бросает → тихо null (NFR-1)
  assert.strictEqual(kinoriumPosterFor(el, map, function () { throw new Error('boom'); }, POSTER_NOW), null);
});

test('applyTmdbPoster: подмена в карточке + onerror-fallback на CDN (NFR-1), негатив не подменяет', () => {
  const el = posterElement(444, 'Г', 'D orig', 2023, true);
  const imageFn = function (p) { return 'https://image.tmdb.org/t/p/w500' + p; };
  const map = { '444': { tmdb_id: 11, method: 'tv', poster_path: '/d.jpg', ts: POSTER_NOW } };

  function stubCard(element, withImg) {
    const img = withImg ? { src: element.poster, onerror: null } : null;
    const node = {
      querySelector(sel) {
        if (sel === '.card__img') return img;
        return null;
      }
    };
    return { data: element, render() { return node; } };
  }

  // подмена случается: src → TMDB URL
  const card = stubCard(el, true);
  assert.strictEqual(applyTmdbPoster(card, map, imageFn, POSTER_NOW), true);
  const imgNode = card.render(true).querySelector('.card__img');
  assert.strictEqual(imgNode.src, 'https://image.tmdb.org/t/p/w500/d.jpg');

  // NFR-1: битая TMDB-картинка → onerror ЕДИНОЧНО восстанавливает CDN-src (без петли)
  assert.strictEqual(typeof imgNode.onerror, 'function', 'onerror подменён (иначе ядро :63437 поставит img_broken.svg)');
  imgNode.onerror();
  assert.strictEqual(imgNode.src, el.poster, 'CDN восстановлен');
  imgNode.onerror();
  assert.strictEqual(imgNode.src, el.poster, 'повторный onerror — без изменений (guard)');

  // негатив → НЕ подменяем
  const cardNeg = stubCard(el, true);
  assert.strictEqual(applyTmdbPoster(cardNeg, { '444': { tmdb_id: null, neg: true, ts: POSTER_NOW } }, imageFn, POSTER_NOW), false);
  assert.strictEqual(cardNeg.render(true).querySelector('.card__img').src, el.poster);

  // нет .card__img в узле → false, без падения
  assert.strictEqual(applyTmdbPoster(stubCard(el, false), map, imageFn, POSTER_NOW), false);
  // target без render (голый data-объект) → false
  assert.strictEqual(applyTmdbPoster(el, map, imageFn, POSTER_NOW), false);
  // мусор → false
  assert.strictEqual(applyTmdbPoster(null, map, imageFn, POSTER_NOW), false);
});

/* ================= FR-22/D16: правый край сетки (триггер выезжающей панели) ================= */

test('isRightEdge: условие (b) — прокрутка у правого края, допуск 4px (гранулярность зафиксирована)', () => {
  const edge = { scrollLeft: 960, clientWidth: 960, scrollWidth: 1920 };   // sl+cw == sw
  // scroll у края → true (независимо от фокуса)
  assert.strictEqual(isRightEdge(false, 50, 3, edge), true);
  // пограничная гранулярность: sl+cw == sw-4 → true; sw-5 → false (фокус не последний)
  assert.strictEqual(isRightEdge(false, 50, 3, { scrollLeft: 956, clientWidth: 960, scrollWidth: 1920 }), true);
  assert.strictEqual(isRightEdge(false, 50, 3, { scrollLeft: 955, clientWidth: 960, scrollWidth: 1920 }), false);
  // scroll НЕ у края + фокус не последний → false
  assert.strictEqual(isRightEdge(false, 50, 3, { scrollLeft: 0, clientWidth: 960, scrollWidth: 1920 }), false);
});

test('isRightEdge: условие (a) — фокус на последней отрендеренной карточке', () => {
  // фокус последний + карточки есть + страница загружена → true (без горизонтального скролла)
  assert.strictEqual(isRightEdge(true, 50, 1, null), true);
  // фокус НЕ последний → false
  assert.strictEqual(isRightEdge(false, 50, 1, null), false);
  // фокус последний, но страниц не загружено (пустой список) → false (страж)
  assert.strictEqual(isRightEdge(true, 50, 0, null), false);
  // карточек нет → false даже с фокусом
  assert.strictEqual(isRightEdge(true, 0, 1, null), false);
  // «все страницы загружены + scroll у края + фокус последний» → true (комбинация кейса брифа)
  assert.strictEqual(isRightEdge(true, 50, 27, { scrollLeft: 960, clientWidth: 960, scrollWidth: 1920 }), true);
});

test('isRightEdge: мусор/null → без исключений, false', () => {
  assert.strictEqual(isRightEdge(null, null, null, null), false);
  assert.strictEqual(isRightEdge(undefined, undefined, undefined, undefined), false);
  assert.strictEqual(isRightEdge(true, 5, 1, undefined), true);       // метрики не важны для (a)
  assert.strictEqual(isRightEdge(true, 5, 1, {}), true);
  assert.strictEqual(isRightEdge('да', 'много', 'страниц', 'край'), false);  // не-числа → NaN → false
});

/* ================= FR-24/D17: фильтр типа «фильм/сериал» (чистое ядро) ================= */

test('TYPE_VALUES/TYPE_FILTERS: allowlist {all,movie,serial} — зеркало серверной валидации (contracts §1)', () => {
  assert.deepStrictEqual(TYPE_VALUES, ['all', 'movie', 'serial']);
  assert.deepStrictEqual(TYPE_FILTERS.map((f) => f.value), ['all', 'movie', 'serial']);
  assert.deepStrictEqual(TYPE_FILTERS.map((f) => f.title), ['Все', 'Фильмы', 'Сериалы']);
  assert.ok(TYPE_FILTERS.every((f) => typeof f.title === 'string' && f.title.length > 0));
});

test('kinoriumReadType: allowlist; прочее/пустое → all (дефолт)', () => {
  assert.strictEqual(kinoriumReadType({ type: 'movie' }), 'movie');
  assert.strictEqual(kinoriumReadType({ type: 'serial' }), 'serial');
  assert.strictEqual(kinoriumReadType({ type: 'all' }), 'all');
  assert.strictEqual(kinoriumReadType({}), 'all');
  assert.strictEqual(kinoriumReadType(null), 'all');
  assert.strictEqual(kinoriumReadType({ type: 'bogus' }), 'all');
  assert.strictEqual(kinoriumReadType({ type: 'MOVIE' }), 'all');   // регистр значит (как order)
});

test('typeShortLabel: метки типа для лейбла уровня 1', () => {
  assert.strictEqual(typeShortLabel('all'), 'все');
  assert.strictEqual(typeShortLabel('movie'), 'Фильмы');
  assert.strictEqual(typeShortLabel('serial'), 'Сериалы');
  assert.strictEqual(typeShortLabel(undefined), 'все');
});

test('buildListsPath: type≠all → &type=; all/невалидный/favorites → без параметра', () => {
  // FR-24: type шлётся ТОЛЬКО при значении из allowlist и ≠ all (дефолт сервера — прежнее поведение)
  assert.strictEqual(buildListsPath('future', 1, 50, null, 'date', 'movie'),
    'lists/future?page=1&perpage=50&order=date&type=movie');
  assert.strictEqual(buildListsPath('done', 2, 50, null, 'year', 'serial'),
    'lists/done?page=2&perpage=50&order=year&type=serial');
  // комбинация с годами (порядок параметров: годы → order → type)
  assert.strictEqual(buildListsPath('future', 1, 50, { min: 2020, max: 2029 }, 'date', 'movie'),
    'lists/future?page=1&perpage=50&years_min=2020&years_max=2029&order=date&type=movie');
  // all / отсутствие / невалидное значение → параметр НЕ шлётся
  assert.strictEqual(buildListsPath('future', 1, 50, null, 'date', 'all'),
    'lists/future?page=1&perpage=50&order=date');
  assert.strictEqual(buildListsPath('future', 1, 50), 'lists/future?page=1&perpage=50');
  assert.strictEqual(buildListsPath('future', 1, 50, null, 'date', 'bogus'),
    'lists/future?page=1&perpage=50&order=date');
  // favorites: type игнорируется (как годы/order — myCollection без фильтра типа)
  assert.strictEqual(buildListsPath('favorites', 1, 50, { min: 2020, max: 2029 }, 'year', 'movie'),
    'lists/favorites?page=1&perpage=50');
  // FR-27: favorites_serial — type игнорируется (как favorites)
  assert.strictEqual(buildListsPath('favorites_serial', 1, 50, { min: 2020, max: 2029 }, 'year', 'serial'),
    'lists/favorites_serial?page=1&perpage=50');
});

/* ================= FR-23/D17: двухуровневая панель + конец-сетки триггер (чистое ядро) ================= */

test('drawerFilterLabel/drawerOrderLabel: лейблы уровня 1 с текущим состоянием', () => {
  // дефолты
  assert.strictEqual(drawerFilterLabel({ years: null, order: 'date', type: 'all' }), 'Фильтрация: все годы · все');
  assert.strictEqual(drawerOrderLabel({ years: null, order: 'date', type: 'all' }), 'Сортировка: по дате');
  // состояние из брифа: «Фильтрация: 2020-е · Фильмы»
  assert.strictEqual(drawerFilterLabel({ years: { min: 2020, max: 2029 }, order: 'date', type: 'movie' }),
    'Фильтрация: 2020-е · Фильмы');
  // состояние с убранной из меню границей (запрос 28.12.2026: «Раньше» нет) → fallback «все годы»
  assert.strictEqual(drawerFilterLabel({ years: { min: null, max: 1969 }, order: 'date', type: 'serial' }),
    'Фильтрация: все годы · Сериалы');
  // «Старше 2000» — открытая нижняя граница: метка проходит как есть (запрос 28.12.2026)
  assert.strictEqual(drawerFilterLabel({ years: { min: null, max: 1999 }, order: 'date', type: 'all' }),
    'Фильтрация: Старше 2000 · все');
  // сортировка: год ↓ (новые первыми) / год ↑ (старые)
  assert.strictEqual(drawerOrderLabel({ order: 'year' }), 'Сортировка: год ↓');
  assert.strictEqual(drawerOrderLabel({ order: '-year' }), 'Сортировка: год ↑');
  // нестандартная комбинация лет (нет метки в меню) → «все годы»; мусор → дефолты
  assert.strictEqual(drawerFilterLabel({ years: { min: 1993, max: 1995 }, type: 'movie' }),
    'Фильтрация: все годы · Фильмы');
  assert.strictEqual(drawerFilterLabel(null), 'Фильтрация: все годы · все');
  assert.strictEqual(drawerOrderLabel(null), 'Сортировка: по дате');
  assert.strictEqual(drawerOrderLabel({ order: 'bogus' }), 'Сортировка: по дате');
});

test('buildDrawerModel: структура двух уровней (секции/опции/✓-состояния)', () => {
  // дефолтное состояние
  const m = buildDrawerModel({ years: null, order: 'date', type: 'all' });
  // уровень 1 — два пункта с лейблами состояния
  assert.strictEqual(m.level1.length, 2);
  assert.deepStrictEqual(m.level1.map((x) => x.kind), ['filter', 'order']);
  assert.strictEqual(m.level1[0].title, 'Фильтрация: все годы · все');
  assert.strictEqual(m.level1[1].title, 'Сортировка: по дате');
  // уровень 2 «Фильтрация»: секции «Годы» (5 — запрос 28.12.2026) + «Тип» (3)
  assert.strictEqual(m.filter.sections.length, 2);
  assert.strictEqual(m.filter.sections[0].title, 'Годы');
  assert.strictEqual(m.filter.sections[0].items.length, 5);
  assert.strictEqual(m.filter.sections[1].title, 'Тип');
  assert.strictEqual(m.filter.sections[1].items.length, 3);
  // ✓ на текущих: «Все годы» и «Все»
  assert.strictEqual(m.filter.sections[0].items[0].title, 'Все годы');
  assert.strictEqual(m.filter.sections[0].items[0].selected, true);
  assert.strictEqual(m.filter.sections[1].items[0].title, 'Все');
  assert.strictEqual(m.filter.sections[1].items[0].selected, true);
  assert.strictEqual(m.filter.sections[1].items[0].kind, 'type');
  // уровень 2 «Сортировка»: три опции, ✓ на «По дате»
  assert.strictEqual(m.order.sections.length, 1);
  assert.strictEqual(m.order.sections[0].title, 'Сортировка');
  assert.strictEqual(m.order.sections[0].items.length, 3);
  assert.strictEqual(m.order.sections[0].items[0].selected, true);
  assert.strictEqual(m.order.sections[0].items[0].kind, 'order');
  // checked — метки ✓-состояний
  assert.deepStrictEqual(m.checked, { years: 'Все годы', type: 'all', order: 'date' });

  // состояние из брифа: 2020-е + Фильмы + год ↓
  const m2 = buildDrawerModel({ years: { min: 2020, max: 2029 }, order: 'year', type: 'movie' });
  assert.strictEqual(m2.level1[0].title, 'Фильтрация: 2020-е · Фильмы');
  assert.strictEqual(m2.level1[1].title, 'Сортировка: год ↓');
  assert.deepStrictEqual(m2.checked, { years: '2020-е', type: 'movie', order: 'year' });
  const y2020 = m2.filter.sections[0].items.find((x) => x.title === '2020-е');
  assert.strictEqual(y2020.selected, true);
  assert.strictEqual(m2.filter.sections[0].items[0].selected, false, '«Все годы» больше не выбран');
  const tMovie = m2.filter.sections[1].items.find((x) => x.value === 'movie');
  assert.strictEqual(tMovie.selected, true);
  const oYear = m2.order.sections[0].items.find((x) => x.value === 'year');
  assert.strictEqual(oYear.selected, true);
  // ровно ОДИН ✓ в каждой секции (инвариант модели)
  for (const sec of m2.filter.sections) {
    assert.strictEqual(sec.items.filter((x) => x.selected).length, 1, 'секция «' + sec.title + '»: один ✓');
  }
  assert.strictEqual(m2.order.sections[0].items.filter((x) => x.selected).length, 1);
  // мусор/null → дефолтная модель, без исключений
  const m3 = buildDrawerModel(null);
  assert.deepStrictEqual(m3.checked, { years: 'Все годы', type: 'all', order: 'date' });
});

test('запрос 28.12.2026: секция «Годы» панели = ровно 5 опций (Все/2020-е/2010-е/2000-е/Старше 2000)', () => {
  // 1980-е/1970-е/1960-е/Раньше УБРАНЫ (скриншот); «1990-е» → открытая «Старше 2000»
  // («1990-е» скрывала более старые — запрос пользователя 28.12.2026)
  const m = buildDrawerModel({ years: null, order: 'date', type: 'all' });
  const years = m.filter.sections[0].items;
  assert.strictEqual(years.length, 5, 'ровно пять опций');
  assert.deepStrictEqual(years.map((x) => x.title),
    ['Все годы', '2020-е', '2010-е', '2000-е', 'Старше 2000'], 'порядок = порядок YEAR_FILTERS');
  assert.deepStrictEqual(years.map((x) => [x.min, x.max]),
    [[null, null], [2020, 2029], [2010, 2019], [2000, 2009], [null, 1999]]);
  assert.ok(years.every((x) => x.kind === 'years'));
  // ✓ открытой нижней границы: состояние {null,1999} → ✓ на «Старше 2000», НЕ на «Все годы»
  const mOld = buildDrawerModel({ years: { min: null, max: 1999 }, order: 'date', type: 'all' });
  assert.strictEqual(mOld.filter.sections[0].items[4].selected, true, '✓ на «Старше 2000»');
  assert.strictEqual(mOld.filter.sections[0].items[0].selected, false, '«Все годы» не выбран');
  assert.deepStrictEqual(mOld.checked, { years: 'Старше 2000', type: 'all', order: 'date' });
  // сортировка не задета
  assert.strictEqual(m.order.sections[0].items.length, 3);
});

test('appendMenuTile: псевдо-карточка «≡ Меню» — ТОЛЬКО на последней странице', () => {
  const results = [{ kinorium_id: 1, name: 'А' }, { kinorium_id: 2, name: 'Б' }];
  // последняя страница (page==total_pages) → псевдо-элемент в КОНЦЕ
  const last = appendMenuTile(3, 3, results);
  assert.strictEqual(last.length, 3);
  assert.deepStrictEqual(last[2], { kinorium_menu_tile: true, name: 'Меню' });
  assert.strictEqual(last[0], results[0], 'исходные элементы не изменены');
  // не последняя страница → без псевдо-элемента
  assert.strictEqual(appendMenuTile(1, 3, results).length, 2);
  assert.strictEqual(appendMenuTile(2, 3, results).length, 2);
  // page > total_pages (запредельная страница) → тоже добавляется (защита: не ломает вход)
  assert.strictEqual(appendMenuTile(4, 3, results).length, 3);
  // пустая страница → штатное empty-состояние ядра (NFR-8), псевдо-элемента НЕТ
  assert.strictEqual(appendMenuTile(1, 1, []).length, 0);
  // исходный массив НЕ мутируется (чистая функция)
  appendMenuTile(1, 1, results);
  assert.strictEqual(results.length, 2);
  // мусор → без исключений, результаты как есть
  assert.strictEqual(appendMenuTile(null, null, results).length, 2);
  assert.strictEqual(appendMenuTile('x', 'y', results).length, 2);
  assert.strictEqual(appendMenuTile(1, 1, null).length, 0);
});

test('live-баг 7: kinoriumDrawerScrollIntoView — прокрутка панели за фокусом (поле ±8)', () => {
  // ниже окна: el.offsetTop=1000, eh=50, vt=0, vh=500 → 1050 > 492 → scrollTop = 1000+50-500+8 = 558
  let doc = { scrollTop: 0, clientHeight: 500 };
  kinoriumDrawerScrollIntoView(doc, { offsetTop: 1000, offsetHeight: 50 });
  assert.strictEqual(doc.scrollTop, 558, 'ниже окна — подтянуть к низу с полем 8px');

  // выше окна: vt=500, el.offsetTop=100 → 100 < 508 → scrollTop = 100-8 = 92
  doc = { scrollTop: 500, clientHeight: 500 };
  kinoriumDrawerScrollIntoView(doc, { offsetTop: 100, offsetHeight: 50 });
  assert.strictEqual(doc.scrollTop, 92, 'выше окна — подтянуть к верху с полем 8px');

  // выше нуля — не уходим в минус (начальный фокус idx 0: et=0, vt=0 → scrollTop остаётся 0)
  doc = { scrollTop: 0, clientHeight: 500 };
  kinoriumDrawerScrollIntoView(doc, { offsetTop: 0, offsetHeight: 50 });
  assert.strictEqual(doc.scrollTop, 0, 'верхний край — без отрицательного scrollTop');

  // в пределах окна — НЕ скроллим (gt/lt с полем 8: [vt+8, vt+vh-8])
  doc = { scrollTop: 0, clientHeight: 500 };
  kinoriumDrawerScrollIntoView(doc, { offsetTop: 200, offsetHeight: 50 });
  assert.strictEqual(doc.scrollTop, 0, 'фокус виден — прокрутки НЕТ');

  // граница Сверху: et == vt+8 — ещё НЕ «<» → без прокрутки
  doc = { scrollTop: 100, clientHeight: 500 };
  kinoriumDrawerScrollIntoView(doc, { offsetTop: 108, offsetHeight: 50 });
  assert.strictEqual(doc.scrollTop, 100);
  // граница Сверху −1: et == vt+7 → прокрутка к et-8
  doc = { scrollTop: 100, clientHeight: 500 };
  kinoriumDrawerScrollIntoView(doc, { offsetTop: 107, offsetHeight: 50 });
  assert.strictEqual(doc.scrollTop, 99);
  // граница Снизу: et+eh == vt+vh-8 — ещё НЕ «>» → без прокрутки
  doc = { scrollTop: 0, clientHeight: 500 };
  kinoriumDrawerScrollIntoView(doc, { offsetTop: 442, offsetHeight: 50 });
  assert.strictEqual(doc.scrollTop, 0);
  // граница Снизу +1: et+eh == vt+vh-7 → прокрутка к et+eh-vh+8
  doc = { scrollTop: 0, clientHeight: 500 };
  kinoriumDrawerScrollIntoView(doc, { offsetTop: 443, offsetHeight: 50 });
  assert.strictEqual(doc.scrollTop, 1);

  // мусор/null — без исключений (best-effort, NFR-1)
  kinoriumDrawerScrollIntoView(null, { offsetTop: 0 });
  kinoriumDrawerScrollIntoView({ scrollTop: 0, clientHeight: 100 }, null);
  kinoriumDrawerScrollIntoView({}, {});   // offsetTop/offsetHeight/clientHeight — undefined → NaN-сравнения → no-op
});

/* ================= FR-28/D21: клиентский кэш страниц списков (createListCache) ================= */

/**
 * Мем-хранилище с управляемой квотой: persist бросает при failPersist (квота-повтор)
 * или всегда (failAll); store — копия (как настоящая сериализация Storage).
 */
function memListStore(opts) {
  opts = opts || {};
  const box = {
    data: opts.initial || null,
    persistCalls: 0,
    warns: [],
    now: opts.now || 1000000
  };
  const cache = createListCache({
    store: (name, def) => (box.data === null || box.data === undefined ? def : JSON.parse(JSON.stringify(box.data))),
    persist: (name, obj) => {
      box.persistCalls++;
      if (opts.failPersist && box.persistCalls <= opts.failPersist) throw new Error('QuotaExceededError (стад)');
      if (opts.failAll) throw new Error('QuotaExceededError (стад)');
      box.data = JSON.parse(JSON.stringify(obj));
    },
    now: () => box.now,
    warn: (msg) => box.warns.push(msg),
    ttl: opts.ttl,
    maxItems: opts.maxItems,
    maxBytes: opts.maxBytes
  });
  return { box, cache };
}

function mkItems(n, kidBase) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ movie_id: (kidBase || 100) + i, name: 'Фильм ' + i, year: 2020, is_serial: false });
  return out;
}

test('FR-28: listCacheKey/listCacheFilterKey — суффиксы КАК у серверного lists-кэша (§1.5)', () => {
  // фильтры: '<ymin>-<ymax>:<order>:<type>' + '<page>'; дефолты как на сервере (date/all, '--')
  assert.strictEqual(listCacheFilterKey({ years: { min: 2020, max: 2029 }, order: 'year', type: 'movie' }),
    '2020-2029:year:movie');
  // null/null годов → '---' (зеркало серверного yearsSuffix: '-' + '-' + '-', Controller Lists)
  assert.strictEqual(listCacheFilterKey({ years: null, order: 'date', type: 'all' }), '---:date:all');
  assert.strictEqual(listCacheFilterKey(null), '---:date:all');
  assert.strictEqual(listCacheFilterKey({ years: { min: 2020, max: null }, order: '-year', type: 'serial' }),
    '2020--:-year:serial');
  assert.strictEqual(listCacheKey('future', { years: { min: 2020, max: 2029 }, order: 'year', type: 'movie' }, 2),
    'future:2020-2029:year:movie:2');
  assert.strictEqual(listCacheKey('favorites', null, 1), 'favorites:---:date:all:1');
  // разные фильтры — разные ключи (не пересекаются)
  assert.notStrictEqual(listCacheKey('future', { order: 'year' }, 1), listCacheKey('future', { order: 'date' }, 1));
});

test('FR-28: listCacheTrimItem — whitelist полей экрана; без movie_id → null', () => {
  const fat = {
    movie_id: 42, name: 'Имя', name_orig: 'Orig', year: 2021, is_serial: true,
    poster_url: 'https://cdn/x.jpg', poster_path: '/x.jpg', rating: 9, status: 'done',
    genres: ['драма'], countries: ['Россия'], sequence: 3, cnt: 10, episode_of: 7   // экран НЕ читает
  };
  const trimmed = listCacheTrimItem(fat);
  assert.deepStrictEqual(trimmed, {
    movie_id: 42, name: 'Имя', name_orig: 'Orig', year: 2021, is_serial: true,
    poster_url: 'https://cdn/x.jpg', poster_path: '/x.jpg', rating: 9, status: 'done'
  });
  assert.strictEqual(Object.keys(trimmed).length, LIST_CACHE_ITEM_FIELDS.length, 'ровно whitelist-поля');
  // вход НЕ мутируется
  assert.ok(fat.genres && fat.sequence, 'исходный элемент не тронут');
  // без kid элемент бесполезен → null; мусор → null
  assert.strictEqual(listCacheTrimItem({ name: 'без kid' }), null);
  assert.strictEqual(listCacheTrimItem(null), null);
  assert.strictEqual(listCacheTrimItem('мусор'), null);
});

test('FR-28: get — fresh hit (+LRU-touch), stale miss, TTL-граница', () => {
  const { box, cache } = memListStore({ now: 1000 });
  const params = { years: null, order: 'date', type: 'all' };
  assert.strictEqual(cache.get('future', params, 1, 1000).hit, false, 'пустое хранилище — miss');

  assert.strictEqual(cache.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 2, items: mkItems(2) }), true);
  const hit = cache.get('future', params, 1, 1000 + LIST_CACHE_TTL);   // граница TTL — ещё свежий
  assert.strictEqual(hit.hit, true, 'now-ts == TTL → hit');
  assert.strictEqual(hit.entry.items.length, 2);

  const stale = cache.get('future', params, 1, 1000 + LIST_CACHE_TTL + 1);
  assert.strictEqual(stale.hit, false, 'просрочка → miss (кнопка «Обновить»/стale → сеть)');

  // другой фильтр/страница — другой ключ (miss)
  assert.strictEqual(cache.get('future', { years: { min: 2020, max: 2029 }, order: 'date', type: 'all' }, 1, 1000).hit, false);
  assert.strictEqual(cache.get('future', params, 2, 1000).hit, false, 'другая страница — miss');
  // другой список — miss
  assert.strictEqual(cache.get('done', params, 1, 1000).hit, false);
  assert.ok(box.persistCalls >= 2, 'persist вызывался (put + LRU-touch)');
});

test('FR-32: kinoriumListPlan — fresh/stale/none с границами TTL и STALE_TTL ±1 мс', () => {
  // T0 > STALE_TTL — чтобы «старые» ts оставались положительными (иначе ts ≤ 0 → 'none')
  const T0 = 2 * LIST_CACHE_STALE_TTL;
  // нет записи / битая → 'none' (загрузка + запрос, как прежде)
  assert.strictEqual(kinoriumListPlan(null, T0), 'none');
  assert.strictEqual(kinoriumListPlan('мусор', T0), 'none');
  assert.strictEqual(kinoriumListPlan({}, T0), 'none');            // битый (нет ts)
  assert.strictEqual(kinoriumListPlan({ ts: 0 }, T0), 'none');     // ts ≤ 0 — не доверяем
  assert.strictEqual(kinoriumListPlan({ ts: -5 }, T0), 'none');
  // fresh: now - ts ≤ TTL (10 мин); граница == TTL — ещё свежая
  assert.strictEqual(kinoriumListPlan({ ts: T0 - 5 * 60 * 1000 }, T0), 'fresh');
  assert.strictEqual(kinoriumListPlan({ ts: T0 - LIST_CACHE_TTL }, T0), 'fresh');
  // stale: TTL+1 мс .. STALE_TTL (24 ч); граница == STALE_TTL — ещё stale
  assert.strictEqual(kinoriumListPlan({ ts: T0 - LIST_CACHE_TTL - 1 }, T0), 'stale');
  assert.strictEqual(kinoriumListPlan({ ts: T0 - 30 * 60 * 1000 }, T0), 'stale');   // 30 мин
  assert.strictEqual(kinoriumListPlan({ ts: T0 - LIST_CACHE_STALE_TTL }, T0), 'stale');
  // none: старше 24 ч — запись не доверяем
  assert.strictEqual(kinoriumListPlan({ ts: T0 - LIST_CACHE_STALE_TTL - 1 }, T0), 'none');
  assert.strictEqual(kinoriumListPlan({ ts: T0 - 25 * 60 * 60 * 1000 }, T0), 'none');  // 25 ч
});

test('FR-32: getStale — запись любой давности в пределах 24 ч; get остаётся fresh-only', () => {
  const { box, cache } = memListStore({ now: 1000 });
  const params = { years: null, order: 'date', type: 'all' };
  assert.strictEqual(cache.getStale('future', params, 1, 1000).hit, false, 'пустое хранилище — miss');

  assert.strictEqual(cache.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 2, items: mkItems(2) }), true);

  // свежая — hit у обоих методов
  const tFresh = 1000 + LIST_CACHE_TTL;
  assert.strictEqual(cache.getStale('future', params, 1, tFresh).hit, true, 'fresh — hit');
  assert.strictEqual(cache.get('future', params, 1, tFresh).hit, true, 'get — тоже hit');

  // stale (TTL+1 мс .. 24 ч): get — MISS (fresh-only), getStale — HIT
  const tStale = 1000 + LIST_CACHE_TTL + 1;
  assert.strictEqual(cache.get('future', params, 1, tStale).hit, false, 'get — fresh-only (просрочка → miss)');
  const stale = cache.getStale('future', params, 1, tStale);
  assert.strictEqual(stale.hit, true, 'getStale — hit даже устаревшей');
  assert.strictEqual(stale.entry.items.length, 2, 'содержимое страницы на месте');

  // граница 24 ч: == STALE_TTL — hit; +1 мс — miss (план 'none' → сеть)
  assert.strictEqual(cache.getStale('future', params, 1, 1000 + LIST_CACHE_STALE_TTL).hit, true, '== 24 ч — hit');
  assert.strictEqual(cache.getStale('future', params, 1, 1000 + LIST_CACHE_STALE_TTL + 1).hit, false, '> 24 ч — miss');

  // другие ключи — miss; getStale делает LRU-touch (persist вызывался)
  assert.strictEqual(cache.getStale('future', params, 2, 1000).hit, false, 'другая страница — miss');
  assert.strictEqual(cache.getStale('done', params, 1, 1000).hit, false, 'другой список — miss');
  assert.ok(box.persistCalls >= 2, 'persist вызывался (put + touch)');
});

test('FR-28: put — LRU-вытеснение по items-лимиту (суммарно ≤ maxItems)', () => {
  // maxItems=3: кладём 2+2 → вытесняется старейшая (первая) запись целиком
  const { box, cache } = memListStore({ now: 1000, maxItems: 3 });
  const params = { years: null, order: 'date', type: 'all' };
  cache.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 2, items: mkItems(2, 100) });
  box.now = 2000;
  cache.put('future', params, 2, { list: 'future', page: 2, total_pages: 2, total: 4, items: mkItems(2, 200) });
  const data = box.data;
  const keys = Object.keys(data.entries);
  assert.strictEqual(keys.length, 1, 'старейшая запись вытеснена (items 2+2 > 3)');
  assert.ok(keys[0].indexOf(':2') >= 0 || data.entries[keys[0]].page === 2, 'выжила СВЕЖАЯ запись');
  assert.strictEqual(data.entries[keys[0]].items.length, 2);

  // LRU-touch: свежий get двигает `used` — вытесняется другой
  const { box: b2, cache: c2 } = memListStore({ now: 1000, maxItems: 3 });
  c2.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 2, items: mkItems(2, 100) });
  b2.now = 1500;
  c2.get('future', params, 1, 1500);                       // touch записи 1 → used=1500
  b2.now = 2000;
  c2.put('done', params, 1, { list: 'done', page: 1, total_pages: 1, total: 2, items: mkItems(2, 300) });
  b2.now = 2500;
  c2.put('favorites', params, 1, { list: 'favorites', page: 1, total_pages: 1, total: 2, items: mkItems(1, 400) });
  // после put favorites: items 2+2+1=5 > 3 → вытесняются старейшие по used: запись future (used=1500, touch)
  // затем done (used=2000)... остаётся ≤3 items
  let sum = 0;
  for (const k of Object.keys(b2.data.entries)) sum += b2.data.entries[k].items.length;
  assert.ok(sum <= 3, 'суммарно ≤ maxItems после вытеснения (sum=' + sum + ')');
});

test('FR-28: put — LRU-вытеснение по bytes-лимиту (JSON ≤ maxBytes)', () => {
  // bytes-лифт мал: одна страница не влезает → вытесняется ДО пустого хранилища (persist всё равно вызывается)
  const { box, cache } = memListStore({ now: 1000, maxBytes: 400 });
  const params = { years: null, order: 'date', type: 'all' };
  const ok1 = cache.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 50, items: mkItems(50, 100) });
  assert.strictEqual(ok1, true, 'persist успешно даже с пустым хранилищем');
  assert.ok(JSON.stringify(box.data).length <= 400 || Object.keys(box.data.entries).length === 0,
    'хранилище влезло в bytes-лимит (или пусто)');

  // две страницы по половине лимита: вторая вытесняет первую (LRU), если вместе > лимита
  const { box: b2, cache: c2 } = memListStore({ now: 1000, maxBytes: 900 });
  c2.put('future', params, 1, { list: 'future', page: 1, total_pages: 2, total: 50, items: mkItems(10, 100) });
  const sizeOne = JSON.stringify(b2.data).length;
  c2.put('future', params, 2, { list: 'future', page: 2, total_pages: 2, total: 50, items: mkItems(10, 200) });
  assert.ok(JSON.stringify(b2.data).length <= 900, 'JSON ≤ bytes-лимита после вытеснения');
  assert.ok(sizeOne > 0);
});

test('FR-28: evictByLists — удаляет записи указанных списков, чужие трогает', () => {
  const { box, cache } = memListStore({ now: 1000 });
  const params = { years: null, order: 'date', type: 'all' };
  cache.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 2, items: mkItems(2, 100) });
  cache.put('done', params, 1, { list: 'done', page: 1, total_pages: 1, total: 2, items: mkItems(2, 200) });
  cache.put('favorites', params, 1, { list: 'favorites', page: 1, total_pages: 1, total: 1, items: mkItems(1, 300) });
  assert.strictEqual(Object.keys(box.data.entries).length, 3);

  // успех статуса → ['future','done']; успех favorite → ['favorites','favorites_serial']
  assert.strictEqual(cache.evictByLists(['future', 'done']), true, 'удалены future+done');
  assert.deepStrictEqual(Object.keys(box.data.entries).map((k) => box.data.entries[k].list), ['favorites'],
    ' favorites остался');
  assert.strictEqual(cache.evictByLists(['favorites', 'favorites_serial']), true);
  assert.deepStrictEqual(Object.keys(box.data.entries), [], 'все записи удалены');
  assert.strictEqual(cache.evictByLists(['favorites']), false, 'нечего удалять → false');
  assert.strictEqual(cache.evictByLists(null), false);
});

test('FR-28: квота — persist бросает ПЕРВЫЙ вызов → лимиты вдвое, ПОВТОР успешен', () => {
  const { box, cache } = memListStore({ now: 1000, failPersist: 1 });
  const params = { years: null, order: 'date', type: 'all' };
  const ok = cache.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 2, items: mkItems(2, 100) });
  assert.strictEqual(ok, true, 'второй вызов (после урезания лимитов) успешен');
  assert.ok(box.persistCalls >= 2, 'persist вызывался ≥2 раз (отказ + повтор)');
  assert.strictEqual(cache.isDisabled(), false, 'кэш НЕ выключен (повтор удался)');
  assert.deepStrictEqual(box.warns, [], 'без warn');
  // данные на месте
  assert.strictEqual(cache.get('future', params, 1, 1000).hit, true);
});

test('FR-28: квота — второй отказ → кэш выключен на сессию + ОДИН warn', () => {
  const { box, cache } = memListStore({ now: 1000, failPersist: 2 });   // бросают вызовы 1 и 2
  const params = { years: null, order: 'date', type: 'all' };
  const ok = cache.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 2, items: mkItems(2, 100) });
  assert.strictEqual(ok, false, 'put вернул false после двух отказов');
  assert.strictEqual(cache.isDisabled(), true, 'кэш выключен на сессию');
  assert.deepStrictEqual(box.warns, ['[kinorium] list cache disabled'], 'РОВНО ОДИН warn');

  // выключен: put/get/evict — no-op, БЕЗ новых persist и БЕЗ новых warn
  const callsBefore = box.persistCalls;
  assert.strictEqual(cache.put('done', params, 1, { list: 'done', page: 1, total_pages: 1, total: 1, items: mkItems(1, 200) }), false);
  assert.strictEqual(cache.get('future', params, 1, 1000).hit, false);
  assert.strictEqual(cache.evictByLists(['future']), false);
  assert.strictEqual(box.persistCalls, callsBefore, 'persist больше не вызывается');
  assert.strictEqual(box.warns.length, 1, 'warn не дублируется');

  // failAll — выключение с первого put (два отказа подряд)
  const { box: b3, cache: c3 } = memListStore({ now: 1000, failAll: true });
  assert.strictEqual(c3.put('future', params, 1, { list: 'future', page: 1, total_pages: 1, total: 1, items: mkItems(1, 1) }), false);
  assert.strictEqual(c3.isDisabled(), true);
  assert.strictEqual(b3.warns.length, 1);
});

test('FR-28: лимиты по умолчанию — 300 items / 320 КБ / TTL 10 мин', () => {
  assert.strictEqual(LIST_CACHE_MAX_ITEMS, 300);
  assert.strictEqual(LIST_CACHE_MAX_BYTES, 320 * 1024);
  assert.strictEqual(LIST_CACHE_TTL, 10 * 60 * 1000);
  // whitelist — ровно поля экрана списка
  assert.deepStrictEqual(LIST_CACHE_ITEM_FIELDS,
    ['movie_id', 'name', 'name_orig', 'year', 'is_serial', 'poster_url', 'poster_path', 'rating', 'status']);
});

/* ================= FR-29/D22: база прокси — режим стороннего клиента ================= */

test('FR-29: kinoriumApiRoot — same-origin по умолчанию (настройка пуста/не строка)', () => {
  assert.strictEqual(KINORIUM_LOCAL_ROOT, '/kinorium');
  assert.strictEqual(kinoriumApiRoot(''), '/kinorium');
  assert.strictEqual(kinoriumApiRoot('   '), '/kinorium');       // пробелы = пусто
  assert.strictEqual(kinoriumApiRoot(undefined), '/kinorium');
  assert.strictEqual(kinoriumApiRoot(null), '/kinorium');
  assert.strictEqual(kinoriumApiRoot(42), '/kinorium');           // не строка = авто
  assert.strictEqual(kinoriumApiRoot({}), '/kinorium');
});

test('FR-29: kinoriumApiRoot — override из настройки приоритетнее авто', () => {
  // домен НЕ хардкодим (репозиторий публичный) — произвольный host из настройки
  assert.strictEqual(kinoriumApiRoot('https://proxy.example/kinorium'), 'https://proxy.example/kinorium');
  assert.strictEqual(kinoriumApiRoot('http://192.168.1.10:80/kinorium'), 'http://192.168.1.10:80/kinorium');
});

test('FR-29: kinoriumApiRoot — trim пробелов и завершающих «/»', () => {
  assert.strictEqual(kinoriumApiRoot('  https://proxy.example/kinorium  '), 'https://proxy.example/kinorium');
  assert.strictEqual(kinoriumApiRoot('https://proxy.example/kinorium/'), 'https://proxy.example/kinorium');
  assert.strictEqual(kinoriumApiRoot('https://proxy.example/kinorium///'), 'https://proxy.example/kinorium');
  // мусор настройки ('/', '///') → пусто после среза → авто same-origin (не пустая база)
  assert.strictEqual(kinoriumApiRoot('/'), '/kinorium');
  assert.strictEqual(kinoriumApiRoot('///'), '/kinorium');
});

/* ================= FR-34: сокращённые варианты настроек ================= */

test('FR-34: kinoriumSettingsVariant — точный состав и порядок authed/anon', () => {
  assert.deepStrictEqual(kinoriumSettingsVariant('authed'), [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger', 'kinorium_reset_cache',
    'kinorium_login_status', 'kinorium_logout_button', 'kinorium_proxy_base'
  ]);
  assert.deepStrictEqual(kinoriumSettingsVariant('anon'), [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger', 'kinorium_reset_cache',
    'kinorium_login_email', 'kinorium_login_password', 'kinorium_login_button',
    'kinorium_login_status', 'kinorium_proxy_base'
  ]);
});

test('FR-34: authed не содержит блок входа; logout есть только у authed', () => {
  const authed = kinoriumSettingsVariant('authed');
  const anon = kinoriumSettingsVariant('anon');
  ['kinorium_login_email', 'kinorium_login_password', 'kinorium_login_button', 'kinorium_login_title']
    .forEach((name) => assert.strictEqual(authed.indexOf(name) >= 0, false, 'authed не содержит ' + name));
  ['kinorium_login_email', 'kinorium_login_password', 'kinorium_login_button']
    .forEach((name) => assert.ok(anon.indexOf(name) >= 0, 'anon содержит ' + name));
  assert.strictEqual(anon.indexOf('kinorium_logout_button'), -1, 'anon не содержит logout');
  assert.strictEqual(authed.indexOf('kinorium_logout_button') >= 0, true, 'authed содержит logout');
  assert.strictEqual(kinoriumSettingsVariant('authed').indexOf('kinorium_login_title'), -1,
    'title-параметр удалён из обоих вариантов');
});
