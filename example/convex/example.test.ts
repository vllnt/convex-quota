import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";

import {
  interpretWindowError,
  isoWeek,
  MAX_REF_LENGTH,
  resolveWindow,
  utcMsForLocalMidnight,
  zonedParts,
} from "../../src/shared";
import { register } from "../../src/test";

import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}

const dayUtc = {
  kind: "calendar" as const,
  period: "day" as const,
  timeZone: "UTC",
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe("quota — consume / remaining", () => {
  test("first consume of 1 against limit 3 is allowed", async () => {
    const t = setup();
    const expected = resolveWindow(Date.now(), dayUtc);
    const r = await t.mutation(api.mutations.consume, {
      key: "plays",
      limit: 3,
      subjectRef: "u1",
      window: dayUtc,
    });
    expect(r.allowed).toBe(true);
    expect(r.used).toBe(1);
    expect(r.remaining).toBe(2);
    expect(r.periodKey).toBe(expected.periodKey);
    const rem = await t.query(api.queries.remaining, {
      key: "plays",
      limit: 3,
      subjectRef: "u1",
      window: dayUtc,
    });
    expect(rem.used).toBe(1);
    expect(rem.remaining).toBe(2);
  });

  test("exhausting the limit then denies", async () => {
    const t = setup();
    await t.mutation(api.mutations.consume, {
      amount: 2,
      key: "plays",
      limit: 2,
      subjectRef: "u1",
      window: dayUtc,
    });
    const denied = await t.mutation(api.mutations.consume, {
      key: "plays",
      limit: 2,
      subjectRef: "u1",
      window: dayUtc,
    });
    expect(denied.allowed).toBe(false);
    expect(denied.used).toBe(2);
    expect(denied.remaining).toBe(0);
  });

  test("remaining with no row reports a full allowance", async () => {
    const t = setup();
    const rem = await t.query(api.queries.remaining, {
      key: "plays",
      limit: 5,
      subjectRef: "nobody",
      window: dayUtc,
    });
    expect(rem).toMatchObject({ limit: 5, remaining: 5, used: 0 });
  });
});

describe("quota — refund / erase", () => {
  test("refund returns units in the same period", async () => {
    const t = setup();
    const used = await t.mutation(api.mutations.consume, {
      amount: 3,
      key: "plays",
      limit: 5,
      subjectRef: "u1",
      window: dayUtc,
    });
    const refunded = await t.mutation(api.mutations.refund, {
      amount: 2,
      key: "plays",
      periodKey: used.periodKey,
      subjectRef: "u1",
    });
    expect(refunded).toEqual({ refunded: true, remaining: 4, used: 1 });
  });

  test("refund against the wrong period is a no-op", async () => {
    const t = setup();
    await t.mutation(api.mutations.consume, {
      key: "plays",
      limit: 5,
      subjectRef: "u1",
      window: dayUtc,
    });
    const missed = await t.mutation(api.mutations.refund, {
      amount: 1,
      key: "plays",
      periodKey: "1999-01-01",
      subjectRef: "u1",
    });
    expect(missed.refunded).toBe(false);
  });

  test("refund with no row is a no-op", async () => {
    const t = setup();
    const missed = await t.mutation(api.mutations.refund, {
      amount: 1,
      key: "plays",
      periodKey: "2026-06-15",
      subjectRef: "missing",
    });
    expect(missed).toEqual({ refunded: false, remaining: 0, used: 0 });
  });

  test("eraseSubject deletes the subject's rows", async () => {
    const t = setup();
    await t.mutation(api.mutations.consume, {
      key: "plays",
      limit: 3,
      subjectRef: "u1",
      window: dayUtc,
    });
    await t.mutation(api.mutations.consume, {
      key: "extra",
      limit: 3,
      subjectRef: "u1",
      window: dayUtc,
    });
    expect(
      await t.mutation(api.mutations.eraseSubject, {
        batch: 1,
        subjectRef: "u1",
      }),
    ).toBe(1);
    expect(
      await t.mutation(api.mutations.eraseSubject, { subjectRef: "u1" }),
    ).toBe(1);
    const rem = await t.query(api.queries.remaining, {
      key: "plays",
      limit: 3,
      subjectRef: "u1",
      window: dayUtc,
    });
    expect(rem.used).toBe(0);
  });
});

describe("quota — windows", () => {
  test("calendar week (Monday) keys ISO week of now", async () => {
    const t = setup();
    const expected = resolveWindow(Date.now(), {
      kind: "calendar",
      period: "week",
      timeZone: "UTC",
    });
    const r = await t.mutation(api.mutations.consume, {
      key: "weekly",
      limit: 1,
      subjectRef: "u1",
      window: { kind: "calendar", period: "week", timeZone: "UTC" },
    });
    expect(r.periodKey).toBe(expected.periodKey);
  });

  test("calendar week starting Sunday", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.consume, {
      key: "weekly",
      limit: 1,
      subjectRef: "u1",
      window: {
        kind: "calendar",
        period: "week",
        timeZone: "UTC",
        weekStartsOn: "sunday",
      },
    });
    expect(r.allowed).toBe(true);
    expect(r.periodKey.endsWith("-sun")).toBe(true);
  });

  test("calendar month of now", async () => {
    const t = setup();
    const expected = resolveWindow(Date.now(), {
      kind: "calendar",
      period: "month",
      timeZone: "UTC",
    });
    const r = await t.mutation(api.mutations.consume, {
      key: "monthly",
      limit: 10,
      subjectRef: "u1",
      window: { kind: "calendar", period: "month", timeZone: "UTC" },
    });
    expect(r.periodKey).toBe(expected.periodKey);
  });

  test("rolling window reuses start until duration elapses", async () => {
    const t = setup();
    const window = { durationMs: 80, kind: "rolling" as const };
    const first = await t.mutation(api.mutations.consume, {
      key: "codex",
      limit: 2,
      subjectRef: "u1",
      window,
    });
    const second = await t.mutation(api.mutations.consume, {
      key: "codex",
      limit: 2,
      subjectRef: "u1",
      window,
    });
    expect(second.periodKey).toBe(first.periodKey);
    expect(second.used).toBe(2);
    const rem = await t.query(api.queries.remaining, {
      key: "codex",
      limit: 2,
      subjectRef: "u1",
      window,
    });
    expect(rem.used).toBe(2);
    await delay(120);
    const third = await t.mutation(api.mutations.consume, {
      key: "codex",
      limit: 2,
      subjectRef: "u1",
      window,
    });
    expect(third.periodKey).not.toBe(first.periodKey);
    expect(third.used).toBe(1);
  });

  test("epoch window buckets by duration", async () => {
    const t = setup();
    const window = { durationMs: 5000, kind: "epoch" as const };
    const expected = resolveWindow(Date.now(), window);
    const r = await t.mutation(api.mutations.consume, {
      key: "epoch",
      limit: 1,
      subjectRef: "u1",
      window,
    });
    expect(r.periodKey).toBe(expected.periodKey);
  });
});

