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
export const MIN_OFFER_PI = 0.0001;
export const MAX_OFFER_PI = 100000;

/** Pi rejects amounts with more than 7 decimals; the app never shows more than 4. */
const AMOUNT_EPSILON = 1e-7;

/**
 * One Pi unit = 1/10000 Pi, the scale the database column uses (`numeric(12,4)`).
 *
 * Every amount in this app is compared at this scale and never with a floating
 * point epsilon: a stored `numeric` value arrives from Postgres as the string
 * "1.2000", the rider types 1.2, the captain's card shows 1.20, and all three have
 * to be the same number. Comparing integer units makes that exact, and it makes a
 * captain accepting 1.2001 against a 1.2 offer a hard refusal instead of a rounding
 * accident.
 */
export const PI_SCALE = 10000;

/** True when a raw amount carries more precision than a Pi amount may hold. */
function hasSubUnits(raw: unknown): boolean {
  const n = typeof raw === "string" ? Number(raw.trim()) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) return false;
  const scaled = n * PI_SCALE;
  return Math.abs(scaled - Math.round(scaled)) > 1e-6;
}

/** A Pi amount (number, or numeric string from Postgres) as exact 1/10000 units. */
export function toPiUnits(value: unknown): number | null {
  const raw = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.round(raw * PI_SCALE);
}

/** The inverse: 12000 units -> 1.2 Pi. */
export function fromPiUnits(units: number): number {
  return Math.round(units) / PI_SCALE;
}

/**
 * When the money is actually collected.
 *
 * The only answer is ON_COMPLETION: one payment, for the agreed amount, opened only
 * after the ride is COMPLETED. The fixed-fare rule the rider and the captain agreed
 * on is "the captain takes this exact amount when he finishes the trip"; nothing can
 * be taken before the passenger arrives.
 *
 * AT_ACCEPTANCE existed as an option and is now refused by policy. Pi has no escrow
 * and no pre-authorization: /approve only unlocks the user's signature and the
 * transfer happens in the wallet during the payment dialog, so an early charge is
 * money received, not money held, and a cancellation afterwards needs a manual
 * refund. `RIDE_PAYMENT_TIMING` is still read so an old deployment that sets it does
 * not crash, but any value other than ON_COMPLETION is ignored on purpose.
 */
export const PAYMENT_TIMINGS = ["ON_COMPLETION", "AT_ACCEPTANCE"] as const;
export type PaymentTiming = (typeof PAYMENT_TIMINGS)[number];

/** Always ON_COMPLETION. `RIDE_PAYMENT_TIMING=AT_ACCEPTANCE` no longer unlocks it. */
export function paymentTiming(): PaymentTiming {
  const raw = (process.env.RIDE_PAYMENT_TIMING ?? "").trim().toUpperCase();
  if (raw && raw !== "ON_COMPLETION") {
    console.warn(`RIDE_PAYMENT_TIMING=${raw} is ignored: this build only collects the fare after the ride is COMPLETED`);
  }
  return "ON_COMPLETION";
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
  const raw = typeof value === "string" ? value.trim() : value;
  if (raw === "" || raw === null || raw === undefined) {
    throw new HttpError(400, "offeredFarePi is required");
  }
  const units = toPiUnits(raw);
  if (units === null) throw new HttpError(400, "offeredFarePi is required");
  // Never round a rider's number behind his back: 1.23456 is refused, not stored as 1.2346.
  if (hasSubUnits(raw)) {
    throw new HttpError(400, "The offered fare can have at most 4 decimals (for example 1.25 Pi)");
  }
  const offered = fromPiUnits(units);
  if (offered < MIN_OFFER_PI) throw new HttpError(400, `The offered fare must be at least ${MIN_OFFER_PI} Pi`);
  if (offered > MAX_OFFER_PI) throw new HttpError(400, `The offered fare cannot be more than ${MAX_OFFER_PI} Pi`);
  return offered;
}

