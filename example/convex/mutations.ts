import { v } from "convex/values";

import { windowSpec } from "../../src/component/validators";

import { internalMutation, mutation } from "./_generated/server";
import {
  consumeIdempotency,
  consumeResult,
  quota,
  refundIdempotency,
  secondaryQuota,
  tenantQuota,
} from "./shared";

export const consume = mutation({
  args: {
    amount: v.optional(v.number()),
    key: v.string(),
    limit: v.number(),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
    window: windowSpec,
  },
  handler: (ctx, a) =>
    quota.consume(ctx, a.subjectRef, a.key, a.limit, a.window, {
      ...(a.amount === undefined ? {} : { amount: a.amount }),
      ...(a.scope === undefined ? {} : { scope: a.scope }),
    }),
  returns: consumeResult,
});

export const refund = mutation({
  args: {
    amount: v.number(),
    key: v.string(),
    periodKey: v.string(),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    quota.refund(ctx, a.subjectRef, a.key, a.amount, a.periodKey, a.scope),
  returns: v.object({
    refunded: v.boolean(),
    remaining: v.number(),
    used: v.number(),
  }),
});

export const eraseSubject = mutation({
  args: {
    batch: v.optional(v.number()),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) => quota.eraseSubject(ctx, a.subjectRef, a.scope, a.batch),
  returns: v.number(),
});

export const consumeSecondary = mutation({
  args: {
    key: v.string(),
    limit: v.number(),
    scope: v.string(),
    subjectRef: v.string(),
    window: windowSpec,
  },
  handler: (ctx, a) =>
    secondaryQuota.consume(ctx, a.subjectRef, a.key, a.limit, a.window, {
      scope: a.scope,
    }),
  returns: consumeResult,
});

export const consumeTenant = mutation({
  args: {
    key: v.string(),
    limit: v.number(),
    subjectRef: v.string(),
    window: windowSpec,
  },
  handler: (ctx, a) =>
    tenantQuota.consume(ctx, a.subjectRef, a.key, a.limit, a.window),
  returns: consumeResult,
});

// Host pairing with @vllnt/convex-idempotency, documented in the README. The
// claim, the consume and the completion share one mutation transaction, so
// they commit or roll back together.
const DAILY_PLAYS = 5;
const daily = {
  kind: "calendar",
  period: "day",
  timeZone: "Europe/Paris",
} as const;

export const play = mutation({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const scope = identity.tokenIdentifier; // dedupe per caller
    const key = `consume:${requestId}`; // namespaced per operation
    const claim = await consumeIdempotency.begin(ctx, key, { scope });
    if (claim.state === "done" && claim.result !== undefined) {
      return claim.result;
    }
    if (claim.state !== "fresh") throw new Error("Retry shortly");
    const result = await quota.consume(
      ctx,
      identity.tokenIdentifier,
      "plays",
      DAILY_PLAYS,
      daily,
    );
    const done = await consumeIdempotency.complete(ctx, key, result, {
      claimId: claim.claimId,
      scope,
    });
    if (!done.recorded) throw new Error(`Claim lost: ${done.reason}`);
    return result;
  },
  returns: consumeResult,
});

// Same as `play`, but the host fails after the consume to prove the rollback.
export const playThenFail = mutation({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const scope = identity.tokenIdentifier;
    await consumeIdempotency.begin(ctx, `consume:${requestId}`, { scope });
    await quota.consume(
      ctx,
      identity.tokenIdentifier,
      "plays",
      DAILY_PLAYS,
      daily,
    );
    throw new Error("host failure after consume");
  },
  returns: v.null(),
});

// Refunds are privileged: internal, so only trusted host code (a webhook or a
// scheduled job after a verified cancellation) can call it. The caller derives
// `subjectRef` and `periodKey` from its own record of the play.
export const refundPlay = internalMutation({
  args: {
    periodKey: v.string(),
    requestId: v.string(),
    subjectRef: v.string(),
  },
  handler: async (ctx, { periodKey, requestId, subjectRef }) => {
    const scope = subjectRef;
    const key = `refund:${requestId}`; // namespaced per operation
    const claim = await refundIdempotency.begin(ctx, key, { scope });
    if (claim.state === "done" && claim.result !== undefined) {
      return claim.result;
    }
    if (claim.state !== "fresh") throw new Error("Retry shortly");
    const result = await quota.refund(ctx, subjectRef, "plays", 1, periodKey);
    const done = await refundIdempotency.complete(ctx, key, result, {
      claimId: claim.claimId,
      scope,
    });
    if (!done.recorded) throw new Error(`Claim lost: ${done.reason}`);
    return result;
  },
  returns: v.object({
    refunded: v.boolean(),
    remaining: v.number(),
    used: v.number(),
  }),
});