describe("quota — validation", () => {
  test("empty and oversized refs are rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.consume, {
        key: "plays",
        limit: 1,
        subjectRef: "",
        window: dayUtc,
      }),
    ).rejects.toThrow("INVALID_REF");
    await expect(
      t.mutation(api.mutations.consume, {
        key: "",
        limit: 1,
        subjectRef: "u1",
        window: dayUtc,
      }),
    ).rejects.toThrow("INVALID_REF");
    await expect(
      t.mutation(api.mutations.consume, {
        key: "plays",
        limit: 1,
        subjectRef: "x".repeat(MAX_REF_LENGTH + 1),
        window: dayUtc,
      }),
    ).rejects.toThrow("INVALID_REF");
  });

  test("non-positive limit and amount are rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.consume, {
        key: "plays",
        limit: 0,
        subjectRef: "u1",
        window: dayUtc,
      }),
    ).rejects.toThrow("INVALID_LIMIT");
    await expect(
      t.mutation(api.mutations.consume, {
        amount: 0,
        key: "plays",
        limit: 1,
        subjectRef: "u1",
        window: dayUtc,
      }),
    ).rejects.toThrow("INVALID_AMOUNT");
  });

  test("invalid duration is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.consume, {
        key: "plays",
        limit: 1,
        subjectRef: "u1",
        window: { durationMs: -1, kind: "rolling" },
      }),
    ).rejects.toThrow("INVALID_DURATION");
    await expect(
      t.query(api.queries.remaining, {
        key: "plays",
        limit: 1,
        subjectRef: "u1",
        window: { durationMs: 0, kind: "epoch" },
      }),
    ).rejects.toThrow("INVALID_DURATION");
  });

  test("invalid time zone is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.consume, {
        key: "plays",
        limit: 1,
        subjectRef: "u1",
        window: { kind: "calendar", period: "day", timeZone: "Not/AZone" },
      }),
    ).rejects.toThrow("INVALID_TIME_ZONE");
    await expect(
      t.query(api.queries.remaining, {
        key: "plays",
        limit: 1,
        subjectRef: "u1",
        window: { kind: "calendar", period: "day", timeZone: "Not/AZone" },
      }),
    ).rejects.toThrow("INVALID_TIME_ZONE");
  });

  test("refund rejects empty refs and bad amounts", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.refund, {
        amount: 1,
        key: "plays",
        periodKey: "x",
        subjectRef: "",
      }),
    ).rejects.toThrow("INVALID_REF");
    await expect(
      t.mutation(api.mutations.refund, {
        amount: 1,
        key: "",
        periodKey: "x",
        subjectRef: "u1",
      }),
    ).rejects.toThrow("INVALID_REF");
    await expect(
      t.mutation(api.mutations.refund, {
        amount: 0,
        key: "plays",
        periodKey: "x",
        subjectRef: "u1",
      }),
    ).rejects.toThrow("INVALID_AMOUNT");
  });

  test("eraseSubject rejects empty subjectRef and bad batch", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.eraseSubject, { subjectRef: "" }),
    ).rejects.toThrow("INVALID_REF");
    await expect(
      t.mutation(api.mutations.eraseSubject, { batch: 0, subjectRef: "u1" }),
    ).rejects.toThrow("INVALID_BATCH");
    await expect(
      t.mutation(api.mutations.eraseSubject, { batch: 1.5, subjectRef: "u1" }),
    ).rejects.toThrow("INVALID_BATCH");
    expect(
      await t.mutation(api.mutations.eraseSubject, {
        batch: 10_000,
        subjectRef: "nobody",
      }),
    ).toBe(0);
  });
});

