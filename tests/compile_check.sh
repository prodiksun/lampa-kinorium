#!/usr/bin/env bash
# compile_check.sh — безопасная проверка Roslyn-компиляции модуля kinorium
# БЕЗ касания продакшн-контейнера: отдельный контейнер с тем же образом,
# порт !=80, смонтирован только каталог модуля (read-only).
#
# Использование (на VM):  bash /opt/lampa-kinorium/tests/compile_check.sh [путь_к_модулю]
# Успех: в логе есть "compilation kinorium"/"loaded module: kinorium" и НОЛЬ
#        "compilation error" / CSxxxx. Контейнер после проверки удаляется.
set -euo pipefail

MOD_SRC="${1:-/opt/lampa-kinorium/server/kinorium}"
IMAGE="${IMAGE:-ghcr.io/lampac-nextgen/lampac:1.93.2}"
NAME="kinorium-compile-check"
PORT="${PORT:-8081}"
SNAP="/tmp/kinorium-compile-check.$$"

[ -d "$MOD_SRC" ] || { echo "FAIL: нет каталога $MOD_SRC" >&2; exit 2; }
docker rm -f "$NAME" >/dev/null 2>&1 || true
rm -rf "$SNAP"
cp -r "$MOD_SRC" "$SNAP"

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$SNAP"; }
trap cleanup EXIT

echo "[compile-check] запуск контейнера $NAME (образ $IMAGE, порт 127.0.0.1:$PORT)…"
docker run -d --name "$NAME" -v "$SNAP:/lampac/mods/kinorium:ro" -p "127.0.0.1:$PORT:80" "$IMAGE" >/dev/null
echo "[compile-check] жду 45 с (компиляция модулей на старте)…"
sleep 45

LOG="$(docker logs "$NAME" 2>&1 || true)"
STATUS="$(docker ps -a --filter "name=$NAME" --format '{{.Status}}' || true)"
echo "[compile-check] статус контейнера: ${STATUS:-?}"

ERRORS="$(echo "$LOG" | grep -icE "compilation error|error CS[0-9]{4}" || true)"
LOADED="$(echo "$LOG" | grep -cE "loaded module: kinorium|compilation kinorium" || true)"
SECRET="$(echo "$LOG" | grep -icE "ukey|signature" || true)"

echo "$LOG" | grep -iE "compil|kinorium|CS[0-9]{4}" | head -15 || true
echo "---"
echo "[compile-check] compilation/loaded строки: $LOADED; ошибки компиляции: $ERRORS; упоминания секретов: $SECRET"

if [ "$ERRORS" = "0" ] && [ "$LOADED" -ge 1 ]; then
  echo "[compile-check] PASS: модуль компилируется и загружается"
  exit 0
else
  echo "[compile-check] FAIL: см. строки выше"
  exit 1
fi