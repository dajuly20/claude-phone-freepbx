#!/usr/bin/env bash
# Sanfter Neustart der voice-app auf dem Docker-Host (192.168.188.222):
# wartet, bis kein Anruf mehr läuft (GET /api/active-calls), dann git pull + Neubau.
# Hintergrund: Deploy mitten in Julians Anruf (14.12. 17:21) – der Anruf hing danach in der Wartemusik.
#
#   ./deploy-voice-app.sh                 # warten (max. 30 min), dann deployen
#   ./deploy-voice-app.sh --max-wait 600  # höchstens 10 min warten, sonst abbrechen
#   ./deploy-voice-app.sh --force         # ohne Prüfung (nur wenn die voice-app eh nicht antwortet)
#   ./deploy-voice-app.sh --no-build      # nur neu starten (z. B. nach Änderung an docker-compose.yml)
#   ./deploy-voice-app.sh agent-vermittlung   # zusätzlich Agent-Container neu bauen (gleiche Anruf-Prüfung)
set -euo pipefail
cd "$(dirname "$0")"

MAX_WAIT=1800; FORCE=0; BUILD=--build; EXTRA=()
while [ $# -gt 0 ]; do
  case "$1" in
    --max-wait) MAX_WAIT="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --no-build) BUILD="--force-recreate --no-deps"; shift ;;  # --no-deps: drachtio/freeswitch nicht mit neu erzeugen (22.12.)
    agent-*) EXTRA+=("$1"); shift ;;
    *) echo "unbekannt: $1" >&2; exit 2 ;;
  esac
done

URL=http://127.0.0.1:3000/api/active-calls
if [ "$FORCE" = 0 ]; then
  waited=0
  while :; do
    if ! out=$(curl -sf --max-time 5 "$URL"); then
      echo "❌ $URL antwortet nicht – laufende Anrufe unbekannt. Mit --force deployen, wenn die voice-app ohnehin hängt." >&2
      exit 1
    fi
    n=$(printf '%s' "$out" | python3 -c 'import sys,json; print(json.load(sys.stdin)["count"])')
    [ "$n" = 0 ] && break
    if [ "$waited" -ge "$MAX_WAIT" ]; then
      echo "❌ nach ${MAX_WAIT}s laufen noch $n Anruf(e) – abgebrochen: $out" >&2
      exit 1
    fi
    echo "⏳ $n Anruf(e) laufen – warte ($waited s): $out"
    sleep 10; waited=$((waited + 10))
  done
  echo "✓ keine Anrufe"
fi

git pull -q
docker compose up -d $BUILD voice-app "${EXTRA[@]}"
echo "✓ voice-app ${EXTRA[*]} neu gestartet ($(git log --oneline -1))"
