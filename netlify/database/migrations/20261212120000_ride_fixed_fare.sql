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

-- 0. One decimal type for every Pi amount.
--
-- The fare columns used to be double precision while these two were created numeric,
-- and a numeric arrives in the Node client as the string '1.2000'. That mix is how a
-- paid ride ends up looking unpaid: the amount is there, but the code reads a string
-- where it expects a number. Everything money-shaped becomes numeric(12, 4) - four
-- decimals, the scale the API and the keypad use - and the app reads it as a number.
--
-- amount_pi keeps Pi's full precision numeric(20, 7) because it records what the
-- blockchain actually moved; narrowing it would rewrite payment history.
--
-- The ALTER is a no-op when the column already has the target type, so re-running the
-- migration is safe. Values are cast through numeric, not through float.
ALTER TABLE orders_and_rides
  ALTER COLUMN offered_fare_pi TYPE numeric(12, 4) USING round(offered_fare_pi::numeric, 4),
  ALTER COLUMN agreed_fare_pi TYPE numeric(12, 4) USING round(agreed_fare_pi::numeric, 4),
  ALTER COLUMN fare_pi TYPE numeric(12, 4) USING round(fare_pi::numeric, 4),
  ALTER COLUMN tip_pi TYPE numeric(12, 4) USING round(tip_pi::numeric, 4);

ALTER TABLE payments
  ALTER COLUMN amount_pi TYPE numeric(20, 7) USING round(amount_pi::numeric, 7);

-- Rides created before this change were priced by the engine: their agreed fare is
-- whatever fare_pi already holds, and the rider's offer is that same number. Only fill
-- rows that have nothing yet and never invent a fare for a ride that has none.
UPDATE orders_and_rides
   SET agreed_fare_pi = fare_pi,
       agreed_at = COALESCE(agreed_at, accepted_at)
 WHERE agreed_fare_pi IS NULL
   AND fare_pi IS NOT NULL
   AND fare_pi > 0
   AND status <> 'SEARCHING';

UPDATE orders_and_rides
   SET offered_fare_pi = fare_pi
 WHERE offered_fare_pi IS NULL
   AND fare_pi IS NOT NULL
   AND fare_pi > 0;

-- A completed payment on a ride predates the basis column: mark it as the agreed fare.
UPDATE payments
   SET basis = 'AGREED_FARE'
 WHERE basis IS NULL
   AND purpose = 'RIDE';

-- 0b. The rules the app enforces, written down in the database as well.
--
-- NOT VALID means "enforce this on every new row, but do not fail the migration on
-- rows that were written before the rule existed". Run
--   ALTER TABLE ... VALIDATE CONSTRAINT ...
-- by hand once the old rows have been reviewed.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_and_rides_offered_fare_range_chk') THEN
    ALTER TABLE orders_and_rides
      ADD CONSTRAINT orders_and_rides_offered_fare_range_chk
      CHECK (offered_fare_pi IS NULL OR (offered_fare_pi >= 0.01 AND offered_fare_pi <= 100)) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_and_rides_agreed_fare_range_chk') THEN
    ALTER TABLE orders_and_rides
      ADD CONSTRAINT orders_and_rides_agreed_fare_range_chk
      CHECK (agreed_fare_pi IS NULL OR (agreed_fare_pi >= 0.01 AND agreed_fare_pi <= 100)) NOT VALID;
  END IF;

  -- The captain accepts the rider's number, not a number of his own.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_and_rides_agreed_matches_offer_chk') THEN
    ALTER TABLE orders_and_rides
      ADD CONSTRAINT orders_and_rides_agreed_matches_offer_chk
      CHECK (agreed_fare_pi IS NULL OR offered_fare_pi IS NULL OR agreed_fare_pi = offered_fare_pi) NOT VALID;
  END IF;

  -- An agreed fare always says when it was agreed.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_and_rides_agreed_at_chk') THEN
    ALTER TABLE orders_and_rides
      ADD CONSTRAINT orders_and_rides_agreed_at_chk
      CHECK (agreed_fare_pi IS NULL OR agreed_at IS NOT NULL) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_basis_known_chk') THEN
    ALTER TABLE payments
      ADD CONSTRAINT payments_basis_known_chk
      CHECK (basis IS NULL OR basis = 'AGREED_FARE') NOT VALID;
  END IF;

  -- A ride payment always records what its number means.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_ride_basis_chk') THEN
    ALTER TABLE payments
      ADD CONSTRAINT payments_ride_basis_chk
      CHECK (purpose <> 'RIDE' OR basis = 'AGREED_FARE') NOT VALID;
  END IF;
END $$;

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
--   ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_ride_basis_chk;
--   ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_basis_known_chk;
--   ALTER TABLE orders_and_rides DROP CONSTRAINT IF EXISTS orders_and_rides_agreed_at_chk;
--   ALTER TABLE orders_and_rides DROP CONSTRAINT IF EXISTS orders_and_rides_agreed_matches_offer_chk;
--   ALTER TABLE orders_and_rides DROP CONSTRAINT IF EXISTS orders_and_rides_agreed_fare_range_chk;
--   ALTER TABLE orders_and_rides DROP CONSTRAINT IF EXISTS orders_and_rides_offered_fare_range_chk;
--   DROP INDEX IF EXISTS rides_one_open_per_rider_idx;
--   DROP INDEX IF EXISTS orders_and_rides_offered_fare_idx;
--   DROP INDEX IF EXISTS payments_one_completed_per_reference_idx;
--   DROP INDEX IF EXISTS payments_one_open_per_reference_idx;
--   ALTER TABLE payments ALTER COLUMN amount_pi TYPE double precision USING amount_pi::double precision;
--   ALTER TABLE orders_and_rides
--     ALTER COLUMN fare_pi TYPE double precision USING fare_pi::double precision,
--     ALTER COLUMN tip_pi TYPE double precision USING tip_pi::double precision;
--   ALTER TABLE payments DROP COLUMN IF EXISTS basis;
--   ALTER TABLE orders_and_rides
--     DROP COLUMN IF EXISTS cancellation_reason,
--     DROP COLUMN IF EXISTS cancelled_at,
--     DROP COLUMN IF EXISTS agreed_at,
--     DROP COLUMN IF EXISTS agreed_fare_pi,
--     DROP COLUMN IF EXISTS offered_fare_pi;
