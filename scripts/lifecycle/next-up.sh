#!/usr/bin/env bash
# next dev on 20335 against the local Convex and the fault proxy (20336).
set -euo pipefail
cd "$(dirname "$0")/../.."
exec env CONVEX_DEPLOYMENT= CONVEX_SERVER_URL=http://127.0.0.1:3210 NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210 \
  BACKEND_URL=http://127.0.0.1:20336 BACKEND_SERVICE_KEY="${W3_SERVICE_KEY:?}" NEXT_TELEMETRY_DISABLED=1 \
  npx next dev -p 20335
