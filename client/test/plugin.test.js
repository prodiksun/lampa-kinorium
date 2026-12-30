/**
 * Регресс-тест БРАУЗЕРНОЙ части плагина kinorium (фича v2.29 «Списки Кинориума в меню Lampa»).
 *
 * ЗАЧЕМ ЭТОТ ФАЙЛ (инцидент 28.12.2026, live-отладка координатора):
 * компонент `kinorium_list` показывал штатное empty-состояние вместо сетки. Причина —
 * опечатка в браузЕРНОЙ секции: вызов `kiniumCardObject(...)` вместо
 * `kinoriumCardObject(...)` → ReferenceError внутри `.then` → его подхватывал `.catch`
 * и звал `onerror` → `empty()`. `node --check` такую ошибку НЕ ловит (это не синтаксис),
 * а юнит-тесты чистого ядра браузерную секцию не исполняют вообще.
 *
 * Поэтому здесь плагин загружается в `node:vm` с минимальными стабами window/document/$/Lampa
 * (только встроенные модули node — без npm, инвариант 5) и ПРОХОДИТСЯ по реальному пути:
 *   Lampa.Component.add → new component(object) → component.create() → $.ajax → build/append
 * плюс статическая проверка «каждый вызов kinoriumXxx(...) объявлен в файле» — она ловит
 * любой опечаточный идентификатор в браузЕРНОЙ секции, где юнит-тесты ядра слепы.
 *
 * Запуск: `node --test client/test/` (node ≥ 20).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLUGIN_PATH = path.join(__dirname, '..', 'kinorium.js');
const CODE = fs.readFileSync(PLUGIN_PATH, 'utf8');

/* ============================== мини-DOM ============================== */

function makeEl(tag) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [],
    attrs: {},
    style: {},
    className: '',
    // classList синхронизирован со строкой className: плагин присваивает className
    // напрямую (badge.className = 'kinorium-card-badge'), ядро использует classList.add
    // (.card__view и пр.) — contains/add/remove должны видеть оба способа
    classList: {
      add(c) { if (!node.classList.contains(c)) node.className = node.className ? node.className + ' ' + c : c; },
      remove(c) { node.className = node.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
      contains(c) { return node.className.split(/\s+/).indexOf(c) >= 0; }
    },
    innerHTML: '',
    textContent: '',
    parentNode: null,
    setAttribute(k, v) { this.attrs[k] = String(v); },   // настоящий DOM строит значения атрибутов
    getAttribute(k) { return this.attrs[k]; },
    // parentNode отслеживаем: FR-22 — панель удаляет себя (doc.parentNode.removeChild(doc))
    appendChild(c) { this.children.push(c); if (c) c.parentNode = this; return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); if (c) c.parentNode = null; return c; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) { return findByClass(this, sel, false); },
    querySelectorAll(sel) { return findByClass(this, sel, true); }
  };
  return node;
}

/**
 * Поиск по селектору '.class' (для .card__view/.card/.scroll в FR-19/FR-22).
 * Обход — PRE-ORDER в порядке детей (корректный DOM-порядок: cards[length-1]
 * у триггера FR-22 — действительно ПОСЛЕДНЯЯ карточка). all=true — все совпадения.
 */
function findByClass(root, sel, all) {
  const cls = String(sel).replace(/^\./, '');
  const out = [];
  (function walk(n) {
    (n.children || []).forEach((c) => {
      if (c.classList && c.classList.contains(cls)) out.push(c);
      walk(c);
    });
  })(root);
  return all ? out : (out[0] || null);
}

/* ============================== загрузчик плагина ============================== */

/**
 * Загружает плагин в изолированный контекст со стабами.
 * Возвращает управляемый стенд: зарегистрированные компоненты, трассу вызовов,
 * очередь $.ajax (её тест разряжает вручную — детерминизм) и захват CSS/Noty.
 */
function loadPlugin(opts) {
  opts = opts || {};
  // FR-29: результат пробника same-origin /kinorium/health — статус ответа XHR-стаба:
  // 200 (дефолт) = модуль ЕСТЬ (тихо); 404/405 = модуля нет → подсказка Noty; 0 = сетевая ошибка
  const probeStatus = opts.probeStatus === undefined ? 200 : opts.probeStatus;
  const probeCalls = [];   // вызовы пробника (метод/url) — для проверок FR-29
  const trace = [];
  const ajax = [];
  const cards = [];   // карточки, созданные стабом append() — для DOM-assertов (бейджи)
  const warns = [];   // console.warn — для проверок NFR-1 (не спамить)
  const apiImgCalls = [];   // вызовы Lampa.Api.img — для проверок FR-19 (ядровый хелпер)
  const headActions = [];  // FR-23: head-кнопки УДАЛЕНЫ — реестр только для проверки ОТСУТСТВИЯ
  const replaces = [];     // FR-20/FR-21/FR-24: вызовы Lampa.Activity.replace — параметры
  const removed = [];      // удалённые jq-узлы (.remove(); head-кнопок больше нет — реестр пуст)
  const navFocused = [];   // FR-22: вызовы Lampa.Navigator.focused(el) — возврат фокуса сетке
  const ctrlHandlers = {}; // live-баг: Controller.add('content', handlers) экрана выбора
  const ctrlToggles = [];  // live-баг: вызовы Controller.toggle(name)
  const collFocus = [];    // live-баг: вызовы Controller.collectionFocus(el) — ручной фокус плиток
  const docKeys = [];      // FR-22: keydown-слушатели document (capture) — триггер + панель
  const docKeyUp = [];     // live-баг 6: keyup-слушатели document (capture) — панель + guard после применения
  const docClicks = [];    // FR-25: click-слушатели document (capture) — тап-вне-панели
  const pending = [];
  const components = {};
  const styles = [];
  const noty = [];
  const pushes = [];
  // FR-34: записи реестра настроек и слушателя button-параметров
  const settingsCalls = { addComponent: [], addParam: [], removeComponent: [], removeParams: [] };
  const settingsButtonListeners = [];
  const storageRemovals = [];
  const storageLocalRemovals = [];   // FR-34: прямые localStorage.removeItem (Storage.remove — no-op в части ядер)

  const document = {
    createElement: makeEl,
    createTextNode: (t) => { const n = { nodeValue: String(t) }; styles.push(n); return n; },
    head: makeEl('head'),
    documentElement: makeEl('html'),
    body: makeEl('body'),
    querySelector: () => null,
    querySelectorAll: () => [],
    // FR-22: keydown-слушатели document (capture) — триггер панели и её собственный хендлер;
    // FR-25: click-слушатели (capture) — тап-вне-панели = закрытие;
    // live-баг 6: keyup-слушатели (capture) — панель (открыта) + плагин-level guard (после применения)
    addEventListener(name, cb) {
      if (name === 'keydown') docKeys.push(cb);
      else if (name === 'keyup') docKeyUp.push(cb);
      else if (name === 'click') docClicks.push(cb);
    },
    removeEventListener(name, cb) {
      const arr = name === 'keydown' ? docKeys
        : (name === 'keyup' ? docKeyUp
          : (name === 'click' ? docClicks : null));
      if (!arr) return;
      const i = arr.indexOf(cb);
      if (i >= 0) arr.splice(i, 1);
    }
  };

  /**
   * FR-25: синтетический click для document-слушателей (capture-порядок регистрации).
   * Возвращает событие с флагами preventDefault/stopPropagation.
   */
  function fireClick(target) {
    const e = {
      target: target || makeEl('div'),
      defaultPrevented: false,
      stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; }
    };
    docClicks.slice().forEach((cb) => cb(e));
    return e;
  }

  /**
   * FR-22: синтетический keydown для всех document-слушателей (как в браузере —
   * capture-порядок регистрации). Возвращает событие с флагами preventDefault/stopPropagation.
   */
  function fireKey(key, keyCode, opts) {
    const e = {
      key: key,
      keyCode: keyCode || 0,
      repeat: !!(opts && opts.repeat),
      defaultPrevented: false,
      stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; }
    };
    docKeys.slice().forEach((cb) => cb(e));
    return e;
  }

  /**
   * live-баг 6: синтетический keyup для всех document-слушателей (capture-порядок
   * регистрации). Ядро Lampa обрабатывает Enter на keyup (Controller.enter()), поэтому
   * тесты проверяют, что keyup панели/guard'а не доходит до «ядра» (флаги события).
   */
  function fireKeyUp(keyCode) {
    const e = {
      keyCode: keyCode || 0,
      which: keyCode || 0,
      defaultPrevented: false,
      stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; }
    };
    docKeyUp.slice().forEach((cb) => cb(e));
    return e;
  }

  function jq(nodes) {
    const arr = nodes || [];
    const obj = {
      length: arr.length,
      0: arr[0],
      on(name, cb) { arr.forEach((n) => { if (n) { n.__on = n.__on || {}; n.__on[name] = cb; } }); return obj; },
      off() { return obj; },
      append(c) { arr.forEach((n) => { if (n && c) n.appendChild(c); }); return obj; },
      find() { return jq([]); },
      eq(i) { return jq(arr.slice(i, i + 1)); },
      html() { return obj; },
      text() { return obj; },
      addClass() { return obj; },
      removeClass() { return obj; },
      attr() { return ''; },
      // .remove() — удаление jq-узлов (head-кнопок FR-20/21 больше нет; реестр пуст)
      remove() { removed.push(...arr); return obj; },
      // FR-22: fallback возврата фокуса — trigger('hover:hover') (ядро :58783 зовёт Navigator.focused)
      trigger(name) {
        arr.forEach((n) => { if (n && n.__on && n.__on[name]) n.__on[name]({ type: name, target: n }); });
        return obj;
      }
    };
    return obj;
  }

  const $ = function (sel) {
    if (typeof sel === 'string') return jq([makeEl('li')]);
    if (sel && sel.tagName) return jq([sel]);
    return jq([]);
  };

  $.ajax = function (opt) {
    ajax.push(opt);
    const d = {
      _done: [], _fail: [],
      done(cb) { this._done.push(cb); return this; },
      fail(cb) { this._fail.push(cb); return this; }
    };
    pending.push({ opt: opt, d: d });
    return d;
  };

  /**
   * Разряжает ТОЛЬКО совпавшие по url запросы; НЕ совпавшие остаются в очереди
   * (важно: повторное открытие списка — settle(health) не должен съедать list-запрос).
   */
  function settle(urlFilter, resp) {
    const batch = [];
    for (let i = pending.length - 1; i >= 0; i--) {
      if (urlFilter(pending[i].opt.url)) batch.push(pending.splice(i, 1)[0]);
    }
    batch.forEach((p) => p.d._done.forEach((cb) => cb(resp, 'success')));
    return batch.length;
  }

  /** Разряжает ВСЁ, что висит в очереди (по умолчанию — пустой успешный ответ). */
  function settleAll(resp) {
    const batch = pending.splice(0, pending.length);
    batch.forEach((p) => p.d._done.forEach((cb) => cb(resp === undefined ? { ok: true } : resp, 'success')));
    return batch.length;
  }

  /**
   * live-баг 1: ОТКЛОНЯЕТ совпавшие по url запросы (xhr.status=0 + status='timeout' →
   * request() маппит в err.code='timeout' — как сетевой таймаут jQuery.ajax). Для проверки
   * тихого retry type-scan: первый запрос timeout, второй (retry) — settle-ом.
   */
  function failRequest(urlFilter, status) {
    const batch = [];
    for (let i = pending.length - 1; i >= 0; i--) {
      if (urlFilter(pending[i].opt.url)) batch.push(pending.splice(i, 1)[0]);
    }
    batch.forEach((p) => p.d._fail.forEach((cb) => cb({ status: 0, responseText: '' }, status || 'timeout')));
    return batch.length;
  }

  /* ---------- InteractionCategory по контракту ядра app.min.js (64425-64640) ---------- */
  function FakeInteractionCategory(object) {
    const self = this;
    this.object = object;
    this.activity = null;

    // FR-22: стабильное DOM-дерево (ядро: html > .scroll > .scroll__content > .scroll__body
    // > карточки, app.min.js:64582-64583 scroll.append(body); html.appendChild(scroll.render)).
    // render(true) — ТОТ ЖЕ узел: триггер FR-22 ищет .card/.card.focus/.scroll внутри него.
    const domRoot = makeEl('div');
    const scrollEl = makeEl('div');
    scrollEl.classList.add('scroll');
    domRoot.appendChild(scrollEl);

    this.create = function () { trace.push('base.create'); };
    this.empty = function () {
      trace.push('empty');
      if (this.activity) { this.activity.loader(false); this.activity.toggle(); }
    };
    this.next = function () { trace.push('next'); };
    this.nextPageReuest = function () { trace.push('base.nextPageReuest'); };
    this.append = function (data) {
      trace.push('append:' + ((data && data.results) ? data.results.length : 'no-results'));
      ((data && data.results) || []).forEach((element) => {
        // Стаб Card по app.min.js: render(true) — ТОТ ЖЕ кэшированный DOM-узел (:63781
        // `return js ? this.card : $(this.card)`), который append() вставил в сетку
        // (:64541 body.appendChild(card.render(true))); у узла есть .card__view и
        // DOM-свойство card_data (:63316); card.data — сам element (:63296).
        const card = {
          data: element,
          create() { trace.push('card.create'); },
          render(js) {
            if (!this.__node) {
              const n = makeEl('div');
              n.classList.add('card');
              const view = makeEl('div');
              view.classList.add('card__view');
              // шаблон ядра (:3296): .card__view > img.card__img; Card.build (:63755-63756)
              // ставит src из data.poster_path → … → data.poster (наш CDN) — эмулируем
              const img = makeEl('img');
              img.classList.add('card__img');
              img.src = (element && element.poster) || '';
              view.appendChild(img);
              n.appendChild(view);
              n.card_data = element;                  // app.min.js:63316
              this.__node = n;
            }
            return js ? this.__node : null;           // ветка $(this.card) тесту не нужна
          },
          onEnter: null
        };
        card.create();
        card.onEnter = function () { trace.push('DEFAULT-onEnter'); };   // ядро: Activity.push full
        cards.push(card);
        scrollEl.appendChild(card.render(true));   // ядро :64541 body.appendChild(card.render(true))
        if (self.cardRender) self.cardRender(object, element, card);     // app.min.js:64543
        trace.push('card.appended');
      });
    };
    this.limit = function () { trace.push('limit'); };
    this.build = function (data) {
      trace.push('build:' + ((data && data.results) ? data.results.length : 'no-results') +
        ' total_pages=' + (data && data.total_pages));
      if (data.results.length) {
        this.append(data);
        if (this.activity) { this.activity.loader(false); this.activity.toggle(); }
      } else {
        this.empty();
      }
    };
    this.start = function () { trace.push('start'); };
    this.render = function (js) { return js ? domRoot : jq([]); };   // FR-22: стабильный узел (ядро :64631)
    this.destroy = function () { trace.push('destroy'); };
    this.pause = function () {};
    this.stop = function () {};
  }

  const Lampa = {
    // FR-34: SettingsApi с записями; settingsRemove:false эмулирует старое ядро без remove*
    SettingsApi: Object.assign({
      addComponent(c) { settingsCalls.addComponent.push(c); },
      addParam(p) { settingsCalls.addParam.push(p); }
    }, opts.settingsRemove === false ? {} : {
      removeComponent(name) { settingsCalls.removeComponent.push(name); },
      removeParams(name) { settingsCalls.removeParams.push(name); }
    }),
    // FR-34: Params.listener — записи follow('button') для проверки ветки logout
    Params: { listener: { follow(name, cb) { if (name === 'button') settingsButtonListeners.push(cb); } } },
    Component: { add(name, fn) { components[name] = fn; trace.push('Component.add:' + name); } },
    // FR-26/FR-27: follow-колбэки захватываются (тест меню «Избранное» эмулирует
    // complite full-карточки → __kinLastCard); send — по-прежнему no-op
    Listener: { _follows: [], follow(name, cb) { this._follows.push({ name: name, cb: cb }); }, send() {} },
    Storage: {
      _d: Object.assign({}, opts.storage),
      get(k, d) { return this._d[k] === undefined ? d : this._d[k]; },
      set(k, v) { this._d[k] = v; },
      remove(k) { storageRemovals.push(k); delete this._d[k]; }   // FR-34: записи removals
    },
    Noty: { show(t) { noty.push(String(t)); } },
    Activity: {
      push(o) { pushes.push(o); },
      backward() {},
      // FR-20/FR-21: Activity.replace — сливает поля в текущий object (app.min.js:56579);
      // в тесте просто логируем параметры (компонент не пересоздаётся)
      replace(o) { replaces.push(o); }
    },
    Select: { show(o) { trace.push('Select.show'); this._last = o; }, close() {} },
    // FR-23: head-кнопки УДАЛЕНЫ — стаб нужен только для проверки ОТСУТСТВИЯ
    // (headActions.length === 0 после start(); единственная точка входа = правое меню)
    Head: {
      addElement(el, action) { headActions.push({ el: el, action: action }); return el; }
    },
    // live-баг-регресс: хендлеры Controller.add захватываем (краш-тест без Navigator)
    Controller: {
      add(name, h) { ctrlHandlers[name] = h; },
      toggle(t) { ctrlToggles.push(t); },
      collectionSet() {},
      collectionFocus(el) { collFocus.push(el); },
      own() { return true; }
    },
    // FR-22: Navigator.focused(el) — канон ядра возврата фокуса (app.min.js:64562/:58784)
    Navigator: { canmove() { return false; }, move() {}, setCollection() {}, focused(el) { navFocused.push(el); } },
    Lang: { translate: (k) => k },
    InteractionCategory: FakeInteractionCategory,
    // FR-19: ядровый хелпер постера — Lampa.Api.img(poster_path) (app.min.js:63755 →
    // img$1 :17710 → TMDB$1.image :14850). Стаб отдаёт предсказуемый URL; вызовы логируем.
    // Fallback-ветка плагина (нет Api.img): Lampa.TMDB.image('t/p/<size>/…') — TMDB$1
    // = {api, key, image, broken} (:14877/:67420), image НЕ имеет img-размера внутри.
    Api: {
      sources: { tmdb: { get(method, params, ok) { trace.push('tmdb.get:' + method); this._last = { method: method, params: params }; ok && ok({ results: [] }); } } },
      img(p) { apiImgCalls.push(p); return 'https://image.tmdb.org/t/p/w500' + p; }
    },
    TMDB: { image(p) { return 'https://proxy.example/' + p; } },
    Player: { listener: { follow() {} } },
    Utils: { cardImgBackground() { return ''; } }
  };

  // FR-29: XHR-стаб пробника same-origin /kinorium/health. В браузере плагин пробует
  // fetch, затем XHR; в песочнице fetch НЕТ → ветка XHR. Ответ СИНХРОННЫЙ (детерминизм:
  // пробник завершается внутри start() — тестам не нужно ждать). Статус — из probeStatus.
  class FakeXHR {
    constructor() {
      this.status = 0; this.timeout = 0;
      this.onload = null; this.onerror = null; this.ontimeout = null;
    }
    open(method, url) { this._method = method; this._url = url; }
    send() {
      probeCalls.push({ method: this._method, url: this._url });
      if (probeStatus === 0) { if (this.onerror) this.onerror(); return; }  // сетевая ошибка
      this.status = probeStatus;
      if (this.onload) this.onload();
    }
  }

  const sandbox = {
    console: { log() {}, warn() { warns.push([].slice.call(arguments).map(String).join(' ')); }, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Math, Date, parseInt, parseFloat, isNaN, isFinite,
    String, Number, Object, Array, RegExp, Error, TypeError, Boolean,
    encodeURIComponent, decodeURIComponent,
    document, $, Lampa,
    XMLHttpRequest: FakeXHR,
    // FR-34: localStorage-стаб с записью removeItem (плагин стирает auth напрямую)
    localStorage: {
      _d: {},
      getItem(k) { return this._d[k] === undefined ? null : this._d[k]; },
      setItem(k, v) { this._d[k] = String(v); },
      removeItem(k) { storageLocalRemovals.push(k); delete this._d[k]; }
    },
    appready: true,
    location: { protocol: 'https:', host: 'lampa.prodik.ru', href: 'https://lampa.prodik.ru/' },
    navigator: { userAgent: 'node' }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  // FR-34: пресет авторизации до загрузки плагина (authed-старт набора настроек)
  if (opts.auth) Lampa.Storage._d['kinorium_auth'] = opts.auth;
  if (opts.fp) Lampa.Storage._d['kinorium_auth_fp'] = opts.fp;

  const rejections = [];
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox, { filename: 'kinorium.js' });

  return {
    sandbox: sandbox, Lampa: Lampa, components: components, trace: trace,
    ajax: ajax, pending: pending, styles: styles, noty: noty, pushes: pushes,
    cards: cards, warns: warns, apiImgCalls: apiImgCalls, probeCalls: probeCalls,
    headActions: headActions, replaces: replaces, removed: removed,
    navFocused: navFocused, docKeys: docKeys, fireKey: fireKey,
    docKeyUp: docKeyUp, fireKeyUp: fireKeyUp,
    ctrlHandlers: ctrlHandlers, ctrlToggles: ctrlToggles, collFocus: collFocus,
    docClicks: docClicks, fireClick: fireClick,
    settle: settle, settleAll: settleAll, failRequest: failRequest, rejections: rejections,
    // FR-34: реестр настроек + button-слушатели + Storage.remove
    settingsCalls: settingsCalls, settingsButtonListeners: settingsButtonListeners,
    storageRemovals: storageRemovals, storageLocalRemovals: storageLocalRemovals
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Ждёт условия (очередь request() цепляется микротасками — одного tick мало). */
async function waitFor(pred, tries) {
  for (let i = 0; i < (tries || 60); i++) {
    if (pred()) return true;
    await tick();
  }
  return !!pred();
}

/** Ответ прокси GET /kinorium/lists/<list> — форма contracts §1.2 (+ name_orig, c1b41de). */
const PROXY_DONE = {
  ok: true, list: 'done', total: 1334, page: 1, perpage: 50,
  items: [
    { movie_id: 10955330, name: 'Гангстерленд', name_orig: 'MobLand', poster_url: 'https://ru-images-s.kinorium.com/movie/180/10955330.jpg?1743337343', status: 'done', rating: 10, year: 2025, is_serial: true, is_episode: false },
    { movie_id: 1622750, name: 'Озарк', name_orig: 'Ozark', poster_url: 'https://ru-images-s.kinorium.com/movie/180/1622750.jpg?1642141665', status: 'done', rating: 9, year: 2017, is_serial: true, is_episode: false }
  ]
};

/* ============================== БАГ: empty вместо сетки ============================== */

test('kinorium_list: create → ответ прокси → build с results (РЕГРЕССИЯ empty-вместо-сетки)', async () => {
  const st = loadPlugin();
  assert.ok(st.components['kinorium_list'], 'компонент kinorium_list зарегистрирован');

  const comp = new st.components['kinorium_list']({ url: '', title: 'Просмотрено', component: 'kinorium_list', list: 'done', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});                                   // ActivitySlide.create → component.create(body)

  // очередь request(): дожидаемся health-запроса, разряжаем его, ждём запрос списка
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'ушёл запрос списка');
  const listReq = st.pending.filter((p) => /\/kinorium\/lists\//.test(p.opt.url));
  assert.strictEqual(listReq.length, 1, 'ушёл ровно один запрос списка');
  // FR-21: order=date — дефолт явной передачи (сервер и так ставит date; явный параметр
  // стабильнее для кэша/upstream-дефолтов, contracts §1.5 «пустые order → date»)
  assert.strictEqual(listReq[0].opt.url, '/kinorium/lists/done?page=1&perpage=50&order=date');

  st.settle((u) => /\/kinorium\/lists\//.test(u), PROXY_DONE);
  assert.ok(await waitFor(() => st.trace.some((t) => t.indexOf('build:') === 0)), 'build отработал');

  assert.ok(st.trace.indexOf('build:2 total_pages=27') >= 0,
    'build вызван с 2 результатами и total_pages=27; trace=' + st.trace.join(' | '));
  assert.ok(st.trace.indexOf('append:2') >= 0, 'append отрисовал 2 карточки');
  assert.strictEqual(st.trace.indexOf('empty'), -1, 'empty НЕ вызывался (баг: empty вместо сетки)');

  // БЕЙДЖИ (горячий фикс 28.12.2026, live-замер badges=0): бейдж лежит в .card__view
  // ЖИВОГО узла карточки — render(true) возвращает тот же кэшированный узел, что
  // append() вставил в сетку (app.min.js:63781 + :64541), т.е. НЕ detach-нода.
  // Источники полей: kinorium_item (сырой прокси) → kinorium_rating/serial → card.data.
  assert.strictEqual(st.cards.length, 2, 'две карточки созданы');
  const view0 = st.cards[0].render(true).querySelector('.card__view');
  assert.ok(view0, 'узел карточки содержит .card__view');
  const badges0 = view0.children.filter((c) => c.className === 'kinorium-card-badge');
  assert.strictEqual(badges0.length, 1, 'ровно один бейдж на карточку');
  assert.strictEqual(badges0[0].textContent, '★10 · сериал', 'рейтинг из kinorium_item + пометка сериал');
  assert.strictEqual(badges0[0].getAttribute('data-kid'), '10955330', 'data-kid — kid элемента Кинориума');
  const view1 = st.cards[1].render(true).querySelector('.card__view');
  const badges1 = view1.children.filter((c) => c.className === 'kinorium-card-badge');
  assert.strictEqual(badges1.length, 1);
  assert.strictEqual(badges1[0].textContent, '★9 · сериал');
  assert.strictEqual(badges1[0].getAttribute('data-kid'), '1622750');

  // повторный cardRender на той же карточке → дублей нет (guard view.querySelector)
  comp.cardRender({}, st.cards[0].data, st.cards[0]);
  assert.strictEqual(view0.children.filter((c) => c.className === 'kinorium-card-badge').length, 1,
    'повторный cardRender не плодит дубли бейджей');

  // CSS бейджей инъецируется и на экране СПИСКА (раньше — только на экране-выборе)
  const css = st.styles.map((n) => n.nodeValue).join('\n');
  assert.ok(/\.kinorium-card-badge\{[^}]*position:absolute[^}]*right:\.3em[^}]*bottom:\.3em/.test(css),
    'CSS: бейдж position:absolute right/bottom (геометрия .card__vote ядра, app.css:3695)');
  assert.ok(/\.kinorium-card-badge\{[^}]*font-size:\.8em/.test(css), 'CSS: мелкий бейдж font-size .8em');
  assert.ok(/\.kinorium-card-badge\{[^}]*z-index/.test(css), 'CSS: z-index задан');

  assert.deepStrictEqual(st.rejections, [], 'необработанных rejection нет');
});

test('kinorium_list: пустая выдача → штатное empty (NFR-8), без падения', async () => {
  const st = loadPlugin();
  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'favorites', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'ушёл запрос списка');
  st.settle((u) => /\/kinorium\/lists\//.test(u),
    { ok: true, list: 'favorites', total: 0, page: 1, perpage: 50, items: [] });
  assert.ok(await waitFor(() => st.trace.indexOf('empty') >= 0), 'empty отрисовано');
  assert.ok(st.trace.indexOf('empty') >= 0, 'пустой список → empty-состояние ядра (NFR-8)');
  assert.ok(st.trace.indexOf('build:0 total_pages=1') >= 0,
    'build вызван с results:[] и total_pages=1 → штатная ветка empty');
  assert.strictEqual(st.trace.indexOf('append:0'), -1, 'карточки не отрисовывались');
  assert.deepStrictEqual(st.rejections, []);
});

