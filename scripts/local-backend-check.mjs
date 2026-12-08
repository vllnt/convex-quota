// Run only in an isolated anonymous local project. No cloud/admin credentials.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";

import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";

/** @typedef {{ allowed: boolean, used: number }} Usage */
/** @typedef {Record<string, unknown>} Arguments */

assert.equal(process.env.CONVEX_AGENT_MODE, "anonymous");
const child = spawn(
  "./node_modules/.bin/convex",
  [
    "dev",
    "--local-cloud-port",
    "3310",
    "--local-site-port",
    "3311",
    "--typecheck",
    "enable",
    "--tail-logs",
    "disable",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
/** @type {PromiseWithResolvers<void>} */
const { promise: readiness, reject, resolve: ready } = Promise.withResolvers();
child.once("exit", (code) => {
  reject(new Error(`Backend exited before readiness: ${String(code)}`));
});
[child.stdout, child.stderr].forEach((stream) =>
  stream.on("data", (/** @type {Buffer} */ chunk) => {
    process.stderr.write(chunk);
    if (chunk.toString().includes("Convex functions ready")) ready();
  }),
);
const deadline = setTimeout(() => {
  child.kill("SIGTERM");
  process.exitCode = 1;
}, 120_000);

/**
 * A client that records the peak number of overlapping HTTP requests.
 *
 * @returns {{ client: ConvexHttpClient, peak: () => number }}
 */
function countingClient() {
  let inFlight = 0;
  let peakInFlight = 0;
  const client = new ConvexHttpClient("http://127.0.0.1:3310", {
    fetch: async (...parameters) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        return await globalThis.fetch(...parameters);
      } finally {
        inFlight--;
      }
    },
  });
  return { client, peak: () => peakInFlight };
}

const { client, peak } = countingClient();
/**
 * @param {string} name
 * @param {Arguments} arguments_
 * @returns {Promise<Usage>}
 */
const mutation = (name, arguments_) => {
  /** @type {import("convex/server").FunctionReference<"mutation", "public", Arguments, Usage>} */
  const reference = makeFunctionReference(`mutations:${name}`);
  return client.mutation(reference, arguments_, { skipQueue: true });
};
/**
 * @param {Arguments} arguments_
 * @returns {Promise<number>}
 */
const erase = (arguments_) => {
  /** @type {import("convex/server").FunctionReference<"mutation", "public", Arguments, number>} */
  const reference = makeFunctionReference("mutations:eraseSubject");
  return client.mutation(reference, arguments_, { skipQueue: true });
};
/**
 * @param {Arguments} arguments_
 * @returns {Promise<Usage>}
 */
const query = (arguments_) => {
  /** @type {import("convex/server").FunctionReference<"query", "public", Arguments, Usage>} */
  const reference = makeFunctionReference("queries:remaining");
  return client.query(reference, arguments_);
};

/**
 * Observe actual scheduler progress; a deadline is failure, not proof of success.
 *
 * @param {Arguments} arguments_
 * @param {number} until
 * @returns {Promise<Usage>}
 */
async function waitForSweep(arguments_, until) {
  const remaining = await query(arguments_);
  if (remaining.used === 0 || Date.now() >= until) return remaining;
  await sleep(50);
  return waitForSweep(arguments_, until);
}

/**
 * Consumes one unit for each key, one request after the other.
 *
 * @param {Arguments} arguments_
 * @param {string[]} keys
 * @returns {Promise<void>}
 */
async function consumeInOrder(arguments_, keys) {
  const [key, ...rest] = keys;
  if (key === undefined) return;
  await mutation("consume", { ...arguments_, key });
  await consumeInOrder(arguments_, rest);
}

/** @param {Arguments} arguments_ */
async function used(arguments_) {
  const usage = await query(arguments_);
  return usage.used;
}

try {
  await readiness;
  const subjectRef = `local-${Date.now()}`;
  const arguments_ = {
    key: "occ",
    limit: 5,
    scope: "audit",
    subjectRef,
    window: { durationMs: 60_000, kind: "rolling" },
  };
  const results = await Promise.all(
    Array.from({ length: 20 }, () => mutation("consume", arguments_)),
  );
  assert.ok(peak() > 1, `HTTP requests did not overlap: peak=${peak()}`);
  assert.equal(results.filter((r) => r.allowed).length, 5);
  assert.equal(results.filter((r) => !r.allowed).length, 15);
  process.stdout.write(`HTTP peak in-flight requests: ${peak()}\n`);
  assert.equal(await used(arguments_), 5);
  const secondary = await mutation("consumeSecondary", arguments_);
  assert.equal(secondary.used, 1);
  assert.equal(await used(arguments_), 5);
  await consumeInOrder(
    arguments_,
    Array.from({ length: 7 }, (_, index) => `erase-${index}`),
  );
  await mutation("consume", { ...arguments_, scope: "preserved" });
  assert.equal(await erase({ batch: 2, scope: "audit", subjectRef }), 2);
  const remaining = await waitForSweep(
    { ...arguments_, key: "erase-6" },
    Date.now() + 15_000,
  );
  assert.equal(remaining.used, 0);
  assert.equal(await used(arguments_), 0);
  assert.equal(await used({ ...arguments_, scope: "preserved" }), 1);
  process.stdout.write(
    "PASS real local backend: 20 concurrent consumes, exactly 5 allowed; bounded scheduler sweep; scope and second mount isolated\n",
  );
} finally {
  clearTimeout(deadline);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGINT");
  await exited;
}
