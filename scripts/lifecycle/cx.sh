#!/usr/bin/env bash
# Run the Convex CLI against the LOCAL throwaway deployment only.
# W3_CONVEX_URL (default http://127.0.0.1:3210) and W3_CONVEX_ADMIN_KEY_FILE
# name it. CONVEX_DEPLOYMENT is unset so no cloud deployment is ever reached.
set -euo pipefail
unset CONVEX_DEPLOYMENT
export CONVEX_SELF_HOSTED_URL="${W3_CONVEX_URL:-http://127.0.0.1:3210}"
export CONVEX_SELF_HOSTED_ADMIN_KEY="$(cat "${W3_CONVEX_ADMIN_KEY_FILE:?set W3_CONVEX_ADMIN_KEY_FILE}")"
case "$CONVEX_SELF_HOSTED_URL" in http://127.0.0.1:*|http://localhost:*) ;; *) echo "refusing non-local $CONVEX_SELF_HOSTED_URL" >&2; exit 2;; esac
cd "$(dirname "$0")/../.."
exec npx convex "$@"
