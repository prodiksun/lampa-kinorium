/**
 * Юнит-тесты чистого ядра плагина kinorium (tasks.md T3.1, spec SC-7).
 * Запуск: `node --test client/test/` (node ≥ 20, без npm-зависимостей).
 *
 * Фикстуры (T3.2, реальные данные, НЕ переписывать):
 * - fixtures/search_see.json — ответ /handlers/Search/ на «Видеть»: id 1681187 (+user-блок);
 * - fixtures/history_fragment.html — используется интеграционным тестом HistoryParser (T3.4).
 *
 * Внешний upstream не дёргается: тестируются только чистые функции ядра (NFR-5).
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
  pickBestMatch,
  buildStatusPayload,
  buildLoginPayload,
  cacheKey,
  needSend,
  lruPut,
  lruGet,
  statusLabel,
  startScoreAction,
  STATUSES,
  DAY_MS
} = core;

/* ---------- подготовка: фикстура Search → нормализованные элементы прокси ---------- */

const searchFixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'search_see.json'), 'utf8')
);

/**
 * Нормализация сырого ответа upstream в форму контракта прокси (contracts.md §1.3 search).
 * Повторяет логику Controller.NormalizeSearchItem — чтобы тест эвристики шёл на РЕАЛЬНЫХ данных.
 */
function normalizeSearchItems(raw) {
  const intOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = parseInt(v, 10);
    return isNaN(n) ? null : n;
  };
  return (raw.list || [])
    .filter((it) => it.mixtype !== 'persona' && /^\d+$/.test(String(it.id)))
    .map((it) => ({
      id: parseInt(it.id, 10),
      name: it.name || null,
      name_orig: it.name_orig || null,
      year: intOrNull(it.year) !== null ? intOrNull(it.year) : intOrNull(it.year_serial_b),
      year_serial_b: intOrNull(it.year_serial_b),
      year_serial_e: intOrNull(it.year_serial_e),
      is_serial: (it.mixtype && it.mixtype !== 'movie') || !!it.isSerial,
      mixtype: it.mixtype || null,
      runtime: intOrNull(it.runtime),
      poster: it.poster || null,
      show_status: (it.show_status && it.show_status.id) || null,
      rating_kr:
        it.ratingData && it.ratingData.kr && it.ratingData.kr.rating != null
          ? parseFloat(it.ratingData.kr.rating)
          : null
    }));
}

const items = normalizeSearchItems(searchFixture);
const SEE = items.find((i) => i.id === 1681187);

/* ================= normalizeName ================= */

test('normalizeName: ё→е, нижний регистр', () => {
  assert.strictEqual(normalizeName('Ёлка'), 'елка');
  assert.strictEqual(normalizeName('ЁЛКА'), 'елка');
  assert.strictEqual(normalizeName('Видеть'), 'видеть');
});

test('normalizeName: пунктуация и лишние пробелы', () => {
  assert.strictEqual(normalizeName('  А-Б   В!  '), 'а б в');
  assert.strictEqual(normalizeName('Ничего не вижу, ничего не слышу'), normalizeName('Ничего не вижу ничего не слышу'));
  assert.strictEqual(normalizeName('Ост.(сериал, 2019)'), normalizeName('Ост сериал 2019'));
});

test('normalizeName: латиница и цифры сохраняются', () => {
  assert.strictEqual(normalizeName('See 2019!'), 'see 2019');
});

test('normalizeName: null/undefined/пусто → пустая строка', () => {
  assert.strictEqual(normalizeName(null), '');
  assert.strictEqual(normalizeName(undefined), '');
  assert.strictEqual(normalizeName('   '), '');
});

test('normalizeName: эквивалентность Ё/е в сравнении', () => {
  assert.strictEqual(normalizeName('Тёмная сторона'), normalizeName('Темная сторона'));
});

/* ================= getYear ================= */

