import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";

/** Minutes before each retry of a failed push (about 15 h in all), then it gives up. */
const RETRY_MINUTES = [1, 5, 30, 120, 720];

/**
 * What a push tells the product backend about one email, at
 * POST {BACKEND_URL}/api/v1/waitlist-sync/{op} with the X-Service-Key shared
 * secret (BACKEND_SERVICE_KEY must equal the backend's CONVEX_SERVICE_KEY).
 * approve: the signup gate admits the email (early access). revoke: it stops
 * admitting it; a real account is left alone. Both are idempotent there.
 */
type Op = "approve" | "revoke";
const OP = v.union(v.literal("approve"), v.literal("revoke"));
type Status = Doc<"testers">["status"];

/** The tester's status now, or null once the row is gone (removed, or erased with the account). */
export const testerStatus = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, { email }): Promise<Status | null> => {
    const row = await ctx.db
      .query("testers")
      .withIndex("by_email", (q) => q.eq("email", email))
      .first();
    return row?.status ?? null;
  },
});

/** Whether `op` still says what the row says: approve while approved, revoke otherwise. */
const holds = (op: Op, status: Status | null) => (op === "approve") === (status === "approved");

/**
 * How the last push for the row ended, for the admin Testers tab: a failure
 * once a push gave up or was refused, cleared by the next push that lands.
 */
export const recordPush = internalMutation({
  args: { email: v.string(), failure: v.optional(v.object({ op: OP, error: v.string(), at: v.number() })) },
  handler: async (ctx, { email, failure }) => {
    const row = await ctx.db
      .query("testers")
      .withIndex("by_email", (q) => q.eq("email", email))
      .first();
    if (row && (failure || row.backendFailure)) await ctx.db.patch(row._id, { backendFailure: failure });
  },
});

/**
 * Give an approved tester early access on the backend, whose signup gate
 * reads that and not the testers table. Scheduled from testers.approve
 * (also on an approved row: that is the repair after a push gave up).
 */
export const approveOnBackend = internalAction({
  args: { email: v.string(), attempt: v.optional(v.number()) },
  handler: (ctx, { email, attempt = 0 }): Promise<void> => push(ctx, "approve", email, attempt),
});

/** Take early access back from a tester declined, put back to pending or removed after approval. */
export const revokeOnBackend = internalAction({
  args: { email: v.string(), attempt: v.optional(v.number()) },
  handler: (ctx, { email, attempt = 0 }): Promise<void> => push(ctx, "revoke", email, attempt),
});

const ACTION = { approve: internal.backend.approveOnBackend, revoke: internal.backend.revokeOnBackend };

/**
 * The row is read when the push fires, not when it was scheduled: a retry or
 * a pushApproved job can outlive the approval, and approving a tester since
 * declined, removed or erased with their account would let them in again.
 * Convex runs a scheduled action once, so a failed push schedules its own
 * retry.
 */
async function push(ctx: ActionCtx, op: Op, email: string, attempt: number): Promise<void> {
  if (!holds(op, await ctx.runQuery(internal.backend.testerStatus, { email }))) return;
  const backendUrl = process.env.BACKEND_URL;
  const serviceKey = process.env.BACKEND_SERVICE_KEY;
  if (!backendUrl || !serviceKey) {
    console.error(
      `${op}OnBackend: BACKEND_URL / BACKEND_SERVICE_KEY not set on this Convex deployment; ` +
        `${email} is not updated on the backend. ` +
        "Set them, then run `npx convex run backend:pushApproved`.",
    );
    return;
  }
  let res: Response;
  try {
    res = await fetch(`${backendUrl.replace(/\/$/, "")}/api/v1/waitlist-sync/${op}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Service-Key": serviceKey },
      body: JSON.stringify({ entries: [{ email }] }),
    });
  } catch (e) {
    return retry(ctx, op, email, attempt, String(e));
  }
  if (!res.ok) {
    const why = `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
    // Any other 4xx (a wrong key, a refused body) gets the same answer again.
    if (res.status < 500 && res.status !== 429) return fail(ctx, op, email, `${why}; not retried`);
    return retry(ctx, op, email, attempt, why);
  }
  const { invalid = [] } = (await res.json().catch(() => ({}))) as { invalid?: string[] };
  if (invalid.length > 0) {
    // The backend's address check is stricter than this site's, so a retry
    // would get the same answer.
    return fail(ctx, op, email, "the backend refused the address as invalid");
  }
  await ctx.runMutation(internal.backend.recordPush, { email });
  // A status change while this push was in flight may have reached the
  // backend first and been overwritten by it; push what the row says now.
  if (!holds(op, await ctx.runQuery(internal.backend.testerStatus, { email }))) {
    await ctx.scheduler.runAfter(0, ACTION[op === "approve" ? "revoke" : "approve"], { email });
  }
}

async function fail(ctx: ActionCtx, op: Op, email: string, why: string): Promise<never> {
  await ctx.runMutation(internal.backend.recordPush, { email, failure: { op, error: why, at: Date.now() } });
  // Thrown so each failure shows in the Convex logs as a failed function.
  throw new Error(`${op}OnBackend ${email}: ${why}`);
}

async function retry(ctx: ActionCtx, op: Op, email: string, attempt: number, why: string): Promise<never> {
  const wait = RETRY_MINUTES[attempt];
  if (wait === undefined) return fail(ctx, op, email, `${why}; gave up`);
  await ctx.scheduler.runAfter(wait * 60_000, ACTION[op], { email, attempt: attempt + 1 });
  throw new Error(`${op}OnBackend ${email}: ${why}; retrying in ${wait} min`);
}

/**
 * Push every approved tester to the backend again: the backfill for testers
 * approved before this existed, and the repair after a push gave up or the
 * env was missing. `npx convex run backend:pushApproved` (add `--prod` for
 * prod). One push a second, under the backend's 100 a minute per IP. Each
 * push re-reads its row, so a tester declined or erased before their turn
 * is skipped.
 */
export const pushApproved = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const rows = await ctx.db
      .query("testers")
      .withIndex("by_status", (q) => q.eq("status", "approved"))
      .collect();
    for (const [i, row] of rows.entries()) {
      await ctx.scheduler.runAfter(i * 1000, internal.backend.approveOnBackend, { email: row.email });
    }
    return rows.length;
  },
});
