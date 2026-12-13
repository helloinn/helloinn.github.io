import { HttpError, roundPi } from "./http.js";

// Shared, database-free rules for how a Taxipic ride is priced and paid.
//
// The model the owner chose: the rider names the fare before requesting the ride,
// the captain sees that number on the offer and has to accept it explicitly, and
// from then on the amount is fixed for the whole ride. Arriving at the destination
// does not recalculate the fare; it only makes the agreed amount payable.
//
// Everything here is pure so it can be unit tested without Postgres or the Pi API.

/** Absolute floor/ceiling for one taxi ride, in Pi. These are the only limits:
 *  the server prices nothing, so there is no reference fare to compare against. */
export const MIN_OFFER_PI = 0.01;
export const MAX_OFFER_PI = 100;

/** Pi rejects amounts with more than 7 decimals; the app never shows more than 4. */
const AMOUNT_EPSILON = 1e-7;

/**
 * When the money is actually collected.
 *
 * ON_COMPLETION  - one payment, for the agreed amount, opened only after the ride
 *                  is COMPLETED. Nothing can be taken before the passenger arrives.
 * AT_ACCEPTANCE  - the rider pays the agreed amount as soon as the captain accepts.
 *                  Pi has no escrow and no pre-authorization: /approve only unlocks
 *                  the user's signature, the transfer itself happens in the wallet
 *                  during the payment dialog. So this is money received, not money
 *                  held, and a later cancellation needs a manual refund.
 */
export const PAYMENT_TIMINGS = ["ON_COMPLETION", "AT_ACCEPTANCE"] as const;
export type PaymentTiming = (typeof PAYMENT_TIMINGS)[number];

export function paymentTiming(): PaymentTiming {
  const raw = (process.env.RIDE_PAYMENT_TIMING ?? "").trim().toUpperCase();
  return raw === "AT_ACCEPTANCE" ? "AT_ACCEPTANCE" : "ON_COMPLETION";
}

/** Ride statuses in which a ride can still be cancelled without any fare. */
export const NO_FARE_CANCEL_STATUSES = ["PENDING_PAYMENT", "SEARCHING", "ACCEPTED", "ARRIVED"] as const;

/** Ride statuses in which the agreed amount may be collected under AT_ACCEPTANCE. */
export const PAYABLE_BEFORE_ARRIVAL_STATUSES = ["ACCEPTED", "ARRIVED", "IN_PROGRESS"] as const;

export type OfferBounds = { minPi: number; maxPi: number };

/**
 * The rider names the fare, so the server has no price of its own to compare
 * against. The only limits are absolute: the offer has to be a real Pi amount and
 * not an absurd one. No trip time and no distance goes into this window, and no
 * estimate is ever shown as "the price".
 */
export function offerBounds(): OfferBounds {
  return { minPi: MIN_OFFER_PI, maxPi: MAX_OFFER_PI };
}

/** Reads the amount the rider typed. Missing or nonsense is a 400, never a guess. */
export function parseOfferedFare(value: unknown): number {
  const raw = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new HttpError(400, "offeredFarePi is required");
  }
  const offered = roundPi(raw);
  if (offered < MIN_OFFER_PI) throw new HttpError(400, `The offered fare must be at least ${MIN_OFFER_PI} Pi`);
  if (offered > MAX_OFFER_PI) throw new HttpError(400, `The offered fare cannot be more than ${MAX_OFFER_PI} Pi`);
  return offered;
}

/**
 * The captain must accept the exact number the rider offered. A stale offer card
 * (the rider cancelled and re-requested at a different price) cannot be accepted
 * for the wrong amount.
 */
export function assertCaptainAcceptsOffer(offeredPi: number | null, acceptedPi: unknown): number {
  if (offeredPi === null || !Number.isFinite(offeredPi) || offeredPi <= 0) {
    throw new HttpError(409, "This offer has no fare attached");
  }
  const accepted = typeof acceptedPi === "string" ? Number(acceptedPi) : acceptedPi;
  if (typeof accepted !== "number" || !Number.isFinite(accepted)) {
    throw new HttpError(400, "acceptedFarePi is required so the captain confirms the amount");
  }
  if (Math.abs(roundPi(accepted) - roundPi(offeredPi)) > AMOUNT_EPSILON) {
    throw new HttpError(409, `The accepted amount (${roundPi(accepted)} Pi) does not match the rider's offer (${offeredPi} Pi)`);
  }
  return roundPi(offeredPi);
}

export type RideFareLike = {
  serviceType: string;
  status: string;
  offeredFarePi: number | null;
  agreedFarePi: number | null;
  agreedAt: Date | null;
  tipPi: number;
  cancelledAt: Date | null;
  completedAt: Date | null;
};

export const isRideCancelled = (ride: Pick<RideFareLike, "status" | "cancelledAt">): boolean =>
  ride.status === "CANCELLED" || ride.cancelledAt !== null;