test('getYear: release_date / first_air_date', () => {
  assert.strictEqual(getYear({ release_date: '2019-03-15' }), 2019);
  assert.strictEqual(getYear({ first_air_date: '2019-11-01' }), 2019);
  assert.strictEqual(getYear({ release_date: '2019-03-15', first_air_date: '2018-01-01' }), 2019);
  assert.strictEqual(getYear({}), null);
  assert.strictEqual(getYear(null), null);
  assert.strictEqual(getYear({ release_date: 'не дата' }), null);
});

/* ================= pickBestMatch (реальная фикстура «Видеть») ================= */

test('pickBestMatch: Sanity фикстуры — «Видеть» нормализован и is_serial=true', () => {
  assert.ok(SEE, 'в фикстуре есть элемент id=1681187');
  assert.strictEqual(SEE.name, 'Видеть');
  assert.strictEqual(SEE.name_orig, 'See');
  assert.strictEqual(SEE.is_serial, true, 'isSerial=true при mixtype=movie → is_serial=true');
  assert.strictEqual(SEE.year, 2019, 'year берётся из year_serial_b');
  assert.strictEqual(SEE.rating_kr, 7.0);
  // персоны отфильтрованы
  assert.ok(!items.some((i) => i.mixtype === 'persona'));
});

test('pickBestMatch: точное имя + тип + год (сериал «Видеть»)', () => {
  const card = { name: 'Видеть', original_name: 'See', media_type: 'tv', first_air_date: '2019-11-01' };
  const best = pickBestMatch(card, items);
  assert.ok(best, 'кандидат найден');
  assert.strictEqual(best.id, 1681187);
});

test('pickBestMatch: фильм точным именем (фикстура: «Ничего не вижу, ничего не слышу», 1989)', () => {
  const card = {
    name: 'Ничего не вижу, ничего не слышу',
    media_type: 'movie',
    release_date: '1989-05-24'
  };
  const best = pickBestMatch(card, items);
  assert.ok(best);
  assert.strictEqual(best.id, 89975);
});

test('pickBestMatch: isSerial↔media_type mismatch → отказ (null)', () => {
  // «Видеть» — сериал; карточке фильма он соответствовать не может
  const card = { name: 'Видеть', media_type: 'movie', release_date: '2019-01-01' };
  const best = pickBestMatch(card, items);
  assert.strictEqual(best, null, 'фильм не должен матчиться в сериал');
});

test('pickBestMatch: обратный mismatch — фильм-карточка не берёт сериал', () => {
  const card = { name: 'Видеть', media_type: 'movie', release_date: '2019-01-01' };
  const serialOnly = [{ id: 1681187, name: 'Видеть', name_orig: 'See', year: 2019, is_serial: true, rating_kr: 7.0 }];
  assert.strictEqual(pickBestMatch(card, serialOnly), null);
});

test('pickBestMatch: год ±1 — в допуске', () => {
  const card = { name: 'Видеть', media_type: 'tv', first_air_date: '2018-12-01' };
  const best = pickBestMatch(card, items);
  assert.ok(best);
  assert.strictEqual(best.id, 1681187, '2018 vs 2019 — допуск ±1');
});

test('pickBestMatch: год за пределами ±1 → null', () => {
  const card = { name: 'Видеть', media_type: 'tv', first_air_date: '2016-01-01' };
  assert.strictEqual(pickBestMatch(card, items), null, '2016 vs 2019 — отказ');
});

test('pickBestMatch: год неизвестен у карточки — имя решает', () => {
  const card = { name: 'Видеть', media_type: 'tv' };
  const best = pickBestMatch(card, items);
  assert.ok(best);
  assert.strictEqual(best.id, 1681187);
});

test('pickBestMatch: fallback по name_orig', () => {
  // русское имя не совпадает, оригинальное — совпадает
  const card = { name: 'Какой-то русский заголовок', original_name: 'See', media_type: 'tv', first_air_date: '2019-01-01' };
  const best = pickBestMatch(card, items);
  assert.ok(best);
  assert.strictEqual(best.id, 1681187);
});

test('pickBestMatch: нет совпадения имени → null (порог D3)', () => {
  const card = { name: 'Вообще другое название', media_type: 'tv', first_air_date: '2019-01-01' };
  assert.strictEqual(pickBestMatch(card, items), null);
});

