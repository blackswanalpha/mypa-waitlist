// Shared harness for the waitlist → approve → login → delete → return runs.
// Everything here talks to LOCAL processes only:
//   site     next dev            http://127.0.0.1:20335   (scripts/lifecycle/next-up.sh)
//   convex   self-hosted Convex  http://127.0.0.1:3210    (scripts/lifecycle/convex-up.sh)
//   backend  uvicorn gate ON     http://127.0.0.1:20333   (scripts/lifecycle/backend.sh)
//            uvicorn gate OFF    http://127.0.0.1:20334
//   proxy    fault proxy         http://127.0.0.1:20336   (started here; Next and Convex
//                                                         reach the backend through it)
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

export const SITE = process.env.W3_SITE ?? "http://127.0.0.1:20335";
export const CONVEX = process.env.W3_CONVEX_URL ?? "http://127.0.0.1:3210";
export const GATE_ON = process.env.W3_BACKEND_ON ?? "http://127.0.0.1:20333";
export const GATE_OFF = process.env.W3_BACKEND_OFF ?? "http://127.0.0.1:20334";
export const PROXY_PORT = Number(process.env.W3_PROXY_PORT ?? 20336);
export const BACKEND_SRC =
  process.env.W3_BACKEND_SRC ?? "/home/mbugua/Documents/CodeBase/mypa/wt/backend-waitlist";
export const DB = process.env.W3_DB ?? "mypa_wl_w3";
const ADMIN_EMAIL = "admin@w3.example.test";
const KEY_FILE = process.env.W3_CONVEX_ADMIN_KEY_FILE;
if (!KEY_FILE) throw new Error("set W3_CONVEX_ADMIN_KEY_FILE");
for (const u of [SITE, CONVEX, GATE_ON, GATE_OFF]) {
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(u)) throw new Error(`refusing non-local ${u}`);
}

