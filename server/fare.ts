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

/** True when a raw amount carries more precision than Pi's smallest unit. */
function hasSubUnitPrecision(amount) {
    // String maths, not float maths: 0.0001 * 10000 === 0.9999999999999999.
    const text = String(amount);
    const dot = text.indexOf('.');
    return dot !== -1 && text.length - dot - 1 > 4;
}

/** The fare as an integer number of 1/10000 Pi units, or null if it is not one. */
export function toUnits(amount) {
    const value = typeof amount === 'string' ? Number(amount) : amount;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (value <= 0) return null;
    if (hasSubUnitPrecision(value)) return null;
    return Math.round(value * PI_SCALE);
}

/** Two amounts are the same money only if they match to the last Pi unit. */
export function sameAmount(a, b) {
    const left = toUnits(a);
    const right = toUnits(b);
    return left !== null && right !== null && left === right;
}

/** Shortfall in 1/10000 Pi units; negative means overpaid, null means unreadable. */
export function shortfallUnits(due, paid) {
    const left = toUnits(due);
    const right = toUnits(paid);
    if (left === null || right === null) return null;
    return left - right;
}

const isAmount = (value) => {
    const units = toUnits(value);
    return units !== null && units >= Math.round(MIN_OFFER_PI * PI_SCALE) && units <= Math.round(MAX_OFFER_PI * PI_SCALE);
};

/**
 * The rider's fare has to be a real Pi amount inside the absolute window.
 * Throws a 400 instead of quietly clamping or rounding: the rider must know
 * exactly what they are agreeing to pay.
 */
export function assertOffer(offeredFarePi) {
    if (!isAmount(offeredFarePi)) {
        const min = MIN_OFFER_PI;
        const max = MAX_OFFER_PI;
        throw new HttpError(400, `The fare has to be between ${min} and ${max} Pi, with at most 4 decimals.`);
    }
    return roundPi(offeredFarePi);
}

/** The captain accepts exactly the number on the offer, or nothing happens. */
export function assertAgreement(offeredFarePi, agreedFarePi) {
    if (!sameAmount(offeredFarePi, agreedFarePi)) {
        throw new HttpError(400, 'The captain has to accept the fare the rider named.');
    }
    return assertOffer(agreedFarePi);
}

/** A ride is only payable once it is COMPLETED; anything else is refused. */
export function assertRideCompleted(ride) {
    if (!ride || ride.serviceType !== 'TAXI_RIDE') {
        throw new HttpError(404, 'Ride not found.');
    }
    if (ride.status === 'CANCELLED') {
        throw new HttpError(409, 'This ride was cancelled, so nothing is due.');
    }
    if (ride.status !== 'COMPLETED') {
        throw new HttpError(409, 'The fare is only payable after the ride is completed.');
    }
}

/**
 * What is still owed on a completed ride, in 1/10000 Pi units.
 *
 * The amount comes from the agreed fare on the ride row, never from the client.
 * A tip is added only when it is itself a valid Pi amount.
 */
export function dueUnits(ride, tipPi = 0) {
    assertRideCompleted(ride);
    const base = toUnits(ride.agreedFarePi);
    if (base === null) throw new HttpError(500, 'This ride has an unreadable fare.');
    let tip = 0;
    if (tipPi !== undefined && tipPi !== null && Number(tipPi) !== 0) {
        const tipUnits = toUnits(tipPi);
        if (tipUnits === null) throw new HttpError(400, 'The tip has to be a positive Pi amount with at most 4 decimals.');
        tip = tipUnits;
    }
    return base + tip;
}

/** Pi amounts are compared and stored with at most 4 decimals. */
export function checkAmountPrecision(amount) {
    if (hasSubUnitPrecision(amount)) {
        throw new HttpError(400, 'Pi amounts use at most 4 decimals.');
    }
    return roundPi(amount);
}

export { AMOUNT_EPSILON };