test('kinorium_list: клик по карточке → маппинг kid→TMDB→Activity.push full (FR-17)', async () => {
  const st = loadPlugin();
  // TMDB находит точный матч по оригинальному названию + году (D10 c1b41de)
  st.Lampa.Api.sources.tmdb.get = function (method, params, ok) {
    st.trace.push('tmdb.get:' + method);
    st.tmdbQuery = params.query;
    ok({
      results: [{
        id: 67766, media_type: 'tv', title: 'Озарк', original_title: 'Ozark',
        first_air_date: '2017-07-21', release_date: null, popularity: 900
      }]
    });
  };

  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'ушёл запрос списка');
  st.settle((u) => /\/kinorium\/lists\//.test(u), PROXY_DONE);
  assert.ok(await waitFor(() => st.trace.some((t) => t.indexOf('build:') === 0)), 'build отработал');

  // Клик FR-17: cardRender получает element — ОБЁРНУТЫЙ объект kinoriumCardObject
  // (НЕ сырой item прокси!): именно такой ядро кладёт в data.results
  // (app.min.js:64493 forEach → :64543 cardRender(object, element, card)).
  // РЕГРЕССИЯ (горячий фикс 28.12.2026): openKinoriumCard читал element.kinium_*
  // с опечаткой в префиксе → у обёрнутого объекта movie_id undefined → ранний
  // return → клики по карточкам молча не работали. Берём обёртку из чистого ядра.
  const core = require('../kinorium.js');
  const wrapped = core.kinoriumCardObject(PROXY_DONE.items[1], 'done');
  assert.ok(wrapped.kinorium_item && wrapped.kinorium_id, 'обёртка содержит kinorium_item/kinorium_id');
  const lastCard = { data: wrapped, create() {}, render() { return makeEl('div'); }, onEnter: null };
  comp.cardRender({}, wrapped, lastCard);
  assert.strictEqual(typeof lastCard.onEnter, 'function', 'onEnter подменён нашим маппингом');

  lastCard.onEnter();
  assert.ok(await waitFor(() => st.pushes.length === 1), 'Activity.push сработал (кид найден через kinorium_item)');

  assert.ok(st.trace.indexOf('tmdb.get:search/multi') >= 0, 'сделан TMDB multi-search через ядро');
  assert.strictEqual(st.pushes.length, 1, 'ровно один Activity.push');
  assert.strictEqual(st.pushes[0].component, 'full');
  assert.strictEqual(st.pushes[0].id, 67766);
  assert.strictEqual(st.pushes[0].method, 'tv');
  assert.strictEqual(st.pushes[0].source, 'tmdb', 'source:\'tmdb\' явно (D10)');
  assert.deepStrictEqual(st.rejections, []);
});

/* ============================== UX: квадратные плитки ============================== */

// FR-33 (specs/001-tile-visuals/data-model.md): модификаторы и глифы по ключу списка
const FR33_MODS = ['kinorium-tile--future', 'kinorium-tile--favorites', 'kinorium-tile--favorites_serial', 'kinorium-tile--done'];
const FR33_GLYPHS = ['🎬', '❤️', '📺', '✅'];

/** FR-33: слой тела плитки (.kinorium-tile__body — подпись+количество; последний слой). */
function chooserBody(tile) {
  for (let i = 0; i < tile.children.length; i++) {
    if (tile.children[i].className.indexOf('kinorium-tile__body') >= 0) return tile.children[i];
  }
  return null;
}

/** FR-33: текст количества плитки (второй блок .kinorium-tile__body). */
function chooserCount(tile) {
  const b = chooserBody(tile);
  return (b && b.children[1]) ? b.children[1].textContent : '';
}

test('kinorium: экран выбора — 4 КВАДРАТНЫЕ плитки (FR-27: + «Любимые сериалы»), количество ВНИЗУ; FR-33: слои+модификаторы', async () => {
  const st = loadPlugin();
  assert.ok(st.components['kinorium'], 'компонент kinorium зарегистрирован');

  const comp = new st.components['kinorium']({ component: 'kinorium' });
  comp.activity = { loader() {}, toggle() {} };
  comp.create();

  // (ревью FR-33) проверка «0 запросов» ВАКУАЛЬНА до диспетчеризации очереди request() —
  // полноценная проверка набора URL выполняется ПОСЛЕ флеша очереди (в конце теста, SC-003).

  const root = comp.render(true);
  const body = root.children[root.children.length - 1];       // [head, body]
  const grid = body.children[0];
  assert.strictEqual(grid.className, 'kinorium-grid', 'плитки лежат в .kinorium-grid');
  assert.strictEqual(grid.children.length, 4, 'ровно четыре плитки (FR-27: + «Любимые сериалы»)');

  grid.children.forEach((tile, i) => {
    // FR-33: базовый класс + модификатор темы по ключу (data-model.md)
    assert.strictEqual(tile.className, 'selector kinorium-tile ' + FR33_MODS[i],
      'плитка ' + i + ': selector+kinorium-tile+модификатор темы');
    // FR-33: порядок слоёв bg → art → scrim → body
    assert.ok(tile.children[0].className.indexOf('kinorium-tile__bg') >= 0,
      'плитка ' + i + ': первый слой — __bg (градиент темы)');
    assert.strictEqual(tile.children[1].className, 'kinorium-tile__art',
      'плитка ' + i + ': второй слой — __art (глиф темы)');
    assert.strictEqual(tile.children[1].textContent, FR33_GLYPHS[i],
      'плитка ' + i + ': глиф темы по ключу');
    assert.ok(tile.children[2].className.indexOf('kinorium-tile__scrim') >= 0,
      'плитка ' + i + ': третий слой — __scrim (затемнение к низу)');
    const inner = tile.children[3];
    assert.strictEqual(inner.className, 'kinorium-tile__body',
      'плитка ' + i + ': тело — последний слой (текст поверх градиента)');
    const title = inner.children[0];
    const count = inner.children[1];
    assert.strictEqual(title.className, 'kinorium-tile__title');
    assert.strictEqual(count.className, 'kinorium-tile__count', 'количество — ВНИЗУ плитки (вторым блоком)');
    assert.strictEqual(title.textContent, ['Буду смотреть', 'Любимые фильмы', 'Любимые сериалы', 'Просмотрено'][i]);
    assert.strictEqual(count.textContent, '…', 'счётчик пока грузится');
  });

  // CSS: FR-36 — плитка расширена (18em×15em), ряд и заголовок центрированы,
  // текст плитки по центру и в одну строку
  const css = st.styles.map((n) => n.nodeValue).join('\n');
  assert.ok(/\.kinorium-tile\{[^}]*width:18em;height:15em/.test(css), 'CSS: плитка 18em×15em (FR-36: расширена под подпись в одну строку)');
  assert.ok(/\.kinorium-grid\{[^}]*justify-content:center/.test(css), 'CSS: ряд плиток центрирован (FR-36)');
  assert.ok(/\.kinorium-chooser\{[^}]*align-items:center/.test(css), 'CSS: экран выбора — flex-колонка с центрированием (FR-36)');
  assert.ok(/\.kinorium-chooser__title\{[^}]*text-align:center/.test(css), 'CSS: заголовок по центру (FR-36)');
  assert.ok(/\.kinorium-tile__body\{[^}]*text-align:center/.test(css), 'CSS: текст плитки по центру (FR-36)');
  assert.ok(/\.kinorium-tile__title\{[^}]*white-space:nowrap/.test(css), 'CSS: подпись в одну строку (FR-36)');
  assert.ok(/\.kinorium-tile__body\{[^}]*justify-content:flex-end/.test(css), 'CSS: содержимое плитки прижато к низу');
  assert.ok(/\.kinorium-tile__count\{/.test(css), 'CSS: есть стиль количества');
  assert.ok(/\.kinorium-tile\.focus\{/.test(css), 'CSS: focus-подсветка плитки');
  // FR-33: слои, 4 градиента, белый счётчик, focus-рамка поверх градиента
  assert.ok(/\.kinorium-tile__bg\{[^}]*position:absolute/.test(css), 'CSS: FR-33 слой __bg (absolute)');
  ['future:#0e3a5c,#2e9bcb', 'favorites:#7a1a2e,#e07a3f', 'favorites_serial:#3d1466,#9b30b5', 'done:#0b4f3a,#2bb08a']
    .forEach((pair) => {
      const kv = pair.split(':');
      assert.ok(new RegExp('\\.kinorium-tile--' + kv[0] + ' \\.kinorium-tile__bg\\{[^}]*linear-gradient\\(160deg,' + kv[1].replace('#', '\\#') + '\\)').test(css),
        'CSS: градиент 160deg палитры data-model для ' + kv[0]);
      // ревью FR-33 п.4: плоский цвет темы в правиле НЕ ставится — на webview без
      // поддержки градиента bg-слой прозрачный, виден базовый #262829 (edge case US2/3)
      assert.ok(!new RegExp('\\.kinorium-tile--' + kv[0] + ' \\.kinorium-tile__bg\\{background:#').test(css),
        'CSS: без плоского цвета в модификаторе ' + kv[0] + ' — fallback #262829 (US2/3)');
    });
  assert.ok(/\.kinorium-tile__art\{[^}]*opacity:\.32/.test(css), 'CSS: глиф — opacity .32');
  assert.ok(/\.kinorium-tile__scrim\{[^}]*rgba\(0,0,0,\.6\)/.test(css), 'CSS: скрим затемняет к низу');
  assert.ok(/\.kinorium-tile__count\{[^}]*rgba\(255,255,255,\.85\)/.test(css), 'CSS: количество — контрастный белый (FR-002)');
  assert.ok(/\.kinorium-tile__body\{[^}]*z-index:1/.test(css), 'CSS: текст (body) — z-index 1 над слоями');
  assert.ok(/\.kinorium-tile\.focus::after\{[^}]*box-shadow:inset 0 0 0 \.2em #2e9bcb/.test(css),
    'CSS: FR-004 — focus-рамка #2e9bcb видна поверх градиента (::after)');
  assert.ok(/-webkit-filter:brightness\(1\.06\)/.test(css), 'CSS: лёгкое усиление яркости на focus (plan.md)');

  // Счётчики подхватываются асинхронно (loadCounts → lists/<list>?perpage=1).
  // ВАЖНО: очередь request() (enqueue) ПОСЛЕДОВАТЕЛЬНАЯ — в полёте один запрос,
  // поэтому разряжаем по одному и ждём появления следующего.
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });

  const totals = { 'lists/future': 371, 'lists/favorites': 0, 'lists/favorites_serial': 0, 'lists/done': 1334 };
  // FR-27: порядок запросов счётчиков = порядок LISTS (плитки): future → favorites → favorites_serial → done
  const order = ['lists/future', 'lists/favorites', 'lists/favorites_serial', 'lists/done'];
  for (let i = 0; i < order.length; i++) {
    const key = order[i];
    assert.ok(await waitFor(() => st.pending.some((p) => p.opt.url.indexOf(key) >= 0)),
      'ушёл запрос количества ' + key);
    assert.ok(st.pending.find((p) => p.opt.url.indexOf(key) >= 0).opt.url.indexOf('perpage=1') >= 0,
      'запрос количества ' + key + ' — perpage=1');
    st.settle((u) => u.indexOf(key) >= 0, { ok: true, list: key.split('/')[1], total: totals[key], items: [] });
    const want = totals[key] + ' шт.';
    assert.ok(await waitFor(() => chooserCount(grid.children[i]) === want),
      'плитка ' + i + ' показала «' + want + '»');
  }

  const counts = grid.children.map((t) => chooserCount(t));
  assert.deepStrictEqual(counts, ['371 шт.', '0 шт.', '0 шт.', '1334 шт.'], 'количества подставлены асинхронно');

  // SC-003/T032 (ревью FR-33): после ПОЛНОГО флеша очереди набор ajax-URL — ровно
  // существующий: health (старт плагина) + 4 счётчика lists/<list>?perpage=1 (FR-30 fg).
  // НИ одного нового/постороннего URL (img/asset/новые эндпоинты): FR-33 добавляет
  // 0 сетевых запросов (графика — CSS-градиенты + системные эмодзи; конституция II).
  const urls = st.ajax.map((o) => o.url);
  assert.strictEqual(urls.length, 5, 'ровно 5 запросов: health + 4 счётчика плиток');
  assert.ok(/health/.test(urls[0]), 'первый — health (старт плагина, не FR-33)');
  order.forEach((k) => {
    assert.ok(urls.some((u) => u.indexOf('/kinorium/' + k + '?') >= 0), 'счётчик ' + k + ' в наборе');
  });
  assert.strictEqual(urls.filter((u) => !/\/kinorium\/(health|lists\/)/.test(u)).length, 0,
    'нет новых/посторонних URL — SC-003: FR-33 = 0 новых запросов');

  // клик по плитке → Activity.push kinorium_list с нужным list
  const tile = grid.children[1];
  assert.strictEqual(typeof tile.__on['hover:enter'], 'function', 'на плитке висит hover:enter');
  tile.__on['hover:enter']();
  assert.strictEqual(st.pushes.length, 1);
  assert.strictEqual(st.pushes[0].component, 'kinorium_list');
  assert.strictEqual(st.pushes[0].list, 'favorites');
  assert.strictEqual(st.pushes[0].title, 'Любимые фильмы');

  // FR-27: плитка «Любимые сериалы» (index 2) → list=favorites_serial, title «Любимые сериалы»
  const tileSer = grid.children[2];
  tileSer.__on['hover:enter']();
  assert.strictEqual(st.pushes.length, 2);
  assert.strictEqual(st.pushes[1].component, 'kinorium_list');
  assert.strictEqual(st.pushes[1].list, 'favorites_serial');
  assert.strictEqual(st.pushes[1].title, 'Любимые сериалы');
});

