import type { PaymentLinkEnvelope } from "./payment.js";

/**
 * Bounded settlement wait.
 *
 * `jumbo_payment_status` is a single read: the caller has to come back after
 * `poll_after_seconds` for as long as the payment is in flight, which for a
 * 30-attempt ladder means dozens of model turns watching one payment. This
 * module long-polls inside a single call instead, with a ceiling on both the
 * sleeping and the reading so no MCP request can hang indefinitely.
 *
 * Pure with respect to the clock: `now`, `sleep` and `readEnvelope` are injected,
 * so the tests run instantly and deterministically.
 */

/** No single wait call may block longer than this, regardless of what was asked. */
export const MAX_WAIT_SECONDS = 120;

const IN_FLIGHT = new Set(["AWAITING_PAYMENT", "PROCESSING"]);

export interface WaitForSettlementInput {
  /** One status read; usually `resolvePaymentEnvelope`. */
  readEnvelope: () => Promise<PaymentLinkEnvelope>;
  /** Requested ceiling; clamped to [1, MAX_WAIT_SECONDS]. Default 60. */
  maxWaitSeconds?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WaitForSettlementResult {
  envelope: PaymentLinkEnvelope;
  /** Completed status reads, including the first. */
  attempts: number;
  waited_seconds: number;
  /**
   * True only when the payment was still in flight when the wait started AND
   * left that state during this call. A payment that was already PAID on entry
   * is not a change — the caller must not announce it as one.
   */
  changed: boolean;
  /** True when the ceiling was reached while the payment was still in flight. */
  exhausted: boolean;
  /** Set when a read exceeded the remaining budget and was abandoned. */
  read_timeout: boolean;
  /** Set when a read threw; the last successful envelope is still returned. */
  read_error: string | null;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Clamp a requested wait to something a single tool call can survive. */
export function clampWaitSeconds(value: number | string | null | undefined): number {
  const requested = Number(value);
  if (requested === Number.POSITIVE_INFINITY) return MAX_WAIT_SECONDS;
  if (!Number.isFinite(requested)) return 60;
  return Math.min(MAX_WAIT_SECONDS, Math.max(1, Math.trunc(requested)));
}

/** Clamp a poll interval so a hostile or nonsensical value cannot hot-loop or hang. */
function clampPollSeconds(value: number): number {
  if (!Number.isFinite(value) || value < 1) return 30;
  return Math.min(MAX_WAIT_SECONDS, Math.trunc(value));
}

/**
 * Read with a deadline. The upstream client has no request timeout of its own, so
 * the wait has to bound the read as well as the sleep — otherwise a hung read
 * holds the call past its ceiling, which is exactly what the ceiling promises not
 * to happen.
 */
async function readWithin(
  reader: () => Promise<PaymentLinkEnvelope>,
  timeoutMs: number
): Promise<{ envelope?: PaymentLinkEnvelope; timedOut: boolean; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });
  try {
    const result = await Promise.race([
      reader().then((envelope) => ({ envelope, timedOut: false as const })),
      timeout,
    ]);
    return result;
  } catch (err: any) {
    return { timedOut: false, error: err?.message ? String(err.message) : "read failed" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function waitForSettlement(
  input: WaitForSettlementInput
): Promise<WaitForSettlementResult> {
  const sleep = input.sleep ?? defaultSleep;
  const now = input.now ?? (() => Date.now());
  const budgetSeconds = clampWaitSeconds(input.maxWaitSeconds);
  const budgetMs = budgetSeconds * 1000;

  const startedAt = now();
  const first = await readWithin(input.readEnvelope, budgetMs);
  if (!first.envelope) {
    throw new Error(first.error ?? "The first payment read timed out.");
  }
  let envelope = first.envelope;
  let attempts = 1;
  const startedInFlight = IN_FLIGHT.has(envelope.state);
  let readError: string | null = null;
  let readTimeout = false;

  const elapsed = () => Math.max(0, now() - startedAt);
  const result = (extra: Partial<WaitForSettlementResult> = {}): WaitForSettlementResult => ({
    envelope,
    attempts,
    waited_seconds: Math.round(elapsed() / 1000),
    changed: startedInFlight && !IN_FLIGHT.has(envelope.state),
    exhausted: IN_FLIGHT.has(envelope.state),
    read_timeout: readTimeout,
    read_error: readError,
    ...extra,
  });

  while (IN_FLIGHT.has(envelope.state)) {
    const remainingMs = budgetMs - elapsed();
    const nextPoll = clampPollSeconds(envelope.poll_after_seconds);
    if (remainingMs <= nextPoll * 1000) {
      return result({ exhausted: true });
    }
    await sleep(nextPoll * 1000);
    const next = await readWithin(input.readEnvelope, Math.max(1, budgetMs - elapsed()));
    if (!next.envelope) {
      readTimeout = next.timedOut;
      readError = next.error ?? null;
      return result({ exhausted: true });
    }
    envelope = next.envelope;
    attempts += 1;
  }

  return result({ exhausted: false });
}
