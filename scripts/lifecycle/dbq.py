"""Print the backend `users` rows for each email as JSON lines.

Run inside the backend checkout's venv with the same env as backend.sh, so
AuthService.email_hash uses the same pepper:
  uv run --no-sync python dbq.py a@x.com b@x.com
Output: one JSON object {email, rows:[{id,status,is_active,erased_hash}]}.
"""
import asyncio
import json
import os
import sys

import asyncpg

from src.services.auth_service import AuthService


async def main(emails: list[str]) -> None:
    dsn = os.environ["DATABASE_URL"].replace("postgresql+asyncpg", "postgresql")
    conn = await asyncpg.connect(dsn)
    try:
        for raw in emails:
            h = AuthService.email_hash(raw)
            rows = await conn.fetch(
                "select id::text, status, is_active, waitlisted_at is not null as waitlisted,"
                " waitlist_meta::text as meta from users where email_hash = $1 order by created_at",
                h,
            )
            wl = await conn.fetchval(
                "select count(*) from whitelisted_emails where email_hash = $1", h
            ) if await conn.fetchval("select to_regclass('whitelisted_emails') is not null") else None
            print(json.dumps({"email": raw, "rows": [dict(r) for r in rows], "whitelisted": wl}))
    finally:
        await conn.close()


asyncio.run(main(sys.argv[1:]))
