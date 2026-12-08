import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { register } from "../../src/test";

import { api } from "./_generated/api";
import schema from "./schema";

/**
 * Documented contract checks: the exact error `data` for every code in the
 * docs/API.md errors table, the "denied consume writes nothing" rules, limit
 * changes, policy identity, rolling starts, refund misses and mount isolation.
 */
const modules = import.meta.glob("./**/*.ts");
const NOW = Date.UTC(2026, 0, 7, 12); // a Wednesday
const day = {
  kind: "calendar" as const,
  period: "day" as const,
  timeZone: "UTC",
};
const base = { key: "k", limit: 5, scope: "s", subjectRef: "u", window: day };
const refundBase = { amount: 1, key: "k", scope: "s", subjectRef: "u" };
const eraseBase = { scope: "s", subjectRef: "u" };

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  register(t, "secondary");
  return t;
}

async function errorData(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ConvexError);
    return (error as ConvexError<{ code: string; message: string }>).data;
  }
  throw new Error("expected a ConvexError");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("error codes and messages match docs/API.md", () => {
  test("INVALID_REF names the field for every ref of every method", async () => {
    const t = setup();
    for (const value of ["", "x".repeat(257)]) {
      for (const field of ["subjectRef", "key", "scope"] as const) {
        const expected = {
          code: "INVALID_REF",
          message: `${field} must be 1..256 UTF-16 code units`,
        };
        const bad = { ...base, [field]: value };
        expect(await errorData(t.mutation(api.mutations.consume, bad))).toEqual(
          expected,
        );
        expect(await errorData(t.query(api.queries.remaining, bad))).toEqual(
          expected,
        );
        expect(
          await errorData(
            t.mutation(api.mutations.refund, {
              ...refundBase,
              [field]: value,
              periodKey: "p",
            }),
          ),
        ).toEqual(expected);
      }
      for (const field of ["subjectRef", "scope"] as const) {
        expect(
          await errorData(
            t.mutation(api.mutations.eraseSubject, {
              ...eraseBase,
              [field]: value,
            }),
          ),
        ).toEqual({
          code: "INVALID_REF",
          message: `${field} must be 1..256 UTF-16 code units`,
        });
      }
      expect(
        await errorData(
          t.mutation(api.mutations.refund, { ...refundBase, periodKey: value }),
        ),
      ).toEqual({
        code: "INVALID_REF",
        message: "periodKey must be 1..256 UTF-16 code units",
      });
    }
    // 256 UTF-16 code units is accepted: 128 surrogate pairs.
    const maxRef = "😀".repeat(128);
    expect(maxRef.length).toBe(256);
    expect(
      await t.mutation(api.mutations.consume, { ...base, subjectRef: maxRef }),
    ).toHaveProperty("allowed", true);
  });

  test("INVALID_LIMIT, INVALID_AMOUNT and INVALID_BATCH", async () => {
    const t = setup();
    const limit = {
      code: "INVALID_LIMIT",
      message: "limit must be a positive safe integer",
    };
    const amount = {
      code: "INVALID_AMOUNT",
      message: "amount must be a positive safe integer",
    };
    const batch = {
      code: "INVALID_BATCH",
      message: "batch must be a positive integer",
    };
    expect(
      await errorData(t.mutation(api.mutations.consume, { ...base, limit: 0 })),
    ).toEqual(limit);
    expect(
      await errorData(t.query(api.queries.remaining, { ...base, limit: 1.5 })),
    ).toEqual(limit);
    expect(
      await errorData(
        t.mutation(api.mutations.consume, { ...base, amount: -1 }),
      ),
    ).toEqual(amount);
    expect(
      await errorData(
        t.mutation(api.mutations.refund, {
          ...refundBase,
          amount: 0.5,
          periodKey: "p",
        }),
      ),
    ).toEqual(amount);
    for (const value of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(
        await errorData(
          t.mutation(api.mutations.eraseSubject, {
            batch: value,
            subjectRef: "u",
          }),
        ),
      ).toEqual(batch);
    }
  });

  test("INVALID_DURATION, INVALID_TIME_ZONE and POLICY_MISMATCH", async () => {
    const t = setup();
    for (const kind of ["rolling", "epoch"] as const) {
      expect(
        await errorData(
          t.mutation(api.mutations.consume, {
            ...base,
            window: { durationMs: 0, kind },
          }),
        ),
      ).toEqual({
        code: "INVALID_DURATION",
        message: "durationMs must be a positive safe integer",
      });
      expect(
        await errorData(
          t.query(api.queries.remaining, {
            ...base,
            window: { durationMs: Number.MAX_SAFE_INTEGER - 1, kind },
          }),
        ),
      ).toEqual({
        code: "INVALID_DURATION",
        message: "window end must be a positive safe integer",
      });
    }
    const zone = { ...day, timeZone: "Not/AZone" };
    expect(
      await errorData(
        t.mutation(api.mutations.consume, { ...base, window: zone }),
      ),
    ).toEqual({
      code: "INVALID_TIME_ZONE",
      message: "Not/AZone",
    });
    expect(
      await errorData(
        t.query(api.queries.remaining, { ...base, window: zone }),
      ),
    ).toEqual({
      code: "INVALID_TIME_ZONE",
      message: "Not/AZone",
    });
    await t.mutation(api.mutations.consume, base);
    const mismatch = {
      code: "POLICY_MISMATCH",
      message: "Use a new key to change window policy",
    };
    const month = { ...day, period: "month" as const };
    expect(
      await errorData(
        t.mutation(api.mutations.consume, { ...base, window: month }),
      ),
    ).toEqual(mismatch);
    expect(
      await errorData(
        t.query(api.queries.remaining, { ...base, window: month }),
      ),
    ).toEqual(mismatch);
  });
});

