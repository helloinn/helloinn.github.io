import type { Config } from "@netlify/functions";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import { ordersAndRides, vehicles } from "../../db/schema.js";
import { isVip, requireUser } from "../../server/auth.js";
import { dispatchJob } from "../../server/dispatch.js";
import { offerBounds, parseOfferedFare, paymentTiming } from "../../server/fare.js";
import { TAXI_RATES, routeMetrics } from "../../server/pricing.js";
import { HttpError, json, optionalString, readJson, requirePoint, router } from "../../server/http.js";
import {
  cancelRideByRider,
  completeRide,
  loadRideForUser,
  rideSettlement,
} from "../../server/ride-settlement.js";
import {
  OPEN_RIDE_STATUSES,
  isUuid,
  parseVehicleType,
  rideView,
} from "../../server/rides.js";

// Rider side of a taxi ride, exactly the calls ride.js makes:
//   POST /api/rides/estimate, POST /api/rides/request,
//   GET  /api/rides/:id,      POST /api/rides/:id/complete,
//   POST /api/rides/:id/cancel
//
// Money rules in one line: the rider names the fare, the captain accepts it, and
// nothing is charged until the ride is over. No endpoint here takes a payment.
export const config: Config = { path: "/api/rides/*" };

async function loadRide(id: string) {
  if (!isUuid(id)) throw new HttpError(404, "Ride not found");
  const [ride] = await db.select().from(ordersAndRides).where(eq(ordersAndRides.id, id)).limit(1);
  if (!ride) throw new HttpError(404, "Ride not found");
  return ride;
}

// The car that is on its way, so the rider sees which taxi to look for.
async function captainOf(providerId: string | null) {
  if (!providerId) return null;
  const [vehicle] = await db
    .select({
      transportType: vehicles.transportType,
      modelInfo: vehicles.modelInfo,
      color: vehicles.color,
      plateNumber: vehicles.plateNumber,
    })
    .from(vehicles)
    .where(and(eq(vehicles.driverId, providerId), eq(vehicles.category, "TAXI")))
    .limit(1);
  return vehicle ?? null;
}

