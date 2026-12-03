import { components } from "./_generated/api";
import { internalMutation } from "./_generated/server";

/**
 * How long the Resend component keeps a sent mail: its recipient, subject and
 * rendered body, which names the person. Account erasure cannot reach these
 * rows (the component has no per-address delete), so this bound is what makes
 * them go. 30 days keeps the Testers tab's guide-mail status for a month.
 */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export const prune = internalMutation({
  args: {},
  handler: async (ctx) => {
    await ctx.scheduler.runAfter(0, components.resend.lib.cleanupOldEmails, { olderThan: KEEP_MS });
    await ctx.scheduler.runAfter(0, components.resend.lib.cleanupAbandonedEmails, {
      olderThan: KEEP_MS,
    });
  },
});