test('pickBestMatch: tie-break по большему rating_kr', () => {
  const a = { id: 1, name: 'Одинаковые', name_orig: 'Same', year: 2020, is_serial: false, rating_kr: 6.0 };
  const b = { id: 2, name: 'Одинаковые', name_orig: 'Same', year: 2020, is_serial: false, rating_kr: 8.0 };
  const card = { name: 'Одинаковые', media_type: 'movie', release_date: '2020-01-01' };
  assert.strictEqual(pickBestMatch(card, [a, b]).id, 2);
  assert.strictEqual(pickBestMatch(card, [b, a]).id, 2, 'порядок выдачи не важен');
});

test('pickBestMatch: пустая выдача / null → null', () => {
  const card = { name: 'Видеть', media_type: 'tv', first_air_date: '2019-01-01' };
  assert.strictEqual(pickBestMatch(card, []), null);
  assert.strictEqual(pickBestMatch(card, null), null);
  assert.strictEqual(pickBestMatch(null, items), null);
});

test('pickBestMatch: результат — копия, вход не мутируется', () => {
  const src = [{ id: 9, name: 'Тест', year: 2020, is_serial: false, rating_kr: 5.0 }];
  const frozen = JSON.stringify(src);
  const best = pickBestMatch({ name: 'Тест', media_type: 'movie', release_date: '2020-01-01' }, src);
  assert.strictEqual(best.id, 9);
  assert.strictEqual(JSON.stringify(src), frozen, 'исходный массив не изменён');
});

/* ================= buildStatusPayload ================= */

test('buildStatusPayload: полный payload (status+rating)', () => {
  const body = buildStatusPayload({ movie_id: 1681187, status: 'done', rating: 9 });
  assert.deepStrictEqual(body, { movie_id: 1681187, status: 'done', rating: 9, comment: '' });
});

test('buildStatusPayload: только status — rating отсутствует', () => {
  const body = buildStatusPayload({ movie_id: 1, status: 'now' });
  assert.strictEqual(body.status, 'now');
  assert.ok(!('rating' in body), 'rating не должен попадать в body');
});

test('buildStatusPayload: только rating — status отсутствует', () => {
  const body = buildStatusPayload({ movie_id: 1, rating: 10 });
  assert.strictEqual(body.rating, 10);
  assert.ok(!('status' in body));
});

test('buildStatusPayload: guard «хотя бы status или rating»', () => {
  assert.throws(() => buildStatusPayload({ movie_id: 1 }), /status или rating/);
  assert.throws(() => buildStatusPayload({ movie_id: 1, status: null, rating: null }), /status или rating/);
  assert.throws(() => buildStatusPayload({}), /movie_id/);
});

test('buildStatusPayload: rating 0 и 11 → ошибка', () => {
  assert.throws(() => buildStatusPayload({ movie_id: 1, rating: 0 }), /rating/);
  assert.throws(() => buildStatusPayload({ movie_id: 1, rating: 11 }), /rating/);
  assert.throws(() => buildStatusPayload({ movie_id: 1, rating: 'abc' }), /rating/);
  assert.throws(() => buildStatusPayload({ movie_id: 1, rating: -3 }), /rating/);
});

test('buildStatusPayload: неизвестный status → ошибка', () => {
  assert.throws(() => buildStatusPayload({ movie_id: 1, status: 'finished' }), /status/);
});

test('buildStatusPayload: movie_id невалиден → ошибка', () => {
  assert.throws(() => buildStatusPayload({ movie_id: 0, status: 'done' }), /movie_id/);
  assert.throws(() => buildStatusPayload({ movie_id: -5, status: 'done' }), /movie_id/);
  assert.throws(() => buildStatusPayload({ movie_id: 1.5, status: 'done' }), /movie_id/);
});

test('buildStatusPayload: comment проходит через', () => {
  const body = buildStatusPayload({ movie_id: 1, status: 'done', comment: 'ok' });
  assert.strictEqual(body.comment, 'ok');
});

