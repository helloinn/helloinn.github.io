-- Fixed fare for taxi rides: the rider names the amount, the captain accepts it,
-- and the money moves only after the ride is COMPLETED.
--
-- Every step is idempotent and guarded, because this runs against a database that
-- already holds live rows:
--   * new columns are nullable or have a default, so old rows stay valid;
--   * backfills only touch rows whose agreed fare is still null;
--   * duplicate open payments are retired before a unique index is attempted;
--   * an index is skipped with a warning instead of aborting the whole migration
--     when the existing data cannot satisfy it (a duplicate COMPLETED payment is
--     financial history, so it is reported, never rewritten).

ALTER TABLE orders_and_rides ADD COLUMN IF NOT EXISTS offered_fare_pi numeric(12, 4);
ALTER TABLE orders_and_rides ADD COLUMN IF NOT EXISTS agreed_fare_pi numeric(12, 4);
ALTER TABLE orders_and_rides ADD COLUMN IF NOT EXISTS agreed_at timestamp with time zone;
ALTER TABLE orders_and_rides ADD COLUMN IF NOT EXISTS cancelled_at timestamp with time zone;
ALTER TABLE orders_and_rides ADD COLUMN IF NOT EXISTS cancellation_reason text;

ALTER TABLE payments ADD COLUMN IF NOT EXISTS basis text;

-- Rides created before this change were priced by the engine: their agreed fare is
-- whatever fare_pi already holds. Only fill rows that have no agreed fare yet and
-- never invent one for a ride that has no fare at all.
UPDATE orders_and_rides
   SET agreed_fare_pi = fare_pi,
       agreed_at = COALESCE(agreed_at, accepted_at)
 WHERE agreed_fare_pi IS NULL
   AND fare_pi IS NOT NULL
   AND status <> 'SEARCHING';

-- A completed payment on a ride predates the basis column: mark it as the agreed fare.
UPDATE payments
   SET basis = 'AGREED_FARE'
 WHERE basis IS NULL
   AND purpose = 'RIDE';

-- 1. Retire duplicate OPEN payments for the same reference. Without this the unique
--    index below fails on any database that already has two intents for one ride.
DO $$
DECLARE
  retired integer;
BEGIN
  WITH ranked AS (
    SELECT id,
           row_number() OVER (PARTITION BY reference_id, purpose ORDER BY created_at DESC, id DESC) AS rn
      FROM payments
     WHERE reference_id IS NOT NULL
       AND status IN ('CREATED', 'APPROVED')
  )
  UPDATE payments p
     SET status = 'CANCELLED',
         updated_at = now()
    FROM ranked r
   WHERE p.id = r.id
     AND r.rn > 1;

  GET DIAGNOSTICS retired = ROW_COUNT;
  IF retired > 0 THEN
    RAISE NOTICE 'payments: retired % duplicate open payment(s) before adding the unique index', retired;
  END IF;
END $$;

-- 2. One open payment per reference, enforced by the database.
DO $$
DECLARE
  conflicts integer;
BEGIN
  SELECT count(*) INTO conflicts
    FROM (
      SELECT reference_id, purpose
        FROM payments
       WHERE reference_id IS NOT NULL
         AND status IN ('CREATED', 'APPROVED')
       GROUP BY reference_id, purpose
      HAVING count(*) > 1
    ) d;

  IF conflicts > 0 THEN
    RAISE WARNING 'payments: % reference(s) still have several open payments; open-payment unique index NOT created (fix data, then re-run)', conflicts;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS payments_one_open_per_reference_idx
      ON payments (reference_id, purpose)
      WHERE reference_id IS NOT NULL AND status IN ('CREATED', 'APPROVED');
  END IF;
END $$;

-- 3. Duplicate COMPLETED payments are money that already moved. Report them and skip
--    the index rather than deleting a rider's payment history.
DO $$
DECLARE
  conflicts integer;
BEGIN
  SELECT count(*) INTO conflicts
    FROM (
      SELECT reference_id, purpose
        FROM payments
       WHERE reference_id IS NOT NULL
         AND status = 'COMPLETED'
       GROUP BY reference_id, purpose
      HAVING count(*) > 1
    ) d;

  IF conflicts > 0 THEN
    RAISE WARNING 'payments: % reference(s) have duplicate COMPLETED payments; completed-payment unique index NOT created (manual refund review needed)', conflicts;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS payments_one_completed_per_reference_idx
      ON payments (reference_id, purpose)
      WHERE reference_id IS NOT NULL AND status = 'COMPLETED';
  END IF;
END $$;

-- 4. One open ride per rider. This is what makes "two taps, two rides" impossible at
--    the database level: the second insert loses the race and the API turns the
--    unique violation into a 409 that points at the ride already open.
DO $$
DECLARE
  conflicts integer;
BEGIN
  SELECT count(*) INTO conflicts
    FROM (
      SELECT customer_id
        FROM orders_and_rides
       WHERE service_type = 'TAXI_RIDE'
         AND status IN ('SEARCHING', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS')
       GROUP BY customer_id
      HAVING count(*) > 1
    ) d;

  IF conflicts > 0 THEN
    RAISE WARNING 'orders_and_rides: % rider(s) already hold more than one open taxi ride; one-open-ride index NOT created (cancel the extras, then re-run)', conflicts;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS rides_one_open_per_rider_idx
      ON orders_and_rides (customer_id)
      WHERE service_type = 'TAXI_RIDE'
        AND status IN ('SEARCHING', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS orders_and_rides_offered_fare_idx
  ON orders_and_rides (offered_fare_pi)
  WHERE offered_fare_pi IS NOT NULL;

-- Rollback notes (run by hand, in this order):
--   DROP INDEX IF EXISTS rides_one_open_per_rider_idx;
--   DROP INDEX IF EXISTS orders_and_rides_offered_fare_idx;
--   DROP INDEX IF EXISTS payments_one_completed_per_reference_idx;
--   DROP INDEX IF EXISTS payments_one_open_per_reference_idx;
--   ALTER TABLE payments DROP COLUMN IF EXISTS basis;
--   ALTER TABLE orders_and_rides
--     DROP COLUMN IF EXISTS cancellation_reason,
--     DROP COLUMN IF EXISTS cancelled_at,
--     DROP COLUMN IF EXISTS agreed_at,
--     DROP COLUMN IF EXISTS agreed_fare_pi,
--     DROP COLUMN IF EXISTS offered_fare_pi;
