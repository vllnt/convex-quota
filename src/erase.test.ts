/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { api } from "./component/_generated/api.js";
import schema from "./component/schema.js";

const modules = import.meta.glob("./component/**/*.ts");

const subject = { scope: "s", subjectRef: "u" };

beforeEach(() => {
  // Scheduled continuations stay queued, so each call's count is one pass.
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 0, 1, 12));
});

afterEach(() => {
  vi.useRealTimers();
});

/** Insert `count` rows for the subject in one transaction (cheaper than consumes). */
async function seed(t: ReturnType<typeof convexTest>, count: number) {
  await t.run(async (ctx) => {
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        ctx.db.insert("allowances", {
          ...subject,
          key: `k${index.toString()}`,
          limit: 1,
          periodKey: "2026-01-01",
          policyKey: "p",
          updatedAt: 0,
          used: 1,
          windowEndAt: Date.UTC(2026, 0, 2),
          windowStartAt: Date.UTC(2026, 0, 1),
        }),
      ),
    );
  });
}

async function scheduledBatches(t: ReturnType<typeof convexTest>) {
  const jobs = await t.run((ctx) =>
    ctx.db.system.query("_scheduled_functions").collect(),
  );
  return jobs.map((job) => (job.args[0] as { batch: number }).batch);
}

// Seeds 501 rows in convex-test; the timeout leaves room over the 5 s default on
// busy shared hosts.
test("eraseSubject caps a batch above 500 to 500 rows per pass", async () => {
  const t = convexTest(schema, modules);
  await seed(t, 501);
  expect(
    await t.mutation(api.mutations.eraseSubject, { ...subject, batch: 10_000 }),
  ).toBe(500);
  expect(await scheduledBatches(t)).toEqual([500]);
}, 30_000);

test("eraseSubject deletes 200 rows per pass by default", async () => {
  const t = convexTest(schema, modules);
  await seed(t, 201);
  expect(await t.mutation(api.mutations.eraseSubject, subject)).toBe(200);
  expect(await scheduledBatches(t)).toEqual([200]);
});