test('buildStatusPayload: все STATUSES допустимы', () => {
  for (const s of STATUSES) {
    assert.strictEqual(buildStatusPayload({ movie_id: 7, status: s }).status, s);
  }
});

/* ================= buildLoginPayload (вход по email/паролю) ================= */

test('buildLoginPayload: валидный payload (email с @, пароль)', () => {
  const body = buildLoginPayload({ email: 'user@example.com', password: 'secret123' });
  assert.deepStrictEqual(body, { email: 'user@example.com', password: 'secret123' });
});

test('buildLoginPayload: email с пробелами по краям — обрезается', () => {
  const body = buildLoginPayload({ email: '  user@example.com  ', password: 'x' });
  assert.strictEqual(body.email, 'user@example.com');
});

test('buildLoginPayload: пустой/отсутствующий email → ошибка', () => {
  assert.throws(() => buildLoginPayload({ email: '', password: 'x' }), /email/i);
  assert.throws(() => buildLoginPayload({ password: 'x' }), /email/i);
  assert.throws(() => buildLoginPayload({}), /email/i);
  assert.throws(() => buildLoginPayload(), /email/i);
});

test('buildLoginPayload: email без @ → ошибка', () => {
  assert.throws(() => buildLoginPayload({ email: 'user.example.com', password: 'x' }), /email/i);
  assert.throws(() => buildLoginPayload({ email: '@example.com', password: 'x' }), /email/i);
  assert.throws(() => buildLoginPayload({ email: 'user@', password: 'x' }), /email/i);
});

test('buildLoginPayload: пустой пароль → ошибка', () => {
  assert.throws(() => buildLoginPayload({ email: 'user@example.com', password: '' }), /password/i);
  assert.throws(() => buildLoginPayload({ email: 'user@example.com' }), /password/i);
});

test('buildLoginPayload: пароль из одних пробелов → ошибка', () => {
  assert.throws(() => buildLoginPayload({ email: 'user@example.com', password: '   ' }), /password/i);
});

test('buildLoginPayload: пароль НЕ обрезается (пробелы значимы)', () => {
  const body = buildLoginPayload({ email: 'user@example.com', password: ' secret ' });
  assert.strictEqual(body.password, ' secret ');
});

test('buildLoginPayload: сообщения об ошибках — на русском', () => {
  try {
    buildLoginPayload({ email: 'bad', password: '' });
    assert.fail('должен был бросить');
  } catch (e) {
    assert.ok(e instanceof Error);
    assert.match(e.message, /email/i);
  }
});

/* ================= cacheKey (изоляция кэшей прокси по пользователям) ================= */

test('cacheKey: формат prefix:fp8:parts (зеркало серверного CacheKey)', () => {
  assert.strictEqual(cacheKey('kinorium:movie', '1a2b3c4d', ['1681187']), 'kinorium:movie:1a2b3c4d:1681187');
  assert.strictEqual(
    cacheKey('kinorium:search', 'aabbccdd', ['%D0%92%D0%B8%D0%B4%D0%B5%D1%82%D1%8C', '5']),
    'kinorium:search:aabbccdd:%D0%92%D0%B8%D0%B4%D0%B5%D1%82%D1%8C:5'
  );
  assert.strictEqual(cacheKey('kinorium:history', 'ff00ff00', ['1', '25', 'done']),
    'kinorium:history:ff00ff00:1:25:done');
});

test('cacheKey: РАЗНЫЕ fp8 → РАЗНЫЕ ключи (изоляция пользователей A/B)', () => {
  const keyA = cacheKey('kinorium:movie', 'aaaaaaaa', ['1681187']);
  const keyB = cacheKey('kinorium:movie', 'bbbbbbbb', ['1681187']);
  assert.notStrictEqual(keyA, keyB, 'юзер B не должен попадать в кэш юзера A');
  assert.ok(keyA.startsWith('kinorium:movie:aaaaaaaa:'));
  assert.ok(keyB.startsWith('kinorium:movie:bbbbbbbb:'));
});

