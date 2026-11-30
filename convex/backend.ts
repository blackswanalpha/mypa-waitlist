import { v } from "convex/values";
import { internalAction, internalMutation, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";

/** Minutes before each retry of a failed push (about 15 h in all), then it gives up. */
const RETRY_MINUTES = [1, 5, 30, 120, 720];

/**
 * Tell the product backend an approved tester may sign up:
 * POST {BACKEND_URL}/api/v1/waitlist-sync/approve with the X-Service-Key
 * shared secret (BACKEND_SERVICE_KEY must equal the backend's
 * CONVEX_SERVICE_KEY). The backend's signup gate reads this, not the
 * testers table, so without it an approved tester is told MyPA is
 * invite-only. Idempotent on the backend; scheduled from testers.approve.
 * Convex runs a scheduled action once, so a failed push schedules its own
 * retry.
 */
export const approveOnBackend = internalAction({
  args: { email: v.string(), attempt: v.optional(v.number()) },
  handler: async (ctx, { email, attempt = 0 }): Promise<void> => {
    const backendUrl = process.env.BACKEND_URL;
    const serviceKey = process.env.BACKEND_SERVICE_KEY;
    if (!backendUrl || !serviceKey) {
      console.error(
        "approveOnBackend: BACKEND_URL / BACKEND_SERVICE_KEY not set on this Convex deployment; " +
          `${email} is approved here but not on the backend. ` +
          "Set them, then run `npx convex run backend:pushApproved`.",
      );
      return;
    }
    let res: Response;
    try {
      res = await fetch(`${backendUrl.replace(/\/$/, "")}/api/v1/waitlist-sync/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Service-Key": serviceKey },
        body: JSON.stringify({ entries: [{ email }] }),
      });
    } catch (e) {
      return retry(ctx, email, attempt, String(e));
    }
    if (!res.ok) {
      return retry(ctx, email, attempt, `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
    const { invalid = [] } = (await res.json().catch(() => ({}))) as { invalid?: string[] };
    if (invalid.length > 0) {
      // The backend's address check is stricter than this site's, so a retry
      // would get the same answer.
      throw new Error(`approveOnBackend ${email}: the backend refused the address as invalid`);
    }
  },
});

async function retry(ctx: ActionCtx, email: string, attempt: number, why: string): Promise<never> {
  const wait = RETRY_MINUTES[attempt];
  if (wait !== undefined) {
    await ctx.scheduler.runAfter(wait * 60_000, internal.backend.approveOnBackend, {
      email,
      attempt: attempt + 1,
    });
  }
  // Thrown so each failure shows in the Convex logs as a failed function.
  throw new Error(
    `approveOnBackend ${email}: ${why}; ${wait === undefined ? "gave up" : `retrying in ${wait} min`}`,
  );
}

/**
 * Push every approved tester to the backend again: the backfill for testers
 * approved before this existed, and the repair after a push gave up or the
 * env was missing. `npx convex run backend:pushApproved` (add `--prod` for
 * prod). One push a second, under the backend's 100 a minute per IP.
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
