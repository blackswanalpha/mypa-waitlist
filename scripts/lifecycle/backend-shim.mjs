// Stand-in for the backend halves of contracts C1 and C2, for a backend
// checkout that does not have them yet. NOT the backend's code: an emulation
// so the waitlist half can be run end to end.
//
// Listens on each FRONT port and forwards to its BACK port unchanged, except:
//   C1  DELETE /auth/v1/account answered 200 → POST {"email"} to the waitlist
//       erase hook (W3_ERASE_URL) with X-Service-Key, before answering. The
//       account's email is remembered from the login exchange it proxied.
//   C2  POST /api/v1/waitlist-sync/revoke is answered here, in SQL on W3_DB:
//       early_access → waitlist, pending whitelisted_emails deleted.
//
//   W3_SERVICE_KEY=… node scripts/lifecycle/backend-shim.mjs 20333:20343 20334:20344
import http from "node:http";
import { createHmac } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const KEY = process.env.W3_SERVICE_KEY;
if (!KEY) throw new Error("set W3_SERVICE_KEY");
const ERASE_URL = process.env.W3_ERASE_URL ?? "http://127.0.0.1:3211/erase";
const DB = process.env.W3_DB ?? "mypa_wl_w3";
const PEPPER = process.env.W3_EMAIL_HASH_PEPPER ?? "dev-email-hash-pepper-change-in-production";

const emailOfToken = new Map(); // access token → email
const emailOfOnboarding = new Map(); // onboarding token → email

const hashOf = (email) => createHmac("sha256", PEPPER).update(email.trim().toLowerCase()).digest("hex");

async function sql(statement) {
  const { stdout } = await run(
    "psql",
    ["-h", "127.0.0.1", "-p", "20103", "-U", "postgres", "-d", DB, "-Atc", statement],
    { env: { ...process.env, PGPASSWORD: "password" } },
  );
  return stdout.trim();
}

async function revoke(entries) {
  let revoked = 0;
  for (const { email } of entries) {
    const h = hashOf(email);
    if (!/^[0-9a-f]{64}$/.test(h)) continue;
    const moved = await sql(
      `with m as (update users set status='waitlist' where email_hash='${h}' and status='early_access' returning 1) select count(*) from m`,
    );
    const dropped = await sql(
      `with d as (delete from whitelisted_emails where email_hash='${h}' and status='pending' returning 1) select count(*) from d`,
    );
    revoked += Number(moved) + Number(dropped);
  }
  return { revoked, invalid: [] };
}

async function erase(email) {
  try {
    const res = await fetch(ERASE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Service-Key": KEY },
      body: JSON.stringify({ email: email.trim().toLowerCase() }),
      signal: AbortSignal.timeout(5000),
    });
    console.log(`[shim] erase ${email} → ${res.status} ${await res.text()}`);
  } catch (e) {
    console.log(`[shim] erase ${email} failed: ${e}`);
  }
}

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

function serve(front, back) {
  http
    .createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = Buffer.concat(chunks);
        const path = req.url.split("?")[0];
        const parsed = (() => {
          try {
            return JSON.parse(body.toString() || "null");
          } catch {
            return null;
          }
        })();

        if (req.method === "POST" && path === "/api/v1/waitlist-sync/revoke") {
          if (req.headers["x-service-key"] !== KEY) return json(res, 401, { detail: "Invalid service key" });
          return json(res, 200, await revoke(parsed?.entries ?? []));
        }

        const headers = { ...req.headers, host: `127.0.0.1:${back}` };
        delete headers["content-length"];
        const upstream = await fetch(`http://127.0.0.1:${back}${req.url}`, {
          method: req.method,
          headers,
          body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
        }).catch(() => null);
        if (!upstream) return json(res, 502, { detail: "shim: backend unreachable" });
        const out = Buffer.from(await upstream.arrayBuffer());
        let answer = null;
        try {
          answer = JSON.parse(out.toString());
        } catch {}

        if (upstream.ok && answer) {
          if (path === "/auth/v1/verify-otp" && parsed?.email) {
            if (answer.access_token) emailOfToken.set(answer.access_token, parsed.email);
            if (answer.onboarding_token) emailOfOnboarding.set(answer.onboarding_token, parsed.email);
          }
          if (path === "/auth/v1/complete-onboarding" && answer.access_token) {
            const email = emailOfOnboarding.get(parsed?.onboarding_token);
            if (email) emailOfToken.set(answer.access_token, email);
          }
        }
        if (req.method === "DELETE" && path === "/auth/v1/account" && upstream.status === 200) {
          const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
          const email = emailOfToken.get(token);
          if (email) await erase(email);
          else console.log("[shim] account deleted but its email was never seen; no erase sent");
        }

        const outHeaders = Object.fromEntries(upstream.headers);
        delete outHeaders["content-encoding"];
        delete outHeaders["transfer-encoding"];
        outHeaders["content-length"] = String(out.length);
        res.writeHead(upstream.status, outHeaders);
        res.end(out);
      });
    })
    .listen(Number(front), "127.0.0.1", () => console.log(`[shim] :${front} → :${back}`));
}

for (const pair of process.argv.slice(2)) {
  const [front, back] = pair.split(":");
  serve(front, back);
}
