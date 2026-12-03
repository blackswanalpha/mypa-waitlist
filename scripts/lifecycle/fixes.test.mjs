// Checks for the waitlist half of the erasure-and-return fixes (findings
// F-W3-1 … F-W3-12, contracts C1 and C2). Same local stack as
// lifecycle.test.mjs. With backend-shim.mjs in front of a backend that lacks
// C1/C2, the backend side of each check is the shim's emulation.
//   node --test --test-concurrency=1 scripts/lifecycle/fixes.test.mjs
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as L from "./lib.mjs";

const { GATE_ON, proxy, mail, apply, applyBody } = L;
const ERASE_URL = process.env.W3_ERASE_URL ?? "http://127.0.0.1:3211/erase";
const COOKIES = (deviceId) => ({ mypa_consent: `v1.granted.${Math.floor(Date.now() / 1000)}`, mypa_did: deviceId });

before(async () => {
  await L.startProxy();
  await L.setupConvex();
});
after(async () => {
  proxy.mode = { kind: "ok" };
  await L.stopProxy();
});

async function withMode(mode, fn) {
  proxy.mode = mode;
  try {
    return await fn();
  } finally {
    proxy.mode = { kind: "ok" };
  }
}

/** POST the C1 erase hook as the backend does. */
async function erase(email, key = process.env.W3_SERVICE_KEY) {
  const headers = { "content-type": "application/json" };
  if (key !== null) headers["X-Service-Key"] = key;
  const res = await fetch(ERASE_URL, { method: "POST", headers, body: JSON.stringify({ email }) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/** Scheduled jobs of one backend action for one email. */
async function jobs(name, email) {
  return (await L.table("_scheduled_functions")).filter(
    (j) => j.name?.includes(name) && JSON.stringify(j.args ?? "").includes(email),
  );
}

/** Wait until no approve or revoke job for `email` is pending or running. */
async function settleAll(email, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const live = [...(await jobs("approveOnBackend", email)), ...(await jobs("revokeOnBackend", email))].filter(
      (j) => ["pending", "inProgress"].includes(j.state?.kind) && j.scheduledTime <= Date.now() + 1000,
    );
    if (live.length === 0 || Date.now() > end) return;
    await L.sleep(300);
  }
}

async function approved(email) {
  const r = await apply(applyBody(email));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const row = await L.testerByEmail(email);
  await L.approve(row._id);
  await settleAll(email);
  assert.deepEqual((await L.dbRows(email)).map((x) => x.status), ["early_access"]);
  return row;
}

const counts = async () => (await L.adminClient.query(L.api.testers.overview, {})).counts;

describe("F-W3-1 a push is decided by the tester row when it fires", () => {
  test("N1 approveOnBackend pushes nothing for a pending row or a missing row", async () => {
    const pending = mail("n1p");
    const gone = mail("n1g");
    await apply(applyBody(pending));
    await L.approveOnBackend(pending);
    await L.approveOnBackend(gone);
    assert.equal(L.seenFor(pending, "/approve").length, 0);
    assert.equal(L.seenFor(gone, "/approve").length, 0);
    assert.deepEqual((await L.dbRows(pending)).map((x) => x.status), ["waitlist"]);
  });

  test("N2 pushApproved after the erase hook pushes nothing for the erased person", async () => {
    const e = mail("n2");
    await approved(e);
    assert.equal((await erase(e)).status, 200);
    const before = L.seenFor(e, "/approve").length;
    await L.pushApproved();
    await L.sleep(3000);
    await settleAll(e, 60_000);
    assert.equal(L.seenFor(e, "/approve").length, before);
  });

  test("N3 a 401 is not retried and a 429 is", async () => {
    const e401 = mail("n3a");
    const e429 = mail("n3b");
    await apply(applyBody(e401));
    await apply(applyBody(e429));
    await withMode({ kind: "status", status: 401 }, async () => {
      await L.approve((await L.testerByEmail(e401))._id);
      await settleAll(e401);
    });
    await withMode({ kind: "status", status: 429 }, async () => {
      await L.approve((await L.testerByEmail(e429))._id);
      await settleAll(e429);
    });
    assert.deepEqual((await jobs("approveOnBackend", e401)).map((j) => j.args[0].attempt ?? 0), [0]);
    assert.ok((await jobs("approveOnBackend", e429)).some((j) => j.args[0].attempt === 1), "429 retried");
  });
});

describe("F-W3-5 / F-W3-6 revoke on decline, un-approve and remove (C2)", () => {
  test("N4 each way out of approved sends one revoke and closes the gate", async () => {
    const [d, p, r] = [mail("n4d"), mail("n4p"), mail("n4r")];
    const rows = [await approved(d), await approved(p), await approved(r)];
    await L.setStatus(rows[0]._id, "declined");
    await L.setStatus(rows[1]._id, "pending");
    await L.removeTester(rows[2]._id);
    for (const e of [d, p, r]) {
      await settleAll(e);
      assert.deepEqual(L.seenFor(e, "/revoke").map((s) => s.emails), [[e]], e);
      assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["waitlist"], e);
      const login = await L.login(GATE_ON, e);
      assert.equal(login.ok, false, `${e} still signs up`);
    }
  });

  test("N5 declining or removing a tester who was never approved sends no revoke", async () => {
    const [d, r] = [mail("n5d"), mail("n5r")];
    await apply(applyBody(d));
    await apply(applyBody(r));
    await L.setStatus((await L.testerByEmail(d))._id, "declined");
    await L.removeTester((await L.testerByEmail(r))._id);
    await L.sleep(2000);
    assert.equal(L.seenFor(d, "/revoke").length + L.seenFor(r, "/revoke").length, 0);
  });

  test("N6 approve, back to pending and approve again lands on early access", async () => {
    const e = mail("n6");
    const row = await approved(e);
    await L.setStatus(row._id, "pending");
    await L.approve(row._id);
    await settleAll(e);
    await L.sleep(2000);
    await settleAll(e);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["early_access"]);
  });
});

