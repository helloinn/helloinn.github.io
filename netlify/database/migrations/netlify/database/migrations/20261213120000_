-- One decimal type for every Pi amount (four decimals, the scale the API and the
-- keypad use). This is a NEW migration with a NEW timestamp, so it runs once on top
-- of an already-applied 20261212120000_ride_fixed_fare.
--
-- Why a new file and not an edit: Netlify records a checksum for every migration it
-- has applied. Editing an applied migration changes that checksum and every deploy
-- fails with "has been modified after being applied". A new timestamp is the only
-- thing that can be added safely.
--
-- Every statement here is idempotent: the ALTERs are no-ops when a column already has
-- the target type, and the UPDATE only touches rows that are still NULL.

-- 1. Money columns become numeric(12, 4).
--    They used to be double precision while other Pi amounts were numeric, and a
--    numeric comes back to the Node client as the string '1.2000'. That mix is how a
--    paid ride ends up looking unpaid. amount_pi keeps numeric(20, 7) because it
--    records what the blockchain actually moved.
ALTER TABLE orders_and_rides
  ALTER COLUMN offered_fare_pi TYPE numeric(12, 4) USING round(offered_fare_pi::numeric, 4),
  ALTER COLUMN agreed_fare_pi  TYPE numeric(12, 4) USING round(agreed_fare_pi::numeric, 4),
  ALTER COLUMN fare_pi         TYPE numeric(12, 4) USING round(fare_pi::numeric, 4),
  ALTER COLUMN tip_pi          TYPE numeric(12, 4) USING round(tip_pi::numeric, 4);

ALTER TABLE payments
  ALTER COLUMN amount_pi TYPE numeric(20, 7) USING round(amount_pi::numeric, 7);

-- 2. Rides that existed before the fixed fare: the rider's offer is the engine fare
--    that was already stored. Only fill rows that have nothing yet, and never invent
--    a fare for a ride that has none.
UPDATE orders_and_rides
   SET offered_fare_pi = fare_pi
 WHERE offered_fare_pi IS NULL
   AND fare_pi IS NOT NULL
   AND fare_pi > 0;

-- 3. OPTIONAL: write the app's fare rules into the database.
--    NOT VALID means "enforce on new rows only, do not fail on old rows". If you want
--    the smallest possible change, delete everything from here to the end of the file.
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
