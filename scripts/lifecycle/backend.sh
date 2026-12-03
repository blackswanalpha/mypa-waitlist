#!/usr/bin/env bash
# Start one local mypa-backend uvicorn for the seam tests.
#   backend.sh <backend checkout> <port> <gate true|false> <db name>
# Local services only: Postgres :20103, Redis :20105 db 2. No .env is read;
# every outbound provider key is left unset.
set -euo pipefail
src="$1" port="$2" gate="$3" db="$4"
cd "$src"
exec env -i PATH="$PATH" HOME="$HOME" \
  ENVIRONMENT=development \
  DATABASE_URL="postgresql+asyncpg://postgres:password@127.0.0.1:20103/$db" \
  REDIS_URL="redis://:password@127.0.0.1:20105/2" \
  CELERY_BROKER_URL="redis://:password@127.0.0.1:20105/2" \
  CELERY_RESULT_BACKEND="redis://:password@127.0.0.1:20105/2" \
  RATE_LIMIT_ENABLED=0 \
  CONVEX_SERVICE_KEY="${W3_SERVICE_KEY:?}" \
  DEV_OTP_BYPASS_ENABLED=true \
  SIGNUP_WHITELIST_REQUIRED="$gate" \
  AGENT_WORKSPACE_ROOT="${W3_WS:?}" \
  JWT_SECRET_KEY=w3-local-jwt-secret-0123456789abcdef0123456789 \
  ENCRYPTION_KEY=w3LocalOnlyFernetKeyAAAAAAAAAAAAAAAAAAAAAAA= \
  PYTHONUNBUFFERED=1 \
  uv run --no-sync uvicorn src.main:app --host 0.0.0.0 --port "$port"
