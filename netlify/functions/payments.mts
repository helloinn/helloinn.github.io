import type { Config } from "@netlify/functions";
import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { db } from "../../db/index.js";
import { ordersAndRides, payments } from "../../db/schema.js";
import { requireUser } from "../../server/auth.js";
import { isRideCancelled, paymentTiming, ridePayableAmount, toPiUnits } from "../../server/fare.js";
import { HttpError, json, readJson, requireString, router } from "../../server/http.js";
import {
  assertPaymentMatchesOrder,
  assertTransactionVerified,
  expectedNetwork,
  payableAmount,
  rideMemo,
} from "../../server/payments.js";
import { paidPiForRide } from "../../server/ride-settlement.js";
import { approvePayment, cancelPayment, completePayment, getPayment } from "../../server/pi.js";

// Money for a taxi ride, in the order the Pi SDK forces:
//   intent -> createPayment -> approve -> complete.
//
// The business rule this file enforces: nothing is charged before the passenger
// arrives. The ride must be COMPLETED, and the amount is the fare the rider and
// captain agreed on, read from the ride row. The browser sends a purpose and a
// ride id, never an amount.
const paymentView = (row: typeof payments.$inferSelect) => ({
  id: row.id,
  purpose: row.purpose,
  referenceId: row.referenceId,
  amountPi: row.amountPi,
  memo: row.memo,
  status: row.status,
  piPaymentId: row.piPaymentId,
  txid: row.txid,
  basis: row.basis ?? null,
  createdAt: row.createdAt,
});

async function findOwnPayment(userId: string, id: string) {
  const [row] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
  if (!row || row.userId !== userId) throw new HttpError(404, "Payment not found");
  return row;
}

/**
 * Exact Pi equality: both amounts are read at the 1/10000 scale and compared as
 * integers, so a `numeric` string from the database ("1.2000") equals 1.2 and a
 * one-unit difference (1.2001 vs 1.2) is never rounded away.
 */
function samePi(a: unknown, b: unknown): boolean {
  const au = toPiUnits(a);
  const bu = toPiUnits(b);
  return au !== null && bu !== null && au === bu;
}

/**
 * Re-checks the ride right before Pi is told to approve or to complete a payment.
 * Without this a ride cancelled while the Pi sheet was open could still be paid.
 */
async function assertRideStillPayable(rideId: string, expectedAmountPi: number) {
  const [ride] = await db.select().from(ordersAndRides).where(eq(ordersAndRides.id, rideId)).limit(1);
  if (!ride) throw new HttpError(404, "Ride not found");
  if (isRideCancelled(ride)) throw new HttpError(409, "This ride was cancelled and is never charged");

  const paid = await paidPiForRide(ride.id);
  const payable = ridePayableAmount(ride, { paidPi: paid });
  // The amount on the payment row has to still be the amount this ride owes. If
  // anything changed, the old intent is dead and the app has to start over.
  if (!samePi(payable.amountPi, expectedAmountPi)) {
    throw new HttpError(409, "The amount on this payment no longer matches the ride");
  }
  return ride;
}

