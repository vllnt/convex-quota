import { v } from "convex/values";

import { windowSpec } from "../../src/component/validators";

import { query } from "./_generated/server";
import { quota, remainingState, tenantQuota } from "./shared";

export const remaining = query({
  args: {
    key: v.string(),
    limit: v.number(),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
    window: windowSpec,
  },
  handler: (ctx, a) =>
    quota.remaining(ctx, a.subjectRef, a.key, a.limit, a.window, a.scope),
  returns: remainingState,
});

export const remainingTenant = query({
  args: {
    key: v.string(),
    limit: v.number(),
    subjectRef: v.string(),
    window: windowSpec,
  },
  handler: (ctx, a) =>
    tenantQuota.remaining(ctx, a.subjectRef, a.key, a.limit, a.window),
  returns: remainingState,
});
