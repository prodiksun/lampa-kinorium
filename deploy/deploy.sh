#!/usr/bin/env bash
#
# deploy.sh — деплой lampa-kinorium в /opt/lampac (VM 192.168.88.243).
# Запускает координатор/ops ПОСЛЕ ревью. Dev НЕ запускает (tasks.md §0).
#
# Шаги (tasks.md T4.1; stateless-ревизия 25.12.2026):
#   1) server/kinorium/* → /opt/lampac/mods/kinorium/ (legacy auth.json НЕ трогать —
#      модуль его больше не читает; координатор удаляет файл вручную после деплоя);
#   2) client/kinorium.js → /opt/lampac/plugins/kinorium.js + сброс кэша /lampac/cache/static/59
#      (ВСЕГДА, не только при изменении extensions.json — D1-ревью 25.12.2026);
#   3) идемпотентная запись в plugins/extensions.json (секция «Разное»);
#   4) идемпотентная правка config/init.conf: секция "Kinorium" + запись LampaWeb.customPlugins;
#   5) docker compose restart lampac — если менялись файлы модуля или init.conf;
#   6) проверки: логи (compilation/loaded module), curl health, tests/integration/test_proxy.py;
#   7) git в /opt/lampac: commit (автор из env KINORIUM_GIT_NAME/KINORIUM_GIT_EMAIL) + push origin HEAD (пропуск: SKIP_GIT=1 или --no-git);
#   8) OK + напоминание про tests/SMOKE.md.
#
# Скрипт идемпотентен: повторный запуск не создаёт дублей в extensions.json/init.conf.
# Откат — plan.md §5 (и tests/SMOKE.md §7).
#
set -euo pipefail

# --- параметры/окружение ---
LAMPAC_DIR="${LAMPAC_DIR:-/opt/lampac}"
PROJECT_DIR="${PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
CONTAINER="${CONTAINER:-lampac}"
SKIP_GIT="${SKIP_GIT:-0}"
for arg in "$@"; do
  case "$arg" in
    --no-git) SKIP_GIT=1 ;;
    -h|--help) grep -E '^#( |$)' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Неизвестный аргумент: $arg" >&2; exit 2 ;;
  esac
done

MOD_SRC="${PROJECT_DIR}/server/kinorium"
PLUGIN_SRC="${PROJECT_DIR}/client/kinorium.js"
MOD_DST="${LAMPAC_DIR}/mods/kinorium"
PLUGIN_DST="${LAMPAC_DIR}/plugins/kinorium.js"
EXTENSIONS="${LAMPAC_DIR}/plugins/extensions.json"
INIT_CONF="${LAMPAC_DIR}/config/init.conf"
# (GITIGNORE-правило mods/kinorium/auth.json уже есть в /opt/lampac/.gitignore с первого
#  деплоя — stateless-ревизия больше не правит .gitignore; строка безвредна)

NEEDS_RESTART=0   # рестарт при изменении модуля/init.conf (AGENT.md lampac §3)
CHANGED=0

log()  { printf '\033[1;32m[kinium-deploy]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[kinium-deploy][WARN]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[kinium-deploy][FAIL]\033[0m %s\n' "$*" >&2; exit 1; }

command -v python3 >/dev/null || die "python3 не найден"
[ -d "$LAMPAC_DIR" ] || die "нет каталога $LAMPAC_DIR"
[ -d "$MOD_SRC" ] || die "нет каталога $MOD_SRC"
[ -f "$PLUGIN_SRC" ] || die "нет файла $PLUGIN_SRC"
docker ps --format '{{.Names}}' | grep -qx "$CONTAINER" || die "контейнер $CONTAINER не запущен"

log "Старт: проект=${PROJECT_DIR} → lampac=${LAMPAC_DIR}"