/* ================= FR-33: цветные плитки списков (specs/001-tile-visuals) ================= */

test('FR-33: слои bg→art→scrim→body + модификаторы темы; 0 запросов на рендер; focus-регрессия', async () => {
  const st = loadPlugin();
  assert.ok(st.components['kinorium'], 'компонент экрана выбора зарегистрирован');

  const comp = new st.components['kinorium']({ component: 'kinorium' });
  comp.activity = { loader() {}, toggle() {} };
  comp.create();

  // (ревью FR-33) проверка «0 запросов» до диспетчеризации очереди ВАКУАЛЬНА —
  // полноценная проверка набора URL после флеша очереди — в конце теста (SC-003).

  const root = comp.render(true);
  const grid = root.children[root.children.length - 1].children[0];
  assert.strictEqual(grid.children.length, 4, 'четыре плитки');
  grid.children.forEach((tile, i) => {
    const cls = tile.className.split(/\s+/);
    assert.ok(cls.indexOf('kinorium-tile') >= 0, 'плитка ' + i + ': базовый класс цел');
    assert.ok(cls.indexOf(FR33_MODS[i]) >= 0, 'плитка ' + i + ': модификатор темы ' + FR33_MODS[i]);
    // порядок appendChild: bg → art → scrim → body (data-model.md)
    const order = tile.children.map((n) => {
      const c = n.className;
      if (c.indexOf('kinorium-tile__bg') >= 0) return 'bg';
      if (c.indexOf('kinorium-tile__art') >= 0) return 'art';
      if (c.indexOf('kinorium-tile__scrim') >= 0) return 'scrim';
      if (c.indexOf('kinorium-tile__body') >= 0) return 'body';
      return '?';
    }).join('>');
    assert.strictEqual(order, 'bg>art>scrim>body', 'плитка ' + i + ': порядок слоёв');
    const art = tile.children.find((n) => n.className.indexOf('kinorium-tile__art') >= 0);
    assert.ok(art, 'плитка ' + i + ': __art есть (глиф непустой у всех 4 ключей)');
    assert.strictEqual(art.textContent, FR33_GLYPHS[i], 'плитка ' + i + ': глиф темы');
  });

  // T041: focus-регрессия — toggle ставит фокус на ПЕРВУЮ плитку (новый DOM не сломал
  // CollectionFocus), стрелка вправо сдвигает фокус (tileMove; live-баг 4 — без Navigator:
  // ядро Lampa 3.4.7 его не экспортирует — удаляем, как в регресс-тесте краша)
  delete st.Lampa.Navigator;
  comp.start();
  const h = st.ctrlHandlers['content'];
  assert.ok(h && typeof h.toggle === 'function' && typeof h.right === 'function',
    'хендлеры Controller экрана выбора зарегистрированы');
  h.toggle();
  assert.strictEqual(st.collFocus.length >= 1 && st.collFocus[0] === grid.children[0], true,
    'toggle — фокус на первой плитке');
  grid.children[0].classList.add('focus');   // ядро ставит .focus при collectionFocus — эмулируем
  h.right();
  assert.strictEqual(st.collFocus[st.collFocus.length - 1], grid.children[1],
    'right — фокус сдвинулся на вторую плитку');

  // T032/SC-003 (ревью FR-33): ждём ПОЛНЫЙ флеш очереди request() (health + 4 счётчика
  // плиток, порядок FR-30 fg) и утверждаем, что набор ajax-URL РОВНО существующий —
  // НИ одного нового/постороннего (img/asset/новые эндпоинты): FR-33 добавляет 0
  // сетевых запросов (графика — CSS-градиенты + системные эмодзи; конституция II).
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  // очередь последовательна: следующий счётчик — только после разряда предыдущего
  const keys = ['lists/future', 'lists/favorites', 'lists/favorites_serial', 'lists/done'];
  for (let ki = 0; ki < keys.length; ki++) {
    const k = keys[ki];
    assert.ok(await waitFor(() => st.pending.some((p) => p.opt.url.indexOf('/kinorium/' + k + '?') >= 0)),
      'ушёл счётчик ' + k);
    st.settle((u) => u.indexOf('/kinorium/' + k + '?') >= 0,
      { ok: true, list: k.split('/')[1], total: 1, items: [] });
  }
  await tick(); await tick();
  const urls = st.ajax.map((o) => o.url);
  assert.strictEqual(urls.length, 5, 'ровно 5 запросов: health + 4 счётчика плиток');
  assert.ok(/health/.test(urls[0]), 'первый — health (старт плагина, не FR-33)');
  assert.strictEqual(urls.filter((u) => !/\/kinorium\/(health|lists\/)/.test(u)).length, 0,
    'нет новых/посторонних URL (img/asset/эндпоинты) — SC-003: FR-33 = 0 новых запросов');
  assert.deepStrictEqual(st.rejections, []);
});

/* ================= FR-30: stale-while-revalidate количеств на плитках экрана выбора ================= */

/** Сет стенда: kinorium_lists_meta с записями заданной давности (Storage стенда персистентен). */
function seedListsMeta(st, ageMs) {
  const ts = Date.now() - ageMs;
  const meta = {};
  ['future', 'favorites', 'favorites_serial', 'done'].forEach((l) => { meta[l] = { total: 100, ts: ts }; });
  st.Lampa.Storage.set('kinorium_lists_meta', meta);
}

/** Экран выбора: создаёт компонент и возвращает .kinorium-grid (4 плитки). */
function openChooserGrid(st) {
  const comp = new st.components['kinorium']({ component: 'kinorium' });
  comp.activity = { loader() {}, toggle() {} };
  comp.create();
  const root = comp.render(true);
  return root.children[root.children.length - 1].children[0];   // [head, body] → body → .kinorium-grid
}

/** Тексты количеств плиток (FR-33: тело ищется по классу — порядок слоёв bg→art→scrim→body). */
function chooserCounts(grid) {
  return grid.children.map((t) => chooserCount(t));
}

test('FR-30 (а): устаревшая запись (30 мин) → плитки СРАЗУ показывают число, запрос НЕ уходит (окно 1 ч)', async () => {
  const st = loadPlugin();
  seedListsMeta(st, 30 * 60 * 1000);
  const grid = openChooserGrid(st);

  // количество подставлено СИНХРОННО при create (plan.show) — без ожидания сети, без «…»
  assert.deepStrictEqual(chooserCounts(grid), ['100 шт.', '100 шт.', '100 шт.', '100 шт.'],
    'плитки сразу показывают закэшированное число');

  // health-гейт разряжаем — план 'none' НЕ должен поставить ни одного запроса количеств
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  await tick(); await tick(); await tick();
  assert.strictEqual(st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url)).length, 0,
    'запрос количеств НЕ ушёл (30 мин < TTL_META_REFRESH = 1 час)');
  assert.strictEqual(st.pending.length, 0, 'очередь request() пуста');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-30 (б): запись старше 1 часа → число сразу + фоновый запрос; при успехе плитка обновляется', async () => {
  const st = loadPlugin();
  seedListsMeta(st, 2 * 60 * 60 * 1000);
  const grid = openChooserGrid(st);

  // stale-while-revalidate: старое total показано СРАЗУ (без «…»)
  assert.deepStrictEqual(chooserCounts(grid), ['100 шт.', '100 шт.', '100 шт.', '100 шт.']);

  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });

  // фоновые запросы всех 4 списков (очередь request() ПОСЛЕДОВАТЕЛЬНА — разряжаем по одному)
  const fresh = { 'lists/future': 400, 'lists/favorites': 0, 'lists/favorites_serial': 0, 'lists/done': 1400 };
  const order = ['lists/future', 'lists/favorites', 'lists/favorites_serial', 'lists/done'];
  for (let i = 0; i < order.length; i++) {
    const key = order[i];
    assert.ok(await waitFor(() => st.pending.some((p) => p.opt.url.indexOf(key + '?') >= 0)),
      'ушёл фоновый запрос ' + key);
    assert.ok(st.pending.find((p) => p.opt.url.indexOf(key + '?') >= 0).opt.url.indexOf('perpage=1') >= 0,
      'запрос ' + key + ' — perpage=1');
    st.settle((u) => u.indexOf(key + '?') >= 0, { ok: true, list: key.split('/')[1], total: fresh[key], items: [] });
    const want = fresh[key] + ' шт.';
    assert.ok(await waitFor(() => chooserCount(grid.children[i]) === want),
      'плитка ' + i + ' обновилась на «' + want + '» после фонового обновления');
  }

  // мета ОСВЕЖАЕТСЯ: total из ответа, ts ≈ now — при следующем открытии план будет 'none'
  const meta = st.Lampa.Storage._d['kinorium_lists_meta'] || {};
  ['future', 'favorites', 'favorites_serial', 'done'].forEach((l) => {
    assert.ok(meta[l] && meta[l].ts > Date.now() - 60 * 1000, 'мета ' + l + ' — свежий ts');
  });
  assert.strictEqual(meta.future.total, 400);
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-30 (в): нет записи меты → «…» + foreground-запрос (как прежде)', async () => {
  const st = loadPlugin();
  const grid = openChooserGrid(st);
  assert.deepStrictEqual(chooserCounts(grid), ['…', '…', '…', '…'], 'плитки показывают «…» (записи нет)');

  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });

  const key = 'lists/future';
  assert.ok(await waitFor(() => st.pending.some((p) => p.opt.url.indexOf(key + '?') >= 0)),
    'ушёл foreground-запрос количества ' + key);
  st.settle((u) => u.indexOf(key + '?') >= 0, { ok: true, list: 'future', total: 371, items: [] });
  assert.ok(await waitFor(() => chooserCount(grid.children[0]) === '371 шт.'),
    'плитка обновилась после foreground-загрузки');
  assert.ok(st.Lampa.Storage._d['kinorium_lists_meta'], 'мета записана в Storage');
  assert.deepStrictEqual(st.rejections, []);
});

/* ================= FR-26/FR-27: меню «Избранное» — «В любимые фильмы/сериалы» ================= */

const RESOLVE_KID = 424242;   // kid из search-матча стенда меню «Избранное»

/**
 * Стенд меню «Избранное»: плагин с локальной авторизацией + открытой full-карточкой.
 * Возвращает { st, openMenu } — openMenu(media_type) (async) эмулирует complite-карточку
 * (__kinLastCard) и Lampa.Select.show с штатными пунктами избранного; обёртка
 * initKinoriumMenuHook внедряет секцию Kinorium и перехватывает onSelect('kinorium_*')).
 */
async function setupFavMenuSt() {
  const st = loadPlugin();
  // stateless-авторизация устройства (hasLocalAuth: '%'/'{' + длина > 20)
  st.Lampa.Storage.set('kinorium_auth', '%7B%22email%22%3A%22test%40example.com%22%2C%22fp%22%3A%22test-fixture%22%7D');
  // health-гейт старта плагина: ЖДЁМ появления в очереди (enqueue — микрозадача,
  // синхронно после loadPlugin запроса ещё НЕТ) и разряжаем: очередь request()
  // последовательна — пока health висит, search/favorite не уйдут
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'health-запрос ушёл');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });

  const openMenu = async function (mediaType) {
    // full-карточка: complite → __kinLastCard = card (гейты: enabled + showRating + auth — дефолты)
    // РЕАЛЬНАЯ форма e.data.movie (live dump 28.12.2026): media_type/method ОТСУТСТВУЮТ;
    // TV-признаки — first_air_date/number_of_seasons (эвристика kinoriumCardSerialFlag)
    const serial = mediaType === 'tv';
    const card = {
      id: 67766,
      name: serial ? 'Озарк' : 'Аранно', original_name: serial ? 'Ozark' : 'Arranco',
      first_air_date: serial ? '2017-07-21' : null,
      number_of_seasons: serial ? 3 : null,
      release_date: serial ? null : '2017-07-21'
    };
    const fullCbs = st.Lampa.Listener._follows.filter((f) => f.name === 'full').map((f) => f.cb);
    assert.ok(fullCbs.length >= 1, 'Listener.follow("full") зарегистрирован');
    fullCbs.forEach((cb) => cb({ type: 'complite', data: { movie: card }, body: makeEl('div') }));

    // complite сам резолвит kid (search) — даём очереди его отправиться и РАЗРЯЖАЕМ ПОЛОЖИТЕЛЬНЫМ
    // матчем: кэш kinorium_id_map позитивный → onSelect('kinorium_fav') НЕ шлёт повторный search,
    // а сразу POST favorite (иначе: негатив items:[] → повторный search в onSelect — гонка).
    // ВАЖНО: ждём ЗАПИСИ id_map (микрозадачи .then после settle) — onSelect читает кэш
    // СИНХРОННО, до прогона микротасок разряда.
    await waitFor(() => st.pending.some((p) => /\/kinorium\/search\?str=/.test(p.opt.url)));
    st.settle((u) => /\/kinorium\/search\?str=/.test(u), {
      ok: true,
      items: [{ id: RESOLVE_KID, name: card.name, name_orig: card.original_name, year: 2017, is_serial: serial }]
    });
    assert.ok(await waitFor(() => !!st.Lampa.Storage._d['kinorium_id_map']),
      'kid закэширован (kinorium_id_map) до открытия меню');
    // loadAndRender (резолв kid в complite) ставит GET movie/<kid> в очередь — разряжаем:
    // очередь request() ПОСЛЕДОВАТЕЛЬНА, иначе POST favorite встанет за movie и не уйдёт
    st.settleAll({ ok: true });

    // штатное меню «Избранное» (детект isKinoriumFavMenu — по title_book/title_like)
    const opts = {
      items: [{ title: 'title_book', where: 'book' }, { title: 'title_like', where: 'like' }],
      onSelect: function () { st.trace.push('ORIG-SELECT'); }
    };
    st.Lampa.Select.show(opts);
    return { opts: opts, card: card };
  };

  return { st: st, openMenu: openMenu };
}

test('FR-26/FR-27: секция Kinorium в меню «Избранное» — 6 пунктов; заголовок favorite ПО ТИПУ КАРТОЧКИ', async () => {
  // TV-карточка → «В любимые сериалы»
  const tv = await setupFavMenuSt();
  let m = await tv.openMenu('tv');
  assert.strictEqual(m.opts.items.length, 8, '6 пунктов Kinorium + 2 штатных');
  assert.strictEqual(m.opts.items[0].title, 'Kinorium');
  assert.strictEqual(m.opts.items[0].separator, true, 'заголовок секции — separator');
  assert.deepStrictEqual(Array.from(m.opts.items.slice(1, 6).map((it) => it.where)),
    ['kinorium_now', 'kinorium_future', 'kinorium_never', 'kinorium_delete', 'kinorium_fav'],
    'порядок пунктов FR-26 (favorite — ПОСЛЕ delete)');
  assert.strictEqual(m.opts.items[6].title, 'title_book', 'штатные пункты сохранены после секции');
  assert.strictEqual(m.opts.items[5].title, 'В любимые сериалы', 'TV-карточка → «В любимые сериалы» (FR-27)');
  assert.strictEqual(m.opts.items[5].where, 'kinorium_fav');

  // Movie-карточка → «В любимые фильмы»
  const mv = await setupFavMenuSt();
  m = await mv.openMenu('movie');
  assert.strictEqual(m.opts.items[5].title, 'В любимые фильмы', 'movie-карточка → «В любимые фильмы»');
  assert.strictEqual(m.opts.items[5].where, 'kinorium_fav');

  // Штатные пункты уходят оригинальному onSelect (наши where не задевает)
  const origCalls = [];
  const st2 = loadPlugin();
  st2.Lampa.Storage.set('kinorium_auth', '%7B%22email%22%3A%22test%40example.com%22%2C%22fp%22%3A%22test-fixture%22%7D');
  st2.Lampa.Select.show({
    items: [{ title: 'title_book', where: 'book' }],
    onSelect: function (it) { origCalls.push(it && it.where); }
  });
  // меню без нашей секции не интерактилось — вызываем обёртку напрямую через Select._last? нет:
  // проверим на уже открытом меню tv-стенда: штатный пункт → ORIG-SELECT
  const tv2 = await setupFavMenuSt();
  const mm = await tv2.openMenu('movie');
  mm.opts.onSelect({ where: 'book' });
  assert.ok(tv2.st.trace.indexOf('ORIG-SELECT') >= 0, 'штатный пункт → оригинальный onSelect');
  assert.deepStrictEqual(st2.rejections, []);
  assert.deepStrictEqual(tv2.st.rejections, []);
});