export default router([
  [
    "POST",
    "/api/rides/estimate",
    async (req) => {
      const body = await readJson(req);
      requirePoint(body.pickup, "pickup");
      requirePoint(body.dropoff, "dropoff");
      parseVehicleType(body.vehicleType);

      // The rider sets the fare, so there is nothing for the server to price here.
      // This endpoint only publishes the window an offer may fall into plus the
      // payment rules, so the app never has to invent a number or a limit.
      return json({
        offerBounds: offerBounds(),
        farePolicy: "RIDER_OFFER_FIXED_ON_ACCEPTANCE",
        fareBasis: "RIDER_OFFER",
        paymentTiming: paymentTiming(),
        // Stated so the app cannot promise an estimate: the server has none.
        serverPricesTrip: false,
      });
    },
  ],
  [
    "POST",
    "/api/rides/request",
    async (req) => {
      const user = await requireUser(req);
      const body = await readJson(req);
      const pickup = requirePoint(body.pickup, "pickup");
      const dropoff = requirePoint(body.dropoff, "dropoff");
      const vehicleType = parseVehicleType(body.vehicleType);
      const pickupLabel = optionalString(body.pickupLabel, 255);
      const dropoffLabel = optionalString(body.dropoffLabel, 255);

      // The rider's own fare. This is the number that will be charged, so it is
      // required, it is the whole price, and nothing on the server recalculates it.
      const offeredFarePi = parseOfferedFare(body.offeredFarePi);

      // One open ride per rider. A double tap on the button must not create two
      // rides and two captains driving to the same person.
      const [openRide] = await db
        .select()
        .from(ordersAndRides)
        .where(
          and(
            eq(ordersAndRides.customerId, user.id),
            eq(ordersAndRides.serviceType, "TAXI_RIDE"),
            inArray(ordersAndRides.status, [...OPEN_RIDE_STATUSES]),
          ),
        )
        .limit(1);
      if (openRide) {
        return json(
          { error: "You already have a ride in progress", ride: rideView(openRide) },
          409,
        );
      }

      // No fare is computed from the trip. The rider's number is the price, and it
      // goes on the row as both the reference and the offer so a captain sees one
      // amount only.
      //
      // distanceKm and durationMin are still measured: they are descriptive facts the
      // offer card and the reports show, and they no longer price anything. The VIP /
      // discount columns are written as zero on purpose: with a fixed fare there is no
      // relative discount to apply, so isVip stays a badge and never moves the amount.
      //
      // No Pi payment is created here and no money is authorized: the fare is
      // collected after the trip, for the agreed amount (see PATCH-NOTES-ar.md).
      const metrics = routeMetrics(
        pickup.lat,
        pickup.lng,
        dropoff.lat,
        dropoff.lng,
        vehicleType === "MOTORCYCLE" ? TAXI_RATES.MOTORCYCLE.speedKmh : TAXI_RATES.CAR.speedKmh,
      );

      let inserted: (typeof ordersAndRides.$inferSelect)[];
      try {
        inserted = await db
        .insert(ordersAndRides)
        .values({
          serviceType: "TAXI_RIDE",
          customerId: user.id,
          vehicleType,
          pickupLat: pickup.lat,
          pickupLng: pickup.lng,
          pickupLabel,
          dropoffLat: dropoff.lat,
          dropoffLng: dropoff.lng,
          dropoffLabel,
          distanceKm: 0,
          durationMin: 0,
          surgeMultiplier: 1,
          discountPi: 0,
          farePi: offeredFarePi,
          offeredFarePi,
          status: "SEARCHING",
          isVip: isVip(user),
        })
          .returning();
      } catch (error) {
        // The unique index rides_one_open_per_rider_idx is the real guard against a
        // double tap: both requests can pass the SELECT above, the database lets
        // exactly one INSERT through, and the loser gets the ride it already owns
        // instead of a second open ride.
        if ((error as { code?: string }).code === "23505") {
          const [existing] = await db
            .select()
            .from(ordersAndRides)
            .where(
              and(
                eq(ordersAndRides.customerId, user.id),
                eq(ordersAndRides.serviceType, "TAXI_RIDE"),
                inArray(ordersAndRides.status, [...OPEN_RIDE_STATUSES]),
              ),
            )
            .limit(1);
          if (existing) {
            return json(
              { error: "You already have a ride in progress", ride: rideView(existing) },
              409,
            );
          }
        }
        throw error;
      }

      const ride = inserted[0];
      if (!ride) throw new HttpError(500, "Could not create the ride");

      // Offer it to the nearest captain right away instead of waiting for a cron.
      const dispatched = await dispatchJob(ride.id);

      return json({ ride: rideView(dispatched ?? ride), offerBounds: offerBounds() }, 201);
    },
  ],
  [
    "GET",
    "/api/rides/:id",
    async (req, params) => {
      const user = await requireUser(req);
      let ride = await loadRide(params.id);
      if (ride.customerId !== user.id && ride.providerId !== user.id) {
        // Someone else's ride must look like it does not exist.
        throw new HttpError(404, "Ride not found");
      }

      // ride.js polls this endpoint every few seconds while the rider waits.
      // Offers expire after 15 seconds, so the poll is what moves a ride on to
      // the next captain; without this the ride would sit on a dead offer.
      const offerLapsed = !ride.offerExpiresAt || ride.offerExpiresAt.getTime() <= Date.now();
      if (ride.status === "SEARCHING" && !ride.providerId && offerLapsed) {
        ride = (await dispatchJob(ride.id)) ?? ride;
      }

      const captain = await captainOf(ride.providerId);
      // The money block is only worth a second query once there is something to
      // pay, so a waiting rider does not hit the payments table every 3 seconds.
      const settlement =
        ride.status === "COMPLETED" || ride.cancelledAt !== null || ride.agreedFarePi !== null
          ? await rideSettlement(ride)
          : null;
      return json({ ride: rideView(ride, captain), settlement });
    },
  ],
  [
    "POST",
    "/api/rides/:id/complete",
    async (req, params) => {
      // The rider can confirm the ride is over. The amount does not change: it was
      // agreed before the captain moved, and this only makes it payable.
      const user = await requireUser(req);
      const ride = await loadRideForUser(params.id, user.id);
      const completed = await completeRide(ride.id, user.id);
      return json({ ride: rideView(completed), settlement: await rideSettlement(completed) });
    },
  ],
  [
    "POST",
    "/api/rides/:id/cancel",
    async (req, params) => {
      const user = await requireUser(req);
      const cancelled = await cancelRideByRider(params.id, user.id);
      // A ride cancelled before the trip started is never charged. Anything that
      // was already paid shows up as refundDuePi, which is a recorded debt, not a
      // transfer: Pi has no refund endpoint.
      return json({ ride: rideView(cancelled), settlement: await rideSettlement(cancelled) });
    },
  ],
]);
