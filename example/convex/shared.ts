// Component clients and return validators the example functions share.
import { Idempotency } from "@vllnt/convex-idempotency";
import { v } from "convex/values";

import { type ConsumeResult, Quota, type RefundResult } from "../../src/client";

import { components } from "./_generated/api";

export const quota = new Quota(components.quota);
export const secondaryQuota = new Quota(components.secondary);
export const tenantQuota = new Quota(components.quota, {
  defaultScope: "tenant",
});
export const consumeIdempotency = new Idempotency<ConsumeResult>(
  components.idempotency,
);
export const refundIdempotency = new Idempotency<RefundResult>(
  components.idempotency,
);

export const consumeResult = v.union(
  v.object({
    allowed: v.literal(true),
    limit: v.number(),
    periodKey: v.string(),
    remaining: v.number(),
    resetsAt: v.number(),
    used: v.number(),
  }),
  v.object({
    allowed: v.literal(false),
    limit: v.number(),
    periodKey: v.string(),
    remaining: v.number(),
    resetsAt: v.number(),
    used: v.number(),
  }),
);

export const remainingState = v.object({
  limit: v.number(),
  periodKey: v.string(),
  remaining: v.number(),
  resetsAt: v.number(),
  used: v.number(),
});