describe("window policy is fixed per (scope, subjectRef, key)", () => {
  test("period, durationMs, timeZone spelling and week start changes throw, even after expiry", async () => {
    const t = setup();
    const week = { ...day, period: "week" as const };
    await t.mutation(api.mutations.consume, {
      ...base,
      key: "week",
      window: week,
    });
    await t.mutation(api.mutations.consume, {
      ...base,
      key: "roll",
      window: { durationMs: 1000, kind: "rolling" },
    });
    // Both windows have ended: the rows are expired but keep their policy.
    vi.setSystemTime(NOW + 8 * 86_400_000);
    for (const [key, window] of [
      ["week", { ...week, weekStartsOn: "sunday" as const }],
      ["week", { ...week, timeZone: "Etc/UTC" }],
      ["week", { ...week, period: "day" as const }],
      ["roll", { durationMs: 1001, kind: "rolling" as const }],
    ] as const) {
      await expect(
        t.mutation(api.mutations.consume, { ...base, key, window }),
      ).rejects.toThrow("POLICY_MISMATCH");
    }
    // An explicit "monday" is the default week start: the same policy.
    expect(
      await t.mutation(api.mutations.consume, {
        ...base,
        key: "week",
        window: { ...week, weekStartsOn: "monday" },
      }),
    ).toHaveProperty("allowed", true);
  });
});

