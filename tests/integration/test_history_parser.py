#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Интеграционный тест HistoryParser через живой прокси (tasks.md T3.4).

Парсинг result.html getStatusList делает сервер (C#, HistoryParser.cs, contracts §2.4);
офлайн проверить его нельзя (нет DOM/сборки) — поэтому тест только против live-прокси:

  GET /kinorium/history?page=1&perpage=25 →
    - у каждого элемента: movie_id (int>0), status ∈ now|done|future|never,
      timestamp (int), movie_name (строка), rating (int|null), log_id (int|null), is_episode (bool);
    - «Чёрная птица» (2461016) — status=done, rating=9 (эталон реальных данных владельца);
    - фильтр ?status=done возвращает только done-элементы;
    - HTML-entities в movie_name декодированы (нет «&amp;», «&quot;» в подстроках).

Запуск:
    python3 tests/integration/test_history_parser.py [--base http://127.0.0.1:80] [--timeout 15]

STATELESS (25.12.2026): cookie берётся из env KINORIUM_TEST_COOKIE (заголовок
X-Kinorium-Auth). Без переменной тест → SKIPPED (эндпоинт ответит 401 auth_required).

Только stdlib, только GET (read-only). Exit code: 0 — успех/SKIPPED, 1 — провалы.
COOKIE не печатается (NFR-3).
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

PASS = 0
FAIL = 0
VALID_STATUS = ("now", "done", "future", "never")


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  OK   {name}")
    else:
        FAIL += 1
        print(f"  FAIL {name} {('— ' + str(detail)) if detail else ''}")


def get_json(base, path, timeout, cookie=None):
    url = base.rstrip("/") + path
    headers = {
        "User-Agent": "lampa-kinorium-integration/1.0 (read-only)",
        "Accept": "application/json",
    }
    if cookie:
        headers["X-Kinorium-Auth"] = cookie   # значение НЕ печатаем (NFR-3)
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8", "replace"))
        except Exception:
            return e.code, None
    except Exception as e:
        return 0, {"_error": f"{type(e).__name__}: {e}"}


def check_item_shape(items):
    ok = True
    for i, it in enumerate(items):
        problems = []
        if not (isinstance(it.get("movie_id"), int) and it["movie_id"] > 0):
            problems.append(f"movie_id={it.get('movie_id')!r}")
        if it.get("status") not in VALID_STATUS:
            problems.append(f"status={it.get('status')!r}")
        if not isinstance(it.get("timestamp"), int):
            problems.append(f"timestamp={it.get('timestamp')!r}")
        if not isinstance(it.get("movie_name"), str) or not it.get("movie_name"):
            problems.append(f"movie_name={it.get('movie_name')!r}")
        if it.get("rating") is not None and not isinstance(it.get("rating"), int):
            problems.append(f"rating={it.get('rating')!r}")
        if it.get("log_id") is not None and not isinstance(it.get("log_id"), int):
            problems.append(f"log_id={it.get('log_id')!r}")
        if not isinstance(it.get("is_episode"), bool):
            problems.append(f"is_episode={it.get('is_episode')!r}")
        if problems:
            ok = False
            print(f"  FAIL элемент[{i}] ({it.get('movie_name')}): {', '.join(problems)}")
    if ok:
        check("структура всех элементов истории", True)
    else:
        check("структура всех элементов истории", False)


def main():
    ap = argparse.ArgumentParser(description="тест HistoryParser через /kinorium/history (read-only)")
    ap.add_argument("--base", default="http://127.0.0.1:80")
    ap.add_argument("--timeout", type=int, default=15)
    args = ap.parse_args()

    cookie = os.environ.get("KINORIUM_TEST_COOKIE", "").strip()

    print(f"== test_history_parser: {args.base} (cookie из env: {'да' if cookie else 'НЕТ'}) ==")

    if not cookie:
        print("SKIPPED: stateless-авторизация — требуется env KINORIUM_TEST_COOKIE "
              "(cookie устройства в заголовке X-Kinorium-Auth).")
        return 0

    st, j = get_json(args.base, "/kinorium/history?page=1&perpage=25", args.timeout, cookie)
    check("history: HTTP 200", st == 200, f"status={st} j={str(j)[:200]}")
    if not (isinstance(j, dict) and j.get("ok") is True):
        print("== итог: FAIL (нет ответа прокси; задеплоен ли модуль? валидна ли KINORIUM_TEST_COOKIE?) ==")
        return 1

    items = j.get("items") or []
    check("history: items непустой (у владельца есть история)", len(items) > 0, f"len={len(items)}")
    check_item_shape(items)

    # «Чёрная птица» — эталон (реальные данные, фикстура history_fragment.html)
    chornaya = next((i for i in items if i.get("movie_id") == 2461016), None)
    check("«Чёрная птица» (2461016) в истории", chornaya is not None)
    if chornaya:
        check("«Чёрная птица» status=done", chornaya.get("status") == "done", chornaya.get("status"))
        check("«Чёрная птица» rating=9", chornaya.get("rating") == 9, chornaya.get("rating"))
        check("«Чёрная птица» movie_name=«Чёрная птица»",
              (chornaya.get("movie_name") or "").strip() == "Чёрная птица", chornaya.get("movie_name"))

    # entities декодированы: в именах не должно быть сырых сущностей
    raw_entities = [i.get("movie_name") for i in items
                    if isinstance(i.get("movie_name"), str) and ("&amp;" in i["movie_name"] or "&quot;" in i["movie_name"] or "&#" in i["movie_name"])]
    check("movie_name без сырых HTML-entities", not raw_entities, raw_entities[:3])

    # фильтр status=done
    st, j2 = get_json(args.base, "/kinorium/history?page=1&perpage=25&status=done", args.timeout, cookie)
    check("history?status=done: HTTP 200", st == 200, st)
    if isinstance(j2, dict) and j2.get("ok") is True:
        items2 = j2.get("items") or []
        bad = [i for i in items2 if i.get("status") != "done"]
        check("фильтр status=done: только done-элементы", not bad, bad[:2])

    # неизвестный status → 400 invalid_params (валидация после auth-гейта — с cookie)
    st, j3 = get_json(args.base, "/kinorium/history?status=bogus", args.timeout, cookie)
    code = ((j3 or {}).get("error") or {}).get("code") if isinstance(j3, dict) else None
    check("history?status=bogus → 400 invalid_params", st == 400 and code == "invalid_params", (st, code))

    print(f"== итог: PASS={PASS} FAIL={FAIL} ==")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())