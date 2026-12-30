#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Интеграционный тест POST /kinorium/login (вход по email/паролю).

РЕЖИМ 1 — read-only по умолчанию (безопасно: историю НЕ меняет; stateless — сервер
  в принципе ничего не хранит, auth.json не используется):
  1. POST /kinorium/login с пустым телом        → 400 invalid_params;
  2. POST /kinorium/login с невалидным email    → 400 invalid_params;
  3. POST /kinorium/login с пустым паролем      → 400 invalid_params;
  4. POST /kinorium/login с заведомо неверным
     паролем (test@example.com / 'wrong')       → 401 auth_failed (или confirm_email)
       ЛИБО 5xx upstream (502/504) — ГЛАВНОЕ: НЕ 500 и НЕ 200 ok:true.
     (429 rate_limited тоже принимается: тест гоняют повторно в пределах
      10-минутного окна — это штатная защита, а не дефект.)

РЕЖИМ 2 — --live-login (opt-in, stateless: сервер ничего не хранит):
  настоящий вход с паролем из окружения KINORIUM_LOGIN_EMAIL / KINORIUM_LOGIN_PASSWORD
  (НИКОГДА не передавать пароль в аргументах/репозиторий — только env-переменные);
  проверка: 200 ok:true + auth (непустая urlencoded-строка — cookie устройства) +
  fingerprint (8 hex); затем тот же cookie в заголовке X-Kinorium-Auth на
  /kinorium/history → 200 (cookie реально работает). Значение cookie НЕ печатается.
  Вход создаёт новую сессию Кинориума для аккаунта (на сервере Lampa ничего не меняется).

Запуск (на VM после деплоя):
    python3 tests/integration/test_login.py [--base http://127.0.0.1:80] [--timeout 20]
    KINORIUM_LOGIN_EMAIL=... KINORIUM_LOGIN_PASSWORD=... \
        python3 tests/integration/test_login.py --live-login

Только stdlib (urllib). Пароль не печатается и не логируется (NFR-3).
Exit code: 0 — все проверки прошли/SKIPPED, 1 — есть провалы.
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

PASS = 0
FAIL = 0

FAKE_EMAIL = "test@example.com"   # RFC 2606: зарезервированный домен, аккаунта не существует
FAKE_PASSWORD = "wrong"           # заведомо неверный пароль (фиктивный, не секрет)


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  OK   {name}")
    else:
        FAIL += 1
        print(f"  FAIL {name} {('— ' + str(detail)) if detail else ''}")


def post_login(base, body, timeout):
    """POST /kinorium/login (JSON) → (status, parsed_json_or_None, raw_text).

    Пароль НЕ печатается: в detail уходит только status и код ошибки ответа.
    """
    url = base.rstrip("/") + "/kinorium/login"
    data = body if isinstance(body, (bytes, str)) else json.dumps(body)
    if isinstance(data, str):
        data = data.encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST", headers={
        "User-Agent": "lampa-kinorium-integration/1.0 (login-test)",
        "Accept": "application/json",
        "Content-Type": "application/json; charset=utf-8",
    })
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


