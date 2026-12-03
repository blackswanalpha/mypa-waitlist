// Waitlist → approve → login → delete → return, across the waitlist site,
// its Convex functions and mypa-backend. Every assertion states the CORRECT
// behaviour, so a failing test is a defect.
//
// Needs the local stack from scripts/lifecycle/README.md. Run:
//   W3_CONVEX_ADMIN_KEY_FILE=… W3_SERVICE_KEY=… node --test --test-concurrency=1 scripts/lifecycle/
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as L from "./lib.mjs";

const { GATE_ON, GATE_OFF, proxy, mail, apply, applyBody } = L;
const INVITE_ONLY = /invite-only/;
const COOKIES = (deviceId) => ({ mypa_consent: `v1.granted.${Math.floor(Date.now() / 1000)}`, mypa_did: deviceId });
const uuid = () => crypto.randomUUID();

before(async () => {
  await L.startProxy();
  await L.setupConvex();
});
after(async () => {
  proxy.mode = { kind: "ok" };
  await L.stopProxy();
});

/** apply → admin approve → wait for the backend push. Returns the tester row. */
async function applyAndApprove(email, extra) {
  const r = await apply(applyBody(email, extra));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const row = await L.testerByEmail(email);
  await L.approve(row._id);
  await L.settle(email);
  return row;
}

async function withMode(mode, fn) {
  proxy.mode = mode;
  try {
    return await fn();
  } finally {
    proxy.mode = { kind: "ok" };
  }
}

/** Wait for an approveOnBackend job for `email` to leave pending/running. Returns all jobs. */
async function jobsAfterRun(email, ms = 20_000) {
  await L.settle(email, ms);
  return L.scheduledFor(email);
}
const states = (jobs) => jobs.map((j) => `${j.args[0].attempt ?? 0}:${j.state.kind}`).sort();

/**
 * Wait until the backend row for `email` has `status`, i.e. the push the
 * test just caused has landed. Returns on timeout so the caller's own
 * assertion reports what the backend did instead.
 */
async function backendReaches(email, status, ms = 20_000) {
  const end = Date.now() + ms;
  while ((await L.dbRows(email)).map((x) => x.status)[0] !== status && Date.now() < end) await L.sleep(500);
}

