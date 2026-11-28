import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import { register } from "../../src/test";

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
const base = { subjectRef: "u", key: "k", scope: "s", limit: 5, window: day };
const refundBase = { subjectRef: "u", key: "k", scope: "s", amount: 1 };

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
        expect(await errorData(t.mutation(api.example.consume, bad))).toEqual(
          expected,
        );
        expect(await errorData(t.query(api.example.remaining, bad))).toEqual(
          expected,
        );
        expect(
          await errorData(
            t.mutation(api.example.refund, {
              ...refundBase,
              periodKey: "p",
              [field]: value,
            }),
          ),
        ).toEqual(expected);
      }
      for (const field of ["subjectRef", "scope"] as const) {
        expect(
          await errorData(
            t.mutation(api.example.eraseSubject, {
              subjectRef: "u",
              scope: "s",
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
          t.mutation(api.example.refund, { ...refundBase, periodKey: value }),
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
      (await t.mutation(api.example.consume, { ...base, subjectRef: maxRef }))
        .allowed,
    ).toBe(true);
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
      await errorData(t.mutation(api.example.consume, { ...base, limit: 0 })),
    ).toEqual(limit);
    expect(
      await errorData(t.query(api.example.remaining, { ...base, limit: 1.5 })),
    ).toEqual(limit);
    expect(
      await errorData(t.mutation(api.example.consume, { ...base, amount: -1 })),
    ).toEqual(amount);
    expect(
      await errorData(
        t.mutation(api.example.refund, {
          ...refundBase,
          periodKey: "p",
          amount: 0.5,
        }),
      ),
    ).toEqual(amount);
    for (const value of [0, -1, 1.5, NaN, Infinity]) {
      expect(
        await errorData(
          t.mutation(api.example.eraseSubject, {
            subjectRef: "u",
            batch: value,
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
          t.mutation(api.example.consume, {
            ...base,
            window: { kind, durationMs: 0 },
          }),
        ),
      ).toEqual({
        code: "INVALID_DURATION",
        message: "durationMs must be a positive safe integer",
      });
      expect(
        await errorData(
          t.query(api.example.remaining, {
            ...base,
            window: { kind, durationMs: Number.MAX_SAFE_INTEGER - 1 },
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
        t.mutation(api.example.consume, { ...base, window: zone }),
      ),
    ).toEqual({
      code: "INVALID_TIME_ZONE",
      message: "Not/AZone",
    });
    expect(
      await errorData(
        t.query(api.example.remaining, { ...base, window: zone }),
      ),
    ).toEqual({
      code: "INVALID_TIME_ZONE",
      message: "Not/AZone",
    });
    await t.mutation(api.example.consume, base);
    const mismatch = {
      code: "POLICY_MISMATCH",
      message: "Use a new key to change window policy",
    };
    const month = { ...day, period: "month" as const };
    expect(
      await errorData(
        t.mutation(api.example.consume, { ...base, window: month }),
      ),
    ).toEqual(mismatch);
    expect(
      await errorData(
        t.query(api.example.remaining, { ...base, window: month }),
      ),
    ).toEqual(mismatch);
  });
});

describe("window policy is fixed per (scope, subjectRef, key)", () => {
  test("period, durationMs, timeZone spelling and week start changes throw, even after expiry", async () => {
    const t = setup();
    const week = { ...day, period: "week" as const };
    await t.mutation(api.example.consume, {
      ...base,
      key: "week",
      window: week,
    });
    await t.mutation(api.example.consume, {
      ...base,
      key: "roll",
      window: { kind: "rolling", durationMs: 1000 },
    });
    // Both windows have ended: the rows are expired but keep their policy.
    vi.setSystemTime(NOW + 8 * 86_400_000);
    for (const [key, window] of [
      ["week", { ...week, weekStartsOn: "sunday" as const }],
      ["week", { ...week, timeZone: "Etc/UTC" }],
      ["week", { ...week, period: "day" as const }],
      ["roll", { kind: "rolling" as const, durationMs: 1001 }],
    ] as const) {
      await expect(
        t.mutation(api.example.consume, { ...base, key, window }),
      ).rejects.toThrow("POLICY_MISMATCH");
    }
    // An explicit "monday" is the default week start, so it is the same policy.
    expect(
      (
        await t.mutation(api.example.consume, {
          ...base,
          key: "week",
          window: { ...week, weekStartsOn: "monday" },
        })
      ).allowed,
    ).toBe(true);
  });
});

describe("consume decisions", () => {
  test("an amount above what is left is denied in full and writes nothing", async () => {
    const t = setup();
    const first = await t.mutation(api.example.consume, { ...base, limit: 3 });
    const denied = await t.mutation(api.example.consume, {
      ...base,
      limit: 3,
      amount: 3,
    });
    expect(denied).toMatchObject({ allowed: false, used: 1, remaining: 2 });
    expect(await t.query(api.example.remaining, { ...base, limit: 3 })).toEqual(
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
    const full = await t.mutation(api.example.consume, { ...base, amount: 5 });
    expect(
      await t.mutation(api.example.consume, { ...base, limit: 3 }),
    ).toMatchObject({ allowed: false, used: 5, remaining: 0, limit: 3 });
    // refund's remaining uses the stored limit: still 5, not 3.
    expect(
      await t.mutation(api.example.refund, {
        ...refundBase,
        periodKey: full.periodKey,
      }),
    ).toEqual({ refunded: true, used: 4, remaining: 1 });
  });

  test("a lower limit keeps usage and reports used above limit with remaining 0", async () => {
    const t = setup();
    await t.mutation(api.example.consume, { ...base, amount: 4 });
    expect(
      await t.query(api.example.remaining, { ...base, limit: 2 }),
    ).toMatchObject({
      used: 4,
      remaining: 0,
      limit: 2,
    });
    expect(
      await t.mutation(api.example.consume, { ...base, limit: 2 }),
    ).toMatchObject({
      allowed: false,
      used: 4,
      remaining: 0,
    });
    expect(
      await t.mutation(api.example.consume, { ...base, limit: 10 }),
    ).toMatchObject({
      allowed: true,
      used: 5,
      remaining: 5,
    });
  });
});

describe("rolling windows start at the first allowed consume", () => {
  const rolling = {
    ...base,
    window: { kind: "rolling" as const, durationMs: 60_000 },
  };

  test("remaining and a denied consume do not start the window", async () => {
    const t = setup();
    expect(await t.query(api.example.remaining, rolling)).toMatchObject({
      periodKey: `r${NOW.toString()}`,
      resetsAt: NOW + 60_000,
      used: 0,
    });
    expect(
      (await t.mutation(api.example.consume, { ...rolling, amount: 6 }))
        .allowed,
    ).toBe(false);
    vi.setSystemTime(NOW + 1000);
    expect(await t.mutation(api.example.consume, rolling)).toMatchObject({
      allowed: true,
      periodKey: `r${(NOW + 1000).toString()}`,
      resetsAt: NOW + 61_000,
    });
    // The started window is reused until it ends, then reads as zero usage.
    vi.setSystemTime(NOW + 60_999);
    expect((await t.query(api.example.remaining, rolling)).used).toBe(1);
    vi.setSystemTime(NOW + 61_000);
    expect((await t.query(api.example.remaining, rolling)).used).toBe(0);
  });
});

describe("refund misses", () => {
  test("a wrong periodKey returns the stored row's numbers and writes nothing", async () => {
    const t = setup();
    const consumed = await t.mutation(api.example.consume, {
      ...base,
      amount: 2,
    });
    expect(
      await t.mutation(api.example.refund, {
        ...refundBase,
        periodKey: "1999-01-01",
      }),
    ).toEqual({ refunded: false, used: 2, remaining: 3 });
    expect((await t.query(api.example.remaining, base)).used).toBe(2);
    expect(
      await t.mutation(api.example.refund, {
        ...refundBase,
        periodKey: consumed.periodKey,
      }),
    ).toEqual({ refunded: true, used: 1, remaining: 4 });
  });
});

describe("isolation", () => {
  test("a second mount and another subject keep their own rows", async () => {
    const t = setup();
    await t.mutation(api.example.consume, base);
    await t.mutation(api.example.consume, { ...base, subjectRef: "other" });
    expect((await t.mutation(api.example.consumeSecondary, base)).used).toBe(1);
    expect((await t.query(api.example.remaining, base)).used).toBe(1);
    expect(
      await t.mutation(api.example.eraseSubject, {
        subjectRef: "u",
        scope: "s",
      }),
    ).toBe(1);
    expect((await t.query(api.example.remaining, base)).used).toBe(0);
    expect(
      (await t.query(api.example.remaining, { ...base, subjectRef: "other" }))
        .used,
    ).toBe(1);
    // The second mount's row survived the erase on the first mount.
    expect((await t.mutation(api.example.consumeSecondary, base)).used).toBe(2);
  });
});
