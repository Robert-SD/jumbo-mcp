/**
 * Bounded settlement wait: the wait leaves early on a terminal state, never
 * exceeds its ceiling, and reports exhaustion instead of pretending the payment
 * settled. Clock and sleep are injected, so no test waits in real time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { MAX_WAIT_SECONDS, clampWaitSeconds, waitForSettlement } = await import(
  "../src/payment-wait.js"
);
const { buildPaymentAction, buildEnvelope } = await import("../src/payment.js");

type Env = Awaited<ReturnType<typeof buildEnvelope>>;

function envelope(overrides: {
  state: "AWAITING_PAYMENT" | "PROCESSING" | "PAID" | "FAILED" | "EXPIRED";
  result?: string | null;
  isAuthorized?: boolean | null;
  url?: string | null;
  retry?: string | null;
  attempt?: number;
}): Env {
  const order = {
    order_id: "ORD-1",
    fulfilment_type: null,
    payment_method: null,
    pay_url: overrides.url === undefined ? "https://www.jumbo.com/betaal/abc" : overrides.url,
    is_authorized: overrides.isAuthorized ?? null,
  };
  const link = {
    link_id: "LINK-1",
    status: overrides.state === "EXPIRED" ? "EXPIRED" : "ACTIVE",
    result: overrides.result ?? null,
    url: overrides.url === undefined ? "https://www.jumbo.com/betaal/abc" : overrides.url,
    retry_url: overrides.retry ?? null,
    payment_reference: null,
    description: null,
    amount: { amount: 1000, currency: "EUR" },
  };
  return buildEnvelope({ order, link, attempt: overrides.attempt ?? 0 });
}

function clock(startMs = 0) {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

test("wait returns immediately when the payment is already settled", async () => {
  const c = clock();
  let reads = 0;
  const result = await waitForSettlement({
    readEnvelope: async () => {
      reads += 1;
      return envelope({ state: "PAID", isAuthorized: true, result: "Authorised" });
    },
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(reads, 1);
  assert.equal(result.attempts, 1);
  // Nothing changed: the payment was already settled before the wait started.
  assert.equal(result.changed, false);
  assert.equal(result.exhausted, false);
  assert.equal(result.envelope.state, "PAID");
  assert.equal(result.waited_seconds, 0);
});

test("wait polls in-flight states until the state changes", async () => {
  const c = clock();
  const sequence = [
    envelope({ state: "AWAITING_PAYMENT" }),
    envelope({ state: "PROCESSING", result: "Pending" }),
    envelope({ state: "PAID", isAuthorized: true }),
  ];
  let i = 0;
  const result = await waitForSettlement({
    readEnvelope: async () => sequence[Math.min(i++, sequence.length - 1)],
    maxWaitSeconds: 120,
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.attempts, 3);
  assert.equal(result.envelope.state, "PAID");
  assert.equal(result.changed, true);
  assert.equal(result.exhausted, false);
  // 30 s per poll for the first ten attempts.
  assert.equal(result.waited_seconds, 60);
});

test("wait reports exhaustion instead of claiming settlement", async () => {
  const c = clock();
  let reads = 0;
  const result = await waitForSettlement({
    readEnvelope: async () => {
      reads += 1;
      return envelope({ state: "PROCESSING", result: "Pending" });
    },
    maxWaitSeconds: 45,
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.exhausted, true);
  assert.equal(result.changed, false);
  assert.equal(result.envelope.state, "PROCESSING");
  assert.ok(result.waited_seconds <= 45, `waited ${result.waited_seconds}s must stay within 45s`);
  assert.equal(reads, result.attempts);
});

test("wait never exceeds the hard ceiling even when asked for a day", async () => {
  const c = clock();
  const result = await waitForSettlement({
    readEnvelope: async () => envelope({ state: "PROCESSING", result: "Pending" }),
    maxWaitSeconds: 86_400,
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.exhausted, true);
  assert.ok(result.waited_seconds <= MAX_WAIT_SECONDS);
});

test("a FAILED state ends the wait and offers the retry handle", async () => {
  const c = clock();
  const failed = envelope({ state: "FAILED", result: "Refused", retry: "https://www.jumbo.com/betaal/retry" });
  const result = await waitForSettlement({
    readEnvelope: async () => failed,
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.changed, false, "a state that was already FAILED did not change");
  const action = buildPaymentAction(result.envelope);
  assert.equal(action?.action, "open_url");
  assert.equal(action?.url, "https://www.jumbo.com/betaal/retry");
});

test("clampWaitSeconds bounds the request to [1, MAX]", () => {
  assert.equal(clampWaitSeconds(undefined), 60);
  assert.equal(clampWaitSeconds(0), 1);
  assert.equal(clampWaitSeconds(-5), 1);
  assert.equal(clampWaitSeconds(500), MAX_WAIT_SECONDS);
  assert.equal(clampWaitSeconds(Number.NaN), 60);
});

test("buildPaymentAction hands over the pay URL only while money can still move", () => {
  const awaiting = buildPaymentAction(envelope({ state: "AWAITING_PAYMENT" }));
  assert.equal(awaiting?.action, "open_url");
  assert.equal(awaiting?.url, "https://www.jumbo.com/betaal/abc");
  assert.equal(awaiting?.poll_after_seconds, 30);
  assert.match(awaiting!.handoff, /never relay card data/i);

  assert.equal(buildPaymentAction(envelope({ state: "PAID", isAuthorized: true })), null);
  assert.equal(buildPaymentAction(envelope({ state: "EXPIRED" })), null);
  assert.equal(
    buildPaymentAction(envelope({ state: "FAILED", result: "Refused", retry: null })),
    null,
    "a failed attempt without a retry URL has nothing to open"
  );
});

test("buildPaymentAction refuses an off-allowlist retry URL", () => {
  const evil = envelope({ state: "FAILED", result: "Refused", retry: "https://evil.example/pay" });
  assert.equal(evil.retry_url, null);
  assert.equal(buildPaymentAction(evil), null);
  assert.equal(evil.degraded.length, 1);
});

test("buildPaymentAction does not send anyone polling a failed link", () => {
  const failed = envelope({ state: "FAILED", result: "Refused", retry: "https://www.jumbo.com/betaal/r2" });
  const action = buildPaymentAction(failed);
  assert.equal(action?.poll_after_seconds, 0, "a retry mints a new link; this handle is dead");
  assert.match(action!.handoff, /new payment link/i);
});

test("clampWaitSeconds coerces strings and treats Infinity as the ceiling", () => {
  assert.equal(clampWaitSeconds("120" as any), 120);
  assert.equal(clampWaitSeconds("7" as any), 7);
  assert.equal(clampWaitSeconds(Number.POSITIVE_INFINITY), MAX_WAIT_SECONDS);
  assert.equal(clampWaitSeconds(Number.NaN), 60);
  assert.equal(clampWaitSeconds(-5), 1);
  assert.equal(clampWaitSeconds(500), MAX_WAIT_SECONDS);
});

test("a read that never answers is abandoned instead of holding the call", async () => {
  await assert.rejects(
    () =>
      waitForSettlement({
        readEnvelope: () => new Promise(() => {}), // never resolves
        maxWaitSeconds: 1,
      }),
    /timed out/i,
    "the first read must be bounded by the budget and surfaced as an error"
  );
});

test("a read that throws keeps the last known envelope", async () => {
  let call = 0;
  const result = await waitForSettlement({
    readEnvelope: async () => {
      call += 1;
      if (call === 1) return envelope({ state: "PROCESSING", result: "Pending" });
      throw new Error("upstream exploded");
    },
    maxWaitSeconds: 120,
    sleep: async () => {},
  });
  assert.equal(result.envelope.state, "PROCESSING");
  assert.equal(result.read_error, "upstream exploded");
  assert.equal(result.exhausted, true);
  assert.equal(result.changed, false);
});
