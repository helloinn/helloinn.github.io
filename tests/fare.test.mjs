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
        assert.equal(bounds.minPi, 0.01);
        assert.equal(bounds.maxPi, 100);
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
        assert.throws(() => rules.parseOfferedFare(500), /cannot be more than/);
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

test('the completion timing is the default and can be switched for a pilot', async () => {
    const { rules, dir } = await loadRules();
    try {
        delete process.env.RIDE_PAYMENT_TIMING;
        assert.equal(rules.paymentTiming(), 'ON_COMPLETION');
        process.env.RIDE_PAYMENT_TIMING = 'AT_ACCEPTANCE';
        assert.equal(rules.paymentTiming(), 'AT_ACCEPTANCE');
        // Acceptance timing still refuses a ride that no captain has taken.
        assert.throws(
            () => rules.ridePayableAmount(ride({ status: 'SEARCHING', completedAt: null }), { timing: 'AT_ACCEPTANCE' }),
            /has not accepted/,
        );
        process.env.RIDE_PAYMENT_TIMING = '';
    } finally {
        delete process.env.RIDE_PAYMENT_TIMING;
        await rm(dir, { recursive: true, force: true });
    }
});