// ─── Scenarios: apply ────────────────────────────────────────────────────────
describe("scenarios: apply", () => {
  test("S01 new signup saves a pending row and forwards it to the backend waitlist", async () => {
    const e = mail("s01");
    const r = await apply(applyBody(e));
    assert.equal(r.status, 200);
    assert.equal(r.json.duplicate, false);
    assert.equal(r.json.status, "pending");
    assert.equal((await L.testerByEmail(e)).status, "pending");
    assert.equal(L.seenFor(e, "/users").length, 1);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["waitlist"]);
  });

  test("S02 duplicate pending returns no status, changes nothing and is forwarded again", async () => {
    const e = mail("s02");
    await apply(applyBody(e));
    const r = await apply(applyBody(e, { firstName: "Changed", device: "samsung" }));
    assert.equal(r.json.duplicate, true);
    assert.equal("status" in r.json, false, JSON.stringify(r.json));
    const row = await L.testerByEmail(e);
    assert.equal(row.firstName, "Wanja");
    assert.equal(row.device, "android");
    assert.equal(L.seenFor(e, "/users").length, 2);
  });

  test("S03 duplicate approved returns no status and changes nothing", async () => {
    const e = mail("s03");
    await applyAndApprove(e);
    const r = await apply(applyBody(e, { firstName: "Other" }));
    assert.equal(r.json.duplicate, true);
    assert.equal("status" in r.json, false, JSON.stringify(r.json));
    assert.equal((await L.testerByEmail(e)).firstName, "Wanja", "approved rows are not edited");
  });

  test("S04 duplicate declined returns no status and changes nothing", async () => {
    const e = mail("s04");
    await apply(applyBody(e));
    await L.setStatus((await L.testerByEmail(e))._id, "declined");
    const r = await apply(applyBody(e, { firstName: "Other" }));
    assert.equal(r.json.duplicate, true);
    assert.equal("status" in r.json, false, JSON.stringify(r.json));
    const row = await L.testerByEmail(e);
    assert.deepEqual([row.firstName, row.status], ["Wanja", "declined"]);
  });

  test("S05 a removed row can re-apply, gets a new position and is forwarded again", async () => {
    const e = mail("s05");
    const first = await apply(applyBody(e));
    await L.removeTester((await L.testerByEmail(e))._id);
    const again = await apply(applyBody(e));
    assert.equal(again.json.duplicate, false);
    assert.ok(again.json.position > first.json.position);
    assert.equal(L.seenFor(e, "/users").length, 2);
    assert.equal((await L.dbRows(e)).length, 1, "backend keeps one row");
  });

  test("S06 upper-case email collapses to the lower-case row on both systems", async () => {
    const e = mail("s06");
    const r1 = await apply(applyBody(e.toUpperCase()));
    const r2 = await apply(applyBody(e));
    assert.equal(r1.json.duplicate, false);
    assert.equal(r2.json.duplicate, true);
    assert.equal((await L.testerByEmail(e)).email, e);
    assert.equal((await L.dbRows(e)).length, 1);
  });

  test("S07 whitespace around the email is trimmed on both systems", async () => {
    const e = mail("s07");
    await apply(applyBody(`  ${e}\t`));
    const r = await apply(applyBody(e));
    assert.equal(r.json.duplicate, true);
    assert.deepEqual(L.seenFor(e, "/users")[0].emails, [e]);
    assert.equal((await L.dbRows(e)).length, 1);
  });

  test("S08 honeypot reports success and writes nothing anywhere", async () => {
    const e = mail("s08");
    const r = await apply(applyBody(e, { website: "http://spam" }));
    assert.equal(r.status, 200);
    assert.equal(r.json.position, 0);
    assert.equal(await L.testerByEmail(e), null);
    assert.equal(L.seenFor(e).length, 0);
  });

  test("S09 missing consent is refused", async () => {
    const e = mail("s09");
    const r = await apply(applyBody(e, { agreed: false }));
    assert.equal(r.status, 400);
    assert.equal(await L.testerByEmail(e), null);
  });

  test("S10 consent as the string 'true' is refused", async () => {
    const r = await apply(applyBody(mail("s10"), { agreed: "true" }));
    assert.equal(r.status, 400);
  });

  test("S11 closed program refuses a new email with 409 closed, nothing forwarded", async () => {
    const e = mail("s11");
    await L.setProgram({ signupsOpen: false });
    try {
      const r = await apply(applyBody(e));
      assert.equal(r.status, 409);
      assert.equal(r.json.code, "closed");
    } finally {
      await L.setProgram({ signupsOpen: true });
    }
    assert.equal(await L.testerByEmail(e), null);
    assert.equal(L.seenFor(e).length, 0);
  });

  test("S12 closed program still answers a returning pending visitor with their place", async () => {
    const e = mail("s12");
    const first = await apply(applyBody(e));
    await L.setProgram({ signupsOpen: false });
    try {
      const r = await apply(applyBody(e));
      assert.equal(r.status, 200);
      assert.equal(r.json.position, first.json.position);
    } finally {
      await L.setProgram({ signupsOpen: true });
    }
  });

  test("S13 the per-email limit answers 429 busy on the 6th insert in an hour", async () => {
    const e = mail("s13");
    for (let i = 0; i < 5; i++) {
      assert.equal((await apply(applyBody(e))).status, 200);
      await L.removeTester((await L.testerByEmail(e))._id);
    }
    const r = await apply(applyBody(e));
    assert.equal(r.status, 429);
    assert.equal(r.json.code, "busy");
  });

  test("S14 a malformed email is refused", async () => {
    assert.equal((await apply(applyBody("not-an-email"))).status, 400);
  });

  test("S15 a missing device is refused", async () => {
    assert.equal((await apply(applyBody(mail("s15"), { device: undefined }))).status, 400);
  });

  test("S16 a bad phone number is refused by Convex with code invalid", async () => {
    const r = await apply(applyBody(mail("s16"), { phone: "abc" }));
    assert.equal(r.status, 400);
    assert.equal(r.json.code, "invalid");
  });

  test("S17 a 101-character first name is refused", async () => {
    assert.equal((await apply(applyBody(mail("s17"), { firstName: "x".repeat(101) }))).status, 400);
  });

  test("S18 approving an iPhone tester is refused and nothing reaches the backend", async () => {
    const e = mail("s18");
    await apply(applyBody(e, { device: "iphone" }));
    await assert.rejects(L.approve((await L.testerByEmail(e))._id), /iPhone/);
    assert.equal((await L.scheduledFor(e)).length, 0);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["waitlist"]);
  });

  test("S19 setDevice to android then approve gives backend early access", async () => {
    const e = mail("s19");
    await apply(applyBody(e, { device: "iphone" }));
    const id = (await L.testerByEmail(e))._id;
    await L.setDevice(id, "android");
    await L.approve(id);
    await L.settle(e);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["early_access"]);
  });

  test("S20 two concurrent applies for one email make one row and both are forwarded", async () => {
    const e = mail("s20");
    const rs = await Promise.all([apply(applyBody(e)), apply(applyBody(e))]);
    assert.equal(rs.filter((r) => r.json.duplicate === false).length, 1);
    assert.equal((await L.adminList()).filter((t) => t.email === e).length, 1);
    assert.equal(L.seenFor(e, "/users").length, 2);
  });

  test("S21 consent + device cookie links the device id to the tester", async () => {
    const e = mail("s21");
    const did = uuid();
    await apply(applyBody(e), { cookies: COOKIES(did) });
    assert.equal((await L.testerByEmail(e)).deviceId, did);
  });

  test("S22 no consent cookie means no device link", async () => {
    const e = mail("s22");
    await apply(applyBody(e), { cookies: { mypa_did: uuid() } });
    assert.equal((await L.testerByEmail(e)).deviceId, undefined);
  });

  test("S23 Global Privacy Control means no device link", async () => {
    const e = mail("s23");
    await apply(applyBody(e), { cookies: COOKIES(uuid()), headers: { "sec-gpc": "1" } });
    assert.equal((await L.testerByEmail(e)).deviceId, undefined);
  });
});

