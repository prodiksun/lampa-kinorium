/*!
 * Kinorium — интеграция Кинориума в Lampa: рейтинги + скоринг истории просмотра.
 * Версия 1.0.0 · проект lampa-kinorium · UI и комментарии — на русском (NFR-6).
 *
 * Архитектура (docs/specs/plan.md; stateless-переработка 25.12.2026): браузер →
 * same-origin прокси /kinorium/* (модуль Lampac `kinorium`) → внутренние handlers
 * ru.kinorium.com. Мультипользовательский режим: сервер НЕ хранит авторизацию —
 * каждое устройство входит само (POST /kinorium/login → cookie-значение возвращается
 * клиенту), хранит её в Lampa.Storage('kinorium_auth') и несёт в заголовке
 * X-Kinorium-Auth каждого запроса; без заголовка прокси отвечает 401 auth_required
 * (тихий режим: рейтинг/бейдж/кнопка скрыты, без Noty). Кэши прокси изолированы
 * по fp8 = SHA256(cookie)[0:8] устройства (cacheKey ниже, contracts §1.4).
 *
 * Dual-mode (tasks.md T2): чистые функции ядра определяются до обращения к window/Lampa;
 * при require() в node моду.exports = чистое ядро (для `node --test client/test/`),
 * в браузере выполняется IIFE с guard'ом window.__kinorium.
 *
 * === Разведка Lampa 3.4.7 (app.min.js), подтверждения по grep ===
 *
 * 1) Событие «просмотрено» (триггер viewed УДАЛЁН в v2.24; разведка сохранена как историческая):
 *    - в ядре НЕТ глобального события 'viewed': `this.listener.send('viewed', {display})`
 *      встречается только у компонента Notice (локальный listener), глобально не рассылается;
 *    - отметки 'look'/'viewed'/'scheduled'/'continued'/'thrown' — категории Favorite:
 *      `var marks = ['look','viewed','scheduled','continued','thrown']`, ставятся через
 *      `Favorite.toggle(where, card)` (меню карточки, `onCheck/onSelect → Favorite.toggle(a.where, data)`);
 *    - при установке/снятии отметки ядро шлёт ГЛОБАЛЬНОЕ событие:
 *      `Lampa.Listener.send('state:changed', {target:'favorite', reason:'update',
 *       method: !find ? 'add' : 'added', type: where, card: card})`  (снятие — method:'remove');
 *    - поэтому надёжный сигнал «пользователь пометил просмотрено» =
 *      `Lampa.Listener.follow('state:changed', e => e.target=='favorite' && e.type=='viewed' && e.method!='remove')`;
 *    - ВАЖНО (открытый вопрос в отчёт): автоматического «досмотрено» в ядре нет —
 *      `Favorite.add('history', movie, 100)` вызывается при СТАРТЕ воспроизведения
 *      (добавление в историю просмотров), а не по завершении; события 'ended' у
 *      PlayerVideo глобально не эмитятся (только внутренний `listener.send('ended')`).
 *      Триггер 'start' (опциональный в настройках, v2.14): основной хук — нажатие
 *      кнопки «Смотреть» (.button--play full-карточки, hookPlayButton): статус
 *      «смотрю» ставится в момент нажатия, ДО выбора источника (торренты/онлайн).
 *      `Lampa.Player.listener.follow('start', data => …)` оставлен fallback-ом
 *      (событие не срабатывает во всех сборках Lampa) — ядро само так делает:
 *      `Player.listener.follow('start', function (data) { … data.card … })`,
 *      `listener$7.send('start', data)` (data: url, playlist, card?, continue_play, …).
 *
 * 2) DOM full-карточки (шаблон `full-start-new` в app.min.js):
 *      .full-start-new__right
 *        .full-start-new__head / __title / __tagline
 *        .full-start-new__rate-line
 *          .full-start__rate.rate--tmdb > div{rating} + .source--name
 *          .full-start__rate.rate--imdb.hide / .rate--kp.hide / .full-start__pg / .full-start__status
 *        .full-start-new__details / __reactions / __buttons
 *    Рейтинг Кинориума вставляется в `.full-start-new__rate-line` блоком
 *    `.full-start__rate.rate--kr` (та же вёрстка, что у TMDB/IMDB/KP), user-бейдж —
 *    отдельным div.after rate-line. Образец вставки — plugins/logo.js:
 *      `Lampa.Listener.follow('full', e => { if (e.type=='complite') { var data=e.data.movie;
 *       e.object.activity.render().find('.full-start-new__title')… } })`.
 *
 * 3) Меню full-карточки: компонент Options (`.button--options`) при открытии шлёт
 *      `Lampa.Listener.send('full', {link, type:'options', props, options: options})`,
 *    затем `Select.show({title:'more', items: options, …})`; Select вызывает
 *    `element.onSelect(element, item)` у пунктов. Поэтому пункты «Kinorium: …» добавляются
 *    пушем в `e.options` на событие type=='options' (механизм штатный, DOM не ломает).
 *
 * 4) Настройки: `Lampa.SettingsApi.addComponent({component,name,…})` + `addParam({component,
 *    param:{name,type,values,default}, field:{name,description}})`; типы: trigger (toggle,
 *    хранит ключи values строками 'true'/'false'), select, input, button. Клик по button-параметру:
 *    `Params.listener.send('button', {name})` — listener экспортируется как `Lampa.Params.listener`
 *    (W1; фолбэк — `Lampa.Settings.listener`, оба проверяются в коде).
 *    `Lampa.Storage.get` сам парсит 'true'/'false' → boolean и JSON-строки → объект.
 *    `onRender(item)` (top-level в addParam, НЕ в param) вызывается при рендере параметра
 *    (item — jQuery-элемент) — используется для статуса входа (async-рендер по ответу health).
 *    ВАЖНО: у input/select `values` ОБЯЗАТЕЛЕН (Params.select кладёт values[name]=undefined
 *    иначе → падение update$3); для input всегда `values: {}`.
 *
 * 5) Ряд кнопок full-карточки (шаблон full-start-new, app.min.js):
 *      .full-start-new__buttons > .full-start__button.selector
 *      (button--play «Смотреть» / --book «Закладка» / --reaction / --subscribe.hide /
 *       --options «...» — последняя, svg #sprite-dots).
 *    Ядро биндит hover:enter на .selector через jQuery `.on('hover:enter')`; клик мышью
 *    конвертируется ядром в hover:enter. Кнопка оценки Kinorium вставляется ПЕРЕД
 *    .button--options (крайняя справа); клик → manualRate(card), карточка — из e.data.movie
 *    complite-события (Activity.active().movie на full-карточке НЕ заполнен — фикс 3bc2655).
 */