def get_json(base, path, timeout):
    url = base.rstrip("/") + path
    req = urllib.request.Request(url, headers={
        "User-Agent": "lampa-kinorium-integration/1.0 (login-test)",
        "Accept": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        status = e.code
    except Exception as e:
        return 0, None, f"{type(e).__name__}: {e}"
    try:
        return status, json.loads(raw), raw
    except Exception:
        return status, None, raw


def get_json_hdr(base, path, auth_cookie, timeout):
    """GET с заголовком X-Kinorium-Auth (cookie НЕ печатается)."""
    url = base.rstrip("/") + path
    req = urllib.request.Request(url, headers={
        "User-Agent": "lampa-kinorium-integration/1.0 (login-test)",
        "Accept": "application/json",
        "X-Kinorium-Auth": auth_cookie,
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        status = e.code
    except Exception as e:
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
    ap = argparse.ArgumentParser(description="интеграционный тест POST /kinorium/login")
    ap.add_argument("--base", default="http://127.0.0.1:80", help="база прокси (default: %(default)s)")
    ap.add_argument("--timeout", type=int, default=20, help="таймаут запроса, сек (default: %(default)s)")
    ap.add_argument("--live-login", action="store_true",
                    help="настоящий вход (env KINORIUM_LOGIN_EMAIL/KINORIUM_LOGIN_PASSWORD); "
                         "выполняет реальный вход и проверяет ответ (сервер ничего не пишет — "
                         "stateless). По умолчанию — SKIPPED")
    args = ap.parse_args()

    print(f"== test_login: {args.base} ==")

    if not args.live_login:
        # ── режим 1: read-only проверки (историю и сервер не меняет; stateless) ──
        print("[1] Пустое тело запроса → 400")
        st, j, raw = post_login(args.base, b"", args.timeout)
        check("POST с пустым телом → 400", st == 400, f"status={st} raw={str(raw)[:150]}")
        check("пустое тело → invalid_params", err_code(j) == "invalid_params", err_code(j))

        st, j, raw = post_login(args.base, {}, args.timeout)
        check("POST с {} → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))

        print("[2] Невалидный email → 400")
        st, j, raw = post_login(args.base, {"email": "not-an-email", "password": "x"}, args.timeout)
        check("email без @ → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))

        st, j, raw = post_login(args.base, {"email": "", "password": "x"}, args.timeout)
        check("пустой email → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))

        print("[3] Пустой пароль → 400")
        st, j, raw = post_login(args.base, {"email": FAKE_EMAIL, "password": ""}, args.timeout)
        check("пустой password → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))

        st, j, raw = post_login(args.base, {"email": FAKE_EMAIL}, args.timeout)
        check("password отсутствует → 400 invalid_params", st == 400 and err_code(j) == "invalid_params", (st, err_code(j)))

        print("[4] Заведомо неверный пароль → 401 auth_failed (или 5xx upstream; НЕ 500, НЕ 200 ok:true)")
        st, j, raw = post_login(args.base, {"email": FAKE_EMAIL, "password": FAKE_PASSWORD}, args.timeout)
        ok_401 = st == 401 and err_code(j) in ("auth_failed", "confirm_email")
        ok_5xx = st in (502, 504) and err_code(j) in ("upstream_error", "upstream_timeout")
        ok_429 = st == 429 and err_code(j) == "rate_limited"
        check("неверный пароль → допустимый исход: 401 auth_failed/confirm_email | 502/504 | 429",
              ok_401 or ok_5xx or ok_429,
              (st, err_code(j), str(raw)[:150]))
        check("ГЛАВНОЕ: НЕ 500 internal_error", st != 500, st)
        check("ГЛАВНОЕ: НЕ 200 ok:true (вход с неверным паролем не должен «приниматься»)",
              not (st == 200 and isinstance(j, dict) and j.get("ok") is True), (st, str(raw)[:150]))

        print(f"== итог: PASS={PASS} FAIL={FAIL} ==")
        return 0 if FAIL == 0 else 1

    # ── режим 2: --live-login (stateless: сервер ничего не хранит) ──
    email = os.environ.get("KINORIUM_LOGIN_EMAIL", "").strip()
    password = os.environ.get("KINORIUM_LOGIN_PASSWORD", "")
    if not email or not password:
        print("  FAIL --live-login требует env KINORIUM_LOGIN_EMAIL и KINORIUM_LOGIN_PASSWORD "
              "(не аргументы командной строки!)")
        return 1

    print("[live] Настоящий вход (сервер НЕ хранит cookie — она вернётся только этому процессу)")
    st, j, raw = post_login(args.base, {"email": email, "password": password}, args.timeout)
    check("live: HTTP 200", st == 200, f"status={st} raw={str(raw)[:150]}")
    check("live: ok:true", isinstance(j, dict) and j.get("ok") is True, str(raw)[:150])

    auth = j.get("auth") if isinstance(j, dict) else None
    fp = j.get("fingerprint") if isinstance(j, dict) else None
    # ВАЖНО: значение cookie НЕ печатаем (секрет) — только тип/длина
    check("live: auth — непустая строка (cookie устройства)",
          isinstance(auth, str) and len(auth) > 10, f"type={type(auth).__name__} len={len(auth) if isinstance(auth, str) else '-'}")
    check("live: auth — urlencoded JSON (%7B…)", isinstance(auth, str) and auth.startswith("%7B"),
          (auth[:6] + "…") if isinstance(auth, str) else auth)
    check("live: fingerprint — 8 hex", isinstance(fp, str) and len(fp) == 8, fp)

    if isinstance(auth, str) and auth.startswith("%7B"):
        # cookie работает: data-эндпоинт с заголовком X-Kinorium-Auth → 200 (не 401)
        print("[live] data-эндпоинт с полученной cookie (X-Kinorium-Auth)")
        st, j, raw = get_json_hdr(args.base, "/kinorium/history?perpage=5", auth, args.timeout)
        check("history с cookie: НЕ 401 auth_required", st != 401, st)
        check("history с cookie: HTTP 200", st == 200, f"status={st} code={err_code(j)}")
        check("history с cookie: ok:true", isinstance(j, dict) and j.get("ok") is True, str(j)[:150])
    else:
        print("  SKIP: cookie не получена — data-проверка пропущена")

    print(f"== итог: PASS={PASS} FAIL={FAIL} ==")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())