export const api = anyApi;
const RUN = Date.now().toString(36);
let seq = 0;
/** A fresh address per call. `.example.com` because the backend's EmailStr refuses `.test`. */
export const mail = (tag, domain = "w3.example.com") => `${tag}-${RUN}-${++seq}@${domain}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Fault proxy ────────────────────────────────────────────────────────────
// mode: {kind:"ok"} | {kind:"down"} | {kind:"slow", ms} | {kind:"status", status, body}
export const proxy = { mode: { kind: "ok" }, seen: [], upstream: GATE_ON, server: null };

export function startProxy() {
  proxy.server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      let emails = [];
      try {
        emails = (JSON.parse(body.toString()).entries ?? []).map((e) => e.email);
      } catch {}
      const mode = proxy.mode;
      proxy.seen.push({ path: req.url, emails, mode: mode.kind, xff: req.headers["x-forwarded-for"], at: Date.now() });
      if (mode.kind === "down") return req.socket.destroy();
      if (mode.kind === "status") {
        res.writeHead(mode.status, { "content-type": "application/json" });
        return res.end(mode.body ?? JSON.stringify({ detail: "injected" }));
      }
      if (mode.kind === "slow") await sleep(mode.ms);
      const up = new URL(req.url, proxy.upstream);
      const headers = { ...req.headers, host: up.host };
      const preq = http.request(up, { method: req.method, headers }, (pres) => {
        res.writeHead(pres.statusCode, pres.headers);
        pres.pipe(res);
      });
      preq.on("error", () => res.destroy());
      preq.end(body);
    });
  });
  return new Promise((r) => proxy.server.listen(PROXY_PORT, "127.0.0.1", r));
}
export const stopProxy = () => new Promise((r) => (proxy.server ? proxy.server.close(r) : r()));
export const seenFor = (email, p) =>
  proxy.seen.filter((s) => s.emails.includes(email) && (!p || s.path.includes(p)));

// ─── Convex ─────────────────────────────────────────────────────────────────
async function cx(...args) {
  const { stdout } = await run(path.join(here, "cx.sh"), args, {
    env: { ...process.env, W3_CONVEX_ADMIN_KEY_FILE: KEY_FILE },
    maxBuffer: 64 << 20,
  });
  return stdout;
}

/** Every row of a table (optionally a component's), as objects. */
export async function table(name, component) {
  const args = ["data", name, "--format", "jsonl", "--limit", "10000"];
  if (component) args.push("--component", component);
  const out = await cx(...args);
  return out
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l));
}

/**
 * Bodies the Resend component holds for one mail id, decoded. The CLI prints
 * the `content` table's bytes as Bytes("<base64>"), which is not JSON.
 */
export async function resendBodies(htmlIds) {
  const out = await cx("data", "content", "--component", "resend", "--format", "jsonl", "--limit", "10000");
  const bodies = [];
  for (const line of out.split("\n")) {
    const id = /"_id": "([^"]+)"/.exec(line)?.[1];
    const b64 = /Bytes\("([^"]*)"\)/.exec(line)?.[1];
    if (id && b64 && htmlIds.includes(id)) bodies.push(Buffer.from(b64, "base64").toString("utf8"));
  }
  return bodies;
}

export const setEnv = (k, v) => cx("env", "set", `${k}=${v}`);

export const publicClient = new ConvexHttpClient(CONVEX);
export const adminClient = new ConvexHttpClient(CONVEX);
/** System client: admin key, no identity. Can call internal functions. */
export const systemClient = new ConvexHttpClient(CONVEX);

export async function setupConvex() {
  const key = readFileSync(KEY_FILE, "utf8").trim();
  systemClient.setAdminAuth(key);
  let admin = (await table("users")).find((u) => u.email === ADMIN_EMAIL);
  if (!admin) throw new Error(`seed ${ADMIN_EMAIL} into the Convex users table first`);
  adminClient.setAdminAuth(key, {
    subject: `${admin._id}|w3session`,
    issuer: "http://127.0.0.1:3211",
    tokenIdentifier: `http://127.0.0.1:3211|${admin._id}|w3session`,
    email: ADMIN_EMAIL,
  });
  await setProgram({ signupsOpen: true, inviteLink: "https://appdistribution.firebase.dev/i/w3-local", slots: 10000 });
}

export const setProgram = (s) => adminClient.mutation(api.testers.updateSettings, s);

/** The tester row for `email`, read through the admin list (fast, no CLI). */
export async function testerByEmail(email) {
  return (await adminList()).find((t) => t.email === email) ?? null;
}

/** The admin Testers list, as the admin page reads it. */
export async function adminList() {
  const out = [];
  let cursor = null;
  for (;;) {
    const page = await adminClient.query(api.testers.list, { paginationOpts: { numItems: 200, cursor } });
    out.push(...page.page);
    if (page.isDone) return out;
    cursor = page.continueCursor;
  }
}

export const approve = (id) => adminClient.mutation(api.testers.approve, { id });
export const setStatus = (id, status) => adminClient.mutation(api.testers.setStatus, { id, status });
export const removeTester = (id) => adminClient.mutation(api.testers.remove, { id });
export const resendGuide = (id) => adminClient.mutation(api.testers.resendGuide, { id });
export const setDevice = (id, device) => adminClient.mutation(api.testers.setDevice, { id, device });
export const pushApproved = () => systemClient.mutation(api.backend.pushApproved, {});
export const approveOnBackend = (email, attempt) =>
  systemClient.action(api.backend.approveOnBackend, attempt === undefined ? { email } : { email, attempt });

/** Scheduled approveOnBackend jobs for one email. */
export async function scheduledFor(email) {
  return (await table("_scheduled_functions")).filter(
    (j) => j.name?.includes("approveOnBackend") && JSON.stringify(j.args ?? "").includes(email),
  );
}