/** The amount that was agreed between rider and captain, or a 409. */
export function agreedFare(ride: RideFareLike): number {
  if (ride.serviceType !== "TAXI_RIDE") throw new HttpError(400, "This record is not a taxi ride");
  if (isRideCancelled(ride)) throw new HttpError(409, "This ride was cancelled and is never charged");
  if (ride.agreedFarePi === null || !Number.isFinite(ride.agreedFarePi) || ride.agreedFarePi <= 0) {
    throw new HttpError(409, "No fare has been agreed for this ride yet");
  }
  return roundPi(ride.agreedFarePi);
}

export type PayableAmount = {
  amountPi: number;
  agreedPi: number;
  tipPi: number;
  timing: PaymentTiming;
};

/**
 * The single gate the payment endpoints use. It answers "how much may be charged
 * right now, if anything" and refuses every other case with a reason.
 */
export function ridePayableAmount(
  ride: RideFareLike,
  opts: { timing?: PaymentTiming; paidPi?: number } = {},
): PayableAmount {
  const timing = opts.timing ?? paymentTiming();
  const paid = roundPi(Math.max(0, opts.paidPi ?? 0));
  const agreed = agreedFare(ride);

  if (timing === "ON_COMPLETION") {
    if (ride.status !== "COMPLETED" || ride.completedAt === null) {
      throw new HttpError(409, "The fare is collected when the ride ends; this ride has not finished yet");
    }
  } else if (!(PAYABLE_BEFORE_ARRIVAL_STATUSES as readonly string[]).includes(ride.status) && ride.status !== "COMPLETED") {
    throw new HttpError(409, "The captain has not accepted this ride yet");
  }

  const tip = roundPi(Math.max(0, ride.tipPi ?? 0));
  const payable = roundPi(agreed + tip);
  if (paid >= payable - AMOUNT_EPSILON) {
    throw new HttpError(409, "This ride is already paid");
  }
  return { amountPi: roundPi(payable - paid), agreedPi: agreed, tipPi: tip, timing };
}

export type SettlementState =
  | "NO_CHARGE"
  | "REFUND_DUE"
  | "FARE_NOT_AGREED"
  | "AWAITING_ACCEPTANCE"
  | "AWAITING_COMPLETION"
  | "PAID_AWAITING_COMPLETION"
  | "DUE"
  | "PARTIAL"
  | "PAID";

export type Settlement = {
  state: SettlementState;
  timing: PaymentTiming;
  offeredPi: number | null;
  agreedPi: number | null;
  tipPi: number;
  payablePi: number;
  paidPi: number;
  balanceDuePi: number;
  refundDuePi: number;
  /** Pi has no refund endpoint; an amount here is a recorded debt, not a transfer. */
  refundRequiresManualAction: boolean;
  cancelledAt: Date | null;
  completedAt: Date | null;
};

/**
 * What the rider and the captain are shown about money for one ride.
 * `refundDuePi` is accounting only: nothing is sent anywhere by this function.
 */
export function settlementView(
  ride: RideFareLike,
  paidPi: number,
  timing: PaymentTiming = paymentTiming(),
): Settlement {
  const paid = roundPi(Math.max(0, paidPi));
  const agreed = ride.agreedFarePi !== null && ride.agreedFarePi > 0 ? roundPi(ride.agreedFarePi) : null;
  const tip = roundPi(Math.max(0, ride.tipPi ?? 0));
  const cancelled = isRideCancelled(ride);
  const payable = cancelled || agreed === null ? 0 : roundPi(agreed + tip);

  let state: SettlementState;
  if (cancelled) state = paid > 0 ? "REFUND_DUE" : "NO_CHARGE";
  else if (agreed === null) state = ride.status === "SEARCHING" || ride.status === "PENDING_PAYMENT" ? "AWAITING_ACCEPTANCE" : "FARE_NOT_AGREED";
  else if (ride.status !== "COMPLETED") state = paid > 0 ? "PAID_AWAITING_COMPLETION" : "AWAITING_COMPLETION";
  else if (paid <= 0) state = "DUE";
  else if (paid < payable - AMOUNT_EPSILON) state = "PARTIAL";
  else state = "PAID";

  const balanceDue = cancelled ? 0 : Math.max(0, roundPi(payable - paid));
  return {
    state,
    timing,
    offeredPi: ride.offeredFarePi !== null && ride.offeredFarePi > 0 ? roundPi(ride.offeredFarePi) : null,
    agreedPi: agreed,
    tipPi: tip,
    payablePi: payable,
    paidPi: paid,
    balanceDuePi: state === "PAID" ? 0 : balanceDue,
    refundDuePi: cancelled ? paid : Math.max(0, roundPi(paid - payable)),
    refundRequiresManualAction: (cancelled ? paid : Math.max(0, roundPi(paid - payable))) > 0,
    cancelledAt: ride.cancelledAt,
    completedAt: ride.completedAt,
  };
}
