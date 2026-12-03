import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { authTables } from "@convex-dev/auth/server";

/**
 * mypa-waitlist schema — an ISOLATED deployment, separate from the product
 * backend. Holds marketing-site submissions plus the Convex Auth tables that
 * back the admin login.
 */
export default defineSchema({
  // users, authAccounts, authSessions, authVerificationCodes, ...
  ...authTables,

  // Early-access signups. "invited" is the whitelisted state (labelled
  // "Whitelisted" in the admin UI): those rows are synced to the product
  // backend's launch allowlist.
  waitlist: defineTable({
    name: v.optional(v.string()), // the landing form asks for email only
    email: v.string(),
    phone: v.optional(v.string()),
    status: v.union(
      v.literal("pending"),
      v.literal("invited"),
      v.literal("registered"),
    ),
    source: v.optional(v.string()), // e.g. "landing", "hero"
    createdAt: v.number(),
    consentAt: v.optional(v.number()), // when the signup ticked the consent box
    whitelistedAt: v.optional(v.number()), // when status flipped to "invited"
    syncedAt: v.optional(v.number()), // last successful push to the backend
    // Viral loop — minted at insert (backfilled for older rows).
    referralCode: v.optional(v.string()), // 8-char base36 share code
    referredBy: v.optional(v.string()), // referralCode of the referring signup
    referralCount: v.optional(v.number()), // signups attributed to this row
    position: v.optional(v.number()), // 1-based queue position at signup
    // First-touch acquisition attribution, captured client-side at signup.
    utmSource: v.optional(v.string()),
    utmMedium: v.optional(v.string()),
    utmCampaign: v.optional(v.string()),
    utmTerm: v.optional(v.string()),
    utmContent: v.optional(v.string()),
    gclid: v.optional(v.string()),
    fbclid: v.optional(v.string()),
    referrerDomain: v.optional(v.string()), // e.g. "news.ycombinator.com"
    landingPath: v.optional(v.string()), // first page seen, no query string
  })
    .index("by_email", ["email"])
    .index("by_createdAt", ["createdAt"])
    .index("by_status", ["status"])
    .index("by_referralCode", ["referralCode"])
    .index("by_referralCount", ["referralCount"]),

  // The early-tester program: the landing form writes here. An admin approves
  // a row, which emails the Firebase App Distribution invite and install
  // guide. The build is Android-only, so `device` picks the guide (Samsung
  // adds the Auto Blocker steps) and keeps iPhone rows from being approved.
  testers: defineTable({
    firstName: v.optional(v.string()), // required by the form; optional for rows that predate it
    lastName: v.optional(v.string()),
    phone: v.optional(v.string()), // optional, as typed (spaces and + kept)
    email: v.string(),
    device: v.union(
      v.literal("samsung"),
      v.literal("android"),
      v.literal("iphone"),
    ),
    status: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("declined"),
    ),
    position: v.number(), // 1-based signup order
    source: v.optional(v.string()),
    createdAt: v.number(),
    approvedAt: v.optional(v.number()),
    approvedBy: v.optional(v.string()),
    guideEmailId: v.optional(v.string()), // Resend component id of the last guide sent
    guideSentAt: v.optional(v.number()),
    guideSends: v.optional(v.number()),
    utmSource: v.optional(v.string()),
    referrerDomain: v.optional(v.string()),
    landingPath: v.optional(v.string()),
    // The device cookie of the browser that signed up (analytics.linkSignup).
    deviceId: v.optional(v.string()),
    // Set when a push to the backend's signup gate gave up or was refused
    // (backend.ts), cleared by the next push that lands.
    backendFailure: v.optional(
      v.object({
        op: v.union(v.literal("approve"), v.literal("revoke")),
        error: v.string(),
        at: v.number(),
      }),
    ),
  })
    .index("by_email", ["email"])
    .index("by_createdAt", ["createdAt"])
    .index("by_status", ["status", "createdAt"]),

  // Admin-editable program settings, one row (key "tester").
  programSettings: defineTable({
    key: v.literal("tester"),
    signupsOpen: v.boolean(),
    slots: v.number(),
    inviteLink: v.optional(v.string()), // Firebase App Distribution group invite link
    socials: v.array(v.object({ label: v.string(), url: v.string() })),
    updatedAt: v.number(),
    updatedBy: v.optional(v.string()),
  }).index("by_key", ["key"]),

  // Raw first-party page views (no IP, no full UA — coarse device class and
  // the device cookie's random id only). Pruned to ~90 days by the daily cron;
  // the durable history lives in trafficDaily.
  pageviews: defineTable({
    ts: v.number(),
    day: v.string(), // "YYYY-MM-DD" UTC, server-computed
    sessionId: v.string(), // client-minted uuid, sessionStorage-scoped
    newSession: v.boolean(), // true on the first view of a session
    path: v.string(), // pathname only, query string stripped
    referrerDomain: v.optional(v.string()),
    utmSource: v.optional(v.string()),
    device: v.union(
      v.literal("mobile"),
      v.literal("tablet"),
      v.literal("desktop"),
    ),
    // The device cookie (lib/device-cookie.ts). idState says what the beacon
    // sent: "ok" a valid id, "none" no cookie despite consent, "invalid" a
    // malformed one, "optout" an opt-out signal, "pending" no cookie choice
    // yet, "declined" the visitor declined. Rows from before the cookie have
    // neither. A pending view becomes "ok" or "declined" when that visit
    // chooses (analytics.recordConsent).
    deviceId: v.optional(v.string()),
    idState: v.optional(
      v.union(
        v.literal("ok"),
        v.literal("none"),
        v.literal("invalid"),
        v.literal("optout"),
        v.literal("pending"),
        v.literal("declined"),
      ),
    ),
    // An id arrived without a granted consent and was dropped. Should never
    // happen; the "No device id without consent" eval counts these.
    idWithoutConsent: v.optional(v.boolean()),
  })
    .index("by_day", ["day"])
    .index("by_session", ["sessionId"]),

  // The cookie-consent log: one row per Accept or Decline, from
  // POST /api/consent. deviceId is the id minted on Accept, or the one a
  // Decline withdrew.
  consents: defineTable({
    ts: v.number(),
    day: v.string(),
    choice: v.union(v.literal("granted"), v.literal("denied")),
    version: v.number(),
    deviceId: v.optional(v.string()),
    sessionId: v.optional(v.string()),
    viewsUpdated: v.number(), // the visit's waiting page views this choice settled
  }).index("by_ts", ["ts"]),

  // One row per device cookie: the distinct browsers that viewed the site.
  // Written by analytics.track; `signups` by analytics.linkSignup.
  devices: defineTable({
    deviceId: v.string(),
    firstSeen: v.number(),
    lastSeen: v.number(),
    daysSeen: v.number(), // distinct UTC days with at least one view
    views: v.number(),
    sessions: v.number(),
    signups: v.optional(v.number()),
    deviceClass: v.string(), // latest coarse class: mobile | tablet | desktop
    firstPath: v.optional(v.string()),
    firstReferrer: v.optional(v.string()),
    firstUtm: v.optional(v.string()),
  })
    .index("by_deviceId", ["deviceId"])
    .index("by_firstSeen", ["firstSeen"])
    .index("by_lastSeen", ["lastSeen"])
    .index("by_signups", ["signups"]),

  // Snapshots of the tracking-quality checks (evals.ts), one per run: the
  // daily cron and the admin's "Run now".
  evalRuns: defineTable({
    createdAt: v.number(),
    trigger: v.union(v.literal("cron"), v.literal("manual")),
    by: v.optional(v.string()),
    days: v.number(),
    sample: v.number(), // tracked page views the checks read
    sampled: v.boolean(), // true when the window held more views than were read
    passed: v.number(),
    warned: v.number(),
    failed: v.number(),
    checks: v.array(
      v.object({
        key: v.string(),
        label: v.string(),
        status: v.union(
          v.literal("pass"),
          v.literal("warn"),
          v.literal("fail"),
          v.literal("info"),
          v.literal("skip"),
        ),
        value: v.string(),
        target: v.string(),
        detail: v.string(),
      }),
    ),
  }).index("by_createdAt", ["createdAt"]),

  // Per-day aggregates, bumped in the same transaction as the pageview insert
  // (and by waitlist.submit for signup dims) so admin charts never scan raw
  // rows. dimension: "views" | "sessions" | "path" | "ref" | "utm" | "device"
  // | "signup" | "signup_utm" | "views_identified" | "device_active" |
  // "device_new" | "consent_granted" | "consent_denied"; value is "" for the
  // scalar dims.
  trafficDaily: defineTable({
    day: v.string(),
    dimension: v.string(),
    value: v.string(),
    count: v.number(),
  })
    .index("by_day_dim_value", ["day", "dimension", "value"])
    .index("by_dim_day", ["dimension", "day"]),

  // Free-form product feedback (name/email optional, message required).
  feedback: defineTable({
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    rating: v.optional(v.number()), // 1..5
    message: v.string(),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),

  // Dashboard stat counters, maintained transactionally by the submit/admin
  // mutations so the count queries never need a full-table scan (which would
  // start throwing once a table outgrows Convex's per-query read limits).
  counters: defineTable({
    key: v.string(), // e.g. "waitlist:total", "contact:unhandled"
    value: v.number(),
  }).index("by_key", ["key"]),

  // Admin-authored broadcast emails (see campaigns.ts). Content is stored as
  // plain fields and rendered by emails/templates.ts at send time, so the admin
  // preview and the delivered mail come from the same function.
  campaigns: defineTable({
    name: v.string(),
    subject: v.string(),
    preheader: v.string(),
    heading: v.string(),
    body: v.string(), // paragraphs split on blank lines; **bold**, [text](url), {{name}}
    ctaLabel: v.optional(v.string()),
    ctaUrl: v.optional(v.string()),
    audience: v.object({
      waitlist: v.array(
        v.union(v.literal("pending"), v.literal("invited"), v.literal("registered")),
      ),
      feedback: v.boolean(),
      contact: v.boolean(),
    }),
    status: v.union(
      v.literal("draft"),
      v.literal("sending"),
      v.literal("sent"),
      v.literal("cancelled"),
    ),
    stats: v.object({
      queued: v.number(),
      skipped: v.number(), // suppressed, duplicate address, or already sent
      delivered: v.number(),
      opened: v.number(),
      clicked: v.number(),
      bounced: v.number(),
      complained: v.number(),
      failed: v.number(),
    }),
    createdBy: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
    startedAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
  }).index("by_updatedAt", ["updatedAt"]),

  // One row per (campaign, recipient) — the dedupe ledger, so a re-run can
  // never double-send. `campaign` is the campaigns _id for admin campaigns
  // (legacy rows carry a free-form name). Delivery fields are written by the
  // Resend webhook (emails/events.ts).
  emailSends: defineTable({
    email: v.string(),
    campaign: v.string(),
    campaignId: v.optional(v.id("campaigns")),
    source: v.string(), // how we know them: "waitlist" | "feedback" | "contact"
    sentAt: v.number(),
    emailId: v.optional(v.string()), // Resend component email id
    status: v.optional(v.string()), // queued | sent | delivered | bounced | complained | failed | delivery_delayed
    openedAt: v.optional(v.number()),
    clickedAt: v.optional(v.number()),
    error: v.optional(v.string()),
  })
    .index("by_campaign_email", ["campaign", "email"])
    .index("by_campaign_sentAt", ["campaign", "sentAt"])
    .index("by_emailId", ["emailId"])
    .index("by_email", ["email"]),

  // Addresses that must never receive a broadcast again: unsubscribed via the
  // footer link / List-Unsubscribe, hard-bounced, or marked as spam.
  suppressions: defineTable({
    email: v.string(),
    reason: v.union(
      v.literal("unsubscribed"),
      v.literal("bounced"),
      v.literal("complained"),
    ),
    createdAt: v.number(),
  }).index("by_email", ["email"]),

  // Contact-form messages, with a handled flag for the admin triage view.
  contactMessages: defineTable({
    name: v.string(),
    email: v.string(),
    subject: v.string(),
    message: v.string(),
    handled: v.boolean(),
    createdAt: v.number(),
  })
    .index("by_createdAt", ["createdAt"])
    .index("by_handled", ["handled"]),
});
