import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

// The fare rules are loaded exactly as the functions load them, with the type
// syntax stripped, so this exercises the real server/fare.ts.
async function loadRules() {
    const dir = await mkdtemp(join(tmpdir(), 'taxipic-fare-'));
    for (const file of ['http', 'fare']) {
        const source = await readFile(new URL(`../server/${file}.ts`, import.meta.url), 'utf8');
        await writeFile(join(dir, `${file}.js`), stripTypeScriptTypes(source, { mode: 'transform' }));
    }
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    const rules = await import(pathToFileURL(join(dir, 'fare.js')).href);
    return { rules, dir };
}

// A ride row as the database would hold it after a normal trip.
function ride(overrides = {}) {
    return {
        serviceType: 'TAXI_RIDE',
        status: 'COMPLETED',
        offeredFarePi: 1.2,
        agreedFarePi: 1.2,
        agreedAt: new Date('2026-12-12T10:00:00Z'),
        tipPi: 0,
        cancelledAt: null,
        completedAt: new Date('2026-12-12T10:20:00Z'),
        ...overrides,
    };
}

test('the rider names the fare and the only limits are absolute', async () => {
    const { rules, dir } = await loadRules();
    try {
        const bounds = rules.offerBounds();
        assert.equal(bounds.minPi, 0.0001);
        assert.equal(bounds.maxPi, 100000);
        // Nothing about the trip can move these bounds.
        assert.equal(rules.offerBounds().minPi, rules.MIN_OFFER_PI);
        assert.equal(rules.offerBounds().maxPi, rules.MAX_OFFER_PI);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the fare module prices nothing: no time, no distance, no reference fare', async () => {
    const source = await readFile(new URL('../server/fare.ts', import.meta.url), 'utf8');
    // If any of these appear, something has started deriving the fare again.
    for (const forbidden of ['referencePi', 'perMin', 'perKm', 'durationMin', 'distanceKm', 'speedKmh']) {
        assert.equal(source.includes(forbidden), false, `fare.ts must not mention ${forbidden}`);
    }
    assert.ok(source.includes('export function offerBounds('));
});

test('a missing or silly offered fare is a 400, never a guess', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.equal(rules.parseOfferedFare('1.25'), 1.25);
        assert.equal(rules.parseOfferedFare(2), 2);
        assert.throws(() => rules.parseOfferedFare(undefined), /required/);
        assert.throws(() => rules.parseOfferedFare('abc'), /required/);
        assert.throws(() => rules.parseOfferedFare(0), /at least/);
        assert.equal(rules.parseOfferedFare(0.0001), 0.0001);
        assert.equal(rules.parseOfferedFare(500), 500);
        assert.throws(() => rules.parseOfferedFare(100000.0001), /cannot be more than/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the captain must accept the exact number the rider offered', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.equal(rules.assertCaptainAcceptsOffer(1.2, 1.2), 1.2);
        assert.equal(rules.assertCaptainAcceptsOffer(1.2, '1.2'), 1.2);
        assert.throws(() => rules.assertCaptainAcceptsOffer(1.2, 1.5), /does not match/);
        assert.throws(() => rules.assertCaptainAcceptsOffer(1.2, undefined), /required/);
        assert.throws(() => rules.assertCaptainAcceptsOffer(null, 1.2), /no fare attached/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a fare read back from the database as a numeric string is still a number', async () => {
    const { rules, dir } = await loadRules();
    try {
        // Postgres returns numeric(12,4) as text: "1.2000". Every money path has to
        // treat that as the same amount as 1.2, otherwise a finished paid ride looks
        // unpaid and the settlement endpoint refuses to charge it.
        const fromDb = ride({ offeredFarePi: '1.2000', agreedFarePi: '1.2000', tipPi: '0.0000' });
        assert.equal(rules.agreedFare(fromDb), 1.2);
        assert.equal(rules.ridePayableAmount(fromDb, {}).amountPi, 1.2);

        const view = rules.settlementView(fromDb, '0.0000', 'ON_COMPLETION');
        assert.equal(view.state, 'DUE');
        assert.equal(view.agreedPi, 1.2);
        assert.equal(view.balanceDuePi, 1.2);

        const paid = rules.settlementView(fromDb, '1.2000', 'ON_COMPLETION');
        assert.equal(paid.state, 'PAID');
        assert.equal(paid.balanceDuePi, 0);

        // A captain's device that echoes the stored string accepts it unchanged.
        assert.equal(rules.assertCaptainAcceptsOffer('1.2000', '1.2'), 1.2);
        assert.equal(rules.assertCaptainAcceptsOffer('1.2000', 1.2), 1.2);
        // ...and one unit more is still a different amount, not a rounding accident.
        assert.throws(() => rules.assertCaptainAcceptsOffer('1.2000', '1.2001'), /does not match/);
        assert.throws(() => rules.assertCaptainAcceptsOffer(1.2, '1.1999'), /does not match/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a fare with more than four decimals is refused, never silently rounded', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.throws(() => rules.parseOfferedFare('1.23456'), /at most 4 decimals/);
        assert.throws(() => rules.assertCaptainAcceptsOffer(1.2, '1.234567'), /at most 4 decimals/);
        // Four decimals is exactly the stored scale and is accepted as typed.
        assert.equal(rules.parseOfferedFare('1.2345'), 1.2345);
        assert.equal(rules.assertCaptainAcceptsOffer('1.2345', '1.2345'), 1.2345);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('amounts compare as exact 1/10000 units, not as floats', async () => {
    const { rules, dir } = await loadRules();
    try {
        // 0.1 + 0.2 !== 0.3 in floats; at the stored scale it is the same amount.
        assert.equal(rules.toPiUnits(0.1) + rules.toPiUnits(0.2), rules.toPiUnits(0.3));
        assert.equal(rules.fromPiUnits(rules.toPiUnits('2.5000')), 2.5);
        assert.equal(rules.toPiUnits('abc'), null);
        assert.equal(rules.toPiUnits(undefined), null);
        assert.equal(rules.assertCaptainAcceptsOffer(2.5, '2.50'), 2.5);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the schema and the migration agree on the fare columns', async () => {
    const schema = await readFile(new URL('../db/schema.ts', import.meta.url), 'utf8');
    // The fare columns are created in one migration and re-typed as numeric in a
    // later one, so both are read: checking only the first made this test fail on
    // a tree where the ALTER lives in the follow-up migration.
    const migration = (await Promise.all([
        readFile(new URL('../netlify/database/migrations/20261212120000_ride_fixed_fare.sql', import.meta.url), 'utf8'),
        readFile(new URL('../netlify/database/migrations/20261213120000_fare_numeric_scale.sql', import.meta.url), 'utf8'),
    ])).join('\n')

    // Postgres DDL is often aligned with extra spaces; compare on normalised spacing
    // so an alignment edit cannot break the assertion.
    .replace(/[ \t]+/g, ' ');

    // Both sides must use the exact decimal type, and the schema must read it as a
    // number, because Postgres sends numeric as a string.
    assert.ok(schema.includes('numeric(name, { precision:'), 'schema must declare Pi amounts as numeric');
    assert.ok(schema.includes('mode: "number"'), 'numeric columns must be read as numbers');
    assert.equal(schema.includes('doublePrecision("offered_fare_pi")'), false);
    assert.equal(schema.includes('doublePrecision("agreed_fare_pi")'), false);

    assert.ok(migration.includes('offered_fare_pi numeric(12, 4)'));
    assert.ok(migration.includes('agreed_fare_pi numeric(12, 4)'));
    assert.ok(migration.includes('ALTER COLUMN offered_fare_pi TYPE numeric(12, 4)'));
    assert.ok(migration.includes('ALTER COLUMN agreed_fare_pi TYPE numeric(12, 4)'));

    // basis is written and constrained, and the exact-acceptance rule is in the DB.
    assert.ok(migration.includes("purpose = 'RIDE'") && migration.includes("basis = 'AGREED_FARE'"));
    assert.ok(migration.includes('orders_and_rides_agreed_matches_offer_chk'));
    assert.ok(migration.includes('payments_one_open_per_reference_idx'));
    assert.ok(migration.includes('payments_one_completed_per_reference_idx'));
});

test('nothing is payable before the passenger arrives', async () => {
    const { rules, dir } = await loadRules();
    try {
        for (const status of ['SEARCHING', 'ACCEPTED', 'ARRIVED', 'IN_PROGRESS']) {
            assert.throws(
                () => rules.ridePayableAmount(ride({ status, completedAt: null }), { timing: 'ON_COMPLETION' }),
                /when the ride ends/,
                `${status} must not be chargeable`,
            );
        }
        const payable = rules.ridePayableAmount(ride(), { timing: 'ON_COMPLETION' });
        assert.equal(payable.amountPi, 1.2);
        assert.equal(payable.agreedPi, 1.2);
        assert.equal(payable.timing, 'ON_COMPLETION');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a completed ride is only charged once, for the agreed amount plus the tip', async () => {
    const { rules, dir } = await loadRules();
    try {
        const withTip = rules.ridePayableAmount(ride({ tipPi: 0.1 }), { timing: 'ON_COMPLETION' });
        assert.equal(withTip.amountPi, 1.3);

        // Already fully paid: the gate refuses instead of taking the money twice.
        assert.throws(
            () => rules.ridePayableAmount(ride(), { timing: 'ON_COMPLETION', paidPi: 1.2 }),
            /already paid/,
        );
        // Partly paid: only the rest is due.
        const partial = rules.ridePayableAmount(ride(), { timing: 'ON_COMPLETION', paidPi: 0.5 });
        assert.equal(partial.amountPi, 0.7);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a cancelled ride is never charged, and the agreed fare cannot be read from it', async () => {
    const { rules, dir } = await loadRules();
    try {
        const cancelled = ride({ status: 'CANCELLED', cancelledAt: new Date(), completedAt: null });
        assert.equal(rules.isRideCancelled(cancelled), true);
        assert.throws(() => rules.agreedFare(cancelled), /never charged/);
        assert.throws(() => rules.ridePayableAmount(cancelled, { timing: 'ON_COMPLETION' }), /never charged/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a ride with no agreed fare cannot be paid', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.throws(
            () => rules.ridePayableAmount(ride({ agreedFarePi: null, agreedAt: null }), { timing: 'ON_COMPLETION' }),
            /No fare has been agreed/,
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('settlement says nothing is owed when the ride is cancelled before arrival', async () => {
    const { rules, dir } = await loadRules();
    try {
        const state = rules.settlementView(
            ride({ status: 'CANCELLED', cancelledAt: new Date(), completedAt: null }),
            0,
            'ON_COMPLETION',
        );
        assert.equal(state.state, 'NO_CHARGE');
        assert.equal(state.payablePi, 0);
        assert.equal(state.balanceDuePi, 0);
        assert.equal(state.refundDuePi, 0);
        assert.equal(state.refundRequiresManualAction, false);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('settlement walks from agreed to due to paid', async () => {
    const { rules, dir } = await loadRules();
    try {
        const waiting = rules.settlementView(ride({ status: 'ACCEPTED', completedAt: null }), 0, 'ON_COMPLETION');
        assert.equal(waiting.state, 'AWAITING_COMPLETION');
        // The eventual balance is known, but the state is what says "not collectable yet".
        assert.equal(waiting.balanceDuePi, 1.2);

        const due = rules.settlementView(ride(), 0, 'ON_COMPLETION');
        assert.equal(due.state, 'DUE');
        assert.equal(due.balanceDuePi, 1.2);

        const paid = rules.settlementView(ride(), 1.2, 'ON_COMPLETION');
        assert.equal(paid.state, 'PAID');
        assert.equal(paid.balanceDuePi, 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('money already taken on a cancelled ride is flagged as a manual refund', async () => {
    const { rules, dir } = await loadRules();
    try {
        // Pi has no refund endpoint, so this is a debt to settle by hand, not a transfer.
        const state = rules.settlementView(
            ride({ status: 'CANCELLED', cancelledAt: new Date() }),
            1.2,
            'ON_COMPLETION',
        );
        assert.equal(state.state, 'REFUND_DUE');
        assert.equal(state.refundDuePi, 1.2);
        assert.equal(state.refundRequiresManualAction, true);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the fare is only ever collected after the ride is COMPLETED', async () => {
    const { rules, dir } = await loadRules();
    try {
        delete process.env.RIDE_PAYMENT_TIMING;
        assert.equal(rules.paymentTiming(), 'ON_COMPLETION');

        // The old early-collection switch no longer moves the charge: a pilot that
        // still sets it gets ON_COMPLETION and a warning, not money before the trip.
        process.env.RIDE_PAYMENT_TIMING = 'AT_ACCEPTANCE';
        assert.equal(rules.paymentTiming(), 'ON_COMPLETION');

        // Whatever is asked for, an unfinished ride is not payable.
        for (const status of ['SEARCHING', 'ACCEPTED', 'ARRIVING', 'ARRIVED', 'IN_PROGRESS']) {
            assert.throws(
                () => rules.ridePayableAmount(ride({ status, completedAt: null }), { timing: 'AT_ACCEPTANCE' }),
                /not finished yet/,
                `${status} must not be payable`,
            );
        }
        assert.equal(rules.ridePayableAmount(ride(), {}).amountPi, 1.2);
        process.env.RIDE_PAYMENT_TIMING = '';
    } finally {
        delete process.env.RIDE_PAYMENT_TIMING;
        await rm(dir, { recursive: true, force: true });
    }
});
