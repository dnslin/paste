#!/bin/sh
set -eu

cd /app
if [ "$(id -u)" = 0 ]; then
    node /app/scripts/prepare-volume.mjs
    exec su-exec nextjs:nodejs node /app/scripts/startup.mjs --volume-secrets "$@"
fi
exec node /app/scripts/startup.mjs --volume-secrets "$@"
