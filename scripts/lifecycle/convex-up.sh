#!/usr/bin/env bash
# Start a throwaway self-hosted Convex (host network, ports 3210/3211) with
# api.resend.com pinned to loopback on IPv4 and IPv6, so no mail can leave.
# Writes the admin key to $W3_CONVEX_ADMIN_KEY_FILE, sets the env, deploys.
set -euo pipefail
D="docker --context default"
$D rm -f w3-convex >/dev/null 2>&1 || true
$D run -d --name w3-convex --network host \
  --add-host api.resend.com:127.0.0.1 --add-host "api.resend.com:::1" \
  -e CONVEX_CLOUD_ORIGIN=http://127.0.0.1:3210 -e CONVEX_SITE_ORIGIN=http://127.0.0.1:3211 \
  -e DO_NOT_REQUIRE_SSL=1 -e DISABLE_BEACON=true \
  ghcr.io/get-convex/convex-backend:latest >/dev/null
for _ in $(seq 1 60); do curl -sf http://127.0.0.1:3210/version >/dev/null && break; sleep 1; done
$D exec w3-convex ./generate_admin_key.sh 2>/dev/null | grep '|' | tr -d '\r' > "${W3_CONVEX_ADMIN_KEY_FILE:?}"
cx="$(dirname "$0")/cx.sh"
for kv in RESEND_API_KEY=re_w3_bogus_no_send RESEND_TEST_MODE=false ADMIN_EMAILS=admin@w3.example.test \
  "BACKEND_URL=${W3_BACKEND_URL:-http://127.0.0.1:20333}" "BACKEND_SERVICE_KEY=${W3_SERVICE_KEY:?}"; do
  "$cx" env set "$kv" >/dev/null
done
"$cx" deploy -y 2>&1 | tail -1