test('FR-26: onSelect kinorium_fav (movie) → POST favorite {movie_id, is_serial:false, add:true} → Noty «добавлено в любимые фильмы»', async () => {
  const { st, openMenu } = await setupFavMenuSt();
  const m = await openMenu('movie');

  // FR-30: seed количеств favorites — после успешного favorite мета ОБЯЗАНА инвалидироваться
  st.Lampa.Storage.set('kinorium_lists_meta', {
    favorites: { total: 12, ts: Date.now() },
    favorites_serial: { total: 5, ts: Date.now() }
  });

  m.opts.onSelect({ where: 'kinorium_fav' });

  // резолв kid уже закэширован стендом (openMenu) → onSelect шлёт favorite НЕМЕДЛЕННО
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/favorite/.test(p.opt.url))),
    'ушёл POST /kinorium/favorite (без повторного search — kid из кэша id_map)');
  assert.strictEqual(st.ajax.filter((o) => /\/kinorium\/search/.test(o.url)).length, 1,
    'search был РОВНО ОДИН (резолв complite; onSelect взял kid из кэша)');
  const favReq = st.pending.find((p) => /\/kinorium\/favorite/.test(p.opt.url));
  assert.strictEqual(favReq.opt.type, 'POST');
  const body = JSON.parse(favReq.opt.data);
  assert.deepStrictEqual(body, { movie_id: RESOLVE_KID, is_serial: false, add: true },
    'тело favorite: kid из кэша + is_serial:false (movie) + add:true');

  st.settle((u) => /\/kinorium\/favorite/.test(u), { ok: true, already: false });
  assert.ok(await waitFor(() => st.noty.length >= 1), 'Noty показан');
  assert.strictEqual(st.noty[st.noty.length - 1], 'Kinorium: добавлено в любимые фильмы');
  // FR-30: мета тех же списков инвалидирована: ts=0, total сохранён (плитка сразу покажет
  // старое число, при следующем открытии — фоновое обновление)
  const meta = st.Lampa.Storage._d['kinorium_lists_meta'] || {};
  assert.strictEqual(meta.favorites.ts, 0, 'мета favorites инвалидирована (ts=0)');
  assert.strictEqual(meta.favorites.total, 12, 'total favorites сохранён');
  assert.strictEqual(meta.favorites_serial.ts, 0, 'мета favorites_serial инвалидирована (ts=0)');
  assert.strictEqual(meta.favorites_serial.total, 5, 'total favorites_serial сохранён');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-26/FR-27: onSelect kinorium_fav (tv) → is_serial:true → Noty «…в любимые сериалы»; already:true → «уже в любимых»', async () => {
  const { st, openMenu } = await setupFavMenuSt();
  const m = await openMenu('tv');

  m.opts.onSelect({ where: 'kinorium_fav' });

  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/favorite/.test(p.opt.url))),
    'ушёл POST /kinorium/favorite');
  const body = JSON.parse(st.pending.find((p) => /\/kinorium\/favorite/.test(p.opt.url)).opt.data);
  assert.deepStrictEqual(body, { movie_id: RESOLVE_KID, is_serial: true, add: true },
    'TV: is_serial:true (коллекция s_favorites на сервере)');

  st.settle((u) => /\/kinorium\/favorite/.test(u), { ok: true, already: false });
  assert.ok(await waitFor(() => st.noty.length >= 1), 'Noty показан');
  assert.strictEqual(st.noty[st.noty.length - 1], 'Kinorium: добавлено в любимые сериалы');

  // повторное добавление: already:true → «уже вленных»… «уже в любимых»
  const notyBefore = st.noty.length;
  m.opts.onSelect({ where: 'kinorium_fav' });
  // резолв уже закэширован (kinorium_id_map) — search НЕ повторяется; сразу favorite
  // (первый favorite уже разряжен → в pending новый: >= 1)
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/favorite/.test(p.opt.url))),
    'второй POST favorite ушёл (резолв из кэша, без repeat search)');
  assert.strictEqual(st.ajax.filter((o) => /\/kinorium\/search/.test(o.url)).length, 1,
    'search по-прежнему РОВНО ОДИН (kid из кэша id_map)');
  st.settle((u) => /\/kinorium\/favorite/.test(u), { ok: true, already: true });
  assert.ok(await waitFor(() => st.noty.length > notyBefore), 'второй Noty показан');
  assert.strictEqual(st.noty[st.noty.length - 1], 'Kinorium: уже в любимых');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-26: ошибка favorite (auth_expired) → handleErr: чистка cookie + Noty сессии (1 раз)', async () => {
  const { st, openMenu } = await setupFavMenuSt();
  const m = await openMenu('movie');

  m.opts.onSelect({ where: 'kinorium_fav' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/favorite/.test(p.opt.url))),
    'ушёл POST /kinorium/favorite');

  // ОШИБОЧНЫЙ ответ прокси — fail-путь jQuery.ajax (xhr.responseText — тело ошибки §1.2):
  // request() маппит err.code из error.code → handleErr(auth_expired) → notifyAuthExpired
  const batch = [];
  for (let i = st.pending.length - 1; i >= 0; i--) {
    if (/\/kinorium\/favorite/.test(st.pending[i].opt.url)) batch.push(st.pending.splice(i, 1)[0]);
  }
  batch.forEach((p) => p.d._fail.forEach((cb) => cb(
    { status: 503, responseText: JSON.stringify({ ok: false, error: { code: 'auth_expired', message: 'сессия истекла' } }) },
    'error')));

  assert.ok(await waitFor(() => st.noty.length >= 1), 'Noty сессии показан');
  assert.ok(/сессия истекла/.test(st.noty[st.noty.length - 1]), 'текст — про истечение сессии');
  assert.ok(!st.Lampa.Storage._d['kinorium_auth'], 'cookie устройства очищена');
  assert.ok(!st.Lampa.Storage._d['kinorium_auth_fp'], 'fingerprint очищен');
  assert.deepStrictEqual(st.rejections, [], 'без необработанных rejection');
});

test('FR-27: экран favorites_serial — запрос lists/favorites_serial без годов/order/type; панель НЕ ставится', async () => {
  const st = loadPlugin();
  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'favorites_serial', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});
  assert.ok(await waitFor(() => st.pending.some((p) => /health|\/kinorium\/lists\//.test(p.opt.url))), 'запрос ушёл');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'lists-запрос ушёл');
  const listReq = st.pending.find((p) => /\/kinorium\/lists\//.test(p.opt.url));
  assert.strictEqual(listReq.opt.url, '/kinorium/lists/favorites_serial?page=1&perpage=50',
    'favorites_serial: page/perpage, БЕЗ years/order/type (myCollection — как favorites)');

  st.settle((u) => /\/kinorium\/lists\//.test(u),
    { ok: true, list: 'favorites_serial', total: 0, page: 1, perpage: 50, items: [] });
  assert.ok(await waitFor(() => st.trace.indexOf('empty') >= 0), 'пустая коллекция → штатное empty (NFR-8)');

  // start(): панель/FAB — ТОЛЬКО future (FR-22/FR-25): на favorites_serial ничего не ставится
  comp.start();
  assert.strictEqual(st.docKeys.length, 0, 'keydown-слушатели панели НЕ установлены');
  assert.strictEqual(st.docClicks.length, 0, 'click-слушатель тап-вне НЕ установлен');
  comp.destroy();
  assert.deepStrictEqual(st.rejections, []);
});

/* ================= FR-28/D21: клиентский кэш страниц списков (kinorium_list_cache) ================= */

test('FR-28: hit кэша — второе открытие тех же параметров → БЕЗ запроса, карточки из кэша', async () => {
  const st = loadPlugin();
  await openListPage(st);   // done page=1 → запрос + запись в кэш
  const listsReqs = () => st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url)).length;
  assert.strictEqual(listsReqs(), 1, 'первое открытие — с запросом');
  assert.ok(st.Lampa.Storage._d['kinorium_list_cache'], 'kinorium_list_cache записан');

  // второе открытие: НОВЫЙ экземпляр компонента, те же параметры → HIT (без нового запроса)
  st.cards.length = 0;
  const traceMark = st.trace.length;
  const comp2 = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  comp2.activity = { loader() {}, toggle() {} };
  comp2.create({});
  assert.ok(await waitFor(() => st.trace.slice(traceMark).some((t) => t.indexOf('build:') === 0)),
    'build отработал ИЗ КЭША (синхронно в create)');
  await tick();
  assert.strictEqual(listsReqs(), 1, 'нового lists-запроса НЕТ — cache hit (TTL 10 мин)');
  assert.ok(st.cards.length >= 1, 'карточки отрендерены из кэша');
  // полей кэшированных элементов хватает экрану: img (poster_url) + бейдж (rating/is_serial)
  const img0 = st.cards[0].render(true).querySelector('.card__img');
  assert.ok(img0, 'карточка с img отрендерена');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-28: установка статуса → evict future+done; следующее открытие future — С запросом', async () => {
  const { st, openMenu } = await setupFavMenuSt();
  const futPayload = {
    ok: true, list: 'future', total: 2, page: 1, perpage: 50,
    items: [
      { movie_id: 11, name: 'Фильм А', poster_url: null, status: 'future', rating: null, year: 2020, is_serial: false, is_episode: false },
      { movie_id: 12, name: 'Фильм Б', poster_url: null, status: 'future', rating: null, year: 2021, is_serial: false, is_episode: false }
    ]
  };
  await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 }, futPayload);
  const listsReqs = () => st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url)).length;
  assert.strictEqual(listsReqs(), 1, 'первое открытие future — с запросом (кэш записан)');

  // статус «Смотрю» → POST status → успех → evictByLists(['future','done'])
  const m = await openMenu('movie');
  m.opts.onSelect({ where: 'kinorium_now' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/status/.test(p.opt.url))),
    'POST status ушёл (kid из кэша стенда)');
  st.settle((u) => /\/kinorium\/status/.test(u), { ok: true, log_id: 1, upstream_result: {} });
  assert.ok(await waitFor(() => st.noty.length >= 1), 'Noty статуса показан');

  // второе открытие future — кэш инвалидирован → запрос СНОВА
  st.cards.length = 0;
  const comp2 = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'future', page: 1 });
  comp2.activity = { loader() {}, toggle() {} };
  comp2.create({});
  assert.ok(await waitFor(() => listsReqs() >= 2),
    'запрос снова — кэш future инвалидирован установкой статуса');
  st.settle((u) => /\/kinorium\/lists\//.test(u), futPayload);
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-28: успех favorite → evict favorites; следующее открытие favorites — С запросом', async () => {
  const { st, openMenu } = await setupFavMenuSt();
  const favPayload = {
    ok: true, list: 'favorites', total: 1, page: 1, perpage: 50,
    items: [
      { movie_id: 31, name: 'Фильм Ф', poster_url: null, status: '', rating: null, year: 2019, is_serial: false, is_episode: false }
    ]
  };
  await openListPage(st, { component: 'kinorium_list', list: 'favorites', page: 1 }, favPayload);
  const listsReqs = () => st.ajax.filter((o) => /\/kinorium\/lists\/favorites/.test(o.url)).length;
  assert.strictEqual(listsReqs(), 1, 'первое открытие favorites — с запросом (кэш записан)');

  const m = await openMenu('movie');
  m.opts.onSelect({ where: 'kinorium_fav' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/favorite/.test(p.opt.url))),
    'POST favorite ушёл');
  st.settle((u) => /\/kinorium\/favorite/.test(u), { ok: true, already: false });
  assert.ok(await waitFor(() => st.noty.length >= 1), 'Noty favorite показан');

  // второе открытие favorites — кэш инвалидирован успехом favorite → запрос СНОВА
  st.cards.length = 0;
  const comp2 = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'favorites', page: 1 });
  comp2.activity = { loader() {}, toggle() {} };
  comp2.create({});
  assert.ok(await waitFor(() => listsReqs() >= 2),
    'запрос снова — кэш favorites инвалидирован успехом favorite');
  st.settle((u) => /\/kinorium\/lists\//.test(u), favPayload);
  assert.deepStrictEqual(st.rejections, []);
});

/* ================= FR-32: stale-while-revalidate содержимого списков (kinorium_list_cache) ================= */

/**
 * Запрос пользователя 28.12.2026: «кеширование всех списков» — список открывается ИЗ
 * КЭША СРАЗУ даже когда запись устарела (10 мин..24 ч), запрос уходит в фон; свежая
 * (≤10 мин) — ноль запросов; нет записи / старше 24 ч / после мутации (evict) — как прежде.
 */
function seedListCachePage(st, key, ageMs, total, items) {
  const now = Date.now();
  const parts = key.split(':');
  st.Lampa.Storage.set('kinorium_list_cache', {
    v: 1,
    entries: {
      [key]: {
        ts: now - ageMs, used: now - ageMs,
        list: parts[0], page: parseInt(parts[parts.length - 1], 10) || 1,
        total_pages: 1, total: total, items: items
      }
    }
  });
}

const FR32_OLD_ITEMS = [
  { movie_id: 101, name: 'Старый А', year: 2020, is_serial: false, poster_url: null, rating: null, status: 'done' },
  { movie_id: 102, name: 'Старый Б', year: 2021, is_serial: false, poster_url: null, rating: null, status: 'done' }
];

test('FR-32: stale-запись (30 мин) → рендер МГНОВЕННО + ровно 1 фоновый запрос; успех — кэш обновлён, без перерендера', async () => {
  const st = loadPlugin();
  seedListCachePage(st, 'done:---:date:all:1', 30 * 60 * 1000, 2, FR32_OLD_ITEMS);

  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  const traceMark = st.trace.length;
  comp.create({});

  // рендер из кэша — СИНХРОННО (до любого сетевого ответа): без загрузочного состояния
  assert.ok(st.trace.slice(traceMark).some((t) => t.indexOf('build:') === 0), 'build из кэша случился мгновенно');
  assert.ok(st.cards.length >= 2, 'карточки видны ДО ответа сети');

  // health-гейт → разряжаем → фоновый запрос на тот же ключ
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\/done\?/.test(p.opt.url))), 'ушёл bg-запрос');
  assert.strictEqual(st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url)).length, 1, 'РОВНО ОДИН фоновый запрос');
  assert.ok(st.pending.find((p) => /\/kinorium\/lists\//.test(p.opt.url)).opt.url.indexOf('page=1') >= 0,
    'bg-запрос — тот же ключ страницы');

  // повторное открытие при летящем bg — in-flight guard: второго запроса НЕТ
  st.cards.length = 0;
  const comp2 = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  comp2.activity = { loader() {}, toggle() {} };
  comp2.create({});
  await tick(); await tick();
  assert.strictEqual(st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url)).length, 1,
    'in-flight guard — дублирующий bg-запрос НЕ ушёл');

  // при успехе — кэш обновлён (свежий ts/total), НО БЕЗ перерендера под пользователем
  const traceMark2 = st.trace.length;
  st.settle((u) => /\/kinorium\/lists\//.test(u), {
    ok: true, list: 'done', total: 5, page: 1, perpage: 50,
    items: [
      { movie_id: 201, name: 'Новый В', year: 2022, is_serial: false, poster_url: null, rating: null, status: 'done' },
      { movie_id: 202, name: 'Новый Г', year: 2023, is_serial: false, poster_url: null, rating: null, status: 'done' },
      { movie_id: 203, name: 'Новый Д', year: 2024, is_serial: false, poster_url: null, rating: null, status: 'done' },
      { movie_id: 204, name: 'Новый Е', year: 2025, is_serial: false, poster_url: null, rating: null, status: 'done' },
      { movie_id: 205, name: 'Новый Ё', year: 2026, is_serial: false, poster_url: null, rating: null, status: 'done' }
    ]
  });
  await tick(); await tick(); await tick();
  const cache = st.Lampa.Storage._d['kinorium_list_cache'];
  assert.ok(cache && cache.entries['done:---:date:all:1'], 'запись в кэше');
  assert.ok(cache.entries['done:---:date:all:1'].ts > Date.now() - 60 * 1000, 'ts свежий — кэш обновлён');
  assert.strictEqual(cache.entries['done:---:date:all:1'].total, 5, 'total обновлён');
  assert.strictEqual(st.trace.slice(traceMark2).filter((t) => t.indexOf('build:') === 0).length, 0,
    'без перерендера под пользователем — только кэш');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-32: ошибка bg-запроса — тихо: показанный контент остаётся; in-flight guard сброшен', async () => {
  const st = loadPlugin();
  seedListCachePage(st, 'done:---:date:all:1', 30 * 60 * 1000, 2, FR32_OLD_ITEMS);
  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});
  assert.ok(st.cards.length >= 2, 'контент отрендерен из кэша');

  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'ушёл bg-запрос');

  // ошибка bg (timeout) — ТИХО: контент остаётся, empty/Noty НЕТ (NFR-1)
  st.failRequest((u) => /\/kinorium\/lists\//.test(u), 'timeout');
  await tick(); await tick(); await tick();
  assert.ok(st.cards.length >= 2, 'показанный контент ОСТАЛСЯ');
  assert.strictEqual(st.trace.filter((t) => t === 'empty').length, 0, 'empty НЕ вызывался');
  assert.strictEqual(st.noty.length, 0, 'без Noty (тихая деградация)');
  assert.deepStrictEqual(st.rejections, []);

  // guard сброшен по завершении: повторное открытие → НОВЫЙ bg-запрос (контент опять из кэша)
  st.cards.length = 0;
  const comp2 = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  comp2.activity = { loader() {}, toggle() {} };
  comp2.create({});
  assert.ok(st.cards.length >= 2, 'контент снова из кэша мгновенно');
  assert.ok(await waitFor(() => st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url)).length >= 2),
    'bg-запрос ушёл СНОВА — in-flight guard сброшен по ошибке');
  st.settle((u) => /\/kinorium\/lists\//.test(u), {
    ok: true, list: 'done', total: 2, page: 1, perpage: 50, items: FR32_OLD_ITEMS
  });
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-32: fresh-запись (5 мин) → рендер из кэша, НОЛЬ запросов', async () => {
  const st = loadPlugin();
  seedListCachePage(st, 'done:---:date:all:1', 5 * 60 * 1000, 2, FR32_OLD_ITEMS);
  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  const traceMark = st.trace.length;
  comp.create({});
  assert.ok(st.trace.slice(traceMark).some((t) => t.indexOf('build:') === 0), 'build из кэша');
  assert.ok(st.cards.length >= 2, 'карточки отрендерены');

  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  await tick(); await tick(); await tick();
  assert.strictEqual(st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url)).length, 0,
    'НИ ОДНОГО lists-запроса — план fresh');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-32: запись старше 24 ч → план none: загрузка + запрос (как прежде)', async () => {
  const st = loadPlugin();
  seedListCachePage(st, 'done:---:date:all:1', 25 * 60 * 60 * 1000, 2, FR32_OLD_ITEMS);
  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  const traceMark = st.trace.length;
  comp.create({});
  // до ответа сети рендера НЕТ — запись старше 24 ч не доверяем (загрузочное состояние как прежде)
  assert.strictEqual(st.trace.slice(traceMark).filter((t) => t.indexOf('build:') === 0).length, 0,
    'мгновенного рендера нет');

  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\/done\?/.test(p.opt.url))), 'ушёл запрос');
  st.settle((u) => /\/kinorium\/lists\//.test(u), {
    ok: true, list: 'done', total: 2, page: 1, perpage: 50, items: FR32_OLD_ITEMS
  });
  assert.ok(await waitFor(() => st.trace.slice(traceMark).some((t) => t.indexOf('build:') === 0)),
    'build после ответа сети');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-32: пагинация — stale-страница 2 → resolve МГНОВЕННО из кэша + один bg-запрос страницы', async () => {
  const st = loadPlugin();
  seedListCachePage(st, 'done:---:date:all:2', 30 * 60 * 1000, 4, FR32_OLD_ITEMS);
  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 2 });
  comp.activity = { loader() {}, toggle() {} };
  const resolved = [];
  comp.nextPageReuest({ page: 2 },
    function (data) { resolved.push(data); },
    function (err) { resolved.push({ err: err }); });

  // resolve из кэша — СИНХРОННО (nextPageReuest не ждёт сеть: без загрузочного состояния)
  assert.strictEqual(resolved.length, 1, 'resolve случился мгновенно из кэша');
  assert.strictEqual(resolved[0].page, 2);
  assert.strictEqual(resolved[0].results.length, 2, 'карточки stale-страницы');

  // bg-запрос страницы 2 — после health-гейта; успех → кэш страницы обновлён
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\/done\?page=2/.test(p.opt.url))),
    'ушёл bg-запрос страницы 2');
  st.settle((u) => /\/kinorium\/lists\//.test(u), {
    ok: true, list: 'done', total: 4, page: 2, perpage: 50, items: FR32_OLD_ITEMS
  });
  await tick(); await tick();
  const cache = st.Lampa.Storage._d['kinorium_list_cache'];
  assert.ok(cache && cache.entries['done:---:date:all:2'], 'страница 2 в кэше');
  assert.ok(cache.entries['done:---:date:all:2'].ts > Date.now() - 60 * 1000, 'ts свежий');
  assert.deepStrictEqual(st.rejections, []);
});

/* ================= FR-34: сокращённые настройки Кинориума (specs/002-settings-trim) ================= */

/** Имена параметров, зарегистрированных через addParam (в порядке вызовов). */
function settingsParamNames(st) {
  return st.settingsCalls.addParam.map((p) => p.param && p.param.name);
}

