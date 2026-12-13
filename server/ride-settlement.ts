import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { ordersAndRides, payments } from "../db/schema.js";
import { HttpError } from "./http.js";
import {
  agreedFare,
  assertCaptainAcceptsOffer,
  isRideCancelled,
  paymentTiming,
  settlementView,
  type Settlement,
} from "./fare.js";
import { CANCELABLE_RIDE_STATUSES, isUuid } from "./rides.js";

// Database side of the ride money rules. The decisions themselves live in
// server/fare.ts (pure, unit tested); this file only reads and writes rows.

export type RideRow = typeof ordersAndRides.$inferSelect;

export async function loadRideById(id: string): Promise<RideRow> {
  if (!isUuid(id)) throw new HttpError(404, "Ride not found");
  const [ride] = await db.select().from(ordersAndRides).where(eq(ordersAndRides.id, id)).limit(1);
  if (!ride) throw new HttpError(404, "Ride not found");
  return ride;
}

/** A ride the caller may see: the rider who booked it, or the captain driving it. */
export async function loadRideForUser(id: string, userId: string): Promise<RideRow> {
  const ride = await loadRideById(id);
  if (ride.customerId !== userId && ride.providerId !== userId) {
    throw new HttpError(404, "Ride not found");
  }
  return ride;
}

/**
 * Everything the app has actually received for this ride. Only COMPLETED
 * payments count: a CREATED or APPROVED record is an intent, not money.
 */
