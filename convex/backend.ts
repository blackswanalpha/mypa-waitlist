import { v } from "convex/values";
import { internalAction } from "./_generated/server";

/**
 * Tell the product backend an approved tester may sign up:
 * POST {BACKEND_URL}/api/v1/waitlist-sync/approve with the X-Service-Key
 * shared secret (BACKEND_SERVICE_KEY must equal the backend's
 * CONVEX_SERVICE_KEY). The backend's signup gate reads this, not the
 * testers table, so without it an approved tester is told MyPA is
 * invite-only. Idempotent on the backend; scheduled from testers.approve.
 */
export const approveOnBackend = internalAction({
  args: { email: v.string() },
  handler: async (_ctx, { email }) => {
    const backendUrl = process.env.BACKEND_URL;
    const serviceKey = process.env.BACKEND_SERVICE_KEY;
    if (!backendUrl || !serviceKey) {
      console.error(
        "approveOnBackend: BACKEND_URL / BACKEND_SERVICE_KEY not set on this Convex deployment; " +
          `${email} is approved here but not on the backend`,
      );
      return;
    }
    const res = await fetch(`${backendUrl.replace(/\/$/, "")}/api/v1/waitlist-sync/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Service-Key": serviceKey },
      body: JSON.stringify({ entries: [{ email }] }),
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      // Thrown so the failure shows in the Convex logs as a failed function.
      throw new Error(`approveOnBackend ${email}: HTTP ${res.status} ${body}`);
    }
  },
});