export default router([
  // Lets the page hide the "pay with Pi" button instead of failing at the end of a booking.
  [
    "GET",
    "/api/payments/config",
    async () => {
      let network: string | null = null;
      try {
        network = expectedNetwork();
      } catch {
        network = null;
      }
      return json({
        enabled: !!network && !!process.env.PI_API_KEY,
        network,
        testnet: network === "Pi Testnet",
        paymentTiming: paymentTiming(),
      });
    },
  ],

  // Step 1. After the ride is over the app asks for an intent. The amount comes
  // from the agreed fare on the ride row, not from the request body.
  [
    "POST",
    "/api/payments/intent",
    async (req) => {
      const user = await requireUser(req);
      const body = await readJson(req);
      const purpose = requireString(body.purpose, "purpose", 30);
      const referenceId = requireString(body.referenceId, "referenceId", 64);

      if (purpose !== "RIDE") throw new HttpError(400, "Only RIDE payments are enabled on this build");

      const [ride] = await db.select().from(ordersAndRides).where(eq(ordersAndRides.id, referenceId)).limit(1);
      if (!ride) throw new HttpError(404, "Ride not found");
      // Only the rider who booked it pays for it.
      if (ride.customerId !== user.id) throw new HttpError(403, "This ride belongs to another rider");
      if (ride.serviceType !== "TAXI_RIDE") throw new HttpError(400, "This ride is not a taxi ride");

      const paid = await paidPiForRide(ride.id);
      // The gate: refuses anything not finished (or cancelled, or unpaid-fare-less).
      const payable = ridePayableAmount(ride, { paidPi: paid });

      // Idempotent: reopening the page returns the same pending payment, as long
      // as it is for the same amount. An intent for a different amount is retired.
      const [existing] = await db
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.referenceId, referenceId),
            eq(payments.purpose, "RIDE"),
            inArray(payments.status, ["CREATED", "APPROVED"]),
          ),
        )
        .orderBy(desc(payments.createdAt))
        .limit(1);
      if (existing) {
        if (samePi(existing.amountPi, payable.amountPi)) {
          return json({
            payment: paymentView(existing),
            amount: payableAmount(existing.amountPi),
            memo: existing.memo,
            metadata: { dbPaymentId: existing.id },
            settlement: payable,
          });
        }
        await db
          .update(payments)
          .set({ status: "CANCELLED", updatedAt: new Date() })
          .where(and(eq(payments.id, existing.id), ne(payments.status, "COMPLETED")));
      }

      let row: typeof payments.$inferSelect;
      try {
        [row] = await db
          .insert(payments)
          .values({
            userId: user.id,
            purpose: "RIDE",
            referenceId: ride.id,
            amountPi: payable.amountPi,
            memo: rideMemo(ride.id),
            status: "CREATED",
            // Records what the number is: the fare both sides agreed to, plus any tip.
            basis: "AGREED_FARE",
          })
          .returning();
      } catch (err) {
        // Two taps, one payment. The unique index is the real lock; a duplicate
        // insert loses the race and gets the row that won instead of a 500.
        if ((err as { code?: string }).code !== "23505") throw err;
        const [winner] = await db
          .select()
          .from(payments)
          .where(
            and(
              eq(payments.referenceId, referenceId),
              eq(payments.purpose, "RIDE"),
              inArray(payments.status, ["CREATED", "APPROVED"]),
            ),
          )
          .orderBy(desc(payments.createdAt))
          .limit(1);
        if (!winner) throw err;
        return json({
          payment: paymentView(winner),
          amount: payableAmount(winner.amountPi),
          memo: winner.memo,
          metadata: { dbPaymentId: winner.id },
          settlement: payable,
        });
      }

      return json({
        payment: paymentView(row),
        amount: payableAmount(row.amountPi),
        memo: row.memo,
        metadata: { dbPaymentId: row.id },
        settlement: payable,
      });
    },
  ],

  // Step 2. Pi Browser calls onReadyForServerApproval; the server checks the payment before approving it.
  [
    "POST",
    "/api/payments/approve",
    async (req) => {
      const user = await requireUser(req);
      const body = await readJson(req);
      const paymentId = requireString(body.paymentId, "paymentId", 255);

      const remote = await getPayment(paymentId);
      const dbPaymentId = typeof remote.metadata?.dbPaymentId === "string" ? remote.metadata.dbPaymentId : null;
      if (!dbPaymentId) throw new HttpError(409, "This payment was not created by Taxipic");

      const row = await findOwnPayment(user.id, dbPaymentId);
      // A duplicate callback is normal: the sheet can fire twice. Answer with the
      // state that is already stored instead of doing the work again.
      if (row.status === "COMPLETED") return json({ status: "COMPLETED", payment: paymentView(row) });
      if (row.status === "CANCELLED") throw new HttpError(409, "This payment was cancelled");

      assertPaymentMatchesOrder(remote, { amountPi: row.amountPi, piUid: user.piUid });
      if (row.purpose === "RIDE" && row.referenceId) {
        await assertRideStillPayable(row.referenceId, row.amountPi);
      }

      // A payment id can only be attached to one order record.
      if (row.piPaymentId && row.piPaymentId !== paymentId) {
        throw new HttpError(409, "This order is already tied to a different Pi payment");
      }

      if (!remote.status.developer_approved) await approvePayment(paymentId);

      const [updated] = await db
        .update(payments)
        .set({ status: "APPROVED", piPaymentId: paymentId, updatedAt: new Date() })
        .where(and(eq(payments.id, row.id), inArray(payments.status, ["CREATED", "APPROVED"])))
        .returning();

      return json({ status: (updated ?? row).status, payment: paymentView(updated ?? row) });
    },
  ],

  // Step 3. Pi Browser calls onReadyForServerCompletion with the blockchain txid.
  [
    "POST",
    "/api/payments/complete",
    async (req) => {
      const user = await requireUser(req);
      const body = await readJson(req);
      const paymentId = requireString(body.paymentId, "paymentId", 255);
      const txid = requireString(body.txid, "txid", 255);

      const remote = await getPayment(paymentId);
      const dbPaymentId = typeof remote.metadata?.dbPaymentId === "string" ? remote.metadata.dbPaymentId : null;
      if (!dbPaymentId) throw new HttpError(409, "This payment was not created by Taxipic");

      const row = await findOwnPayment(user.id, dbPaymentId);
      if (row.status === "COMPLETED") return json({ status: "COMPLETED", payment: paymentView(row) });

      assertPaymentMatchesOrder(remote, { amountPi: row.amountPi, piUid: user.piUid });
      assertTransactionVerified(remote, txid);
      // By the time this callback fires the rider has already signed and submitted
      // the blockchain transaction, so a hard refusal here would leave the payment
      // stuck as "incomplete" in Pi and block every later payment from this rider.
      // So the ride gate records instead of refusing: if the ride stopped being
      // payable between approve and complete (only reachable with AT_ACCEPTANCE),
      // the charge is stored and the settlement reports REFUND_DUE.
      let refundDue = false;
      if (row.purpose === "RIDE" && row.referenceId) {
        try {
          await assertRideStillPayable(row.referenceId, row.amountPi);
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          refundDue = true;
          console.error("Ride stopped being payable at completion", row.referenceId, error.message);
        }
      }

      if (!remote.status.developer_completed) await completePayment(paymentId, txid);

      // Guard against a double submit: only the first completion flips the row,
      // so a repeated callback returns the same record instead of paying twice.
      const [updated] = await db
        .update(payments)
        .set({ status: "COMPLETED", piPaymentId: paymentId, txid, updatedAt: new Date() })
        .where(and(eq(payments.id, row.id), ne(payments.status, "COMPLETED")))
        .returning();

      if (updated?.purpose === "RIDE" && updated.referenceId) {
        // Records the payment on the ride. The ride is already COMPLETED by now;
        // captain earnings and payouts stay an owner decision.
        await db
          .update(ordersAndRides)
          .set({ paymentIdentifier: paymentId })
          .where(
            and(
              eq(ordersAndRides.id, updated.referenceId),
              isNull(ordersAndRides.paymentIdentifier),
            ),
          );
      }

      return json({ status: "COMPLETED", payment: paymentView(updated ?? row), refundDue });
    },
  ],

  [
    "GET",
    "/api/payments/:id",
    async (req, params) => {
      const user = await requireUser(req);
      const row = await findOwnPayment(user.id, params.id);
      return json({ payment: paymentView(row) });
    },
  ],

  // Only used when the rider backs out of the Pi payment sheet after approving it.
  [
    "POST",
    "/api/payments/cancel",
    async (req) => {
      const user = await requireUser(req);
      const body = await readJson(req);
      const paymentId = requireString(body.paymentId, "paymentId", 255);

      const [row] = await db.select().from(payments).where(eq(payments.piPaymentId, paymentId)).limit(1);
      if (!row || row.userId !== user.id) throw new HttpError(404, "Payment not found");
      if (row.status === "COMPLETED") throw new HttpError(409, "A completed payment cannot be cancelled");

      const remote = await getPayment(paymentId);
      if (!remote.status.cancelled && !remote.status.user_cancelled) {
        try {
          await cancelPayment(paymentId);
        } catch (error) {
          // Pi refuses to cancel once the transaction exists; keep the local record honest.
          console.error("Pi cancel failed", paymentId, error);
        }
      }

      const [updated] = await db
        .update(payments)
        .set({ status: "CANCELLED", updatedAt: new Date() })
        .where(and(eq(payments.id, row.id), ne(payments.status, "COMPLETED")))
        .returning();

      return json({ status: updated?.status ?? row.status, payment: paymentView(updated ?? row) });
    },
  ],
]);

export const config: Config = { path: "/api/payments" };
