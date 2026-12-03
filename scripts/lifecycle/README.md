# Lifecycle runner: waitlist → approve → login → delete → return

`lifecycle.test.mjs` drives the real `/api/waitlist` route, the Convex
`testers` and `backend` functions, and mypa-backend's OTP signup and
`DELETE /auth/v1/account`. Each test asserts the correct behaviour, so a red
test is a defect. Everything runs locally.

| Piece | Where | Started by |
|---|---|---|
| Convex (throwaway, host network, `api.resend.com` pinned to loopback) | :3210 / :3211 | `convex-up.sh` |
| mypa-backend, `SIGNUP_WHITELIST_REQUIRED=true` | :20333 | `backend.sh <checkout> 20333 true <db>` |
| mypa-backend, gate off, same DB | :20334 | `backend.sh <checkout> 20334 false <db>` |
| next dev | :20335 | `next-up.sh` |
| fault proxy in front of the backend | :20336 | the test process |

Never point any of these at a cloud deployment: `cx.sh` refuses a non-local URL
and unsets `CONVEX_DEPLOYMENT`.

```bash
export W3_CONVEX_ADMIN_KEY_FILE=/path/to/admin-key W3_SERVICE_KEY=<random> W3_WS=/tmp/ws
createdb -T mypa_waitlist_base mypa_wl_w3              # a migrated backend DB
./scripts/lifecycle/convex-up.sh                        # BACKEND_URL defaults to :20333; set it to :20336 for the proxy
./scripts/lifecycle/cx.sh env set BACKEND_URL=http://127.0.0.1:20336
echo '{"email":"admin@w3.example.test"}' > /tmp/admin.jsonl
./scripts/lifecycle/cx.sh import --table users --append -y /tmp/admin.jsonl
./scripts/lifecycle/backend.sh <backend checkout> 20333 true mypa_wl_w3 &
./scripts/lifecycle/backend.sh <backend checkout> 20334 false mypa_wl_w3 &
./scripts/lifecycle/next-up.sh &
node --test --test-concurrency=1 --test-reporter=spec scripts/lifecycle/lifecycle.test.mjs
```

`fixes.test.mjs` checks the waitlist half of the fixes (erase hook C1, revoke
C2, push guards) on the same stack. For a backend checkout without C1/C2, run
the backends on 20343/20344 and put `backend-shim.mjs` in front of them on
20333/20334. It emulates C1 (after a 200 `DELETE /auth/v1/account` it calls
the erase hook) and C2 (it answers `/waitlist-sync/revoke` in SQL). It is an
emulation, not the backend's code:

```bash
./scripts/lifecycle/backend.sh <backend checkout> 20343 true mypa_wl_w3 &
./scripts/lifecycle/backend.sh <backend checkout> 20344 false mypa_wl_w3 &
node scripts/lifecycle/backend-shim.mjs 20333:20343 20334:20344 &
node --test --test-concurrency=1 scripts/lifecycle/lifecycle.test.mjs scripts/lifecycle/fixes.test.mjs
```

Addresses are `@w3.example.com`: the backend's `EmailStr` refuses `.test`
(that refusal is edge case E1). No mail leaves: Convex's Resend calls fail on
loopback and the backend has no `RESEND_API_KEY`.