export async function paidPiForRide(rideId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${payments.amountPi}), 0)` })
    .from(payments)
    .where(
      and(
        eq(payments.referenceId, rideId),
        inArray(payments.purpose, ["RIDE", "TIP"]),
        eq(payments.status, "COMPLETED"),
      ),
    );
  return Math.round(Number(row?.total ?? 0) * 10000) / 10000;
}

export async function rideSettlement(ride: RideRow): Promise<Settlement> {
  return settlementView(ride, await paidPiForRide(ride.id), paymentTiming());
}

/**
 * Marks every not-yet-paid payment record for a ride as CANCELLED. The Pi side of
 * an approved payment is closed by the browser's /api/payments/cancel callback;
 * this keeps the database from offering a cancelled ride's payment again.
 */
export async function cancelOpenPayments(rideId: string): Promise<number> {
  const rows = await db
    .update(payments)
    .set({ status: "CANCELLED", updatedAt: new Date() })
    .where(
      and(
        eq(payments.referenceId, rideId),
        inArray(payments.status, ["CREATED", "APPROVED"]),
      ),
    )
    .returning({ id: payments.id });
  return rows.length;
}

export function assertCaptainOwns(ride: RideRow, captainId: string): void {
  if (ride.providerId !== captainId) throw new HttpError(404, "Ride not found");
}

/**
 * The captain accepts the rider's offer. The amount is taken from the offer card
 * the captain saw, and must match it exactly, so an accepted ride always carries
 * the number both sides agreed to.
 */
export async function acceptRideFare(opts: {
  rideId: string;
  captainId: string;
  acceptedFarePi: unknown;
}): Promise<RideRow> {
  const ride = await loadRideById(opts.rideId);
  if (ride.serviceType !== "TAXI_RIDE") throw new HttpError(404, "Offer not found");
  if (ride.status !== "SEARCHING" || ride.providerId !== null) {
    throw new HttpError(409, "This offer is no longer available");
  }
  if (ride.offeredTo !== opts.captainId) throw new HttpError(409, "This offer is no longer available");

  const agreed = assertCaptainAcceptsOffer(ride.offeredFarePi, opts.acceptedFarePi);
  const now = new Date();
  const [updated] = await db
    .update(ordersAndRides)
    .set({
      providerId: opts.captainId,
      status: "ACCEPTED",
      acceptedAt: now,
      agreedFarePi: agreed,
      agreedAt: now,
      offeredTo: null,
      offerExpiresAt: null,
    })
    .where(
      and(
        eq(ordersAndRides.id, ride.id),
        eq(ordersAndRides.offeredTo, opts.captainId),
        eq(ordersAndRides.status, "SEARCHING"),
        sql`${ordersAndRides.providerId} IS NULL`,
      ),
    )
    .returning();

  if (!updated) throw new HttpError(409, "This offer is no longer available");
  return updated;
}

/** ACCEPTED -> ARRIVED: the captain is at the pickup point. No money moves. */
export async function arriveRide(rideId: string, captainId: string): Promise<RideRow> {
  const ride = await loadRideById(rideId);
  assertCaptainOwns(ride, captainId);
  if (ride.status === "ARRIVED") return ride;
  if (ride.status !== "ACCEPTED") throw new HttpError(409, "Only an accepted ride can be marked arrived");
  agreedFare(ride);

  const [updated] = await db
    .update(ordersAndRides)
    .set({ status: "ARRIVED" })
    .where(and(eq(ordersAndRides.id, ride.id), eq(ordersAndRides.status, "ACCEPTED")))
    .returning();
  if (!updated) throw new HttpError(409, "This ride changed while you were updating it");
  return updated;
}

/** ARRIVED -> IN_PROGRESS: the passenger is in the car. No money moves. */
export async function startRide(rideId: string, captainId: string): Promise<RideRow> {
  const ride = await loadRideById(rideId);
  assertCaptainOwns(ride, captainId);
  if (ride.status === "IN_PROGRESS") return ride;
  if (ride.status !== "ARRIVED") throw new HttpError(409, "Mark the pickup as arrived before starting the trip");
  agreedFare(ride);

  const [updated] = await db
    .update(ordersAndRides)
    .set({ status: "IN_PROGRESS" })
    .where(and(eq(ordersAndRides.id, ride.id), eq(ordersAndRides.status, "ARRIVED")))
    .returning();
  if (!updated) throw new HttpError(409, "This ride changed while you were updating it");
  return updated;
}

/**
 * IN_PROGRESS -> COMPLETED. This is the event that makes the agreed fare payable.
 * It does not change the amount: the number was agreed before the captain moved.
 * Safe to call twice (the captain's phone and the rider's phone can both send it).
 */
export async function completeRide(rideId: string, actorId: string): Promise<RideRow> {
  const ride = await loadRideById(rideId);
  if (ride.customerId !== actorId && ride.providerId !== actorId) throw new HttpError(404, "Ride not found");
  if (ride.status === "COMPLETED") return ride;
  if (isRideCancelled(ride)) throw new HttpError(409, "This ride was cancelled");
  if (ride.status !== "IN_PROGRESS") throw new HttpError(409, "The trip has not started yet");
  agreedFare(ride);

  const [updated] = await db
    .update(ordersAndRides)
    .set({ status: "COMPLETED", completedAt: new Date() })
    .where(and(eq(ordersAndRides.id, ride.id), eq(ordersAndRides.status, "IN_PROGRESS")))
    .returning();

  // A second caller lost the race: return the row the winner wrote.
  if (!updated) return loadRideById(ride.id);
  return updated;
}

/** The rider cancels before the trip starts: no fare, no payment. */
export async function cancelRideByRider(rideId: string, customerId: string): Promise<RideRow> {
  const ride = await loadRideById(rideId);
  if (ride.customerId !== customerId) throw new HttpError(404, "Ride not found");
  if (!(CANCELABLE_RIDE_STATUSES as readonly string[]).includes(ride.status)) {
    throw new HttpError(409, "This ride can no longer be cancelled from the app");
  }

  const [cancelled] = await db
    .update(ordersAndRides)
    .set({
      status: "CANCELLED",
      cancelledAt: new Date(),
      cancellationReason: "RIDER_CANCELLED",
      offeredTo: null,
      offerExpiresAt: null,
    })
    .where(
      and(
        eq(ordersAndRides.id, ride.id),
        eq(ordersAndRides.customerId, customerId),
        inArray(ordersAndRides.status, [...CANCELABLE_RIDE_STATUSES]),
      ),
    )
    .returning();

  if (!cancelled) throw new HttpError(409, "This ride can no longer be cancelled from the app");
  await cancelOpenPayments(cancelled.id);
  return cancelled;
}

/**
 * The captain backs out before the trip starts. The ride goes back to SEARCHING
 * for another captain and carries no fare, because the agreed amount belonged to
 * the captain who walked away.
 */
export async function cancelRideByCaptain(rideId: string, captainId: string): Promise<RideRow> {
  const ride = await loadRideById(rideId);
  assertCaptainOwns(ride, captainId);
  if (ride.status !== "ACCEPTED" && ride.status !== "ARRIVED") {
    throw new HttpError(409, "A trip that already started cannot be cancelled from the app");
  }

  const declined = Array.isArray(ride.declinedCaptainIds) ? ride.declinedCaptainIds : [];
  const [updated] = await db
    .update(ordersAndRides)
    .set({
      status: "SEARCHING",
      providerId: null,
      acceptedAt: null,
      agreedFarePi: null,
      agreedAt: null,
      offeredTo: null,
      offerExpiresAt: null,
      declinedCaptainIds: declined.includes(captainId) ? declined : [...declined, captainId],
    })
    .where(
      and(
        eq(ordersAndRides.id, ride.id),
        eq(ordersAndRides.providerId, captainId),
        inArray(ordersAndRides.status, ["ACCEPTED", "ARRIVED"]),
      ),
    )
    .returning();

  if (!updated) throw new HttpError(409, "This ride changed while you were updating it");
  await cancelOpenPayments(updated.id);
  return updated;
}