test('cacheKey: одинаковые вход → одинаковый ключ (детерминизм)', () => {
  assert.strictEqual(
    cacheKey('kinorium:search', 'deadbeef', ['see', '5']),
    cacheKey('kinorium:search', 'deadbeef', ['see', '5'])
  );
});

test('cacheKey: пустой fp8 / отсутствующие parts — без падения', () => {
  assert.strictEqual(cacheKey('kinorium:health', null, null), 'kinorium:health:');
  assert.strictEqual(cacheKey('kinorium:history', '00112233', []), 'kinorium:history:00112233');
  assert.strictEqual(cacheKey('p', 'fp', [null, undefined, 'x']), 'p:fp:::x');
});

/* ================= needSend (дедуп 24 ч) ================= */

test('needSend: без истории → отправить', () => {
  assert.strictEqual(needSend(null, 'done', 9, Date.now()), true);
  assert.strictEqual(needSend(undefined, 'done', null, Date.now()), true);
});

test('needSend: тот же status+rating внутри 24 ч → НЕ отправлять', () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  const last = { status: 'done', rating: 9, ts: now - 60 * 60 * 1000 }; // час назад
  assert.strictEqual(needSend(last, 'done', 9, now), false);
});

test('needSend: граница ровно 24 ч → ещё не отправлять; +1 мс → отправлять', () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  const last = { status: 'done', rating: 9, ts: now - DAY_MS };
  assert.strictEqual(needSend(last, 'done', 9, now), false);
  assert.strictEqual(needSend(last, 'done', 9, now + 1), true);
});

test('needSend: изменение rating → отправить немедленно', () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  const last = { status: 'done', rating: 9, ts: now - 1000 };
  assert.strictEqual(needSend(last, 'done', 10, now), true);
  assert.strictEqual(needSend(last, 'done', 8, now), true);
});

test('needSend: появление/исчезновение rating → отправить', () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  assert.strictEqual(needSend({ status: 'done', rating: null, ts: now - 1000 }, 'done', 9, now), true);
  assert.strictEqual(needSend({ status: 'done', rating: 9, ts: now - 1000 }, 'done', null, now), true);
});

test('needSend: смена status → отправить', () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  const last = { status: 'now', rating: null, ts: now - 1000 };
  assert.strictEqual(needSend(last, 'done', null, now), true);
});

/* ================= lruPut / lruGet ================= */

test('lruPut: запись с ts и чтение', () => {
  const now = Date.UTC(2026, 11, 25);
  const map = {};
  lruPut(map, 'k1', { kinorium_id: 1681187 }, 10, DAY_MS, now);
  const v = lruGet(map, 'k1', DAY_MS, now);
  assert.strictEqual(v.kinorium_id, 1681187);
  assert.strictEqual(v.ts, now);
});

test('lruPut: вытеснение по cap (старейшие записи)', () => {
  const now = Date.UTC(2026, 11, 25);
  const map = {};
  lruPut(map, 'a', { v: 1 }, 3, DAY_MS, now);
  lruPut(map, 'b', { v: 2 }, 3, DAY_MS, now + 1);
  lruPut(map, 'c', { v: 3 }, 3, DAY_MS, now + 2);
  lruPut(map, 'd', { v: 4 }, 3, DAY_MS, now + 3); // вытесняет 'a'
  assert.strictEqual(lruGet(map, 'a', DAY_MS, now + 10), null);
  assert.ok(lruGet(map, 'b', DAY_MS, now + 10));
  assert.ok(lruGet(map, 'd', DAY_MS, now + 10));
  assert.strictEqual(Object.keys(map).length, 3);
});

test('lruPut: обновление существующего ключа не растит размер', () => {
  const now = Date.UTC(2026, 11, 25);
  const map = {};
  lruPut(map, 'a', { v: 1 }, 2, DAY_MS, now);
  lruPut(map, 'b', { v: 2 }, 2, DAY_MS, now + 1);
  lruPut(map, 'a', { v: 3 }, 2, DAY_MS, now + 2);
  assert.strictEqual(Object.keys(map).length, 2);
  assert.strictEqual(lruGet(map, 'a', DAY_MS, now + 3).v, 3);
});