// ─── Scenarios: admin transitions ────────────────────────────────────────────
describe("scenarios: admin transitions", () => {
  test("S24 approve moves the row to approved and the backend row to early_access", async () => {
    const e = mail("s24");
    await applyAndApprove(e);
    const row = await L.testerByEmail(e);
    assert.equal(row.status, "approved");
    assert.equal(row.approvedBy, "admin@w3.example.test");
    assert.deepEqual(states(await L.scheduledFor(e)), ["0:success"]);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["early_access"]);
  });

  test("S25 approving an approved row pushes it to the backend again (the repair)", async () => {
    const e = mail("s25");
    const row = await applyAndApprove(e);
    assert.equal(L.seenFor(e, "/approve").length, 1);
    assert.equal((await L.approve(row._id)).alreadyApproved, true);
    await L.settle(e);
    assert.deepEqual(states(await L.scheduledFor(e)), ["0:success", "0:success"]);
    assert.equal(L.seenFor(e, "/approve").length, 2);
  });

  test("S26 approve without an invite link is refused and leaves the row pending", async () => {
    const e = mail("s26");
    await apply(applyBody(e));
    const id = (await L.testerByEmail(e))._id;
    await L.setProgram({ inviteLink: "" });
    try {
      await assert.rejects(L.approve(id), /invite link/);
    } finally {
      await L.setProgram({ inviteLink: "https://appdistribution.firebase.dev/i/w3-local" });
    }
    assert.equal((await L.testerByEmail(e)).status, "pending");
    assert.equal((await L.scheduledFor(e)).length, 0);
  });

  test("S27 declining a pending tester keeps them out of a gate-on signup", async () => {
    const e = mail("s27");
    await apply(applyBody(e));
    await L.setStatus((await L.testerByEmail(e))._id, "declined");
    const r = await L.login(GATE_ON, e);
    assert.equal(r.ok, false);
    assert.match(JSON.stringify(r.detail), INVITE_ONLY);
  });

  test("S28 declining an APPROVED tester revokes their backend early access", async () => {
    const e = mail("s28");
    const row = await applyAndApprove(e);
    await L.setStatus(row._id, "declined");
    await backendReaches(e, "waitlist");
    const r = await L.login(GATE_ON, e);
    assert.equal(
      r.ok,
      false,
      `a declined tester signed up on the gate-on backend (backend row was ${JSON.stringify((await L.dbRows(e)).map((x) => x.status))})`,
    );
  });

  test("S29 moving an approved tester back to pending clears approvedAt/approvedBy", async () => {
    const e = mail("s29");
    const row = await applyAndApprove(e);
    await L.setStatus(row._id, "pending");
    const now = await L.testerByEmail(e);
    assert.equal(now.status, "pending");
    assert.equal(now.approvedAt, undefined);
    assert.equal(now.approvedBy, undefined);
  });

  test("S30 setStatus to the same status is a no-op on the counters", async () => {
    const e = mail("s30");
    await apply(applyBody(e));
    const id = (await L.testerByEmail(e))._id;
    const before = (await L.adminClient.query(L.api.testers.overview, {})).counts;
    assert.equal(await L.setStatus(id, "pending"), null);
    const after = (await L.adminClient.query(L.api.testers.overview, {})).counts;
    assert.deepEqual(after, before);
  });

  test("S31 removing an approved tester also removes their backend early access", async () => {
    const e = mail("s31");
    const row = await applyAndApprove(e);
    await L.removeTester(row._id);
    assert.equal(await L.testerByEmail(e), null);
    const r = await L.login(GATE_ON, e);
    assert.equal(r.ok, false, "a removed (spam/test) tester still signed up on the gate-on backend");
  });

  test("S32 remove gives the spot back but never reuses a position", async () => {
    const e1 = mail("s32a");
    const e2 = mail("s32b");
    const a = await apply(applyBody(e1));
    const before = (await L.adminClient.query(L.api.testers.overview, {})).counts;
    await L.removeTester((await L.testerByEmail(e1))._id);
    const after = (await L.adminClient.query(L.api.testers.overview, {})).counts;
    assert.equal(after.total, before.total - 1);
    assert.equal(after.pending, before.pending - 1);
    const b = await apply(applyBody(e2));
    assert.ok(b.json.position > a.json.position);
  });

  test("S33 resendGuide on an approved tester counts a second send", async () => {
    const e = mail("s33");
    const row = await applyAndApprove(e);
    await L.resendGuide(row._id);
    assert.equal((await L.testerByEmail(e)).guideSends, 2);
  });

  test("S34 resendGuide on a pending tester is refused", async () => {
    const e = mail("s34");
    await apply(applyBody(e));
    await assert.rejects(L.resendGuide((await L.testerByEmail(e))._id), /Only approved/);
  });

  test("S35 pushApproved schedules one backend push per approved row", async () => {
    const approved = (await L.adminList()).filter((t) => t.status === "approved").length;
    assert.equal(await L.pushApproved(), approved);
  });
});

