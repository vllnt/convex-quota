import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  resolveWindow,
  utcMsForLocalMidnight,
  windowPolicyKey,
} from "../../src/shared";
import { register } from "../../src/test";

import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const window = {
  kind: "calendar" as const,
  period: "day" as const,
  timeZone: "UTC",
};
// Valid refund args; each test overrides one field after the spread.
const refundArgs = {
  amount: 1,
  key: "k",
  periodKey: "p",
  scope: "scope",
  subjectRef: "s",
};
const args = {
  key: "key",
  limit: 3,
  scope: "scope",
  subjectRef: "subject",
  window,
};
function setup() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}
afterEach(() => {
  vi.useRealTimers();
});

describe("adversarial boundaries", () => {
  test("rejects non-safe numeric allowances in reads and writes", async () => {
    const t = setup();
    for (const value of [
      Number.NaN,
      Infinity,
      -Infinity,
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        t.mutation(api.mutations.consume, { ...args, limit: value }),
      ).rejects.toThrow("INVALID_LIMIT");
      await expect(
        t.query(api.queries.remaining, { ...args, limit: value }),
      ).rejects.toThrow("INVALID_LIMIT");
      await expect(
        t.mutation(api.mutations.consume, { ...args, amount: value }),
      ).rejects.toThrow("INVALID_AMOUNT");
      await expect(
        t.mutation(api.mutations.refund, {
          amount: value,
          key: "k",
          periodKey: "p",
          subjectRef: "s",
        }),
      ).rejects.toThrow("INVALID_AMOUNT");
    }
    const large = {
      ...args,
      amount: Number.MAX_SAFE_INTEGER,
      limit: Number.MAX_SAFE_INTEGER,
    };
    expect(await t.mutation(api.mutations.consume, large)).toHaveProperty(
      "used",
      Number.MAX_SAFE_INTEGER,
    );
    expect(
      await t.mutation(api.mutations.consume, { ...large, amount: 1 }),
    ).toHaveProperty("allowed", false);
  });
  test("validates every query ref and bounds mutation scopes and refund period keys", async () => {
    const t = setup();
    for (const value of ["", "x".repeat(257)]) {
      for (const field of ["subjectRef", "key", "scope"]) {
        await expect(
          t.query(api.queries.remaining, { ...args, [field]: value }),
        ).rejects.toThrow("INVALID_REF");
      }
      await expect(
        t.mutation(api.mutations.consume, { ...args, scope: value }),
      ).rejects.toThrow("INVALID_REF");
      await expect(
        t.mutation(api.mutations.eraseSubject, {
          scope: value,
          subjectRef: "s",
        }),
      ).rejects.toThrow("INVALID_REF");
      for (const field of ["scope", "periodKey"]) {
        await expect(
          t.mutation(api.mutations.refund, { ...refundArgs, [field]: value }),
        ).rejects.toThrow("INVALID_REF");
      }
    }
  });
  test("rejects unsafe, sub-millisecond and overflowing durations", () => {
    for (const kind of ["rolling", "epoch"] as const) {
      for (const durationMs of [
        Number.NaN,
        Infinity,
        Number.MIN_VALUE,
        0.5,
        Number.MAX_VALUE,
        Number.MAX_SAFE_INTEGER,
      ]) {
        expect(() => resolveWindow(100, { durationMs, kind })).toThrow(
          "INVALID_DURATION",
        );
      }
    }
  });
  test("parallel consumes never overshoot the limit", async () => {
    const t = setup();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => t.mutation(api.mutations.consume, args)),
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(3);
    expect(Math.max(...results.map((result) => result.used))).toBe(3);
    expect(await t.query(api.queries.remaining, args)).toHaveProperty(
      "used",
      3,
    );
  });

  test("policy changes cannot reinterpret the stored allowance", async () => {
    const t = setup();
    await t.mutation(api.mutations.consume, args);
    for (const changed of [
      { ...window, timeZone: "Europe/Paris" },
      { durationMs: 1000, kind: "rolling" as const },
      { durationMs: 1000, kind: "epoch" as const },
    ]) {
      await expect(
        t.mutation(api.mutations.consume, { ...args, window: changed }),
      ).rejects.toThrow("POLICY_MISMATCH");
      await expect(
        t.query(api.queries.remaining, { ...args, window: changed }),
      ).rejects.toThrow("POLICY_MISMATCH");
    }
    expect(windowPolicyKey({ ...window, period: "week" })).toBe(
      windowPolicyKey({ ...window, period: "week", weekStartsOn: "monday" }),
    );
    expect(
      windowPolicyKey({ ...window, period: "week", weekStartsOn: "sunday" }),
    ).not.toBe(windowPolicyKey({ ...window, period: "week" }));
    expect(
      await t.mutation(api.mutations.consume, { ...args, limit: 4 }),
    ).toHaveProperty("used", 2);
  });
  test("expired refund is rejected even before the next consume", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 0, 1));
    const t = setup();
    const consumed = await t.mutation(api.mutations.consume, args);
    vi.setSystemTime(consumed.resetsAt);
    expect(
      await t.mutation(api.mutations.refund, {
        amount: 1,
        key: args.key,
        periodKey: consumed.periodKey,
        scope: args.scope,
        subjectRef: args.subjectRef,
      }),
    ).toHaveProperty("refunded", false);
  });
  test("scheduled erasure drains bounded batches and preserves another scope", async () => {
    vi.useFakeTimers();
    const t = setup();
    for (const key of ["k0", "k1", "k2", "k3", "k4"])
      await t.mutation(api.mutations.consume, { ...args, key });
    await t.mutation(api.mutations.consume, { ...args, scope: "other" });
    expect(
      await t.mutation(api.mutations.eraseSubject, {
        batch: 2,
        scope: args.scope,
        subjectRef: args.subjectRef,
      }),
    ).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (const key of ["k0", "k1", "k2", "k3", "k4"])
      expect(
        await t.query(api.queries.remaining, { ...args, key }),
      ).toHaveProperty("used", 0);
    expect(
      await t.query(api.queries.remaining, { ...args, scope: "other" }),
    ).toHaveProperty("used", 1);
  });
});