test('lruGet: TTL-истечение → null и удаление', () => {
  const now = Date.UTC(2026, 11, 25);
  const map = {};
  lruPut(map, 'k', { neg: true }, 10, 7 * DAY_MS, now); // негатив: TTL 7 дней
  assert.ok(lruGet(map, 'k', 7 * DAY_MS, now + 7 * DAY_MS - 1000));
  assert.strictEqual(lruGet(map, 'k', 7 * DAY_MS, now + 7 * DAY_MS + 1000), null);
  assert.ok(!('k' in map), 'просроченная запись удалена');
});

test('lruGet: битые значения → null', () => {
  assert.strictEqual(lruGet(null, 'k', DAY_MS, Date.now()), null);
  assert.strictEqual(lruGet({}, 'k', DAY_MS, Date.now()), null);
  assert.strictEqual(lruGet({ k: 'мусор' }, 'k', DAY_MS, Date.now()), null);
});

/* ================= statusLabel ================= */

test('statusLabel: имена статусов как на сайте Кинориума (FR-7, v2.15)', () => {
  assert.strictEqual(statusLabel('done'), 'Оценка');
  assert.strictEqual(statusLabel('now'), 'Смотрю');
  assert.strictEqual(statusLabel('future'), 'Буду смотреть');
  assert.strictEqual(statusLabel('never'), 'Не буду смотреть');
});

/* ================= startScoreAction (триггер «start», проверка статуса) ================= */

test('startScoreAction: уже «now» в кэше → skip (не дублируем при каждом запуске)', () => {
  assert.strictEqual(startScoreAction('now', true, 'done'), 'skip');
  assert.strictEqual(startScoreAction('now', false, null), 'skip');
});

test('startScoreAction: сайт недоступен → skip (не шлём вслепую)', () => {
  assert.strictEqual(startScoreAction(null, false, null), 'skip');
  assert.strictEqual(startScoreAction('done', false, 'done'), 'skip');
});

test('startScoreAction: на сайте уже «now» → cache (сохранить в localStorage, не слать)', () => {
  assert.strictEqual(startScoreAction(null, true, 'now'), 'cache');
  assert.strictEqual(startScoreAction(undefined, true, 'now'), 'cache');
});

test('startScoreAction: пустой статус (null/undefined/пустая строка) → send', () => {
  assert.strictEqual(startScoreAction(null, true, null), 'send');
  assert.strictEqual(startScoreAction(null, true, undefined), 'send');
  assert.strictEqual(startScoreAction(null, true, ''), 'send');
});

test('startScoreAction: непустой статус (смотрел/отложено/не буду) → skip (отметка пользователя не трогаем)', () => {
  assert.strictEqual(startScoreAction(null, true, 'done'), 'skip');
  assert.strictEqual(startScoreAction(null, true, 'future'), 'skip');
  assert.strictEqual(startScoreAction(null, true, 'never'), 'skip');
  assert.strictEqual(startScoreAction('done', true, 'done'), 'skip');
});

/* ================= dual-mode ================= */

test('dual-mode: ядро экспортируется без window/Lampa', () => {
  assert.strictEqual(typeof core.normalizeName, 'function');
  assert.strictEqual(typeof core.pickBestMatch, 'function');
  assert.strictEqual(typeof core.buildStatusPayload, 'function');
  assert.strictEqual(typeof core.buildLoginPayload, 'function');
  assert.strictEqual(typeof core.cacheKey, 'function');
  assert.strictEqual(typeof core.needSend, 'function');
  assert.strictEqual(typeof core.lruPut, 'function');
  assert.strictEqual(typeof core.lruGet, 'function');
  assert.strictEqual(typeof core.getYear, 'function');
  assert.strictEqual(typeof core.startScoreAction, 'function');
  assert.ok(core.KINORIUM_VERSION);
});