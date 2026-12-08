import { register as registerIdempotency } from "@vllnt/convex-idempotency/test";
import { convexTest } from "convex-test";
import { describe, expect, expectTypeOf, test } from "vitest";

import { register } from "../../src/test";

import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const daily = {
  kind: "calendar" as const,
  period: "day" as const,
  timeZone: "Europe/Paris",
};

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  // The helper types `t` for the idempotency schema only; registration itself
  // is schema-agnostic, so adapt the host-typed instance.
  registerIdempotency(
    t as unknown as Parameters<typeof registerIdempotency>[0],
  );
  return t;
}

function caller(t: ReturnType<typeof setup>, name: string) {
  const tokenIdentifier = `https://issuer.test|${name}`;
  return {
    as: t.withIdentity({
      issuer: "https://issuer.test",
      subject: name,
      tokenIdentifier,
    }),
    tokenIdentifier,
  };
}

function used(
  t: ReturnType<typeof setup>,
  subjectRef: string,
): Promise<number> {
  return t
    .query(api.queries.remaining, {
      key: "plays",
      limit: 5,
      subjectRef,
      window: daily,
    })
    .then((state) => state.used);
}

describe("consume paired with @vllnt/convex-idempotency in one host mutation", () => {
  test("a duplicate requestId replays the stored result and consumes once", async () => {
    const t = setup();
    const alice = caller(t, "alice");
    const first = await alice.as.mutation(api.mutations.play, {
      requestId: "req-1",
    });
    const replay = await alice.as.mutation(api.mutations.play, {
      requestId: "req-1",
    });
    expect(first).toMatchObject({ allowed: true, remaining: 4, used: 1 });
    expect(replay).toEqual(first);
    expect(await used(t, alice.tokenIdentifier)).toBe(1);
  });

  test("a different requestId consumes again", async () => {
    const t = setup();
    const alice = caller(t, "alice");
    await alice.as.mutation(api.mutations.play, { requestId: "req-1" });
    const second = await alice.as.mutation(api.mutations.play, {
      requestId: "req-2",
    });
    expect(second).toMatchObject({ allowed: true, remaining: 3, used: 2 });
    expect(await used(t, alice.tokenIdentifier)).toBe(2);
  });

  test("the caller scope isolates the same requestId across callers", async () => {
    const t = setup();
    const alice = caller(t, "alice");
    const bob = caller(t, "bob");
    const forAlice = await alice.as.mutation(api.mutations.play, {
      requestId: "shared",
    });
    const forBob = await bob.as.mutation(api.mutations.play, {
      requestId: "shared",
    });
    expect(forAlice).toMatchObject({ allowed: true, used: 1 });
    expect(forBob).toMatchObject({ allowed: true, used: 1 });
    expect(await used(t, alice.tokenIdentifier)).toBe(1);
    expect(await used(t, bob.tokenIdentifier)).toBe(1);
  });

  test("a denied consume is recorded and the denial is replayed", async () => {
    const t = setup();
    const alice = caller(t, "alice");
    for (const requestId of [
      "fill-0",
      "fill-1",
      "fill-2",
      "fill-3",
      "fill-4",
    ]) {
      await alice.as.mutation(api.mutations.play, { requestId });
    }
    const denied = await alice.as.mutation(api.mutations.play, {
      requestId: "over",
    });
    expect(denied).toMatchObject({ allowed: false, remaining: 0, used: 5 });
    // Free a unit: a fresh requestId would now be allowed, the replay must not be.
    await t.mutation(internal.mutations.refundPlay, {
      periodKey: denied.periodKey,
      requestId: "free-one",
      subjectRef: alice.tokenIdentifier,
    });
    expect(await used(t, alice.tokenIdentifier)).toBe(4);
    const replay = await alice.as.mutation(api.mutations.play, {
      requestId: "over",
    });
    expect(replay).toEqual(denied);
    expect(await used(t, alice.tokenIdentifier)).toBe(4);
  });

  test("a host failure after consume rolls back the allowance and the claim", async () => {
    const t = setup();
    const alice = caller(t, "alice");
    await expect(
      alice.as.mutation(api.mutations.playThenFail, { requestId: "req-1" }),
    ).rejects.toThrow("host failure after consume");
    expect(await used(t, alice.tokenIdentifier)).toBe(0);
    // The claim rolled back too: the retry is a fresh claim, not "inflight".
    const retry = await alice.as.mutation(api.mutations.play, {
      requestId: "req-1",
    });
    expect(retry).toMatchObject({ allowed: true, used: 1 });
    expect(await used(t, alice.tokenIdentifier)).toBe(1);
  });

  test("a refund event deduplicated by requestId refunds once", async () => {
    const t = setup();
    const alice = caller(t, "alice");
    const first = await alice.as.mutation(api.mutations.play, {
      requestId: "req-1",
    });
    await alice.as.mutation(api.mutations.play, { requestId: "req-2" });
    const refund = await t.mutation(internal.mutations.refundPlay, {
      periodKey: first.periodKey,
      requestId: "req-1",
      subjectRef: alice.tokenIdentifier,
    });
    expect(refund).toMatchObject({ refunded: true, used: 1 });
    const replay = await t.mutation(internal.mutations.refundPlay, {
      periodKey: first.periodKey,
      requestId: "req-1",
      subjectRef: alice.tokenIdentifier,
    });
    expect(replay).toEqual(refund);
    expect(await used(t, alice.tokenIdentifier)).toBe(1);
    await t.mutation(internal.mutations.refundPlay, {
      periodKey: first.periodKey,
      requestId: "req-2",
      subjectRef: alice.tokenIdentifier,
    });
    expect(await used(t, alice.tokenIdentifier)).toBe(0);
  });

  test("the host mutation rejects an unauthenticated caller", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.play, { requestId: "req-1" }),
    ).rejects.toThrow("Unauthenticated");
  });
});

describe("idempotency keys are namespaced per operation", () => {
  test("a consume requestId that looks like a refund key does not collide with the refund", async () => {
    const t = setup();
    const alice = caller(t, "alice");
    const played = await alice.as.mutation(api.mutations.play, {
      requestId: "refund:x",
    });
    const refund = await t.mutation(internal.mutations.refundPlay, {
      periodKey: played.periodKey,
      requestId: "x",
      subjectRef: alice.tokenIdentifier,
    });
    expect(refund).toMatchObject({ refunded: true, used: 0 });
    expect(await used(t, alice.tokenIdentifier)).toBe(0);
  });

  test("a refund requestId does not replay into a consume of the same string", async () => {
    const t = setup();
    const alice = caller(t, "alice");
    const refund = await t.mutation(internal.mutations.refundPlay, {
      periodKey: "unused",
      requestId: "x",
      subjectRef: alice.tokenIdentifier,
    });
    expect(refund).toMatchObject({ refunded: false });
    const played = await alice.as.mutation(api.mutations.play, {
      requestId: "refund:x",
    });
    expect(played).toMatchObject({ allowed: true, used: 1 });
    expect(await used(t, alice.tokenIdentifier)).toBe(1);
  });
});

describe("refunds are privileged", () => {
  test("the refund is internal and absent from the public api", () => {
    // Checked by tsc (typecheck:ci): a public reference would fail to compile.
    expectTypeOf(api.mutations).not.toHaveProperty("refundPlay");
    expectTypeOf(internal.mutations).toHaveProperty("refundPlay");
  });
});