test('FR-34: старт БЕЗ авторизации — anon-набор (email/пароль/кнопка входа); title-параметра НЕТ', () => {
  const st = loadPlugin();
  assert.strictEqual(st.settingsCalls.addComponent.length, 1, 'addComponent — ровно один раз');
  const names = settingsParamNames(st);
  // anon-набор: полный набор с блоком входа (порядок = plan.md)
  assert.deepStrictEqual(names, [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger', 'kinorium_reset_cache',
    'kinorium_login_email', 'kinorium_login_password', 'kinorium_login_button',
    'kinorium_login_status', 'kinorium_proxy_base'
  ]);
  // FR-34: title-параметр kinorium_login_title УДАЛЁН из регистраций
  assert.strictEqual(names.indexOf('kinorium_login_title'), -1, 'title-параметр не регистрируется');
  // logout-кнопка в anon-наборе НЕТ (только authed)
  assert.strictEqual(names.indexOf('kinorium_logout_button'), -1, 'anon: нет logout_button');
  // button-слушатель забинжен один раз
  assert.strictEqual(st.settingsButtonListeners.length, 1, 'Params.listener.follow("button") — один раз');
  // значения существующих параметров НЕ изменены (пароль values:{} — W1)
  const byName = {};
  st.settingsCalls.addParam.forEach((p) => { byName[p.param.name] = p; });
  assert.strictEqual(Object.keys(byName.kinorium_login_password.param.values).length, 0,
    'пароль: values:{} (введённое не показывается)');
  assert.strictEqual(byName.kinorium_enabled.param.default, 'true', 'enabled default не изменён');
  assert.strictEqual(byName.kinorium_trigger.param.default, 'start', 'trigger default не изменён');
  // FR-34: имена email/password — короткие; описания-дубли убраны: email/password/
  // кнопки/статус — field БЕЗ description
  assert.strictEqual(byName.kinorium_login_email.field.name, 'Email');
  assert.strictEqual(byName.kinorium_login_password.field.name, 'Пароль');
  ['kinorium_login_email', 'kinorium_login_password', 'kinorium_login_button', 'kinorium_login_status']
    .forEach((n) => assert.strictEqual(byName[n].field.description, undefined,
      'field ' + n + ' без description (дубль удалён, FR-34)'));
  // у функциональных параметров описания СОХРАНЕНЫ
  assert.ok(byName.kinorium_enabled.field.description, 'enabled description сохранён');
  assert.ok(byName.kinorium_proxy_base.field.description, 'proxy_base description сохранён');
});

test('FR-34: authed-набор (ядро) — компактный: НЕТ login_email/password/button, ЕСТЬ logout', () => {
  // контракт варианта из чистого ядра (plugin-стенд стартует без auth → anon;
  // authed-регистрация при старте с cookie проверяется здесь же через ядро):
  const core = require('../kinorium.js');
  const authedNames = core.kinoriumSettingsVariant(true);
  assert.deepStrictEqual(authedNames, [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger', 'kinorium_reset_cache',
    'kinorium_login_status', 'kinorium_logout_button', 'kinorium_proxy_base'
  ]);
  ['kinorium_login_email', 'kinorium_login_password', 'kinorium_login_button', 'kinorium_login_title']
    .forEach((n) => assert.strictEqual(authedNames.indexOf(n), -1, 'authed не содержит ' + n));
  assert.ok(authedNames.indexOf('kinorium_logout_button') >= 0, 'authed variant С logout_button');
});

test('FR-34: logout-кнопка → Storage.remove(auth/fp) + reconfigure (remove* + anon-набор) + Noty', () => {
  const st = loadPlugin();
  // авторизованное состояние устройства
  st.Lampa.Storage.set('kinorium_auth', '%7B%22email%22%3A%22test%40example.com%22%2C%22fp%22%3A%22abc123%22%7D');
  st.Lampa.Storage.set('kinorium_auth_fp', 'abc123def456');
  const btn = st.settingsButtonListeners[0];
  assert.ok(btn, 'button-слушатель забинжен');
  st.settingsCalls.removeComponent.length = 0;
  st.settingsCalls.removeParams.length = 0;
  st.settingsCalls.addParam.length = 0;
  st.storageRemovals.length = 0;
  btn({ name: 'kinorium_logout_button' });

  // Стирание: set('') обнуляет in-memory map + прямой localStorage.removeItem
  // (Lampa.Storage.remove — no-op в ядрах Lampa, live-проверка 29.12.2026)
  assert.ok(st.storageLocalRemovals.indexOf('kinorium_auth') >= 0, 'localStorage.removeItem kinorium_auth');
  assert.ok(st.storageLocalRemovals.indexOf('kinorium_auth_fp') >= 0, 'localStorage.removeItem kinorium_auth_fp');
  assert.ok(!st.Lampa.Storage._d['kinorium_auth'], 'cookie стёрта');
  // reconfigure: remove* вызваны (ядро стенда их имеет), затем anon-набор (auth стёрт → hasLocalAuth false)
  assert.deepStrictEqual(st.settingsCalls.removeComponent, ['kinorium'], 'removeComponent("kinorium"), получено: ' + JSON.stringify(st.settingsCalls.removeComponent));
  assert.deepStrictEqual(st.settingsCalls.removeParams, ['kinorium'], 'removeParams("kinorium")');
  const names = settingsParamNames(st);
  assert.ok(names.indexOf('kinorium_login_email') >= 0, 'после logout — anon-набор (email вернулся)');
  assert.ok(names.indexOf('kinorium_login_password') >= 0, 'после logout — anon-набор (пароль)');
  assert.ok(names.indexOf('kinorium_logout_button') < 0, 'после logout — logout_button убран');
  // Noty «выход выполнен»
  assert.ok(st.noty.indexOf('Kinorium: выход выполнен') >= 0, 'Noty о выходе');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-34: FALLBACK — SettingsApi без remove*: reconfigure регистрирует ПОЛНЫЙ набор (деградация v2.31)', () => {
  const st = loadPlugin();
  // эмулируем old-ядро: SettingsApi без remove*
  delete st.Lampa.SettingsApi.removeComponent;
  delete st.Lampa.SettingsApi.removeParams;
  st.Lampa.Storage.set('kinorium_auth', '%7B%22email%22%3A%22test%40example.com%22%2C%22fp%22%3A%22abc123%22%7D');
  const btn = st.settingsButtonListeners[0];
  st.settingsCalls.addParam.length = 0;
  btn({ name: 'kinorium_logout_button' });
  // remove* НЕ вызывались (их нет) — зарегистрирован полный набор SETTINGS_ALL
  const names = settingsParamNames(st);
  assert.deepStrictEqual(names, [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger', 'kinorium_reset_cache',
    'kinorium_login_email', 'kinorium_login_password', 'kinorium_login_button',
    'kinorium_login_status', 'kinorium_logout_button', 'kinorium_proxy_base'
  ], 'fallback: полный набор v2.31 (без сокращений)');
  assert.ok(st.noty.indexOf('Kinorium: выход выполнен') >= 0, 'Noty о выходе и в fallback');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-34: authed-старт — компактный набор без блока входа, со статусом и «Выйти»', () => {
  const st = loadPlugin({ auth: '%7B%22cookie%22%3A%22test-auth-cookie%22%7D', fp: 'abcd1234' });
  const names = settingsParamNames(st);
  assert.deepStrictEqual(names, [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger', 'kinorium_reset_cache',
    'kinorium_login_status', 'kinorium_logout_button', 'kinorium_proxy_base'
  ]);
  const byName = {};
  st.settingsCalls.addParam.forEach((p) => { byName[p.param.name] = p; });
  assert.strictEqual(byName.kinorium_logout_button.field.name, 'Выйти');
  assert.strictEqual(byName.kinorium_logout_button.field.description, undefined);
});

test('FR-34: успешный вход → remove* + authed-набор (блок входа исчез)', async () => {
  const st = loadPlugin({ storage: { kinorium_login_email: 'u@example.com', kinorium_login_password: 'secret' } });
  st.settingsCalls.addParam.length = 0;
  st.settingsButtonListeners[0]({ name: 'kinorium_login_button' });
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/login/.test(p.opt.url))), 'ушёл POST login');
  st.settle((u) => /\/kinorium\/login/.test(u), { ok: true, auth: '%7B%22cookie%22%3A%22test-auth-cookie%22%7D', fingerprint: 'abcd1234' });
  assert.ok(await waitFor(() => st.settingsCalls.removeComponent.length === 1), 'removeComponent при входе');
  assert.deepStrictEqual(settingsParamNames(st), [
    'kinorium_enabled', 'kinorium_show_rating', 'kinorium_trigger', 'kinorium_reset_cache',
    'kinorium_login_status', 'kinorium_logout_button', 'kinorium_proxy_base'
  ]);
  assert.strictEqual(st.Lampa.Storage.get('kinorium_login_password', 'x'), '', 'пароль стёрт');
  assert.ok(st.noty.indexOf('Kinorium: вход выполнен') >= 0, 'Noty «вход выполнен»');
});

test('FR-34: фолбэк без remove* на старте — полный набор, без исключений (NFR-1)', () => {
  const st = loadPlugin({
    settingsRemove: false,
    auth: '%7B%22cookie%22%3A%22test-auth-cookie%22%7D'
  });
  assert.deepStrictEqual(st.settingsCalls.removeComponent, []);
  assert.deepStrictEqual(st.settingsCalls.removeParams, []);
  const names = settingsParamNames(st);
  ['kinorium_login_email', 'kinorium_login_password', 'kinorium_login_button',
    'kinorium_login_status', 'kinorium_logout_button']
    .forEach((n) => assert.ok(names.indexOf(n) >= 0, 'полный набор содержит ' + n));
  assert.strictEqual(names.length, 10);
});

/* ============================== статическая защита от опечаток ============================== */

/**
 * Код файла БЕЗ комментариев; при blankStrings — ещё и без СОДЕРЖИМОГО строк/шаблонов
 * (иначе CSS-функции вроде rgba(…)/blur(…) внутри стилевых строк дают ложные «вызовы»).
 */
function codeWithoutComments(src, blankStrings) {
  let out = '';
  let i = 0;
  const n = src.length;
  let quote = null;   // ' | " | ` | null
  while (i < n) {
    const c = src[i];
    if (quote) {
      if (c === '\\') { if (!blankStrings) out += src[i + 1] || ''; i += 2; continue; }
      if (c === quote) { quote = null; out += c; i += 1; continue; }
      if (!blankStrings) out += c;
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; out += c; i += 1; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i += 1; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 2; continue; }
    out += c;
    i += 1;
  }
  return out;
}

/** Глобальные/встроенные идентификаторы, которые плагин legitimately вызывает. */
const JS_GLOBALS = new Set([
  'String', 'Number', 'Boolean', 'Array', 'Object', 'JSON', 'Math', 'Date', 'RegExp',
  'Error', 'TypeError', 'Promise', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'encodeURIComponent', 'decodeURIComponent', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'console', 'window', 'document', 'Lampa', '$',
  'jQuery', 'module', 'require', 'Buffer', 'Symbol', 'Map', 'Set', 'Function'
]);
const JS_KEYWORDS = new Set([
  'function', 'if', 'catch', 'for', 'return', 'while', 'switch', 'typeof', 'new',
  'delete', 'void', 'in', 'of', 'do', 'else', 'try', 'throw', 'case', 'break',
  'continue', 'instanceof', 'await', 'yield'
]);

test('статика: КАЖДЫЙ вызываемый идентификатор объявлен в файле или является глобалой', () => {
  // Ловит класс инцидента «empty вместо сетки»: опечатка в идентификаторе браузЕРНОЙ
  // секции (ReferenceError в .then → catch → empty). node --check её не видит,
  // юнит-тесты чистого ядра браузерную секцию не исполняют.
  const code = codeWithoutComments(CODE, true);

  const declared = new Set();
  let m;
  // функции (имя + параметры) и var-объявления
  const fnRx = /function\s*([A-Za-z_$][A-Za-z0-9_$]*)?\s*\(([^)]*)\)/g;
  while ((m = fnRx.exec(code)) !== null) {
    if (m[1]) declared.add(m[1]);
    m[2].split(',').forEach((p) => {
      const name = p.trim().replace(/=.*/, '').trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) declared.add(name);
    });
  }
  const varRx = /var\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  while ((m = varRx.exec(code)) !== null) declared.add(m[1]);

  const called = new Map();
  const callRx = /(^|[^.\w$])([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  while ((m = callRx.exec(code)) !== null) {
    if (!called.has(m[2])) {
      called.set(m[2], code.slice(Math.max(0, m.index - 50), m.index + 30).replace(/\n/g, ' '));
    }
  }

  const suspicious = Array.from(called.keys())
    .filter((n) => !declared.has(n) && !JS_GLOBALS.has(n) && !JS_KEYWORDS.has(n))
    .sort();
  assert.deepStrictEqual(suspicious, [],
    'вызовы без объявления (вероятная опечатка в имени): ' +
    suspicious.map((n) => n + ' <- …' + called.get(n)).join(' ; '));
  assert.ok(called.size >= 50, 'проверка осмысленна: найдено вызовов ' + called.size);
});

test('статика: браузерная секция не вызывает несуществующие хуки ядра', () => {
  // имена, которые ядро 3.4.7 реально определяет у InteractionCategory/Card (app.min.js)
  const requiredCoreHooks = ['nextPageReuest', 'cardRender', 'build', 'empty', 'append', 'render', 'start'];
  for (const hook of requiredCoreHooks) {
    assert.ok(CODE.indexOf("'" + hook + "'") >= 0 || CODE.indexOf(hook) >= 0,
      'в плагине упоминается хук ядра ' + hook);
  }
  // опечатка ядра nextPageReuest воспроизведена; «правильного» nextPageRequest ядро НЕ определяет
  const code = codeWithoutComments(CODE);
  assert.ok(/comp\.nextPageReuest\s*=\s*function/.test(code), 'используется имя ядра nextPageReuest (опечатка 3.4.7)');
  assert.strictEqual(/\.nextPageRequest\s*=/.test(code), false, 'nextPageRequest в ядре НЕТ — не переопределяем');
});

/* ================= FR-19/D13: постеры сетки из TMDB (браузерный путь) ================= */

/**
 * Открывает страницу списка и ждёт build (очередь request() последовательная:
 * health — только при первом открытии, поэтому разряжаем то, что есть).
 */
