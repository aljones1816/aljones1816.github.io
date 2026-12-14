#!/usr/bin/env bash
# Phase C review: the localhost-only dev auth bypass is only as strong as the bind address.
#
#   bash studio/review/dev-bypass-lan.sh
#
# 1. wrangler dev bound to 0.0.0.0 (or any non-loopback --ip): a LAN client that sends
#    `Host: localhost` and a spoofed `CF-Connecting-IP: 127.0.0.1` gets every draft (wrangler dev
#    lets a client-supplied CF-Connecting-IP replace the real peer address).
# 2. `vite --host` (what you run to try the studio on an iPhone/iPad): the /api proxy rewrites Host
#    to 127.0.0.1:<port> and connects from loopback, so ANY LAN client gets every draft with no
#    special headers at all.
# Expected on a safe build: 401 everywhere below except the loopback control. Uses a throwaway D1
# seeded from src/content (public posts only), ports 18999/18998, and stops what it starts.
set -u
STUDIO="$(cd "$(dirname "$0")/.." && pwd)"
LAN_IP="$(hostname -I | awk '{print $1}')"
[ -n "$LAN_IP" ] || { echo "no non-loopback IP found"; exit 2; }
STATE="$(mktemp -d)"
mkdir -p "$STUDIO/app/dist" # wrangler.jsonc's assets directory must exist
# Post-review contract (I8): the bypass needs a per-run token, which only the Vite proxy adds, and
# only for loopback clients. The loopback control row sends it directly; no other row knows it.
TOKEN="$(openssl rand -hex 24)"
export WRANGLER_SEND_METRICS=false CI=1
cleanup() {
  [ -n "${WPID:-}" ] && kill -KILL -- "-$WPID" 2>/dev/null
  [ -n "${VPID:-}" ] && kill -KILL -- "-$VPID" 2>/dev/null
  rm -rf "$STATE"
}
trap cleanup EXIT
(cd "$STUDIO/worker" && node scripts/seed.ts --persist "$STATE" >/dev/null 2>&1)
(cd "$STUDIO/worker" && exec setsid node ../node_modules/wrangler/bin/wrangler.js dev --local --ip 0.0.0.0 --port 18999 --persist-to "$STATE" --var STUDIO_DEV_AUTH_BYPASS:1 --var "STUDIO_DEV_TOKEN:$TOKEN" --show-interactive-dev-session=false >/dev/null 2>&1) &
WPID=$!
(cd "$STUDIO/app" && VITE_STUDIO_API=http STUDIO_API_PORT=18999 STUDIO_DEV_TOKEN="$TOKEN" exec setsid node ../node_modules/vite/bin/vite.js --host 0.0.0.0 --port 18998 --strictPort >/dev/null 2>&1) &
VPID=$!
for _ in $(seq 1 120); do curl -s -o /dev/null http://127.0.0.1:18999/api/health && curl -s -o /dev/null http://127.0.0.1:18998/ && break; sleep 0.5; done
code() { curl -s -o /dev/null -w "%{http_code}" "$@"; }
echo "control: loopback client with the token                   -> $(code -H "X-Studio-Dev-Token: $TOKEN" http://127.0.0.1:18999/api/export)  (200 expected)"
echo "control: loopback client through vite (proxy adds token)   -> $(code http://127.0.0.1:18998/api/export)  (200 expected)"
echo "LAN client, Host: localhost                                -> $(code -H 'Host: localhost' "http://$LAN_IP:18999/api/export")  (401: real peer IP is checked)"
echo "LAN client, Host: localhost + CF-Connecting-IP: 127.0.0.1  -> $(code -H 'Host: localhost' -H 'CF-Connecting-IP: 127.0.0.1' "http://$LAN_IP:18999/api/export")  (BUG if 200)"
echo "LAN client through 'vite --host', no special headers       -> $(code "http://$LAN_IP:18998/api/export")  (BUG if 200)"
echo "DNS-rebinding Host against vite (default host check)       -> $(code -H 'Host: evil.example:18998' http://127.0.0.1:18998/api/export)  (403 expected)"
echo "DNS-rebinding Host against wrangler                        -> $(code -H 'Host: evil.example' http://127.0.0.1:18999/api/export)  (401 expected)"