describe("F-W3-11 / F-W3-3 backend state on the row, and approve as the repair", () => {
  test("N7 a push that gave up shows on the row; approve on the approved row pushes again and clears it", async () => {
    const e = mail("n7");
    await apply(applyBody(e));
    const id = (await L.testerByEmail(e))._id;
    await withMode({ kind: "down" }, async () => {
      await L.approve(id);
      await assert.rejects(L.approveOnBackend(e, 5), /gave up/);
    });
    const failed = await L.testerByEmail(e);
    assert.equal(failed.backendFailure?.op, "approve", JSON.stringify(failed));
    assert.equal((await L.approve(id)).alreadyApproved, true);
    const end = Date.now() + 20_000;
    while ((await L.dbRows(e)).map((x) => x.status)[0] !== "early_access" && Date.now() < end) await L.sleep(500);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["early_access"]);
    assert.equal((await L.testerByEmail(e)).backendFailure, undefined);
  });
});

describe("F-W3-2 the erase hook (C1)", () => {
  test("N8 refuses a missing or wrong key and a missing email", async () => {
    const e = mail("n8");
    await apply(applyBody(e));
    assert.equal((await erase(e, null)).status, 401);
    assert.equal((await erase(e, "wrong")).status, 401);
    assert.equal((await erase(e, "")).status, 401);
    assert.equal((await erase("", undefined)).status, 400);
    assert.ok(await L.testerByEmail(e), "nothing erased");
  });

  test("N9 erases the tester, the legacy waitlist row and the device link, fixes the counters, and is idempotent", async () => {
    const e = mail("n9");
    const did = crypto.randomUUID();
    const seen = await L.publicClient.mutation(L.api.analytics.track, {
      sessionId: crypto.randomUUID(), newSession: true, path: "/", device: "desktop", deviceId: did, consent: "granted",
    });
    assert.equal(seen.ok, true, "precondition: the device row exists");
    await L.publicClient.mutation(L.api.waitlist.submit, { email: e.toUpperCase(), agreed: true });
    await apply(applyBody(e), { cookies: COOKIES(did) });
    const row = await L.testerByEmail(e);
    await L.approve(row._id);
    await settleAll(e);
    const device = async () => (await L.table("devices")).find((x) => x.deviceId === did);
    const signupsBefore = (await device())?.signups;
    const before = await counts();

    const r = await erase(` ${e.toUpperCase()} `);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.erased, true);
    assert.equal(r.json.removed.testers, 1);
    assert.equal(r.json.removed.waitlist, 1);
    assert.equal(await L.testerByEmail(e), null);
    assert.equal((await L.table("waitlist")).filter((w) => w.email === e).length, 0);
    const after = await counts();
    assert.deepEqual([after.total, after.approved], [before.total - 1, before.approved - 1]);
    assert.equal(signupsBefore, 1, "precondition: the signup was linked to the device");
    assert.equal((await device()).signups, 0);
    assert.equal(L.seenFor(e, "/revoke").length, 0, "the erase hook sends nothing back to the backend");

    const again = await erase(e);
    assert.equal(again.status, 200);
    assert.equal(again.json.erased, true);
    assert.ok(Object.values(again.json.removed).every((n) => n === 0), JSON.stringify(again.json));
    assert.deepEqual(await counts(), after);
  });

  test("N13 spine, gate on: sign up, delete the account, re-join, approval again, sign up again", async () => {
    const e = mail("n13");
    await approved(e);
    const first = await L.login(GATE_ON, e);
    assert.ok(first.ok && first.isNew, JSON.stringify(first));
    assert.ok((await L.deleteAccount(GATE_ON, first.access)).ok);
    assert.equal(await L.testerByEmail(e), null, "the account deletion erased the tester row");
    const back = await apply(applyBody(e));
    assert.equal(back.json.duplicate, false);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["waitlist"], "not admitted before approval");
    await approved(e);
    const again = await L.login(GATE_ON, e);
    assert.ok(again.ok && again.isNew, JSON.stringify(again));
  });

  test("N10 after the erase hook the same address applies as a new applicant", async () => {
    const e = mail("n10");
    const first = await apply(applyBody(e));
    await erase(e);
    const again = await apply(applyBody(e));
    assert.equal(again.json.duplicate, false);
    assert.ok(again.json.position > first.json.position);
  });
});