// ─── Scenarios: backend faults ───────────────────────────────────────────────
describe("scenarios: backend faults during forward and approve", () => {
  for (const [id, mode] of [
    ["S36", { kind: "down" }],
    ["S37", { kind: "slow", ms: 7000 }],
    ["S38", { kind: "status", status: 401 }],
    ["S39", { kind: "status", status: 500 }],
    ["S40", { kind: "status", status: 422 }],
  ]) {
    test(`${id} backend ${mode.kind}${mode.status ?? ""} during the forward: the visitor still gets their spot within 6 s`, async () => {
      const e = mail(id.toLowerCase());
      const r = await withMode(mode, () => apply(applyBody(e)));
      assert.equal(r.status, 200);
      assert.equal(r.json.duplicate, false);
      assert.ok(r.ms < 6000, `took ${r.ms} ms`);
      assert.equal((await L.testerByEmail(e)).status, "pending");
    });
  }

  test("S41 a forward that failed is repaired when the visitor applies again", async () => {
    const e = mail("s41");
    await withMode({ kind: "status", status: 503 }, () => apply(applyBody(e)));
    assert.equal((await L.dbRows(e)).length, 0);
    const again = await apply(applyBody(e));
    assert.equal(again.json.duplicate, true);
    assert.equal(
      (await L.dbRows(e)).length,
      1,
      "the backend never learns of a signup whose first forward failed",
    );
  });

  test("S42 approve repairs a signup the backend never received", async () => {
    const e = mail("s42");
    await withMode({ kind: "down" }, () => apply(applyBody(e)));
    assert.equal((await L.dbRows(e)).length, 0);
    await L.approve((await L.testerByEmail(e))._id);
    await L.settle(e);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["early_access"]);
  });

  for (const [id, mode, label] of [
    ["S43", { kind: "down" }, "down"],
    ["S44", { kind: "status", status: 502 }, "502"],
  ]) {
    test(`${id} backend ${label} at approve: the push fails and a 1-minute retry is queued`, async () => {
      const e = mail(id.toLowerCase());
      await apply(applyBody(e));
      const jobs = await withMode(mode, async () => {
        await L.approve((await L.testerByEmail(e))._id);
        return jobsAfterRun(e);
      });
      assert.equal((await L.testerByEmail(e)).status, "approved");
      assert.ok(states(jobs).includes("0:failed"), states(jobs).join());
      const retry = jobs.find((j) => j.args[0].attempt === 1);
      assert.ok(retry, "retry queued");
      assert.ok(retry.scheduledTime - jobs.find((j) => !j.args[0].attempt).scheduledTime >= 59_000);
    });
  }

  test("S45 backend 401 at approve: the push fails, is not retried, and the row records the failure", async () => {
    const e = mail("s45");
    await apply(applyBody(e));
    const jobs = await withMode({ kind: "status", status: 401 }, async () => {
      await L.approve((await L.testerByEmail(e))._id);
      return jobsAfterRun(e);
    });
    const row = await L.testerByEmail(e);
    assert.equal(row.status, "approved");
    assert.deepEqual(states(jobs), ["0:failed"]);
    assert.equal(row.backendFailure?.op, "approve", JSON.stringify(row));
    assert.match(row.backendFailure.error, /401/);
  });

  test("S46 backend answers invalid: the push fails without a retry", async () => {
    const e = mail("s46");
    await apply(applyBody(e));
    const jobs = await withMode(
      { kind: "status", status: 200, body: JSON.stringify({ approved: 0, invalid: [e] }) },
      async () => {
        await L.approve((await L.testerByEmail(e))._id);
        return jobsAfterRun(e);
      },
    );
    assert.deepEqual(states(jobs), ["0:failed"]);
  });

  test("S47 approveOnBackend for a missing row makes no backend call", async () => {
    const e = mail("s47");
    await withMode({ kind: "down" }, () => L.approveOnBackend(e, 4));
    assert.equal(L.seenFor(e, "/approve").length, 0);
    assert.equal((await L.scheduledFor(e)).length, 0);
  });

  test("S48 approveOnBackend for a row that is not approved makes no backend call", async () => {
    const e = mail("s48");
    await apply(applyBody(e));
    await withMode({ kind: "down" }, () => L.approveOnBackend(e, 5));
    assert.equal(L.seenFor(e, "/approve").length, 0);
    assert.equal((await L.scheduledFor(e)).length, 0);
  });

  test("S49 after the push gives up the admin can see the tester is not admitted on the backend", async () => {
    const e = mail("s49");
    await apply(applyBody(e));
    await withMode({ kind: "down" }, async () => {
      await L.approve((await L.testerByEmail(e))._id);
      // Let the first push fail while the backend is down, so it cannot land afterwards and clear the failure.
      const end = Date.now() + 20_000;
      while (!states(await L.scheduledFor(e)).includes("0:failed") && Date.now() < end) await L.sleep(500);
      await assert.rejects(L.approveOnBackend(e, 5), /gave up/);
    });
    // The admin list is what the Testers tab renders (components/admin/testers-tab.tsx).
    const row = await L.testerByEmail(e);
    assert.equal(row.backendFailure?.op, "approve", `admin row has no backend state: ${JSON.stringify(row)}`);
  });

  test("S50 a slow backend at approve still lands early access once it answers", async () => {
    const e = mail("s50");
    await apply(applyBody(e));
    await withMode({ kind: "slow", ms: 5000 }, async () => {
      await L.approve((await L.testerByEmail(e))._id);
      await L.settle(e, 30_000);
    });
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["early_access"]);
  });
});

