import { HttpError } from "./http.js";
import type { PiPayment } from "./pi.js";

// Shared, database-free rules for User-to-App Pi payments.
// Everything here is pure so it can be unit tested without Postgres or the Pi API.

export type ExpectedPayment = {
  amountPi: number;
  piUid: string;
};

// Amounts come back as floats from the Pi Platform API; compare with a tolerance
// smaller than 1 stroop (0.0000001 Pi) so rounding never causes a false mismatch.
const AMOUNT_EPSILON = 1e-7;

/**
 * The Pi app is either the Testnet app or the Mainnet app. Because a payment
 * record carries its own network, the server must know which one it is serving.
 * Refusing to guess means a misconfigured deployment can never quietly accept
 * real Pi in a Testnet build (or the reverse).
 */
export function expectedNetwork(): "Pi Testnet" | "Pi Network" {
  const raw = (process.env.PI_NETWORK ?? "").trim().toLowerCase();
  if (raw === "testnet" || raw === "pi testnet") return "Pi Testnet";
  if (raw === "mainnet" || raw === "pi network") return "Pi Network";
  throw new HttpError(
    503,
    "Pi network is not configured on the server (set PI_NETWORK to 'testnet' or 'mainnet')",
  );
}

export const isTestnet = () => expectedNetwork() === "Pi Testnet";

export function assertAmountMatch(payment: Pick<PiPayment, "amount">, expectedPi: number) {
  if (typeof payment.amount !== "number" || !Number.isFinite(payment.amount)) {
    throw new HttpError(502, "Pi returned a payment without a usable amount");
  }
  if (Math.abs(payment.amount - expectedPi) > AMOUNT_EPSILON) {
    throw new HttpError(
      409,
      `Payment amount does not match the order (expected ${expectedPi} Pi, got ${payment.amount} Pi)`,
    );
  }
}

export function assertSamePayer(payment: Pick<PiPayment, "user_uid">, piUid: string | null | undefined) {
  if (!piUid) throw new HttpError(403, "This account is not linked to a Pi identity");
  if (payment.user_uid !== piUid) throw new HttpError(403, "This payment belongs to a different Pi user");
}

export function assertIncomingDirection(payment: Pick<PiPayment, "direction">) {
  if (payment.direction !== "user_to_app") {
    throw new HttpError(409, "Only user-to-app payments can be approved here");
  }
}

export function assertNetwork(payment: Pick<PiPayment, "network">, expected: string = expectedNetwork()) {
  if (payment.network !== expected) {
    throw new HttpError(
      409,
      `Payment network mismatch (this deployment only accepts ${expected}, got ${payment.network})`,
    );
  }
}

export function assertNotDead(payment: Pick<PiPayment, "status">) {
  const s = payment.status;
  if (s?.cancelled || s?.user_cancelled) throw new HttpError(409, "This payment was cancelled");
  if (s?.developer_completed) throw new HttpError(409, "This payment is already completed");
}

/**
 * Pi marks a blockchain transaction as trusted only after it is verified.
 * Completion must never be recorded on an unverified transaction.
 */
export function assertTransactionVerified(
  payment: Pick<PiPayment, "transaction" | "status">,
  txid: string,
) {
  const onChain = payment.transaction;
  if (!onChain || !onChain.txid) throw new HttpError(409, "Pi has no blockchain transaction for this payment yet");
  if (onChain.txid !== txid) throw new HttpError(409, "The transaction id does not match this payment");
  const verified = onChain.verified === true || payment.status?.transaction_verified === true;
  if (!verified) throw new HttpError(409, "The blockchain transaction is not verified by Pi yet");
}

/**
 * One call used by both approve and complete, so both paths apply exactly the
 * same checks against the server-side order record.
 */
export function assertPaymentMatchesOrder(
  payment: PiPayment,
  expected: ExpectedPayment,
  opts: { network?: string } = {},
) {
  assertIncomingDirection(payment);
  assertNetwork(payment, opts.network);
  assertSamePayer(payment, expected.piUid);
  assertAmountMatch(payment, expected.amountPi);
  assertNotDead(payment);
}

/** Pi rejects amounts with more than 7 decimals or <= 0. */
export function payableAmount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) throw new HttpError(400, "Amount must be greater than zero");
  const rounded = Math.round(value * 1e7) / 1e7;
  return rounded.toFixed(7).replace(/0+$/, "").replace(/\.$/, "");
}

export function rideMemo(rideId: string): string {
  return `Taxipic ride ${rideId.slice(0, 8)}`;
}
