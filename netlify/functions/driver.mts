import type { Config } from "@netlify/functions";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { db } from "../../db/index.js";
import { captainStatus, ordersAndRides, vehicles } from "../../db/schema.js";
import { requireUser } from "../../server/auth.js";
import { BUSY_STATUSES, dispatchJob } from "../../server/dispatch.js";
import { HttpError, json, optionalString, readJson, requirePoint, requireString, router } from "../../server/http.js";
import {
  acceptRideFare,
  arriveRide,
  cancelRideByCaptain,
  completeRide,
  loadRideForUser,
  rideSettlement,
  startRide,
} from "../../server/ride-settlement.js";
import { isUuid, offerView, parseVehicleType, rideView } from "../../server/rides.js";

// Captain side of the taxi app, matching driver.html:
//   GET/PUT /api/driver/profile, PUT /api/driver/location, PUT /api/driver/status
// plus the offer inbox and the trip itself:
//   GET  /api/driver/offers, POST /api/driver/offers/:id/accept|decline
//   GET  /api/driver/rides/:id
//   POST /api/driver/rides/:id/arrive|start|complete|cancel
//
// The captain accepts a fare, not just a ride: the offer card shows the amount the
// rider offered and the accept call has to repeat that same number.
export const config: Config = { path: "/api/driver/*" };

const CATEGORY = "TAXI" as const;

async function loadVehicle(driverId: string) {
  const [vehicle] = await db
    .select()
    .from(vehicles)
    .where(and(eq(vehicles.driverId, driverId), eq(vehicles.category, CATEGORY)))
    .limit(1);
  return vehicle ?? null;
}

async function loadStatus(userId: string) {
  const [status] = await db.select().from(captainStatus).where(eq(captainStatus.userId, userId)).limit(1);
  return status ?? null;
}

const statusView = (status: Awaited<ReturnType<typeof loadStatus>>) => ({
  isOnline: Boolean(status?.isOnline),
  category: status?.category ?? CATEGORY,
  lastSeenAt: status?.lastSeenAt ?? null,
});