# --- 1. модуль → mods/kinorium ---
mkdir -p "$MOD_DST"
shopt -s nullglob
for f in "$MOD_SRC"/*; do
  base="$(basename "$f")"
  # страховка: legacy-секреты в источник класть нельзя (stateless: сервер cookie не хранит)
  [ "$base" = "auth.json" ] && continue          # legacy-файл владельца (если ещё есть на месте) не трогаем
  [ "$base" = "auth.json.example" ] && continue  # в репозитории больше нет (stateless) — skip на всякий случай
  if [ -f "$MOD_DST/$base" ] && cmp -s "$f" "$MOD_DST/$base"; then
    continue
  fi
  cp -f "$f" "$MOD_DST/$base"
  CHANGED=1
  log "модуль: обновлён $base"
done
shopt -u nullglob
[ "$CHANGED" = "1" ] && NEEDS_RESTART=1

# права для процесса контейнера (lampac:1000)
if command -v chown >/dev/null && [ "$(id -u)" = "0" ]; then
  chown -R 1000:1000 "$MOD_DST" 2>/dev/null || warn "не удалось chown 1000:1000 ${MOD_DST}"
  chmod 644 "$MOD_DST"/*.cs "$MOD_DST"/*.json "$MOD_DST"/README.md 2>/dev/null || true
  [ -f "$MOD_DST/auth.json" ] && chmod 600 "$MOD_DST/auth.json" 2>/dev/null || true
fi

[ ! -f "$MOD_DST/auth.json" ] || warn "В ${MOD_DST} остался legacy auth.json — модуль его больше НЕ читает (stateless, 25.12.2026): удалите файл (rm ${MOD_DST}/auth.json*)."
# auth.json больше не создаётся и не нужен: stateless-авторизация — вход каждого устройства
# через UI плагина (POST /kinorium/login, cookie в заголовке X-Kinorium-Auth). Без входа
# data-эндпоинты отвечают 401 auth_required (плагин в тихом режиме), контейнер стартует нормально.

# --- 2. плагин → plugins/kinorium.js ---
if [ ! -f "$PLUGIN_DST" ] || ! cmp -s "$PLUGIN_SRC" "$PLUGIN_DST"; then
  cp -f "$PLUGIN_SRC" "$PLUGIN_DST"
  log "плагин: обновлён plugins/kinorium.js (без рестарта — статика)"
else
  log "плагин: без изменений"
fi

# D1 (ревью 25.12.2026): сброс кэша статики /extensions — ВСЕГДА после возни с плагином
# (раньше был только в ветке «запись добавлена»): bucket 59 кэширует список /extensions;
# старый кэш + новый модуль/плагин = незаметный тихий режим. AGENT.md lampac §4.1.
docker exec "$CONTAINER" rm -rf /lampac/cache/static/59 || warn "не удалось сбросить кэш /lampac/cache/static/59"

# --- 3. extensions.json: идемпотентная запись в секцию «Разное» (contracts §6.1) ---
EXT_ENTRY='{
    "name": "Kinorium",
    "author": "lampa-kinorium",
    "link": "{localhost}/plugins/kinorium.js",
    "descr": "Рейтинги Кинориума и история просмотра в Lampa",
    "available_lampa": 1
  }'
if python3 - "$EXTENSIONS" <<'PYEOF'
import json, sys
path = sys.argv[1]
LINK = "{localhost}/plugins/kinorium.js"
with open(path, encoding="utf-8") as f:
    data = json.load(f)
sections = data.get("results") or []
target = None
for sec in sections:
    if sec.get("title") == "Разное":
        target = sec
        break
if target is None:
    target = {"title": "Разное", "results": []}
    sections.append(target)
    data["results"] = sections
for entry in target.get("results", []):
    if entry.get("link") == LINK:
        sys.exit(10)  # уже есть — не дублируем
target.setdefault("results", []).append({
    "name": "Kinorium",
    "author": "lampa-kinorium",
    "link": LINK,
    "descr": "Рейтинги Кинориума и история просмотра в Lampa",
    "available_lampa": 1,
})
with open(path, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
    f.write("\n")
sys.exit(0)
PYEOF
then
  log "extensions.json: запись Kinorium добавлена в «Разное»"
  # (сброс кэша static/59 — в шаге 2, unconditional: D1-ревью 25.12.2026)
else
  rc=$?
  if [ "$rc" = "10" ]; then
    log "extensions.json: запись уже есть (идемпотентно)"
  else
    die "правка extensions.json провалилась (код $rc)"
  fi
fi

# --- 4. init.conf: секция "Kinorium" + customPlugins (идемпотентно, contracts §6.2) ---
# M7: бэкап кладём в /tmp (не в рабочий каталог репозитория — лишний untracked-файл с секретами)
INIT_BAK="/tmp/kinorium-init.conf.bak.$$"
cp -f "$INIT_CONF" "$INIT_BAK"
if python3 - "$INIT_CONF" <<'PYEOF'
import json, sys
path = sys.argv[1]
URL = "{localhost}/plugins/kinorium.js"
with open(path, encoding="utf-8") as f:
    data = json.load(f)

changed = False

# 4a. секция "Kinorium" (data-model §2.2): создаём только если отсутствует —
#     существующую секцию не трогаем (могла быть настроена руками)
if "Kinorium" not in data:
    data["Kinorium"] = {
        "enable": True,
        "base_url": "https://ru.kinorium.com",
        "timeout_sec": 5,
        "min_request_interval_ms": 1000,
        "user_agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "cache": {"search_min": 1440, "movie_min": 360, "history_min": 5},
    }
    changed = True

# 4b. LampaWeb.customPlugins: запись автозагрузки, если нет по url
lw = data.setdefault("LampaWeb", {})
cp = lw.setdefault("customPlugins", [])
if not any(isinstance(p, dict) and p.get("url") == URL for p in cp):
    cp.append({"url": URL, "status": 1, "name": "Kinorium"})
    changed = True

if changed:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)  # M7: стиль репозитория — diff тихий
        f.write("\n")
print("1" if changed else "0")
PYEOF
then
  :
else
  die "правка init.conf провалилась"
fi
INIT_CHANGED="$(python3 - "$INIT_CONF" <<'PYEOF'
import json, sys
# индикатор изменений вернётся из предыдущего блока; здесь просто валидируем JSON
with open(sys.argv[1], encoding="utf-8") as f:
    json.load(f)
print("ok")
PYEOF
)"
[ "$INIT_CHANGED" = "ok" ] || die "init.conf невалиден после правки"
python3 -m json.tool "$INIT_CONF" > /dev/null && log "init.conf: валидный JSON"

# Определяем, менялся ли init.conf структурно (сравнение с бэкапом до правки)
if ! cmp -s "$INIT_BAK" "$INIT_CONF"; then
  NEEDS_RESTART=1
  log "init.conf: изменён → потребуется рестарт"
fi

# --- 5. рестарт (только если менялись модуль/init.conf) ---
if [ "$NEEDS_RESTART" = "1" ]; then
  log "рестарт контейнера ${CONTAINER} (изменены модуль/init.conf)"
  # M7: без -f — чтобы docker compose подхватывал docker-compose.override.yml из каталога проекта
  ( cd "$LAMPAC_DIR" && docker compose restart "$CONTAINER" )
  sleep 8
else
  log "рестарт не требуется (изменения — только статика)"
fi

# --- 6. проверки ---
log "проверка логов модуля…"
for i in 1 2 3 4 5 6; do
  if docker logs "$CONTAINER" --since 2m 2>&1 | grep -q "loaded module: kinorium\|compilation kinorium"; then
    break
  fi
  [ "$i" = "6" ] && warn "в логах пока нет 'compilation/loaded module: kinorium' — проверьте вручную"
  sleep 5
done
docker logs "$CONTAINER" --since 2m 2>&1 | grep -iE "error.*kinorium|kinorium.*error" && \
  warn "в логах есть ошибки по kinorium — см. выше" || true

log "проверка health…"
HEALTH="$(curl -s -m 15 -o /tmp/kinorium-health.json -w '%{http_code}' http://127.0.0.1:80/kinorium/health || echo 000)"
if [ "$HEALTH" = "200" ]; then
  log "health 200: $(head -c 300 /tmp/kinorium-health.json)"
else
  warn "health вернул ${HEALTH} (ожидался 200). Тело: $(head -c 300 /tmp/kinorium-health.json 2>/dev/null)"
fi

if [ -f "${PROJECT_DIR}/tests/integration/test_proxy.py" ]; then
  log "интеграционный read-тест…"
  if python3 "${PROJECT_DIR}/tests/integration/test_proxy.py" --base http://127.0.0.1:80; then
    log "test_proxy: PASS"
  else
    warn "test_proxy: есть провалы — см. вывод выше (возможна причина: не задан KINORIUM_TEST_COOKIE / модуль не загружен)"
  fi
fi

# --- 7. git в /opt/lampac (commit+push делает координатор; Rules AGENT.md lampac §13) ---
# M6: перед коммитом init.conf — обязательная проверка секретов
# (если /opt/lampac/scripts/config-secrets.py существует; README lampac §«Безопасность»).
SECRETS_OK=1
if [ -f "${LAMPAC_DIR}/scripts/config-secrets.py" ]; then
  if ( cd "$LAMPAC_DIR" && python3 scripts/config-secrets.py check ); then
    log "config-secrets.py check: секретов в config/init.conf нет — ок"
  else
    SECRETS_OK=0
    warn "config-secrets.py check: в config/init.conf ЕСТЬ секреты — init.conf ИСКЛЮЧЁН из git-коммита!"
    warn "Почините контур секретов (python3 scripts/config-secrets.py export / apply, README §«Безопасность»)"
    warn "и закоммитьте config/init.conf отдельно — БЕЗ секретов."
  fi
else
  log "scripts/config-secrets.py не найден — проверка секретов пропущена"
fi

if [ "$SKIP_GIT" = "1" ]; then
  log "git: пропущен (SKIP_GIT=1 / --no-git)"
else
  ( cd "$LAMPAC_DIR"
    # при SECRETS_OK=0 init.conf в=add НЕ берём (иначе секреты уедут в remote)
    ADD_PATHS="mods/kinorium plugins/kinorium.js plugins/extensions.json .gitignore"
    [ "$SECRETS_OK" = "1" ] && ADD_PATHS="$ADD_PATHS config/init.conf"
    # shellcheck disable=SC2086
    if [ -n "$(git status --porcelain -- $ADD_PATHS 2>/dev/null)" ]; then
      # shellcheck disable=SC2086
      git add $ADD_PATHS 2>/dev/null || true
      # страховка: секрет не должен попасть в индекс
      git reset -q -- mods/kinorium/auth.json 2>/dev/null || true
      if git diff --cached --quiet; then
        log "git: изменений нет — commit не требуется"
      else
        # автор/ключ — из env (домены и личные данные в репозитории не хардкодятся;
        # публичный репозиторий): KINORIUM_GIT_NAME/KINORIUM_GIT_EMAIL/KINORIUM_DEPLOY_KEY/KINORIUM_DEPLOY_PORT
        git -c user.name="${KINORIUM_GIT_NAME:-lampa-deploy}" -c user.email="${KINORIUM_GIT_EMAIL:-lampa-deploy@localhost}" commit -m "kinorium: модуль /kinorium/* + плагин kinorium.js (lampa-kinorium)"
        GIT_SSH_COMMAND="ssh -i ${KINORIUM_DEPLOY_KEY:-/root/.ssh/id_ed25519} -p ${KINORIUM_DEPLOY_PORT:-222}" git push origin HEAD \
          && log "git: commit+push выполнены" \
          || warn "git push не удался — выполните вручную (правило: пуш в Gitea git.prodik.ru)"
      fi
    else
      log "git: в /opt/lampac изменений нет"
    fi )
fi

# --- 8. итог ---
echo
log "OK: деплой lampa-kinorium завершён."
log "Далее: выполните чеклист tests/SMOKE.md (подпись координатора обязательна)."
log "Stateless: авторизация — вход каждого устройства через UI плагина (Настройки → Kinorium → Вход в Кинориум); сервер cookie не хранит."
[ ! -f "${MOD_DST}/auth.json" ] || warn "Удалите legacy ${MOD_DST}/auth.json (модуль его больше не читает)."
exit 0