// ─── Experiments: the spine and the hypotheses ───────────────────────────────
describe("experiments", () => {
  test("X1 spine, gate ON: approved tester signs up, deletes, re-applies and can sign up again", async () => {
    const e = mail("x1");
    await applyAndApprove(e);
    const first = await L.login(GATE_ON, e);
    assert.ok(first.ok && first.isNew, JSON.stringify(first));
    const del = await L.deleteAccount(GATE_ON, first.access);
    assert.ok(del.ok, JSON.stringify(del));
    assert.equal((await L.dbRows(e)).length, 0, "erasure leaves no row under the original email");

    const back = await apply(applyBody(e));
    assert.equal(back.status, 200);
    const admin = await L.approve((await L.testerByEmail(e))._id);
    await backendReaches(e, "early_access");
    const again = await L.login(GATE_ON, e);
    assert.ok(
      again.ok,
      `returning person refused: re-apply=${JSON.stringify(back.json)} forwarded=${L.seenFor(e, "/users").length} ` +
        `approve=${JSON.stringify(admin)} login=${again.status} ${JSON.stringify(again.detail)}`,
    );
  });

  test("X2 spine, gate OFF: the returning person gets a fresh account", async () => {
    const e = mail("x2");
    await applyAndApprove(e);
    const first = await L.login(GATE_OFF, e);
    assert.ok(first.ok && first.isNew);
    assert.ok((await L.deleteAccount(GATE_OFF, first.access)).ok);
    await apply(applyBody(e));
    const again = await L.login(GATE_OFF, e);
    assert.ok(again.ok && again.isNew, JSON.stringify(again));
  });

  test("X3 H3: pushApproved after an account deletion does not re-create the erased email", async () => {
    const e = mail("x3");
    await applyAndApprove(e);
    const s = await L.login(GATE_ON, e);
    assert.ok((await L.deleteAccount(GATE_ON, s.access)).ok);
    assert.equal((await L.dbRows(e)).length, 0);
    await L.pushApproved();
    await L.settle(e, 60_000);
    const rows = await L.dbRows(e);
    assert.equal(rows.length, 0, `resurrected: ${JSON.stringify(rows)}`);
  });

  test("X4 H3: a pending approve retry that fires after deletion does not re-create the erased email", async () => {
    const e = mail("x4");
    await apply(applyBody(e));
    await withMode({ kind: "down" }, async () => {
      await L.approve((await L.testerByEmail(e))._id);
      await L.settle(e);
    });
    // Gate off: the person signs up while the push is still retrying, then leaves.
    const s = await L.login(GATE_OFF, e);
    assert.ok(s.ok, JSON.stringify(s));
    assert.ok((await L.deleteAccount(GATE_OFF, s.access)).ok);
    assert.equal((await L.dbRows(e)).length, 0);
    // The 1-minute retry fires against a healthy backend.
    const deadline = Date.now() + 120_000;
    while (!states(await L.scheduledFor(e)).includes("1:success") && Date.now() < deadline) await L.sleep(3000);
    assert.ok(states(await L.scheduledFor(e)).includes("1:success"), states(await L.scheduledFor(e)).join());
    const rows = await L.dbRows(e);
    assert.equal(rows.length, 0, `resurrected by the retry: ${JSON.stringify(rows)}`);
  });

  test("X6 H2: account deletion removes the tester row, and re-applying makes a new pending row", async () => {
    const e = mail("x6");
    const row = await applyAndApprove(e);
    const s = await L.login(GATE_ON, e);
    assert.ok((await L.deleteAccount(GATE_ON, s.access)).ok);
    assert.equal(await L.testerByEmail(e), null, "the erased tester row still exists");
    const back = await apply(applyBody(e));
    assert.equal(back.json.duplicate, false, JSON.stringify(back.json));
    const now = await L.testerByEmail(e);
    assert.equal(now.status, "pending");
    assert.notEqual(now._id, row._id);
  });

  test("X5 H1: deleting the account erases the person from the waitlist deployment", async () => {
    const e = mail("x5");
    const did = uuid();
    await apply(applyBody(e), { cookies: COOKIES(did) });
    const row = await L.testerByEmail(e);
    assert.equal(row.deviceId, did, "precondition: the device link was written");
    await L.approve(row._id);
    await L.settle(e);
    const s = await L.login(GATE_ON, e);
    assert.ok((await L.deleteAccount(GATE_ON, s.access)).ok);

    const left = [];
    const t = await L.testerByEmail(e);
    if (t) left.push(`testers{email,firstName=${t.firstName},lastName=${t.lastName},phone=${t.phone},deviceId=${t.deviceId}}`);
    const mails = (await L.table("emails", "resend")).filter((m) => (m.to ?? []).includes(e));
    if (mails.length) {
      const bodies = await L.resendBodies(mails.map((m) => m.html));
      const named = bodies.filter((b) => b.includes(t?.firstName ?? "Wanja") || b.includes(e)).length;
      left.push(`resend.emails x${mails.length} (to=${e}); resend.content bodies naming the person: ${named}`);
    }
    assert.deepEqual(left, [], `PII left after erasure: ${left.join("; ")}`);
  });
});

