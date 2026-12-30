#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Write-тест прокси /kinorium/status с ОБЯЗАТЕЛЬНЫМ restore (tasks.md T3.5, spec SC-5).

ВНИМАНИЕ: тест ИЗМЕНЯЕТ реальную историю Кинориума (статус на фильме «Видеть»,
id 1681187) от имени аккаунта cookie и восстанавливает её. По умолчанию — SKIPPED.

STATELESS (25.12.2026): cookie берётся из env KINORIUM_TEST_COOKIE и передаётся
в заголовке X-Kinorium-Auth каждого запроса (значение НЕ печатается). БЕЗ этой
переменной --write → SKIPPED (data-эндпоинты ответят 401 auth_required).

Запуск (только осознанно, после ревью):
    KINORIUM_TEST_COOKIE='%7B%22email%22...' \
        python3 tests/integration/test_status_write.py --write [--base http://127.0.0.1:80]

Алгоритм (restore обязателен в любом случае, включая ошибки):
  0. safety-проверки БЕЗ записи: POST без status/rating → 400 invalid_params;
     POST с rating=11 → 400; POST c season → 400 (v1 не поддерживает);
  1. GET /kinorium/movie/1681187 → сохранить исходный user.status/user.rating;
  2. POST /kinorium/status {movie_id:1681187, status:'future'} → ok:true;
  3. GET movie → сверить: user.status == 'future';
  4. RESTORE:
     - если исходный статус был → POST {status: orig, rating: orig.rating};
     - если исходного статуса не было → POST /kinorium/status/delete/1681187;
  5. финальная сверка: user.status/rating == исходным.

Примечание: upstream setStatus — upsert по movie_id (новый log_id); после restore
текущий статус/оценка совпадают с исходными, но в логе истории может остаться
запись о промежуточном изменении (это поведение upstream, не теста).

Только stdlib. Exit code: 0 — успех/SKIPPED, 1 — провал.
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

PASS = 0
FAIL = 0
TEST_MOVIE_ID = 1681187  # «Видеть»/See — тестовый фильм из спеки
TEST_STATUS = "future"   # заведомо отличный от 'done' статус для промежуточной записи


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  OK   {name}")
    else:
        FAIL += 1
        print(f"  FAIL {name} {('— ' + str(detail)) if detail else ''}")


def call(base, method, path, body=None, timeout=20, cookie=None):
    url = base.rstrip("/") + path
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "User-Agent": "lampa-kinorium-integration/1.0 (write-test)",
        "Accept": "application/json",
        "Content-Type": "application/json; charset=utf-8" if data else "application/json",
    }
    if cookie:
        headers["X-Kinorium-Auth"] = cookie   # значение НЕ печатаем (NFR-3)
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        status = e.code
    except Exception as e:
        return 0, {"_error": f"{type(e).__name__}: {e}"}
    try:
        return status, json.loads(raw)
    except Exception:
        return status, {"_raw": raw[:300]}


def err_code(j):
    if isinstance(j, dict):
        err = j.get("error")
        if isinstance(err, dict):
            return err.get("code")
    return None


def get_user_state(base, timeout, cookie):
    """(status, rating) из user-блока карточки; (None, None) если блока нет."""
    st, j = call(base, "GET", f"/kinorium/movie/{TEST_MOVIE_ID}", timeout=timeout, cookie=cookie)
    if not (st == 200 and isinstance(j, dict) and j.get("ok")):
        return None, None, (st, j)
    user = (j.get("movie") or {}).get("user") or {}
    return user.get("status"), user.get("rating"), (st, j)


