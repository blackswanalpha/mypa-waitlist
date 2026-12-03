import { v } from "convex/values";
import { httpAction, internalMutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { bump } from "./counters";
import { MAX_EMAIL } from "./rateLimits";
import { resend } from "./emails/send";

/**
 * Account deletion on the product erases the person here too (contract C1).
 * mypa-backend POSTs {"email"} to {CONVEX_SITE_URL}/erase (its
 * WAITLIST_ERASE_URL) with X-Service-Key = BACKEND_SERVICE_KEY. Every row
 * this deployment keeps for the address goes, so a person who comes back
 * applies as someone new. Idempotent: nothing to erase still answers 200.
 *
 * Not erased: the Resend component's `emails` rows (recipient, subject,
 * status) and `content` rows (the rendered bodies, which name the person).
 * @convex-dev/resend 0.2.5 has no per-address delete, only age-based
 * cleanups across all mail; mailRetention.ts runs those daily, so these rows
 * are gone at most 30 days after the mail was sent.
 */
export const handle = httpAction(async (ctx, req) => {
  if (!(await keyMatches(req.headers.get("X-Service-Key")))) {
    return json(401, { detail: "Invalid service key" });
  }
  const body = (await req.json().catch(() => null)) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > MAX_EMAIL) {
    return json(400, { detail: "email is required" });
  }
  const removed = await ctx.runMutation(internal.erase.person, { email });
  return json(200, { erased: true, removed });
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Constant-time: both sides are hashed to 32 bytes before the compare. */
async function keyMatches(given: string | null): Promise<boolean> {
  const expected = process.env.BACKEND_SERVICE_KEY;
  if (!expected || !given) return false;
  const digest = async (s: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Delete every row kept for `email` and keep the counters true to the rows.
 * testers:seq is left alone so no later signup reuses a position. The
 * legacy waitlist table numbers rows from waitlist:total, so a legacy
 * submit after an erase can repeat a position there.
 */
export const person = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    const removed = {
      testers: await eraseTesters(ctx, email),
      waitlist: await eraseWaitlist(ctx, email),
      emailSends: 0,
      suppressions: 0,
      feedback: 0,
      contactMessages: 0,
    };
    for (const row of await ctx.db.query("emailSends").withIndex("by_email", (q) => q.eq("email", email)).collect()) {
      await ctx.db.delete(row._id);
      removed.emailSends++;
    }
    for (const row of await ctx.db.query("suppressions").withIndex("by_email", (q) => q.eq("email", email)).collect()) {
      await ctx.db.delete(row._id);
      removed.suppressions++;
    }
    // No index and no writer since the forms were removed (ae99653), so the
    // tables are small and fixed; rows were stored as typed.
    const same = (e?: string) => e?.trim().toLowerCase() === email;
    for (const row of await ctx.db.query("feedback").collect()) {
      if (!same(row.email)) continue;
      await ctx.db.delete(row._id);
      await bump(ctx, "feedback:total", -1);
      removed.feedback++;
    }
    for (const row of await ctx.db.query("contactMessages").collect()) {
      if (!same(row.email)) continue;
      await ctx.db.delete(row._id);
      await bump(ctx, "contact:total", -1);
      if (!row.handled) await bump(ctx, "contact:unhandled", -1);
      removed.contactMessages++;
    }
    return removed;
  },
});

async function eraseTesters(ctx: MutationCtx, email: string): Promise<number> {
  const rows = await ctx.db.query("testers").withIndex("by_email", (q) => q.eq("email", email)).collect();
  for (const row of rows) {
    if (row.guideEmailId) {
      // Stops a guide that is still queued; one already sent cannot be.
      await resend.cancelEmail(ctx, row.guideEmailId as Parameters<typeof resend.cancelEmail>[1]).catch(() => {});
    }
    if (row.deviceId) {
      const deviceId = row.deviceId;
      const device = await ctx.db
        .query("devices")
        .withIndex("by_deviceId", (q) => q.eq("deviceId", deviceId))
        .unique();
      if (device?.signups) await ctx.db.patch(device._id, { signups: device.signups - 1 });
    }
    await ctx.db.delete(row._id);
    await bump(ctx, "testers:total", -1);
    await bump(ctx, `testers:${row.status}`, -1);
  }
  return rows.length;
}

async function eraseWaitlist(ctx: MutationCtx, email: string): Promise<number> {
  const rows = await ctx.db.query("waitlist").withIndex("by_email", (q) => q.eq("email", email)).collect();
  for (const row of rows) {
    if (row.referredBy) {
      const code = row.referredBy;
      const referrer = await ctx.db
        .query("waitlist")
        .withIndex("by_referralCode", (q) => q.eq("referralCode", code))
        .first();
      if (referrer?.referralCount) await ctx.db.patch(referrer._id, { referralCount: referrer.referralCount - 1 });
      await bump(ctx, "waitlist:referred", -1);
    }
    await ctx.db.delete(row._id);
    await bump(ctx, "waitlist:total", -1);
    await bump(ctx, `waitlist:${row.status}`, -1);
  }
  return rows.length;
}