(function (window) {
  'use strict';

  /* ================= ЧИСТОЕ ЯДРО (без IO; тестируется node --test) ================= */

  var KINORIUM_VERSION = '1.0.0';
  var STATUSES = ['now', 'done', 'future', 'never'];
  var DAY_MS = 24 * 60 * 60 * 1000;

  // TTL/лимиты кэшей (data-model.md §3.1–3.3)
  var TTL_MAP = 30 * DAY_MS;      // kinorium_id_map: 30 дней
  var TTL_NEG = 7 * DAY_MS;       // негативный результат: 7 дней
  var TTL_MOVIE = DAY_MS;         // kinorium_movie_cache: 24 ч
  var TTL_SENT = DAY_MS;          // kinorium_last_sent (дедуп): 24 ч
  var CAP_MAP = 200;
  var CAP_MOVIE = 50;
  var CAP_SENT = 100;
  var TTL_STATUS = DAY_MS;       // kinorium_status_cache (статус «смотрю»): 24 ч
  var CAP_STATUS = 50;

  /**
   * Нормализация названия для сравнения: lowercase, ё→е, пунктуация/лишние пробелы убираются.
   * «Ёлка — к елке!» и «ёлка, к ёлке» → «елка к елке».
   */
  function normalizeName(s) {
    if (s === null || s === undefined) return '';
    s = String(s).toLowerCase().replace(/ё/g, 'е');
    try {
      s = s.replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
    } catch (e) {
      // fallback для старых движков без \p{L}
      s = s.replace(/[^a-zа-я0-9]+/gi, ' ').replace(/\s+/g, ' ').trim();
    }
    return s;
  }

  /** Год карточки Lampa: release_date (фильм) или first_air_date (сериал) → int|null. */
  function getYear(card) {
    if (!card) return null;
    var s = card.release_date || card.first_air_date || null;
    if (!s) return null;
    var m = String(s).match(/^(\d{4})/);
    return m ? parseInt(m[1], 10) : null;
  }

  function toNumber(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  /**
   * Эвристика выбора лучшего кандидата из результатов /kinorium/search (plan D3):
   *  1) точное совпадение нормализованного имени (name или name_orig);
   *  2) жёсткий фильтр типа: media_type tv ↔ is_serial, movie ↔ не-сериал (mismatch → отказ);
   *  3) год: точное > ±1 (для сериалов — year/year_serial_b); дальше ±1 — отказ;
   *  4) tie-break: больший rating_kr, затем меньший id.
   * Порог: без совпадения имени (п.1/4 по name_orig) — «не найдено» (null),
   * чтобы не показывать чужой рейтинг.
   * Принимает нормализованные элементы прокси: {id,name,name_orig,year,year_serial_b,
   * is_serial,rating_kr}; поля isSerial/year «строками» тоже терпит (сырой upstream).
   */
  function pickBestMatch(card, items) {
    if (!card || !items || !items.length) return null;

    var cardName = normalizeName(card.name || card.title || '');
    var cardOrig = normalizeName(card.original_name || card.original_title || '');
    var cardYear = getYear(card);
    var hasType = card.media_type === 'tv' || card.media_type === 'movie';
    var cardSerial = card.media_type === 'tv';

    var best = null;
    var bestScore = -1;
    var bestKr = null;

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || it.id === null || it.id === undefined) continue;

      var isSerial = it.is_serial !== undefined && it.is_serial !== null
        ? !!it.is_serial
        : (it.isSerial !== undefined ? !!it.isSerial : null);

      // правило 2: тип — жёсткий фильтр (только если тип кандидата известен)
      if (hasType && isSerial !== null && cardSerial !== isSerial) continue;

      // правило 3: год ±1 (для сериалов effective year = year ?? year_serial_b)
      var itemYear = toNumber(it.year);
      if (itemYear === null) itemYear = toNumber(it.year_serial_b);
      if (cardYear !== null && itemYear !== null && Math.abs(cardYear - itemYear) > 1) continue;

      // правило 1/4: совпадение имени или оригинального названия — обязательный порог
      var itName = normalizeName(it.name || '');
      var itOrig = normalizeName(it.name_orig || '');
      var nameMatch = cardName !== '' && itName !== '' && itName === cardName;
      var origMatch = cardOrig !== '' && itOrig !== '' && itOrig === cardOrig;
      if (!nameMatch && !origMatch) continue;

      var score = 0;
      if (nameMatch) score += 4;
      if (origMatch) score += 3;
      if (cardYear !== null && itemYear !== null) score += (cardYear === itemYear ? 2 : 1);
      if (hasType && isSerial !== null && cardSerial === isSerial) score += 1;

      var kr = toNumber(it.rating_kr !== undefined && it.rating_kr !== null ? it.rating_kr
        : (it.ratingData && it.ratingData.kr ? it.ratingData.kr.rating : null));
      if (kr === null) kr = -1; // для сравнения: отсутствие рейтинга — меньше любого

      // tie-break (правило 5): больший kr; при равенстве — меньший id (детерминизм)
      var bestKrCmp = bestKr === null ? -1 : bestKr;
      if (best === null ||
        score > bestScore ||
        (score === bestScore && kr > bestKrCmp) ||
        (score === bestScore && kr === bestKrCmp && Number(it.id) < Number(best.id))) {
        best = it;
        bestScore = score;
        bestKr = kr;
      }
    }

    if (!best) return null;
    // вернуть копию (не мутируем входной элемент)
    var out = {};
    for (var k in best) {
      if (Object.prototype.hasOwnProperty.call(best, k)) out[k] = best[k];
    }
    return out;
  }

  /**
   * Сборка тела POST /kinorium/status (contracts.md §1.3).
   * Guard: хотя бы одно из status/rating; rating ∈ 1..10 (0 и 11 — ошибка, как и требует T3.1);
   * status ∈ now|done|future|never; movie_id — целое > 0. Иначе — бросает Error.
   */
  function buildStatusPayload(opts) {
    opts = opts || {};

    var movieId = toNumber(opts.movie_id);
    if (movieId === null || movieId <= 0 || movieId % 1 !== 0) {
      throw new Error('invalid movie_id: нужно целое число > 0');
    }

    var status = opts.status !== null && opts.status !== undefined && opts.status !== ''
      ? String(opts.status) : null;
    if (status !== null && STATUSES.indexOf(status) === -1) {
      throw new Error('invalid status: ' + status + ' (допустимо: ' + STATUSES.join(', ') + ')');
    }

    var rating = null;
    if (opts.rating !== null && opts.rating !== undefined && opts.rating !== '') {
      rating = parseInt(opts.rating, 10);
      if (isNaN(rating) || rating < 1 || rating > 10) {
        throw new Error('invalid rating: ' + opts.rating + ' (допустимо 1–10)');
      }
    }

    if (status === null && rating === null) {
      throw new Error('empty payload: нужно указать хотя бы status или rating');
    }

    var body = { movie_id: Math.floor(movieId) };
    if (status !== null) body.status = status;
    if (rating !== null) body.rating = rating;
    body.comment = opts.comment !== null && opts.comment !== undefined ? String(opts.comment) : '';
    return body;
  }

  /**
   * Дедупликация отправки (FR-5, data-model §3.3): повторная отправка того же
   * (status, rating) запрещена в течение 24 ч; изменение status или rating — разрешено немедленно.
   * lastSent — {status, rating, ts}|null; now — ms epoch.
   */
  function needSend(lastSent, status, rating, now) {
    if (!lastSent || typeof lastSent !== 'object') return true;

    var r = rating === null || rating === undefined ? null : rating;
    var lr = lastSent.rating === null || lastSent.rating === undefined ? null : lastSent.rating;
    if (r !== lr) return true;                       // рейтинг изменился (в т.ч. появился/исчез)

    var ls = lastSent.status === null || lastSent.status === undefined ? null : lastSent.status;
    if (ls !== (status === null || status === undefined ? null : status)) return true; // статус изменился

    var ts = Number(lastSent.ts) || 0;
    return (now - ts) > TTL_SENT;                    // прошло > 24 ч
  }

  /**
   * LRU-запись в plain-object карту (data-model §3.1): значение + ts=now;
   * вытеснение по старейшему порядку вставки при превышении cap.
   * Возвращает ту же карту (изменённую on-place).
   */
  function lruPut(map, key, val, cap, ttlMs, now) {
    if (!map || typeof map !== 'object') map = {};
    var entry = {};
    if (val && typeof val === 'object') {
      for (var k in val) {
        if (Object.prototype.hasOwnProperty.call(val, k) && k !== 'ts') entry[k] = val[k];
      }
    }
    entry.ts = now;
    // переставляем ключ в конец (порядок вставки = порядок LRU)
    delete map[key];
    map[key] = entry;
    var keys = Object.keys(map);
    while (cap > 0 && keys.length > cap) {
      delete map[keys.shift()];
    }
    return map;
  }

  /** Чтение LRU-записи с TTL: просроченная → null (+удаление). */
  function lruGet(map, key, ttlMs, now) {
    if (!map || typeof map !== 'object') return null;
    var v = map[key];
    if (!v || typeof v !== 'object') return null;
    var ts = Number(v.ts) || 0;
    if (now - ts > ttlMs) {
      delete map[key];
      return null;
    }
    return v;
  }

  /** Человекочитаемый статус (FR-7): бейджи на карточке. */
  function statusLabel(status) {
    switch (status) {
      // Имена статусов — как на сайте Кинориума (запрос 28.12.2026):
      // ряд «Смотрю» / «Оценка» / «Буду смотреть» / «Не буду смотреть».
      case 'done': return 'Оценка';
      case 'now': return 'Смотрю';
      case 'future': return 'Буду смотреть';
      case 'never': return 'Не буду смотреть';
      default: return 'Kinorium';
    }
  }

  /**
   * Чистое решение для триггера «start» (старт плеера → статус «смотрю»/now):
   * слать ли запрос. Запрос пользователя (28.12.2026) — не дублировать «now» при
   * каждом запуске: сначала localStorage, потом сайт Кинориума.
   *   cachedStatus — статус из localStorage (kinorium_status_cache) или null;
   *   siteOk       — удалось ли получить статус с сайта (false → не слепим вслепую);
   *   siteStatus   — статус с сайта (movie.user.status) или null/undefined.
   * Возвращает:
   *   'skip'  — уже «смотрю» (кэш) либо сайт недоступен → ничего не делаем;
   *   'cache' — на сайте уже «now» → сохранить в localStorage, НЕ слать;
   *   'send'  — статус ПУСТ (null/undefined/'') → установить его (+рейтинг при
   *             автоотправке); любой другой статус (done/future/never) → 'skip'
   *             (отметка пользователя — не трогаем, запрос 28.12.2026).
   */
  function startScoreAction(cachedStatus, siteOk, siteStatus) {
    // v2.28: НЕ используется в потоке триггера «Смотреть» (запрос пользователя: всегда слать now); оставлена экспортированной для тестов/совместимости.
    if (cachedStatus === 'now') return 'skip';   // уже «смотрю» по локальному кэшу
    if (!siteOk) return 'skip';                  // сайт не подтвердил — не шлём вслепую
    if (siteStatus === 'now') return 'cache';    // на сайте уже «now» → только закэшировать
    if (siteStatus === null || siteStatus === undefined || siteStatus === '') return 'send';
    return 'skip';                               // done/future/never — отметка пользователя
  }

  /**
   * Сборка тела POST /kinorium/login (contracts.md §1.3 login).
   * Валидация: email — непустой, содержит '@' с непустыми частями по обе стороны
   * (пробелы по краям обрезаются);
   * password — непустой (пробельная строка — не пароль; само значение НЕ обрезается,
   * пробел в конце пароля может быть значимым). Иначе — бросает Error с русским
   * сообщением (тот же стиль, что у buildStatusPayload).
   */
  function buildLoginPayload(opts) {
    opts = opts || {};

    var email = opts.email === null || opts.email === undefined ? '' : String(opts.email).trim();
    var at = email.indexOf('@');
    if (!email || at <= 0 || at === email.length - 1) {
      throw new Error('invalid email: укажите email от Кинориума (адрес с @)');
    }

    var password = opts.password === null || opts.password === undefined ? '' : String(opts.password);
    if (!password || !password.trim()) {
      throw new Error('invalid password: укажите пароль от Кинориума');
    }

    return { email: email, password: password };
  }

  /**
   * Ключ кэша прокси с изоляцией пользователей (contracts.md §1.4):
   * «prefix:fp8:part1:part2…», где fp8 = SHA256(cookie устройства)[0:8].
   * ЧИСТОЕ ЗЕРКАЛО серверного KinoriumController.CacheKey — формат зафиксирован
   * здесь для юнит-тестов изоляции ключей (разные fp8 → разные ключи; при смене
   * авторизации устройства кэш не смешивается). На клиенте ключи не используются —
   * кэши живут на сервере (kinorium_id_map и пр. — устройствные, см. data-model §3).
   */
  function cacheKey(prefix, fp8, parts) {
    var arr = [String(prefix || ''), String(fp8 || '')];
    if (parts && parts.length) {
      for (var i = 0; i < parts.length; i++) {
        arr.push(parts[i] === null || parts[i] === undefined ? '' : String(parts[i]));
      }
    }
    return arr.join(':');
  }

  /* ================= v2.29: списки Кинориума в меню Lampa (чистое ядро; FR-11..FR-18, план D9–D11) =================
   * Всё ниже — ЧИСТЫЕ функции (без window/Lampa/сети): тестируются `node --test client/test/`
   * (инвариант 5). Сетевая часть (request/TMDB/Activity) — в браузерной секции ниже. */

  // Списки (spec §1: «ровно ТРИ списка» + FR-27 «Любимые сериалы» — запрос 28.12.2026);
  // ключи = значения параметра list эндпоинта GET /kinorium/lists/{list} (contracts §1.1).
  // Порядок = порядок плиток экрана-выбора (FR-27: «Любимые сериалы» СРАЗУ ПОСЛЕ «Любимых фильмов»).
  var LISTS = ['future', 'favorites', 'favorites_serial', 'done'];
  var LISTS_PERPAGE = 50;              // максимум upstream (проверено 28.12.2026; NFR-9)
  var TTL_LISTS_META = 10 * 60 * 1000; // kinorium_lists_meta: 10 мин (data-model §3.3)
  var TTL_META_REFRESH = 60 * 60 * 1000; // FR-30 stale-while-revalidate: порог фонового обновления меты (1 час)
  var TTL_CARD_MAP = 30 * DAY_MS;      // kinorium_card_map: 30 дней (== TTL_MAP, data-model §3.2)
  var TTL_CARD_NEG = 7 * DAY_MS;       // негатив карты карточек: 7 дней (== TTL_NEG, NFR-10)
  var CAP_CARD_MAP = 200;              // LRU карты карточек (== CAP_MAP, data-model §3.2)

  // Заголовки списков — как на сайте Кинориума (NFR-6, русский UI).
  var LIST_TITLES = {
    future: 'Буду смотреть',
    favorites: 'Любимые фильмы',
    favorites_serial: 'Любимые сериалы',
    done: 'Просмотрено'
  };

  /** Название списка для UI (неизвестный ключ → «Кинориум»). */
  function listTitle(list) {
    return LIST_TITLES[list] || 'Кинориум';
  }

  // FR-33: палитра плиток списков (specs/001-tile-visuals/data-model.md): css-модификатор
  // + глиф темы. Градиенты — в CSS (kinoriumListsCss), 160deg, тёмный угол → насыщенный
  // (белый текст и скрим читаются на всех четырёх). Глифы — цветные эмодзи (системный
  // шрифт Android TV); если webview не рендерит эмодзи — допустима замена на inline-SVG
  // data-URI ТОЙ ЖЕ темы (требование: глиф виден, НОЛЬ запросов — конституция II).
  var TILE_THEMES = {
    future: { mod: 'kinorium-tile--future', glyph: '🎬' },                        // план/буду смотреть
    favorites: { mod: 'kinorium-tile--favorites', glyph: '❤️' },                  // любимые фильмы
    favorites_serial: { mod: 'kinorium-tile--favorites_serial', glyph: '📺' },    // любимые сериалы
    done: { mod: 'kinorium-tile--done', glyph: '✅' }                             // просмотрено
  };

  /**
   * FR-33 (ЧИСТАЯ): визуальная тема плитки списка по ключу → {mod, glyph}.
   * Неизвестный ключ → {mod:null, glyph:''} — fallback: базовый фон плитки #262829,
   * модификатор не навешивается, art-слой не добавляется (FR-005, без исключений).
   * hasOwnProperty — НАСЛЕДУЕМЫЕ ключи ('constructor'/'toString'/'__proto__' и пр.)
   * НЕ проходят в палитру (иначе t — унаследованное значение, а не тема).
   * Тема НЕ персистится и в кэши не попадает (память ТВ инвариантна, data-model.md).
   */
  function kinoriumTileTheme(list) {
    var t = Object.prototype.hasOwnProperty.call(TILE_THEMES, list) ? TILE_THEMES[list] : null;
    return t ? { mod: t.mod, glyph: t.glyph } : { mod: null, glyph: '' };
  }

  /**
   * FR-33 (ЧИСТАЯ с ИНЪЕКТИРУЕМЫМ document — паттерн createListCache): строит DOM-узел
   * плитки списка по ключу: базовый класс + модификатор темы (если mod не null) + слои
   * bg → art (если glyph не пуст) → scrim → body (подпись+количество «…»). Вызывается
   * из create() экрана выбора в цикле по LISTS.
   * Неизвестный ключ → fallback (FR-005): без модификатора, без art-слоя, базовый класс цел.
   * @param {string} list — ключ списка; @param {object} doc — document (в тестах — стаб).
   * @return {object|null} {el, title, count} — узел плитки и его подписные блоки.
   */
  function kinoriumTileNode(list, doc) {
    var d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d) return null;
    var theme = kinoriumTileTheme(list);
    var tile = d.createElement('div');
    tile.className = 'selector kinorium-tile';
    if (theme.mod) tile.className += ' ' + theme.mod;
    var bg = d.createElement('div');
    bg.className = 'kinorium-tile__bg';
    tile.appendChild(bg);
    if (theme.glyph) {
      var art = d.createElement('div');
      art.className = 'kinorium-tile__art';
      art.textContent = theme.glyph;
      tile.appendChild(art);
    }
    var scrim = d.createElement('div');
    scrim.className = 'kinorium-tile__scrim';
    tile.appendChild(scrim);
    var body = d.createElement('div');
    body.className = 'kinorium-tile__body';
    var title = d.createElement('div');
    title.className = 'kinorium-tile__title';
    title.textContent = listTitle(list);
    var count = d.createElement('div');
    count.className = 'kinorium-tile__count';
    count.textContent = '…';
    body.appendChild(title);
    body.appendChild(count);
    tile.appendChild(body);
    return { el: tile, title: title, count: count };
  }

  /* ---------- FR-34: сокращённые настройки Кинориума (specs/002-settings-trim) ----------
   * Два варианта набора параметров компонента 'kinorium' по состоянию авторизации
   * устройства (порядок = порядок строк экрана настроек, plan.md):
   *  - authed: компактный набор — блок входа НЕ нужен (есть только статус и «Выйти»);
   *  - anon:   полный набор с email/паролем/кнопкой входа.
   * SETTINGS_ALL — полный набор для деградации (старые ядра SettingsApi без remove*:
   * перерегистрация оставляет весь набор без сокращений — поведение v2.31). */
  var SETTINGS_AUTHED = [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger',
    'kinorium_reset_cache', 'kinorium_login_status', 'kinorium_logout_button',
    'kinorium_proxy_base'
  ];
  var SETTINGS_ANON = [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger',
    'kinorium_reset_cache', 'kinorium_login_email', 'kinorium_login_password',
    'kinorium_login_button', 'kinorium_login_status', 'kinorium_proxy_base'
  ];
  var SETTINGS_ALL = [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger',
    'kinorium_reset_cache', 'kinorium_login_email', 'kinorium_login_password',
    'kinorium_login_button', 'kinorium_login_status', 'kinorium_logout_button',
    'kinorium_proxy_base'
  ];

  /**
   * FR-34 (ЧИСТАЯ): имена параметров настроек компонента 'kinorium' по авторизации
   * устройства. Результат — КОПИЯ (мутация вызывающим не ломает пресеты).
   * @param {string|boolean} authed — 'authed' | 'anon' (variantFromAuth); true также
   * принимается как буквальное «авторизован» для совместимости вызовов.
   * @return {Array<string>} порядок = порядок строк экрана настроек.
   */
  function kinoriumSettingsVariant(authed) {
    var isAuthed = (authed === 'authed' || authed === true);
    return (isAuthed ? SETTINGS_AUTHED : SETTINGS_ANON).slice();
  }

  /* ---------- FR-29/D22: режим стороннего клиента — база прокси (чистое ядро; тесты: lists.test.js) ----------
   * Репозиторий публичный (github.com) — публичные домены в коде НЕ хардкодим.
   * Resolution базы прокси: (a) настройка kinorium_proxy_base (не пусто → она, с обрезкой
   * пробелов по краям и завершающих «/»); (b) иначе same-origin '/kinorium' (типовой случай —
   * плагин на инстансе с модулем). Пробник same-origin /kinorium/health при старте базу НЕ
   * меняет: при 404/405/сети — одна доменно-нейтральная подсказка Noty «укажите адрес в
   * настройках» (см. браузерную секцию probeApiRoot). До завершения пробника — same-origin. */

  var KINORIUM_LOCAL_ROOT = '/kinorium';   // same-origin корень по умолчанию

  /**
   * Корень API для построения URL запросов (FR-29/D22).
   * @param {string} [proxyBase] — значение настройки kinorium_proxy_base (пусто/не строка → авто)
   * @returns {string} база прокси без завершающего «/»
   */
  function kinoriumApiRoot(proxyBase) {
    if (typeof proxyBase === 'string' && proxyBase.trim()) {
      var base = proxyBase.trim().replace(/\/+$/, '');
      if (base) return base;   // '/' → пусто после среза → авто (same-origin)
    }
    return KINORIUM_LOCAL_ROOT;
  }

  /* ---------- FR-20/D14 + FR-21/D15: годовой фильтр и сортировка «Буду смотреть» (чистое ядро; тесты: lists.test.js) ---------- */

  var YEAR_FILTER_MIN = 1900;   // диапазон годов — как серверная валидация (contracts §1)
  var YEAR_FILTER_MAX = 2100;

  // FR-21: allowlist сортировки — зеркало серверной валидации (contracts §1: прочие
  // значения → 400 invalid_params). Прочие значения у upstream не тестировались.
  var ORDER_VALUES = ['date', 'year', '-year'];

  /**
   * Меню фильтра годов (plan D14): «Все годы» (сброс) + десятилетия 2020-е/2010-е/2000-е
   * + открытая снизу «Старше 2000». Запрос пользователя 28.12.2026 (скриншот): только эти
   * годы (1980-е/1970-е/1960-е/Раньше убраны); «1990-е» СКРЫВАЛА более старые → последняя
   * опция открытая: min=null, max=1999 (всё от самых старых до 1999 включительно — шлётся
   * только years_max=1999). Значения — это параметры upstream years_min/years_max
   * (фильтрация СЕРВЕРНАЯ: проверено живьём 28.12.2026, future 371 → 2020-е 146, 2026 12,
   * 2000-е 67; пагинация/total корректны); параметры years_min/years_max ПРОИЗВОЛЬНЫЕ
   * внутри 1900–2100 — серверная валидация (kinoriumYearBound) НЕ зависима от этого списка.
   */
  var YEAR_FILTERS = [
    { title: 'Все годы', min: null, max: null },
    { title: '2020-е', min: 2020, max: 2029 },
    { title: '2010-е', min: 2010, max: 2019 },
    { title: '2000-е', min: 2000, max: 2009 },
    { title: 'Старше 2000', min: null, max: 1999 }
  ];

  /**
   * FR-20 (ЧИСТАЯ): метка меню → {min,max} («Все годы»/неизвестная → null-границы).
   * @return {object|null} {min:int|null, max:int|null} либо null (метка неизвестна).
   */
  function yearDecadeRange(label) {
    for (var i = 0; i < YEAR_FILTERS.length; i++) {
      if (YEAR_FILTERS[i].title === label) return { min: YEAR_FILTERS[i].min, max: YEAR_FILTERS[i].max };
    }
    return null;
  }

  /**
   * FR-20 (ЧИСТАЯ): {min,max} → метка меню (суффикс заголовка « · 2020-е»).
   * Точное совпадение границ; нестандартная комбинация → null; (null,null) → «Все годы».
   */
  function yearFilterLabel(min, max) {
    var m = (min === undefined) ? null : min;
    var x = (max === undefined) ? null : max;
    for (var i = 0; i < YEAR_FILTERS.length; i++) {
      if (YEAR_FILTERS[i].min === m && YEAR_FILTERS[i].max === x) return YEAR_FILTERS[i].title;
    }
    return null;
  }

  /** FR-20: граница года → int в диапазоне 1900–2100, иначе null (игнорируем — сервер валидирует). */
  function kinoriumYearBound(v) {
    var n = parseInt(v, 10);
    return (!isNaN(n) && n >= YEAR_FILTER_MIN && n <= YEAR_FILTER_MAX) ? n : null;
  }

  /**
   * FR-20 (ЧИСТАЯ): объект activity → фильтр {min,max} или null (фильтра нет).
   * Читает object.years_min/years_max — параметры из Activity.replace (D14: replace
   * СЛИВАЕТ поля в object, app.min.js:56579-56590). Невалидные значения (не целые /
   * вне 1900–2100 / min>max) → null: фильтр игнорируется (сервер всё равно вернул бы 400).
   */
  function kinoriumReadYears(object) {
    if (!object) return null;
    var min = kinoriumYearBound(object.years_min === '' ? null : object.years_min);
    var max = kinoriumYearBound(object.years_max === '' ? null : object.years_max);
    if (object.years_min !== null && object.years_min !== undefined && object.years_min !== '' && min === null) return null;
    if (object.years_max !== null && object.years_max !== undefined && object.years_max !== '' && max === null) return null;
    if (min !== null && max !== null && min > max) return null;
    if (min === null && max === null) return null;
    return { min: min, max: max };
  }

  /**
   * FR-21 (ЧИСТАЯ): порядок сортировки из объекта activity: allowlist {date, year, -year};
   * любое другое/пустое значение → 'date' (дефолт сайта и сервера, contracts §1).
   */
  function kinoriumReadOrder(object) {
    var o = object ? object.order : null;
    return ORDER_VALUES.indexOf(o) >= 0 ? o : 'date';
  }

  /** FR-21: меню сортировки (plan D15): три опции; default — «По дате». */
  var ORDER_FILTERS = [
    { title: 'По дате (дата статуса)', value: 'date' },
    { title: 'По году: новые первыми', value: 'year' },
    { title: 'По году: старые первыми', value: '-year' }
  ];

  // FR-24: allowlist типа контента — зеркало серверной валидации (contracts §1 `type`:
  // прочие значения → 400 invalid_params). Upstream тип НЕ фильтрует (проверено живьём
  // 28.12.2026: obj_type/type_movie/filter[obj_type][] — все дают total=372) → фильтрация
  // FULL-SCAN-ом на прокси (plan D17). Применим к future/done; favorites — игнор.
  var TYPE_VALUES = ['all', 'movie', 'serial'];

  /** FR-24: меню типа контента (уровень 2 «Фильтрация», секция «Тип»); default — «Все». */
  var TYPE_FILTERS = [
    { title: 'Все', value: 'all' },
    { title: 'Фильмы', value: 'movie' },
    { title: 'Сериалы', value: 'serial' }
  ];

  /**
   * FR-24 (ЧИСТАЯ): тип из объекта activity: allowlist {all, movie, serial};
   * любое другое/пустое значение → 'all' (дефолт; сервер при type=all работает как прежде).
   */
  function kinoriumReadType(object) {
    var t = object ? object.type : null;
    return TYPE_VALUES.indexOf(t) >= 0 ? t : 'all';
  }

  /** FR-24 (ЧИСТАЯ): метка типа для лейбла уровня 1 («все»/«Фильмы»/«Сериалы»). */
  function typeShortLabel(type) {
    if (type === 'movie') return 'Фильмы';
    if (type === 'serial') return 'Сериалы';
    return 'все';
  }

  /**
   * FR-20/FR-21/FR-24 (ЧИСТАЯ): заголовок экрана списка с метками состояний через « · »:
   * «Буду смотреть · 2020-е · Фильмы · год ↓» (порядок: годы → тип → сортировка;
   * year = новые первыми, ↓ — по убыванию года; -year = старые первыми → «год ↑»;
   * при date/«Все годы»/type=all метки нет). Нестандартная комбинация лет (нет метки
   * в меню) — без летней метки.
   * live-баг 2 (live 28.12.2026): метка ТИПА («· Фильмы»/«· Сериалы») добавлена —
   * раньше заголовок её не содержал → после Apply «Тип: Фильмы» из панели head остался
   * «Буду смотреть» (title в kinoriumReplaceParams ПЕРЕСЧИТЫВАЕТСЯ через эту функцию —
   * единственная причина пропуска отсутствовала метка type).
   */
  function kinoriumListTitle(list, state) {
    var base = listTitle(list) || 'Кинориум';
    var suffix = '';
    if (state && state.years) {
      var label = yearFilterLabel(state.years.min, state.years.max);
      if (label && label !== 'Все годы') suffix += ' · ' + label;
    }
    if (state && state.type === 'movie') suffix += ' · Фильмы';
    else if (state && state.type === 'serial') suffix += ' · Сериалы';
    if (state && state.order === 'year') suffix += ' · год ↓';
    else if (state && state.order === '-year') suffix += ' · год ↑';
    return base + suffix;
  }

  /**
   * FR-22/D16 — ПРАВЫЙ КРАЙ списка (триггер выезжающей панели фильтра/сортировки).
   * ЧИСТАЯ функция — юнит-тесты (lists.test.js).
   * @param {boolean} focusIsLastRendered — сфокусированная карточка (.card.focus) — последняя
   *   из ОТРЕНДЕРЕННЫХ .card И последний элемент results текущей страницы (считает вызывающий:
   *   ядро виртуализует рендер, карточки вне вида могут не быть в DOM; у InteractionCategory
   *   limit() НЕ удаляет карточки — лишь переключает класс layer--render, app.min.js:64548-64564,
   *   поэтому «последняя отрендеренная» == «последняя из results» по DOM-порядку append()).
   * @param {number} totalRendered — число отрендеренных .card (0 → карточек нет, края нет).
   * @param {number} totalPagesLoaded — число загруженных страниц (>= 1 при наличии карточек;
   *   страж: 0 страниц → пустой список, фокусировать нечего).
   * @param {object} scrollMetrics — {scrollLeft, clientWidth, scrollWidth} контейнера прокрутки
   *   ИЛИ null, если горизонтального overflow нет: .category-full — flex-wrap-сетка с
   *   ВЕРТИКАЛЬНОЙ прокруткой (app.css:9443-9449), горизонтального скролла не бывает →
   *   условие (b) не срабатывает; для гипотетической горизонтальной раскладки — формула ниже.
   * @return {boolean} true → правый ввод открывает панель.
   *
   * Условия края (FR-22 §1):
   * (b) прокрутка у правого края: scrollLeft + clientWidth >= scrollWidth - 4
   *     (допуск 4px — субпиксельная отрисовка/скроллбар; гранулярность зафиксирована тестом);
   * (a) фокус на последней отрендеренной карточке (последняя из results — зона ответственности
   *     вызывающего; сюда же относится «или scroll у края» — см. (b)).
   */
  /**
   * FR-22 live-фикс: фокус в ПРАВОМ КОНЦЕ своего ряда — правый ввод тупиков (дальше
   * справа карточек нет). Реальная навигация клавиатурой/ТВ: ArrowRight ходит ТОЛЬКО
   * внутри ряда (в конце ряда фокус перестаёт двигаться — воспроизведено живьём
   * 28.12.2026), поэтому «уперся вправо» = конец ряда, а не конец всей сетки.
   * ЧИСТАЯ: focusTL=[top,left]; cardsTL=[[top,left],…] — отрендеренные карточки.
   */
  function kinoriumIsRowEnd(focusTL, cardsTL) {
    if (!focusTL || !cardsTL || !cardsTL.length) return false;
    var maxLeft = -1;
    for (var i = 0; i < cardsTL.length; i++) {
      var c = cardsTL[i];
      if (c && c[0] === focusTL[0] && Number(c[1]) > maxLeft) maxLeft = Number(c[1]);
    }
    return maxLeft >= 0 && Number(focusTL[1]) >= maxLeft;
  }

  function isRightEdge(focusIsLastRendered, totalRendered, totalPagesLoaded, scrollMetrics) {
    var m = scrollMetrics || {};
    var sl = Number(m.scrollLeft) || 0;
    var cw = Number(m.clientWidth) || 0;
    var sw = Number(m.scrollWidth) || 0;
    if (sw > 0 && sl + cw >= sw - 4) return true;                                  // (b)
    return !!(focusIsLastRendered && totalRendered > 0 && totalPagesLoaded > 0);   // (a)
  }

  /* ---------- FR-23/D17: ДВУХУРОВНЕВОЕ правое меню (чистое ядро; тесты: lists.test.js) ---------- */

  /**
   * FR-23 (ЧИСТАЯ): лейбл пункта «Фильтрация» уровня 1 — текущее состояние лет+тип:
   * «Фильтрация: все годы · все» (дефолты) / «Фильтрация: 2020-е · Фильмы» /
   * «Фильтрация: Старше 2000 · Сериалы». Нестандартная комбинация лет (нет метки в меню) →
   * «все годы» (лейбл не врёт про выбранную опцию уровня 2 — там такой опции нет).
   */
  function drawerFilterLabel(state) {
    var s = state || {};
    var year = (s.years ? yearFilterLabel(s.years.min, s.years.max) : null) || 'все годы';
    return 'Фильтрация: ' + year + ' · ' + typeShortLabel(s.type);
  }

  /**
   * FR-23 (ЧИСТАЯ): лейбл пункта «Сортировка» уровня 1: «Сортировка: по дате» (default) /
   * «Сортировка: год ↓» (year = новые первыми) / «Сортировка: год ↑» (-year = старые).
   */
  function drawerOrderLabel(state) {
    var o = (state && ORDER_VALUES.indexOf(state.order) >= 0) ? state.order : 'date';
    if (o === 'year') return 'Сортировка: год ↓';
    if (o === '-year') return 'Сортировка: год ↑';
    return 'Сортировка: по дате';
  }

  /**
   * FR-23/D17 (ЧИСТАЯ): полная модель двухуровневой панели из состояния списка.
   * @param {object} state {years:{min,max}|null, order, type} (kinoriumListState)
   * @return {object} {
   *   level1: [{kind:'filter', title}, {kind:'order', title}],   // уровень 1 — два пункта
   *   filter: {sections:[{title:'Годы', items:[…]},{title:'Тип', items:[…]}]},
   *   order:  {sections:[{title:'Сортировка', items:[…]}]},
   *   checked: {years:'2020-е', type:'movie', order:'year'}       // ✓-состояния (метки)
   * }
   * Уровень 2 — перерисовка ТОЙ ЖЕ панели (браузерный код рендерит sections текущего
   * раздела); заголовки-секции НЕ фокусируемы — навигация Up/Down идёт по items.
   * Элементы items: {title, selected, kind, …} — kind ∈ years|type|order (браузерный
   * pick применяет ровно одно состояние, replace шлёт ВСЕ три — kinoriumReplaceParams).
   */
  function buildDrawerModel(state) {
    var s = state || {};
    var curYear = (s.years ? yearFilterLabel(s.years.min, s.years.max) : null) || 'Все годы';
    var curType = (TYPE_VALUES.indexOf(s.type) >= 0) ? s.type : 'all';
    var curOrder = (ORDER_VALUES.indexOf(s.order) >= 0) ? s.order : 'date';

    var yearItems = YEAR_FILTERS.map(function (f) {
      return { kind: 'years', title: f.title, min: f.min, max: f.max, selected: f.title === curYear };
    });
    var typeItems = TYPE_FILTERS.map(function (f) {
      return { kind: 'type', title: f.title, value: f.value, selected: f.value === curType };
    });
    var orderItems = ORDER_FILTERS.map(function (f) {
      return { kind: 'order', title: f.title, value: f.value, selected: f.value === curOrder };
    });

    return {
      level1: [
        { kind: 'filter', title: drawerFilterLabel(s) },
        { kind: 'order', title: drawerOrderLabel(s) }
      ],
      filter: {
        sections: [
          { title: 'Годы', items: yearItems },
          { title: 'Тип', items: typeItems }
        ]
      },
      order: {
        sections: [
          { title: 'Сортировка', items: orderItems }
        ]
      },
      checked: { years: curYear, type: curType, order: curOrder }
    };
  }

  /**
   * FR-23/D17 (ЧИСТАЯ): псевдо-карточка «≡ Меню» в КОНЦЕ сетки — детерминированный вход
   * в панель (фокус/Enter/клик; ТВ/веб/мышь без кодов клавиш — запрос пользователя
   * 28.12.2026 «справа что-то не открывается»). Добавляется ТОЛЬКО на последней странице
   * (page == total_pages) и только если результаты непусты (пустой список → штатное
   * empty-состояние ядра, NFR-8 — меню фильтровать нечего).
   * @param {number} page — текущая страница; @param {number} totalPages — total_pages
   *   из ответа (Math.max(1, ceil(total/perpage))); @param {Array} results — results
   *   текущей страницы (после kinoriumCardObject-маппинга).
   * @return {Array} новый массив (исходный НЕ мутируется) + псевдо-элемент на последней странице.
   * Псевдо-элемент: {kinorium_menu_tile:true, name:'Меню'} — без kinorium_id →
   * planPosterBatch/резолв постеров его пропускают (if (!kid) return), limit()/
   * виртуализация ядра не ломает (карточка в конце — как обычная).
   */
  function appendMenuTile(page, totalPages, results) {
    var out = (results || []).slice();
    var p = parseInt(page, 10);
    var tp = parseInt(totalPages, 10);
    if (isNaN(p) || isNaN(tp) || tp < 1) return out;
    if (p < tp) return out;                       // не последняя страница — без псевдо-элемента
    if (!out.length) return out;                  // пустая страница — пустое состояние ядра (NFR-8)
    out.push({ kinorium_menu_tile: true, name: 'Меню' });
    return out;
  }

  /**
   * live-баг 7 (28.12.2026, «не нашёл фильмы/сериалы в меню фильтрации»): секция «Тип»
   * ниже сгиба (замеры живьём: scrollHeight=1675 vs clientHeight=1260, после 10×ArrowDown
   * scrollTop оставался 0) — панель НЕ скроллилась за фокусом, пользователь не видел
   * «Фильмы/Сериалы». ФИКС: прокрутить фокусируемый элемент в видимую область панели doc
   * (overflow-y:auto) с полем 8px у краёв; инстантная прокрутка (БЕЗ smooth — ТВ).
   * ЧИСТАЯ: doc/el — аргументы (в браузере — DOM панели; offsetParent = doc, т.к. doc
   * position:fixed; в тестах — обычные объекты с offsetTop/offsetHeight/clientHeight).
   * Best-effort: сбой прокрутки НЕ ломает навигацию (NFR-1).
   */
  function kinoriumDrawerScrollIntoView(doc, el) {
    if (!doc || !el) return;
    try {
      var et = el.offsetTop;
      var eh = el.offsetHeight;
      var vt = doc.scrollTop;
      var vh = doc.clientHeight;
      if (et < vt + 8) doc.scrollTop = Math.max(0, et - 8);                    // выше окна — подтянуть к верху
      else if (et + eh > vt + vh - 8) doc.scrollTop = et + eh - vh + 8;        // ниже окна — подтянуть к низу
    } catch (e) { /* прокрутка — оптимизация видимости (NFR-1) */ }
  }

  /**
   * Валидация параметров списка — зеркало серверных гейтов (NFR-9), чтобы клиент
   * не отправлял заведомо невалидный запрос: list ∈ future|favorites|favorites_serial|done
   * (строчные), page ≥ 1 (целое), 1 ≤ perpage ≤ 50 (целое). Невалидные page/perpage → дефолты
   * (1 и 50); невалидный list → null (такого списка у прокси нет).
   */
  function normalizeListsParams(list, page, perpage) {
    var name = (list === null || list === undefined) ? '' : String(list).trim().toLowerCase();
    if (LISTS.indexOf(name) === -1) return null;

    var p = parseInt(page, 10);
    if (isNaN(p) || p < 1) p = 1;

    var pp = parseInt(perpage, 10);
    if (isNaN(pp) || pp < 1) pp = LISTS_PERPAGE;
    if (pp > LISTS_PERPAGE) pp = LISTS_PERPAGE;

    return { list: name, page: p, perpage: pp };
  }

  /**
   * FR-27: коллекции «Любимые» — favorites («Любимые фильмы») и favorites_serial
   * («Любимые сериалы»). Обеим НЕ шлются годы/сортировка/тип (myCollection без
   * фильтров — сервер игнорирует; зеркало серверной IsFavoritesList).
   */
  function isCollectionList(list) {
    return list === 'favorites' || list === 'favorites_serial';
  }

  /**
   * URL страницы списка (contracts §3): 'lists/<list>?page=<N>&perpage=<M>'.
   * Собирается через normalizeListsParams — невалидные параметры на сервер не уходят.
   *
   * years — НЕОБЯЗАТЕЛЬНЫЙ {min,max} (FR-20/D14: фильтр годов
   * «Буду смотреть», серверная фильтрация upstream years_min/years_max, contracts §1):
   * - значения проверяются 1900–2100 (kinoriumYearBound), невалидные игнорируются;
   * - min>max → фильтр игнорируется целиком (защита; сервер вернул бы 400);
   * - одна граница → шлётся одна (например, только years_max=1969 — параметры произвольные
   *   внутри 1900–2100, меню годов их НЕ ограничивает);
   * - коллекции favorites/favorites_serial (FR-27): годы НЕ шлются (myCollection
   *   без годового фильтра — сервер игнорирует).
   *
   * order — НЕОБЯЗАТЕЛЬНЫЙ (FR-21/D15: сортировка): только allowlist {date, year, -year}
   * (ORDER_VALUES), прочее игнорируется; коллекции favorites: не шлётся (сервер игнорирует).
   *
   * type — НЕОБЯЗАТЕЛЬНЫЙ (FR-24/D17: тип контента): только allowlist {all, movie, serial}
   * (TYPE_VALUES), прочее игнорируется; при type='all'/отсутствии параметр НЕ шлётся
   * (дефолт сервера — прежнее поведение без full-scan); коллекции favorites: не шлётся (игнор).
   */
  function buildListsPath(list, page, perpage, years, order, type) {
    var p = normalizeListsParams(list, page, perpage);
    if (!p) return null;
    var path = 'lists/' + p.list + '?page=' + p.page + '&perpage=' + p.perpage;
    if (!isCollectionList(p.list)) {
      if (years && typeof years === 'object') {
        var ymin = kinoriumYearBound(years.min);
        var ymax = kinoriumYearBound(years.max);
        if (ymin !== null && ymax !== null && ymin > ymax) { ymin = null; ymax = null; }
        if (ymin !== null) path += '&years_min=' + ymin;
        if (ymax !== null) path += '&years_max=' + ymax;
      }
      if (ORDER_VALUES.indexOf(order) >= 0) path += '&order=' + order;
      if (TYPE_VALUES.indexOf(type) >= 0 && type !== 'all') path += '&type=' + type;
    }
    return path;
  }

  /** Количество записей списка (kinorium_lists_meta): чтение с TTL 10 мин; просрочка → null. */
  function listsMetaGet(meta, list, now) {
    if (!meta || typeof meta !== 'object') return null;
    var v = meta[list];
    if (!v || typeof v !== 'object') return null;
    var ts = Number(v.ts) || 0;
    if (now - ts > TTL_LISTS_META) return null;
    var total = parseInt(v.total, 10);
    return isNaN(total) ? null : total;
  }

  /** Количество записей списка: запись (on-place, как lruPut). */
  function listsMetaSet(meta, list, total, now) {
    if (!meta || typeof meta !== 'object') meta = {};
    meta[list] = { total: parseInt(total, 10) || 0, ts: now };
    return meta;
  }

  /* ---------- FR-30: stale-while-revalidate количеств на плитках экрана выбора ----------
   * Запрос пользователя 28.12.2026: плитки НЕ должны показывать «…» при каждом открытии
   * и каждые 10 мин перезапрашивать все 4 количества (гейт 1 запрос/с — дорого).
   * Модель: последнее известное число показываем ВСЕГДА (даже просроченное); запрос —
   * только когда данных нет (fg) либо им старше TTL_META_REFRESH/инвалидированы мутацией (bg). */

  /**
   * FR-30: сырая запись меты ЛЮБОЙ давности — {total, ts} либо null (нет записи/битый total).
   * Битый ts → 0: listsMetaPlan даст 'bg' — фоновое обновление исправит запись.
   */
  function listsMetaEntry(meta, list) {
    if (!meta || typeof meta !== 'object') return null;
    var v = meta[list];
    if (!v || typeof v !== 'object') return null;
    var total = parseInt(v.total, 10);
    if (isNaN(total)) return null;
    var ts = Number(v.ts);
    return { total: total, ts: isNaN(ts) ? 0 : ts };
  }

  /**
   * FR-30: что показать плитке и надо ли запрашивать (чистая, без Storage/часов).
   *  - нет записи                          → { show: null,  fetch: 'fg' } (плитка «…», fg-загрузка как прежде);
   *  - свежая (≤ TTL_LISTS_META, 10 мин)   → { show: total, fetch: 'none' };
   *  - инвалидирована мутацией (ts ≤ 0)
   *    ИЛИ старше TTL_META_REFRESH (1 час) → { show: total, fetch: 'bg' } (stale показываем, обновляем фоном);
   *  - иначе (10 мин..1 час)               → { show: total, fetch: 'none' } (stale показываем, НЕ трогаем сеть).
   */
  function listsMetaPlan(entry, now) {
    if (!entry) return { show: null, fetch: 'fg' };
    if (now - entry.ts <= TTL_LISTS_META) return { show: entry.total, fetch: 'none' };
    if (entry.ts <= 0 || now - entry.ts > TTL_META_REFRESH) return { show: entry.total, fetch: 'bg' };
    return { show: entry.total, fetch: 'none' };
  }

  /**
   * FR-30: инвалидация меты при мутации списка — запись → {total: старое, ts: 0}:
   * total СОХРАНЯЕМ (плитка сразу покажет старое число), ts=0 → при следующем открытии
   * listsMetaPlan даст 'bg' (фоновое обновление). Нет записи — no-op. Мутирует on-place
   * (паттерн listsMetaSet).
   */
  function listsMetaInvalidate(meta, list) {
    if (!meta || typeof meta !== 'object') return meta;
    var v = meta[list];
    if (!v || typeof v !== 'object') return meta;
    meta[list] = { total: parseInt(v.total, 10) || 0, ts: 0 };
    return meta;
  }

  /* ---------- FR-28/D21: клиентский кэш страниц списков (kinorium_list_cache) ----------
   * Запрос пользователя 28.12.2026: «кеширование на стороне клиента списков… ограничить
   * по занимаемому месту, так как на телевизорах с программой lampa не так много памяти».
   * Зеркало серверного кэша lists (TTL 10 мин, суффиксы фильтров — как серверный ключ
   * <fp8>:<list>:<page>:<perpage>:<ymin>-<ymax>:<order>:<type>, contracts §1.5).
   * МОДУЛЬ ЧИСТЫЙ: хранилище/сериализация/часы/лимиты — ИНЪЕКТИРУЕМЫЕ (createListCache),
   * поэтому тестируется без window/Lampa (инвариант 5); браузерная секция даёт
   * storageGetJson/storageSetJson (invariant: кэш — оптимизация, сбой НЕ ломает рендер). */

  var LIST_CACHE_TTL = 10 * 60 * 1000;        // 10 мин — зеркало серверного lists-кэша (cache.lists_min)
  var LIST_CACHE_STALE_TTL = 24 * 60 * 60 * 1000; // FR-32 stale-while-revalidate: предел «доверия» записи страницы (24 ч)
  var LIST_CACHE_MAX_ITEMS = 300;             // суммарно items ПО всем записям (ТВ: память Lampa мала)
  var LIST_CACHE_MAX_BYTES = 320 * 1024;      // JSON всего хранилища ≤ ~320 КБ
  var LIST_CACHE_NAME = 'kinorium_list_cache';

  // Поля элемента, которые РЕАЛЬНО читает экран списка (trim до записи — FR-28):
  //  - kinoriumCardObject: movie_id, name, year, rating, is_serial, poster_url;
  //  - buildBadgeParts (бейджи): rating, is_serial;
  //  - tmdbSearchQuery (открытие карточки из кэша): name_orig || name;
  //  - planPosterBatch/резолв постеров: movie_id (kid); poster_path — если пришлёт прокси.
  // Прочие поля (genres/countries/sequence/cnt/…) экран не читает — режем (память ТВ).
  var LIST_CACHE_ITEM_FIELDS = ['movie_id', 'name', 'name_orig', 'year', 'is_serial',
    'poster_url', 'poster_path', 'rating', 'status'];

  /**
   * FR-28 (ЧИСТАЯ): обрезать элемент списка до полей экрана (whitelist LIST_CACHE_ITEM_FIELDS).
   * Без movie_id (kid) элемент бесполезен (карточка/бейджи/постеры ключуются по kid) → null.
   * @return {object|null} копия с белыми полями (вход НЕ мутируется).
   */
  function listCacheTrimItem(it) {
    if (!it || typeof it !== 'object') return null;
    if (it.movie_id === undefined || it.movie_id === null) return null;
    var out = {};
    for (var i = 0; i < LIST_CACHE_ITEM_FIELDS.length; i++) {
      var k = LIST_CACHE_ITEM_FIELDS[i];
      if (it[k] !== undefined) out[k] = it[k];
    }
    return out;
  }

  /**
   * FR-28 (ЧИСТАЯ): суффикс фильтров ключа записи '<ymin>-<ymax>:<order>:<type>' —
   * КАК у серверного lists-кэша (contracts §1.5): пустые границы годов → '-', order по
   * умолчанию 'date', type по умолчанию 'all'. Разные фильтры — разные записи (не пересекаются).
   */
  function listCacheFilterKey(params) {
    var p = params || {};
    var ymin = (p.years && typeof p.years === 'object' && typeof p.years.min === 'number') ? p.years.min : '-';
    var ymax = (p.years && typeof p.years === 'object' && typeof p.years.max === 'number') ? p.years.max : '-';
    var order = ORDER_VALUES.indexOf(p.order) >= 0 ? p.order : 'date';
    var type = TYPE_VALUES.indexOf(p.type) >= 0 ? p.type : 'all';
    return ymin + '-' + ymax + ':' + order + ':' + type;
  }

  /** FR-28 (ЧИСТАЯ): ключ записи '<list>:<ymin>-<ymax>:<order>:<type>:<page>'. */
  function listCacheKey(list, params, page) {
    return list + ':' + listCacheFilterKey(params) + ':' + (parseInt(page, 10) || 1);
  }

  /**
   * FR-32 (ЧИСТАЯ): план записи кэша страницы — что делать при открытии списка/пагинации
   * (запрос пользователя 28.12.2026: «кеширование всех списков» — список открывается ИЗ
   * КЭША СРАЗУ даже когда запись устарела, запрос уходит в фон):
   *  - нет записи / битая (ts ≤ 0)            → 'none'  (загрузка + запрос + put, как прежде);
   *  - now - ts ≤ LIST_CACHE_TTL (10 мин)     → 'fresh' (рендер из кэша, НОЛЬ запросов);
   *  - в пределах LIST_CACHE_STALE_TTL (24 ч) → 'stale' (рендер из кэша СРАЗУ — без загрузочного
   *    состояния — + ОДИН фоновый запрос на тот же ключ);
   *  - старше                                 → 'none'  (запись не доверяем).
   */
  function kinoriumListPlan(entry, now) {
    if (!entry || typeof entry !== 'object') return 'none';
    var ts = Number(entry.ts) || 0;
    if (ts <= 0) return 'none';
    if (now - ts <= LIST_CACHE_TTL) return 'fresh';
    if (now - ts <= LIST_CACHE_STALE_TTL) return 'stale';
    return 'none';
  }

  /**
   * FR-28 (ЧИСТАЯ фабрика): кэш страниц списков с ЛRU-вытеснением и квота-повтором.
   * Формат хранилища: {v:1, entries:{<key>:{ts, used, list, page, total_pages, total, items}}}.
   *
   * - get(list, params, page, now): свежая запись (now-ts ≤ TTL) → {hit:true, entry}
   *   (used обновляется — LRU-touch); иначе/просрочка/выключен → {hit:false};
   * - getStale(list, params, page, now): FR-32 — запись ЛЮБОЙ давности в пределах
   *   LIST_CACHE_STALE_TTL (24 ч) → {hit:true, entry} (stale-while-revalidate: рендер
   *   СРАЗУ + фоновый запрос); get остаётся fresh-only;
   * - put(list, params, page, entry): запись + вытеснение: сначала по items-лимиту (суммарно),
   *   затем по bytes-лииту (JSON.stringify хранилища) — LRU по `used` (старейший first);
   * - квота: persist бросает → лимиты вдвое (items/bytes) → ПОВТОР ОДИН; второй отказ →
   *   флаг «кэш выключен на сессию» + ОДИН warn(opts.warn, default console.warn);
   * - evictByLists([list…]): удалить все записи этих списков (инвалидация после записи
   *   статуса/favorite — kinoriumMenuAction); meta-счётчики плиток НЕ затрагиваются.
   *
   * @param {object} opts {store(name,def), persist(name,obj), now(), warn(msg),
   *                        ttl, maxItems, maxBytes}
   */
  function createListCache(opts) {
    opts = opts || {};
    var store = opts.store || null;
    var persist = opts.persist || null;
    var nowFn = opts.now || function () { return Date.now(); };
    var warnFn = opts.warn || null;
    var ttl = opts.ttl || LIST_CACHE_TTL;
    var maxItems = opts.maxItems || LIST_CACHE_MAX_ITEMS;
    var maxBytes = opts.maxBytes || LIST_CACHE_MAX_BYTES;
    var disabled = false;   // второй квота-отказ → кэш выключен НА СЕССИЮ (NFR-1: без спама)

    function load() {
      var data = null;
      try { data = store ? store(LIST_CACHE_NAME, null) : null; } catch (e) { data = null; }
      if (!data || typeof data !== 'object' || data.v !== 1 || !data.entries || typeof data.entries !== 'object') {
        return { v: 1, entries: {} };
      }
      return data;
    }

    function countItems(data) {
      var n = 0;
      for (var k in data.entries) {
        if (!Object.prototype.hasOwnProperty.call(data.entries, k)) continue;
        var it = data.entries[k] && data.entries[k].items;
        n += (it && it.length) || 0;
      }
      return n;
    }

    function jsonBytes(data) {
      try { return JSON.stringify(data).length; } catch (e) { return Infinity; }
    }

    /** Удалить запись с наименьшим `used` (LRU); false — записей нет. */
    function evictOldest(data) {
      var keys = Object.keys(data.entries);
      if (!keys.length) return false;
      keys.sort(function (a, b) {
        return (Number(data.entries[a] && data.entries[a].used) || 0) -
               (Number(data.entries[b] && data.entries[b].used) || 0);
      });
      delete data.entries[keys[0]];
      return true;
    }

    return {
      /** Свежая запись? {hit:true, entry} — used обновлён; иначе {hit:false}. */
      get: function (list, params, page, now) {
        if (disabled) return { hit: false };
        var key = listCacheKey(list, params, page);
        var data = load();
        var e = data.entries[key];
        if (!e || typeof e !== 'object') return { hit: false };
        var t = now || nowFn();
        var ts = Number(e.ts) || 0;
        if (ts <= 0 || t - ts > ttl) return { hit: false };   // stale — сеть (кнопка «Обновить»)
        e.used = t;                                            // LRU-touch
        try { if (persist) persist(LIST_CACHE_NAME, data); } catch (err) { /* touch — best-effort */ }
        return { hit: true, entry: e };
      },

      /**
       * FR-32: запись ЛЮБОЙ давности в пределах LIST_CACHE_STALE_TTL (24 ч) — для
       * мгновенного рендера stale-while-revalidate (список открывается ИЗ КЭША, даже
       * когда запись устарела). {hit:true, entry} + LRU-touch; нет записи / ts ≤ 0 /
       * старше 24 ч / выключен → {hit:false}. put/evict/trim/LRU/quota НЕ изменены.
       */
      getStale: function (list, params, page, now) {
        if (disabled) return { hit: false };
        var key = listCacheKey(list, params, page);
        var data = load();
        var e = data.entries[key];
        if (!e || typeof e !== 'object') return { hit: false };
        var t = now || nowFn();
        var ts = Number(e.ts) || 0;
        if (ts <= 0 || t - ts > LIST_CACHE_STALE_TTL) return { hit: false };   // старше 24 ч — не доверяем
        e.used = t;                                                            // LRU-touch
        try { if (persist) persist(LIST_CACHE_NAME, data); } catch (err) { /* touch — best-effort */ }
        return { hit: true, entry: e };
      },

      /** Записать страницу (trim вызывающим) + лимиты/LRU/квота. true — сохранено. */
      put: function (list, params, page, entry) {
        if (disabled || !entry) return false;
        var key = listCacheKey(list, params, page);
        var data = load();
        var t = nowFn();
        data.entries[key] = {
          ts: t, used: t,
          list: entry.list || list,
          page: parseInt(entry.page, 10) || parseInt(page, 10) || 1,
          total_pages: entry.total_pages,
          total: entry.total,
          items: entry.items || []
        };

        var limItems = maxItems, limBytes = maxBytes;
        for (var attempt = 0; attempt < 2; attempt++) {
          // 1) вытеснение записей, докидывающих сверх items-лимита (LRU по used)
          var guard = 0;
          while (countItems(data) > limItems && guard++ < 100000) {
            if (!evictOldest(data)) break;
          }
          // 2) JSON всё ещё сверх bytes-лимита — продолжайем вытеснять (LRU), пока не влезет
          guard = 0;
          while (jsonBytes(data) > limBytes && guard++ < 100000) {
            if (!evictOldest(data)) break;
          }
          try {
            if (persist) persist(LIST_CACHE_NAME, data);
            return true;
          } catch (e) {
            // квота (Storage переполнен — ТВ): урезаем лимиты вдвое и ПОВТОРЯЕМ ОДИН раз
            limItems = Math.max(1, Math.floor(limItems / 2));
            limBytes = Math.max(512, Math.floor(limBytes / 2));
          }
        }

        // второй отказ — кэш выключен на сессию; ОДИН warn (без спама, NFR-1)
        disabled = true;
        try {
          if (warnFn) warnFn('[kinorium] list cache disabled');
          else if (typeof console !== 'undefined' && console.warn) console.warn('[kinorium] list cache disabled');
        } catch (e2) { }
        return false;
      },

      /**
       * FR-28: инвалидация записей указанных списков (успех записи статуса → ['future','done'];
       * успех favorite → ['favorites','favorites_serial']). meta-счётчики плиток НЕ трогаем.
       * @return {boolean} true — что-то удалено и сохранено.
       */
      evictByLists: function (lists) {
        if (disabled || !lists || !lists.length) return false;
        var data = load();
        var changed = false;
        for (var i = 0; i < lists.length; i++) {
          for (var k in data.entries) {
            if (!Object.prototype.hasOwnProperty.call(data.entries, k)) continue;
            var e = data.entries[k];
            if (e && e.list === lists[i]) { delete data.entries[k]; changed = true; }
          }
        }
        if (!changed) return false;
        try { if (persist) persist(LIST_CACHE_NAME, data); return true; } catch (err) { return false; }
      },

      /** Кэш выключен на сессию (второй квота-отказ)? */
      isDisabled: function () { return disabled; }
    };
  }

  /**
   * Карта kid → карточка Lampa (kinorium_card_map, data-model §3.2): чтение.
   * Негатив живёт TTL_CARD_NEG (7 дней), позитив — TTL_CARD_MAP (30 дней);
   * просроченная запись удаляется из карты (как lruGet).
   */
  function cardMapGet(map, movieId, now) {
    if (!map || typeof map !== 'object') return null;
    var key = String(movieId);
    var entry = map[key];
    if (!entry || typeof entry !== 'object') return null;
    var ttl = entry.neg ? TTL_CARD_NEG : TTL_CARD_MAP;
    var ts = Number(entry.ts) || 0;
    if (now - ts > ttl) {
      delete map[key];
      return null;
    }
    return entry;
  }

  /** Карта kid → карточка Lampa: запись (LRU через lruPut; TTL зависит от негатива). */
  function cardMapSet(map, movieId, entry, now) {
    var ttl = entry && entry.neg ? TTL_CARD_NEG : TTL_CARD_MAP;
    return lruPut(map, String(movieId), entry, CAP_CARD_MAP, ttl, now);
  }

  /** Тип кандидата TMDB: 'movie' | 'tv' | null (media_type multi-search, иначе — по полям). */
  function tmdbCandidateType(r) {
    if (!r) return null;
    if (r.media_type === 'movie' || r.media_type === 'tv') return r.media_type;
    if (r.first_air_date && !r.release_date) return 'tv';
    if (r.release_date && !r.first_air_date) return 'movie';
    return null;
  }

  /** Первый токен нормализованного названия («дюна часть третья» → «дюна»). */
  function firstToken(s) {
    var t = String(s || '').split(' ');
    return t.length ? t[0] : '';
  }

  /**
   * Частичное совпадение названий (кандидат топ-5, НЕ автооткрытие):
   * - одно название является частью другого («Дюна: Часть третья» ⊃ «Дюна»);
   * - ИЛИ первый токен совпадает и совпадает не меньше половины токенов
   *   («Дюна: Часть третья» vs «Дюна 3» → первый токен «дюна», 1 из 2 токенов).
   * Совсем чужие названия («Оппенгеймер») отсекаются — порог D10.
   */
  function partialNameMatch(a, b) {
    if (!a || !b) return false;
    if (a.indexOf(b) !== -1 || b.indexOf(a) !== -1) return true;

    var ta = firstToken(a);
    if (!ta || ta !== firstToken(b)) return false;

    var sa = a.split(' ');
    var sb = b.split(' ');
    var n = Math.min(sa.length, sb.length);
    var same = 0;
    for (var i = 0; i < n; i++) {
      if (sa[i] === sb[i]) same++;
    }
    return same * 2 >= n;
  }

  /**
   * Запрос поиска TMDB для элемента списка (plan D10, редакция c1b41de):
   * ОРИГИНАЛЬНОЕ название (name_orig) — TMDB индексирует его лучше; если name_orig нет
   * (отечественные работы) — локализованное/русское name. Пусто → ''.
   */
  function tmdbSearchQuery(item) {
    if (!item) return '';
    var q = item.name_orig || item.name || item.title || '';
    return String(q).trim();
  }

  /**
   * Повторный запрос при 0 результатов (plan D10 c1b41de): по `name`, если он ОТЛИЧАЕТСЯ
   * от первого запроса. Иначе null (повторять нечего).
   */
  function tmdbRetryQuery(item) {
    if (!item) return null;
    var first = tmdbSearchQuery(item);
    var q = String(item.name || item.title || '').trim();
    return (q && q !== first) ? q : null;
  }

  /**
   * Скоринг кандидатов TMDB (multi-search) для элемента списка Кинориума
   * (plan D10 в редакции c1b41de, FR-17).
   *
   * Элемент списка: {movie_id, name, name_orig, poster_url, status, rating, year,
   *                  is_serial, is_episode};
   * кандидат TMDB:  {id, media_type, title|name, original_title|original_name,
   *                  release_date|first_air_date, popularity}.
   *
   * СИЛЬНЫЙ МАТЧ (→ автооткрытие карточки) = три условия сразу:
   *   1) точное совпадение ОРИГИНАЛЬНЫХ названий:
   *        normalizeName(item.name_orig || item.name)
   *          == normalizeName(candidate.original_title || candidate.title)
   *      (у отечественных работ name_orig === null → сравниваем по русскому name);
   *   2) ГОДЫ РАВНЫ (год кандидата — release_date/first_air_date); если item.year null —
   *      НЕ сильный матч (кандидат уходит в топ-5);
   *   3) совпадение типа (is_serial ↔ tv, иначе movie).
   * Частичное совпадение названия / original_title — кандидат. Русское совпадение
   * (item.name ↔ candidate.title) — кандидат с бонусом, но НЕ автооткрытие.
   * Год ±1 — бонус, не фильтр. Tie-break — популярность.
   * Несовпадение ИЗВЕСТНОГО типа — отказ (кандидат отбрасывается).
   *
   * Возвращает массив {candidate, score, exact, ruExact, yearEqual, yearNear, typeMatch,
   * strong} по убыванию score.
   */
  function scoreTmdbCandidates(item, results) {
    var out = [];
    if (!item || !results || !results.length) return out;

    // оригинальное название (приоритет name_orig; у отечественных null → русское name)
    var itemName = normalizeName(item.name_orig || item.name || item.title || '');
    var itemRuName = normalizeName(item.name || item.title || '');
    if (!itemName) return out;

    var itemSerial = !!item.is_serial;
    var itemYear = (item.year === null || item.year === undefined) ? null : parseInt(item.year, 10);
    if (itemYear !== null && isNaN(itemYear)) itemYear = null;

    for (var i = 0; i < results.length; i++) {
      var r = results[i];
      if (!r || r.id === null || r.id === undefined) continue;

      var type = tmdbCandidateType(r);
      // жёсткий фильтр типа: только когда тип кандидата ИЗВЕСТЕН (иначе — не мешаем)
      var typeMatch = (type === null) ? null : ((type === 'tv') === itemSerial);
      if (typeMatch === false) continue;

      var candOrig = normalizeName(r.original_title || r.original_name || r.title || r.name || '');
      var candRu = normalizeName(r.title || r.name || '');
      var exact = itemName !== '' && candOrig !== '' && candOrig === itemName;
      var ruExact = !exact && itemRuName !== '' && candRu !== '' && candRu === itemRuName;
      var partial = !exact && !ruExact && ((candOrig !== '' && partialNameMatch(itemName, candOrig))
                                        || (candRu !== '' && partialNameMatch(itemRuName, candRu)));
      if (!exact && !ruExact && !partial) continue;       // порог D10: без совпадения — не кандидат

      var rYear = getYear(r);
      var yearEqual = (itemYear !== null && rYear !== null && itemYear === rYear);
      var yearNear = !yearEqual && (itemYear !== null && rYear !== null && Math.abs(itemYear - rYear) <= 1);

      var score = 0;
      if (exact) score += 6;                       // точное совпадение оригинального названия
      else if (ruExact) score += 4;                // совпало русское название — кандидат, не авто
      else score += 2;                             // частичное
      if (typeMatch === true) score += 3;
      if (yearEqual) score += 3;                   // равные годы — условие сильного матча
      else if (yearNear) score += 2;               // год ±1 — бонус, не фильтр
      score += Math.min(200, Number(r.popularity) || 0) / 1000;   // tie-break — популярность

      out.push({
        candidate: r,
        score: score,
        exact: exact,
        ruExact: ruExact,
        yearEqual: yearEqual,
        yearNear: yearNear,
        typeMatch: typeMatch,
        // сильный матч = оригинальное название + равные годы + совпадение типа
        strong: exact && yearEqual && typeMatch === true
      });
    }

    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }

  /**
   * Лучший кандидат TMDB ИЛИ null (чистая функция, plan D10 c1b41de).
   * Ровно ОДИН сильный матч (оригинальное название + равные годы + тип) → автооткрытие;
   * ноль (только частичные/русские совпадения, либо item.year null) или несколько
   * (неоднозначно) → null — решение («топ-5»/Noty) принимает браузерная часть.
   */
  function pickBestTmdb(item, results) {
    var scored = scoreTmdbCandidates(item, results);
    var strong = [];
    for (var i = 0; i < scored.length; i++) {
      if (scored[i].strong) strong.push(scored[i]);
    }
    if (strong.length !== 1) return null;
    return strong[0].candidate;
  }

  /**
   * Элемент списка Кинориума → объект карточки ядра Lampa (шаблон `card`, app.min.js).
   * ВАЖНО (проверено в app.min.js): конструктор Card вызывает
   *   Arrays.extend(data, {title: data.name, original_title: data.original_name, release_date: data.first_air_date}),
   * а Arrays.extend НЕ перезаписывает уже заданные поля — поэтому даём И title, И name
   * (иначе title затёрся бы undefined) и год в release_date (из него Card берёт
   * release_year для .card__age). poster_path НЕ задаём: ядро склеивает его с базой
   * TMDB-изображений, а у нас полный URL CDN Кинориума → поле `poster`.
   * Поля kinorium_* — наши (ядро их игнорирует): kinorium_item — исходный элемент
   * прокси (movie_id/name/year/is_serial/…) для маппинга и бейджей.
   */
  function kinoriumCardObject(item, list) {
    var year = (item.year === null || item.year === undefined) ? null : parseInt(item.year, 10);
    var rating = (item.rating === null || item.rating === undefined) ? null : parseInt(item.rating, 10);
    return {
      kinorium_id: item.movie_id,
      kinorium_list: list,
      kinorium_item: item,
      kinorium_rating: (rating === null || isNaN(rating)) ? null : rating,
      kinorium_serial: !!item.is_serial,
      name: item.name || '',
      title: item.name || '',
      poster: item.poster_url || '',
      release_date: (year !== null && !isNaN(year)) ? String(year) : ''
    };
  }

  /**
   * Части бейджа ячейки сетки (v2.29; горячий фикс 28.12.2026 «бейджи надёжные»):
   * «★<rating>» и/или «сериал». ЧИСТАЯ функция — покрыта юнит-тестами (lists.test.js).
   * Приоритет источников (задача координатора, п.B):
   *   1) itemLike.kinorium_item — СЫРОЙ элемент прокси (всегда присутствует в нашем
   *      объекте карточки, kinoriumCardObject);
   *   2) itemLike.kinorium_rating / itemLike.kinorium_serial — top-level fallback;
   *   3) вызывающий (kinoriumDecorateCard) дополнительно пробует card.data /
   *      card.card_data (ядро: Card.data app.min.js:63296, DOM-свойство :63316).
   * Возвращает массив строк (возможен пустой) — вызывающий склеивает через ' · '.
   */
  function buildBadgeParts(itemLike) {
    if (!itemLike || typeof itemLike !== 'object') return [];
    var raw = itemLike.kinorium_item || itemLike;
    var rating = raw.rating;
    if (rating === null || rating === undefined || rating === '') rating = itemLike.kinorium_rating;
    var serial = raw.is_serial;
    if (serial === null || serial === undefined) serial = itemLike.kinorium_serial;
    var parts = [];
    var r = parseInt(rating, 10);
    if (!isNaN(r) && r > 0) parts.push('★' + r);
    if (serial) parts.push('сериал');
    return parts;
  }

  /**
   * FR-19/D13 — постеры сетки списков из TMDB через ядро. ЧИСТЫЕ функции (тесты: lists.test.js).
   *
   * Ядровое выражение построения постера (app.min.js, md5 70d8e0bbcd69633d37d744c5df2b46a1):
   *   - category-карточка сетки: :63755 `else if (data.poster_path) src = Api.img(data.poster_path)`
   *     — БЕЗ аргумента размера (5-я ветка `data.poster` — наш CDN URL Кинориума);
   *   - Api.img → img$1 (:17710-17716): размер = НАСТРОЙКА ПОЛЬЗОВАТЕЛЯ Storage.field('poster_size'),
   *     путь 't/p/<размер>/' + src;
   *   - TMDB$1.image (:14850-14853): уважает Storage.proxy_tmdb + tmdb_proxy_image.
   * Поэтому w500 НЕ хардкодим (D13 «размер сверить с ядровыми category-карточками» — ядро само
   * берёт poster_size пользователя) — зовём Lampa.Api.img(poster_path).
   */

  /**
   * FR-19: постер ячейки из кэша. @return {string|null} URL — ТОЛЬКО для свежего позитива
   * с poster_path; негатив (NFR-10) и запись без poster_path (старая запись валидна —
   * data-model §3.2, резолв при следующем открытии) → null — ячейка остаётся на CDN (NFR-1).
   * @param element — обёртка kinoriumCardObject (или сырой item прокси — совместимость);
   * @param cardMap — сырая карта kinorium_card_map (TTL применяет cardMapGet);
   * @param imageFn — ядровый хелпер (Lampa.Api.img); не функция → null (dual-mode fallback).
   */
  function kinoriumPosterFor(element, cardMap, imageFn, now) {
    if (!element || typeof imageFn !== 'function') return null;
    var raw = element.kinorium_item || element;
    var kid = element.kinorium_id || raw.movie_id;
    if (!kid) return null;
    var entry = cardMapGet(cardMap, kid, now || Date.now());
    if (!entry || entry.neg || !entry.poster_path) return null;
    try { return imageFn(entry.poster_path) || null; } catch (e) { return null; }
  }

  /**
   * FR-19/NFR-1: установить src постера с fallback на CDN. Card.build ядра (:63437-63440)
   * при ошибке img подменяет src на img_broken.svg — при недоступном image.tmdb.org
   * пользователь потерял бы даже CDN-постер. Поэтому onerror подменяем своим: единичное
   * восстановление CDN-src (guard __kinoriumCdnRestored — без петли, если CDN тоже битый).
   */
  function kinoriumSetImgSrc(img, url, cdnUrl) {
    if (!img) return;
    img.onerror = function () {
      if (cdnUrl && !img.__kinoriumCdnRestored) {
        img.__kinoriumCdnRestored = true;
        img.src = cdnUrl;
      }
    };
    img.src = url;
  }

  /**
   * FR-19: план резолва страницы (ЧИСТАЯ): три группы.
   *  - cached:  свежий позитив с poster_path — сеть не нужна, только собрать URL;
   *  - skip:    свежий негатив (NFR-10 — 7 дней: не ищем, НЕ подменяем);
   *  - resolve: всё остальное (промах / просрочка / позитив без poster_path).
   * cardMapGet сам применяет TTL (негатив — TTL_CARD_NEG, позитив — TTL_CARD_MAP).
   * Элементы без kid игнорируются.
   */
  function planPosterBatch(elements, cardMap, now) {
    var out = { cached: [], skip: [], resolve: [] };
    var t = now || Date.now();
    (elements || []).forEach(function (element) {
      var raw = (element && element.kinorium_item) ? element.kinorium_item : element;
      var kid = (element && element.kinorium_id) || (raw && raw.movie_id);
      if (!kid) return;
      var entry = cardMapGet(cardMap, kid, t);
      if (entry && entry.neg) { out.skip.push(kid); return; }
      if (entry && entry.poster_path) {
        out.cached.push({ kid: kid, posterPath: entry.poster_path, element: element });
        return;
      }
      out.resolve.push({ kid: kid, element: element });
    });
    return out;
  }

  /**
   * FR-19: подмена TMDB-постером отрендеренной карточки (target — card ядра {data, render}
   * либо data-объект). Чиста относительно ядра: DOM приходит от вызывающего.
   * @return {boolean} подмена случилась (false → остаётся CDN, NFR-1).
   */
  function applyTmdbPoster(target, cardMap, imageFn, now) {
    try {
      if (!target) return false;
      var element = target.data || target;
      var url = kinoriumPosterFor(element, cardMap, imageFn, now);
      if (!url) return false;
      var root = (target.render && target.render(true)) || null;
      var img = root && root.querySelector ? root.querySelector('.card__img') : null;
      if (!img) return false;
      kinoriumSetImgSrc(img, url, element.poster || null);
      return true;
    } catch (e) { return false; }
  }

  /* ---------- FR-20/D14 + FR-21/D15 + FR-24/D17: годовой фильтр, сортировка и тип «Буду смотреть» ---------- */

  /**
   * Состояние параметров экрана списка — МОДУЛЬНОЕ (FR-21 п.4): list → {years, order, type}.
   * НЕ персистится: свежее открытие с плиток (в object НЕТ ключей years_min/years_max/order/
   * type) → дефолты (date, без лет, all) + сброс модульного состояния; Activity.replace шлёт
   * явные параметры (ключи ВСЕГДА присутствуют, в т.ч. null) → новый instance синхронизирует из них.
   */
  var kinoriumListState = {};

  function kinoriumListDefaults() {
    return { years: null, order: 'date', type: 'all' };
  }

  /** FR-20/FR-21/FR-24: состояние для компонента из объекта activity (или дефолты + сброс). */
  function kinoriumListStateFor(list, object) {
    var viaReplace = !!(object && ('years_min' in object || 'years_max' in object || 'order' in object || 'type' in object));
    if (viaReplace) {
      kinoriumListState[list] = {
        years: kinoriumReadYears(object),
        order: kinoriumReadOrder(object),
        type: kinoriumReadType(object)
      };
    } else {
      kinoriumListState[list] = kinoriumListDefaults();
    }
    return kinoriumListState[list];
  }

  /** FR-20/FR-21/FR-24: патч модульного состояния (только поля из patch); возвращает состояние. */
  function kinoriumApplyListState(list, patch) {
    var cur = kinoriumListState[list] || kinoriumListDefaults();
    kinoriumListState[list] = {
      years: ('years' in patch) ? patch.years : cur.years,
      order: ('order' in patch) ? patch.order : cur.order,
      type: ('type' in patch) ? patch.type : cur.type
    };
    return kinoriumListState[list];
  }

  /**
   * Параметры для Activity.replace: ВСЕ состояния + явные null/'date'/'all' при сбросе
   * (replace СЛИВАЕТ поля в текущий object — app.min.js:56579-56590 `for (var i in replace)`,
   * поэтому пропущенные ключи оставили бы старые значения).
   */
  function kinoriumReplaceParams(list, state) {
    return {
      url: '',
      component: 'kinorium_list',
      list: list,
      page: 1,
      title: kinoriumListTitle(list, state),
      years_min: (state.years && typeof state.years.min === 'number') ? state.years.min : null,
      years_max: (state.years && typeof state.years.max === 'number') ? state.years.max : null,
      order: (ORDER_VALUES.indexOf(state.order) >= 0) ? state.order : 'date',
      type: (TYPE_VALUES.indexOf(state.type) >= 0) ? state.type : 'all'
    };
  }


  var core = {
    KINORIUM_VERSION: KINORIUM_VERSION,
    STATUSES: STATUSES,
    DAY_MS: DAY_MS,
    TTL_MAP: TTL_MAP,
    TTL_NEG: TTL_NEG,
    TTL_MOVIE: TTL_MOVIE,
    TTL_SENT: TTL_SENT,
    CAP_MAP: CAP_MAP,
    CAP_MOVIE: CAP_MOVIE,
    CAP_SENT: CAP_SENT,
    TTL_STATUS: TTL_STATUS,
    CAP_STATUS: CAP_STATUS,
    normalizeName: normalizeName,
    getYear: getYear,
    pickBestMatch: pickBestMatch,
    buildStatusPayload: buildStatusPayload,
    buildLoginPayload: buildLoginPayload,
    cacheKey: cacheKey,
    needSend: needSend,
    lruPut: lruPut,
    lruGet: lruGet,
    statusLabel: statusLabel,
    startScoreAction: startScoreAction,
    // v2.29 — списки Кинориума (чистое ядро; client/test/lists.test.js)
    LISTS: LISTS,
    LISTS_PERPAGE: LISTS_PERPAGE,
    LIST_TITLES: LIST_TITLES,
    TTL_LISTS_META: TTL_LISTS_META,
    TTL_META_REFRESH: TTL_META_REFRESH,
    TTL_CARD_MAP: TTL_CARD_MAP,
    TTL_CARD_NEG: TTL_CARD_NEG,
    CAP_CARD_MAP: CAP_CARD_MAP,
    listTitle: listTitle,
    // FR-33 — визуальная тема плиток списков (чистая; specs/001-tile-visuals)
    kinoriumTileTheme: kinoriumTileTheme,
    kinoriumTileNode: kinoriumTileNode,
    // FR-34 — варианты набора настроек по авторизации (чистая; specs/002-settings-trim)
    kinoriumSettingsVariant: kinoriumSettingsVariant,
    isCollectionList: isCollectionList,
    normalizeListsParams: normalizeListsParams,
    buildListsPath: buildListsPath,
    listsMetaGet: listsMetaGet,
    listsMetaSet: listsMetaSet,
    // FR-30 — stale-while-revalidate количеств на плитках экрана выбора (чистые)
    listsMetaEntry: listsMetaEntry,
    listsMetaPlan: listsMetaPlan,
    listsMetaInvalidate: listsMetaInvalidate,
    // v2.29 FR-28/D21 — клиентский кэш страниц списков (чистые; createListCache — фабрика)
    LIST_CACHE_TTL: LIST_CACHE_TTL,
    LIST_CACHE_STALE_TTL: LIST_CACHE_STALE_TTL,
    LIST_CACHE_MAX_ITEMS: LIST_CACHE_MAX_ITEMS,
    LIST_CACHE_MAX_BYTES: LIST_CACHE_MAX_BYTES,
    LIST_CACHE_ITEM_FIELDS: LIST_CACHE_ITEM_FIELDS,
    listCacheTrimItem: listCacheTrimItem,
    listCacheFilterKey: listCacheFilterKey,
    listCacheKey: listCacheKey,
    createListCache: createListCache,
    // FR-32 — stale-while-revalidate содержимого списков (чистая план-функция)
    kinoriumListPlan: kinoriumListPlan,
    // v2.29 FR-29/D22 — режим стороннего клиента: база прокси (чистая)
    KINORIUM_LOCAL_ROOT: KINORIUM_LOCAL_ROOT,
    kinoriumApiRoot: kinoriumApiRoot,
    cardMapGet: cardMapGet,
    cardMapSet: cardMapSet,
    tmdbCandidateType: tmdbCandidateType,
    partialNameMatch: partialNameMatch,
    tmdbSearchQuery: tmdbSearchQuery,
    tmdbRetryQuery: tmdbRetryQuery,
    scoreTmdbCandidates: scoreTmdbCandidates,
    pickBestTmdb: pickBestTmdb,
    kinoriumCardObject: kinoriumCardObject,
    buildBadgeParts: buildBadgeParts,
    // v2.29 FR-19/D13 — постеры сетки из TMDB (чистые функции)
    planPosterBatch: planPosterBatch,
    kinoriumPosterFor: kinoriumPosterFor,
    applyTmdbPoster: applyTmdbPoster,
    // v2.29 FR-20/D14 — фильтр годов «Буду смотреть» (чистые функции)
    YEAR_FILTERS: YEAR_FILTERS,
    yearDecadeRange: yearDecadeRange,
    yearFilterLabel: yearFilterLabel,
    kinoriumYearBound: kinoriumYearBound,
    kinoriumReadYears: kinoriumReadYears,
    // v2.29 FR-21/D15 — сортировка по годам (чистые функции)
    ORDER_VALUES: ORDER_VALUES,
    ORDER_FILTERS: ORDER_FILTERS,
    kinoriumReadOrder: kinoriumReadOrder,
    kinoriumListTitle: kinoriumListTitle,
    isRightEdge: isRightEdge,
    // v2.29 FR-23/D17 — двухуровневое правое меню + конец-сетки триггер (чистые функции)
    drawerFilterLabel: drawerFilterLabel,
    drawerOrderLabel: drawerOrderLabel,
    buildDrawerModel: buildDrawerModel,
    appendMenuTile: appendMenuTile,
    // live-баг 7 — прокрутка панели за фокусом (чистая)
    kinoriumDrawerScrollIntoView: kinoriumDrawerScrollIntoView,
    // v2.29 FR-24/D17 — фильтр типа «фильм/сериал» (чистые функции)
    TYPE_VALUES: TYPE_VALUES,
    TYPE_FILTERS: TYPE_FILTERS,
    kinoriumReadType: kinoriumReadType,
    typeShortLabel: typeShortLabel,
    kinoriumListStateFor: kinoriumListStateFor,
    kinoriumApplyListState: kinoriumApplyListState,
    kinoriumListDefaults: kinoriumListDefaults,
    kinoriumReplaceParams: kinoriumReplaceParams
  };

  // dual-mode: под node (node --test) отдаём чистое ядро и не трогаем window/Lampa
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
    return;
  }

  /* ================= БРАУЗЕР (Lampa 3.4.7) ================= */

  if (typeof window === 'undefined') return;
  if (window.__kinorium) return;   // защита от повторной загрузки
  window.__kinorium = true;

  /* ---------- свой диалог оценки (вместо ядрового L.Select) ----------
   * Ядровой L.Select регистрируется в Controller/Navigator: после выбора ломается
   * стек контроллеров — фокус не возвращается на карточку и клавиши «умирают»
   * (работает только Enter); в этой среде панель (.selectbox__content, left:100%)
   * может и вовсе отрендериться за экраном — диалог невидим, оценка уходит вслепую.
   * Решение: изолированный оверлей со своим классом и своим CSS (kinRateInjectCss) —
   * не трогает Controller/Navigator/body ядра, поэтому фокус не покидает карточку и
   * клавиши работают сразу после выбора. Клавиши ловим в capture-фазе (пока диалог
   * открыт — глотаем все keydown, карточка не реагирует), закрытие детерминированное
   * (DOM + слушатель), одновременно не более одного экземпляра (__kinRateClose).
   */
  var KINORIUM_PLUGIN_VERSION = '2.33 (FR-36: центрирование выбора списков)';
  var rateBusy = false;          // защита manualRate от гонки/повторного триггера
  var __kinRateClose = null;     // функция полного закрытия активного диалога
  var __kinRateMuteUntil = 0;    // до этого момента глушим повторы Enter/Space после закрытия
  var __kinRateCooldownUntil = 0; // до этого момента manualRate игнорирует ЛЮБЫЕ вызовы (анти-reopen)

  try {
    if (window.console && console.log) console.log('[kinorium] plugin v' + KINORIUM_PLUGIN_VERSION);
  } catch (e) { }

  function kinRateInjectCss() {
    if (window.__kinRateCss) return;
    window.__kinRateCss = true;
    try {
      // палитра/размеры — как у ядрового selectbox Lampa (.selectbox__content #262829,
      // ширина 35%, .selectbox-item.focus #353535), но на своих классах
      var css = [
        '.kinorium-rate-dialog{position:fixed;top:0;right:0;bottom:0;left:0;z-index:100000}',
        '.kinorium-rate-dialog__layer{position:absolute;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.55);-webkit-backdrop-filter:blur(.4em);backdrop-filter:blur(.4em)}',
        '.kinorium-rate-dialog__panel{position:absolute;top:0;right:0;height:100%;width:35%;min-width:320px;background:#262829;display:-webkit-box;display:-webkit-flex;display:flex;-webkit-box-orient:vertical;-webkit-box-direction:normal;-webkit-flex-direction:column;flex-direction:column;box-shadow:-6px 0 30px rgba(0,0,0,.45)}',
        '.kinorium-rate-dialog__head{-webkit-flex-shrink:0;flex-shrink:0;padding:2em 2em .5em}',
        '.kinorium-rate-dialog__title{font-size:2.2em;font-weight:300;color:#fff;line-height:1.2}',
        '.kinorium-rate-dialog__list{-webkit-box-flex:1;-webkit-flex-grow:1;flex-grow:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding-bottom:1.5em}',
        '.kinorium-rate-item{padding:1.5em 2em;font-size:1.3em;line-height:1.3;color:rgba(255,255,255,.85);cursor:pointer}',
        '.kinorium-rate-item.focus{background-color:#353535}'
      ].join('');
      var st = document.createElement('style');
      st.setAttribute('data-kinorium', 'rate-dialog');
      st.appendChild(document.createTextNode(css));
      (document.head || document.documentElement).appendChild(st);
    } catch (e) { }
  }

  function showRateDialog(title, items, onPick) {
    kinRateInjectCss();
    // гарантия «ровно один диалог»: если предыдущий не закрылся — закрываем полностью
    if (__kinRateClose) { try { __kinRateClose(); } catch (e) { } __kinRateClose = null; }

    var openFlag = true;
    var idx = 0;
    for (var i = 0; i < items.length; i++) {
      if (items[i].selected) { idx = i; break; }
    }

    var $root = window.$(
      '<div class="kinorium-rate-dialog">' +
      '<div class="kinorium-rate-dialog__layer"></div>' +
      '<div class="kinorium-rate-dialog__panel">' +
      '<div class="kinorium-rate-dialog__head"><div class="kinorium-rate-dialog__title"></div></div>' +
      '<div class="kinorium-rate-dialog__list"></div>' +
      '</div></div>');
    $root.find('.kinorium-rate-dialog__title').text(title);
    var $list = $root.find('.kinorium-rate-dialog__list');

    function els() { return $list.children(); }
    function setIdx(n) {
      idx = n;
      els().removeClass('focus');
      var el = els()[n];
      if (el) window.$(el).addClass('focus');
      try { if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' }); } catch (e) { }
    }
    function pick(n) {
      var it = items[n];
      try { console.log('[kinorium] rate: pick ' + n + ' (' + (it && it.title) + ')'); } catch (x) { }
      close();
      onPick(it);
    }

    items.forEach(function (it, n) {
      var $item = window.$('<div class="kinorium-rate-item"><span class="kinorium-rate-item__title"></span></div>');
      $item.find('.kinorium-rate-item__title').text(it.title);
      if (n === idx) $item.addClass('focus');
      $item.on('mouseenter', function () { if (openFlag) setIdx(n); });
      $item.on('click', function () { if (openFlag) pick(n); });
      $list.append($item);
    });

    // клик по тёмному слою — отмена
    $root.find('.kinorium-rate-dialog__layer').on('click', function () { if (openFlag) close(); });

    function isActivation(k, kc) {
      return k === 'Enter' || k === ' ' || kc === 13 || kc === 32;
    }

    function onKey(e) {
      if (!openFlag) return;
      var k = e.key;
      var kc = e.keyCode || e.which || 0;
      // автоповтор (удержание клавиши) не считаем выбором — точная проверка e.repeat,
      // без временных окон (окно GRACE съедало честный быстрый повторный Enter)
      if (isActivation(k, kc) && e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      var handled = true;
      if (k === 'ArrowUp' || k === 'Up' || kc === 38) setIdx(Math.max(0, idx - 1));
      else if (k === 'ArrowDown' || k === 'Down' || kc === 40) setIdx(Math.min(items.length - 1, idx + 1));
      else if (isActivation(k, kc)) pick(idx);
      // закрытие: Esc + «назад» разных ТВ-платформ (webOS 461, Android 4, Xiaomi 10009, Backspace)
      else if (k === 'Escape' || k === 'Esc' || kc === 27 || kc === 8 || kc === 461 || kc === 4 || kc === 10009) close();
      else handled = false;   // неизвестная клавиша — не мешаем ядру/платформе
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      } else {
        try { console.log('[kinorium] rate: unhandled key key=' + k + ' keyCode=' + kc); } catch (x) { }
      }
    }

    // после закрытия глушим повторы activation-клавиш: ядро Lampa (window keydown →
    // Controller.enter()) иначе повторно активирует звёздочку — «окно возвращается»
    function onKeyMuted(e) {
      if (Date.now() > __kinRateMuteUntil) {
        document.removeEventListener('keydown', onKeyMuted, true);
        return;
      }
      var kc = e.keyCode || e.which || 0;
      if (isActivation(e.key, kc)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }

    function close() {
      if (!openFlag) return;
      openFlag = false;
      if (__kinRateClose === close) __kinRateClose = null;
      document.removeEventListener('keydown', onKey, true);
      $root.off();
      $root.remove();
      // глушение повторов на ~800 мс (double-tap / key repeat не должны снова открыть)
      __kinRateMuteUntil = Date.now() + 800;
      document.addEventListener('keydown', onKeyMuted, true);
      // анти-reopen: любые повторные вызовы manualRate (key-repeat/hover/ядро) игнорируем 1.5 с
      __kinRateCooldownUntil = Date.now() + 1500;
      try { console.log('[kinorium] rate: dialog closed'); } catch (x) { }
    }
    __kinRateClose = close;

    document.addEventListener('keydown', onKey, true);
    window.$(document.body).append($root);
    try { console.log('[kinorium] rate: dialog open, items=' + items.length); } catch (x) { }
  }

  var L = window.Lampa;            // будет проверен в boot()
  var state = {
    notyShown: false               // Noty — не чаще 1 раза за сессию (FR-10)
  };

  /* ---------- настройки (данные из Storage; keys — data-model §2.1) ---------- */

  function isOn(v) {
    return v === true || v === 'true' || v === 1 || v === '1';
  }

  function cfg(name, def) {
    try { return L.Storage.get(name, def); } catch (e) { return def; }
  }

  function sEnabled() { return isOn(cfg('kinorium_enabled', true)); }
  function sShowRating() { return isOn(cfg('kinorium_show_rating', true)); }

  /**
   * Есть ли локальная авторизация УСТРОЙСТВА (stateless-режим): cookie auth,
   * полученная при входе и лежащая в Lampa.Storage этого браузера. Без неё
   * data-эндпоинты прокси ответят 401 auth_required → UI Кинориума скрыт (тихий режим).
   */
  function hasLocalAuth() {
    var v = cfg('kinorium_auth', '');
    if (!v || typeof v !== 'string' || v.length === 0) return false;
    // sanity-проверка (фикс 25.12.2026): настоящая cookie — urlencoded JSON (%7B…)
    // или сырой JSON ({…). Мусор (например delete-cookie 'deleted', которая могла
    // сохраниться при входе до фикса ExtractAuthCookie) считаем отсутствием авторизации
    // → тихий режим вместо 502 need_auth на каждой записи.
    var c = v.charAt(0);
    return (c === '%' || c === '{') && v.length > 20;
  }

  /**
   * FR-34/NFR-3: стирание cookie устройства («Выйти» и auth_expired). Live-проверка
   * 29.12.2026 (ядро Lampa 3.4.7): `Lampa.Storage.remove` — ПОЛНЫЙ no-op (не чистит
   * ни in-memory map, ни localStorage), а `Storage.get` читает in-memory map
   * (загруженную на старте). Поэтому стираем в два шага (best-effort, NFR-1):
   *  1) `Storage.set(key, '')` — обнуляет in-memory map (и raw на время шага 2);
   *  2) прямой `localStorage.removeItem` — чистит персистентное хранилище,
   *     иначе после перезагрузки cookie «вернётся» из старого состояния.
   */
  function kinoriumWipeAuth() {
    try { L.Storage.set('kinorium_auth', ''); } catch (er) { }
    try { L.Storage.set('kinorium_auth_fp', ''); } catch (er) { }
    try {
      if (window.localStorage) {
        window.localStorage.removeItem('kinorium_auth');
        window.localStorage.removeItem('kinorium_auth_fp');
      }
    } catch (er) { }
  }
  function sTrigger() {
    // v2.24 — триггер viewed удалён по запросу пользователя: дефолт и fallback = 'start'
    // (старое значение 'viewed', лежащее в Storage пользователя, тоже даёт 'start').
    var t = cfg('kinorium_trigger', 'start');
    return (t === 'start' || t === 'manual') ? t : 'start';
  }

  function storageGetJson(name, def) {
    try {
      var v = L.Storage.get(name, def);
      if (v && typeof v === 'object') return v;
      if (typeof v === 'string') {
        var p = JSON.parse(v);
        if (p && typeof p === 'object') return p;
      }
      return def;
    } catch (e) { return def; }
  }

  function storageSetJson(name, obj) {
    try { L.Storage.set(name, obj); } catch (e) { /* Storage переполнен — работаем без кэшей (contracts §7.1) */ }
  }

  /**
   * FR-30: инвалидация меты количеств при мутациях списков (те же множества, что у
   * kinoriumListCache.evictByLists): запись → {total: старое, ts: 0} — плитка сразу
   * покажет старое число, при следующем открытии listsMetaPlan даст 'bg' (фоновое
   * обновление). Best-effort: сбой Storage НЕ ломает мутацию (NFR-1, кэш — оптимизация).
   */
  function kinoriumInvalidateListsMeta(lists) {
    try {
      var meta = storageGetJson('kinorium_lists_meta', {});
      for (var i = 0; i < lists.length; i++) listsMetaInvalidate(meta, lists[i]);
      storageSetJson('kinorium_lists_meta', meta);
    } catch (e) { /* best-effort (contracts §7.1) */ }
  }

  /**
   * FR-34 (T020): ОБЩАЯ таблица определений параметров компонента 'kinorium'
   * (имя → {param, field, onRender?}). initSettings(variant) регистрирует ТОЛЬКО
   * параметры из variant (kinoriumSettingsVariant); таблица — источник определений.
   * Изменения FR-34: title-параметр kinorium_login_title УДАЛЁН; у email/password/
   * кнопок/статуса field БЕЗ description (имя самодостаточно — дубли убраны);
   * добавлен kinorium_logout_button («Выйти»). Значения/обработчики существующих
   * параметров (enabled/show_rating/trigger/reset_cache/proxy_base) НЕ изменены.
   */
  function kinoriumSettingsDefs() {
    return {
      kinorium_enabled: {
        param: { name: 'kinorium_enabled', type: 'trigger', values: { true: 'Включено', false: 'Выключено' }, default: 'true' },
        field: { name: 'Интеграция Кинориум', description: 'Общий выключатель интеграции с Кинориумом' }
      },
      kinorium_show_rating: {
        param: { name: 'kinorium_show_rating', type: 'trigger', values: { true: 'Показывать', false: 'Скрыть' }, default: 'true' },
        field: { name: 'Рейтинг на карточке', description: 'Рейтинг, статус и кнопка оценки на карточке фильма' }
      },
      kinorium_trigger: {
        param: {
          name: 'kinorium_trigger', type: 'select',
          values: { start: 'При нажатии «Смотреть»', manual: 'Только вручную' },
          default: 'start'
        },
        field: { name: 'Автостатус' }
      },
      // W1 (ревью 25.12.2026): у input ядро (update$3) показывает СОХРАНЁННОЕ значение только
      // если values[name] — СТРОКА (values: '' → видно введённое); values: {} → всегда
      // placeholder. Поэтому у «обычных» input values: '' (значение видно),
      // у пароля — осознанно values: {} (введённый пароль НЕ показывается открытым текстом).
      kinorium_reset_cache: {
        param: { name: 'kinorium_reset_cache', type: 'button' },
        field: { name: 'Сбросить кэш маппинга', description: 'Забыть сохранённые соответствия фильмов Кинориуму и карточки Lampa' }
      },

      /* --- Вход в Кинориум (POST /kinorium/login; stateless: cookie хранится НА УСТРОЙСТВЕ) ---
       * Сервер ничего не сохраняет: полученное cookie-значение плагин кладёт в
       * Lampa.Storage('kinorium_auth') этого браузера и несёт в заголовке X-Kinorium-Auth.
       * Пароль НЕ хранится: одноразово уходит на сервер и затирается в Storage сразу
       * после успешного входа (см. doKinoriumLogin). Email — не секрет, хранится.
       * FR-34: title-строка «Вход в Кинориум» удалена; описания email/password/кнопок/
       * статуса убраны как дубли (имя поля самодостаточно). */
      kinorium_login_email: {
        param: {
          name: 'kinorium_login_email', type: 'input', values: '',   // W1: '' → введённый email ВИДЕН
          default: '', placeholder: 'email от Кинориума'
        },
        field: { name: 'Email' }
      },
      kinorium_login_password: {
        param: {
          // W1 (ревью 25.12.2026): values: {} — ОСОЗНАННО: поле пароля намеренно НЕ показывает
          // введённое значение (всегда placeholder) — пароль не «светится» открытым текстом в UI
          name: 'kinorium_login_password', type: 'input', values: {},
          default: '', placeholder: 'пароль'
        },
        field: { name: 'Пароль' }
      },
      kinorium_login_button: {
        param: { name: 'kinorium_login_button', type: 'button' },
        field: { name: 'Войти в Кинориум' }
      },
      kinorium_login_status: {
        param: { name: 'kinorium_login_status', type: 'static', values: {}, default: '' },
        field: { name: 'Статус Кинориум' },
        onRender: function (item) { renderLoginStatus(item); }
      },
      // FR-34 (T022): кнопка «Выйти» — только в authed-наборе (ветка btnListener:
      // Storage.remove auth/fp + kinoriumReconfigureSettings + Noty)
      kinorium_logout_button: {
        param: { name: 'kinorium_logout_button', type: 'button' },
        field: { name: 'Выйти' }
      },

      // FR-29/D22: режим стороннего клиента — адрес прокси (пусто = авто/same-origin).
      // Публичные домены в коде НЕ хардкодим (репозиторий публичный): на инстансе без
      // модуля пользователь указывает адрес прокси вручную (подсказка Noty при старте).
      kinorium_proxy_base: {
        param: {
          name: 'kinorium_proxy_base', type: 'input', values: '',   // W1: '' → введённое значение ВИДНО
          default: '', placeholder: 'https://<proxy-host>/kinorium'
        },
        field: {
          name: 'Адрес прокси Кинориума',
          description: 'Режим стороннего клиента: адрес прокси, если на этом инстансе нет модуля Kinorium. Пусто — автоматически (тот же инстанс)'
        }
      }
    };
  }

  /* FR-34: кнопка «Выйти»/«Войти»/«Сбросить кэш» — Params.listener.follow('button')
   * биндится ОДИН раз за сессию (reconfigure зовёт initSettings повторно — дублей
   * хендлеров быть не должно). */
  var __kinButtonListenerBound = false;

  /** FR-34: биндинг button-слушателя (идемпотентный: один раз за сессию плагина). */
  function kinoriumBindButtonListener() {
    if (__kinButtonListenerBound) return;
    try {
      // Клик по button-параметру: ядро шлёт 'button' {name} через Params.listener
      // (Lampa.Params.listener — W1; Settings.listener — фолбэк на случай отличия версий)
      var btnListener = (L.Params && L.Params.listener) ? L.Params.listener
                      : ((L.Settings && L.Settings.listener) ? L.Settings.listener : null);
      if (!btnListener) return;   // listener недоступен — не фиксируем bound, повторим при следующем initSettings
      btnListener.follow('button', function (e) {
        if (e && e.name === 'kinorium_reset_cache') {
          try { L.Storage.remove('kinorium_id_map'); } catch (er) { }
          storageSetJson('kinorium_id_map', {});
          // v2.29 (data-model §3.2): сброс чистит ТАКЖЕ карту kid → карточка Lampa
          // (kinorium_card_map), иначе повторное открытие списка вернёт старую карточку TMDB.
          try { L.Storage.remove('kinorium_card_map'); } catch (er) { }
          storageSetJson('kinorium_card_map', {});
          // FR-19: сессионные карты постеров/реестр карточек — тоже сбрасываем (иначе
          // открытая сессия держала бы URL уже сброшенных записей до следующего открытия)
          kinoriumPosterUrls = {};
          kinoriumRendered = {};
          try { L.Noty.show('Kinorium: кэш маппинга сброшен'); } catch (er) { }
        }
        if (e && e.name === 'kinorium_login_button') {
          doKinoriumLogin();
        }
        // FR-34 (T022): «Выйти» — стираем cookie устройства (auth + fingerprint),
        // перерегистрируем настройки под anon-набор и подтверждаем Noty
        if (e && e.name === 'kinorium_logout_button') {
          kinoriumWipeAuth();
          kinoriumReconfigureSettings();
          try { L.Noty.show('Kinorium: выход выполнен'); } catch (er) { }
        }
      });
      __kinButtonListenerBound = true;
    } catch (e) { /* listener недоступен — кнопка не критична (NFR-1) */ }
  }

  /**
   * FR-34 (T020/T021): регистрация компонента 'kinorium'.
   * @param {Array<string>} [variant] — имена параметров (kinoriumSettingsVariant);
   *   null/undefined → ПОЛНЫЙ набор SETTINGS_ALL (деградация для ядер SettingsApi
   *   без remove*: v2.31-поведение, весь набор без сокращений — см.
   *   kinoriumReconfigureSettings).
   */
  function initSettings(variant) {
    var names = variant || SETTINGS_ALL;
    L.SettingsApi.addComponent({
      component: 'kinorium',
      name: 'Kinorium',
      description: 'Рейтинги Кинориума и история просмотра в Lampa',
      icon: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.2 5.9 20.6l1.4-6.8L2.2 9.1l6.9-.8L12 2z" fill="#2e9bcb"/></svg>'
    });

    var defs = kinoriumSettingsDefs();
    for (var i = 0; i < names.length; i++) {
      var d = defs[names[i]];
      if (!d) continue;   // неизвестное имя в variant — пропускаем (не падаем, NFR-1)
      var payload = { component: 'kinorium', param: d.param, field: d.field };
      if (d.onRender) payload.onRender = d.onRender;
      L.SettingsApi.addParam(payload);
    }

    kinoriumBindButtonListener();
  }

  /**
   * FR-34: вариант набора по факту ВАЛИДНОЙ auth в Lampa.Storage ('authed' | 'anon').
   * Тот же sanity-гейт, что у hasLocalAuth() (urlencoded-JSON/сырой JSON, длина > 20):
   * мусорная cookie (например 'deleted') НЕ выбирает authed-набор — настройки
   * соответствуют статусу, который показывает renderLoginStatus (ревью 29.12.2026).
   */
  function variantFromAuth() {
    return hasLocalAuth() ? 'authed' : 'anon';
  }

  /**
   * FR-34 (T021): ПЕРЕРЕГИСТРАЦИЯ набора настроек после входа/выхода — набор
   * соответствует состоянию авторизации устройства (kinoriumSettingsVariant(variantFromAuth())).
   * С remove* (removeComponent/removeParams — ядра с поддержкой): сначала удаляем
   * компонент/параметры (каждый — если метод есть), затем регистрируем по variant.
   * ДЕГРАДАЦИЯ (NFR-1, план.md): если remove* ОТСУТСТВУЮТ — регистрируем ПОЛНЫЙ набор
   * SETTINGS_ALL (v2.31-поведение без сокращений): экран настроек остаётся полностью
   * рабочим; вариант-набор на таких ядрах продублировал бы уже зарегистрированные
   * параметры (addParam ядра push-ит, remove нет — дублей избежать нельзя).
   */
  function kinoriumSettingsRemoveSupported() {
    var api = null;
    try { api = L && L.SettingsApi; } catch (e) { }
    return !!(api && (typeof api.removeComponent === 'function' ||
                      typeof api.removeParams === 'function'));
  }

  /** Стартовый набор: variant при поддерживаемом ядре, иначе полный v2.31 (NFR-1). */
  function kinoriumInitialSettingsVariant() {
    return kinoriumSettingsRemoveSupported()
      ? kinoriumSettingsVariant(variantFromAuth())
      : SETTINGS_ALL;
  }

  function kinoriumReconfigureSettings() {
    var api = null;
    try { api = L && L.SettingsApi; } catch (e) { }
    var hasRemove = kinoriumSettingsRemoveSupported();
    if (hasRemove) {
      try { if (api && typeof api.removeComponent === 'function') api.removeComponent('kinorium'); } catch (e) { }
      try { if (api && typeof api.removeParams === 'function') api.removeParams('kinorium'); } catch (e) { }
      // NFR-1: сбой SettingsApi не выбрасывается из login/logout-потока (ревью 29.12.2026)
      try { initSettings(kinoriumSettingsVariant(variantFromAuth())); } catch (e) { }
      return;
    }
    try { initSettings(SETTINGS_ALL); } catch (e) { }
  }

  /* ---------- очередь запросов к прокси (≤1 параллельный, contracts §3) ---------- */

  var _chain = null;

  function enqueue(fn) {
    var run = (_chain || Promise.resolve()).then(fn, fn);
    _chain = run.catch(function () { });
    return run;
  }

  /**
   * Запрос к прокси через очередь (enqueue — сериализация, M-ревью).
   * @param {number} [timeoutMs] — таймаут запроса; по умолчанию 15000 (M6). live-баг 1
   *   (live 28.12.2026): lists при type≠all (серверный FULL-SCAN ≈ 10–30 с через Gate
   *   1 запрос/с) передают 30000 — см. kinoriumFetchList.
   */
  /* ---------- FR-29/D22: режим стороннего клиента — база прокси + пробник (браузер) ----------
   * База прокси: настройка kinorium_proxy_base (override) ИЛИ same-origin '/kinorium'
   * (см. чистую kinoriumApiRoot). Публичные домены НЕ хардкодим (репозиторий публичный). */

  var __kinProxyHintShown = false;   // «не показывать снова в сессии» — флаг подсказки Noty

  function kinApiRoot() {
    return kinoriumApiRoot(cfg('kinorium_proxy_base', ''));
  }

  /**
   * FR-29: пробник same-origin модуля при старте — НЕ через request() (тот строит URL
   * от корня, который и проверяем; plus очередь/timeout request() не нужны).
   * Ответ модуля (любой, кроме 404/405 — в т.ч. 503 disabled) → тихо, база остаётся
   * same-origin. 404/405/сеть/таймаут → ОДНА доменно-нейтральная подсказка Noty
   * (база НЕ переключается на захардкоженный домен — его нет в коде).
   */
  function probeApiRoot() {
    var hint = function () {
      if (__kinProxyHintShown) return;   // один раз за сессию
      __kinProxyHintShown = true;
      try {
        L.Noty.show('Kinorium: модуль прокси не найден на этом инстансе — укажите адрес прокси в настройках плагина (kinorium_proxy_base)');
      } catch (e) { }
    };
    var missing = function (status) { return status === 404 || status === 405; };
    try {
      if (window.fetch) {
        window.fetch('/kinorium/health', { method: 'GET', cache: 'no-store' }).then(function (res) {
          if (res && missing(res.status)) hint();
        }).catch(hint);
        return;
      }
    } catch (e) { /* нет fetch → XHR ниже */ }
    try {
      var xhr = new window.XMLHttpRequest();
      xhr.open('GET', '/kinorium/health', true);
      xhr.timeout = 8000;
      xhr.onload = function () { if (missing(xhr.status)) hint(); };
      xhr.onerror = hint;
      xhr.ontimeout = hint;
      xhr.send(null);
    } catch (e) { hint(); }
  }

  function request(method, path, body, timeoutMs) {
    return enqueue(function () {
      return new Promise(function (resolve, reject) {
        var opt = {
          // FR-29/D22: URL — от базы прокси (настройка kinorium_proxy_base ИЛИ same-origin)
          url: kinApiRoot() + '/' + path,
          type: method,
          dataType: 'json',
          // M6 (ревью 25.12.2026): 15 с вместо 8 — серверная очередь ГЛОБАЛЬНАЯ (1 запрос/с
          // на все устройства): при 2+ устройствах с холодным кэшем одно открытие карточки =
          // 3-4 upstream-вызова (search + enrich + movie) → >8 с; тихие таймауты ломали рендер
          // live-баг 1: timeoutMs переопределяет дефолт (lists type≠all → 30000)
          timeout: timeoutMs || 15000
        };
        // stateless-авторизация: cookie устройства из локального Storage
        // (kinorium_auth — значение cookie auth, полученное при входе; не секрет браузера)
        var auth = cfg('kinorium_auth', '');
        if (auth && typeof auth === 'string') {
          opt.headers = { 'X-Kinorium-Auth': auth };
        }
        if (body !== undefined && body !== null) {
          opt.data = JSON.stringify(body);
          opt.contentType = 'application/json; charset=utf-8';
        }
        window.$.ajax(opt)
          .done(function (data) { resolve(data || {}); })
          .fail(function (xhr, status) {
            var err = { code: 'network', status: xhr && xhr.status ? xhr.status : 0 };
            try {
              var j = JSON.parse(xhr.responseText);
              if (j && j.error && j.error.code) {
                err.code = j.error.code;
                err.message = j.error.message;
              }
            } catch (e) { }
            if (status === 'timeout' || err.status === 0) err.code = 'timeout';
            reject(err);
          });
      });
    });
  }

  function notifyOnce(text) {
    if (state.notyShown) return;   // 1 раз за сессию (FR-10)
    state.notyShown = true;
    try { L.Noty.show(text); } catch (e) { }
  }

  function notifyAuthExpired() {
    // сессия Кинориума протухла: чистим локальную cookie устройства и просим войти заново
    kinoriumWipeAuth();
    // M4 (ревью 25.12.2026): user-блоки/дедуп прошлой сессии — тоже чистим (после повторного
    // входа (возможно, другого аккаунта) кэш не должен показывать данные прежней сессии)
    storageSetJson('kinorium_movie_cache', {});
    storageSetJson('kinorium_last_sent', {});
    notifyOnce('Kinorium: сессия истекла — войдите заново (Настройки → Kinorium → Вход в Кинориум)');
  }

  function handleErr(err) {
    if (!err) return;
    // M11/US-5: Noty — только при auth_expired (сессия истекла) и при ошибках
    // upstream (502/504), 1 раз за сессию; auth_required (устройство не авторизовано)
    // / disabled/404/network — ТИХИЙ режим (§7.1): UI скрыт, пользователь просто не вошёл
    if (err.code === 'auth_expired') notifyAuthExpired();
    else if (err.code === 'upstream_error' || err.code === 'upstream_timeout') {
      notifyOnce('Kinorium: сервис временно недоступен — рейтинги скрыты');
    }
    // остальные коды — молчаливая деградация (contracts §7.1): лог в консоль, UI не трогаем
    if (window.console && console.log) console.log('[kinorium]', err && err.code, err && err.message);
  }

  /* ---------- вход в Кинориум (POST /kinorium/login, contracts §1.3) ---------- */

  function noty(text) {
    try { L.Noty.show(text); } catch (e) { }
  }

  /** Best-effort: затереть отображаемое значение поля пароля, если настройки открыты. */
  function clearPasswordFieldUi() {
    try {
      var $p = window.$('.settings-param[data-name="kinorium_login_password"]');
      if ($p && $p.length) {
        var plr = $p.attr('placeholder') || '';
        $p.find('.settings-param__value').text(plr);
      }
    } catch (e) { }
  }

  /**
   * Вход по email/паролю из настроек: POST /kinorium/login {email, password}.
   * Успех: пароль НЕМЕДЛЕННО затирается в Storage (и в UI настроек, если открыты),
   * email остаётся; Noty «вход выполнен». Ошибка: Noty с сообщением, пароль НЕ стирается
   * (пользователь исправит опечатку). Пароль никуда не логируется (NFR-3).
   */
  function doKinoriumLogin() {
    var payload;
    try {
      payload = buildLoginPayload({
        email: cfg('kinorium_login_email', ''),
        password: cfg('kinorium_login_password', '')
      });
    } catch (e) {
      noty('Kinorium: ' + ((e && e.message) ? e.message : 'укажите email и пароль'));
      return;
    }

    request('POST', 'login', payload).then(function (resp) {
      if (!resp || resp.ok !== true) {
        noty('Kinorium: неожиданный ответ сервера');
        return;
      }
      // успех: cookie устройства — в локальный Storage (stateless: сервер ничего не хранит);
      // fingerprint — для отображения статуса; пароль НЕМЕДЛЕННО затираем (одноразовость)
      var cookie = resp.auth;
      if (!cookie || typeof cookie !== 'string') {
        noty('Kinorium: сервер не вернул cookie — попробуйте ещё раз');
        return;
      }
      try { L.Storage.set('kinorium_auth', cookie); } catch (e) { }
      try { L.Storage.set('kinorium_auth_fp', resp.fingerprint || ''); } catch (e) { }
      // M4 (ревью 25.12.2026): смена аккаунта в одном браузере — устройствные кэши должны
      // очиститься: kinorium_movie_cache содержит user-блок ПРОШЛОГО юзера (TTL 24 ч —
      // иначе новый юзер увидит чужой статус/оценку), kinorium_last_sent — дедуп может
      // подавить автоскоринг нового юзера (старые метки чужого аккаунта)
      storageSetJson('kinorium_movie_cache', {});
      storageSetJson('kinorium_last_sent', {});
      storageSetJson('kinorium_status_cache', {});
      try { L.Storage.set('kinorium_login_password', ''); } catch (e) { }
      clearPasswordFieldUi();
      // FR-34 (T021): набор настроек — под авторизованное состояние (authed: блок входа
      // убирается, остаются статус + «Выйти»); remove* есть — перерегистрация чистая
      kinoriumReconfigureSettings();
      noty('Kinorium: вход выполнен');
    }).catch(function (err) {
      // лог в консоль (без секретов); Noty — всегда (это ответ на действие пользователя)
      if (window.console && console.log) console.log('[kinorium] login', err && err.code, err && err.message);
      var msg;
      if (err && err.code === 'auth_failed') msg = 'Неверный email/пароль';
      else if (err && err.code === 'confirm_email') msg = 'Подтвердите email на сайте Кинориума и повторите';
      else if (err && (err.code === 'rate_limited' || err.status === 429)) msg = 'Слишком много попыток, подождите';
      else if (err && err.code === 'timeout') msg = 'Кинориум не ответил вовремя — попробуйте позже';
      else if (err && err.message) msg = 'Kinorium: вход не выполнен (' + err.message + ')';
      else msg = 'Kinorium: вход не выполнен';
      noty(msg);
      // при ошибке пароль НЕ стираем — пользователь исправит опечатку
    });
  }

  /**
   * «Статус Кинориум» (static-параметр настроек, onRender): stateless-статус
   * УСТРОЙСТВА — есть ли локальная cookie (Storage kinorium_auth + fp8 из входа),
   * плюс живость upstream из публичного /kinorium/health. Рендер асинхронный:
   * сначала локальный статус, затем уточнение по ответу health.
   */
  function renderLoginStatus(item) {
    try {
      var $box = window.$('<div class="settings-param__descr">—</div>');
      item.append($box);

      var fp = cfg('kinorium_auth_fp', '');
      // hasLocalAuth() с sanity-проверкой: мусорная cookie (например delete-cookie
      // от входа до фикса ExtractAuthCookie) не считается авторизацией
      var base = hasLocalAuth()
        ? 'На устройстве: авторизован' + (fp && typeof fp === 'string' && fp.length ? ' (' + fp + ')' : '')
        : 'На устройстве: не авторизован — войдите по email/паролю выше';

      $box.text(base + ' · upstream: …');

      request('GET', 'health').then(function (h) {
        var up = (h && h.ok === true && h.upstream) ? h.upstream : 'unknown';
        $box.text(base + ' · upstream: ' + up);
      }).catch(function (err) {
        if (err && err.code === 'disabled') $box.text(base + ' · модуль выключен');
        else $box.text(base + ' · upstream: нет связи');
      });
    } catch (e) { }
  }

  /* ---------- health при старте (T2.7; stateless: auth больше не проверяется) ---------- */

  function checkHealth() {
    // health теперь публичный (без auth): только живость модуля + upstream.
    // Локальная авторизация проверяется hasLocalAuth() на месте (UI-гейты),
    // а не здесь: отсутствие cookie — НЕ деградация, а «устройство не вошло».
    return request('GET', 'health').then(function (h) {
      if (!h || h.ok !== true) return false;
      if (window.console && console.log) console.log('[kinorium] health ok, upstream=' + h.upstream);
      return true;
    }).catch(function () {
      // 404 (модуль не загружен) / сеть / 5xx — тихий режим, Noty не показываем
      return false;
    });
  }

  /* ---------- маппинг TMDB→Kinorium + кэши (T2.3, data-model §3.1–3.2) ---------- */

  function mapKey(card) {
    var mt = card.media_type === 'tv' ? 'tv' : 'movie';
    return 'tmdb:' + mt + ':' + card.id;
  }

  /**
   * Возвращает Promise<kinorium_id|null>.
   * Кэш: kinorium_id_map (LRU 200 / TTL 30 дн; негатив — TTL 7 дн).
   * При ошибке прокси негатив НЕ кэшируем (прокси может быть временно недоступен).
   * FR-26/FR-27: тонкая обёртка над resolveKinoriumIdEx (сигнатура НЕ изменена —
   * карточки/бейджи/рейтинг продолжают получать только kid).
   */
  function resolveKinoriumId(card) {
    return resolveKinoriumIdEx(card).then(function (r) {
      return r ? r.kinorium_id : null;
    });
  }

  /**
   * FR-26/FR-27: резолв kid + ТИПА объекта: Promise<{kinorium_id, is_serial}|null>.
   * is_serial: из найденной search-записи (best.is_serial — тип КИНОРИУМА, истина для
   * obj_type), иначе из card.media_type ('tv' → true); fallback false. Кэш — тот же
   * kinorium_id_map, запись расширена полем is_serial (старые записи без поля →
   * определяем из карточки при чтении). Логика поиска/эвристика/кэш — как в прежнем
   * resolveKinoriumId (не менялись; см. историю там же).
   */
  function resolveKinoriumIdEx(card) {
    if (!card || !card.id) return Promise.resolve(null);

    var key = mapKey(card);
    var now = Date.now();
    var map = storageGetJson('kinorium_id_map', {});
    var entry = lruGet(map, key, TTL_MAP, now);
    if (entry) {
      if (entry.neg) {
        // M1: у негативной записи свой TTL (7 дней, data-model §3.1) —
        // просроченный негатив удаляем и идём за повторным поиском
        if (now - (Number(entry.ts) || 0) <= TTL_NEG) return Promise.resolve(null);
        delete map[key];
        storageSetJson('kinorium_id_map', map);
      } else if (entry.kinorium_id !== undefined && entry.kinorium_id !== null) {
        // FR-26/FR-27: is_serial из записи кэша; старые записи (без поля) → из media_type карточки
        var cachedSerial = (entry.is_serial !== undefined && entry.is_serial !== null)
          ? !!entry.is_serial
          : (card.media_type === 'tv' || !!card.first_air_date || !!card.number_of_seasons);
        return Promise.resolve({ kinorium_id: entry.kinorium_id, is_serial: cachedSerial });
      }
    }

    var query = card.name || card.original_name || card.title || '';
    if (!query) return Promise.resolve(null);

    return request('GET', 'search?str=' + encodeURIComponent(query) + '&limit=5').then(function (resp) {
      var items = (resp && resp.ok && resp.items) || [];
      var best = pickBestMatch(card, items);
      var now2 = Date.now();
      var map2 = storageGetJson('kinorium_id_map', {});
      if (best) {
        // FR-26/FR-27: тип объекта — из search-записи (нормализованный is_serial прокси;
        // сырой upstream — isSerial), иначе из media_type карточки ('tv' → true)
        var isSerial = (best.is_serial !== undefined && best.is_serial !== null) ? !!best.is_serial
          : (best.isSerial !== undefined ? !!best.isSerial
             : (card.media_type === 'tv' || !!card.first_air_date || !!card.number_of_seasons));
        lruPut(map2, key, { kinorium_id: best.id, name: best.name, year: best.year || getYear(card), is_serial: isSerial }, CAP_MAP, TTL_MAP, now2);
        storageSetJson('kinorium_id_map', map2);
        return { kinorium_id: best.id, is_serial: isSerial };
      }
      lruPut(map2, key, { kinorium_id: null, neg: true }, CAP_MAP, TTL_NEG, now2);
      storageSetJson('kinorium_id_map', map2);
      return null;
    }).catch(function (err) {
      handleErr(err);
      return null;
    });
  }

  /** Снапшот карточки в kinorium_movie_cache (TTL 24 ч, LRU 50) — рендер до ответа прокси. */
  function cacheMovieGet(kid) {
    var c = storageGetJson('kinorium_movie_cache', {});
    var v = lruGet(c, String(kid), TTL_MOVIE, Date.now());
    if (v && v.movie) return v.movie;
    return null;
  }

  function cacheMovieSet(kid, movie) {
    try {
      var c = storageGetJson('kinorium_movie_cache', {});
      lruPut(c, String(kid), { movie: movie }, CAP_MOVIE, TTL_MOVIE, Date.now());
      storageSetJson('kinorium_movie_cache', c);
    } catch (e) { }
  }

  /* ---------- отображение рейтинга (T2.4) ---------- */

  function formatRating(v) {
    var n = Number(v);
    if (!isFinite(n)) return '';
    return (Math.round(n * 10) / 10).toFixed(1);
  }

  /* ---------- кнопка Kinorium в ряду кнопок full-карточки ----------
   * Ряд (шаблон full-start-new, app.min.js): .full-start-new__buttons;
   * кнопки .full-start__button.selector; последняя — меню «...»
   * (.full-start__button.selector.button--options, svg #sprite-dots).
   * Наша кнопка ставится ПЕРЕД options-кнопкой (крайняя справа); те же классы
   * дают идентичный вид (svg-иконка + span-подпись). Клик → manualRate(card)
   * (диалог 1–10 + «Только просмотрено»). Своя оценка — в подписи («Kinorium · 9»). */

  var RATE_BUTTON_SVG = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.2 5.9 20.6l1.4-6.8L2.2 9.1l6.9-.8L12 2z" fill="#2e9bcb"/></svg>';

  /**
   * Хук на кнопку «Смотреть» (.button--play): нажатие → статус «смотрю» (триггер 'start').
   * Запрос пользователя (28.12.2026): статус ставится в момент нажатия «Смотреть» —
   * до выбора источника (торренты/онлайн); событие Player 'start' не срабатывает во
   * всех сборках Lampa, поэтому основной хук — кнопка (карточка берётся из complite).
   * Бинд как у кнопки оценки: hover:enter (штатная активация .selector в ядре, клик
   * конвертируется ядром) + нативный click с защитой от двойного срабатывания.
   */
  function hookPlayButton(body, card) {
    try {
      var $body = window.$(body);
      if (!$body || !$body.length) return;
      var $play = $body.find('.button--play, .full-start__button--play').first();
      if (!$play.length) return;
      if ($play[0] && $play[0].__kinoriumPlayHooked) return;   // анти-дубль при перерендере
      $play[0].__kinoriumPlayHooked = true;
      var lastFire = 0;
      var fire = function () {
        var now = Date.now();
        if (now - lastFire < 400) return;             // двойное срабатывание (клик→hover:enter)
        lastFire = now;
        if (sTrigger() !== 'start') return;
        autoScoreStart(card);
      };
      try { $play.on('hover:enter', fire); } catch (e) { }
      if ($play[0] && $play[0].addEventListener) $play[0].addEventListener('click', fire, false);
    } catch (e) { /* DOM изменился — молча деградируем */ }
  }

  /**
   * Вставить кнопку «Kinorium» в ряд кнопок карточки (крайняя справа, перед «...»).
   * Анти-дубль: карточка перерисовывается на каждом complite — прежняя вставка удаляется.
   * Бинд: hover:enter (штатный механизм ядра для .selector) + нативный click
   * с защитой от двойного срабатывания (ядро конвертирует клик в hover:enter).
   */
  function renderRateButton(body, card) {
    try {
      var $body = window.$(body);
      if (!$body || !$body.length) return;

      $body.find('.kinorium-rate-button').remove();   // анти-дубль

      var $row = $body.find('.full-start-new__buttons');
      if (!$row.length) $row = $body.find('.full-start__buttons'); // defensively: иные шаблоны
      if (!$row.length) return;

      var btn = window.$(
        '<div class="full-start__button selector kinorium-rate-button" title="Kinorium">' +
        RATE_BUTTON_SVG +
        '<span class="kinorium-rate-button__label">Kinorium</span>' +
        '</div>'
      );

      var $options = $row.find('.button--options');
      if ($options.length) $options.before(btn);      // крайняя справа — перед «...»
      else $row.append(btn);                          // options нет — в конец ряда

      var lastFire = 0;
      var fire = function () {
        var now = Date.now();
        if (now - lastFire < 400) return;             // защита от двойного срабатывания
        lastFire = now;
        manualRate(card);
      };
      try { btn.on('hover:enter', fire); } catch (e) { }
      if (btn[0] && btn[0].addEventListener) btn[0].addEventListener('click', fire, false);
    } catch (e) { /* DOM изменился — молча деградируем */ }
  }

  /**
   * Индикация своей оценки на кнопке: подпись «Kinorium» → «Kinorium · 9».
   * Обновляется уже вставленный элемент (кнопка НЕ пересоздаётся); нет user.rating — просто «Kinorium».
   */
  function updateRateButtonRating(body, movie) {
    try {
      var $body = window.$(body);
      if (!$body || !$body.length) return;
      var $lbl = $body.find('.kinorium-rate-button .kinorium-rate-button__label');
      if (!$lbl.length) return;
      var n = parseInt(movie && movie.user && movie.user.rating, 10);
      $lbl.text(!isNaN(n) && n > 0 ? 'Kinorium · ' + n : 'Kinorium');
    } catch (e) { }
  }

  function renderMovie(body, movie) {
    try {
      var $body = window.$(body);
      if (!$body || !$body.length) return;

      // анти-дубль: убираем прежние вставки
      $body.find('.kinorium-rating, .kinorium-user-badge').remove();

      var rateLine = $body.find('.full-start-new__rate-line');
      var kr = movie && movie.ratings && movie.ratings.kr;

      if (kr && kr.rating !== null && kr.rating !== undefined) {
        var $rate = window.$('<div class="full-start__rate rate--kr kinorium-rating">' +
          '<div>' + formatRating(kr.rating) + '</div>' +
          '<div class="source--name">KINORIUM' + (kr.cnt ? ' · ' + kr.cnt : '') + '</div>' +
          '</div>');
        if (rateLine && rateLine.length) rateLine.append($rate);
      }

      // Бейдж статуса показываем только когда он ИНФОРМАТИВЕН: есть status ИЛИ rating.
      // Иначе (пустой статус + нет оценки) не рендерим — раньше получалось безвкусное
      // «Kinorium: Kinorium» (statusLabel(null) = 'Kinorium', запрос пользователя 28.12.2026).
      if (movie && movie.user && (movie.user.is_now || movie.user.status || movie.user.rating)) {
        // v2.23: «Смотрю» на Кинориуме — флаг is_now (status при этом пуст), поэтому
        // он в приоритете; иначе рейтинг («Kinorium: N» = «Оценка»), затем имя статуса.
        var label;
        if (movie.user.is_now || movie.user.status === 'now') label = statusLabel('now');  // «Смотрю»
        else if (movie.user.rating) label = String(movie.user.rating);                      // «Kinorium: N»
        else if (movie.user.status) label = statusLabel(movie.user.status);                 // «Буду/Не буду смотреть»
        else label = '';
        // Отступ снизу + крупнее шрифт (запрос 28.12.2026: строки слипались, статус мелкий).
        var $badge = window.$('<div class="kinorium-user-badge" style="margin:6px 0 10px;opacity:.85;font-size:1.3em;line-height:1.3;">Kinorium: ' + label + '</div>');
        if (rateLine && rateLine.length) rateLine.after($badge);
        else {
          var title = $body.find('.full-start-new__title');
          if (title && title.length) title.after($badge);
        }
      }

      // индикация своей оценки на кнопке ряда (без пересоздания кнопки)
      updateRateButtonRating(body, movie);
    } catch (e) { /* DOM изменился — молча деградируем (spec §9) */ }
  }

  function renderCached(body, kid) {
    var cached = cacheMovieGet(kid);
    if (cached) renderMovie(body, cached);
  }

  function loadAndRender(body, kid) {
    if (!kid) return Promise.resolve();
    renderCached(body, kid);
    return request('GET', 'movie/' + kid).then(function (resp) {
      var movie = resp && resp.ok && resp.movie;
      if (!movie) return;
      cacheMovieSet(kid, movie);
      renderMovie(body, movie);
    }).catch(function (err) {
      handleErr(err);
      // при ошибке — остаётся снапшот из кэша (или ничего); карточку не ломаем
    });
  }

  function initFullCard() {
    // рейтинг на full-карточке (образец — plugins/logo.js: e.type=='complite', e.data.movie)
    L.Listener.follow('full', function (e) {
      if (!e || e.type !== 'complite') return;
      // гейты: мастер-switch + показ рейтинга + ЛОКАЛЬНАЯ авторизация устройства
      // (без cookie data-эндпоинты ответят 401 auth_required — UI Кинориума не показываем)
      if (!sEnabled() || !sShowRating() || !hasLocalAuth()) return;

      var card = e.data && e.data.movie;
      if (!card || !card.id) return;

      // последняя открытая карточка — для действий из меню «Избранное» (v2.18)
      __kinLastCard = card;

      // кнопка оценки в ряду кнопок (крайняя справа, перед «...») — гейт тот же
      renderRateButton(e.body, card);

      // DOM full-карточки пересоздаётся при каждом открытии — рендерим заново;
      // повторные запросы гасятся серверным кэшем и клиентскими снапшотами
      var body = e.body;
      resolveKinoriumId(card).then(function (kid) {
        if (!kid) return;
        return loadAndRender(body, kid);
      }).catch(function () { });
    });

    // Триггер 'start' (запрос 28.12.2026): нажатие кнопки «Смотреть» → статус «now».
    // Гейты: мастер-switch + локальная авторизация + trigger=='start' (показ рейтинга
    // не требуется — хук работает независимо от настройки «Рейтинг на карточке»).
    L.Listener.follow('full', function (e) {
      if (!e || e.type !== 'complite') return;
      if (!sEnabled() || !hasLocalAuth()) return;
      if (sTrigger() !== 'start') return;
      var card = e.data && e.data.movie;
      if (!card || !card.id) return;
      hookPlayButton(e.body, card);
    });
  }

  /* ---------- скоринг-хуки (T2.5, plan D4) ---------- */

  function cardFromPlayer(data) {
    if (data && data.card) return data.card;
    try {
      var act = L.Activity.active ? L.Activity.active() : null;
      if (act && act.movie) return act.movie;
    } catch (e) { }
    return null;
  }

  /* autoScore удалён (v2.24): реализация триггера 'viewed' («Просмотрено» → done), убранного по запросу пользователя. */

  /* ---------- автоскоринг по нажатию «Смотреть» ----------
   * v2.28 (запрос пользователя 28.12.2026): триггер 'start' ВСЕГДА ставит «Смотрю»
   * (now) и шлёт его на сайт при любом текущем статусе; gates v2.22–v2.23
   * (предпроверка сайта, пропуск непустого статуса) убраны — отправка идемпотентна.
   * Основной хук — нажатие кнопки «Смотреть» (hookPlayButton). Кэш статусов
   * отдельный (kinorium_status_cache), очищается при смене аккаунта; в потоке
   * отправки больше не участвует (обновляется только после успеха).
   */
  function statusCacheGet(kid) {
    var c = storageGetJson('kinorium_status_cache', {});
    var v = lruGet(c, String(kid), TTL_STATUS, Date.now());
    return v && v.status ? v.status : null;
  }

  function statusCacheSet(kid, status) {
    try {
      var c = storageGetJson('kinorium_status_cache', {});
      lruPut(c, String(kid), { status: status }, CAP_STATUS, TTL_STATUS, Date.now());
      storageSetJson('kinorium_status_cache', c);
    } catch (e) { }
  }

  var __kinStartPending = {};        // kid → запрос в полёте (кнопка + fallback плеера)

  function autoScoreStart(card) {
    // v2.28 (запрос пользователя 28.12.2026): «Смотреть» ВСЕГДА ставит «Смотрю» и
    // отправляет на сайт — при любом статусе (в т.ч. пустом и done/future/never).
    // Gates v2.22–v2.23 (предпроверка сайта, пропуск непустого статуса) удалены:
    // блокировали отправку (устаревший кэш / недоступный сайт / чужой статус).
    // Отправка идемпотентна: setStatus isNow=1 на сайте сам снимает future/never.
    if (!sEnabled() || !hasLocalAuth() || !card || !card.id) return;
    resolveKinoriumId(card).then(function (kid) {
      if (!kid) return;
      if (__kinStartPending[kid]) return;                  // уже в полёте — не дублируем
      __kinStartPending[kid] = true;
      var release = function () { delete __kinStartPending[kid]; };
      try {
        sendStartStatus(kid).then(release, release);
      } catch (e) { release(); }
    }).catch(function () { });
  }

  function sendStartStatus(kid) {
    // «Смотреть» → «Смотрю» (isNow). Рейтинг НЕ добавляем: на сайте наличие рейтинга
    // превращает запись в «Оценка» (done) и конфликтует с «Смотрю». Авто-рейтинг
    // (auto_rating) к этому триггеру не относится — «Смотреть» всегда шлёт чистый now.
    // v2.28: вызывается ВСЕГДА при нажатии «Смотреть» (gates автоScoreStart убраны).
    var payload;
    try {
      payload = buildStatusPayload({ movie_id: kid, status: 'now', rating: null });
    } catch (e) { return Promise.resolve(); }
    return request('POST', 'status', payload).then(function () {
      statusCacheSet(kid, 'now');                           // сохранить статус в localStorage
      try {                                                 // снапшот карточки — бейдж сразу «Смотрю»
        var m = cacheMovieGet(kid) || {};
        m.user = m.user || {};
        m.user.is_now = true;
        m.user.status = 'now';
        cacheMovieSet(kid, m);
      } catch (e) { }
      try {
        var last = storageGetJson('kinorium_last_sent', {});
        lruPut(last, String(kid), { status: 'now', rating: null }, CAP_SENT, TTL_SENT, Date.now());
        storageSetJson('kinorium_last_sent', last);
      } catch (e) { }
    }).catch(function (err) { handleErr(err); });
  }

  function initTriggers() {
    // v2.24: триггер 'viewed' («Просмотрено») удалён по запросу пользователя —
    // глобальное событие 'state:changed' больше не слушаем.

    // Триггер 'start' (дефолт с v2.24; viewed удалён) — FALLBACK: старт плеера →
    // status=now. Основной хук — нажатие кнопки «Смотреть» (hookPlayButton в
    // initFullCard): Player 'start' не срабатывает во всех сборках Lampa.
    // Двойную отправку (клик + старт плеера) гасит __kinStartPending (in-flight); повторные нажатия шлют now идемпотентно (v2.28).
    // Ядро: `Lampa.Player.listener.follow('start', data => …)`, data: {url, card?, …}.
    try {
      L.Player.listener.follow('start', function (data) {
        if (sTrigger() !== 'start') return;
        autoScoreStart(cardFromPlayer(data));
      });
    } catch (e) { }
  }

  /* ---------- ручное меню (T2.6, US-2) ---------- */

  /* ---------- статусы Кинориума в меню «Избранное» Lampa (v2.18) ----------
   * Запрос пользователя (28.12.2026): установка статусов — в меню «Избранное»
   * (Закладки/Нравится/Позже/История просмотров), а не в диалоге оценки; чисто
   * клиентский хук Lampa.Select.show — Lampac не меняем (слетит при обновлении).
   * Ядро: regular-пункты Select (без checkbox) активируются через options.onSelect(item);
   * меню избранного распознаётся по пункту where=='book'. Пункты Kinorium: where
   * 'kinorium_*' — onSelect-обёртка перехватывает их, остальное отдаёт оригиналу.
   */
  var __kinLastCard = null;
  // FR-26/FR-27 live-фикс: флаг «сериал» для карточки, открытой из списков Кинориума.
  // Ставится в pushTmdbCard (method оттуда детерминирован). В живом Lampa у
  // e.data.movie НЕТ полей media_type/method (dump 28.12.2026: только type='Scripted',
  // first_air_date, number_of_seasons…) — заголовок пункта меню нельзя выводить из
  // media_type; id = TMDB id для сверки с __kinLastCard (защита от устаревшего флага).
  var __kinLastCardSerial = null;

  function kinoriumStatusFromWhere(where) {
    return { kinorium_now: 'now', kinorium_future: 'future', kinorium_never: 'never' }[where] || null;
  }

  function kinoriumMenuAction(where) {
    var card = __kinLastCard;
    if (!card || !card.id) { try { L.Noty.show('Kinorium: карточка не определена'); } catch (e) { } return; }

    // FR-26/FR-27: «В любимые фильмы/сериалы» — добавление в коллекцию favorites/s_favorites
    // (запрос пользователя 28.12.2026). is_serial для POST — из расширенного резолва
    // (resolveKinoriumIdEx: тип Кинориума найденного kid, иначе media_type карточки,
    // 'tv' → true; fallback false); заголовок пункта (injectKinoriumItems) — по типу
    // КАРТОЧКИ на момент открытия меню (медиа-тип ещё не резолвнут).
    if (where === 'kinorium_fav') {
      resolveKinoriumIdEx(card).then(function (r) {
        if (!r || !r.kinorium_id) { try { L.Noty.show('Kinorium: фильм не найден в Кинориуме'); } catch (e) { } return; }
        var serial = kinoriumCardSerialFlag() || !!r.is_serial;
        request('POST', 'favorite', { movie_id: r.kinorium_id, is_serial: serial, add: true })
          .then(function (resp) {
            try {
              L.Noty.show(resp && resp.already
                ? 'Kinorium: уже в любимых'
                : (serial ? 'Kinorium: добавлено в любимые сериалы'
                          : 'Kinorium: добавлено в любимые фильмы'));
            } catch (e) { }
            // FR-28: состав «Любимых фильмов/сериалов» изменился — инвалидируем обе коллекции
            try { kinoriumListCache.evictByLists(['favorites', 'favorites_serial']); } catch (e) { }
            // FR-30: инвалидируем мету количеств тех же списков (плитка: старое число + фоновое обновление)
            kinoriumInvalidateListsMeta(['favorites', 'favorites_serial']);
          })
          .catch(function (err) { handleErr(err); });
      }).catch(function () { });
      return;
    }

    resolveKinoriumId(card).then(function (kid) {
      if (!kid) { try { L.Noty.show('Kinorium: фильм не найден в Кинориуме'); } catch (e) { } return; }
      var st = kinoriumStatusFromWhere(where);
      var req = st
        ? request('POST', 'status', buildStatusPayload({ movie_id: kid, status: st, rating: null }))
        : request('POST', 'status/delete/' + kid, {});
      req.then(function () {
        try {
          var m = cacheMovieGet(kid) || {};
          m.user = m.user || {};
          m.user.status = st;   // 'Удалить статус' → st === null
          // v2.27: «Удалить статус» снимает ещё и «Смотрю» (is_now) — бейдж гаснет сразу
          if (!st) m.user.is_now = false;
          cacheMovieSet(kid, m);
          // v2.27: при удалении чистим дедуп-метку автотриггера (можно снова поставить «Смотрю»)
          if (!st) {
            var last = storageGetJson('kinorium_last_sent', {});
            delete last[String(kid)];
            storageSetJson('kinorium_last_sent', last);
          }
          L.Noty.show(st ? 'Kinorium: статус «' + statusLabel(st) + '» отправлен' : 'Kinorium: статус убран');
        } catch (e) { }
        // FR-28: состав списков «Буду смотреть»/«Просмотрено» изменился — инвалидируем
        // их клиентский кэш (иначе следующее открытие покажет устаревшую страницу до TTL)
        try { kinoriumListCache.evictByLists(['future', 'done']); } catch (e) { }
        // FR-30: инвалидируем мету количеств тех же списков (плитка: старое число + фоновое обновление)
        kinoriumInvalidateListsMeta(['future', 'done']);
      }).catch(function (err) { handleErr(err); });
    }).catch(function () { });
  }

  function isKinoriumFavMenu(items) {
    // В текущем билде Lampa пункты меню «Избранное» несут title без where —
    // детектим по штатным заголовкам (Lang.translate), они не зависят от локали.
    var tb = null, tl = null;
    try { tb = L.Lang.translate('title_book'); tl = L.Lang.translate('title_like'); } catch (e) { }
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it) continue;
      if (it.where === 'kinorium_now') return false;   // уже вставлены
      if ((tb && it.title === tb) || (tl && it.title === tl)) return true;
    }
    return false;
  }

  /**
   * FR-26/FR-27 live-фикс: «сериал» для текущей карточки. Приоритет: флаг из
   * pushTmdbCard со сверкой id (карточки, открытые из списков Кинориума); иначе
   * эвристика по РЕАЛЬНОЙ форме e.data.movie (media_type НЕТ; TV-признаки —
   * first_air_date / number_of_seasons).
   */
  function kinoriumCardSerialFlag() {
    var c = __kinLastCard;
    if (!c) return false;
    if (__kinLastCardSerial && String(__kinLastCardSerial.id) === String(c.id)) {
      return !!__kinLastCardSerial.serial;
    }
    return !!(c.media_type === 'tv' || c.first_air_date || c.number_of_seasons);
  }

  function injectKinoriumItems(options) {
    // Вставляем секцию Kinorium В НАЧАЛО меню (выше штатных пунктов «Закладки» и CUB-статусов).
    // FR-26/FR-27: 6-й пункт «В любимые фильмы/сериалы» (where='kinorium_fav') — заголовок
    // ПО ТИПУ КАРТОЧКИ (media_type 'tv' → сериалы); is_serial для POST берётся уже в
    // kinoriumMenuAction из расширенного резолва (resolveKinoriumIdEx).
    var cardSerial = kinoriumCardSerialFlag();
    var kinoriumSection = [
      { title: 'Kinorium', separator: true },
      { title: 'Смотрю', where: 'kinorium_now' },
      { title: 'Буду смотреть', where: 'kinorium_future' },
      { title: 'Не буду смотреть', where: 'kinorium_never' },
      { title: 'Удалить статус', where: 'kinorium_delete' },
      { title: cardSerial ? 'В любимые сериалы' : 'В любимые фильмы', where: 'kinorium_fav' }
    ];
    options.items = kinoriumSection.concat(options.items);
    var origSelect = options.onSelect;
    options.onSelect = function (item) {
      if (item && item.where && String(item.where).indexOf('kinorium_') === 0) {
        kinoriumMenuAction(item.where);
        return;
      }
      if (origSelect) return origSelect.apply(this, arguments);
    };
  }

  /* v2.21: подсветка блока Kinorium в уже отрендеренном меню «Избранное» —
   * синий заголовок секции, лево-акцентная полоса у трёх пунктов и разделитель
   * после блока, чтобы секция не сливалась с штатными пунктами. */
  function styleKinoriumBlock() {
    try {
      var boxes = document.querySelectorAll('.selectbox');
      if (!boxes.length) return;
      var body = boxes[boxes.length - 1].querySelector('.scroll__body');
      if (!body || !body.children.length) return;
      var kids = body.children;
      /* guard: стилизуем только если начало меню — наша секция */
      var head = kids[0];
      if ((' ' + head.className + ' ').indexOf('settings-param-title') === -1) return;
      if ((head.textContent || '').trim() !== 'Kinorium') return;
      head.classList.add('kinorium-menu-head');
      // FR-26: секция = заголовок + 5 пунктов (6 детей); '--last' — у 6-го (index 5)
      var n = Math.min(kids.length, 6);
      for (var i = 1; i < n; i++) {
        kids[i].classList.add('kinorium-menu-item');
        if (i === 5) kids[i].classList.add('kinorium-menu-item--last');
      }
    } catch (e) { }
  }

  /* CSS блока Kinorium в меню «Избранное» — отдельный инжектор при init
   * (rate-dialog CSS грузится лениво, меню его не ждёт). Идемпотентен. */
  function kinoriumMenuCss() {
    try {
      if (document.querySelector('style[data-kinorium="menu"]')) return;
      var css = [
        '.settings-param-title.kinorium-menu-head{color:#2e9bcb !important}',
        '.selectbox-item.kinorium-menu-item{box-shadow:inset .25em 0 0 #2e9bcb}',
        '.selectbox-item.kinorium-menu-item--last{border-bottom:1px solid rgba(255,255,255,.15)}',
        // Иконка пункта «Кинориум» — PNG (favicon), а не svg ядра. Ядро (app.css) уже задаёт
        // `.menu__ico > img{width:1.5em;height:1.5em}`, НО на focus/hover/traverse инвертирует
        // цвет (`.menu__item.focus .menu__ico > img{filter:invert(1)}` — расчёт на монохромные
        // svg-иконки); цветной favicon инвертировать нельзя → filter:none. Класс пункта —
        // `menu__ico` (единственный в ядре: app.min.js `.menu__ico`, `menu__icon` в ядре НЕТ).
        '.menu__item.kinorium-menu-item .menu__ico>img{width:1.5em;height:1.5em;object-fit:contain;border-radius:.2em;filter:none !important}'
      ].join('');
      var st = document.createElement('style');
      st.setAttribute('data-kinorium', 'menu');
      st.appendChild(document.createTextNode(css));
      (document.head || document.documentElement).appendChild(st);
    } catch (e) { }
  }

  function initKinoriumMenuHook() {
    kinoriumMenuCss();
    if (!L.Select || typeof L.Select.show !== 'function' || L.Select.show.__kinWrapped) return;
    var orig = L.Select.show;
    var wrapped = function (options) {
      var injected = false;
      try {
        if (options && options.items && sEnabled() && hasLocalAuth() && isKinoriumFavMenu(options.items)) {
          injectKinoriumItems(options);
          injected = true;
        }
      } catch (e) { }
      var result = orig.apply(this, arguments);
      if (injected) {
        styleKinoriumBlock();
        setTimeout(styleKinoriumBlock, 80); // fallback: рендер меню может быть асинхронным
      }
      return result;
    };
    wrapped.__kinWrapped = true;
    L.Select.show = wrapped;
  }

  function manualRate(card) {
    try { console.log('[kinorium] rate: manualRate call, busy=' + rateBusy + ', dialogOpen=' + (!!__kinRateClose) + ', cooldown=' + (Date.now() < __kinRateCooldownUntil)); } catch (x) { }
    // игнорируем: резолвим ИЛИ диалог уже открыт (иначе ядровый Controller.enter()
    // ре-активирует звёздочку и отложенный резолв возвращает «исчезнувшую» панель)
    if (rateBusy || __kinRateClose || Date.now() < __kinRateCooldownUntil) return;
    rateBusy = true;
    resolveKinoriumId(card).then(function (kid) {
      rateBusy = false;
      if (!kid) {
        try { L.Noty.show('Kinorium: фильм не найден в Кинориуме'); } catch (e) { }
        return;
      }
      // Порядок: 10 сверху … 1 снизу (запрос пользователя 25.12.2026).
      // Начальный фокус — на 6 (элемент с selected:true).
      var items = [];
      for (var i = 10; i >= 1; i--) items.push({ title: String(i), value: i, selected: i === 6 });
      // Статусы переехали в меню «Избранное» (v2.18, запрос 28.12.2026) —
      // диалог остаётся чистым рейтингом 1–10 (status=done + rating).

      showRateDialog('Kinorium: ваша оценка (1–10)', items, function (a) {
        if (!a) return;
        var status = 'done';
        var rating = a.value > 0 ? a.value : null;
        var payload;
        try {
          payload = buildStatusPayload({
            movie_id: kid,
            status: status,
            rating: rating
          });
        } catch (e) { return; }

        // ручная отправка — всегда (дедуп 24 ч относится к автотриггерам, FR-5)
        request('POST', 'status', payload).then(function () {
          try { L.Noty.show('Kinorium: статус «' + statusLabel(status) + '»' + (payload.rating ? ', оценка ' + payload.rating : '') + ' отправлен'); } catch (e) { }
          // обновим дедуп-метку (автотриггер не задублирует)
          try {
            var last = storageGetJson('kinorium_last_sent', {});
            lruPut(last, String(kid), { status: payload.status, rating: payload.rating || null }, CAP_SENT, TTL_SENT, Date.now());
            storageSetJson('kinorium_last_sent', last);
          } catch (e) { }
        }).catch(function (err) {
          handleErr(err);
          try { L.Noty.show('Kinorium: не удалось отправить статус'); } catch (e) { }
        });
      });
    }).catch(function () { rateBusy = false; });
  }

  /* ================= v2.29: списки Кинориума в меню Lampa (FR-14..FR-17, план D9–D10) =================
   * Пункт левого меню «Кинориум» → экран выбора трёх списков → сетка списка
   * (Lampa.InteractionCategory) → клик по элементу = маппинг kid → TMDB → карточка Lampa.
   * Все ЧИСТЫЕ решения (валидация параметров, URL, скоринг, кэши) — в ядре выше (инвариант 5);
   * здесь только IO/DOM. Деградация (NFR-1/NFR-8/NFR-10): любой сбой — тихий, Lampa не ломается. */

  /* --- CSS экранов/бейджей: свой, ядро Lampa не трогаем (NFR-7) --- */
  function kinoriumListsCss() {
    try {
      if (document.querySelector('style[data-kinorium="lists"]')) return;
      var css = [
        // FR-36 (запрос пользователя 30.12.2026: «сделай по центру страницы»): весь экран
        // выбора — flex-колонка с align-items:center: заголовок и ряд плиток центрируются
        // по горизонтали; перенос на узких экранах — flex-wrap внутри .kinorium-grid.
        '.kinorium-chooser{padding:1.5em 2.5em 3em;display:-webkit-box;display:-webkit-flex;display:flex;-webkit-box-orient:vertical;-webkit-box-direction:normal;-webkit-flex-direction:column;flex-direction:column;-webkit-box-align:center;-webkit-align-items:center;align-items:center}',
        '.kinorium-chooser__title{font-size:2.2em;font-weight:300;color:#fff;margin-bottom:1.2em;text-align:center}',
        // Плитки в ряд (запрос пользователя 28.12.2026), ряд ЦЕНТРИРОВАН по горизонтали
        // (FR-36); подпись и количество — ВНИЗУ плитки (flex-end), текст по центру (FR-36).
        '.kinorium-grid{display:-webkit-box;display:-webkit-flex;display:flex;-webkit-flex-wrap:wrap;flex-wrap:wrap;-webkit-box-pack:center;-webkit-justify-content:center;justify-content:center}',
        // FR-36: плитка РАСШИРЕНА 15em → 18em, чтобы подписи («Любимые фильмы»,
        // «Любимые сериалы») умещались В ОДНУ СТРОКУ (белый title + nowrap).
        '.kinorium-tile{position:relative;width:18em;height:15em;margin:.6em;background:#262829;border-radius:.6em;cursor:pointer;overflow:hidden}',
        // FR-33: цветные плитки — focus-рамка видна ПОВЕРХ любого градиента: inset #2e9bcb
        // дублируется псевдо-слоем ::after (z-index 2 — выше фоновых слоёв bg/scrim);
        // прежнее правило сохранено (fallback-плитка #262829 + регрессия); лёгкое усиление
        // яркости на focus (опция plan.md; -webkit- префикс — webview Android TV)
        '.kinorium-tile.focus{background-color:#353535;box-shadow:inset 0 0 0 .2em #2e9bcb;-webkit-filter:brightness(1.06);filter:brightness(1.06)}',
        '.kinorium-tile.focus::after{content:"";position:absolute;top:0;right:0;bottom:0;left:0;border-radius:.6em;box-shadow:inset 0 0 0 .2em #2e9bcb;z-index:2}',
        // FR-33: слои плитки (порядок appendChild: bg → art → scrim → body). Фоновые слои
        // z-index:0, текст (__body) — z-index:1 (читаемость поверх градиента/скрима).
        '.kinorium-tile__bg{position:absolute;top:0;right:0;bottom:0;left:0;z-index:0}',
        // Палитра data-model.md: 160deg, тёмный угол → насыщенный (белый текст читается).
        // Плоский цвет темы НЕ ставим: на webview без поддержки градиента bg-слой остаётся
        // ПРОЗРАЧНЫМ → виден базовый фон плитки #262829 (edge case US2/3, спека FR-33);
        // -webkit-linear-gradient — для старых webview, стандартный перекрывает его в новых.
        '.kinorium-tile--future .kinorium-tile__bg{background:-webkit-linear-gradient(160deg,#0e3a5c,#2e9bcb);background:linear-gradient(160deg,#0e3a5c,#2e9bcb)}',
        '.kinorium-tile--favorites .kinorium-tile__bg{background:-webkit-linear-gradient(160deg,#7a1a2e,#e07a3f);background:linear-gradient(160deg,#7a1a2e,#e07a3f)}',
        '.kinorium-tile--favorites_serial .kinorium-tile__bg{background:-webkit-linear-gradient(160deg,#3d1466,#9b30b5);background:linear-gradient(160deg,#3d1466,#9b30b5)}',
        '.kinorium-tile--done .kinorium-tile__bg{background:-webkit-linear-gradient(160deg,#0b4f3a,#2bb08a);background:linear-gradient(160deg,#0b4f3a,#2bb08a)}',
        // глиф темы: top-right, крупный, полупрозрачный (.32), подпись снизу НЕ перекрывает
        '.kinorium-tile__art{position:absolute;top:.7em;right:.9em;font-size:4.2em;line-height:1;opacity:.32;z-index:0;-webkit-user-select:none;user-select:none}',
        // скрим: затемнение к низу под текст (белый title + количество читаемы на любом из 4)
        '.kinorium-tile__scrim{position:absolute;top:0;right:0;bottom:0;left:0;z-index:0;background:-webkit-linear-gradient(180deg,rgba(0,0,0,0) 45%,rgba(0,0,0,.6) 100%);background:linear-gradient(180deg,rgba(0,0,0,0) 45%,rgba(0,0,0,.6) 100%)}',
        // FR-36: текст плитки ПО ЦЕНТРУ (body text-align:center) и В ОДНУ СТРОКУ
        // (title white-space:nowrap + расширенная плитка 18em — см. выше).
        '.kinorium-tile__body{position:absolute;top:0;right:0;bottom:0;left:0;z-index:1;display:-webkit-box;display:-webkit-flex;display:flex;-webkit-box-orient:vertical;-webkit-box-direction:normal;-webkit-flex-direction:column;flex-direction:column;-webkit-box-pack:end;-webkit-justify-content:flex-end;justify-content:flex-end;padding:1.2em;text-align:center}',
        '.kinorium-tile__title{font-size:1.5em;color:#fff;line-height:1.2;white-space:nowrap}',
        // FR-33: количество — контрастный белый (было #2e9bcb — на цветном фоне белый читается
        // лучше; на fallback-плитке #262829 тоже читаемо)
        '.kinorium-tile__count{font-size:1.2em;color:rgba(255,255,255,.85);margin-top:.5em}',
        // бейдж в .card__view (ядро туда же кладёт .card__type/.card__vote/.card__quality;
        // .card__view{position:relative;padding-bottom:150%} — app.css ядра :3457).
        // Геометрия right/bottom и фон — как у ядрового .card__vote (app.css :3695-3699),
        // но МЕНЬШЕ (0.8em) и акцентным цветом; у наших элементов vote_average нет
        // (ядро :63399-63401 ставит .card__vote только при vote>0) → перекрытия нет.
        '.kinorium-card-badge{position:absolute;right:.3em;bottom:.3em;background:rgba(0,0,0,.5);color:#2e9bcb;font-size:.8em;font-weight:700;padding:.2em .5em;border-radius:1em;z-index:1;white-space:nowrap}',
        // FR-22/D16: правая выезжающая панель фильтра/сортировки (триггер — правый ввод у
        // правого края сетки). z-index 40: выше слоя activity (activity--active z=1), ниже
        // .selectbox (55) / .modal--overlay (60) / .noty (99) — app.css ядра :7553/:10307/:14193.
        // Фон — тёмный Lampa, скруглён ЛЕВЫЙ край, тень; slide-in: translateX(100%)→0, .25s.
        '.kinorium-drawer{position:fixed;top:0;right:0;bottom:0;width:22em;max-width:90vw;z-index:40;background:rgba(0,0,0,.85);-webkit-transform:translateX(100%);transform:translateX(100%);-webkit-transition:-webkit-transform .25s ease;transition:transform .25s ease;border-radius:.8em 0 0 .8em;box-shadow:-6px 0 30px rgba(0,0,0,.45);overflow-y:auto;-webkit-overflow-scrolling:touch}',
        // FR-35 (запрос пользователя 29.12.2026: «сделай это меню посередине»): контент
        // панели ВИЦЕНТРИРОВАН. Безопасный паттерн: min-height:100% + flex-center —
        // короткий уровень 1 центрируется, ДЛИННЫЙ уровень 2 растягивает обёртку
        // (scroll без обрезки верха). Padding перенесён сюда (на .kinorium-drawer
        // padding убран — иначе min-height:100% + padding давали бы лишний скролл).
        '.kinorium-drawer__inner{min-height:100%;box-sizing:border-box;padding:1em 0 2em;display:-webkit-box;display:-webkit-flex;display:flex;-webkit-box-orient:vertical;-webkit-box-direction:normal;-webkit-flex-direction:column;flex-direction:column;-webkit-box-pack:center;-webkit-justify-content:center;justify-content:center}',
        '.kinorium-drawer--open{-webkit-transform:translateX(0);transform:translateX(0)}',
        '.kinorium-drawer__section{padding:1.4em 2em .4em;font-size:1em;letter-spacing:.08em;color:rgba(255,255,255,.45)}',
        '.kinorium-drawer__item{padding:.9em 2em;font-size:1.25em;line-height:1.3;color:rgba(255,255,255,.85);cursor:pointer}',
        // focus — как у ядровых .selectbox-item .focus (подсветка #353535) + inset-линия
        // акцентом #2e9bcb (паттерн .kinorium-tile.focus в этом же блобе)
        '.kinorium-drawer__item.focus{background-color:#353535;box-shadow:inset .25em 0 0 #2e9bcb}',
        '.kinorium-drawer__item.selected{color:#2e9bcb}',
        // FR-25/D18: FAB «≡» — мобильный вход в панель (touch+future): fixed правый край
        // по вертикали, z-index 30 — НИЖЕ панели (40): открытая панель накрывает FAB
        '.kinorium-fab{position:fixed;right:0;top:50%;width:3.2em;height:3.2em;margin-top:-1.6em;background:rgba(0,0,0,.6);color:#2e9bcb;font-size:1.6em;line-height:3.2em;text-align:center;border-radius:.8em 0 0 .8em;z-index:30;cursor:pointer;-webkit-user-select:none;user-select:none}',
        // FR-23: псевдо-карточка «≡ Меню» в конце сетки — плитка БЕЗ постера (оверлей
        // поверх пустого .card__view), акцент #2e9bcb; focus — как у .kinorium-tile.focus
        '.kinorium-menu-tile .card__view{background:#212324}',
        '.kinorium-menu-tile__overlay{position:absolute;top:0;right:0;bottom:0;left:0;display:-webkit-box;display:-webkit-flex;display:flex;-webkit-box-orient:vertical;-webkit-box-direction:normal;-webkit-flex-direction:column;flex-direction:column;-webkit-box-align:center;-webkit-align-items:center;align-items:center;-webkit-box-pack:center;-webkit-justify-content:center;justify-content:center;background:#262829;border-radius:.6em;cursor:pointer}',
        '.kinorium-menu-tile__icon{font-size:3em;line-height:1;color:#2e9bcb}',
        '.kinorium-menu-tile__label{margin-top:.5em;font-size:.95em;color:rgba(255,255,255,.75);text-align:center;padding:0 .5em}',
        '.kinorium-menu-tile.focus .kinorium-menu-tile__overlay{box-shadow:inset 0 0 0 .2em #2e9bcb}'
      ].join('');
      var st = document.createElement('style');
      st.setAttribute('data-kinorium', 'lists');
      st.appendChild(document.createTextNode(css));
      (document.head || document.documentElement).appendChild(st);
    } catch (e) { }
  }

  /* --- пункт левого меню «Кинориум» (FR-14) ---
   * Паттерн /opt/lampac/plugins/kinopoisk.js: li.menu__item.selector + .menu__ico(иконка)
   * + .menu__text; append в $('.menu .menu__list').eq(0); обработчик hover:enter
   * (клик ядро конвертирует в hover:enter — Controller.bindEvents); инициализация
   * window.appready / Lampa.Listener.follow('app') c type=='ready'.
   * Пункт виден ВСЕГДА (решение plan D9): без авторизации при клике — Noty.
   * Отличие от kinopoisk.js: иконка — PNG-favicon (data-URI), а не svg. */
  // Favicon Кинориума: https://ru.kinorium.com/favicon.ico (PNG 64x64 RGBA), встроен как data-URI
  // (внешних файлов в плагине нет — одна строка base64; ядро рендерит .menu__ico>img 1.5em×1.5em,
  //  см. app.css `.menu__ico > img`; цвет ядра на focus/hover инвертирует — гасим своим правилом
  //  в kinoriumMenuCss, иначе цветной favicon стал бы негативом).
  var KINORIUM_ICON_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAACXBIWXMAAA7EAAAOxAGVKw4bAAAQ50lEQVR4nM2bf5BeVXnHP8/ZN5vNsqzpNsRtTJkYkkzM7oZoq1WnQ2OgQJ3qYAYBtYgQIWZAW4bSmEkjQRrSlBGkkIkJxg4gSKk6gDqlHUZpSnVKmTTZXyCJiBDiTiYT1rgsYfPe59s/7o/33vdXdhdse2bO3Pfe977nnO/3ec7z45zzGr+pMvRyIPp1F66FOGcivRuxAGcpMBenA2hHFnCNIUZxjiGGkQ4Q2SDYIYznOX32cd77Dv9NDNPe8hZ/9rMSr51YhrgC1wrEIkQ3opUUQv6qpLqSa/ZsAtlhXM8jGwTup3PmIB9YXH4rh/vWECDBwLPLkM5DXAtahAgZIKgPOg9c9b4rfHbEc4idiB/yp72D2Jsf/ptvoX9oLuIq0OWJtFuzQcPUCMiDbkSGU0YcxNlNi93HR3uPvJnhT5+AgaG5OB9FugXRDVUDhgroaiAIPOnaBbL4mv6mKQF5jbFjyDYge4SP90yLiOkRsH9oAdIOZOcgtWcgUwDV9zXaoLhrJ54+KQEFkqieAhUCiuSMI9uD+HMu7Xt+qlCmRsDwcCtv+DVgG5G6C9LOX6ufF2oDla+u1c+jpL1qY1m5jiC2EGwXn+ibeOsJ2D/cQVnXgTYB7TUAJ0NCKvlU6kqkiY3jGkYcR3TjLES01dWGRgTEn8fAtqHw91zec/ytI2Dv8Bwi3wGsBkIN2KbgqyReqSfAnga7DcKTrHrXWNbfPz/biaLLcH0K55xMc5wicXmCoqxdB/suCmu5oufYmyfgv4a6EFuRrsGqgKb3zUiQcs8sR4jdSmA7H+o9XL/fVwJHRucT+W04q5FKp/QSle8c+DoeNrKm9+j0CfjPoU6k3cDFBdBQYb4APA+2ESGMg32Vc3s3Nu07Ld97toNytBX36woEpoDTsdRMB4Hs24TSlVy1bKx+46k61ytPH2zF+QLO6ip2mxs1WVIpSqdCyNNgd00KPMBH3jWG2S2IkZq+8uDrk72acnQdXx9unToBJ9+4hkjrcUJGQFojUfMsdU+upFoDwmwr5/aMTJoAgIt6jiDbiigXhNFoClSmW8B9E+XyNVMj4KmhJbg2IjqKlle1oGrdUTNrPQqlp6YEPi3iGcSR5HNtzZ4rdzUQ7YiNbB9aMDkC/n1oLq47cXVn0qzMqZz0VSX1ZmRkdZjzlo5PiwB0GHEos/bVEi9Iv1pg6sajHdw1MPfUBDgXEemcYsNWAVqreo4oVwGtrQLcRqcHHojsBE4c4NTTAKloIKttAjoH6aPNCfjRs3OJfCuivThw5QGXcQYR67HwbtrbZrGqbwaEd2D2MWTfRRyt45rAVSOBSZdYldsbTsFTVacd1y3c2V8YQ4UACaLo0zhdNZIrSvcbYJeyqu/vWNmzjw8sjqVybs9hzu19BLMrwdZkJBQHuYTHh9qmRYCrmzhKTAmp7wmaE9JNpKt4WFmzFQKeGO7FtaZm/kZJdRtH9rf8cd9azu0dbjjQ83qOc37vY3i4AKe/yg50UtbqLF6YSrHwJzjzajUgp/oZKVYRWJ6s+HeX8/LAsloCXKtwFsVujnpsPoWHOyY/4tZ9mN1cS6iu4NGh7imBf/CnXbhfVQCjnIFObVSelAxX7nl8vwjpvPTrOK77wYESdmI/sIz6xWkJ7+WCnr1TGjjAowP/ApyfuSXkyO4jtFzLRctO7REeGJqHR9uJuCgDlAGrknyzqZDdC2TP/5Z39Lz6xbPKsQbYG72IpU3mzguoa9+UwQOI76AkOo9rwPVJytEmvjPU1fS3Dz07OwF/YQF0szzg1MYQxKJRvbYMoMT3XglEr15Os6jQeJILf8cbft+sOMNII8C8XBrcivRFiC7jH/u34NaPOIxxAuggohtxPhMnr8aZXwGfVnksFA4hRoESYg6yhbjmNpR8nHqDKwBXdN4+dGMJ/9Vs0PJCplcED9A0o2paxBhiPOeP8xJZAOyIgegwzkTi6roRZ9aXoh0GdgKPEcIhZrWM8holODmHyBYC65AuIl1PKBhHwIUJTFox/nrUVULRIqQlDfPC2Kp2TJuAiDbM2jLDlHdd8X0JaQGwoCa7y94TuJWBpwgtn2JNT3UKXQYOAYfYqT28PnAe0m48R2IS0JmEyTDXIoyFAbf5uHUnrq5BBMeSaRMgm4NrdkEd66/mNHlmYDwDLevqgC+WtQZ/sfwJxAako0UtiKWPwKDb4MyAqxdXa8OYPnaJK3nk2am5rowA/whOR8PwOKK2z8KKj0CcANZxdc9zk+63q/MhsDvyIXIQqfpjTqtFenfAWdzEWqaDaKUcfZYf/byxoaxXHu7vxrl40pFangTyfl5Pclbf1LzQle90gn0d2XgKPu0nVMawICAtyySQRX11auSf58jYxZMewIND3ZxkO05XwVXFydMzYJfSWjqD0owzkF2Osw+XF5KvOJ0tI77Fh6axgn/D8iOIxy2b/2DJOkVsB1hSwqn1xaK4WBYbwrmgbXxr4DCf6Gue0z/40zaiN7YBH86eVZzo04i1XNHXn/vFN9k9MIx0D+I9WYAT/+44wQ5NDXmlBNkwaLUl89/ITQNZdwln9uSaEsAC0A94oP9BYDctdpDL+uIU96GhEiej+cBKym98HnhPAXhKquwmriyAj8uavr3s6r8Z6dG80UKcIPIT0yXA3F9FYA6GYakbdAjQUSJd9Zl86cT4HOJ8Ir3Aff2HME4wEc1FzAf1ImvP3lbuKsaw0p6GLYeWJzhZnqC4v9iGwvQySMBkZ+CKJe9UvECyWlRK5mStyp/qXiwEFlYkmw7YKu9k1/TGJujwxrs2UWkCRV6IGUQXohf44dSgxyU4H1RmBNMgKJkCWAh4EqXlDR6nuG/mz2s9SOWZazbHo+WNCZh4H662rL9K9Pix6YCf9eWBeZLeZ7mxhdj4JdOBsYAzVvD/qTco3KsWTL13PP9O3pdnAVagzE3sHKyNKe4emE/km2rS8fh+JbfvX83tQ5N2w62b+zsi91tMtKVSD8n4TGCRMDFawjkCzK+oeLVBqKPSebU2GwX2gO0DXgP7XcT7cX4/i/stIcMA14UQ3cWOwU0s7XmO1w8GXnx9abIUt6oQt+e1CTYRooNArQGtV0yX4FodSztnBNNQGGFwzNi1/wHgkwmYJiTkngkwewm4j9C6jTVLa3dedvZ/ENf1pPuJ1QSKMvASIgDzEaUa8KknIN0+t8NgV2D+Y/5qRd21hJlfHugm8k8C23CVglK/n5//cTxg8M0S4sUKMMUkVBu9avBwJF7701OsWVrfqK1d/mO+NvAc0hiuPwNKBZcIJVIjWktO7X1MxjzEvWCPh1v339PaOmPvib9cNgFw2pbBrpPlaKUiv9ak9xtWsmrDl9eG2AgeMHb2X4zrASDePjqV9YdDWFjD5/r+tS7w6rJjcDaR34HrMwUua6ZUHQIKa3pKJFkJZhATJkZMtJqYa8m5JMvcnAjJNXWBaUVMBAufCJR5CdlIXQNY7R0cUHgI8eSkwAOs6x0F2wJM1PUe9fqJjWgZ4akxLapv/J65tVqc8nab58GTBTx4Ct4yYpLriLkOBcQLuA4WBpYnoUCIjaGwhXWTP4EBwHV9B3Huq+86M29xFPg2xkcotbyd9StmzJ7ZeVpLsN8LsMFkg8GtbB4DCIKQqHdwq6h4WmUEt2IGmLsG8VzJeL5EW8sxXi/vQ6wCalU0/9n4Mdf1TG93x/k3xGcgMXZpu/HnEcyuJrCHG5ZnJztGr3/nCWAvsLe0Zf9jBtdL+mw6DShINH+vDCiqZIKx4Us0whgsnT7neOCzPQ52L8WFywZV/zEt8ABuhxDHcm2RHJnZC3YBNy7/fh58dSlvPHv45Kazrw7idhMnzGO/HjxR96rPaQ3ZdMkbQDxEdv/hze/wOLBoPW0Y54Vaq1td7U2sDWqCeM0vp/YGCjcx4/TByTZTCi23Beyp6rmeBTuyxN9TmPOh+O5zb/NZg5CuBK89q4xzF54YqkY10vTXBuP9xo4qo/YY6/u+z/Xv9FM3EJfxL/WN4NwU3Dyz7Kn00zkexdY/JSiIihdwK5ts58G74yO3ub1BewJxsK7kK3H54mkT4FqAqzPLyJxywB6dTlPtLe1Pm3gpkzpVRlBJ2pszjpCQBAdRJbGqEHBm3zDi/sq+vyrxfcVNXcgdA1NOTXseHgrB7dIgQiwtI4gRczXeY2xSjm1eXDZnT0gAx7lKrXfIR38hyS9M7F55zvJsylUIuMQA+wZuI9nxlsSPVpIbzecNfZgplgMHfAXOH2bWOpbOmDnTPCwBJo4iSwBDSIwfymtBYhNkGBBkx2aUWu77p0sq0V0xu7px+RFgE9J4IShJssFYerq55W/3r5jsQGduGVjo7ncGV5tFSRvx3GwjUsPDS6cqQeoMytmTrN3ifUy2MLdxxIZXvlo8XF2TXpYUHgtue6obClEagWkZZX2l9db+5vt6wKxt+zo88q+Y6/3VkZyJroCdso1GxdyWFECTtwFVXiGOG/aY2SM17dRrfObWoQXlcvknJroVp42AIeKWTAA2aMY2E493zpx57Oj6pQ7w9tt+GV4dP9aFyucDNyC9J+tMSZfK2rz7xC1nf36q4H/7xoH5URT9wmTByG125FxftgkCBGcktLT80Svbaw9TN1xrbr15/3VC24D2/HMRR1NJGUP2dIBBwQHipY/FcvVi9j6g03KHJ63qitnRgL3rtb9ZPun4omvzgRLHX7sJ8deFxCeN8NI+sghRY4ZtOPy1s++u116pUUehZcYulcsdkm8BC2nMmgMP0GFiFWhVnsl0/Q3IpBCTkJCXaIK55hjseNuGoWt/tXVy5/3tV69dIvG5tN009C1qAKkGuJltmxXCrobtNeusffP+jsj1D6RHZdOT3pZ2XvVMVQ3m7wWWvkueGBsP0sOlWaetPbZ5ccMka+VmMTg6sFLye4EzM6DpUnfaR0YAGPbtlqA1L+9Y0TDEPuV2y2lf2jfHZVuQak9bplKo84xk+akCPrlasrpj8cDj7w0zPWOyu8xsT9uM0qFf3rqsDDD3hv1dXraFMl9rbpeBOvJzPm27QkhqFG1XwDa8vGt50xPjk9pv6tjU3+WunaDKcfk4o8oAK2nMSBeWcn+DoUIA5AaaU2PiqTFuMGjisGFHkNpMzEMsAhYUflct7UwY5ia+G6R1L9+z4pS2ZdIbbqdv2tepiC9Itj6TQtZEDD+TeM7Sp6tscTiaGKvsTxMVQDUGkiLAfPvFuZ6kuLHlHzezW1rg7l/sOrvhCfFpEQDQtXGgtRxF10hsJP2jVIYrT0AFQP3PCRHVbrFKwhAbVJGktVQZvOQ3cQxgIxhbZrTO2PXz7ct+A3+ZyZWu9QNLIvmdiHOQ2mU5VcxsYs7gpeAyTcgBTQmpxAYFQqxaG8j1hcXTRuyhpbTu0M6eF6eKZVoEAHSt75+riIsk3wrxFnh+8TxdexfNNKHybkUjiO0L1MQOdeb7iIlNZuGxl+7p+1/821yunHHj4NzIo0/jrEEswuK/thT8P3mQFZtRkHR2TRMxZRsZ2bvxnJ8wcdAC97cE+8aLO5f/H/1xMlc+/rD40U8GepHOE7raZEuRsjwjJUPEsblQYQ7n44V0OsSDq7hKwxzpoGHbTfbEH1zQN5zP6qZb3hIC8mXR5gOlXx97vRd0uUSvpKUm6wa11gZCVQYwVXUA2QRoxJyDZravBbs32GnDL9xz1v/DP0/XKfM2vxI0Otrp5fISsPnm6k1WlJaZ6AJmE4fSbjAOGkM2gnje4EWw/zZ4qeS80E7LsaHdPZNeNptK+R/D6Yq2oBzhAAAAAABJRU5ErkJggg==';
  var KINORIUM_MENU_ICON = '<img src="data:image/png;base64,' + KINORIUM_ICON_B64 + '" alt="Кинориум">';

  function initKinoriumMenu() {
    if (window.__kinoriumMenu) return;
    window.__kinoriumMenu = true;

    function add() {
      try {
        var $lists = window.$('.menu .menu__list');
        if (!$lists || !$lists.length) return;
        if ($lists.eq(0).find('.kinorium-menu-item').length) return;   // идемпотентно (перезагрузка меню)

        var button = window.$('<li class="menu__item selector kinorium-menu-item">' +
          '<div class="menu__ico">' + KINORIUM_MENU_ICON + '</div>' +
          '<div class="menu__text">Кинориум</div></li>');

        button.on('hover:enter', function () {
          // FR-14: нет локальной авторизации → явная подсказка (ответ на ДЕЙСТВИЕ
          // пользователя, в отличие от тихого режима фоновых вызовов — contracts §7.1)
          if (!hasLocalAuth()) {
            noty('Войдите в Кинориум (настройки плагина)');
            return;
          }
          window.Lampa.Activity.push({ url: '', title: 'Кинориум', component: 'kinorium', page: 1 });
        });

        $lists.eq(0).append(button);
      } catch (e) { }
    }

    if (window.appready) add();
    else {
      try {
        window.Lampa.Listener.follow('app', function (e) { if (e && e.type == 'ready') add(); });
      } catch (e) { }
    }
  }

  function initKinoriumComponents() {
    if (window.__kinoriumComponents) return;
    if (!window.Lampa || !window.Lampa.Component || typeof window.Lampa.Component.add !== 'function') return;
    window.__kinoriumComponents = true;
    window.Lampa.Component.add('kinorium', kinoriumChooser);
    window.Lampa.Component.add('kinorium_list', kinoriumListComponent);
  }

  /* ---------- экран выбора списков: 3 плитки + количество (FR-15) ---------- */

  function kinoriumChooser(object) {
    var self = this;
    var html = document.createElement('div');
    var body = document.createElement('div');
    var tiles = [];

    function setCount(list, total) {
      for (var i = 0; i < tiles.length; i++) {
        if (tiles[i].list !== list) continue;
        tiles[i].count.textContent = (total === null || total === undefined) ? '…' : (total + ' шт.');
      }
    }

    /**
     * Количество записей — FR-30 stale-while-revalidate: kinorium_lists_meta через
     * listsMetaEntry/listsMetaPlan — плитка СРАЗУ показывает последнее известное total;
     * запрос уходит только если записи нет (fg, как прежде: GET lists/<list>?page=1&perpage=1,
     * серверный кэш 10 мин сгладит) либо данным старше TTL_META_REFRESH (1 час) /
     * они инвалидированы мутацией (ts=0) — фоновый запрос (bg) обновит плитку по успеху.
     * Плитки рендерятся СРАЗУ, количество подставляется асинхронно (не блокируем показ).
     */
    function loadCounts() {
      for (var i = 0; i < LISTS.length; i++) {
        (function (list) {
          var entry = listsMetaEntry(storageGetJson('kinorium_lists_meta', {}), list);
          var plan = listsMetaPlan(entry, Date.now());
          setCount(list, plan.show);
          if (plan.fetch === 'none') return;

          var bg = plan.fetch === 'bg';
          request('GET', buildListsPath(list, 1, 1)).then(function (resp) {
            if (!resp || resp.ok !== true) return;
            var total = parseInt(resp.total, 10);
            if (isNaN(total)) return;
            setCount(list, total);
            storageSetJson('kinorium_lists_meta',
              listsMetaSet(storageGetJson('kinorium_lists_meta', {}), list, total, Date.now()));
          }).catch(function (err) {
            // FR-30: фоновое обновление (bg) молчит — старое total остаётся на плитке (NFR-1),
            // без handleErr/Noty; foreground (записи нет) деградирует тихо: плитки остаются с «…»
            if (!bg) handleErr(err);
          });
        })(LISTS[i]);
      }
    }

    this.create = function () {
      kinoriumListsCss();
      html.className = 'kinorium-chooser';

      var head = document.createElement('div');
      head.className = 'kinorium-chooser__title';
      head.textContent = 'Кинориум — списки';
      html.appendChild(head);

      body.className = 'kinorium-chooser__body';
      var grid = document.createElement('div');
      grid.className = 'kinorium-grid';
      for (var i = 0; i < LISTS.length; i++) {
        (function (list) {
          // FR-33: плитка со слоями строится ЧИСТЫМ билдером kinoriumTileNode
          // (инъектируемый document): модификатор темы + bg → art → scrim → body;
          // create() лишь ставит её в сетку, запоминает счётчик и вешает клик.
          // НОЛЬ сетевых запросов (градиенты — CSS, глифы — системный шрифт; конституция II).
          var node = kinoriumTileNode(list, document);
          var tile = node.el;
          grid.appendChild(tile);
          tiles.push({ list: list, el: tile, count: node.count });

          window.$(tile).on('hover:enter', function () {
            window.Lampa.Activity.push({
              url: '',
              title: listTitle(list),
              component: 'kinorium_list',
              list: list,
              page: 1
            });
          });
        })(LISTS[i]);
      }

      body.appendChild(grid);
      html.appendChild(body);
      if (self.activity) self.activity.loader(false);
      loadCounts();
    };

    this.render = function (js) { return js ? html : window.$(html); };

    // live-баг 28.12.2026 (краш при стрелках на экране выбора): ядро 3.4.7 НЕ экспортирует
    // Navigator в window.Lampa (внутренний модуль; Lampa.Navigator === undefined), а
    // неguarded canmove/move роняли хендлеры Controller (TypeError reading 'canmove').
    // Navigator используем ТОЛЬКО если он реально есть; иначе — ручной фокус плиток
    // (Controller.collectionFocus экспортирован и работает).
    function canNav() {
      try {
        var Nav = window.Lampa && window.Lampa.Navigator;
        return !!(Nav && typeof Nav.canmove === 'function' && typeof Nav.move === 'function');
      } catch (e) { return false; }
    }
    /** Ручной фокус плиток (fallback без Navigator): delta -1 влево / +1 вправо; true если сдвинули. */
    function tileMove(delta) {
      try {
        var cur = -1;
        for (var i = 0; i < tiles.length; i++) {
          if (tiles[i].el.classList && tiles[i].el.classList.contains('focus')) { cur = i; break; }
        }
        if (cur < 0) cur = delta > 0 ? -1 : 0;
        var next = cur + delta;
        if (next < 0 || next >= tiles.length) return false;
        window.Lampa.Controller.collectionFocus(tiles[next].el, body);
        return true;
      } catch (e) { return false; }
    }

    this.start = function () {
      window.Lampa.Controller.add('content', {
        link: self,
        toggle: function () {
          window.Lampa.Controller.collectionSet(body);
          window.Lampa.Controller.collectionFocus(tiles.length ? tiles[0].el : false, body);
        },
        left: function () {
          if (canNav()) {
            if (window.Lampa.Navigator.canmove('left')) window.Lampa.Navigator.move('left');
            else window.Lampa.Controller.toggle('menu');
          } else if (!tileMove(-1)) window.Lampa.Controller.toggle('menu');
        },
        right: function () {
          if (canNav()) window.Lampa.Navigator.move('right');
          else tileMove(1);
        },
        up: function () {
          if (canNav()) {
            if (window.Lampa.Navigator.canmove('up')) window.Lampa.Navigator.move('up');
            else window.Lampa.Controller.toggle('head');
          } else window.Lampa.Controller.toggle('head');
        },
        down: function () {
          // сетка плиток в одну строку — вниз no-op (как ядро при canmove('down')==false)
          if (canNav() && window.Lampa.Navigator.canmove('down')) window.Lampa.Navigator.move('down');
        },
        back: function () { window.Lampa.Activity.backward(); }
      });
      window.Lampa.Controller.toggle('content');
    };

    this.pause = function () { };
    this.stop = function () { };
    this.refresh = function () { };
    this.destroy = function () {
      tiles = [];
      try { html.remove(); } catch (e) { }
    };
  }

  /* ---------- сетка списка (FR-16): Lampa.InteractionCategory + свои хуки ---------- */

  function kinoriumListComponent(object) {
    var list = (object && object.list) ? object.list : 'future';
    // FR-20/FR-21/FR-24: состояние экрана (фильтр годов + сортировка + тип) — из модульного
    // состояния по списку (kinoriumListStateFor: replace-параметры object ИЛИ дефолты при
    // свежем открытии с плиток). Кэш меты (kinorium_lists_meta) состоянием НЕ затрагивается:
    // мета используется только для количеств на плитках экрана-выбора (полный total без
    // фильтра — меню показывает общий размер списка), а total_pages списка приходит из
    // ответа; постеры-резолв ключуются по kid и от лет/типа не зависят (FR-21 п.5).
    var listState = kinoriumListStateFor(list, object);
    var years = listState.years;
    var order = listState.order;
    var type = listState.type;
    var comp = new window.Lampa.InteractionCategory(object);

    comp.create = function () {
      // стили бейджей — и на экране списка тоже (идемпотентно: guard style[data-kinorium="lists"];
      // раньше CSS ставился только в create() экрана-выбора — при прямом открытии activity
      // списка без chooser бейджи остались бы без оформления)
      kinoriumListsCss();
      // FR-19: сессия постеров и реестр карточек — новые на каждое открытие списка
      kinoriumPosterUrls = {};
      kinoriumRendered = {};
      kinoriumFetchList(list, 1, LISTS_PERPAGE, this.build.bind(this), this.empty.bind(this), years, order, type);
    };

    // ИМЯ МЕТОДА ПАГИНАЦИИ ЯДРА — nextPageReuest (ИСТОРИЧЕСКАЯ ОПЕЧАТКА Lampa 3.4.7,
    // подтверждено в app.min.js: `this.nextPageReuest = function (object, resolve, reject)`;
    // написания `nextPageRequest` в ядре НЕТ — опечатку воспроизводит и plugins/kinopoisk.js).
    comp.nextPageReuest = function (object, resolve, reject) {
      // ядро инкрементирует object.page САМО перед вызовом (next(): object.page++ → nextPageReuest)
      var page = (object && object.page) ? object.page : 1;
      // FR-20/FR-21/FR-24: пагинация сохраняет фильтр годов, сортировку И тип (years/order/
      // type — из замыкания компонента; Activity.replace сбрасывает page:1, поэтому новая
      // страница всегда с тем же состоянием)
      kinoriumFetchList(list, page, LISTS_PERPAGE, resolve.bind(this), reject.bind(this), years, order, type);
    };

    // ПЕРЕХВАТ КЛИКА ПО ЭЛЕМЕНТУ (D9/FR-17, требование SC-12): в append() ядро навешивает
    //   card.onEnter = function () { Activity.push({component:'full', id: element.id, …}) }
    // — для нашего элемента id это kid Кинориума, такой карточки у ядра НЕТ.
    // Порядок в append() (app.min.js): card.create() → body.appendChild(card.render(true))
    // (:64541) → items.push → хук `if (_this2.cardRender) _this2.cardRender(object, element,
    // card)` (:64543) → Controller.collectionAppend. То есть хук вызывается УЖЕ ПОСЛЕ вставки
    // карточки в DOM, но в том же синхронном блоке forEach — до того, как элемент увидит
    // пользователь. Подмена onEnter после create() работает потому, что Card.create() не
    // «запекает» обработчик, а читает свойство в момент события:
    //   this.card.addEventListener('hover:enter', function () {
    //     if (_this4.onEnter) _this4.onEnter(_this4.card, data);   // :63740-63742
    //   });
    // DOM ядро при этом не мутирует — меняем только свойство card.onEnter.
    comp.cardRender = function (object, element, card) {
      // FR-23/D17: псевдо-карточка «≡ Меню» в конце сетки (page==total_pages) — своя
      // отрисовка + onEnter → панель (детерминированный вход вместо «правого ввода»)
      if (element && element.kinorium_menu_tile) {
        kinoriumRenderMenuTile(card, list, comp);
        return;
      }
      card.onEnter = function () { openKinoriumCard(element); };
      kinoriumDecorateCard(card, element);
      kinoriumRegisterRendered(element, card);   // FR-19: реестр + отложенная подмена постера
    };

    // FR-22/FR-23: триггер двухуровневой панели (правый ввод у края; детерминированные
    // входы — псевдо-карточка «Меню» в конце сетки и FAB на touch-устройствах).
    // Жизненный цикл слушателей/DOM: ставим в start(), снимаем в pause()/destroy()
    // (ActivitySlide: :55901/:55917/:56016). Обёртки сохраняют ядровые start/pause/destroy
    // (Component$2 :64592/:64627/:64635).
    var kinStart = comp.start;
    comp.start = function () {
      if (kinStart) kinStart.apply(this, arguments);
      kinoriumInstallDrawerTrigger(list, this, object);   // FR-22/FR-23: правый ввод у края
      kinoriumInstallFab(list, this);                     // FR-25: FAB «≡» (touch+future)
    };
    var kinPause = comp.pause;
    comp.pause = function () {
      kinoriumRemoveDrawerTrigger();   // FR-22: без утечек слушателей
      kinoriumRemoveFab();             // FR-25: FAB снят, пока экран не в фокусе
      kinoriumCloseDrawer();           // FR-22: панель закрыта, пока экран не в фокусе
      if (kinPause) kinPause.apply(this, arguments);
    };
    var kinDestroy = comp.destroy;
    comp.destroy = function () {
      kinoriumRemoveDrawerTrigger();   // FR-22
      kinoriumRemoveFab();             // FR-25
      kinoriumCloseDrawer();           // FR-22 (при Activity.replace панель уже закрыта — no-op)
      if (kinDestroy) kinDestroy.apply(this, arguments);
    };

    return comp;
  }

  /**
   * Запрос страницы списка к прокси + приведение к формату ядра InteractionCategory.
   * Формат oncomplete (app.min.js build/append + паттерн kinopoisk.js):
   * {secuses:true, page:N, total_pages:M, results:[…]} — ключ `secuses` С ОПЕЧАТКОЙ ЯДРА.
   * Пустая выдача → results:[] → ядро само показывает штатное empty-состояние (NFR-8).
   * years/order/type — FR-20/FR-21/FR-24: фильтр годов ({min,max}|null), сортировка
   * (allowlist ORDER_VALUES) и тип (allowlist TYPE_VALUES) для «Буду смотреть»; пагинация
   * сохраняет все три (nextPageReuest пробрасывает те же значения из замыкания компонента).
   * FR-23: на ПОСЛЕДНЕЙ странице (page==total_pages) в results добавляется псевдо-элемент
   * «≡ Меню» (appendMenuTile) — детерминированный вход в панель фильтра/сортировки.
   *
   * live-баг 1 (live 28.12.2026): type≠all → серверный FULL-SCAN (холод ≈ 10–30 с через
   * Gate 1 запрос/с) — дефолтный таймаут 15 с НЕ покрывал скан → клиентский timeout →
   * empty-состояние («Здесь пусто») при уже идущем на сервере скане. Фикс: (b) таймаут
   * 30000 для type≠all (years/order — серверная фильтрация upstream, дёшево, НЕ трогаем);
   * (c) ОДИН тихий retry при err.code timeout/network (второй ответ попадает в прогретый
   * скан-кэш — быстрый), максимум ОДИН console.warn за сессию, без Noty; (d) после retry —
   * тихая деградация: handleErr для timeout/network молчалив (без Noty), onerror → штатное
   * empty-состояние ядра (кнопка «Обновить» не ломается — повтор уже из кэша).
   */
  var kinoriumScanRetryWarned = false;   // live-баг 1 (c): warn о retry — не более ОДНОГО за сессию

  /* FR-28/D21: экземпляр кэша страниц списков — персистентность через Storage устройства
   * (kinorium_list_cache). Лимиты: ≤300 items суммарно / ≤320 КБ JSON / LRU по `used` /
   * квота — урезание вдвое + ОДИН повтор, затем выключение на сессию (один console.warn).
   * Сбой кэша НЕ ломает рендер (NFR-1): put/get обёрнуты в try на месте вызова. */
  var kinoriumListCache = createListCache({
    store: storageGetJson,
    persist: storageSetJson,
    warn: function (msg) {
      try { if (window.console && console.warn) console.warn(msg); } catch (e) { }
    }
  });

  /* FR-32: фоновое обновление stale-страницы — in-flight-guard ПО КЛЮЧУ (повторное
   * открытие списка/пагинация не удваивают запрос; сбрасывается по завершении — и по
   * успеху, и по ошибке). По успеху — только обновление кэша: НЕ перерендериваем под
   * пользователем (контент обновится при следующем открытии/пагинации — так проще и
   * безопаснее для пагинации). По ошибке — молча: показанный контент остаётся (NFR-1),
   * без handleErr/Noty. ГОНКА (узкая, принята): мутация во время bg-запроса инвалидирует
   * запись, но ответ bg вернёт её обратно (старой версии) — кэш best-effort, следующее
   * открытие после TTL устареет и обновится фоном; следующая мутация реинвалидирует. */
  var kinoriumListBgInflight = {};

  function kinoriumListBgRefresh(list, params, page, path, reqTimeout, perpage) {
    var key = listCacheKey(list, params, page);
    if (kinoriumListBgInflight[key]) return;   // уже обновляем — не дублируем
    kinoriumListBgInflight[key] = true;
    request('GET', path, undefined, reqTimeout).then(function (resp) {
      delete kinoriumListBgInflight[key];
      if (!resp || resp.ok !== true) return;   // тихая деградация (NFR-1): контент остаётся
      var items = resp.items || [];
      var total = parseInt(resp.total, 10);
      if (isNaN(total)) total = 0;
      if (items.length === 0 && total === 0) return;   // пустые страницы не кэшируем (как deliver)
      var totalPages = Math.max(1, Math.ceil(total / (perpage || LISTS_PERPAGE)));
      try {
        var cachedItems = [];
        for (var ci = 0; ci < items.length; ci++) {
          var trimmedItem = listCacheTrimItem(items[ci]);
          if (trimmedItem) cachedItems.push(trimmedItem);
        }
        kinoriumListCache.put(list, params, page, {
          list: list, page: page, total_pages: totalPages, total: total, items: cachedItems
        });
      } catch (e) { /* кэш — оптимизация (NFR-1) */ }
    }, function () {
      delete kinoriumListBgInflight[key];   // guard сброшен и по ошибке (следующее открытие повторит)
    });
  }

  function kinoriumFetchList(list, page, perpage, oncomplete, onerror, years, order, type) {
    var path = buildListsPath(list, page, perpage, years, order, type);
    if (!path) {
      if (onerror) onerror({ code: 'invalid_params' });
      return;
    }

    // FR-28/FR-32: запись кэша → план (kinoriumListPlan):
    //  'fresh' (≤10 мин)     → рендер из кэша, НОЛЬ запросов (как прежде);
    //  'stale' (≤24 ч)      → рендер из кэша СРАЗУ (без загрузочного состояния) + ОДИН
    //                         фоновый запрос на тот же ключ (kinoriumListBgRefresh);
    //  'none' (нет записи / битая / >24 ч / инвалидирована мутацией) → сеть
    //                         (загрузка + запрос + put, как прежде).
    // Ключ включает фильтры years/order/type — разные состояния не пересекаются.
    // Пустые страницы НЕ кэшируются (см. put ниже) — кнопка «Обновить» в empty-состоянии
    // идёт в сеть. Форма oncomplete — как у deliver ядра (secuses/page/total_pages +
    // results; `total` — справочно, ядро его не читает).
    // live-баг 1 (b): scan-режим = type≠all (сервер full-scan-ит) → таймаут 30 с;
    // type=all/отсутствует (в т.ч. years/order-фильтры) — прежнее поведение (15 с)
    var scanMode = (TYPE_VALUES.indexOf(type) >= 0 && type !== 'all');
    var reqTimeout = scanMode ? 30000 : undefined;

    var cacheParams = { years: years, order: order, type: type };
    var staleHit = kinoriumListCache.getStale(list, cacheParams, page, Date.now());
    var plan = kinoriumListPlan(staleHit.entry || null, Date.now());
    if (plan === 'fresh' || plan === 'stale') {
      var ce = staleHit.entry;
      var cPage = parseInt(ce.page, 10) || page;
      var cTotalPages = parseInt(ce.total_pages, 10);
      if (isNaN(cTotalPages) || cTotalPages < 1) cTotalPages = 1;
      var cResults = (ce.items || []).map(function (it) { return kinoriumCardObject(it, list); });
      oncomplete({
        secuses: true,
        page: cPage,
        total_pages: cTotalPages,
        total: parseInt(ce.total, 10) || 0,
        // FR-23: псевдо-«≡ Меню» — как в deliver (только future, только последняя страница)
        results: (list === 'future') ? appendMenuTile(cPage, cTotalPages, cResults) : cResults
      });
      // FR-19: постеры — из card_map по kid (кэш items хранит poster_url/path; резолвер
      // сам глотает ошибки — NFR-1)
      try { kinoriumResolvePosters(cResults); } catch (e) { }
      // FR-32: stale — ОДИН фоновый запрос на тот же ключ (in-flight-guard по ключу);
      // по успеху — только обновление кэша, БЕЗ перерендера под пользователем
      if (plan === 'stale') kinoriumListBgRefresh(list, cacheParams, page, path, reqTimeout, perpage);
      return;
    }

    function deliver(resp) {
      if (!resp || resp.ok !== true) {
        if (onerror) onerror({ code: (resp && resp.error && resp.error.code) || 'upstream_error' });
        return;
      }

      var items = resp.items || [];
      var results = [];
      for (var i = 0; i < items.length; i++) results.push(kinoriumCardObject(items[i], list));

      var total = parseInt(resp.total, 10);
      if (isNaN(total)) total = 0;
      var totalPages = Math.max(1, Math.ceil(total / (perpage || LISTS_PERPAGE)));

      // FR-28: положить страницу в кэш (trim полей экрана + лимиты 300 items/320 КБ + LRU;
      // квота-отказ → кэш выключен на сессию, ОДИН warn — внутри createListCache).
      // ПУСТЫЕ страницы НЕ кэшируем: кнопка «Обновить» в empty-состоянии идёт в сеть (как прежде);
      // сбой записи кэша рендер НЕ ломает (NFR-1).
      try {
        if (items.length > 0 || total > 0) {
          var cachedItems = [];
          for (var ci = 0; ci < items.length; ci++) {
            var trimmedItem = listCacheTrimItem(items[ci]);
            if (trimmedItem) cachedItems.push(trimmedItem);
          }
          kinoriumListCache.put(list, { years: years, order: order, type: type }, page, {
            list: list, page: page, total_pages: totalPages, total: total, items: cachedItems
          });
        }
      } catch (e) { /* кэш — оптимизация (NFR-1) */ }

      oncomplete({
        secuses: true,
        page: page,
        total_pages: totalPages,
        // FR-23: «≡ Меню» в конце сетки — ТОЛЬКО экран «Буду смотреть» (future): область
        // панели/триггера FR-22 («только kinorium_list(future)»); на favorites фильтров
        // нет вообще (плитка вводила бы в заблуждение), done — без панели (scope FR-22)
        results: (list === 'future') ? appendMenuTile(page, totalPages, results) : results
      });

      // FR-19: фоновый резолв постеров отрендеренной страницы — ПОСЛЕ oncomplete (рендер
      // не блокируется); резолвер сам глотает все ошибки (NFR-1), внешний try — на всякий случай
      try { kinoriumResolvePosters(results); } catch (e) { }
    }

    request('GET', path, undefined, reqTimeout).then(deliver).catch(function (err) {
      // live-баг 1 (c): type≠all при timeout/network — ОДИН тихий retry (скан-кэш уже
      // прогревается сервером → второй ответ быстрый); warn ≤ 1 за сессию, без Noty
      if (scanMode && err && (err.code === 'timeout' || err.code === 'network')) {
        if (!kinoriumScanRetryWarned) {
          kinoriumScanRetryWarned = true;
          try {
            if (window.console && console.warn) console.warn('[kinorium] lists type-scan: timeout/network — тихий повтор');
          } catch (e) { }
        }
        request('GET', path, undefined, reqTimeout).then(deliver).catch(function (err2) {
          // (d): после retry — тихая деградация (timeout/network для handleErr молчаливы —
          // без Noty); onerror → штатное empty-состояние ядра (NFR-8), без «залипания»
          handleErr(err2);
          if (onerror) onerror(err2);
        });
        return;
      }
      handleErr(err);           // 5xx/timeout/auth_expired — единая обработка (тихая деградация)
      if (onerror) onerror(err);
    });
  }


  /**
   * Бейджи ячейки сетки (запрос 28.12.2026): «★<rating>» (список «Просмотрено»)
   * и пометка «сериал». Свой div в .card__view (ядро туда же кладёт .card__type/
   * .card__vote/.card__quality; .card__view{position:relative;padding-bottom:150%}
   * — app.css ядра :3457; геометрия right/bottom как у .card__vote — app.css :3695).
   *
   * ГОРЯЧИЙ ФИКС 28.12.2026 (live-отладка координатора, badges=0):
   * - раньше rating/serial читались из полей с ОПЕЧАТКОЙ в префиксе
   *   (пропало «or» в слове kinorium) → всегда undefined → parts пуст →
   *   ранний return → бейджа не было НИКОГДА;
   * - теперь источники: element.kinorium_item (сырой прокси) → kinorium_rating/serial →
   *   card.data / card.card_data (см. buildBadgeParts);
   * - card.render(true) — ТОТ ЖЕ кэшированный DOM-узел, который append() вставил в
   *   сетку (app.min.js:64541 appendChild(card.render(true)) → :63781 return this.card),
   *   т.е. бейдж гарантированно в живом DOM, а не в detach-ноде;
   * - пустой catch заменён на console.warn (без секретов) — реальная ошибка видна в консоли.
   */
  function kinoriumDecorateCard(card, element) {
    try {
      var root = (card && card.render) ? card.render(true) : null;
      var view = root && root.querySelector ? root.querySelector('.card__view') : null;
      if (!view || view.querySelector('.kinorium-card-badge')) return;

      var parts = buildBadgeParts(element);
      var src = (element && element.kinorium_item) ? element.kinorium_item : element;
      var kid = src ? (src.movie_id || src.kinorium_id) : null;

      if (!parts.length && card) {
        // fallback: Card.data (app.min.js:63296) либо DOM-свойство card_data (:63316)
        var data = card.data || (root ? root.card_data : null) || null;
        parts = buildBadgeParts(data);
        if (!kid && data && data.kinorium_item) kid = data.kinorium_item.movie_id;
      }
      if (!parts.length) return;

      var badge = document.createElement('div');
      badge.className = 'kinorium-card-badge';
      badge.textContent = parts.join(' · ');
      if (kid) badge.setAttribute('data-kid', kid);
      view.appendChild(badge);
    } catch (e) {
      console.warn('[kinorium] decorate:', e);
    }
  }

  /* ---------- FR-19/D13: фоновый резолв постеров kid→TMDB (пачками, без блокировки рендера) ---------- */

  var POSTER_BATCH = 8;           // FR-19: батчи ~8 параллельных (UI не замораживаем)
  var kinoriumPosterUrls = {};    // сессия: kid → URL TMDB-постера (для карточек, что появятся позже)
  var kinoriumRendered = {};      // сессия: kid → {card, cdn} — реестр отрендеренных карточек (cardRender)

  /**
   * Ядровый хелпер URL постера. Выражение category-карточки сетки — app.min.js:63755
   * `Api.img(data.poster_path)` (БЕЗ аргумента размера): img$1 (:17710-17716) берёт размер
   * из настройки пользователя Storage.field('poster_size'), прокси через TMDB$1.image
   * (:14850-14853: proxy_tmdb + tmdb_proxy_image). Lampa.TMDB = TMDB$1 = {api, key, image,
   * broken} (:14877-14882, экспозиция :67420) — image(url) принимает ПОЛНЫЙ путь
   * 't/p/<size>/…' (:20702), img в нём НЕТ → fallback-ветка собирает путь сами.
   * NFR-1: хелпера нет / ошибка → null (ячейка остаётся на CDN Кинориума).
   */
  function kinoriumPosterImage(posterPath) {
    if (!posterPath) return null;
    try {
      if (L && L.Api && typeof L.Api.img === 'function') return L.Api.img(posterPath) || null;
      if (L && L.TMDB && typeof L.TMDB.image === 'function') {
        var size = 'w500';
        try { if (L.Storage && typeof L.Storage.field === 'function') size = L.Storage.field('poster_size') || size; } catch (e) { }
        return L.TMDB.image('t/p/' + size + '/' + posterPath) || null;
      }
    } catch (e) { }
    return null;
  }

  /** Применить URL к отрендеренной карточке из реестра (см. kinoriumRegisterRendered). */
  function kinoriumApplyPosterToCard(kid, url) {
    var rec = kinoriumRendered[kid];
    if (!rec || !url) return false;
    try {
      var root = rec.card && rec.card.render ? rec.card.render(true) : null;
      var img = root && root.querySelector ? root.querySelector('.card__img') : null;
      if (!img) return false;
      kinoriumSetImgSrc(img, url, rec.cdn);
      return true;
    } catch (e) { return false; }
  }

  /**
   * Хук cardRender (append, app.min.js:64543): регистрируем карточку в реестре и применяем
   * РАНЕЕ разрешённый постер — для карточек, что «появятся позже» (пагинация, повторный append).
   * Фокус/скроллинг постер НЕ перерисовывают: limit() (:64548-64564) лишь переключает класс
   * layer--render, img.src сохраняется — реестр + сессионная карта достаточны.
   */
  function kinoriumRegisterRendered(element, card) {
    try {
      var raw = (element && element.kinorium_item) ? element.kinorium_item : element;
      var kid = (element && element.kinorium_id) || (raw && raw.movie_id);
      if (!kid) return;
      kinoriumRendered[kid] = { card: card, cdn: (element && element.poster) || (raw && raw.poster_url) || '' };
      if (kinoriumPosterUrls[kid]) kinoriumApplyPosterToCard(kid, kinoriumPosterUrls[kid]);
    } catch (e) { }
  }

  /**
   * FR-19: фоновый резолв постеров отрендеренной страницы. Вызывается ПОСЛЕ oncomplete
   * (рендер не блокируется). Батчи POSTER_BATCH: Promise.all на пачку → следующая (UI не
   * замораживаем). NFR-1: любая ошибка — тихо, максимум ОДИН console.warn на вызов, без
   * Noty; при сетевой ошибке негатив НЕ пишем (сервис может быть временно недоступен).
   * Побочный эффект (D13): prefetch наполняет kinorium_card_map — клик по карточке мгновенный.
   */
  function kinoriumResolvePosters(elements) {
    try {
      var now = Date.now();
      var map = storageGetJson('kinorium_card_map', {});
      var plan = planPosterBatch(elements, map, now);

      // cached — сеть не нужна: собрать URL ядровым хелпером и применить сразу
      plan.cached.forEach(function (c) {
        var url = kinoriumPosterImage(c.posterPath);
        if (url) {
          kinoriumPosterUrls[c.kid] = url;
          kinoriumApplyPosterToCard(c.kid, url);
        }
      });

      var queue = plan.resolve.slice();
      var warned = false;
      function step() {
        if (!queue.length) return Promise.resolve();
        var batch = queue.splice(0, POSTER_BATCH);
        return Promise.all(batch.map(function (job) {
          return kinoriumResolveOne(job).then(null, function (err) {
            if (!warned) {
              warned = true;   // NFR-1: не спамим — максимум один warn на вызов
              try { console.warn('[kinorium] poster resolve:', (err && err.code) || 'error'); } catch (e) { }
            }
          });
        })).then(step);
      }
      step().then(null, function () { });
    } catch (e) { }
  }

  /**
   * Один элемент: поиск (name_orig||name, повтор по name — D10) → скоринг pickBestTmdb /
   * scoreTmdbCandidates (тот же, что при клике). Сильный матч → позитив-кэш с poster_path
   * (data-model §3.2) + подмена; НОЛЬ кандидатов → негатив 7 дней (NFR-10); ЧАСТИЧНЫЙ →
   * НЕ кэшируем (клик покажет топ-5; негатив заблокировал бы его, ложный позитив исказил бы).
   */
  function kinoriumResolveOne(job) {
    var element = job.element;
    var raw = (element && element.kinorium_item) ? element.kinorium_item : element;
    var query = tmdbSearchQuery(raw);
    if (!query) return Promise.resolve();

    return tmdbMultiSearch(query).then(function (results) {
      var retry = tmdbRetryQuery(raw);
      if ((!results || !results.length) && retry) {
        return tmdbMultiSearch(retry).then(function (second) {
          return (second && second.length) ? second : (results || []);
        });
      }
      return results || [];
    }).then(function (results) {
      var best = pickBestTmdb(raw, results);
      var now = Date.now();
      var map = storageGetJson('kinorium_card_map', {});

      if (best) {
        var posterPath = best.poster_path || null;
        cardMapSet(map, job.kid, {
          tmdb_id: best.id,
          method: tmdbCandidateType(best) || 'movie',
          name: best.title || best.name || '',
          name_orig: (raw && raw.name_orig) || null,
          year: getYear(best),
          poster_path: posterPath
        }, now);
        storageSetJson('kinorium_card_map', map);
        var url = kinoriumPosterImage(posterPath);
        if (url) {
          kinoriumPosterUrls[job.kid] = url;
          kinoriumApplyPosterToCard(job.kid, url);
        }
        return;
      }

      if (!scoreTmdbCandidates(raw, results).length) {
        cardMapSet(map, job.kid, { tmdb_id: null, neg: true }, now);
        storageSetJson('kinorium_card_map', map);
      }
    });
  }

  /* ---------- FR-22/FR-23/D17: правое выезжающее ДВУХУРОВНЕВОЕ меню (фильтр/сортировка/тип) ---------- */

  var __kinDrawerClose = null;      // функция полного закрытия активной панели («ровно одна»)
  /* live-баг 6 (28.12.2026, «выбираю фильтр/сортировку — сам перешёл на карточку фильма»):
   * ядро Lampa обрабатывает Enter на KEYUP, а не keydown (init$1u: window keyup →
   * isEnter(code) && !defaultPrevented → Sound + Controller.enter() → открывает карточку
   * под фокусом; isEnter = {13, 29443, 117, 65385}, app.min.js:367866-367929). Панель
   * ловила ТОЛЬКО keydown — keyup того же нажатия Enter приходил в ядро уже ПОСЛЕ
   * закрытия панели и открывал карточку (live-репродукция: Enter на «Фильтрация» →
   * мгновенно Activity.push {comp:'full'}). Фикс двухслойный:
   *   (a) пока панель открыта — ГЛОТАЕМ все keyup (onKeyUp, снимается при close);
   *   (b) после закрытия на применении — плагин-level guard: 1.2 с глотать keyup
   *       Enter-кодов (keyup отпускания того же нажатия приходит позже закрытия).
   */
  var __kinDrawerUpGuardUntil = 0;  // (b): временная метка guard'а после закрытия на применении
  var __kinDrawerUpBound = false;   // плагин-level keyup-слушатель биндится один раз

  /** Множество isEnter ядра (app.min.js): keyup-коды, зовущие Controller.enter(). */
  function kinoriumIsCoreEnterCode(kc) {
    return kc === 13 || kc === 29443 || kc === 117 || kc === 65385;
  }

  /** (b) плагин-level guard keyup: глотать Enter-коды внутри окна guard'а. */
  function kinoriumGlobalKeyUp(e) {
    try {
      if (Date.now() >= __kinDrawerUpGuardUntil) return;
      var kc = (e && (e.keyCode || e.which)) || 0;
      if (!kinoriumIsCoreEnterCode(kc)) return;
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
    } catch (err) { }
  }

  function kinoriumBindDrawerKeyUpGuard() {
    if (__kinDrawerUpBound || typeof document.addEventListener !== 'function') return;
    document.addEventListener('keyup', kinoriumGlobalKeyUp, true);
    __kinDrawerUpBound = true;
  }
  var __kinDrawerTrigger = null;    // слушатель-триггер правого ввода активного экрана списка

  /** FR-22: снять триггер (pause/destroy — без утечек слушателей). */
  function kinoriumRemoveDrawerTrigger() {
    if (__kinDrawerTrigger) {
      try { document.removeEventListener('keydown', __kinDrawerTrigger, true); } catch (e) { }
      __kinDrawerTrigger = null;
    }
  }

  /** FR-22: закрыть активную панель (если открыта) — destroy/pause/повторное открытие. */
  function kinoriumCloseDrawer() {
    if (__kinDrawerClose) {
      var f = __kinDrawerClose;
      __kinDrawerClose = null;
      try { f(); } catch (e) { }
    }
  }

  /* ---------- FR-25/D18: мобильный вход (FAB «≡») и тап-вне-панели ---------- */

  var __kinFab = null;   // FAB-кнопка активного экрана (touch+future); снимается в pause/destroy

  /** FR-25:touch-детект — телефон/планшет ('ontouchstart' или maxTouchPoints>0). */
  function kinoriumIsTouchDevice() {
    try {
      return ('ontouchstart' in window) ||
        !!(window.navigator && window.navigator.maxTouchPoints > 0);
    } catch (e) { return false; }
  }

  /** FR-25: снять FAB (pause/destroy — без утечек DOM/слушателей). */
  function kinoriumRemoveFab() {
    if (__kinFab) {
      try { if (__kinFab.parentNode) __kinFab.parentNode.removeChild(__kinFab); } catch (e) { }
      __kinFab = null;
    }
  }

  /**
   * FR-25/D18: FAB «≡» — мобильный вход в панель. Создаётся в start() компонента,
   * ТОЛЬКО list=future И touch-устройство (на десктопе/ТВ — стрелка у края + плитка
   * конца сетки, FAB не нужен). click+touchend → kinoriumOpenDrawer (идемпотентна:
   * повторный вызов — no-op; тап синтезирует и touchend, и click — двойной fire
   * безопасен). На phones панель (z=40) накрывает FAB (z=30) — повторный тап по
   * FAB при открытой панели невозможен физически.
   */
  function kinoriumInstallFab(list, comp) {
    kinoriumRemoveFab();
    if (list !== 'future') return;              // FR-25: только экран «Буду смотреть»
    // FR-22 live-фикс (запрос пользователя: «видимая кнопка везде»): FAB НЕ гейтится
    // по touch — видима на всех устройствах (мышь/тап/клавиатура End-ряда через триггер)
    try {
      kinoriumListsCss();
      var fab = document.createElement('div');
      fab.className = 'kinorium-fab';
      fab.textContent = '≡';
      try {
        window.$(fab)
          .on('click', function () { kinoriumOpenDrawer(list, comp); })
          .on('touchend', function () { kinoriumOpenDrawer(list, comp); })
          .on('hover:enter', function () { kinoriumOpenDrawer(list, comp); });
      } catch (e) { }
      document.body.appendChild(fab);
      __kinFab = fab;
    } catch (e) { }
  }

  /**
   * FR-25: target внутри панели? (обход parentNode —closest() нет в vm-стабе).
   * Тапы по опциям панели игнорируются outside-слушателем (их обрабатывает pick).
   */
  function kinoriumDrawerContains(target) {
    var n = target;
    while (n) {
      if (n.classList && n.classList.contains('kinorium-drawer')) return true;
      n = n.parentNode;
    }
    return false;
  }

  /**
   * FR-22: список у правого края? Вызывающий меряет DOM компонента: фокус ищем среди
   * РЕАЛЬНО отрендеренных .card (ядро виртуализует рендер — карточки вне вида могут не
   * быть в DOM); scroll-метрики передаём только при РЕАЛЬНОМ горизонтальном overflow
   * (.category-full — flex-wrap-сетка с вертикальной прокруткой, app.css:9443-9449 —
   * горизонтального скролла не бывает → метрики null → условие (b) не срабатывает).
   * Композитный селектор '.card.focus' намеренно НЕ используем — обход через classList
   * (работает и в браузере, и в vm-стабе теста).
   */
  /** FR-22 live-фикс: фокус в правом конце ряда? (offsetTop/offsetLeft отрендеренных карточек) */
  function kinoriumAtRowEnd(comp) {
    try {
      var root = comp && comp.render ? comp.render(true) : null;
      if (!root || !root.querySelectorAll) return false;
      var cards = root.querySelectorAll('.card');
      var focusEl = null;
      for (var i = 0; i < cards.length; i++) {
        if (cards[i].classList && cards[i].classList.contains('focus')) { focusEl = cards[i]; break; }
      }
      if (!focusEl || typeof focusEl.offsetTop !== 'number') return false;
      var focusTL = [focusEl.offsetTop, focusEl.offsetLeft || 0];
      var cardsTL = [];
      for (var j = 0; j < cards.length; j++) {
        if (typeof cards[j].offsetTop !== 'number') continue;
        cardsTL.push([cards[j].offsetTop, cards[j].offsetLeft || 0]);
      }
      return kinoriumIsRowEnd(focusTL, cardsTL);
    } catch (e) { return false; }
  }

  function kinoriumAtRightEdge(comp, object) {
    try {
      var root = comp && comp.render ? comp.render(true) : null;
      if (!root || !root.querySelectorAll) return false;
      var cards = root.querySelectorAll('.card');
      var totalRendered = cards.length;
      if (!totalRendered) return false;
      var focusEl = null;
      for (var i = 0; i < cards.length; i++) {
        if (cards[i].classList && cards[i].classList.contains('focus')) { focusEl = cards[i]; break; }
      }
      var focusIsLast = !!(focusEl && cards[cards.length - 1] === focusEl);
      var metrics = null;
      var sc = root.querySelector('.scroll');
      if (sc && Number(sc.scrollWidth) > Number(sc.clientWidth) + 4) {
        metrics = {
          scrollLeft: Number(sc.scrollLeft) || 0,
          clientWidth: Number(sc.clientWidth) || 0,
          scrollWidth: Number(sc.scrollWidth) || 0
        };
      }
      var pages = (object && Number(object.page)) || 1;   // загруженные страницы (страж > 0)
      return isRightEdge(focusIsLast, totalRendered, pages, metrics);
    } catch (e) { return false; }
  }

  /**
   * FR-23: фокус на псевдо-карточке «≡ Меню»? (последний элемент сетки на последней
   * странице). Для неё правый ввод панель НЕ открывает — детерминированный вход уже
   * есть (Enter/клик на самой карточке), а «право за последним элементом» — тупик.
   */
  function kinoriumFocusedMenuTile(comp) {
    try {
      var root = comp && comp.render ? comp.render(true) : null;
      if (!root || !root.querySelectorAll) return null;
      var cards = root.querySelectorAll('.card');
      for (var i = 0; i < cards.length; i++) {
        if (cards[i].classList && cards[i].classList.contains('focus') &&
            cards[i].classList.contains('kinorium-menu-tile')) return cards[i];
      }
      return null;
    } catch (e) { return null; }
  }

  /**
   * FR-22/FR-23: ТРИГГЕР — document keydown (CAPTURE, как у диалога оценки): ПРАВЫЙ ввод
   * у правого края → открыть панель. Коды правого ввода (FR-23, набор расширен по
   * разведке координатора): 39=ArrowRight (web), 22=DPAD_RIGHT (Android TV), 5=Samsung
   * Orsay — ядровой Keypad маппит его в Controller.move('right') так же (app.min.js:4383).
   * Иначе событие НЕ трогаем — ядровым Controller/navigation занимается само.
   * Автоповтор (e.repeat) игнорируем — иначе удержанной клавишей панель открывалась бы
   * повторно сразу после Esc/применения (фокус-восстановление вернёт его на последнюю
   * карточку). Фокус на псевдо-карточке «Меню» → НЕ открываем (Enter уже открывает).
   */
  function kinoriumInstallDrawerTrigger(list, comp, object) {
    kinoriumRemoveDrawerTrigger();
    if (list !== 'future' || !comp) return;   // FR-22: только экран kinorium_list(future)
    function onTriggerKey(e) {
      if (__kinDrawerClose) return;           // панель открыта — работает её собственный хендлер
      if (e && e.repeat) return;              // автоповтор клавиши
      var k = e ? e.key : null;
      var kc = (e && (e.keyCode || e.which)) || 0;
      if (!(k === 'ArrowRight' || kc === 39 || kc === 22 || kc === 5)) return;
      try {
        if (kinoriumFocusedMenuTile(comp)) return;   // FR-23: фокус на «Меню» — Enter уже открывает
        // FR-22 live-фикс: конец ряда (правый ввод тупиков) ИЛИ прежний край сетки
        if (kinoriumAtRowEnd(comp) || kinoriumAtRightEdge(comp, object)) {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
          kinoriumOpenDrawer(list, comp);
        }
      } catch (err) { }
    }
    __kinDrawerTrigger = onTriggerKey;
    document.addEventListener('keydown', onTriggerKey, true);
  }

  /**
   * FR-23/D17: отрисовка псевдо-карточки «≡ Меню» в конце сетки (хук cardRender).
   * Стиль карточки-плитки БЕЗ постера: оверлей поверх (пустого) .card__view с иконкой
   * «≡» и подписью «Меню фильтров», акцент #2e9bcb (CSS .kinorium-menu-tile* — в том же
   * идемпотентном блобе стилей). onEnter (ядро Card: hover:enter → onEnter, :63740-63742)
   * → открыть панель; явный click-bind — мышь (детерминированный вход, FR-23).
   * Бейджи/постер-резолв НЕ применяем (element без kinorium_id — planPosterBatch skip).
   */
  function kinoriumRenderMenuTile(card, list, comp) {
    try {
      var root = (card && card.render) ? card.render(true) : null;
      if (!root) return;
      if (root.classList) root.classList.add('kinorium-menu-tile');
      var view = root.querySelector ? root.querySelector('.card__view') : null;
      if (view && !view.querySelector('.kinorium-menu-tile__overlay')) {
        var overlay = document.createElement('div');
        overlay.className = 'kinorium-menu-tile__overlay';
        var icon = document.createElement('div');
        icon.className = 'kinorium-menu-tile__icon';
        icon.textContent = '≡';
        var label = document.createElement('div');
        label.className = 'kinorium-menu-tile__label';
        label.textContent = 'Меню фильтров';
        overlay.appendChild(icon);
        overlay.appendChild(label);
        view.appendChild(overlay);
      }
      card.onEnter = function () { kinoriumOpenDrawer(list, comp); };
      try {
        if (window.$) window.$(root).on('click', function () {
          kinoriumOpenDrawer(list, comp);   // FR-25: open ИДЕМПОТЕНТЕН — guard не нужен
        });
      } catch (e2) { }
      // FR-25/D18: touchend на overlay — тап на мобилке (помимо click); open идемпотентен —
      // тап синтезирует touchend+click, двойной fire безопасен (второй вызов — no-op)
      try {
        if (overlay && window.$) window.$(overlay).on('touchend', function () {
          kinoriumOpenDrawer(list, comp);
        });
      } catch (e3) { }
    } catch (e) { }
  }

  /**
   * FR-23/FR-24: применить выбор уровня 2 — патч модульного состояния (РОВНО ОДНО поле:
   * years ИЛИ type ИЛИ order) → Activity.replace со ВСЕМИ ТРЕМЯ состояниями
   * (kinoriumReplaceParams; replace СЛИВАЕТ поля — app.min.js:56579 — поэтому ключи
   * ВСЕГДА явные, в т.ч. null/'date'/'all'). Новый instance с page:1 — пагинация
   * сбрасывается естественно. Ошибки глотаем тихо (паттерн kinRate*).
   */
  function kinoriumApplyDrawerChoice(list, item) {
    try {
      var L = window.Lampa;
      if (!L || !L.Activity || typeof L.Activity.replace !== 'function') return;
      if (!item) return;
      var patch = {};
      if (item.kind === 'years') {
        patch.years = (item.title === 'Все годы') ? null
          : { min: (typeof item.min === 'number') ? item.min : null,
              max: (typeof item.max === 'number') ? item.max : null };
      } else if (item.kind === 'type') {
        patch.type = (TYPE_VALUES.indexOf(item.value) >= 0) ? item.value : 'all';
      } else if (item.kind === 'order') {
        patch.order = (ORDER_VALUES.indexOf(item.value) >= 0) ? item.value : 'date';
      } else {
        return;
      }
      var state = kinoriumApplyListState(list, patch);
      L.Activity.replace(kinoriumReplaceParams(list, state));
    } catch (e) { }
  }

  /**
   * FR-23/D17: панель справа — ДВУХУРОВНЕВАЯ (план D17).
   * Уровень 1 — два пункта с ТЕКУЩИМ состоянием в лейблах («Фильтрация: все годы · все»,
   * «Сортировка: по дате»; buildDrawerModel); Enter → уровень 2 соответствующего раздела.
   * Уровень 2 «Фильтрация» — секции «Годы» (YEAR_FILTERS) + «Тип» (TYPE_FILTERS);
   * уровень 2 «Сортировка» — три опции (ORDER_FILTERS); ✓ на текущих состояниях.
   * Навигация: Up/Down — единый список ВИДИМЫХ опций текущего уровня (заголовки-секции
   * не фокусируемы); Enter/Space — уровень 1: войти в раздел; уровень 2: применить
   * (kinoriumApplyDrawerChoice → Activity.replace) и ЗАКРЫТЬ; Back/Esc/Влево — уровень
   * 2→1, уровень 1 → закрыть + вернуть фокус сетке (канон ядра Navigator.focused(el),
   * app.min.js:64562/:58784; fallback — trigger('hover:hover') → ядро само зовёт
   * Navigator.focused, :58783-58784). Уровень 2 — ПЕРЕРИСОВКА СОДЕРЖИМОГО ТОЙ ЖЕ панели
   * (тот же DOM-узел, не второй). Пока панель открыта — ВСЕ клавиши глотаются (сетка не
   * реагирует). Слайд-in — transform .25s; при закрытии панель УНИЧТОЖАЕТСЯ (детерминизм
   * слушателей/DOM). Выход из уровня 2 на уровень 1 — клавиши Back/Esc/Влево (не Right:
   * 5=правый Samsung — НЕ закрывает; фикс бага FR-22).
   */
  function kinoriumOpenDrawer(list, comp) {
    // FR-25: ИДЕМПОТЕНТНО — повторный вызов при открытой панели — no-op (тап синтезирует
    // и touchend, и click; FAB/плитка могут позвать панель дважды за один тап)
    if (__kinDrawerClose) return;
    try {
      kinoriumListsCss();   // правила FR-22/FR-23 — в том же блобе (идемпотентный inject)
      var openTs = Date.now();   // FR-25: guard тапа, ОТКРЫВШЕГО панель (см. onOutside)

      // запоминаем сфокусированную карточку — возврат фокуса при закрытии (уровень 1)
      var focusEl = null;
      try {
        var root = comp && comp.render ? comp.render(true) : null;
        if (root && root.querySelectorAll) {
          var cards = root.querySelectorAll('.card');
          for (var ci = 0; ci < cards.length; ci++) {
            if (cards[ci].classList && cards[ci].classList.contains('focus')) { focusEl = cards[ci]; break; }
          }
        }
      } catch (e) { }

      var openFlag = true;
      var level = 1;                 // 1 | 2
      var section = null;            // 'filter' | 'order' (когда level=2)
      var idx = 0;                   // индекс в видимых опциях текущего уровня
      var lastLevel1Idx = 0;         // Back с уровня 2 → фокус на пункт, с которого зашли

      var doc = document.createElement('div');
      doc.className = 'kinorium-drawer';
      // FR-35: обёртка контента для виЦентрирования (см. CSS .kinorium-drawer__inner)
      var body = document.createElement('div');
      body.className = 'kinorium-drawer__inner';
      doc.appendChild(body);
      var itemEls = [];              // DOM-узлы видимых опций текущего уровня
      var flat = [];                 // плоский список опций текущего уровня

      function clearBody() {
        itemEls = [];
        flat = [];
        while (body.children.length) {
          try { body.removeChild(body.children[0]); } catch (e) { break; }
        }
      }

      function addSection(title) {
        var t = document.createElement('div');
        t.className = 'kinorium-drawer__section';
        t.textContent = title;
        body.appendChild(t);
      }

      function addItem(it, n) {
        var el = document.createElement('div');
        el.className = 'selector kinorium-drawer__item' + (it.selected ? ' selected' : '');
        el.textContent = (it.selected ? '✓ ' : '') + it.title;
        body.appendChild(el);
        itemEls.push(el);
        try {
          // ВАЖНО: ТОЛЬКО click, БЕЗ hover:enter! Ядро Lampa на клик по '.selector'-
          // элементу синтезирует hover:enter (click → setTimeout(trigger_click,20) →
          // trigger 'hover:enter', app.min.js:57537/:5322). Биндинг click+hover:enter
          // давал ДВОЙНОЙ onPick на один тап/клик: click → уровень 2, а через 20мс
          // hover:enter → уже на уровне 2 close+apply с элементом уровня 1 (kind='filter'
          // → ранний return) — панель захлопывалась БЕЗ применения (live-баг
          // 28.12.2026: мышь и тап; клавиатура Enter шла через onKey и бага не давала).
          window.$(el)
            .on('mouseenter', function () { if (openFlag) setIdx(n); })
            .on('click', function () { if (openFlag) onPick(it); });
        } catch (e) { }
      }

      function setIdx(n) {
        idx = Math.max(0, Math.min(flat.length - 1, n));
        for (var j = 0; j < itemEls.length; j++) {
          if (j === idx) itemEls[j].classList.add('focus');
          else itemEls[j].classList.remove('focus');
        }
        // live-баг 7 (28.12.2026, «не нашёл фильмы/сериалы в меню фильтрации»): секция
        // «Тип» ниже сгиба (замеры 1675 vs 1260), панель не скроллилась за фокусом →
        // scroll-to-focus в setIdx (зовётся и из render() для начального фокуса — одного
        // места достаточно; инстантно, без smooth — ТВ)
        kinoriumDrawerScrollIntoView(doc, itemEls[idx]);
      }

      /** Перерисовка содержимого панели под текущий уровень/раздел (ТОТ ЖЕ doc). */
      function render() {
        clearBody();
        var model = buildDrawerModel(kinoriumListState[list] || kinoriumListDefaults());
        if (level === 1) {
          model.level1.forEach(function (it, n) { flat.push(it); addItem(it, n); });
        } else {
          var view = (section === 'order') ? model.order : model.filter;
          view.sections.forEach(function (sec) {
            addSection(sec.title);
            sec.items.forEach(function (it) { flat.push(it); addItem(it, flat.length - 1); });
          });
        }
        setIdx(idx);
      }

      /** Enter на видимой опции: уровень 1 → войти в раздел; уровень 2 → применить+закрыть. */
      function onPick(it) {
        if (!it) return;
        if (level === 1) {
          lastLevel1Idx = Math.max(0, flat.indexOf(it));   // Back вернёт фокус на этот пункт
          section = it.kind;                       // 'filter' | 'order'
          level = 2;
          idx = 0;
          // начальный фокус — на ПЕРВОЙ выбранной (✓) опции раздела (порядок чтения:
          // «Годы» раньше «Тип» — внешний цикл тоже.break, иначе ✓ поздней секции
          // затирал бы ✓ ранней)
          var model = buildDrawerModel(kinoriumListState[list] || kinoriumListDefaults());
          var view = (section === 'order') ? model.order : model.filter;
          var count = 0;
          var found = false;
          for (var si = 0; si < view.sections.length && !found; si++) {
            var items = view.sections[si].items;
            for (var ii = 0; ii < items.length; ii++) {
              if (items[ii].selected) { idx = count + ii; found = true; break; }
            }
            count += items.length;
          }
          render();
          return;
        }
        close(false);   // закрыть БЕЗ возврата фокуса — Activity.replace пересоздаёт активность
        __kinDrawerUpGuardUntil = Date.now() + 1200;   // live-баг 6(b): keyup отпускания этого же Enter придёт ПОСЛЕ close — глотаем плагин-level guard'ом
        kinoriumApplyDrawerChoice(list, it);
      }

      /** Back/Esc/Влево: уровень 2 → уровень 1 (фокус на исходный пункт); уровень 1 → закрыть. */
      function onBack() {
        if (level === 2) {
          level = 1;
          section = null;
          idx = lastLevel1Idx;
          render();
          return;
        }
        close(true);
      }

      function onKey(e) {
        if (!openFlag) return;
        var k = e ? e.key : null;
        var kc = (e && (e.keyCode || e.which)) || 0;
        // автоповтор activation-клавиш не применяем дважды (паттерн диалога оценки)
        if (e && e.repeat && (k === 'Enter' || k === ' ' || kc === 13 || kc === 32)) {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
          return;
        }
        if (k === 'ArrowUp' || k === 'Up' || kc === 38 || kc === 29460) setIdx(idx - 1);          // 29460 — Samsung Orsay (app.min.js:4372)
        else if (k === 'ArrowDown' || k === 'Down' || kc === 40 || kc === 29461) setIdx(idx + 1);  // 29461 — Samsung Orsay (:4395)
        else if (k === 'Enter' || k === ' ' || kc === 13 || kc === 32 || kc === 29443 || kc === 117 || kc === 65385) onPick(flat[idx]);  // isEnter (:4319-4321) + Space
        else if (k === 'Escape' || k === 'Esc' || k === 'ArrowLeft' || k === 'Left' ||
                 kc === 27 || kc === 8 || kc === 37 || kc === 4 || kc === 461 || kc === 10009) onBack();  // Back/Esc/Left (5=ПРАВЫЙ Samsung — НЕ закрывает!)
        // все остальные клавиши — ГЛОТАЕМ: пока панель открыта, сетка не должна реагировать
        if (e && e.preventDefault) e.preventDefault();
        if (e && e.stopPropagation) e.stopPropagation();
      }

      /**
       * live-баг 6(a): пока панель открыта — ГЛОТАЕМ все keyup. Ядро Lampa обрабатывает
       * Enter на keyup (Controller.enter() → карточка под фокусом, app.min.js init$1u),
       * поэтому отпускание клавиш панели в ядро доходить не должно: иначе Enter на пункте
       * уровня 1 («Фильтрация») открывал бы карточку, не дожидаясь уровня 2 (keyup того
       * же нажатия ядро бы увидело — панель keyup не перехватывала).
       */
      function onKeyUp(e) {
        if (!openFlag) return;
        if (e && e.preventDefault) e.preventDefault();
        if (e && e.stopPropagation) e.stopPropagation();
      }

      /**
       * FR-25/D18: тап ВНЕ панели = закрыть без применения (+возврат фокуса сетке,
       * как у Back на уровне 1). Guard 350 мс: тап, ОТКРЫВШИЙ панель (FAB/плитка —
       * touchend+синтезированный click), её же не закрывает. Тапы по опциям панели
       * (target внутри .kinorium-drawer) игнорируются — их обрабатывает pick.
       * Закрывающий тап НЕ пробрасываем в сетку (stopPropagation): иначе тап «просто
       * закрыть» открывал бы карточку TMDB-маппинга под курсором/пальцем.
       */
      function onOutside(e) {
        if (!openFlag) return;
        try {
          if (Date.now() - openTs < 350) return;              // тап-открывашка (двойной fire)
          if (kinoriumDrawerContains(e && e.target)) return;  // тап по опции панели
          if (e && e.preventDefault) e.preventDefault();
          if (e && e.stopPropagation) e.stopPropagation();
          close(true);
        } catch (err) { }
      }

      function close(restoreFocus) {
        if (!openFlag) return;
        openFlag = false;
        if (__kinDrawerClose === close) __kinDrawerClose = null;
        try { document.removeEventListener('keydown', onKey, true); } catch (e) { }
        try { document.removeEventListener('keyup', onKeyUp, true); } catch (e) { }   // live-баг 6(a)
        try { document.removeEventListener('click', onOutside, true); } catch (e) { }   // FR-25
        try {
          if (restoreFocus && focusEl) {
            var L2 = window.Lampa;
            if (L2 && L2.Navigator && typeof L2.Navigator.focused === 'function') L2.Navigator.focused(focusEl);
            else if (window.$) window.$(focusEl).trigger('hover:hover');
          }
        } catch (e2) { }
        try { if (doc && doc.parentNode) doc.parentNode.removeChild(doc); } catch (e3) { }
      }

      __kinDrawerClose = close;
      document.addEventListener('keydown', onKey, true);
      document.addEventListener('keyup', onKeyUp, true);   // live-баг 6(a): keyup панели — в ядро не пускаем
      kinoriumBindDrawerKeyUpGuard();                      // live-баг 6(b): плагин-level guard (один раз)
      document.addEventListener('click', onOutside, true);   // FR-25: тап-вне-панели (capture)
      document.body.appendChild(doc);
      render();
      // slide-in: следующим кадром translateX(0) (CSS transition .25s; без кадра
      // transition не отыграет — элемент отрендерился бы сразу в конечном состоянии)
      setTimeout(function () {
        try { doc.classList.add('kinorium-drawer--open'); } catch (e) { }
      }, 16);
    } catch (e) { }
  }

  /* ---------- маппинг kid → TMDB → карточка Lampa (FR-17, план D10) ---------- */

  /**
   * TMDB multi-search ЧЕРЕЗ ЯДРО Lampa (свой API-ключ/прокси не дёргаем — единый
   * механизм ядра). Точный путь в app.min.js 3.4.7:
   *   var sources = {tmdb: TMDB, cub: CUB};  →  Api.sources = sources  →  window.Lampa.Api.sources.tmdb
   *   у модуля TMDB: `get: function get(method, params, oncomplete, onerror, cache)`
   *     → url$4('search/multi', params): `u = add$b(u, 'query=' + params.query)` — query
   *       подставляется В URL КАК ЕСТЬ (без encodeURIComponent!)
   *     → TMDB.api('search/multi?api_key=…&language=…&query=…')
   *       → https://api.themoviedb.org/3/search/multi (или proxy_tmdb, если задан).
   * Поэтому query передаём ЗАэнкодированным — так делает и само ядро
   * (Search: `source.search({query: encodeURIComponent(value)}, …)`; discovery$2.onMore).
   * Ответ: {results:[{id, media_type, title, name, original_title, original_name,
   *                   release_date, first_air_date, popularity, …}], total_results, …}.
   * (Lampa.TMDB — это ДРУГОЙ объект: {api, key, image, broken}; много поиска там нет.)
   */
  function tmdbMultiSearch(query) {
    return new Promise(function (resolve, reject) {
      try {
        var src = window.Lampa && window.Lampa.Api && window.Lampa.Api.sources && window.Lampa.Api.sources.tmdb;
        if (!src || typeof src.get !== 'function') {
          reject({ code: 'tmdb_unavailable' });
          return;
        }
        src.get('search/multi', { query: encodeURIComponent(query), page: 1 },
          function (json) { resolve((json && json.results) || []); },
          function () { reject({ code: 'tmdb_error' }); });
      } catch (e) {
        reject({ code: 'tmdb_error' });
      }
    });
  }

  /** Открытие карточки Lampa (канонический паттерн ядра; source:'tmdb' — ЯВНО, план D10). */
  function pushTmdbCard(tmdbId, method) {
    if (!tmdbId) return;
    __kinLastCardSerial = { id: tmdbId, serial: method === 'tv' };
    window.Lampa.Activity.push({
      url: '',
      component: 'full',
      id: tmdbId,
      method: method === 'tv' ? 'tv' : 'movie',
      source: 'tmdb'   // явно tmdb: в ru-локали ядро местами prefers cub — cub НЕ трогаем
    });
  }

  /** Запись позитива в kinorium_card_map (LRU 200 / TTL 30 дн — data-model §3.2). */
  function rememberCard(movieId, candidate, method, item) {
    try {
      var map = storageGetJson('kinorium_card_map', {});
      cardMapSet(map, movieId, {
        tmdb_id: candidate.id,
        method: method,
        name: candidate.title || candidate.name || '',
        // name_orig элемента списка — для отладки/диагностики маппинга; poster_path —
        // FR-19/D13 (additive, data-model §3.2): TMDB-постер для ядрового Lampa.Api.img.
        // Структура кэша не меняется: additions только добавляют поля (старые записи валидны —
        // без poster_path резолв при следующем открытии страницы, planPosterBatch → resolve).
        name_orig: (item && item.name_orig) || null,
        year: getYear(candidate),
        poster_path: candidate.poster_path || null
      }, Date.now());
      storageSetJson('kinorium_card_map', map);
    } catch (e) { }
  }

  /** Неоднозначно → выбор из топ-5 кандидатов (FR-17, SC-13): название + год + тип. */
  function showTmdbCandidates(item, scored) {
    var items = [];
    for (var i = 0; i < scored.length && i < 5; i++) {
      var c = scored[i].candidate;
      var y = getYear(c);
      var t = tmdbCandidateType(c);
      items.push({
        title: 'Открыть карточку: ' + (c.title || c.name || item.name || '') +
          (y ? ' (' + y + ')' : '') + (t === 'tv' ? ' — сериал' : ''),
        candidate: c
      });
    }

    window.Lampa.Select.show({
      title: 'Уточните, какую карточку открыть',
      items: items,
      onSelect: function (a) {
        try { window.Lampa.Select.close(); } catch (e) { }
        var c = a && a.candidate;
        if (!c) return;
        var method = tmdbCandidateType(c) || 'movie';
        rememberCard(item.movie_id, c, method, item);
        pushTmdbCard(c.id, method);
      },
      onCancel: function () { try { window.Lampa.Select.close(); } catch (e) { } }
    });
  }

  /**
   * Клик по элементу списка → карточка Lampa (FR-17, план D10 в редакции c1b41de).
   * 1) кэш kinorium_card_map (LRU 200 / 30 дн / негатив 7 дн) — при попадании открываем сразу;
   * 2) промах → TMDB multi-search по `name_orig || name` (при 0 результатов — ПОВТОР по
   *    `name`) → ЧИСТЫЕ scoreTmdbCandidates/pickBestTmdb (сильный матч = оригинальное
   *    название + равные годы + совпадение типа);
   * 3) ровно один сильный матч → автооткрытие; частичные/несколько → топ-5 (Select);
   * 4) совпадений нет → Noty «Не найдено в TMDB: <name>» + НЕГАТИВНЫЙ кэш (7 дней).
   * Промах/неоднозначность НЕ фатальны: список остаётся открыт, Lampa не затрагивается.
   * При ошибке сети/TMDB негатив НЕ кэшируем (сервис может быть временно недоступен).
   */
  function openKinoriumCard(element) {
    // ВНИМАНИЕ (горячий фикс 28.12.2026): здесь БЫЛА опечатка в префиксе поля —
    // пропало «or» в слове kinorium, читался несуществующий алиас →
    // в живом плагине element — ОБЁРНУТЫЙ объект kinoriumCardObject (у него НЕТ movie_id
    // на верхнем уровне, только kinorium_id + kinorium_item) → ранний return → клики
    // по карточкам молча не работали. Читаем сырой элемент прокси из kinorium_item.
    var item = (element && element.kinorium_item) ? element.kinorium_item : element;
    if (!item || !item.movie_id) return;

    var entry = cardMapGet(storageGetJson('kinorium_card_map', {}), item.movie_id, Date.now());
    if (entry) {
      if (entry.neg) {
        noty('Не найдено в TMDB: ' + (item.name || ''));
        return;
      }
      pushTmdbCard(entry.tmdb_id, entry.method);
      return;
    }

    var query = tmdbSearchQuery(item);
    if (!query) {
      noty('Не найдено в TMDB: пустое название');
      return;
    }

    tmdbMultiSearch(query).then(function (results) {
      // 0 результатов по оригинальному названию → повторный поиск по `name` (D10 c1b41de)
      var retry = tmdbRetryQuery(item);
      if ((!results || !results.length) && retry) {
        return tmdbMultiSearch(retry).then(function (second) {
          return (second && second.length) ? second : (results || []);
        });
      }
      return results || [];
    }).then(function (results) {
      var best = pickBestTmdb(item, results);
      if (best) {
        var method = tmdbCandidateType(best) || 'movie';
        rememberCard(item.movie_id, best, method, item);
        pushTmdbCard(best.id, method);
        return;
      }

      var scored = scoreTmdbCandidates(item, results);
      if (!scored.length) {
        try {
          var map = storageGetJson('kinorium_card_map', {});
          cardMapSet(map, item.movie_id, { tmdb_id: null, neg: true }, Date.now());
          storageSetJson('kinorium_card_map', map);
        } catch (e) { }
        noty('Не найдено в TMDB: ' + (item.name || query));
        return;
      }

      showTmdbCandidates(item, scored);
    }).catch(function (err) {
      handleErr(err);
      noty('Kinorium: поиск в TMDB не удался');
    });
  }

  /* ---------- запуск ---------- */

  function start() {
    if (!sEnabled()) {
      // настройки всё равно регистрируем (пользователь должен иметь возможность включить плагин),
      // но хуки скоринга/рендеринга не ставим — «тихий режим» (NFR-1)
      // FR-34: набор — по авторизации устройства (authed — компактный, без блока входа)
      try { initSettings(kinoriumInitialSettingsVariant()); } catch (e) { }
      return;
    }
    // FR-34: стартовая инициализация настроек СРАЗУ по variantFromAuth()
    // (вместо безусловного полного набора v2.31)
    try { initSettings(kinoriumInitialSettingsVariant()); } catch (e) { }
    try { initFullCard(); } catch (e) { }
    try { initTriggers(); } catch (e) { }
    try { initKinoriumMenuHook(); } catch (e) { }
    // v2.29: пункт левого меню «Кинориум» + два компонента (экран списков / сетка списка)
    try { initKinoriumMenu(); } catch (e) { }
    try { initKinoriumComponents(); } catch (e) { }
    // FR-29: пробник same-origin модуля (тихо; 404/405/сеть → одна подсказка Noty).
    // До завершения — база same-origin (типовой случай); request() не блокируем.
    try { probeApiRoot(); } catch (e) { }
    checkHealth(); // асинхронно, инициализацию Lampa не блокирует (T2.7)
  }

  function boot(attempt) {
    // плагин грузится через /lampainit.js после ядра Lampa; если Lampa ещё нет — ждём (максимум ~10 с)
    if (window.Lampa && window.Lampa.SettingsApi && window.$) {
      L = window.Lampa;
      start();
      return;
    }
    if ((attempt || 0) > 50) return; // Lampa не загрузилась — молча выходим
    window.setTimeout(function () { boot((attempt || 0) + 1); }, 200);
  }

  boot(0);
})(typeof window !== 'undefined' ? window : this);