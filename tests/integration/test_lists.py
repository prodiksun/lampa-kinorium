#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Интеграционный тест read-only: GET /kinorium/lists/{list} (фича v2.29
«Списки Кинориума в меню Lampa», docs/specs/lists/contracts.md §1).

Проверяет (spec SC-10, SC-14, SC-15; NFR-8/NFR-9):
  1. STATELESS-гейт: запросы БЕЗ заголовка X-Kinorium-Auth → 401 auth_required
     (future / done / favorites) — формат ошибки contracts §1.2;
  2. С заголовком X-Kinorium-Auth из env KINORIUM_TEST_COOKIE (cookie владельца;
     В РЕПОЗИТОРИЙ НЕ КЛАСТЬЯ — только переменная окружения при запуске):
     - GET /kinorium/lists/future   → 200, ok:true, total ≥ 0, поля элементов по §1.2;
     - GET /kinorium/lists/done     → 200, у элементов может быть rating 1–10;
     - GET /kinorium/lists/favorites→ 200, total ≥ 0 (текущее состояние владельца —
       пустой список: 200 {total:0, items:[]}, НЕ 404 и НЕ auth_expired — NFR-8);
     - пагинация: page=2 (если записей больше perpage) → 200;
  3. Валидация параметров (NFR-9, 400 invalid_params):
     list=xxx / perpage=0 / perpage=51 / page=0 / page=abc / years_min=abc /
     years_min=1899 / years_max=2101 / years_min>years_max / order=bogus / order=YEAR;
  4. FR-20 (фильтр годов «Буду смотреть»): future?years_min=2020&years_max=2029 → 200,
     total ≤ общего, все известные year ∈ [2020,2029]; favorites?years → 200 (игнор);
  5. FR-21 (сортировка по годам): future?order=year → year не возрастает (новые первыми),
     order=-year → не убывает (старые первыми); комбинация order+годы → 200 и годы в
     диапазоне; favorites?order → 200 (игнор);
  6. РЕГРЕССИЯ (SC-15): GET /kinorium/history → 200, формат инвариантен
     (total/page/perpage/items/counts, у элементов movie_id/status/timestamp);
  7. FR-24 (фильтр типа «фильм/сериал», full-scan на прокси): future?type=movie → 200,
     все items is_serial=false, total == число не-сериалов в ПОЛНОМ списке (эталон —
     обход всех страниц type=all); type=serial — зеркально (is_serial=true, total ==
     число сериалов); type=all == без параметра; type=bogus/type=MOVIE → 400;
     favorites?type → 200 (игнор). Upstream тип НЕ фильтрует (проверено живьём
     28.12.2026) — цена: холодный scan = ceil(total/50) вызовов × 1/с Gate.
  8. FR-26/FR-27 (favorite): POST /kinorium/favorite — добавление/удаление из коллекций
     «Любимые фильмы» (favorites) / «Любимые сериалы» (favorites_serial, special
     s_favorites). READ-ONLY часть (с cookie): 401 без cookie; 400 при movie_id=0/отсутствии;
     GET lists/favorites_serial → 200 + форма (NFR-8: может быть пуст); кривой list → 400.
     WRITE-часть — ТОЛЬКО с --write (инвариант 5: write с обязательным restore):
     add movie → kid в lists/favorites → повторный add → already:true → add:false →
     kid отсутствует; то же для serial → favorites_serial. Flow САМОВОССТАНАВЛИВАЮЩИЙСЯ
     (завершается удалением); при исключении посередине — restore в finally.