// ─── Edge cases ──────────────────────────────────────────────────────────────
describe("edge cases", () => {
  test("E1 the site refuses an address the backend login can never accept (.test)", async () => {
    const e = mail("e1", "w3.example.test");
    const r = await apply(applyBody(e));
    if (r.status === 400) return; // correct: refused up front
    await L.approve((await L.testerByEmail(e))._id);
    await L.settle(e);
    const s = await L.login(GATE_ON, e);
    assert.ok(
      s.ok,
      `site saved + approved ${e} (backend row ${JSON.stringify((await L.dbRows(e)).map((x) => x.status))}) ` +
        `but login answers ${s.status} at ${s.stage}`,
    );
  });

  test("E2 H10: an approved address typed in decomposed Unicode (NFD) can sign up behind the gate", async () => {
    const e = mail("josé-e2"); // "josé" with a combining accent, as macOS/iOS keyboards can send
    await applyAndApprove(e);
    assert.deepEqual((await L.dbRows(e)).map((x) => x.status), ["early_access"]);
    const s = await L.login(GATE_ON, e);
    assert.ok(s.ok, `approved but refused: ${s.status} ${JSON.stringify(s.detail)}`);
  });

  test("E3 H10: a trailing-dot domain is either refused by the site or works at login", async () => {
    const e = `${mail("e3")}.`;
    const r = await apply(applyBody(e));
    if (r.status === 400) return;
    await L.approve((await L.testerByEmail(e))._id);
    await L.settle(e);
    const s = await L.login(GATE_ON, e);
    assert.ok(s.ok, `site saved + approved ${e} but login answers ${s.status} at ${s.stage}`);
  });

  test("E4 H9: the site refuses a tombstone (@deleted.invalid) address", async () => {
    const e = mail("e4");
    await applyAndApprove(e);
    const [acct] = await L.dbRows(e);
    const s = await L.login(GATE_ON, e);
    assert.ok((await L.deleteAccount(GATE_ON, s.access)).ok);
    const tomb = `deleted-${acct.id}@deleted.invalid`;
    const before = await L.dbRows(tomb);
    const r = await apply(applyBody(tomb));
    const after = await L.dbRows(tomb);
    assert.deepEqual(after, before, "the tombstone row must not change");
    assert.equal(r.status, 400, `site saved the tombstone address: ${JSON.stringify(r.json)}`);
  });

  test("E6 H8 seam: a client-chosen X-Forwarded-For is not passed to the backend as the visitor", async () => {
    const e = mail("e6");
    await apply(applyBody(e), { headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.1" } });
    const fwd = L.seenFor(e, "/users")[0];
    assert.ok(fwd, "forwarded");
    assert.notEqual(fwd.xff, "203.0.113.7", `backend was told the visitor is ${fwd.xff}`);
  });

  test("E7 H7 site oracle: a duplicate apply does not reveal another person's status", async () => {
    const approved = mail("e7a");
    const declined = mail("e7d");
    await applyAndApprove(approved);
    await apply(applyBody(declined));
    await L.setStatus((await L.testerByEmail(declined))._id, "declined");
    const a = await apply(applyBody(approved, { firstName: "Stranger" }));
    const d = await apply(applyBody(declined, { firstName: "Stranger" }));
    assert.deepEqual(
      [a.json.status, d.json.status],
      [undefined, undefined],
      `anyone can read a stranger's status: ${approved}=${a.json.status}, ${declined}=${d.json.status}`,
    );
  });

  test("E8 an unproven re-apply does not overwrite a pending tester's phone and name", async () => {
    const e = mail("e8");
    await apply(applyBody(e));
    await apply(applyBody(e, { firstName: "Mallory", phone: "+1 555 0100 999", device: "samsung" }));
    const row = await L.testerByEmail(e);
    assert.deepEqual(
      [row.firstName, row.phone],
      ["Wanja", "+254 700 000 333"],
      `a stranger rewrote the row: ${row.firstName} ${row.phone} ${row.device}`,
    );
  });

  test("E5 a returning visitor whose account was deleted is not told they are already a tester", async () => {
    const e = mail("e5");
    await applyAndApprove(e);
    const s = await L.login(GATE_ON, e);
    assert.ok((await L.deleteAccount(GATE_ON, s.access)).ok);
    const r = await apply(applyBody(e));
    // waitlist-form.tsx Saved(): duplicate && status approved → "You're already a tester."
    const shown = r.json.duplicate && r.json.status === "approved" ? "Already approved / You're already a tester." : "other";
    assert.notEqual(shown, "Already approved / You're already a tester.", JSON.stringify(r.json));
  });
});