/**
 * The captain must accept the exact number the rider offered. A stale offer card
 * (the rider cancelled and re-requested at a different price) cannot be accepted
 * for the wrong amount.
 *
 * The offer arrives as a number or as the `numeric` string Postgres returns
 * ("1.2000"); both are read at the 1/10000 scale and compared as integers, so
 * "1.2000" and 1.2 are the same amount and 1.2001 is a different one.
 */
export function assertCaptainAcceptsOffer(offeredPi: number | string | null, acceptedPi: unknown): number {
  const offeredUnits = toPiUnits(offeredPi);
  if (offeredUnits === null || offeredUnits <= 0) {
    throw new HttpError(409, "This offer has no fare attached");
  }
  const acceptedUnits = toPiUnits(acceptedPi);
  if (acceptedUnits === null || acceptedUnits <= 0) {
    throw new HttpError(400, "acceptedFarePi is required so the captain confirms the amount");
  }
  if (hasSubUnits(acceptedPi)) {
    throw new HttpError(400, "The accepted fare can have at most 4 decimals (for example 1.25 Pi)");
  }
  if (acceptedUnits !== offeredUnits) {
    throw new HttpError(
      409,
      `The accepted amount (${fromPiUnits(acceptedUnits)} Pi) does not match the rider's offer (${fromPiUnits(offeredUnits)} Pi)`,
    );
  }
  return fromPiUnits(offeredUnits);
}

export type RideFareLike = {
  serviceType: string;
  status: string;
  /** `numeric` columns come back from Postgres as strings: both shapes are accepted. */
  offeredFarePi: number | string | null;
  agreedFarePi: number | string | null;
  agreedAt: Date | null;
  tipPi: number | string | null;
  cancelledAt: Date | null;
  completedAt: Date | null;
};

export const isRideCancelled = (ride: Pick<RideFareLike, "status" | "cancelledAt">): boolean =>
  ride.status === "CANCELLED" || ride.cancelledAt !== null;

/** The amount that was agreed between rider and captain, or a 409. */
export function agreedFare(ride: RideFareLike): number {
  if (ride.serviceType !== "TAXI_RIDE") throw new HttpError(400, "This record is not a taxi ride");
  if (isRideCancelled(ride)) throw new HttpError(409, "This ride was cancelled and is never charged");
  const units = toPiUnits(ride.agreedFarePi);
  if (units === null || units <= 0) {
    throw new HttpError(409, "No fare has been agreed for this ride yet");
  }
  return fromPiUnits(units);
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
  // `opts.timing` is accepted so old callers keep compiling, but it can no longer
  // move the charge earlier: the fare is collected after COMPLETED, full stop.
  const timing = paymentTiming();
  const agreed = agreedFare(ride);

  if (ride.status !== "COMPLETED" || ride.completedAt === null) {
    throw new HttpError(409, "The fare is collected when the ride ends; this ride has not finished yet");
  }

  const agreedUnits = toPiUnits(agreed) ?? 0;
  const tipUnits = toPiUnits(ride.tipPi ?? 0) ?? 0;
  const paidUnits = toPiUnits(opts.paidPi ?? 0) ?? 0;
  const payableUnits = Math.max(0, agreedUnits) + Math.max(0, tipUnits);
  if (paidUnits >= payableUnits) throw new HttpError(409, "This ride is already paid");
  return {
    amountPi: fromPiUnits(payableUnits - Math.max(0, paidUnits)),
    agreedPi: agreed,
    tipPi: fromPiUnits(Math.max(0, tipUnits)),
    timing,
  };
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
  const paid = fromPiUnits(Math.max(0, toPiUnits(paidPi) ?? 0));
  const agreedUnits = toPiUnits(ride.agreedFarePi);
  const agreed = agreedUnits !== null && agreedUnits > 0 ? fromPiUnits(agreedUnits) : null;
  const tip = fromPiUnits(Math.max(0, toPiUnits(ride.tipPi ?? 0) ?? 0));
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
  const offeredUnits = toPiUnits(ride.offeredFarePi);
  return {
    state,
    timing,
    offeredPi: offeredUnits !== null && offeredUnits > 0 ? fromPiUnits(offeredUnits) : null,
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
