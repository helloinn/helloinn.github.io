import { and, eq, gt, gte, isNotNull, lte } from "drizzle-orm";
import type { Config } from "@netlify/functions";
import { db } from "../../db/index.js";
import { captainStatus, vehicles } from "../../db/schema.js";
import { requireUser } from "../../server/auth.js";
import { boundingBox, haversineKm } from "../../server/geo.js";
import { json, requireNumber, router } from "../../server/http.js";

// Live taxi positions for the customer map.
//
// Only captains that are currently online AND whose position was refreshed in
// the last few minutes are returned. Positions are rounded to ~110 m so the
// map shows "a taxi is around here" instead of a driver's exact address, and
// plate numbers and driver identities never leave the server.

const STALE_AFTER_MS = 10 * 60 * 1000;
const MAX_RESULTS = 50;
const COORD_PRECISION = 3;

const round = (value: number) => Math.round(value * 10 ** COORD_PRECISION) / 10 ** COORD_PRECISION;

const handler = router([
  ["GET", "/api/captains/nearby", async (req) => {
    await requireUser(req);
    const url = new URL(req.url);
    const lat = requireNumber(url.searchParams.get("lat"), "lat", -90, 90);
    const lng = requireNumber(url.searchParams.get("lng"), "lng", -180, 180);
    const radiusKm = Math.min(requireNumber(url.searchParams.get("radiusKm") ?? 5, "radiusKm", 0.1, 20), 20);
    const box = boundingBox(lat, lng, radiusKm);
    const freshSince = new Date(Date.now() - STALE_AFTER_MS);

    const rows = await db
      .select({
        id: captainStatus.userId,
        lat: captainStatus.lat,
        lng: captainStatus.lng,
        transportType: vehicles.transportType,
        modelInfo: vehicles.modelInfo,
        color: vehicles.color,
      })
      .from(captainStatus)
      .leftJoin(
        vehicles,
        and(eq(vehicles.driverId, captainStatus.userId), eq(vehicles.category, "TAXI")),
      )
      .where(
        and(
          eq(captainStatus.category, "TAXI"),
          eq(captainStatus.isOnline, true),
          isNotNull(captainStatus.lat),
          isNotNull(captainStatus.lng),
          gte(captainStatus.lat, box.minLat),
          lte(captainStatus.lat, box.maxLat),
          gte(captainStatus.lng, box.minLng),
          lte(captainStatus.lng, box.maxLng),
          gt(captainStatus.lastSeenAt, freshSince),
        ),
      )
      .limit(MAX_RESULTS);

    const captains = rows
      .filter((row) => typeof row.lat === "number" && typeof row.lng === "number")
      .map((row) => ({
        id: row.id,
        lat: round(row.lat as number),
        lng: round(row.lng as number),
        transportType: row.transportType ?? "CAR",
        modelInfo: row.modelInfo ?? null,
        color: row.color ?? null,
        distanceKm: Math.round(haversineKm(lat, lng, row.lat as number, row.lng as number) * 10) / 10,
      }))
      .filter((captain) => captain.distanceKm <= radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm);

    return json({ captains, radiusKm });
  }],
]);

export default async (req: Request) => {
  const response = await handler(req);
  response.headers.set("Cache-Control", "no-store");
  return response;
};

export const config: Config = { path: "/api/captains/*" };