export default router([
  [
    "GET",
    "/api/driver/profile",
    async (req) => {
      const user = await requireUser(req, "TAXI_CAPTAIN");
      return json({ vehicle: await loadVehicle(user.id), status: statusView(await loadStatus(user.id)) });
    },
  ],
  [
    "PUT",
    "/api/driver/profile",
    async (req) => {
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const body = await readJson(req);
      const transportType = parseVehicleType(body.transportType);
      const modelInfo = requireString(body.modelInfo, "modelInfo", 100).trim();
      const color = optionalString(body.color, 40)?.trim();
      const plateNumber = optionalString(body.plateNumber, 50)?.trim();
      const licenseNumber = optionalString(body.licenseNumber, 80)?.trim();

      // One taxi vehicle per captain. documentsVerified is deliberately left
      // alone: this endpoint never marks papers as checked.
      const [vehicle] = await db
        .insert(vehicles)
        .values({ driverId: user.id, category: CATEGORY, transportType, modelInfo, color, plateNumber, licenseNumber })
        .onConflictDoUpdate({
          target: [vehicles.driverId, vehicles.category],
          set: { transportType, modelInfo, color, plateNumber, licenseNumber, updatedAt: new Date() },
        })
        .returning();

      return json({ vehicle, status: statusView(await loadStatus(user.id)) });
    },
  ],
  [
    "PUT",
    "/api/driver/location",
    async (req) => {
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const body = await readJson(req);
      const point = requirePoint(body.location, "location");
      const wantsOnline = body.isOnline === undefined ? true : Boolean(body.isOnline);

      // Dispatch only looks at captains that have a taxi vehicle, so going
      // online without one would just be invisible. Say it instead.
      if (!(await loadVehicle(user.id))) {
        throw new HttpError(409, "Add your car details before going online");
      }

      const now = new Date();
      const [status] = await db
        .insert(captainStatus)
        .values({ userId: user.id, category: CATEGORY, isOnline: wantsOnline, lat: point.lat, lng: point.lng, lastSeenAt: now })
        .onConflictDoUpdate({
          target: captainStatus.userId,
          set: { category: CATEGORY, isOnline: wantsOnline, lat: point.lat, lng: point.lng, lastSeenAt: now },
        })
        .returning();

      return json({ status: statusView(status) });
    },
  ],
  [
    "PUT",
    "/api/driver/status",
    async (req) => {
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const body = await readJson(req);
      const wantsOnline = Boolean(body.isOnline);

      const [status] = await db
        .update(captainStatus)
        .set({ isOnline: wantsOnline })
        .where(and(eq(captainStatus.userId, user.id), eq(captainStatus.category, CATEGORY)))
        .returning();

      if (!status) throw new HttpError(404, "Go online first");
      return json({ status: statusView(status) });
    },
  ],
  [
    "GET",
    "/api/driver/offers",
    async (req) => {
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const now = new Date();
      const offers = await db
        .select()
        .from(ordersAndRides)
        .where(
          and(
            eq(ordersAndRides.offeredTo, user.id),
            eq(ordersAndRides.serviceType, "TAXI_RIDE"),
            isNull(ordersAndRides.providerId),
            inArray(ordersAndRides.status, ["SEARCHING"]),
            gt(ordersAndRides.offerExpiresAt, now),
          ),
        )
        .limit(5);

      return json({ offers: offers.map((ride) => offerView(ride, now)), serverTime: now.toISOString() });
    },
  ],
  [
    "POST",
    "/api/driver/offers/:id/accept",
    async (req, params) => {
      const user = await requireUser(req, "TAXI_CAPTAIN");
      if (!isUuid(params.id)) throw new HttpError(404, "Offer not found");
      const body = await readJson(req);

      // A captain drives one taxi at a time.
      const [busy] = await db
        .select({ id: ordersAndRides.id })
        .from(ordersAndRides)
        .where(
          and(
            eq(ordersAndRides.providerId, user.id),
            inArray(ordersAndRides.status, [...BUSY_STATUSES]),
          ),
        )
        .limit(1);
      if (busy) throw new HttpError(409, "Finish your current ride first");

      // The body carries the amount the captain saw on the card. acceptRideFare
      // refuses if it does not match the rider's offer, so nobody ends up driving
      // for a number he never agreed to.
      const ride = await acceptRideFare({
        rideId: params.id,
        captainId: user.id,
        acceptedFarePi: body.acceptedFarePi,
      });
      return json({ ride: rideView(ride), agreedFarePi: ride.agreedFarePi });
    },
  ],
  [
    "POST",
    "/api/driver/offers/:id/decline",
    async (req, params) => {
      const user = await requireUser(req, "TAXI_CAPTAIN");
      if (!isUuid(params.id)) throw new HttpError(404, "Offer not found");

      const [offer] = await db
        .select()
        .from(ordersAndRides)
        .where(and(eq(ordersAndRides.id, params.id), eq(ordersAndRides.offeredTo, user.id)))
        .limit(1);
      if (!offer) throw new HttpError(404, "Offer not found");

      const declined = Array.isArray(offer.declinedCaptainIds) ? offer.declinedCaptainIds : [];
      const [updated] = await db
        .update(ordersAndRides)
        .set({
          declinedCaptainIds: declined.includes(user.id) ? declined : [...declined, user.id],
          offeredTo: null,
          offerExpiresAt: null,
        })
        .where(and(eq(ordersAndRides.id, offer.id), eq(ordersAndRides.offeredTo, user.id)))
        .returning();

      if (!updated) throw new HttpError(409, "This offer is no longer available");

      // Hand it to the next nearest captain immediately.
      await dispatchJob(updated.id);
      return json({ ok: true });
    },
  ],
  [
    "GET",
    "/api/driver/rides/:id",
    async (req, params) => {
      // What the captain's screen polls while he drives: the trip state plus what
      // the rider still owes on it.
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const ride = await loadRideForUser(params.id, user.id);
      return json({ ride: rideView(ride), settlement: await rideSettlement(ride) });
    },
  ],
  [
    "POST",
    "/api/driver/rides/:id/arrive",
    async (req, params) => {
      // Captain is at the pickup point. No money moves and the fare is untouched.
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const ride = await arriveRide(params.id, user.id);
      return json({ ride: rideView(ride) });
    },
  ],
  [
    "POST",
    "/api/driver/rides/:id/start",
    async (req, params) => {
      // Passenger is in the car. The agreed fare is already locked at this point.
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const ride = await startRide(params.id, user.id);
      return json({ ride: rideView(ride) });
    },
  ],
  [
    "POST",
    "/api/driver/rides/:id/complete",
    async (req, params) => {
      // Destination reached: this is the event that makes the agreed fare payable.
      // The amount is not recalculated here, and the payment itself is opened by
      // the rider's app afterwards (/api/payments/intent), never by this call.
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const ride = await completeRide(params.id, user.id);
      return json({ ride: rideView(ride), settlement: await rideSettlement(ride) });
    },
  ],
  [
    "POST",
    "/api/driver/rides/:id/cancel",
    async (req, params) => {
      // Before the trip starts only: the ride goes back to SEARCHING for another
      // captain and carries no fare, because the agreed amount belonged to the
      // captain who walked away.
      const user = await requireUser(req, "TAXI_CAPTAIN");
      const ride = await cancelRideByCaptain(params.id, user.id);
      const redispatched = ride.status === "SEARCHING" ? (await dispatchJob(ride.id)) ?? ride : ride;
      return json({ ride: rideView(redispatched), settlement: await rideSettlement(redispatched) });
    },
  ],
]);