async function openListPage(st, opts, payload) {
  const traceMark = st.trace.length;
  const comp = new st.components['kinorium_list'](opts || { component: 'kinorium_list', list: 'done', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});
  assert.ok(await waitFor(() => st.pending.some((p) => /health|\/kinorium\/lists\//.test(p.opt.url))), 'запрос ушёл');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'запрос списка ушёл');
  st.settle((u) => /\/kinorium\/lists\//.test(u), payload || PROXY_DONE);
  assert.ok(await waitFor(() => st.trace.slice(traceMark).some((t) => t.indexOf('build:') === 0)), 'build отработал');
  return comp;
}

const TMDB_MOPLAND = {
  id: 9901, media_type: 'tv', title: 'MobLand', original_title: 'MobLand',
  first_air_date: '2025-01-01', poster_path: '/mobland.jpg', popularity: 800
};

test('FR-19: сетка рендерится с CDN, затем подмена TMDB + кэш poster_path; второе открытие — из кэша (без поиска)', async () => {
  const st = loadPlugin();
  let tmdbCalls = 0;
  st.Lampa.Api.sources.tmdb.get = function (method, params, ok) {
    tmdbCalls++;
    st.trace.push('tmdb.get:' + method);
    // асинхронно, как настоящая сеть: состояние «CDN до резолва» наблюдаемо
    setTimeout(() => ok({ results: [TMDB_MOPLAND] }), 0);
  };

  await openListPage(st);

  // требование 1: рендер БЕЗ задержки — до резолва висит poster_url (CDN Кинориума)
  const img0 = () => st.cards[0].render(true).querySelector('.card__img');
  assert.strictEqual(img0().src, PROXY_DONE.items[0].poster_url, 'до резолва — CDN-постер');

  // требование 2: фоновый резолв → подмена src ядровым хелпером (Lampa.Api.img, :63755)
  assert.ok(await waitFor(() => img0().src.indexOf('image.tmdb.org') >= 0), 'после резолва — TMDB-постер');
  assert.strictEqual(img0().src, 'https://image.tmdb.org/t/p/w500/mobland.jpg');
  assert.ok(st.apiImgCalls.indexOf('/mobland.jpg') >= 0, 'хелпер вызван с poster_path кандидата TMDB');

  // data-model §3.2: позитивная запись кэша с poster_path (additive)
  const cached = st.Lampa.Storage._d['kinorium_card_map'] || {};
  assert.ok(cached['10955330'], 'запись кэша есть');
  assert.strictEqual(cached['10955330'].poster_path, '/mobland.jpg');
  assert.strictEqual(cached['10955330'].tmdb_id, 9901);
  assert.strictEqual(cached['10955330'].method, 'tv');

  // второе открытие — из кэша: НОВОГО поиска TMDB нет, постер применён сразу.
  // FR-28: list-кэш сброшен — тест проверяет кэш TMDB-постеров (card_map), а не сетевой промах
  const callsBefore = tmdbCalls;
  st.cards.length = 0;
  st.Lampa.Storage.remove('kinorium_list_cache');
  await openListPage(st);
  assert.ok(await waitFor(() => st.cards.length >= 1 &&
    st.cards[0].render(true).querySelector('.card__img').src.indexOf('image.tmdb.org') >= 0),
  'второе открытие: постер из кэша применён');
  assert.strictEqual(tmdbCalls, callsBefore, 'cache-hit — без поиска TMDB');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-19/NFR-1: ошибка TMDB — тихо: CDN остаётся, warn ≤1 на вызов, негатив при сетевой ошибке НЕ пишется', async () => {
  const st = loadPlugin();
  st.Lampa.Api.sources.tmdb.get = function (method, params, ok, err) {
    st.trace.push('tmdb.get:' + method);
    if (err) err({ code: 'tmdb_error' });
  };

  await openListPage(st);
  assert.ok(await waitFor(() => st.trace.filter((t) => t.indexOf('tmdb.get:') === 0).length >= 2), 'поиски состоялись');
  assert.ok(await waitFor(() => st.warns.length >= 1), 'warn достиг консоли');
  assert.ok(st.warns.length <= 1, 'не более ОДНОГО warn на вызов kinoriumResolvePosters (NFR-1)');
  assert.strictEqual(st.warns[0].indexOf('[kinorium] poster resolve'), 0, 'формат warn: ' + st.warns[0]);
  assert.strictEqual(st.noty.length, 0, 'Noty не спамим (NFR-1)');

  // CDN-постер остаётся; сетевая ошибка → негатив НЕ кэшируем (сервис может быть временно недоступен)
  assert.strictEqual(st.cards[0].render(true).querySelector('.card__img').src, PROXY_DONE.items[0].poster_url);
  await tick(); await tick();
  const cached = st.Lampa.Storage._d['kinorium_card_map'];
  assert.ok(cached === undefined || Object.keys(cached).length === 0, 'при сетевой ошибке кэш не тронут');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-19: ноль кандидатов → негатив 7 дней; второе открытие — skip (без поиска), CDN остаётся', async () => {
  const st = loadPlugin();
  let tmdbCalls = 0;
  st.Lampa.Api.sources.tmdb.get = function (method, params, ok) {
    tmdbCalls++;
    st.trace.push('tmdb.get:' + method);
    ok({ results: [] });
  };

  await openListPage(st);
  // 2 элемента × (поиск name_orig||name + повтор по name — D10) = 4 запроса; затем негативы в кэше
  assert.ok(await waitFor(() => {
    const cached = st.Lampa.Storage._d['kinorium_card_map'] || {};
    return cached['10955330'] && cached['10955330'].neg && cached['1622750'] && cached['1622750'].neg;
  }), 'негатив записан на оба элемента');
  assert.strictEqual(tmdbCalls, 4, 'поиск + повтор по name (D10)');

  const callsAfterFirst = tmdbCalls;
  st.cards.length = 0;
  // FR-28: list-кэш сброшен — тест проверяет негатив TMDB-карт (card_map), а не сетевой промах
  st.Lampa.Storage.remove('kinorium_list_cache');
  await openListPage(st);
  assert.ok(await waitFor(() => st.cards.length >= 1), 'второе открытие отрисовалось');
  await tick(); await tick(); await tick();
  assert.strictEqual(tmdbCalls, callsAfterFirst, 'skip: по негативу поиска нет (NFR-10)');
  assert.strictEqual(st.cards[0].render(true).querySelector('.card__img').src, PROXY_DONE.items[0].poster_url,
    'CDN-постер сохранён');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-19: нет Lampa.Api.img — fallback на Lampa.TMDB.image (t/p/<poster_size|w500>/path)', async () => {
  const st = loadPlugin();
  st.Lampa.Api.img = undefined;   // ядровый хелпер недоступен — плагин должен отфолбэчить
  st.Lampa.Api.sources.tmdb.get = function (method, params, ok) {
    st.trace.push('tmdb.get:' + method);
    ok({ results: [TMDB_MOPLAND] });
  };

  await openListPage(st);
  const img0 = () => st.cards[0].render(true).querySelector('.card__img');
  assert.ok(await waitFor(() => img0().src.indexOf('proxy.example') >= 0), 'fallback-хелпер использован');
  // ДВОЙНОЙ слэш в 't/p/w500//mobland.jpg' — ТОЧНАЯ форма ядра: img$1 (:17710-17716)
  // делает `path + src`, где path='t/p/<size>/' и src=poster_path с ведущим '/'
  // (TMDB отдаёт poster_path со слэшем; image.tmdb.org двойной слэш терпим)
  assert.strictEqual(img0().src, 'https://proxy.example/t/p/w500//mobland.jpg',
    'путь t/p/<size>/…; size = Storage.poster_size, fallback w500');
  assert.deepStrictEqual(st.rejections, []);
});

test('статика: нет опечаток префикса kinorium (регрессия инцидента 28.12.2026)', () => {
  // Инцидент: 'kinium_*'/'kiniumCardObject' вместо 'kinorium_*' — node --check НЕ ловит
  // (валидный идентификатор), а вызовы без объявления — не свойственные чтения.
  // После удаления всех корректных 'kinorium' любая оставшаяся 'kinium' — опечатка.
  const code = codeWithoutComments(CODE, true);
  assert.strictEqual(/kinium/.test(code.replace(/kinorium/g, '')), false,
    'найден битый префикс (пропало «or»)');
});

/* ================= FR-23/D17: head-кнопки УДАЛЕНЫ — единственная точка входа = правое меню ================= */

/**
 * FR-23 (план D17): head-кнопки фильтра/сортировки FR-20/21 УДАЛЕНЫ с экрана списка —
 * единственная точка входа в настройки списка = правое меню (уровни + псевдо-карточка
 * «≡ Меню» в конце сетки).start() экрана future НЕ добавляет ничего в head.
 */
test('FR-23: head-кнопок НЕТ (future и done); настройка списка — только через правое меню', async () => {
  // future: start() не трогает head (единственная точка входа — панель/псевдо-карточка)
  const stF = loadPlugin();
  const compF = new stF.components['kinorium_list']({ component: 'kinorium_list', list: 'future', page: 1 });
  compF.activity = { loader() {}, toggle() {} };
  compF.create({});
  compF.start();
  assert.strictEqual(stF.headActions.length, 0, 'future: head-кнопок НЕТ (FR-23 п.1)');
  assert.strictEqual(stF.Lampa.Select._last, undefined, 'Select при старте не вызывался');
  // pause/destroy — так же молча (снимать нечего; слушатели панели снимаются отдельно)
  compF.pause();
  compF.destroy();
  assert.strictEqual(stF.headActions.length, 0);
  assert.deepStrictEqual(stF.rejections, []);

  // done: head-кнопок тоже нет (регрессия: раньше механизм был generic по списку)
  const stD = loadPlugin();
  const compD = new stD.components['kinorium_list']({ component: 'kinorium_list', list: 'done', page: 1 });
  compD.activity = { loader() {}, toggle() {} };
  compD.create({});
  compD.start();
  assert.strictEqual(stD.headActions.length, 0, 'done: head-кнопок нет');
  assert.deepStrictEqual(stD.rejections, []);
});

test('FR-20/FR-21/FR-24: запрос списка с years+order+type; пагинация сохраняет состояние; свежее открытие — дефолты', async () => {
  const st = loadPlugin();
  // компонент с replace-параметрами (как после Activity.replace)
  const comp = new st.components['kinorium_list']({
    component: 'kinorium_list', list: 'future', page: 1,
    years_min: 2020, years_max: 2029, order: 'year', type: 'movie'
  });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});

  assert.ok(await waitFor(() => st.pending.some((p) => /health|\/kinorium\/lists\//.test(p.opt.url))), 'запрос ушёл');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'запрос списка ушёл');
  const listReq = st.pending.find((p) => /\/kinorium\/lists\//.test(p.opt.url));
  assert.strictEqual(listReq.opt.url,
    '/kinorium/lists/future?page=1&perpage=50&years_min=2020&years_max=2029&order=year&type=movie',
    'years+order+type в URL запроса');

  st.settle((u) => /\/kinorium\/lists\//.test(u), { ok: true, list: 'future', total: 146, page: 1, perpage: 50, items: [] });
  assert.ok(await waitFor(() => st.trace.some((t) => t.indexOf('empty') >= 0)), 'пустая выдача → empty');

  // пагинация: ядро инкрементирует object.page → nextPageReuest с ТЕМ ЖЕ состоянием
  const obj = comp.object;
  obj.page = 2;
  comp.nextPageReuest(obj, function () {}, function () {});
  assert.ok(await waitFor(() => st.pending.some((p) => /page=2/.test(p.opt.url))), 'запрос page=2 ушёл');
  const page2 = st.pending.find((p) => /page=2/.test(p.opt.url));
  assert.strictEqual(page2.opt.url,
    '/kinorium/lists/future?page=2&perpage=50&years_min=2020&years_max=2029&order=year&type=movie',
    'пагинация СОХРАНЯЕТ years+order+type');

  // свежее открытие (keys нет) → дефолты: без years/order в URL
  const st2 = loadPlugin();
  const comp2 = new st2.components['kinorium_list']({ component: 'kinorium_list', list: 'future', page: 1 });
  comp2.activity = { loader() {}, toggle() {} };
  comp2.create({});
  assert.ok(await waitFor(() => st2.pending.some((p) => /health|\/kinorium\/lists\//.test(p.opt.url))), 'запрос ушёл');
  st2.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st2.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'запрос списка ушёл');
  const listReq2 = st2.pending.find((p) => /\/kinorium\/lists\//.test(p.opt.url));
  assert.strictEqual(listReq2.opt.url, '/kinorium/lists/future?page=1&perpage=50&order=date',
    'свежее открытие: order=date, без years (FR-21 п.4: не персистится)');
  assert.deepStrictEqual(st.rejections, []);
  assert.deepStrictEqual(st2.rejections, []);
});

/* ================= FR-22/FR-23/D17: правое ДВУХУРОВНЕВОЕ меню + конец-сетки триггер ================= */

/** Экран future-списка: openListPage + start() (ставит триггер FR-22/23; head-кнопок БОЛЬШЕ НЕТ). */
async function openFutureScreen(st) {
  const comp = await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 });
  comp.start();
  return comp;
}

/** Панель в DOM (документ-стад: body). */
function findDrawer(st) {
  return st.sandbox.document.body.querySelectorAll('.kinorium-drawer')[0] || null;
}

/** Видимые опции панели текущего уровня (заголовки-секции не учитываются). */
/** FR-35: обёртка контента панели (виЦентрирование) — опции/секции живут внутри неё. */
function drawerBody(drawer) {
  const c0 = drawer.children[0];
  return c0 && c0.className.indexOf('kinorium-drawer__inner') >= 0 ? c0 : drawer;
}

function drawerItems(drawer) {
  return drawerBody(drawer).children.filter((c) => c.className.indexOf('kinorium-drawer__item') >= 0);
}

/** Заголовки-секции панели текущего уровня. */
function drawerSections(drawer) {
  return drawerBody(drawer).children.filter((c) => c.className.indexOf('kinorium-drawer__section') >= 0);
}

test('FR-22/23: правый ввод НЕ у края — событие пущено ядру; у края (фокус на последней карточке) — панель', async () => {
  const st = loadPlugin();
  const comp = await openFutureScreen(st);

  // не у края: фокуса нет, горизонтального скролла нет → right пущен ядру (не перехвачен)
  const e1 = st.fireKey('ArrowRight', 39);
  assert.strictEqual(e1.defaultPrevented, false, 'не у края — событие пущено ядру');
  assert.strictEqual(findDrawer(st), null, 'панели нет');
  assert.strictEqual(st.docKeys.length, 1, 'слушает только триггер');

  // фокус на ПОСЛЕДНЕЙ карточке = правый край (условие (a); сетка без горизонтального скролла)
  const cards = comp.render(true).querySelectorAll('.card');
  assert.strictEqual(cards.length, 2, 'две карточки (PROXY_DONE)');
  cards[cards.length - 1].classList.add('focus');

  const e2 = st.fireKey('ArrowRight', 39);
  assert.strictEqual(e2.defaultPrevented, true, 'у края — событие перехвачено');
  assert.strictEqual(e2.stopped, true, 'ядро не должно реагировать (stopPropagation)');
  const drawer = findDrawer(st);
  assert.ok(drawer, 'панель появилась в DOM');
  assert.strictEqual(drawer.parentNode, st.sandbox.document.body, 'панель — в body');
  assert.strictEqual(st.docKeys.length, 2, 'триггер + собственный keydown панели');

  // slide-in: следующим кадром класс --open (CSS transition .25s)
  assert.ok(await waitFor(() => drawer.classList.contains('kinorium-drawer--open')), 'slide-in отыгран');

  // повторный правый ввод при открытой панели — панель НЕ дублируется
  st.fireKey('ArrowRight', 39);
  assert.strictEqual(findDrawer(st), drawer, 'та же панель (ровно одна)');
  assert.strictEqual(st.docKeys.length, 2);
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-23: два уровня — уровень 1 (2 пункта с лейблами), Enter → уровень 2 (Годы+Тип), выбор года → replace+закрытие', async () => {
  const st = loadPlugin();
  const comp = await openFutureScreen(st);
  comp.render(true).querySelectorAll('.card').pop().classList.add('focus');
  st.fireKey('ArrowRight', 39);
  const drawer = findDrawer(st);
  assert.ok(drawer);

  // уровень 1: два пункта с ТЕКУЩИМ состоянием в лейблах; секций НЕТ
  const items = drawerItems(drawer);
  assert.strictEqual(items.length, 2, 'уровень 1: два пункта');
  assert.strictEqual(items[0].textContent, 'Фильтрация: все годы · все');
  assert.strictEqual(items[1].textContent, 'Сортировка: по дате');
  assert.strictEqual(drawerSections(drawer).length, 0, 'уровень 1 — без секций');
  assert.ok(items[0].classList.contains('focus'), 'начальный фокус — на первом пункте');

  // Enter на «Фильтрация» → уровень 2: секции «Годы» (5 — запрос 28.12.2026) + «Тип» (3), ✓ на текущих
  st.fireKey('Enter', 13);
  const sections = drawerSections(drawer);
  const items2 = drawerItems(drawer);
  assert.strictEqual(sections.length, 2, 'уровень 2: две секции');
  assert.strictEqual(sections[0].textContent, 'Годы');
  assert.strictEqual(sections[1].textContent, 'Тип');
  assert.strictEqual(items2.length, 8, '5 годовых + 3 типа (1980-е/1970-е/1960-е/Раньше убраны)');
  assert.strictEqual(items2[0].textContent, '✓ Все годы');
  assert.ok(items2[0].classList.contains('selected'));
  assert.ok(items2[0].classList.contains('focus'), 'начальный фокус — на выбранной опции');
  assert.strictEqual(items2[4].textContent, 'Старше 2000', 'последняя годовая опция — «Старше 2000» (открытая нижняя граница)');
  assert.strictEqual(items2[5].textContent, '✓ Все');
  assert.strictEqual(items2[6].textContent, 'Фильмы');
  assert.strictEqual(items2[7].textContent, 'Сериалы');

  // Up в начале списка — не выходит за границы; Down×2 → «2010-е»
  st.fireKey('ArrowUp', 38);
  assert.ok(items2[0].classList.contains('focus'), 'Up в начале — без выхода за границы');
  st.fireKey('ArrowDown', 40);
  st.fireKey('ArrowDown', 40);
  assert.ok(items2[2].classList.contains('focus'));
  assert.strictEqual(items2[2].textContent, '2010-е');

  // Enter → применить: replace с ВСЕМИ ТРЕМЯ состояниями (years 2010-2019 + order date +
  // type all), клавиши глотаются, панель и её слушатель уничтожены
  const eEnter = st.fireKey('Enter', 13);
  assert.strictEqual(eEnter.defaultPrevented, true, 'клавиша съедена панелью');
  assert.strictEqual(st.replaces.length, 1);
  assert.deepStrictEqual({
    component: st.replaces[0].component, list: st.replaces[0].list, page: st.replaces[0].page,
    years_min: st.replaces[0].years_min, years_max: st.replaces[0].years_max,
    order: st.replaces[0].order, type: st.replaces[0].type, title: st.replaces[0].title
  }, {
    component: 'kinorium_list', list: 'future', page: 1,
    years_min: 2010, years_max: 2019, order: 'date', type: 'all',
    title: 'Буду смотреть · 2010-е'
  });
  assert.strictEqual(findDrawer(st), null, 'панель уничтожена при применении');
  assert.strictEqual(st.docKeys.length, 1, 'слушатель панели снят (триггер остался)');
  assert.deepStrictEqual(st.rejections, []);
});

test('live-баг 7: панель прокручивается за фокусом — секция «Тип» видна (Down×6 → scrollTop > 0)', async () => {
  // live-баг 7 (28.12.2026, «не нашёл фильмы/сериалы в меню фильтрации»): секция «Тип»
  // ниже сгиба (замеры живьём: scrollHeight=1675 vs clientHeight=1260, scrollTop=0 после
  // 10×ArrowDown) — панель НЕ скроллилась за фокусом. ФИКС: scroll-to-focus в setIdx.
  // (Меню годов урезано до 5 опций запросом 28.12.2026 — регресс прокрутки остаётся:
  // геометрия-стад ниже по-прежнему выводит «Тип» за сгиб.)
  const st = loadPlugin();
  const comp = await openFutureScreen(st);
  comp.render(true).querySelectorAll('.card').pop().classList.add('focus');
  st.fireKey('ArrowRight', 39);
  const drawer = findDrawer(st);
  assert.ok(drawer, 'панель открыта (уровень 1)');

  // Enter на «Фильтрация» → уровень 2: «Годы» (5) + «Тип» (3) — контент ВЫШЕ панели
  st.fireKey('Enter', 13);
  assert.strictEqual(drawerSections(drawer).length, 2, 'уровень 2: секции Годы + Тип');
  const items = drawerItems(drawer);
  assert.strictEqual(items.length, 8, '5 годовых + 3 типа');

  // геометрия-стад (окно 500px; шаг 100px, высота элемента 50): «Тип» (top 700–900) — ниже сгиба
  drawer.clientHeight = 500;
  drawer.scrollTop = 0;
  drawerBody(drawer).children.forEach((c, i) => { c.offsetTop = i * 100; c.offsetHeight = 50; });

  // начальный фокус idx 0 («✓ Все годы», top=100 — в окне [0, 500]) → НЕ скроллим
  // (ArrowUp на начале списка idx не сдвигает — но setIdx зовётся и прокрутку НЕ делает)
  st.fireKey('ArrowUp', 38);
  assert.strictEqual(drawer.scrollTop, 0, 'фокус уже виден — scrollTop остаётся 0');

  // Down×6 → фокус на «Фильмы» (idx 6 секции «Тип», top=800 — за сгибом)
  for (let i = 0; i < 6; i++) st.fireKey('ArrowDown', 40);
  const focused = items.find((c) => c.classList.contains('focus'));
  assert.ok(focused, 'фокус есть');
  assert.strictEqual(focused.textContent, 'Фильмы', 'Down×6 — фокус на «Фильмы»');
  assert.ok(drawer.scrollTop > 0, 'панель ПРОКРУТИЛАСЬ за фокусом (scrollTop=' + drawer.scrollTop + ')');
  assert.ok(focused.offsetTop >= drawer.scrollTop &&
            focused.offsetTop + focused.offsetHeight <= drawer.scrollTop + drawer.clientHeight,
    'фокусируемый элемент в видимом окне панели [scrollTop, scrollTop+clientHeight]');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-23: «Сортировка» — уровень 2 с тремя опциями; выбор → replace сохраняет years+type', async () => {
  const st = loadPlugin();
  // состояние из replace-параметров (как после применения фильтра): 2020-е + Фильмы
  const comp = await openListPage(st, {
    component: 'kinorium_list', list: 'future', page: 1,
    years_min: 2020, years_max: 2029, order: 'date', type: 'movie'
  });
  comp.start();
  comp.render(true).querySelectorAll('.card').pop().classList.add('focus');
  st.fireKey('ArrowRight', 39);

  // уровень 1 — лейблы с ТЕКУЩИМ состоянием
  const items = drawerItems(findDrawer(st));
  assert.strictEqual(items[0].textContent, 'Фильтрация: 2020-е · Фильмы');
  assert.strictEqual(items[1].textContent, 'Сортировка: по дате');

  // Down → «Сортировка» → Enter → уровень 2: одна секция, три опции, ✓ на «По дате»
  st.fireKey('ArrowDown', 40);
  assert.ok(items[1].classList.contains('focus'));
  st.fireKey('Enter', 13);
  const drawer = findDrawer(st);
  const sections = drawerSections(drawer);
  const items2 = drawerItems(drawer);
  assert.strictEqual(sections.length, 1);
  assert.strictEqual(sections[0].textContent, 'Сортировка');
  assert.strictEqual(items2.length, 3);
  assert.strictEqual(items2[0].textContent, '✓ По дате (дата статуса)');
  assert.ok(items2[0].classList.contains('focus'), 'начальный фокус — на выбранной');

  // Down → «По году: новые первыми» → Enter → replace СОХРАНЯЕТ years+type (FR-21 п.2)
  st.fireKey('ArrowDown', 40);
  assert.strictEqual(items2[1].textContent, 'По году: новые первыми');
  st.fireKey('Enter', 13);
  assert.strictEqual(st.replaces.length, 1);
  assert.deepStrictEqual({
    years_min: st.replaces[0].years_min, years_max: st.replaces[0].years_max,
    order: st.replaces[0].order, type: st.replaces[0].type, title: st.replaces[0].title
  }, {
    years_min: 2020, years_max: 2029, order: 'year', type: 'movie',
    title: 'Буду смотреть · 2020-е · Фильмы · год ↓'   // live-баг 2: метка типа в title
  });
  assert.strictEqual(findDrawer(st), null);
  assert.deepStrictEqual(st.rejections, []);
});

test('запрос 28.12.2026: применение «Старше 2000» → replace years_min=null + years_max=1999 + title-метка', async () => {
  // «1990-е» скрывала более старые → последняя опция открытая: «Старше 2000» (min=null, max=1999)
  const st = loadPlugin();
  const comp = await openFutureScreen(st);
  comp.render(true).querySelectorAll('.card').pop().classList.add('focus');
  st.fireKey('ArrowRight', 39);
  st.fireKey('Enter', 13);                        // уровень 1 → «Фильтрация» (фокус на «Все годы»)
  const items = drawerItems(findDrawer(st));
  assert.strictEqual(items[4].textContent, 'Старше 2000', 'пятая годовая опция — «Старше 2000»');

  // Down×4 → «Старше 2000» → Enter → применить
  for (let i = 0; i < 4; i++) st.fireKey('ArrowDown', 40);
  assert.ok(items[4].classList.contains('focus'), 'фокус на «Старше 2000»');
  st.fireKey('Enter', 13);

  assert.strictEqual(st.replaces.length, 1);
  assert.deepStrictEqual({
    years_min: st.replaces[0].years_min, years_max: st.replaces[0].years_max,
    order: st.replaces[0].order, type: st.replaces[0].type, title: st.replaces[0].title
  }, {
    years_min: null, years_max: 1999, order: 'date', type: 'all',
    title: 'Буду смотреть · Старше 2000'   // метка открытой границы в заголовке (kinoriumListTitle)
  });
  assert.strictEqual(findDrawer(st), null, 'панель закрыта после применения');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-23: «Тип» — Сериалы → replace(type=serial, годы сброшены явным null)', async () => {
  const st = loadPlugin();
  const comp = await openFutureScreen(st);
  comp.render(true).querySelectorAll('.card').pop().classList.add('focus');
  st.fireKey('ArrowRight', 39);
  st.fireKey('Enter', 13);                       // уровень 1 → «Фильтрация» (фокус на «Все годы»)
  const items = drawerItems(findDrawer(st));
  // Down×7 → «Сериалы» (секция «Тип»: idx 5=Все, 6=Фильмы, 7=Сериалы — годы урезаны до 5)
  for (let i = 0; i < 7; i++) st.fireKey('ArrowDown', 40);
  assert.strictEqual(items[7].textContent, 'Сериалы');
  assert.ok(items[7].classList.contains('focus'));
  st.fireKey('Enter', 13);

  assert.strictEqual(st.replaces.length, 1);
  assert.deepStrictEqual({
    years_min: st.replaces[0].years_min, years_max: st.replaces[0].years_max,
    order: st.replaces[0].order, type: st.replaces[0].type, title: st.replaces[0].title
  }, {
    years_min: null, years_max: null, order: 'date', type: 'serial',
    title: 'Буду смотреть · Сериалы'   // live-баг 2: метка типа ТЕПЕРЬ в заголовке
  });
  assert.strictEqual(findDrawer(st), null);
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-23: Back — уровень 2→1 (фокус на исходный пункт); Esc на уровне 1 — закрытие+возврат фокуса; repeat не переоткрывает', async () => {
  const st = loadPlugin();
  const comp = await openFutureScreen(st);
  const cards = comp.render(true).querySelectorAll('.card');
  const last = cards[cards.length - 1];
  last.classList.add('focus');
  st.fireKey('ArrowRight', 39);
  assert.ok(findDrawer(st), 'панель открыта');
  assert.strictEqual(st.navFocused.length, 0, 'при открытии фокус не трогаем');
  const items0 = drawerItems(findDrawer(st));
  assert.strictEqual(items0.length, 2, 'уровень 1: два пункта');

  // Down → «Сортировка» → Enter → уровень 2 (3 опции); Down (уходим с ✓-опции);
  // Back (Esc) → уровень 1, фокус ВОЗВРАЩАЕТСЯ на исходный пункт («Сортировка», idx 1 —
  // запоминание lastLevel1Idx; не 0 — иначе мутация «idx=0 всегда» прошла бы незамеченной)
  st.fireKey('ArrowDown', 40);
  assert.ok(items0[1].classList.contains('focus'), 'Down → «Сортировка»');
  st.fireKey('Enter', 13);
  assert.strictEqual(drawerItems(findDrawer(st)).length, 3, 'уровень 2 «Сортировка»');
  st.fireKey('ArrowDown', 40);
  st.fireKey('Escape', 27);
  assert.ok(findDrawer(st), 'Esc на уровне 2 — возврат на уровень 1 (НЕ закрытие)');
  const items = drawerItems(findDrawer(st));
  assert.strictEqual(items.length, 2);
  assert.ok(items[1].classList.contains('focus'), 'фокус — на исходный пункт («Сортировка»)');
  assert.ok(!items[0].classList.contains('focus'), 'фокус НЕ на первом пункте (запоминание работает)');
  assert.strictEqual(st.replaces.length, 0, 'без изменений');
  assert.strictEqual(st.navFocused.length, 0, 'фокус сетке ещё не возвращён');

  // Esc на уровне 1 → закрыть + вернуть фокус прежней карточке (Navigator.focused, канон :64562)
  st.fireKey('Escape', 27);
  assert.strictEqual(findDrawer(st), null, 'Esc на уровне 1 — закрыто');
  assert.strictEqual(st.replaces.length, 0, 'без изменений');
  assert.strictEqual(st.navFocused.length, 1, 'фокус возвращён сетке');
  assert.strictEqual(st.navFocused[0], last, 'фокус — на ту же карточку');
  assert.strictEqual(st.docKeys.length, 1, 'слушатель панели снят');

  // автоповтор (удержанная клавиша) — НЕ переоткрывает (фокус восстановлен на последней)
  st.fireKey('ArrowRight', 39, { repeat: true });
  assert.strictEqual(findDrawer(st), null, 'repeat проигнорирован');

  // Влево (37) = Back: уровень 2 → уровень 1 → закрытие
  st.fireKey('ArrowRight', 39);
  assert.ok(findDrawer(st), 'переоткрыто обычным нажатием');
  st.fireKey('Enter', 13);                        // уровень 2
  st.fireKey('ArrowLeft', 37);
  assert.ok(findDrawer(st), 'Left на уровне 2 — уровень 1');
  st.fireKey('ArrowLeft', 37);
  assert.strictEqual(findDrawer(st), null, 'Left на уровне 1 — закрыто');
  assert.strictEqual(st.replaces.length, 0);

  // Коды FR-23: 22 (Android DPAD_RIGHT) открывает; 5 (Samsung Orsay right) внутри панели
  // НЕ закрывает (фикс бага FR-22: 5 был в back-списке); 4 (Samsung left/back) закрывает
  st.fireKey(null, 22);
  assert.ok(findDrawer(st), 'код 22 (DPAD_RIGHT) — открыл панель');
  st.fireKey(null, 5);
  assert.ok(findDrawer(st), 'код 5 (правый Samsung) внутри панели — НЕ закрыл');
  st.fireKey(null, 4);
  assert.strictEqual(findDrawer(st), null, 'код 4 (левый/Back Samsung) — закрыл');
  assert.deepStrictEqual(st.rejections, []);
});

test('live-баг 6: keyup открытой панели глотается; после применения guard глотает Enter-keyup 1.2с; вне окна — проходит', async () => {
  const st = loadPlugin();
  const comp = await openFutureScreen(st);
  comp.render(true).querySelectorAll('.card').pop().classList.add('focus');
  st.fireKey('ArrowRight', 39);
  assert.ok(findDrawer(st), 'панель открыта');
  // (a) пока панель открыта — ЛЮБОЙ keyup глотается: ядро Lampa обрабатывает Enter на
  //     keyup (init$1u → Controller.enter() → карточка под фокусом), keyup панели в
  //     ядро доходить не должен (live-репродукция: Enter на «Фильтрация» открывал full)
  assert.strictEqual(st.docKeyUp.length, 2, 'keyup-слушатели: панель + плагин-level guard');
  const up1 = st.fireKeyUp(13);
  assert.ok(up1.stopped && up1.defaultPrevented, 'keyup открытой панели: preventDefault+stopPropagation');
  const upSpace = st.fireKeyUp(32);
  assert.ok(upSpace.stopped, 'keyup Space открытой панели — тоже глотается');
  // Enter на «Фильтрация» → уровень 2; keyup того же нажатия снова глотается панелью
  st.fireKey('Enter', 13);
  assert.ok(findDrawer(st), 'панель ещё открыта (уровень 2)');
  const up2 = st.fireKeyUp(13);
  assert.ok(up2.stopped && up2.defaultPrevented, 'keyup уровня 2 — глотается панелью (иначе ядро открыло бы карточку)');
  // Down → «2020-е» → Enter → применить+закрыть; keyup отпускания — плагин-level guard (b)
  st.fireKey('ArrowDown', 40);
  st.fireKey('Enter', 13);
  assert.strictEqual(findDrawer(st), null, 'панель закрыта после применения');
  assert.strictEqual(st.replaces.length, 1, 'применение: один replace');
  assert.strictEqual(st.docKeyUp.length, 1, 'слушатель панели keyup снят; guard остался привязан');
  const up3 = st.fireKeyUp(13);
  assert.ok(up3.stopped && up3.defaultPrevented, 'Enter-keyup в окне guard — съеден (ядро НЕ зовёт Controller.enter())');
  const upTv = st.fireKeyUp(29443);
  assert.ok(upTv.stopped, 'TV Enter-keyup (29443) в окне guard — тоже съеден');
  const up4 = st.fireKeyUp(40);
  assert.ok(!up4.stopped, 'ArrowDown-keyup в окне guard — проходит (ядро на keyup не активит)');
  // вне окна guard — Enter-keyup проходит: нормальная навигация Lampa не сломана
  await new Promise((r) => setTimeout(r, 1300));
  const up5 = st.fireKeyUp(13);
  assert.ok(!up5.stopped && !up5.defaultPrevented, 'вне окна guard Enter-keyup проходит');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-23: конец-сетки — псевдо-карточка «≡ Меню» на последней странице; Enter/клик открывают панель', async () => {
  // фикстура: total=2 → total_pages=1 → page 1 = ПОСЛЕДНЯЯ страница
  const LAST = {
    ok: true, list: 'future', total: 2, page: 1, perpage: 50,
    items: [
      { movie_id: 1, name: 'Фильм один', poster_url: null, status: 'future', rating: null, year: 2020, is_serial: false, is_episode: false },
      { movie_id: 2, name: 'Сериал два', poster_url: null, status: 'future', rating: null, year: 2021, is_serial: true, is_episode: false }
    ]
  };
  const st = loadPlugin();
  const comp = await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 }, LAST);
  comp.start();

  // 2 карточки + псевдо-карточка в КОНЦЕ; своя отрисовка (≡ + «Меню фильтров»)
  const cards = comp.render(true).querySelectorAll('.card');
  assert.strictEqual(cards.length, 3, 'две карточки + псевдо-карточка «Меню»');
  const tile = cards[2];
  assert.ok(tile.classList.contains('kinorium-menu-tile'), 'псевдо-карточка — класс kinorium-menu-tile');
  assert.ok(tile.querySelector('.kinorium-menu-tile__overlay'), 'оверлей-плитка есть');
  assert.strictEqual(tile.querySelector('.kinorium-menu-tile__icon').textContent, '≡');
  assert.strictEqual(tile.querySelector('.kinorium-menu-tile__label').textContent, 'Меню фильтров');

  // НЕ последней странице псевдо-элемента НЕТ (PROXY_DONE: total=1334 → 27 страниц)
  const st2 = loadPlugin();
  const comp2 = await openFutureScreen(st2);
  assert.strictEqual(comp2.render(true).querySelectorAll('.card').length, 2, 'не последняя страница — без псевдо-карточки');

  // done: псевдо-карточки НЕТ даже на последней странице (scope панели FR-22 — только future)
  const st3 = loadPlugin();
  const comp3 = await openListPage(st3, { component: 'kinorium_list', list: 'done', page: 1 }, LAST);
  comp3.start();
  assert.strictEqual(comp3.render(true).querySelectorAll('.card').length, 2, 'done: без псевдо-карточки');
  assert.strictEqual(st3.docKeys.length, 0, 'done: триггер не установлен');

  // Enter на псевдо-карточке (onEnter подменён) → панель (уровень 1)
  const menuCard = st.cards.find((c) => c.data && c.data.kinorium_menu_tile);
  assert.ok(menuCard, 'псевдо-карточка в реестре карточек стаба');
  menuCard.onEnter();
  const drawer = findDrawer(st);
  assert.ok(drawer, 'onEnter открыл панель');
  assert.strictEqual(drawerItems(drawer).length, 2, 'уровень 1');
  st.fireKey('Escape', 27);
  assert.strictEqual(findDrawer(st), null);

  // клик мыши (явный click-bind) → панель
  assert.ok(tile.__on && typeof tile.__on.click === 'function', 'click-bind навешан');
  tile.__on.click();
  assert.ok(findDrawer(st), 'клик открыл панель');
  st.fireKey('Escape', 27);

  // фокус на псевдо-карточке + правый ввод — панель НЕ открывается (Enter уже открывает)
  tile.classList.add('focus');
  const eR = st.fireKey('ArrowRight', 39);
  assert.strictEqual(findDrawer(st), null, 'правый ввод на «Меню» — панель не открыта');
  assert.strictEqual(eR.defaultPrevented, false, 'событие пущено ядру');
  assert.deepStrictEqual(st.rejections, []);
});

test('FR-22/23: триггер только для future; pause/destroy — панель и слушатели не утекают', async () => {
  // done: правый ввод «у края» — панели нет, событие пущено ядру, триггер не установлен
  const stD = loadPlugin();
  const compD = await openListPage(stD, { component: 'kinorium_list', list: 'done', page: 1 });
  compD.start();
  assert.strictEqual(stD.docKeys.length, 0, 'done: триггер не установлен');
  compD.render(true).querySelectorAll('.card').pop().classList.add('focus');
  const eD = stD.fireKey('ArrowRight', 39);
  assert.strictEqual(eD.defaultPrevented, false, 'done: событие пущено ядру');
  assert.strictEqual(findDrawer(stD), null, 'done: панели нет');

  // future: pause → триггер снят; start → снова установлен
  const stF = loadPlugin();
  const compF = await openFutureScreen(stF);
  assert.strictEqual(stF.docKeys.length, 1, 'future: триггер установлен');
  compF.pause();
  assert.strictEqual(stF.docKeys.length, 0, 'pause: триггер снят');
  compF.start();
  assert.strictEqual(stF.docKeys.length, 1, 'start: триггер снова активен');

  // панель открыта + destroy (сценарий Activity.replace) → панель и слушатели уничтожены
  compF.render(true).querySelectorAll('.card').pop().classList.add('focus');
  stF.fireKey('ArrowRight', 39);
  assert.ok(findDrawer(stF), 'панель открыта до destroy');
  compF.destroy();
  assert.strictEqual(findDrawer(stF), null, 'destroy: панель уничтожена');
  assert.strictEqual(stF.docKeys.length, 0, 'destroy: все слушатели сняты');
  assert.deepStrictEqual(stF.rejections, []);
});

/* ================= live-баги клиентские (live-проверка FR-23/24, 28.12.2026) ================= */

test('live-баг 2: Apply «Фильмы» из панели → replace с title «· Фильмы» и type=movie', async () => {
  const st = loadPlugin();
  const comp = await openFutureScreen(st);
  comp.render(true).querySelectorAll('.card').pop().classList.add('focus');
  st.fireKey('ArrowRight', 39);
  st.fireKey('Enter', 13);                        // уровень 1 → «Фильтрация» (фокус на «Все годы»)
  const items = drawerItems(findDrawer(st));
  // Down×6 → «Фильмы» (секция «Тип»: idx 5=Все, 6=Фильмы, 7=Сериалы — годы урезаны до 5)
  for (let i = 0; i < 6; i++) st.fireKey('ArrowDown', 40);
  assert.strictEqual(items[6].textContent, 'Фильмы');
  assert.ok(items[6].classList.contains('focus'));
  st.fireKey('Enter', 13);

  assert.strictEqual(st.replaces.length, 1);
  assert.strictEqual(st.replaces[0].type, 'movie', 'параметр type=movie');
  assert.strictEqual(st.replaces[0].title, 'Буду смотреть · Фильмы',
    'title ПЕРЕСЧИТАН через kinoriumListTitle с меткой типа (баг 2: head оставался «Буду смотреть»)');
  assert.strictEqual(findDrawer(st), null, 'панель закрыта');
  assert.deepStrictEqual(st.rejections, []);
});

test('live-баг 1: type=movie — timeout первого запроса → ОДИН тихий retry (карточки рендерятся, warn один)', async () => {
  const st = loadPlugin();
  const comp = new st.components['kinorium_list']({
    component: 'kinorium_list', list: 'future', page: 1, type: 'movie'
  });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});
  // health-запрос старта плагина — в очереди ПЕРЕД lists (enqueue сериализует):
  // ждём появления → разряжаем → ждём lists (порядок как в openListPage)
  assert.ok(await waitFor(() => st.pending.some((p) => /health|\/kinorium\/lists\//.test(p.opt.url))), 'запрос ушёл');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'lists-запрос ушёл');
  const listReqs = () => st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url));
  assert.strictEqual(listReqs().length, 1, 'первый lists-запрос');
  assert.ok(/type=movie/.test(listReqs()[0].url), 'type=movie в URL');
  assert.strictEqual(listReqs()[0].timeout, 30000, 'scan-режим: таймаут 30 с (не дефолтные 15)');

  // live-сценарий: холодный full-scan ≈ 10–15 с > старого таймаута 15 с → timeout
  st.failRequest((u) => /\/kinorium\/lists\//.test(u));

  // тихий retry: ВТОРОЙ запрос с тем же URL и таймаутом 30 с
  assert.ok(await waitFor(() => listReqs().length >= 2), 'retry-запрос отправлен');
  assert.strictEqual(listReqs()[1].url, listReqs()[0].url, 'retry — тот же URL');
  assert.strictEqual(listReqs()[1].timeout, 30000);

  // retry резолвится (скан-кэш прогрет → быстрый ответ): карточки рендерятся
  st.settle((u) => /\/kinorium\/lists\//.test(u), {
    ok: true, list: 'future', total: 60, page: 1, perpage: 50,
    items: [
      { movie_id: 11, name: 'Фильм А', poster_url: null, status: 'future', rating: null, year: 2020, is_serial: false, is_episode: false },
      { movie_id: 12, name: 'Фильм Б', poster_url: null, status: 'future', rating: null, year: 2021, is_serial: false, is_episode: false }
    ]
  });
  assert.ok(await waitFor(() => st.cards.length >= 2), 'карточки отрендерились после retry');
  assert.strictEqual(st.cards.length, 2, 'total=60 → 2 страницы: псевдо-карточки «Меню» НЕТ (не последняя)');
  const scanWarns = st.warns.filter((w) => w.indexOf('[kinorium] lists type-scan') === 0);
  assert.strictEqual(scanWarns.length, 1, 'warn о retry — РОВНО ОДИН (без Noty/шума)');
  assert.strictEqual(st.noty.length, 0, 'retry без Noty');
  assert.deepStrictEqual(st.rejections, []);
});

test('live-баг 1: type=all — timeout БЕЗ retry (политика как раньше: 15 с, empty, без warn)', async () => {
  const st = loadPlugin();
  const comp = new st.components['kinorium_list']({ component: 'kinorium_list', list: 'future', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});
  // health-гейт старта плагина: ждём появления → разряжаем → ждём lists
  assert.ok(await waitFor(() => st.pending.some((p) => /health|\/kinorium\/lists\//.test(p.opt.url))), 'запрос ушёл');
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url))), 'lists-запрос ушёл');
  const listReqs = () => st.ajax.filter((o) => /\/kinorium\/lists\//.test(o.url));
  assert.strictEqual(listReqs().length, 1);
  assert.strictEqual(listReqs()[0].timeout, 15000, 'type=all (дефолт) — таймаут 15 с как прежде');
  assert.ok(!/type=/.test(listReqs()[0].url), 'параметр type не шлётся при дефолте');

  st.failRequest((u) => /\/kinorium\/lists\//.test(u));

  // БЕЗ retry: onerror → штатное empty-состояние ядра; ни второго запроса, ни scan-warn
  assert.ok(await waitFor(() => st.trace.some((t) => t === 'empty')), 'empty-состояние (тихая деградация)');
  await new Promise((r) => setTimeout(r, 20));   // доп. такт: если бы retry был — запрос уже висел бы в pending
  assert.strictEqual(listReqs().length, 1, 'retry НЕТ (политика type=all не тронута)');
  assert.strictEqual(st.pending.length, 0, 'очередь пуста');
  assert.strictEqual(st.warns.filter((w) => w.indexOf('[kinorium] lists type-scan') === 0).length, 0, 'warn нет');
  assert.strictEqual(st.cards.length, 0, 'карточек нет');
  assert.deepStrictEqual(st.rejections, []);
});

/* ================= FR-25/D18: мобильная поддержка правого меню (FAB, тап-вне, touchend) ================= */

/** Включить touch-детект в sandbox (ВЫЗЫВАТЬ ДО start() — FAB создаётся в start()). */
function enableTouch(st) {
  st.sandbox.ontouchstart = null;   // 'ontouchstart' in window → true
}

function findFab(st) {
  return st.sandbox.document.body.querySelectorAll('.kinorium-fab')[0] || null;
}

/** Фикстура последней страницы (total=2 → total_pages=1) — для псевдо-карточки «Меню». */
const LAST_PAGE = {
  ok: true, list: 'future', total: 2, page: 1, perpage: 50,
  items: [
    { movie_id: 1, name: 'Фильм один', poster_url: null, status: 'future', rating: null, year: 2020, is_serial: false, is_episode: false },
    { movie_id: 2, name: 'Сериал два', poster_url: null, status: 'future', rating: null, year: 2021, is_serial: true, is_episode: false }
  ]
};

test('FR-25 live-фикс: FAB «≡» — создаётся на future на ВСЕХ устройствах (включая non-touch); НЕ при done; pause/destroy снимают', async () => {
  // touch+future: FAB появляется в start(); биндинги click+touchend; pause/destroy снимают
  const st = loadPlugin();
  enableTouch(st);
  const comp = await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 });
  assert.strictEqual(findFab(st), null, 'до start() FAB нет');
  comp.start();
  const fab = findFab(st);
  assert.ok(fab, 'FAB создан (touch+future)');
  assert.strictEqual(fab.textContent, '≡');
  assert.strictEqual(fab.parentNode, st.sandbox.document.body, 'FAB — в body');
  assert.ok(fab.__on && typeof fab.__on.click === 'function', 'click-биндинг');
  assert.ok(typeof fab.__on.touchend === 'function', 'touchend-биндинг');

  comp.pause();
  assert.strictEqual(findFab(st), null, 'pause: FAB снят');
  comp.start();
  assert.ok(findFab(st), 'start: FAB восстановлен');
  comp.destroy();
  assert.strictEqual(findFab(st), null, 'destroy: FAB снят');
  assert.deepStrictEqual(st.rejections, []);

  // non-touch (десктоп/ТВ): FAB СОЗДАЁТСЯ — live-фикс FR-22 («видимая кнопка везде»)
  const stD = loadPlugin();
  const compD = await openListPage(stD, { component: 'kinorium_list', list: 'future', page: 1 });
  compD.start();
  const fabD = findFab(stD);
  assert.ok(fabD, 'non-touch: FAB создан (видимая кнопка на всех устройствах)');
  assert.ok(fabD.__on && typeof fabD.__on['hover:enter'] === 'function', 'hover:enter-биндинг (ТВ/remote)');
  fabD.__on['hover:enter']();
  assert.ok(findDrawer(stD), 'hover:enter по FAB открывает панель');

  // touch+done: FAB НЕ создаётся (scope FR-22/FR-25 — только future)
  const stDone = loadPlugin();
  enableTouch(stDone);
  const compDone = await openListPage(stDone, { component: 'kinorium_list', list: 'done', page: 1 });
  compDone.start();
  assert.strictEqual(findFab(stDone), null, 'done: FAB не создан');
  assert.deepStrictEqual(stDone.rejections, []);
});

const PROXY_FUTURE_12 = {
  ok: true, list: 'future', total: 371, page: 1, perpage: 50,
  items: Array.from({ length: 12 }, (_, i) => ({
    movie_id: 1000 + i, name: 'Фильм ' + i, name_orig: 'Film ' + i,
    poster_url: null, status: 'future', rating: null, year: 2020, is_serial: false, is_episode: false
  }))
};

test('FR-22 live-фикс: правый ввод в КОНЦЕ РЯДА открывает панель (клавиатурная навигация: right тупиков в конце ряда)', async () => {
  const st = loadPlugin();
  const comp = await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 }, PROXY_FUTURE_12);
  comp.start();
  const cards = Array.from(comp.render(true).querySelectorAll('.card'));
  assert.ok(cards.length >= 12, 'карточки отрендерены');
  // геометрия рядов по 6 карточек (offsetTop/offsetLeft — как в браузере)
  cards.forEach((el, i) => {
    el.offsetTop = Math.floor(i / 6) * 100;
    el.offsetLeft = (i % 6) * 120;
  });
  const focus = (el) => {
    cards.forEach((c) => c.classList.remove('focus'));
    el.classList.add('focus');
  };
  // середина ряда — правый ввод НЕ открывает панель
  focus(cards[2]);
  st.fireKey('ArrowRight', 39);
  await tick();
  assert.strictEqual(findDrawer(st), null, 'середина ряда — панель не открывается');
  // конец ряда — правый ввод ОТКРЫВАЕТ («уперся вправо» по восприятию пользователя)
  focus(cards[5]);
  st.fireKey('ArrowRight', 39);
  await tick();
  assert.ok(findDrawer(st), 'конец ряда — панель открывается');
  // конец последнего ряда того же свойства
  focus(cards[11]);
  st.fireKey('ArrowRight', 39);
  await tick();
  assert.ok(findDrawer(st), 'конец второго ряда — панель уже открыта (идемпотентно)');
});

test('FR-25: тап FAB → панель; open идемпотентен; тап вне <350мс — игнор; >350мс — закрытие без применения', async () => {
  const st = loadPlugin();
  enableTouch(st);
  const comp = await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 });
  comp.start();
  const fab = findFab(st);
  assert.ok(fab);

  // тап FAB (click) → панель открыта; listener тап-вне зарегистрирован
  fab.__on.click();
  const drawer = findDrawer(st);
  assert.ok(drawer, 'тап FAB открыл панель');
  assert.strictEqual(st.docKeys.length, 2, 'триггер + keydown панели');
  assert.strictEqual(st.docClicks.length, 1, 'click-слушатель тап-вне зарегистрирован');

  // touchend FAB при открытой панели — ИДЕМПОТЕНТНО (тап синтезирует touchend+click)
  fab.__on.touchend();
  assert.strictEqual(findDrawer(st), drawer, 'open идемпотентен — та же панель, без дублей');
  assert.strictEqual(st.docClicks.length, 1, 'слушатель не задвоен');

  // тап ВНЕ панели сразу после открытия (<350 мс) — ИГНОР (это тап-открывашка)
  const e1 = st.fireClick(makeEl('div'));
  assert.ok(findDrawer(st), 'тап <350мс — панель НЕ закрыта');
  assert.strictEqual(e1.stopped, false, 'событие не съедено');

  // тап ВНЕ панели через >350 мс — ЗАКРЫТИЕ без применения; тап НЕ пробрасывается в сетку
  await new Promise((r) => setTimeout(r, 360));
  const e2 = st.fireClick(makeEl('div'));
  assert.strictEqual(findDrawer(st), null, 'тап >350мс — панель закрыта');
  assert.strictEqual(e2.defaultPrevented, true, 'закрывающий тап не проброшен (preventDefault)');
  assert.strictEqual(e2.stopped, true, 'stopPropagation — сетка не открывает карточку под пальцем');
  assert.strictEqual(st.replaces.length, 0, 'без применения');
  assert.strictEqual(st.docClicks.length, 0, 'click-слушатель снят при закрытии');
  assert.strictEqual(st.docKeys.length, 1, 'остался только триггер');
  assert.deepStrictEqual(st.rejections, []);
});

