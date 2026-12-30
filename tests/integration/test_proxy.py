#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Интеграционный тест read-only: прокси /kinorium/* против live-Lampac (stateless-режим).

Проверяет (spec SC-1…SC-4 + формат ошибок contracts §1.2 + stateless-гейт §1.3):
  1. GET /kinorium/health          → 200, ok:true, версия/upstream/кэши; ПОЛЕ auth УБРАНО;
  2. STATELESS-гейт: запросы БЕЗ заголовка X-Kinorium-Auth → 401 auth_required
     (search, movie, history, POST status) — формат ошибки contracts §1.2;
  3. С заголовком X-Kinorium-Auth из env KINORIUM_TEST_COOKIE (cookie владельца;
     В РЕПОЗИТОРИЙ НЕ КЛАСТЬЯ — только переменная окружения при запуске):
     - GET /kinorium/search?str=Видеть  → 200, id 1681187, kr 7.0 (SC-2);
     - GET /kinorium/movie/1681187      → 200, ratings.kr ≈ 7.0 (SC-3);
     - GET /kinorium/history?perpage=10 → 200, «Чёрная птица» done/9 (SC-4);
     - формат ошибок 400 invalid_params (валидация после auth-гейта).
     БЕЗ переменной окружения — эти проверки SKIPPED (пункт 2 выполняется всегда).

