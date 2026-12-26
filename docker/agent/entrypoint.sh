#!/bin/sh
# Start the SMART-E bridge from the bind-mounted repo at /lab.
set -e

# Link the repo at the path the Docker daemon knows it by (on Docker Desktop
# /run/desktop/mnt/host/c/...), so docker compose run from there gives recreated
# services the same bind mounts as compose on the host does.
host_dir=$(docker inspect "$(hostname)" --format '{{range .Mounts}}{{if eq .Destination "/lab"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)
# Docker Desktop on Windows reports C:\Users\...; its VM serves that as /run/desktop/mnt/host/c/Users/...
case "$host_dir" in
  [A-Za-z]:\\*)
    drive=$(printf '%s' "$host_dir" | cut -c1 | tr 'A-Z' 'a-z')
    host_dir="/run/desktop/mnt/host/$drive$(printf '%s' "$host_dir" | cut -c3- | tr '\\' '/')"
    ;;
esac
if [ -n "$host_dir" ] && [ "$host_dir" != /lab ]; then
  if [ ! -e "$host_dir" ]; then
    mkdir -p "$(dirname "$host_dir")"
    ln -s /lab "$host_dir"
  fi
  export LAB_COMPOSE_DIR="$host_dir"
  echo "compose runs from $host_dir"
else
  echo "warning: could not find the repo's host path; compose tools will mount the wrong folders on recreate" >&2
fi

# The compose project this container belongs to; the chat panel shows
# `docker compose -p <project> restart agent`, which works from any folder.
project=$(docker inspect "$(hostname)" --format '{{index .Config.Labels "com.docker.compose.project"}}' 2>/dev/null || true)
if [ -n "$project" ]; then export LAB_COMPOSE_PROJECT="$project"; fi

if [ -n "$GH_TOKEN" ]; then gh auth setup-git >/dev/null 2>&1 || true; fi

exec node /lab/agent/src/server.js