describe("quota — client defaults", () => {
  test("tenant client isolates scope", async () => {
    const t = setup();
    await t.mutation(api.mutations.consumeTenant, {
      key: "plays",
      limit: 1,
      subjectRef: "u1",
      window: dayUtc,
    });
    const globalRem = await t.query(api.queries.remaining, {
      key: "plays",
      limit: 1,
      subjectRef: "u1",
      window: dayUtc,
    });
    expect(globalRem.used).toBe(0);
    const tenantRem = await t.query(api.queries.remainingTenant, {
      key: "plays",
      limit: 1,
      subjectRef: "u1",
      window: dayUtc,
    });
    expect(tenantRem.used).toBe(1);
  });
});

describe("window math", () => {
  test("isoWeek around year boundary", () => {
    expect(isoWeek(2018, 12, 31)).toEqual({ week: 1, year: 2019 });
    expect(isoWeek(2021, 1, 1)).toEqual({ week: 53, year: 2020 });
  });

  test("zonedParts in Paris", () => {
    const parts = zonedParts(Date.UTC(2026, 5, 15, 22, 30, 0), "Europe/Paris");
    expect(parts.day).toBe(16);
    expect(parts.weekday).toBe(2);
  });

  test("utcMsForLocalMidnight is the local start of day", () => {
    const start = utcMsForLocalMidnight(
      { day: 15, month: 6, year: 2026 },
      "Europe/Paris",
    );
    const parts = zonedParts(start, "Europe/Paris");
    expect(parts).toMatchObject({
      day: 15,
      hour: 0,
      minute: 0,
      month: 6,
      second: 0,
      year: 2026,
    });
  });

  test("resolveWindow epoch and rolling", () => {
    expect(resolveWindow(10_000, { durationMs: 5000, kind: "epoch" })).toEqual({
      endAt: 15_000,
      periodKey: "e2",
      startAt: 10_000,
    });
    const rolling = resolveWindow(100, { durationMs: 50, kind: "rolling" }, 80);
    expect(rolling.periodKey).toBe("r80");
    const fresh = resolveWindow(200, { durationMs: 50, kind: "rolling" }, 80);
    expect(fresh.startAt).toBe(200);
  });

  test("Sunday-start week and Monday-start week from a Sunday", () => {
    const sunday = Date.UTC(2026, 5, 14, 12, 0, 0);
    const sun = resolveWindow(sunday, {
      kind: "calendar",
      period: "week",
      timeZone: "UTC",
      weekStartsOn: "sunday",
    });
    const mon = resolveWindow(sunday, {
      kind: "calendar",
      period: "week",
      timeZone: "UTC",
    });
    expect(sun.periodKey).not.toBe(mon.periodKey);
    // A Sunday ends the Monday-start week and starts the Sunday-start week.
    expect(mon.periodKey).toBe("2026-W24");
    expect(mon.startAt).toBe(Date.UTC(2026, 5, 8));
    expect(mon.endAt).toBe(Date.UTC(2026, 5, 15));
    expect(sun.periodKey).toBe("2026-W24-sun");
    expect(sun.startAt).toBe(Date.UTC(2026, 5, 14));
    expect(sun.endAt).toBe(Date.UTC(2026, 5, 21));
  });

  test("Monday-start week from a Wednesday uses that week's ISO week", () => {
    const wednesday = Date.UTC(2026, 5, 17, 12, 0, 0);
    const midweek = resolveWindow(wednesday, {
      kind: "calendar",
      period: "week",
      timeZone: "UTC",
    });
    expect(midweek.periodKey).toBe("2026-W25");
    expect(midweek.startAt).toBe(Date.UTC(2026, 5, 15));
    expect(midweek.endAt).toBe(Date.UTC(2026, 5, 22));
  });

  test("calendar month rolls in December", () => {
    const r = resolveWindow(Date.UTC(2026, 11, 31, 12, 0, 0), {
      kind: "calendar",
      period: "month",
      timeZone: "UTC",
    });
    expect(r.periodKey).toBe("2026-12");
  });

  test("calendar day keys differ across midnight", () => {
    const before = resolveWindow(Date.UTC(2026, 5, 15, 23, 0, 0), dayUtc);
    const after = resolveWindow(Date.UTC(2026, 5, 16, 1, 0, 0), dayUtc);
    expect(before.periodKey).toBe("2026-06-15");
    expect(after.periodKey).toBe("2026-06-16");
  });
});

describe("interpretWindowError", () => {
  test("maps duration, timezone, and non-Error values", () => {
    expect(interpretWindowError(new Error("INVALID_DURATION: nope"))).toEqual({
      code: "INVALID_DURATION",
      message: " nope",
    });
    expect(interpretWindowError(new Error("INVALID_TIME_ZONE: X"))).toEqual({
      code: "INVALID_TIME_ZONE",
      message: "X",
    });
    expect(interpretWindowError("boom")).toEqual({
      code: "INVALID_TIME_ZONE",
      message: "boom",
    });
  });
});