Запуск (на VM после деплоя):
    python3 tests/integration/test_lists.py [--base http://127.0.0.1:80] [--timeout 20]
    KINORIUM_TEST_COOKIE='%7B%22email%22...' python3 tests/integration/test_lists.py
    # write-часть секции [10] (изменяет коллекции владельца, авто-restore):
    KINORIUM_TEST_COOKIE='...' python3 tests/integration/test_lists.py --write

База прокси: --base или env KINORIUM_TEST_BASE (default http://127.0.0.1:80 — хост
инстанса Lampa; домены в репозитории не хардкодятся, публичный репозиторий).
Секция [1C] (FR-29 CORS: Origin/preflight) — без cookie, выполняется всегда.

Только stdlib (urllib), pip-зависимостей нет. По умолчанию — только read-only (GET +
валидационные POST без записи); write-вызовы секции [10] — opt-in через --write.
Exit code: 0 — все проверки прошли, 1 — есть провалы. COOKIE/секреты не печатаются (NFR-3).
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

PASS = 0
FAIL = 0
SKIPPED = 0

VALID_STATUSES = ("now", "done", "future", "never")


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  OK   {name}")
    else:
        FAIL += 1
        print(f"  FAIL {name} {('— ' + str(detail)) if detail else ''}")


def skip(name, why=""):
    global SKIPPED
    SKIPPED += 1
    print(f"  SKIP {name} {('— ' + why) if why else ''}")


def http(base, path, timeout, auth_cookie=None, method="GET", body=None):
    """Запрос → (status, parsed_json_or_None, raw_text). Сетевые ошибки → (0, None, msg).

    auth_cookie — значение cookie auth для заголовка X-Kinorium-Auth (НЕ печатается).
    body — dict → JSON-тело POST (секция [10] favorite; только с --write).
    """
    url = base.rstrip("/") + path
    headers = {
        "User-Agent": "lampa-kinorium-integration/1.0 (lists + favorite opt-in)",
        "Accept": "application/json",
    }
    data = json.dumps(body).encode("utf-8") if body is not None else None
    if data is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    if auth_cookie:
        headers["X-Kinorium-Auth"] = auth_cookie
    req = urllib.request.Request(url, headers=headers, method=method, data=data)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        status = e.code
    except Exception as e:  # timeout, connection refused и т.п.
        return 0, None, f"{type(e).__name__}: {e}"
    try:
        return status, json.loads(raw), raw
    except Exception:
        return status, None, raw


def http_cors(base, path, timeout, method="GET", extra_headers=None):
    """FR-29: запрос с произвольными заголовками → (status, headers, raw).

    Только для CORS-секции: headers — email.message.Message (get() НЕчувствителен
    к регистру), extra_headers — Origin / Access-Control-Request-*.
    """
    url = base.rstrip("/") + path
    headers = {"User-Agent": "lampa-kinorium-integration/1.0 (cors)", "Accept": "*/*"}
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(url, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, resp.headers, raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        return e.code, e.headers, raw
    except Exception as e:  # timeout, connection refused и т.п.
        return 0, None, f"{type(e).__name__}: {e}"


def err_code(j):
    if isinstance(j, dict):
        err = j.get("error")
        if isinstance(err, dict):
            return err.get("code")
    return None


def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def item_shape_ok(it):
    """Структура элемента списка — contracts §1.2 / data-model §1.1 (+ name_orig, c1b41de)."""
    if not isinstance(it, dict):
        return False, "не объект"
    if not (is_int(it.get("movie_id")) and it["movie_id"] > 0):
        return False, f"movie_id={it.get('movie_id')!r}"
    if not isinstance(it.get("name"), str) or not it["name"].strip():
        return False, f"name={it.get('name')!r}"
    if not (it.get("name_orig") is None or isinstance(it["name_orig"], str)):
        return False, f"name_orig={it.get('name_orig')!r}"
    if not (it.get("poster_url") is None or isinstance(it["poster_url"], str)):
        return False, f"poster_url={it.get('poster_url')!r}"
    if not isinstance(it.get("status"), str):
        return False, f"status={it.get('status')!r}"
    r = it.get("rating")
    if not (r is None or (is_int(r) and 1 <= r <= 10)):
        return False, f"rating={r!r}"
    y = it.get("year")
    if not (y is None or (is_int(y) and 1900 <= y <= 2100)):
        return False, f"year={y!r}"
    if not isinstance(it.get("is_serial"), bool):
        return False, f"is_serial={it.get('is_serial')!r}"
    if not isinstance(it.get("is_episode"), bool):
        return False, f"is_episode={it.get('is_episode')!r}"
    return True, ""


def by_id(items, movie_id):
    for it in items or []:
        if it.get("movie_id") == movie_id:
            return it
    return None


def check_fixture_values(name, items, expected):
    """Значения name_orig/year из L0-фикстур для конкретных movie_id (правка c1b41de).

    Проверяются ТОЛЬКО если элемент попал в выдачу (списки владельца динамические —
    состав страниц может измениться); отсутствие элемента — INFO, не FAIL.
    """
    for movie_id, (name_orig, year) in expected.items():
        it = by_id(items, movie_id)
        if it is None:
            print(f"  INFO {name}: kid {movie_id} не в этой странице — проверка name_orig пропущена")
            continue
        check(f"{name}: kid {movie_id} name_orig == {name_orig!r} (L0-фикстура)",
              it.get("name_orig") == name_orig, it.get("name_orig"))
        check(f"{name}: kid {movie_id} year == {year!r} (L0-фикстура)",
              it.get("year") == year, it.get("year"))


def check_lists_shape(name, st, j, raw, expect_status=None):
    """Общая проверка ответа lists/<list>: 200 + ok + форма + поля элементов."""
    check(f"{name}: HTTP 200", st == 200, f"status={st} raw={raw[:200]}")
    if st != 200 or not isinstance(j, dict) or j.get("ok") is not True:
        check(f"{name}: ok:true", False, raw[:200])
        return None

    check(f"{name}: поле list — эхо параметра", j.get("list") == name.split("/")[-1], j.get("list"))
    check(f"{name}: total — целое ≥ 0", is_int(j.get("total")) and j["total"] >= 0, j.get("total"))
    check(f"{name}: page/perpage — целые", is_int(j.get("page")) and is_int(j.get("perpage")),
          {k: j.get(k) for k in ("page", "perpage")})
    items = j.get("items")
    check(f"{name}: items — список", isinstance(items, list), type(items).__name__)
    if not isinstance(items, list):
        return j

    bad = []
    for it in items[:50]:
        ok, why = item_shape_ok(it)
        if not ok:
            bad.append(why)
    check(f"{name}: у всех элементов поля по contracts §1.2", not bad, bad[:3])

    if expect_status:
        wrong = [it.get("movie_id") for it in items if it.get("status") != expect_status]
        check(f"{name}: status == {expect_status} у всех элементов", not wrong, wrong[:3])
    return j


def main():
    ap = argparse.ArgumentParser(description="read-only интеграционный тест /kinorium/lists/{list} (v2.29)")
    ap.add_argument("--base", default=os.environ.get("KINORIUM_TEST_BASE", "http://127.0.0.1:80"),
                    help="база прокси (env KINORIUM_TEST_BASE; default: %(default)s)")
    ap.add_argument("--timeout", type=int, default=20,
                    help="таймаут запроса, сек (default: %(default)s; favorites на холодном кэше "
                         "= 2-3 upstream-вызова через глобальную очередь 1 запрос/с)")
    ap.add_argument("--write", action="store_true",
                    help="выполнить write-часть секции [10] (добавление/удаление из коллекций "
                         "favorites/favorites_serial; САМОВОССТАНАВЛИВАЮЩИЙСЯ + restore в finally); "
                         "требует env KINORIUM_TEST_COOKIE (иначе SKIPPED)")
    args = ap.parse_args()

    cookie = os.environ.get("KINORIUM_TEST_COOKIE", "").strip()

    print(f"== test_lists: {args.base} (v2.29; cookie из env: {'да' if cookie else 'НЕТ'}) ==")

    # 1. STATELESS-гейт: без X-Kinorium-Auth → 401 auth_required (данные не отдаются)
    print("[1] Без заголовка X-Kinorium-Auth → 401 auth_required")
    for name in ("future", "done", "favorites", "favorites_serial"):
        st, j, raw = http(args.base, f"/kinorium/lists/{name}", args.timeout)
        check(f"lists/{name} без cookie → 401", st == 401, f"status={st} raw={raw[:150]}")
        check(f"lists/{name} без cookie → auth_required", err_code(j) == "auth_required", err_code(j))

    st, j, raw = http(args.base, "/kinorium/lists/xxx", args.timeout)
    check("lists/xxx без cookie → 401 (auth-гейт раньше валидации)", st == 401 and err_code(j) == "auth_required",
          (st, err_code(j)))

    # формат ошибки — единый (contracts §1.2)
    check("ошибка: ok:false + error.message", isinstance(j, dict) and j.get("ok") is False
          and isinstance((j.get("error") or {}).get("message"), str), raw[:150])

    # 1C. FR-29: CORS — режим стороннего клиента (без cookie: health публичный,
    #     preflight — до авторизации). Хост инстанса Lampa — из --base/KINORIUM_TEST_BASE.
    print("[1C] FR-29: CORS-заголовки (Origin: https://example.com)")
    origin = "https://example.com"
    st, hd, raw = http_cors(args.base, "/kinorium/health", args.timeout,
                            extra_headers={"Origin": origin})
    if hd is None:
        check("CORS GET health — сетевой доступ", False, raw[:150])
    else:
        acao = hd.get("Access-Control-Allow-Origin")
        ach = (hd.get("Access-Control-Allow-Headers") or "")
        acm = (hd.get("Access-Control-Allow-Methods") or "")
        ama = (hd.get("Access-Control-Max-Age") or "")
        check("CORS GET health → 200", st == 200, f"status={st} raw={raw[:120]}")
        check("CORS GET health → ACAO: *", acao == "*", acao)
        check("CORS GET health → Allow-Headers: X-Kinorium-Auth, Content-Type",
              "x-kinorium-auth" in ach.lower() and "content-type" in ach.lower(), ach)
        check("CORS GET health → Allow-Methods: GET, POST, OPTIONS",
              all(m in acm.upper() for m in ("GET", "POST", "OPTIONS")), acm)
        check("CORS GET health → Max-Age: 86400", ama == "86400", ama)

        # preflight: OPTIONS + Access-Control-Request-* (ядро Lampac OPTIONS пропускает)
        st, hd2, raw = http_cors(args.base, "/kinorium/health", args.timeout, method="OPTIONS",
                                 extra_headers={"Origin": origin,
                                                "Access-Control-Request-Method": "POST",
                                                "Access-Control-Request-Headers": "x-kinorium-auth"})
        if hd2 is None:
            check("CORS OPTIONS preflight — сетевой доступ", False, raw[:150])
        else:
            acao2 = hd2.get("Access-Control-Allow-Origin")
            ach2 = (hd2.get("Access-Control-Allow-Headers") or "")
            # Два валидных контракта preflight: НАШ catch-all (204 + ACAO *) либо
            # CORS- middleware ЯДРА Lampac (перехватывает OPTIONS до routing: 200 +
            # reflection origin + echo allow-headers) — браузер принимает оба.
            core_ok = st == 200 and (acao2 == "*" or acao2 == origin)
            check("CORS OPTIONS preflight → 204 (наш) или 200+reflection (ядро)",
                  (st == 204 and acao2 == "*") or core_ok, f"status={st} acao={acao2} raw={raw[:120]}")
            check("CORS preflight → Allow-Headers содержит x-kinorium-auth",
                  "x-kinorium-auth" in ach2.lower(), ach2)

    if not cookie:
        print("[2-10] Проверки с cookie — SKIPPED (выставьте env KINORIUM_TEST_COOKIE при запуске)")
        skip("SC-10 lists future/done/favorites/favorites_serial + валидация 400 + регрессия history + favorite",
             "KINORIUM_TEST_COOKIE не задан")
        print(f"== итог: PASS={PASS} FAIL={FAIL} SKIPPED={SKIPPED} ==")
        return 0 if FAIL == 0 else 1

    # 2. Списки с cookie владельца (SC-10 / SC-14)
    print("[2] GET /kinorium/lists/future (с X-Kinorium-Auth)")
    st, j, raw = http(args.base, "/kinorium/lists/future?page=1&perpage=50", args.timeout, auth_cookie=cookie)
    fut = check_lists_shape("lists/future", st, j, raw, expect_status="future")
    if fut is not None:
        check("lists/future: total > 0 (у владельца список непустой)", fut.get("total", 0) > 0, fut.get("total"))
        # name_orig/year из L0-фикстур (client/test/fixtures/lists_future_fragment.html)
        check_fixture_values("lists/future", fut.get("items"), {
            10933834: ("Dune: Part Three", 2026),   # «Дюна: Часть третья» — оригинальное название
            725762: (None, 2010),                   # «Туман» — в блоке только год → name_orig null
        })

    print("[3] GET /kinorium/lists/done")
    st, j, raw = http(args.base, "/kinorium/lists/done?page=1&perpage=50", args.timeout, auth_cookie=cookie)
    done = check_lists_shape("lists/done", st, j, raw, expect_status="done")
    if done is not None:
        check("lists/done: total > 0 (у владельца список непустой)", done.get("total", 0) > 0, done.get("total"))
        rated = [it for it in (done.get("items") or []) if it.get("rating") is not None]
        print(f"  INFO lists/done: элементов с rating — {len(rated)} из {len(done.get('items') or [])}")
        # год извлекается (правка спеков f710989): хотя бы у одного элемента должен быть year
        with_year = [it for it in (done.get("items") or []) if it.get("year") is not None]
        check("lists/done: year извлечён хотя бы у одного элемента (contracts §2.12)",
              len(with_year) > 0 or len(done.get("items") or []) == 0,
              f"year=null у всех ({len(done.get('items') or [])} элементов)")
        # name_orig у сериалов — текст ДО запятой (L0-фикстура lists_done_fragment.html)
        check_fixture_values("lists/done", done.get("items"), {
            10955330: ("MobLand", 2025),   # «Гангстерленд» — «MobLand, 2025 — ...»
            1622750: ("Ozark", 2017),      # «Озарк» — «Ozark, 2017 — 2022» (начальный год)
        })

    print("[4] GET /kinorium/lists/favorites (NFR-8: пустой список — НЕ ошибка)")
    st, j, raw = http(args.base, "/kinorium/lists/favorites?page=1&perpage=50", args.timeout, auth_cookie=cookie)
    fav = check_lists_shape("lists/favorites", st, j, raw)
    if fav is not None:
        check("lists/favorites: НЕ 404 и НЕ auth_expired (200 — штатно)", st == 200, st)
        if fav.get("total") == 0:
            check("lists/favorites: пустой список → items:[] (NFR-8)", fav.get("items") == [], fav.get("items"))
        else:
            print(f"  INFO lists/favorites: total={fav.get('total')} — коллекция непустая")
            # name_orig у myCollection — из filmList__small-text (L0-фикстура mycollection_fragment.html)
            check_fixture_values("lists/favorites", fav.get("items"), {
                706592: ("Encanto", 2021),      # «Энканто» — «Encanto, 2021»
                2036941: (None, 2021),          # «Чемпион мира» — в блоке только год → null
            })

    # пагинация: вторая страница (только если записей больше perpage)
    if fut is not None and fut.get("total", 0) > 1:
        per = 1
        st2, j2, raw2 = http(args.base, f"/kinorium/lists/future?page=2&perpage={per}", args.timeout, auth_cookie=cookie)
        check("lists/future page=2&perpage=1 → 200 (пагинация)", st2 == 200, f"status={st2} raw={raw2[:150]}")
        if st2 == 200 and isinstance(j2, dict):
            check("lists/future page=2: page=2 в ответе", j2.get("page") == 2, j2.get("page"))
            check("lists/future page=2: ≤ perpage элементов",
                  isinstance(j2.get("items"), list) and len(j2["items"]) <= per, len(j2.get("items") or []))

    # 3. Валидация параметров (NFR-9 → 400 invalid_params)
    print("[5] Валидация параметров (NFR-9)")
    cases = [
        ("/kinorium/lists/xxx", "list=xxx"),
        ("/kinorium/lists/like", "list=like (вне scope v2.29)"),
        ("/kinorium/lists/future?perpage=0", "perpage=0"),
        ("/kinorium/lists/future?perpage=51", "perpage=51 (> максимума upstream)"),
        ("/kinorium/lists/future?perpage=abc", "perpage=abc"),
        ("/kinorium/lists/future?page=0", "page=0"),
        ("/kinorium/lists/future?page=-1", "page=-1"),
        ("/kinorium/lists/future?page=abc", "page=abc"),
        # FR-20: фильтр годов (contracts §1, NFR-9)
        ("/kinorium/lists/future?years_min=abc", "years_min=abc"),
        ("/kinorium/lists/future?years_min=1899", "years_min=1899 (< 1900)"),
        ("/kinorium/lists/future?years_max=2101", "years_max=2101 (> 2100)"),
        ("/kinorium/lists/future?years_min=2025&years_max=2020", "years_min>years_max"),
        # FR-21: сортировка (contracts §1, строгий allowlist)
        ("/kinorium/lists/future?order=bogus", "order=bogus"),
        ("/kinorium/lists/future?order=YEAR", "order=YEAR (регистр — вне allowlist)"),
    ]
    for path, label in cases:
        st, j, raw = http(args.base, path, args.timeout, auth_cookie=cookie)
        check(f"{label} → 400 invalid_params", st == 400 and err_code(j) == "invalid_params",
              (st, err_code(j), raw[:120]))

    # 5. FR-20: фильтр годов «Буду смотреть» (read-only; upstream-гейт 1 запрос/с —
    #    серверный кэш lists 10 мин: повторные прогоны дешёвые)
    print("[6] FR-20: фильтр годов future years_min=2020&years_max=2029")
    st, j, raw = http(args.base, "/kinorium/lists/future?years_min=2020&years_max=2029&perpage=50",
                      args.timeout, auth_cookie=cookie)
    check("lists/future?years 2020-2029 → 200", st == 200, f"status={st} raw={raw[:150]}")
    if st == 200 and isinstance(j, dict) and j.get("ok") is True:
        check("lists/future?years: total ≥ 0 и целое", is_int(j.get("total")) and j.get("total", -1) >= 0,
              j.get("total"))
        check("lists/future?years: total ≤ total без фильтра (фильтрация сужает)",
              fut is None or j.get("total", 10**9) <= fut.get("total", 0),
              (j.get("total"), fut.get("total") if fut else None))
        bad_years = [it.get("year") for it in (j.get("items") or [])
                     if it.get("year") is not None and not (2020 <= it.get("year") <= 2029)]
        check("lists/future?years: все известные year ∈ [2020,2029]", not bad_years, bad_years[:5])
        with_year = [it for it in (j.get("items") or []) if it.get("year") is not None]
        check("lists/future?years: год извлечён хотя бы у одного элемента (или список пуст)",
              len(with_year) > 0 or len(j.get("items") or []) == 0, f"year=null у всех ({len(j.get('items') or [])})")
    # favorites + годы → 200 (игнор, НЕ ошибка — myCollection без фильтра годов)
    st, j, raw = http(args.base, "/kinorium/lists/favorites?years_min=2020&years_max=2029",
                      args.timeout, auth_cookie=cookie)
    check("lists/favorites?years → 200 (годы игнорируются, НЕ 400)", st == 200,
          f"status={st} code={err_code(j)} raw={raw[:120]}")

    # 6. FR-21: сортировка по годам «Буду смотреть» (read-only)
    print("[7] FR-21: сортировка future order=year / order=-year")
    st, j, raw = http(args.base, "/kinorium/lists/future?order=year&perpage=10",
                      args.timeout, auth_cookie=cookie)
    check("lists/future?order=year → 200", st == 200, f"status={st} raw={raw[:150]}")
    if st == 200 and isinstance(j, dict) and j.get("ok") is True:
        years_desc = [it.get("year") for it in (j.get("items") or []) if it.get("year") is not None]
        check("order=year: year НЕ возрастает по выдаче (новые первыми)",
              all(years_desc[i] >= years_desc[i + 1] for i in range(len(years_desc) - 1)),
              years_desc[:6])
    st, j, raw = http(args.base, "/kinorium/lists/future?order=-year&perpage=10",
                      args.timeout, auth_cookie=cookie)
    check("lists/future?order=-year → 200", st == 200, f"status={st} raw={raw[:150]}")
    if st == 200 and isinstance(j, dict) and j.get("ok") is True:
        years_asc = [it.get("year") for it in (j.get("items") or []) if it.get("year") is not None]
        check("order=-year: year НЕ убывает по выдаче (старые первыми)",
              all(years_asc[i] <= years_asc[i + 1] for i in range(len(years_asc) - 1)),
              years_asc[:6])
    # комбинация FR-20+FR-21: order=year + годы 2020-2029 → 200 и годы в диапазоне
    st, j, raw = http(args.base, "/kinorium/lists/future?order=year&years_min=2020&years_max=2029&perpage=50",
                      args.timeout, auth_cookie=cookie)
    check("future order=year&years 2020-2029 → 200 (комбинация FR-20+FR-21)", st == 200,
          f"status={st} raw={raw[:150]}")
    if st == 200 and isinstance(j, dict) and j.get("ok") is True:
        bad_years = [it.get("year") for it in (j.get("items") or [])
                     if it.get("year") is not None and not (2020 <= it.get("year") <= 2029)]
        check("комбинация: все известные year ∈ [2020,2029]", not bad_years, bad_years[:5])
    # favorites + order → 200 (игнор, НЕ ошибка)
    st, j, raw = http(args.base, "/kinorium/lists/favorites?order=year",
                      args.timeout, auth_cookie=cookie)
    check("lists/favorites?order → 200 (order игнорируется, НЕ 400)", st == 200,
          f"status={st} code={err_code(j)} raw={raw[:120]}")

    # 7. FR-24: фильтр типа «фильм/сериал» (full-scan на прокси; upstream тип НЕ фильтрует —
    #    проверено живьём 28.12.2026). Холодный scan type=movie/serial = ceil(total/50)
    #    upstream-вызовов × 1/с Gate (future 372 → 8 вызовов ≈ 8–9 с — в пределах таймаута);
    #    повторные прогоны — из кэша listscan (TTL lists_min 10 мин). Эталон числа не-сериалов/
    #    сериалов — полный обход страниц type=all (кэшируется прокси, дальше дёшево).
    print("[9] FR-24: фильтр типа future?type=movie|serial (full-scan прокси)")
    all_items = []
    page_n = 1
    ref_ok = True
    while page_n <= 40:
        st_ref, j_ref, raw_ref = http(args.base, f"/kinorium/lists/future?page={page_n}&perpage=50",
                                      args.timeout, auth_cookie=cookie)
        if st_ref != 200 or not isinstance(j_ref, dict) or j_ref.get("ok") is not True:
            check("FR-24: эталонный полный список future → 200", False, (st_ref, raw_ref[:120]))
            ref_ok = False
            break
        all_items.extend(j_ref.get("items") or [])
        if page_n * 50 >= (j_ref.get("total") or 0) or not (j_ref.get("items") or []):
            break
        page_n += 1
    if ref_ok:
        n_nonserial = sum(1 for it in all_items if it.get("is_serial") is False)
        n_serial = sum(1 for it in all_items if it.get("is_serial") is True)
        check(f"FR-24: эталон — полный future собран ({len(all_items)} элементов: "
              f"{n_nonserial} не-сериалов + {n_serial} сериалов)",
              len(all_items) == n_nonserial + n_serial, "is_serial ≠ bool")

        # type=movie: все items is_serial=false; total == число не-сериалов в полном списке
        st, j, raw = http(args.base, "/kinorium/lists/future?type=movie&perpage=50",
                          args.timeout, auth_cookie=cookie)
        check("future?type=movie → 200", st == 200, f"status={st} raw={raw[:150]}")
        if st == 200 and isinstance(j, dict) and j.get("ok") is True:
            bad = [it.get("movie_id") for it in (j.get("items") or [])
                   if it.get("is_serial") is not False]
            check("type=movie: у всех items is_serial=false", not bad, bad[:5])
            check("type=movie: total == число не-сериалов в полном списке (эталон обхода)",
                  j.get("total") == n_nonserial, (j.get("total"), n_nonserial))
            check("type=movie: items ≤ perpage", len(j.get("items") or []) <= 50,
                  len(j.get("items") or []))

        # type=serial: зеркально
        st, j, raw = http(args.base, "/kinorium/lists/future?type=serial&perpage=50",
                          args.timeout, auth_cookie=cookie)
        check("future?type=serial → 200", st == 200, f"status={st} raw={raw[:150]}")
        if st == 200 and isinstance(j, dict) and j.get("ok") is True:
            bad = [it.get("movie_id") for it in (j.get("items") or [])
                   if it.get("is_serial") is not True]
            check("type=serial: у всех items is_serial=true", not bad, bad[:5])
            check("type=serial: total == число сериалов в полном списке (эталон обхода)",
                  j.get("total") == n_serial, (j.get("total"), n_serial))

        # type=all == без параметра (прежнее поведение, без scan)
        st, j, raw = http(args.base, "/kinorium/lists/future?type=all&perpage=50",
                          args.timeout, auth_cookie=cookie)
        check("future?type=all → 200", st == 200, f"status={st} raw={raw[:150]}")
        if st == 200 and isinstance(j, dict) and fut is not None and fut.get("ok") is True:
            check("type=all: total == total без параметра", j.get("total") == fut.get("total"),
                  (j.get("total"), fut.get("total")))
            ids_all = sorted(it.get("movie_id") for it in (j.get("items") or []))
            ids_ref = sorted(it.get("movie_id") for it in (fut.get("items") or []))
            check("type=all: page=1 совпадает с выдачей без параметра", ids_all == ids_ref,
                  (len(ids_all), len(ids_ref)))

        # валидация: type=bogus / type=MOVIE (регистр) → 400 invalid_params
        for q, label in (("type=bogus", "type=bogus"), ("type=MOVIE", "type=MOVIE (регистр)"),
                         ("type=", "type= (пустое → дефолт all, НЕ 400)")):
            st, j, raw = http(args.base, f"/kinorium/lists/future?{q}", args.timeout, auth_cookie=cookie)
            if q == "type=":
                check("type= (пустое) → 200 (дефолт all)", st == 200, (st, err_code(j)))
            else:
                check(f"{label} → 400 invalid_params", st == 400 and err_code(j) == "invalid_params",
                      (st, err_code(j), raw[:120]))

        # favorites + type → 200 (игнор, НЕ ошибка — как годы/order)
        st, j, raw = http(args.base, "/kinorium/lists/favorites?type=movie",
                          args.timeout, auth_cookie=cookie)
        check("favorites?type=movie → 200 (type игнорируется, НЕ 400)", st == 200,
              f"status={st} code={err_code(j)} raw={raw[:120]}")

    # 4. РЕГРЕССИЯ (SC-15): /kinorium/history инвариантен
    print("[8] РЕГРЕССИЯ: GET /kinorium/history (формат инвариантен)")
    st, j, raw = http(args.base, "/kinorium/history?perpage=10", args.timeout, auth_cookie=cookie)
    check("history: HTTP 200", st == 200, f"status={st} raw={raw[:200]}")
    if st == 200 and isinstance(j, dict) and j.get("ok") is True:
        check("history: total/page/perpage — целые",
              is_int(j.get("total")) and is_int(j.get("page")) and is_int(j.get("perpage")),
              {k: j.get(k) for k in ("total", "page", "perpage")})
        check("history: items — список", isinstance(j.get("items"), list), type(j.get("items")).__name__)
        counts = j.get("counts") or {}
        check("history: counts содержит now/done/future/never",
              all(k in counts for k in VALID_STATUSES), list(counts.keys()))
        bad = [i for i in (j.get("items") or [])
               if not (is_int(i.get("movie_id")) and i.get("movie_id") > 0
                       and i.get("status") in VALID_STATUSES
                       and is_int(i.get("timestamp")))]
        check("history: у всех элементов movie_id/status/timestamp", not bad, bad[:2])
    else:
        check("history: ok:true", False, raw[:200])

    # 10. FR-26/FR-27: POST /kinorium/favorite (добавление/удаление из «Любимых фильмов»/
    #     «Любимых сериалов»). READ-ONLY часть — с cookie; WRITE — только с --write (инвариант 5,
    #     авто-restore). kid берутся из scan секции [9] (полный future-список с is_serial).
    print("[10] FR-26/FR-27: favorite — коллекции favorites/favorites_serial")

    # 10a. STATELESS-гейт (без записи): без cookie → 401 (auth-гейт раньше всего)
    st, j, raw = http(args.base, "/kinorium/favorite", args.timeout,
                      method="POST", body={"movie_id": 1, "is_serial": False, "add": True})
    check("favorite без cookie → 401 auth_required", st == 401 and err_code(j) == "auth_required",
          (st, err_code(j), raw[:120]))

    # 10b. Валидация (с cookie, БЕЗ записи — отказ ДО upstream): movie_id=0 / отсутствие → 400
    st, j, raw = http(args.base, "/kinorium/favorite", args.timeout, auth_cookie=cookie,
                      method="POST", body={"movie_id": 0, "is_serial": False, "add": True})
    check("favorite movie_id=0 → 400 invalid_params", st == 400 and err_code(j) == "invalid_params",
          (st, err_code(j), raw[:120]))
    st, j, raw = http(args.base, "/kinorium/favorite", args.timeout, auth_cookie=cookie,
                      method="POST", body={"is_serial": False, "add": True})
    check("favorite без movie_id → 400 invalid_params", st == 400 and err_code(j) == "invalid_params",
          (st, err_code(j), raw[:120]))
    st, j, raw = http(args.base, "/kinorium/favorite", args.timeout, auth_cookie=cookie,
                      method="POST", body={"movie_id": 1, "is_serial": "да", "add": True})
    check("favorite is_serial=строка → 400 invalid_params", st == 400 and err_code(j) == "invalid_params",
          (st, err_code(j), raw[:120]))

    # 10c. READ-ONLY: список favorites_serial (FR-27) — 200 + форма (NFR-8: может быть пуст);
    #      кривой list → 400 (NFR-9)
    st, j, raw = http(args.base, "/kinorium/lists/favorites_serial?page=1&perpage=50",
                      args.timeout, auth_cookie=cookie)
    check_lists_shape("lists/favorites_serial", st, j, raw)
    st, j, raw = http(args.base, "/kinorium/lists/serial_favorites", args.timeout, auth_cookie=cookie)
    check("lists/serial_favorites (кривой list) → 400 invalid_params",
          st == 400 and err_code(j) == "invalid_params", (st, err_code(j), raw[:120]))
    # favorites_serial + годы/order/type → 200 (игнор, как favorites — myCollection без фильтров)
    st, j, raw = http(args.base, "/kinorium/lists/favorites_serial?years_min=2020&order=year&type=movie",
                      args.timeout, auth_cookie=cookie)
    check("lists/favorites_serial?years+order+type → 200 (игнорируются, НЕ 400)", st == 200,
          f"status={st} code={err_code(j)} raw={raw[:120]}")

    if not args.write:
        skip("favorite write-flow (add/remove favorites + favorites_serial)",
             "--write не задан (изменяет коллекции владельца; запуск: --write, авто-restore)")
    else:
        # kid из scan секции [9] (эталонный полный future-список); fallback — страница future
        pool = all_items if ref_ok else ((fut or {}).get("items") or [])
        movie_kid = next((it.get("movie_id") for it in pool if it.get("is_serial") is False), None)
        serial_kid = next((it.get("movie_id") for it in pool if it.get("is_serial") is True), None)
        print(f"  INFO kid для write-flow: movie={movie_kid}, serial={serial_kid}")

        added = []   # [(kid, is_serial)] — для restore в finally (инвариант 5)

        def find_in_list(list_name, kid):
            """Обход страниц lists/<list> (до 5×50): kid есть? → (True|False|None, info)."""
            for p in range(1, 6):
                st_, j_, raw_ = http(args.base, f"/kinorium/lists/{list_name}?page={p}&perpage=50",
                                     args.timeout, auth_cookie=cookie)
                if st_ != 200 or not isinstance(j_, dict):
                    return None, f"lists/{list_name} page={p}: status={st_} raw={raw_[:100]}"
                if by_id(j_.get("items"), kid):
                    return True, ""
                if p * 50 >= (j_.get("total") or 0):
                    return False, ""
            return False, "лимит обхода (5 страниц)"

        def favorite_post(kid, is_serial, add):
            return http(args.base, "/kinorium/favorite", args.timeout, auth_cookie=cookie,
                        method="POST", body={"movie_id": kid, "is_serial": is_serial, "add": add})

        def favorite_flow(kid, is_serial, list_name, label):
            """add → членство → already → remove → отсутствие. Restore-метка ставится СРАЗУ
            после успешного add (исключение посередине → finally удалит)."""
            st_, j_, raw_ = favorite_post(kid, is_serial, True)
            check(f"favorite add {label} → 200 ok:true",
                  st_ == 200 and isinstance(j_, dict) and j_.get("ok") is True, (st_, raw_[:150]))
            if st_ != 200 or not isinstance(j_, dict) or j_.get("ok") is not True:
                return
            added.append((kid, is_serial))   # restore-гарантия до всех проверок ниже
            found, info = find_in_list(list_name, kid)
            check(f"lists/{list_name} содержит kid {kid} после add", found is True, info if info else found)
            st_, j_, raw_ = favorite_post(kid, is_serial, True)
            check(f"favorite add {label} повторный → already:true",
                  st_ == 200 and isinstance(j_, dict) and j_.get("already") is True, (st_, raw_[:150]))
            st_, j_, raw_ = favorite_post(kid, is_serial, False)
            check(f"favorite remove {label} → 200 ok:true",
                  st_ == 200 and isinstance(j_, dict) and j_.get("ok") is True, (st_, raw_[:150]))
            if st_ == 200 and isinstance(j_, dict) and j_.get("ok") is True:
                if (kid, is_serial) in added:
                    added.remove((kid, is_serial))   # удалено — restore больше не нужен
            found, info = find_in_list(list_name, kid)
            check(f"lists/{list_name} НЕ содержит kid {kid} после remove", found is False, info)

        try:
            if movie_kid:
                favorite_flow(movie_kid, False, "favorites", f"movie {movie_kid} → favorites")
            else:
                skip("favorite add movie", "в scan нет ни одного фильма (is_serial=false)")
            if serial_kid:
                favorite_flow(serial_kid, True, "favorites_serial", f"serial {serial_kid} → favorites_serial")
            else:
                skip("favorite add serial", "в scan нет ни одного сериала (is_serial=true)")
        finally:
            # restore (инвариант 5): удалить всё добавленное, если flow упал посередине
            for kid, is_ser in list(added):
                try:
                    favorite_post(kid, is_ser, False)
                    print(f"  INFO restore: kid {kid} удалён из коллекции")
                except Exception as e:
                    print(f"  WARN restore kid {kid} не удался: {type(e).__name__}")

    print(f"== итог: PASS={PASS} FAIL={FAIL} SKIPPED={SKIPPED} ==")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