test('live-баг: тап по опции панели ЧЕРЕЗ CLICK применяет и закрывает; hover:enter-биндинга НЕТ (двойной onPick от ядра)', async () => {
  const st = loadPlugin();
  enableTouch(st);
  const comp = await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 });
  comp.start();
  findFab(st).__on.click();
  const drawer = findDrawer(st);
  assert.ok(drawer, 'панель открыта FAB');
  const items = drawerItems(drawer);
  // ядро синтезирует hover:enter из клика — биндинг hover:enter на опциях дал бы
  // двойной onPick (клик → ур.2, +20мс hover:enter → close+apply без применения)
  assert.ok(items[0].__on && typeof items[0].__on.click === 'function', 'click-биндинг на опции');
  assert.strictEqual(typeof items[0].__on['hover:enter'], 'undefined', 'hover:enter-биндинга на опциях НЕТ');
  // уровень 1 → клик «Фильтрация» → уровень 2
  items[0].__on.click();
  const drawer2 = findDrawer(st);
  assert.ok(drawer2, 'панель открыта (уровень 2)');
  const items2 = drawerItems(drawer2);
  // клик «2020-е» → применить и закрыть
  const y = items2.find((el) => (el.textContent || '').indexOf('2020') >= 0);
  assert.ok(y, 'опция «2020-е» найдена');
  y.__on.click();
  assert.strictEqual(findDrawer(st), null, 'панель закрыта после применения');
  assert.strictEqual(st.replaces.length, 1, 'replace вызван РОВНО ОДИН раз');
  assert.strictEqual(st.replaces[0].years_min, 2020);
  assert.strictEqual(st.replaces[0].years_max, 2029);
  assert.ok(/2020/.test(st.replaces[0].title || ''), 'title содержит метку года');
});

