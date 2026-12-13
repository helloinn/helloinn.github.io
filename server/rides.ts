import { HttpError } from "./http.js";

// Shared, database-free rules for the ride API. Keeping them here means the
// browser contract (ride.js, driver.html, map.js) can be checked by the test
// suite without a live database.

export const TAXI_VEHICLE_TYPES = ["CAR", "MOTORCYCLE"] as const;
export type TaxiVehicleType = (typeof TAXI_VEHICLE_TYPES)[number];

export function parseVehicleType(value: unknown): TaxiVehicleType {
  if (value === undefined || value === null || value === "") return "CAR";
  if (typeof value !== "string") throw new HttpError(400, "vehicleType must be CAR or MOTORCYCLE");
  const type = value.trim().toUpperCase();
  if (type !== "CAR" && type !== "MOTORCYCLE") throw new HttpError(400, "vehicleType must be CAR or MOTORCYCLE");
  return type;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Route ids come from the URL, so a malformed id must be a 404 and never a
// database error (Postgres rejects a non-uuid comparison with a 500).
export const isUuid = (value: string): boolean => UUID_PATTERN.test(value);

// The rider keeps one open ride at a time: a second request while one is open
// is refused with the ride the rider already has.
export const OPEN_RIDE_STATUSES = ["SEARCHING", "ACCEPTED", "ARRIVED", "IN_PROGRESS"] as const;

// A rider can cancel until the captain actually starts driving. After that the
// ride has to be ended by support, because the captain is already spending fuel.
export const CANCELABLE_RIDE_STATUSES = ["PENDING_PAYMENT", "SEARCHING", "ACCEPTED", "ARRIVED"] as const;

export const canRiderCancel = (status: string): boolean =>
  (CANCELABLE_RIDE_STATUSES as readonly string[]).includes(status);

// Sanity bounds on a single taxi request, in km of road distance.
export const MIN_RIDE_KM = 0.05;
export const MAX_RIDE_KM = 300;

export function assertRideDistance(distanceKm: number, minKm = MIN_RIDE_KM, maxKm = MAX_RIDE_KM): void {
  if (!Number.isFinite(distanceKm)) throw new HttpError(400, "Invalid pickup or destination");
  if (distanceKm < minKm) throw new HttpError(400, "Pickup and destination are too close to price");
  if (distanceKm > maxKm) throw new HttpError(400, "Pickup and destination are too far apart");
}

type RideLike = {
  id: string;
  status: string;
  serviceType: string;
  vehicleType: string | null;
  pickupLat: number;
  pickupLng: number;
  pickupLabel: string | null;
  dropoffLat: number;
  dropoffLng: number;
  dropoffLabel: string | null;
  distanceKm: number;
  durationMin: number;
  surgeMultiplier: number;
  farePi: number;
  tipPi: number;
  isVip: boolean;
  createdAt: Date;
  acceptedAt: Date | null;
  completedAt: Date | null;
  // Added with the fixed-fare model. Optional so older fixtures still type-check.
  offeredFarePi?: number | null;
  agreedFarePi?: number | null;
  agreedAt?: Date | null;
  cancelledAt?: Date | null;
};

type CaptainLike = {
  transportType: string;
  modelInfo: string | null;
  color: string | null;
  plateNumber: string | null;
};

// What ride.js polls for. Deliberately excludes customerId, providerId and the
// payment record: the browser only needs the ride and, once matched, the car.
//
// farePi is the server's reference price for the trip, shown as "suggested".
// offeredFarePi is what the rider typed, agreedFarePi is what the captain accepted,
// and that agreed number is the fare. Nothing here is recalculated on arrival.
export function rideView(ride: RideLike, captain: CaptainLike | null = null) {
  const offered = ride.offeredFarePi ?? null;
  const agreed = ride.agreedFarePi ?? null;
  return {
    id: ride.id,
    status: ride.status,
    serviceType: ride.serviceType,
    vehicleType: ride.vehicleType,
    pickup: { lat: ride.pickupLat, lng: ride.pickupLng, label: ride.pickupLabel ?? "" },
    dropoff: { lat: ride.dropoffLat, lng: ride.dropoffLng, label: ride.dropoffLabel ?? "" },
    distanceKm: ride.distanceKm,
    durationMin: ride.durationMin,
    surgeMultiplier: ride.surgeMultiplier,
    farePi: ride.farePi,
    referenceFarePi: ride.farePi,
    offeredFarePi: offered,
    agreedFarePi: agreed,
    agreedAt: ride.agreedAt ?? null,
    fareIsAgreed: agreed !== null && agreed > 0,
    tipPi: ride.tipPi,
    isVip: ride.isVip,
    captain: captain
      ? {
          transportType: captain.transportType,
          modelInfo: captain.modelInfo ?? "",
          color: captain.color ?? "",
          plateNumber: captain.plateNumber ?? "",
        }
      : null,
    createdAt: ride.createdAt,
    acceptedAt: ride.acceptedAt,
    completedAt: ride.completedAt,
  };
}

// What a captain sees while an offer is live. No rider labels and no rider
// identity before acceptance: the pin is enough to decide, and a driver should
// not collect home addresses for rides he never takes.
//
// offeredFarePi is the number the captain is agreeing to when he accepts.
export function offerView(ride: RideLike & { offerExpiresAt: Date | null }, now = new Date()) {
  return {
    id: ride.id,
    vehicleType: ride.vehicleType,
    pickup: { lat: ride.pickupLat, lng: ride.pickupLng },
    dropoff: { lat: ride.dropoffLat, lng: ride.dropoffLng },
    distanceKm: ride.distanceKm,
    durationMin: ride.durationMin,
    farePi: ride.farePi,
    offeredFarePi: ride.offeredFarePi ?? 0,
    expiresInSeconds: ride.offerExpiresAt
      ? Math.max(0, Math.round((ride.offerExpiresAt.getTime() - now.getTime()) / 1000))
      : 0,
  };
}

// Drivers are shown rounded to ~110 m. The rider only needs "a car is coming
// from that street", and exact live positions of a driver are personal data.
export const roundCoord = (value: number): number => Math.round(value * 1000) / 1000;