describe("consume decisions", () => {
  test("an amount above what is left is denied in full and writes nothing", async () => {
    const t = setup();
    const first = await t.mutation(api.mutations.consume, {
      ...base,
      limit: 3,
    });
    const denied = await t.mutation(api.mutations.consume, {
      ...base,
      amount: 3,
      limit: 3,
    });
    expect(denied).toMatchObject({ allowed: false, remaining: 2, used: 1 });
    expect(await t.query(api.queries.remaining, { ...base, limit: 3 })).toEqual(
      {
        limit: 3,
        periodKey: first.periodKey,
        remaining: 2,
        resetsAt: first.resetsAt,
        used: 1,
      },
    );
  });

  test("a denied consume does not store its limit", async () => {
    const t = setup();
    const full = await t.mutation(api.mutations.consume, {
      ...base,
      amount: 5,
    });
    expect(
      await t.mutation(api.mutations.consume, { ...base, limit: 3 }),
    ).toMatchObject({ allowed: false, limit: 3, remaining: 0, used: 5 });
    // refund's remaining uses the stored limit: still 5, not 3.
    expect(
      await t.mutation(api.mutations.refund, {
        ...refundBase,
        periodKey: full.periodKey,
      }),
    ).toEqual({ refunded: true, remaining: 1, used: 4 });
  });

  test("a lower limit keeps usage and reports used above limit with remaining 0", async () => {
    const t = setup();
    await t.mutation(api.mutations.consume, { ...base, amount: 4 });
    expect(
      await t.query(api.queries.remaining, { ...base, limit: 2 }),
    ).toMatchObject({
      limit: 2,
      remaining: 0,
      used: 4,
    });
    expect(
      await t.mutation(api.mutations.consume, { ...base, limit: 2 }),
    ).toMatchObject({
      allowed: false,
      remaining: 0,
      used: 4,
    });
    expect(
      await t.mutation(api.mutations.consume, { ...base, limit: 10 }),
    ).toMatchObject({
      allowed: true,
      remaining: 5,
      used: 5,
    });
  });
});

describe("rolling windows start at the first allowed consume", () => {
  const rolling = {
    ...base,
    window: { durationMs: 60_000, kind: "rolling" as const },
  };

  test("remaining and a denied consume do not start the window", async () => {
    const t = setup();
    expect(await t.query(api.queries.remaining, rolling)).toMatchObject({
      periodKey: `r${NOW.toString()}`,
      resetsAt: NOW + 60_000,
      used: 0,
    });
    expect(
      await t.mutation(api.mutations.consume, { ...rolling, amount: 6 }),
    ).toHaveProperty("allowed", false);
    vi.setSystemTime(NOW + 1000);
    expect(await t.mutation(api.mutations.consume, rolling)).toMatchObject({
      allowed: true,
      periodKey: `r${(NOW + 1000).toString()}`,
      resetsAt: NOW + 61_000,
    });
    // The started window is reused until it ends, then reads as zero usage.
    vi.setSystemTime(NOW + 60_999);
    expect(await t.query(api.queries.remaining, rolling)).toHaveProperty(
      "used",
      1,
    );
    vi.setSystemTime(NOW + 61_000);
    expect(await t.query(api.queries.remaining, rolling)).toHaveProperty(
      "used",
      0,
    );
  });
});

describe("refund misses", () => {
  test("a wrong periodKey returns the stored row's numbers and writes nothing", async () => {
    const t = setup();
    const consumed = await t.mutation(api.mutations.consume, {
      ...base,
      amount: 2,
    });
    expect(
      await t.mutation(api.mutations.refund, {
        ...refundBase,
        periodKey: "1999-01-01",
      }),
    ).toEqual({ refunded: false, remaining: 3, used: 2 });
    expect(await t.query(api.queries.remaining, base)).toHaveProperty(
      "used",
      2,
    );
    expect(
      await t.mutation(api.mutations.refund, {
        ...refundBase,
        periodKey: consumed.periodKey,
      }),
    ).toEqual({ refunded: true, remaining: 4, used: 1 });
  });
});

describe("isolation", () => {
  test("a second mount and another subject keep their own rows", async () => {
    const t = setup();
    await t.mutation(api.mutations.consume, base);
    await t.mutation(api.mutations.consume, { ...base, subjectRef: "other" });
    expect(
      await t.mutation(api.mutations.consumeSecondary, base),
    ).toHaveProperty("used", 1);
    expect(await t.query(api.queries.remaining, base)).toHaveProperty(
      "used",
      1,
    );
    expect(
      await t.mutation(api.mutations.eraseSubject, {
        scope: "s",
        subjectRef: "u",
      }),
    ).toBe(1);
    expect(await t.query(api.queries.remaining, base)).toHaveProperty(
      "used",
      0,
    );
    expect(
      await t.query(api.queries.remaining, { ...base, subjectRef: "other" }),
    ).toHaveProperty("used", 1);
    // The second mount's row survived the erase on the first mount.
    expect(
      await t.mutation(api.mutations.consumeSecondary, base),
    ).toHaveProperty("used", 2);
  });
});