test('live-баг: стрелки экрана выбора НЕ падают при отсутствии Lampa.Navigator (ядро 3.4.7 его не экспортирует)', () => {
  const st = loadPlugin();
  delete st.Lampa.Navigator;   // как в проде: Lampa.Navigator === undefined
  const factory = st.components['kinorium'];
  assert.ok(factory, 'компонент экрана выбора зарегистрирован');
  const comp = new factory({});
  comp.create();
  comp.start();
  const h = st.ctrlHandlers['content'];
  assert.ok(h && typeof h.down === 'function', 'хендлеры Controller зарегистрированы');
  h.down();   // ДО фикса: TypeError reading 'canmove' (краш пользователя 28.12.2026)
  h.up();
  h.left();
  h.right();
  // fallback без Navigator: right — ручной фокус на плитку, край — toggle menu/head
  assert.ok(st.collFocus.length >= 1, 'right — ручной фокус на плитку (collectionFocus)');
  assert.ok(st.ctrlToggles.indexOf('menu') >= 0, 'left на краю — toggle menu');
  assert.ok(st.ctrlToggles.indexOf('head') >= 0, 'up — toggle head');
});

test('FR-25: тап по опции панели НЕ закрывает; touchend на плитке «≡ Меню» — открывает', async () => {
  const st = loadPlugin();
  enableTouch(st);
  const comp = await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 });
  comp.start();
  findFab(st).__on.click();
  const drawer = findDrawer(st);
  const items = drawerItems(drawer);

  // через >350 мс тап по опции («Фильтрация») — панель НЕ закрыта, ничего не применено
  await new Promise((r) => setTimeout(r, 360));
  const eIn = st.fireClick(items[0]);
  assert.ok(findDrawer(st), 'тап по опции — панель не закрыта');
  assert.strictEqual(eIn.stopped, false, 'тап по опции не съеден outside-слушателем (делает pick)');
  assert.strictEqual(st.replaces.length, 0, 'outside-слушатель ничего не применяет');
  st.fireKey('Escape', 27);
  assert.strictEqual(findDrawer(st), null, 'Esc — закрыто');
  assert.strictEqual(st.docClicks.length, 0, 'click-слушатель снят');

  // псевдо-карточка «≡ Меню» (последняя страница): touchend на overlay → панель открыта
  const st2 = loadPlugin();
  const comp2 = await openListPage(st2, { component: 'kinorium_list', list: 'future', page: 1 }, LAST_PAGE);
  comp2.start();
  const cards2 = comp2.render(true).querySelectorAll('.card');
  assert.strictEqual(cards2.length, 3, 'две карточки + псевдо-карточка');
  const tile = cards2[2];
  const overlay = tile.querySelector('.kinorium-menu-tile__overlay');
  assert.ok(overlay, 'overlay плитки на месте');
  assert.ok(overlay.__on && typeof overlay.__on.touchend === 'function', 'touchend-биндинг на overlay');
  overlay.__on.touchend();
  assert.ok(findDrawer(st2), 'тап (touchend) на плитку открыл панель');
  assert.strictEqual(drawerItems(findDrawer(st2)).length, 2, 'уровень 1');
  assert.deepStrictEqual(st2.rejections, []);
});

test('FR-27 live-фикс: флаг «сериал» из карточки списков (pushTmdbCard) приоритетнее эвристики; при несовпадении id флаг не применяется', async () => {
  const st = loadPlugin();
  st.Lampa.Storage.set('kinorium_auth', '%7B%22email%22%3A%22test%40example.com%22%2C%22fp%22%3A%22test-fixture%22%7D');
  // TMDB-стад: сериал с id 555 (media_type tv)
  st.Lampa.Api.sources.tmdb.get = function (method, params, ok) {
    setTimeout(() => ok({ results: [{ id: 555, media_type: 'tv', name: 'Озарк', original_name: 'Ozark', first_air_date: '2017-07-21' }] }), 0);
  };
  const comp = await openListPage(st, { component: 'kinorium_list', list: 'future', page: 1 });
  // cardRender-хук даёт onEnter карточки списка (tv) — вызов = открытие карточки → pushTmdbCard(555,'tv')
  const fakeCard = { render: () => makeEl('div'), onEnter: null };
  comp.cardRender({}, { kinorium_item: { movie_id: 111, name: 'Озарк', name_orig: 'Ozark', year: 2017, is_serial: true } }, fakeCard);
  assert.strictEqual(typeof fakeCard.onEnter, 'function', 'onEnter навешан хуком');
  fakeCard.onEnter();
  assert.ok(await waitFor(() => st.pushes.some((p) => p.id === 555 && p.method === 'tv')), 'pushTmdbCard с method tv');
  // complite РЕАЛЬНОЙ формы БЕЗ TV-маркеров (нет first_air_date/seasons/media_type):
  // эвристика сказала бы «фильм» — должен победить флаг pushTmdbCard
  const fullCbs = st.Lampa.Listener._follows.filter((f) => f.name === 'full').map((f) => f.cb);
  fullCbs.forEach((cb) => cb({ type: 'complite', data: { movie: { id: 555, name: 'Озарк', original_name: 'Ozark' } }, body: makeEl('div') }));
  await tick();
  const opts = { items: [{ title: 'title_book', where: 'book' }], onSelect: function () {} };
  st.Lampa.Select.show(opts);
  const fav = opts.items.find((it) => it.where === 'kinorium_fav');
  assert.ok(fav, 'пункт kinorium_fav есть');
  assert.strictEqual(fav.title, 'В любимые сериалы', 'флаг tv → сериалы (эвристика без first_air_date не мешает)');
  // несовпадение id: complite ДРУГОЙ карточки без TV-маркеров → флаг не применяется
  fullCbs.forEach((cb) => cb({ type: 'complite', data: { movie: { id: 777, name: 'Контакт', original_name: 'Contact' } }, body: makeEl('div') }));
  await tick();
  const opts2 = { items: [{ title: 'title_book', where: 'book' }], onSelect: function () {} };
  st.Lampa.Select.show(opts2);
  const fav2 = opts2.items.find((it) => it.where === 'kinorium_fav');
  assert.strictEqual(fav2.title, 'В любимые фильмы', 'несовпадение id — флаг не применён, эвристика по форме фильма');
});

/* ================= FR-29/D22: режим стороннего клиента (база прокси + пробник) ================= */

test('FR-29: пробник ok (200) — тихо, без Noty; корень same-origin', async () => {
  const st = loadPlugin();
  // пробник — ПРЯМО XHR (не request()): один GET на same-origin /kinorium/health при старте
  assert.deepStrictEqual(st.probeCalls, [{ method: 'GET', url: '/kinorium/health' }],
    'пробник ушёл на same-origin /kinorium/health');
  const hints = st.noty.filter((t) => t.indexOf('kinorium_proxy_base') >= 0);
  assert.strictEqual(hints.length, 0, 'пробник ok — подсказки НЕТ');
  // запросы — от same-origin корня (типовой случай: инстанс с модулем)
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  assert.strictEqual(st.pending.find((p) => /health/.test(p.opt.url)).opt.url, '/kinorium/health');
});

test('FR-29: пробник 404 — ОДНА доменно-нейтральная подсказка Noty; корень остаётся same-origin', async () => {
  const st = loadPlugin({ probeStatus: 404 });
  const hints = st.noty.filter((t) => t.indexOf('kinorium_proxy_base') >= 0);
  assert.strictEqual(hints.length, 1, 'ровно одна подсказка (флаг «не показывать снова в сессии»)');
  assert.ok(hints[0].indexOf('модуль прокси не найден') >= 0, 'подсказка про отсутствующий модуль');
  assert.ok(!/\.(ru|su|com)\b/.test(hints[0]), 'подсказка доменно-нейтральна (доменов в тексте нет)');
  // база НЕ переключается на захардкоженный домен: запросы — same-origin
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  assert.strictEqual(st.pending.find((p) => /health/.test(p.opt.url)).opt.url, '/kinorium/health');
});

test('FR-29: пробник — сетевая ошибка: как 404 (одна подсказка, same-origin корень)', async () => {
  const st = loadPlugin({ probeStatus: 0 });   // 0 = onerror (сети нет)
  const hints = st.noty.filter((t) => t.indexOf('kinorium_proxy_base') >= 0);
  assert.strictEqual(hints.length, 1, 'сетевая ошибка — одна подсказка');
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  assert.strictEqual(st.pending.find((p) => /health/.test(p.opt.url)).opt.url, '/kinorium/health');
});

test('FR-29: override kinorium_proxy_base приоритетнее авто — URL запросов от базы', async () => {
  const st = loadPlugin();
  // настройка ставится ДО микротаска очереди request() — первый же запрос уже от базы
  st.Lampa.Storage.set('kinorium_proxy_base', 'https://proxy.example/kinorium/');   // хвостовой «/» — срезается
  assert.ok(await waitFor(() => st.pending.some((p) => /health/.test(p.opt.url))), 'ушёл health-запрос');
  assert.strictEqual(st.pending.find((p) => /health/.test(p.opt.url)).opt.url,
    'https://proxy.example/kinorium/health', 'health — от базы из настройки');
  // последующие запросы (список) — тоже от базы; health разряжаем — очередь request()
  // сериализована (enqueue), без разряда list-запрос не дойдёт до $.ajax
  st.settle((u) => /health/.test(u), { ok: true, upstream: 'ok' });
  const comp = new st.components['kinorium_list']({ url: '', title: 'Просмотрено', component: 'kinorium_list', list: 'done', page: 1 });
  comp.activity = { loader() {}, toggle() {} };
  comp.create({});
  assert.ok(await waitFor(() => st.pending.some((p) => /\/kinorium\/lists\//.test(p.opt.url) && p.opt.url.indexOf('https://') === 0)),
    'запрос списка — от базы из настройки');
});

test('FR-34: старт с НЕВАЛИДНОЙ auth («deleted») → anon-набор (sanity-гейт hasLocalAuth)', () => {
  const st = loadPlugin({ storage: { kinorium_auth: 'deleted', kinorium_auth_fp: 'x' } });
  const names = st.settingsCalls.addParam.map((p) => p.param.name);
  assert.ok(names.indexOf('kinorium_login_email') >= 0, 'мусорная auth → anon-набор (email есть)');
  assert.ok(names.indexOf('kinorium_login_password') >= 0, 'мусорная auth → anon-набор (пароль)');
  assert.strictEqual(names.indexOf('kinorium_logout_button'), -1, 'мусорная auth → logout нет');
});

test('FR-34: button-слушатель НЕ дублируется после reconfigure (logout)', () => {
  const cookie = '%7B%22cookie%22%3A%22zzzzzzzzzzzzzzzzzzzzzz%22%7D';   // hasLocalAuth: '%' + >20
  const st = loadPlugin({ storage: { kinorium_auth: cookie, kinorium_auth_fp: 'f2d8b28a' } });
  assert.strictEqual(st.settingsButtonListeners.length, 1, 'слушатель один на старте');
  st.settingsButtonListeners[0]({ name: 'kinorium_logout_button' });
  assert.strictEqual(st.settingsButtonListeners.length, 1, 'слушатель один после reconfigure');
});

test('FR-34: «Выйти» стирает auth НАПРЯМУЮ из localStorage (Storage.remove — no-op в части ядер)', () => {
  const cookie = '%7B%22cookie%22%3A%22zzzzzzzzzzzzzzzzzzzzzz%22%7D';
  const st = loadPlugin({ storage: { kinorium_auth: cookie, kinorium_auth_fp: 'fp1' } });
  st.sandbox.localStorage._d['kinorium_auth'] = cookie;
  st.sandbox.localStorage._d['kinorium_auth_fp'] = 'fp1';
  st.settingsButtonListeners[0]({ name: 'kinorium_logout_button' });
  assert.ok(st.storageLocalRemovals.indexOf('kinorium_auth') >= 0, 'localStorage.removeItem(kinorium_auth)');
  assert.ok(st.storageLocalRemovals.indexOf('kinorium_auth_fp') >= 0, 'localStorage.removeItem(kinorium_auth_fp)');
  assert.strictEqual(st.Lampa.Storage.get('kinorium_auth', 'x'), '', 'in-memory map обнулён (set(""))');
});
