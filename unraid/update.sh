#!/bin/bash
# Update HiveMind on Unraid the same way the Docker tab does, and remove the old image afterwards
# so no "(orphan image)" entries pile up.
# Usage (on the Unraid server): bash update.sh [container-name]
set -euo pipefail

NAME="${1:-hivemind}"

# One update at a time: a second one waits for the first, so the container is never recreated twice at once.
exec 9>"/tmp/update-${NAME}.lock"
flock 9
IMAGE="ghcr.io/turkushan490/hivemind:latest"
REBUILD=/usr/local/emhttp/plugins/dynamix.docker.manager/scripts/rebuild_container

old=$(docker image inspect "$IMAGE" --format '{{.Id}}' 2>/dev/null || true)
docker pull -q "$IMAGE" >/dev/null
new=$(docker image inspect "$IMAGE" --format '{{.Id}}')

if [ "$old" = "$new" ]; then
  echo "Already up to date."
  exit 0
fi

# Never cut off a chat answer that is being written (a restart kills it): wait until none is busy, at most 30 minutes.
busy() {
  docker exec "$NAME" node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>r.json()).then(h=>console.log(h.busy?.chats??0)).catch(()=>console.log(0))" 2>/dev/null || echo 0
}
for _ in $(seq 1 180); do
  n=$(busy)
  [ "${n:-0}" = "0" ] && break
  echo "Waiting: $n chat answer(s) still being written…"
  sleep 10
done

# Stop it cleanly first: rebuild_container force-removes a running container, which HiveMind would
# report as a crash at the next start.
docker stop -t 30 "$NAME" >/dev/null 2>&1 || true
# Recreate the container from its Unraid template (keeps Edit, icon and autostart working).
"$REBUILD" "$NAME" >/dev/null 2>&1

# Remove the previous version once nothing uses it any more.
if [ -n "$old" ] && [ -z "$(docker ps -aq --filter "ancestor=$old")" ]; then
  docker rmi "$old" >/dev/null && echo "Removed old image ${old:7:12}."
fi
echo "Updated to ${new:7:12}."