describe("F-W3-4 / F-W3-10 duplicates", () => {
  test("N11 a duplicate is told its place without a status, is not patched, and is forwarded again", async () => {
    const e = mail("n11");
    const first = await apply(applyBody(e));
    const again = await apply(applyBody(e, { firstName: "Other", device: "samsung" }));
    assert.equal(again.status, 200);
    assert.equal(again.json.duplicate, true);
    assert.equal(again.json.position, first.json.position);
    assert.equal("status" in again.json, false);
    const row = await L.testerByEmail(e);
    assert.deepEqual([row.firstName, row.device], ["Wanja", "android"]);
    assert.equal(L.seenFor(e, "/users").length, 2);
  });
});

describe("F-W3-8 addresses login refuses", () => {
  test("N12 special-use domains and stray dots are refused with a message; example.com is not", async () => {
    for (const e of [
      "a@x.invalid", "a@x.test", "a@x.localhost", "a@x.local", "a@x.onion", "a@x.in-addr.arpa", "a@test",
      "a@x.com.", "a..b@x.com", ".a@x.com", "a.@x.com", "a@x..com",
    ]) {
      const r = await apply(applyBody(e));
      assert.equal(r.status, 400, `${e} → ${r.status} ${JSON.stringify(r.json)}`);
      assert.ok(r.json?.error, e);
    }
    assert.equal((await apply(applyBody(mail("n12")))).status, 200);
  });
});
