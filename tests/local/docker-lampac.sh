#!/usr/bin/env bash
# Локальный стенд Lampac для регрессии lampa-kinorium (изолированно: не прод,
# без секретов, без prodik-доменов). Образ тот же, что на VM.
#
# Использование:
#   bash tests/local/docker-lampac.sh up|down|logs|ps
# env:
#   KINORIUM_LOCAL_PORT  (default 8090) — порт хоста (bind 127.0.0.1)
#   KINORIUM_LOCAL_CACHE (default ${TMPDIR}lampac-kinorium-cache) — /lampac/cache
#   KINORIUM_LOCAL_CORE  (default ${TMPDIR}opencode/lampa-main) — ядро Lampa
#     (wwwroot/lampa-main в образе ОТСУТСТВУЕТ, как и на VM — монтируется отдельно;
#      подготовить: скопировать /opt/lampac/lampa-main с прода в этот каталог)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
NAME=lampac-kinorium-local
PORT="${KINORIUM_LOCAL_PORT:-8090}"
IMG=ghcr.io/lampac-nextgen/lampac:1.93.2
CACHE="${KINORIUM_LOCAL_CACHE:-${TMPDIR:-/tmp}/lampac-kinorium-cache}"
CORE="${KINORIUM_LOCAL_CORE:-${TMPDIR:-/tmp}/opencode/lampa-main}"

up() {
  mkdir -p "$CACHE"
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  if [ -d "$CORE" ]; then
    docker run -d --name "$NAME" -p "127.0.0.1:$PORT:80" \
      -v "$CORE:/lampac/wwwroot/lampa-main:rw" \
      -v "$REPO/client/kinorium.js:/lampac/wwwroot/plugins/kinorium.js:ro" \
      -v "$REPO/server/kinorium:/lampac/mods/kinorium:ro" \
      -v "$REPO/tests/local/init.conf:/lampac/init.conf:ro" \
      -v "$REPO/tests/local/extensions.json:/lampac/module/LampaWeb/plugins/extensions.json:ro" \
      -v "$CACHE:/lampac/cache:rw" \
      "$IMG" >/dev/null
  else
    echo "предупреждение: ядро Lampa не найдено ($CORE) — корень / будет 500;" >&2
    echo "скопируйте /opt/lampac/lampa-main с прода в $CORE" >&2
    docker run -d --name "$NAME" -p "127.0.0.1:$PORT:80" \
      -v "$REPO/client/kinorium.js:/lampac/wwwroot/plugins/kinorium.js:ro" \
      -v "$REPO/server/kinorium:/lampac/mods/kinorium:ro" \
      -v "$REPO/tests/local/init.conf:/lampac/init.conf:ro" \
      -v "$REPO/tests/local/extensions.json:/lampac/module/LampaWeb/plugins/extensions.json:ro" \
      -v "$CACHE:/lampac/cache:rw" \
      "$IMG" >/dev/null
  fi
  echo "стенд: http://127.0.0.1:$PORT  (логи: $0 logs)"
}

case "${1:-up}" in
  up) up ;;
  down) docker rm -f "$NAME" >/dev/null 2>&1 || true; echo "стенд остановлен" ;;
  logs) docker logs --tail 80 "$NAME" ;;
  ps) docker ps --filter "name=$NAME" --format '{{.Names}} {{.Status}} {{.Ports}}' ;;
  *) echo "usage: $0 up|down|logs|ps" >&2; exit 1 ;;
esac