/** Wait until no approveOnBackend job for `email` is pending or running. */
export async function settle(email, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const live = (await scheduledFor(email)).filter((j) =>
      ["pending", "inProgress"].includes(j.state?.kind),
    );
    if (live.length === 0 || Date.now() > end) return live;
    await sleep(500);
  }
}

// ─── Site ───────────────────────────────────────────────────────────────────
export function applyBody(email, extra = {}) {
  return { firstName: "Wanja", lastName: "Three", phone: "+254 700 000 333", email, device: "android", agreed: true, ...extra };
}

/** POST /api/waitlist exactly as the landing form does. */
export async function apply(body, { cookies, headers } = {}) {
  const h = { "content-type": "application/json", ...(headers ?? {}) };
  if (cookies) h.cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  const t0 = Date.now();
  const res = await fetch(`${SITE}/api/waitlist`, { method: "POST", headers: h, body: JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, ms: Date.now() - t0 };
}

// ─── Backend ────────────────────────────────────────────────────────────────
async function post(base, p, body, token, method = "POST") {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/**
 * Email-OTP sign-in as the app does it: send-otp, verify-otp (dev bypass
 * 123456), complete-onboarding when the email has no account yet.
 * Returns {ok, stage, status, detail, access, isNew}.
 */
export async function login(base, email) {
  const sent = await post(base, "/auth/v1/send-otp", { email });
  if (sent.status !== 200) return { ok: false, stage: "send-otp", status: sent.status, detail: sent.json };
  const v = await post(base, "/auth/v1/verify-otp", { email, otp_code: "123456" });
  if (v.status !== 200) return { ok: false, stage: "verify-otp", status: v.status, detail: v.json?.detail ?? v.json };
  if (!v.json.needs_onboarding) return { ok: true, stage: "verify-otp", access: v.json.access_token, isNew: false };
  const c = await post(base, "/auth/v1/complete-onboarding", {
    onboarding_token: v.json.onboarding_token,
    display_name: "Wanja Three",
  });
  if (c.status !== 201) return { ok: false, stage: "complete-onboarding", status: c.status, detail: c.json?.detail ?? c.json };
  return { ok: true, stage: "complete-onboarding", access: c.json.access_token, isNew: true };
}

/** DELETE /auth/v1/account with the delete code (dev bypass 123456). */
export async function deleteAccount(base, access) {
  const code = await post(base, "/auth/v1/account/delete-code", null, access);
  if (code.status !== 200) return { ok: false, stage: "delete-code", status: code.status, detail: code.json };
  const del = await post(base, "/auth/v1/account", { code: "123456" }, access, "DELETE");
  return { ok: del.status === 200, status: del.status, body: del.json };
}

/** Direct service call, as the site would make it. */
export const syncApprove = (base, emails, key = process.env.W3_SERVICE_KEY) =>
  fetch(`${base}/api/v1/waitlist-sync/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Service-Key": key },
    body: JSON.stringify({ entries: emails.map((email) => ({ email })) }),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

/** Backend users rows whose email_hash is the hash of each email. */
export async function dbRows(...emails) {
  const { stdout } = await run("uv", ["run", "--no-sync", "python", path.join(here, "dbq.py"), ...emails], {
    cwd: BACKEND_SRC,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PYTHONPATH: ".",
      DATABASE_URL: `postgresql+asyncpg://postgres:password@127.0.0.1:20103/${DB}`,
      JWT_SECRET_KEY: "w3-local-jwt-secret-0123456789abcdef0123456789",
      ENCRYPTION_KEY: "w3LocalOnlyFernetKeyAAAAAAAAAAAAAAAAAAAAAAA=",
    },
  });
  const out = {};
  for (const line of stdout.split("\n").filter((l) => l.startsWith("{"))) {
    const r = JSON.parse(line);
    out[r.email] = r.rows;
  }
  return emails.length === 1 ? out[emails[0]] : out;
}

/** Tester row + backend row, the two halves a scenario checks. */
export const live = (rows) => rows.filter((r) => r.status !== "deleted");