describe("civil midnight transitions", () => {
  test("skipped midnight and skipped date advance instead of oscillating backward", () => {
    expect(
      utcMsForLocalMidnight(
        { day: 4, month: 11, year: 2018 },
        "America/Sao_Paulo",
      ),
    ).toBe(Date.UTC(2018, 10, 4, 3));
    expect(
      utcMsForLocalMidnight({ day: 30, month: 12, year: 2011 }, "Pacific/Apia"),
    ).toBe(Date.UTC(2011, 11, 30, 10));
  });
  test("Santiago skipped midnight starts at 04Z", () => {
    expect(
      utcMsForLocalMidnight(
        { day: 8, month: 9, year: 2024 },
        "America/Santiago",
      ),
    ).toBe(Date.UTC(2024, 8, 8, 4));
  });
  test("repeated midnight chooses the first occurrence", () => {
    expect(
      utcMsForLocalMidnight(
        { day: 1, month: 11, year: 2020 },
        "America/Havana",
      ),
    ).toBe(Date.UTC(2020, 10, 1, 4));
  });
  test("DST days have 23 or 25 hours and contain the sampled instant", () => {
    for (const [now, hours] of [
      [Date.UTC(2026, 2, 29, 12), 23],
      [Date.UTC(2026, 9, 25, 12), 25],
    ] as const) {
      const result = resolveWindow(now, {
        ...window,
        timeZone: "Europe/Paris",
      });
      expect(result.endAt - result.startAt).toBe(hours * 3_600_000);
      expect(result.startAt).toBeLessThanOrEqual(now);
      expect(result.endAt).toBeGreaterThan(now);
    }
  });
});