def main():
    ap = argparse.ArgumentParser(description="write-тест /kinorium/status с restore (opt-in)")
    ap.add_argument("--base", default="http://127.0.0.1:80")
    ap.add_argument("--timeout", type=int, default=20)
    ap.add_argument("--write", action="store_true",
                    help="выполнить write-шаг (иначе тест SKIPPED); требует env KINORIUM_TEST_COOKIE")
    args = ap.parse_args()

    cookie = os.environ.get("KINORIUM_TEST_COOKIE", "").strip()

    print(f"== test_status_write: {args.base} (movie {TEST_MOVIE_ID}; cookie из env: {'да' if cookie else 'НЕТ'}) ==")

    if not args.write:
        print("SKIPPED: write-тест выключен по умолчанию. Запуск: --write (изменяет и "
              "восстанавливает реальную историю Кинориума).")
        return 0

    if not cookie:
        print("SKIPPED: --write требует env KINORIUM_TEST_COOKIE (stateless-авторизация: "
              "cookie устройства в заголовке X-Kinorium-Auth). Данные НЕ изменены.")
        return 0

    # 0. safety-проверки валидации (без записи в историю)
    print("[0] Валидация (запись не выполняется)")
    st, j = call(args.base, "POST", "/kinorium/status", {"movie_id": TEST_MOVIE_ID}, args.timeout, cookie)
    check("POST без status/rating → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))
    st, j = call(args.base, "POST", "/kinorium/status", {"movie_id": TEST_MOVIE_ID, "rating": 11}, args.timeout, cookie)
    check("POST rating=11 → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))
    st, j = call(args.base, "POST", "/kinorium/status", {"movie_id": TEST_MOVIE_ID, "status": "done", "season": 1}, args.timeout, cookie)
    check("POST season → 400 invalid_params (v1)", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))

    # 1. исходное состояние
    print("[1] Исходное состояние")
    orig_status, orig_rating, dbg = get_user_state(args.base, args.timeout, cookie)
    check("GET movie до теста", dbg[0] == 200, dbg)
    print(f"  INFO исходный user-блок: status={orig_status!r} rating={orig_rating!r}")

    restored = False
    try:
        # 2. write
        print(f"[2] POST status={TEST_STATUS}")
        st, j = call(args.base, "POST", "/kinorium/status",
                     {"movie_id": TEST_MOVIE_ID, "status": TEST_STATUS}, args.timeout, cookie)
        check("POST → 200 ok:true", st == 200 and isinstance(j, dict) and j.get("ok") is True, (st, str(j)[:200]))

        # 3. сверка
        print("[3] Сверка после записи")
        status, rating, dbg = get_user_state(args.base, args.timeout, cookie)
        check(f"user.status == {TEST_STATUS!r}", status == TEST_STATUS, (status, dbg[0]))
    finally:
        # 4. RESTORE — в любом случае (даже если шаги выше упали)
        print("[4] Restore исходного состояния")
        try:
            if orig_status is not None:
                body = {"movie_id": TEST_MOVIE_ID, "status": orig_status}
                if orig_rating:
                    body["rating"] = orig_rating
                st, j = call(args.base, "POST", "/kinorium/status", body, args.timeout, cookie)
                check("restore POST → 200 ok:true", st == 200 and isinstance(j, dict) and j.get("ok") is True, (st, str(j)[:200]))
            else:
                st, j = call(args.base, "POST", f"/kinorium/status/delete/{TEST_MOVIE_ID}", timeout=args.timeout, cookie=cookie)
                check("restore status/delete → 200 ok:true", st == 200 and isinstance(j, dict) and j.get("ok") is True, (st, str(j)[:200]))
            restored = True
        except Exception as e:
            print(f"  FAIL restore threw: {e}")

        # 5. финальная сверка
        if restored:
            status, rating, dbg = get_user_state(args.base, args.timeout, cookie)
            check("финальный user.status == исходному", status == orig_status, (status, orig_status))
            if orig_rating:
                check("финальный user.rating == исходному", rating == orig_rating, (rating, orig_rating))
            print(f"  INFO финальный user-блок: status={status!r} rating={rating!r}")

    print(f"== итог: PASS={PASS} FAIL={FAIL} ==")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())