Запуск (на VM после деплоя):
    python3 tests/integration/test_proxy.py [--base http://127.0.0.1:80] [--timeout 15]
    KINORIUM_TEST_COOKIE='%7B%22email%22...' python3 tests/integration/test_proxy.py

Только stdlib (urllib), pip-зависимостей нет. НИКАКИХ write-вызовов: все запросы GET
(POST status проверяется ТОЛЬКО без cookie → 401, запись не выполняется).
Exit code: 0 — все проверки прошли, 1 — есть провалы.
COOKIE/секреты не печатаются (NFR-3).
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
    """
    url = base.rstrip("/") + path
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "User-Agent": "lampa-kinorium-integration/1.0 (read-only)",
        "Accept": "application/json",
    }
    if auth_cookie:
        headers["X-Kinorium-Auth"] = auth_cookie
    if data is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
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


def err_code(j):
    if isinstance(j, dict):
        err = j.get("error")
        if isinstance(err, dict):
            return err.get("code")
    return None


def main():
    ap = argparse.ArgumentParser(description="read-only интеграционный тест /kinorium/* (stateless)")
    ap.add_argument("--base", default="http://127.0.0.1:80", help="база прокси (default: %(default)s)")
    ap.add_argument("--timeout", type=int, default=15, help="таймаут запроса, сек (default: %(default)s)")
    args = ap.parse_args()

    cookie = os.environ.get("KINORIUM_TEST_COOKIE", "").strip()

    print(f"== test_proxy: {args.base} (stateless; cookie из env: {'да' if cookie else 'НЕТ'}) ==")

    # 1. health (SC-1) — публичный, auth больше не содержит
    print("[1] GET /kinorium/health")
    st, j, raw = http(args.base, "/kinorium/health", args.timeout)
    check("health: HTTP 200", st == 200, f"status={st} raw={raw[:200]}")
    check("health: ok:true", isinstance(j, dict) and j.get("ok") is True, raw[:200])
    if isinstance(j, dict):
        check("health: version", isinstance(j.get("version"), str) and j["version"], j.get("version"))
        check("health: поле auth УБРАНО (stateless)", "auth" not in j, list(j.keys()))
        check("health: auth_fingerprint УБРАН (stateless)", "auth_fingerprint" not in j, list(j.keys()))
        up = j.get("upstream")
        check("health: upstream ∈ {ok,degraded,timeout,not_checked,unknown}",
              up in ("ok", "degraded", "timeout", "not_checked", "unknown"), up)
        cache = j.get("cache")
        check("health: cache {search,movie,history}", isinstance(cache, dict)
              and all(k in cache for k in ("search", "movie", "history")), cache)
        if up != "ok":
            print(f"  WARN upstream={up} — первый вызов health ещё не завершил фоновую проверку (TTL 5 мин); "
                  f"повторите через минуту")

    # 2. STATELESS-гейт: без X-Kinorium-Auth → 401 auth_required (запись не выполняется)
    print("[2] Без заголовка X-Kinorium-Auth → 401 auth_required")
    st, j, raw = http(args.base, "/kinorium/search?str=%D0%92%D0%B8%D0%B4%D0%B5%D1%82%D1%8C&limit=5", args.timeout)
    check("search без cookie → 401", st == 401, f"status={st} raw={raw[:150]}")
    check("search без cookie → auth_required", err_code(j) == "auth_required", err_code(j))
    check("ошибка: ok:false + error.message", isinstance(j, dict) and j.get("ok") is False
          and isinstance((j.get("error") or {}).get("message"), str), raw[:150])

    st, j, raw = http(args.base, "/kinorium/movie/1681187", args.timeout)
    check("movie без cookie → 401 auth_required", st == 401 and err_code(j) == "auth_required", (st, err_code(j)))

    st, j, raw = http(args.base, "/kinorium/history?perpage=5", args.timeout)
    check("history без cookie → 401 auth_required", st == 401 and err_code(j) == "auth_required", (st, err_code(j)))

    # POST status БЕЗ cookie — только проверка гейта (401), запись не выполняется
    st, j, raw = http(args.base, "/kinorium/status", args.timeout, method="POST",
                      body={"movie_id": 1681187, "status": "done"})
    check("POST status без cookie → 401 auth_required (запись не выполнена)",
          st == 401 and err_code(j) == "auth_required", (st, err_code(j)))

    st, j, raw = http(args.base, "/kinorium/status/delete/1681187", args.timeout, method="POST")
    check("POST status/delete без cookie → 401 auth_required", st == 401 and err_code(j) == "auth_required", (st, err_code(j)))

    # login НЕ требует авторизации (это способ её получить) — проверяем только валидацию
    st, j, raw = http(args.base, "/kinorium/login", args.timeout, method="POST", body={})
    check("login без cookie → НЕ 401 (эндпоинт публичный, валидация 400)", st == 400, (st, err_code(j)))

    if not cookie:
        print("[3-5] Data-проверки с cookie — SKIPPED (выставьте env KINORIUM_TEST_COOKIE при запуске)")
        skip("SC-2 search / SC-3 movie / SC-4 history с X-Kinorium-Auth",
             "KINORIUM_TEST_COOKIE не задан")
        print(f"== итог: PASS={PASS} FAIL={FAIL} SKIPPED={SKIPPED} ==")
        return 0 if FAIL == 0 else 1

    # 3. search «Видеть» (SC-2) — с cookie владельца
    print("[3] GET /kinorium/search?str=Видеть (с X-Kinorium-Auth)")
    q = urllib.parse.quote("Видеть")
    st, j, raw = http(args.base, f"/kinorium/search?str={q}&limit=5", args.timeout, auth_cookie=cookie)
    check("search: HTTP 200", st == 200, f"status={st} raw={raw[:200]}")
    see = None
    if isinstance(j, dict) and j.get("ok") is True:
        items = j.get("items") or []
        check("search: items — список", isinstance(items, list) and len(items) > 0, f"len={len(items) if isinstance(items, list) else items}")
        for it in items if isinstance(items, list) else []:
            if it.get("id") == 1681187:
                see = it
                break
        check("search: найдён id=1681187 («Видеть»)", see is not None,
              [i.get("id") for i in (items if isinstance(items, list) else [])])
        if see:
            check("search: name=«Видеть»", see.get("name") == "Видеть", see.get("name"))
            check("search: is_serial=true (сериал)", see.get("is_serial") is True, see.get("is_serial"))
            kr = see.get("rating_kr")
            check("search: rating_kr ≈ 7.0", kr is not None and abs(float(kr) - 7.0) < 0.05, kr)
            check("search: year=2019", see.get("year") == 2019, see.get("year"))
        # персоны не должны попадать в выдачу
        check("search: нет mixtype=persona", all(i.get("mixtype") != "persona" for i in (items if isinstance(items, list) else [])))
    else:
        check("search: ok:true (cookie валидна?)", False, raw[:200])

    # 4. movie/1681187 (SC-3)
    print("[4] GET /kinorium/movie/1681187 (с X-Kinorium-Auth)")
    st, j, raw = http(args.base, "/kinorium/movie/1681187", args.timeout, auth_cookie=cookie)
    check("movie: HTTP 200", st == 200, f"status={st} raw={raw[:200]}")
    if isinstance(j, dict) and j.get("ok") is True:
        movie = j.get("movie") or {}
        check("movie: id=1681187", movie.get("id") == 1681187, movie.get("id"))
        ratings = movie.get("ratings") or {}
        kr = (ratings.get("kr") or {}).get("rating")
        check("movie: ratings.kr ≈ 7.0", kr is not None and abs(float(kr) - 7.0) < 0.05, kr)
        check("movie: есть imdb/kp (могут быть null — не падать)",
              "imdb" in ratings and "kp" in ratings, list(ratings.keys()))

        # Типы rating/cnt у всех блоков (в т.ч. mc/future): int, float или числовая строка —
        # валидны оба варианта upstream (ParseDecimal на сервере покрывает строку и число).
        def rating_ok(v):
            if v is None:
                return True
            if isinstance(v, bool):
                return False
            if isinstance(v, (int, float)):
                return True
            if isinstance(v, str):
                try:
                    float(v)
                    return True
                except ValueError:
                    return False
            return False

        for rk in ("kr", "imdb", "kp", "future", "mc"):
            blk = ratings.get(rk)
            ok = blk is None or (isinstance(blk, dict)
                                 and rating_ok(blk.get("rating"))
                                 and rating_ok(blk.get("cnt")))
            check(f"movie: ratings.{rk} — rating/cnt тип валиден (int/float/str/null)", ok, blk)
        # user-блок: обогащается прокси из user-map Search. Ждём его ТОЛЬКО если cookie
        # владельца (у владельца ТОЧНО status=done/rating=9 на «Видеть»). Если блок user
        # отсутствует ВЕЦЕЛОМ — INFO (cookie может быть не владельца); если есть, но
        # status/rating не совпадают — FAIL (регрессия обогащения).
        u = movie.get("user")
        if u is None:
            print("  INFO movie.user=null — блок пользователя пуст (cookie не владельца или сессия протухла?)")
        else:
            check("movie/1681187: user.status == 'done'", u.get("status") == "done", u)
            check("movie/1681187: user.rating == 9", u.get("rating") == 9, u)
    else:
        check("movie: ok:true", False, raw[:200])

    # 5. history (SC-4)
    print("[5] GET /kinorium/history?perpage=10 (с X-Kinorium-Auth)")
    st, j, raw = http(args.base, "/kinorium/history?perpage=10", args.timeout, auth_cookie=cookie)
    check("history: HTTP 200", st == 200, f"status={st} raw={raw[:200]}")
    if isinstance(j, dict) and j.get("ok") is True:
        items = j.get("items") or []
        check("history: items — список", isinstance(items, list), type(items).__name__)
        check("history: total/page/perpage — числа",
              isinstance(j.get("total"), int) and isinstance(j.get("page"), int) and isinstance(j.get("perpage"), int),
              {k: j.get(k) for k in ("total", "page", "perpage")})
        counts = j.get("counts") or {}
        check("history: counts содержит now/done/future/never",
              all(k in counts for k in ("now", "done", "future", "never")), list(counts.keys()))
        # структура каждого элемента (T3.4)
        bad = [i for i in items if not (isinstance(i.get("movie_id"), int) and i.get("movie_id") > 0
                                        and i.get("status") in ("now", "done", "future", "never")
                                        and isinstance(i.get("timestamp"), int))]
        check("history: у всех элементов movie_id/status/timestamp", not bad, bad[:2])
        # «Чёрная птица» done/9 (SC-4) — эталон данных ВЛАДЕЛЬЦА cookie
        chornaya = next((i for i in items if i.get("movie_id") == 2461016), None)
        if chornaya is None and isinstance(items, list):
            # могла не попасть в первую страницу perpage=10 — пробуем page=2
            st2, j2, _ = http(args.base, "/kinorium/history?perpage=25&page=2", args.timeout, auth_cookie=cookie)
            if isinstance(j2, dict) and j2.get("ok"):
                chornaya = next((i for i in (j2.get("items") or []) if i.get("movie_id") == 2461016), None)
        check("history: «Чёрная птица» (2461016) найдена (cookie владельца)", chornaya is not None)
        if chornaya:
            check("history: «Чёрная птица» status=done", chornaya.get("status") == "done", chornaya.get("status"))
            check("history: «Чёрная птица» rating=9", chornaya.get("rating") == 9, chornaya.get("rating"))
            check("history: movie_name не пустой", bool(chornaya.get("movie_name")), chornaya.get("movie_name"))
    else:
        check("history: ok:true", False, raw[:200])

    # 6. Формат ошибок 400 (валидация ПОСЛЕ auth-гейта — с cookie)
    print("[6] Формат ошибок (с cookie)")
    st, j, raw = http(args.base, "/kinorium/search", args.timeout, auth_cookie=cookie)
    check("search без str → 400", st == 400, st)
    check("search без str → invalid_params", err_code(j) == "invalid_params", err_code(j))

    st, j, raw = http(args.base, "/kinorium/history?perpage=0", args.timeout, auth_cookie=cookie)
    check("history perpage=0 → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))

    st, j, raw = http(args.base, "/kinorium/movie/abc", args.timeout, auth_cookie=cookie)
    check("movie/abc → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))

    print(f"== итог: PASS={PASS} FAIL={FAIL} SKIPPED={SKIPPED} ==")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())