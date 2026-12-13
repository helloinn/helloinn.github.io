import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

// The ride rules are imported exactly as the functions load them, with the type
// syntax stripped, so the test exercises the real file and not a copy.
async function loadRules() {
    const dir = await mkdtemp(join(tmpdir(), 'taxipic-rides-'));
    for (const file of ['http', 'rides']) {
        const source = await readFile(new URL(`../server/${file}.ts`, import.meta.url), 'utf8');
        await writeFile(join(dir, `${file}.js`), stripTypeScriptTypes(source, { mode: 'transform' }));
    }
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    const rules = await import(pathToFileURL(join(dir, 'rides.js')).href);
    return { rules, dir };
}

test('ride rules: vehicle type defaults to CAR and rejects anything else', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.equal(rules.parseVehicleType(undefined), 'CAR');
        assert.equal(rules.parseVehicleType(''), 'CAR');
        assert.equal(rules.parseVehicleType(' motorcycle '), 'MOTORCYCLE');
        assert.throws(() => rules.parseVehicleType('BICYCLE'), /CAR or MOTORCYCLE/);
        assert.throws(() => rules.parseVehicleType(42), /CAR or MOTORCYCLE/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('ride rules: a ride can be cancelled until the captain starts driving', async () => {
    const { rules, dir } = await loadRules();
    try {
        for (const status of ['PENDING_PAYMENT', 'SEARCHING', 'ACCEPTED', 'ARRIVED']) {
            assert.equal(rules.canRiderCancel(status), true, status);
        }
        for (const status of ['IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'FAILED']) {
            assert.equal(rules.canRiderCancel(status), false, status);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('ride rules: absurd distances are refused before a price exists', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.throws(() => rules.assertRideDistance(0.001), /too close/);
        assert.throws(() => rules.assertRideDistance(1200), /too far/);
        assert.throws(() => rules.assertRideDistance(Number.NaN), /Invalid/);
        assert.doesNotThrow(() => rules.assertRideDistance(4.2));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('ride rules: malformed ids are 404-shaped, not database errors', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.equal(rules.isUuid('3f1c9a3e-1b2c-4d5e-8f90-1a2b3c4d5e6f'), true);
        assert.equal(rules.isUuid('not-a-uuid'), false);
        assert.equal(rules.isUuid(''), false);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('ride rules: the browser payload hides the other party and rounds driver positions', async () => {
    const { rules, dir } = await loadRules();
    try {
        const ride = {
            id: 'r1', status: 'ACCEPTED', serviceType: 'TAXI_RIDE', vehicleType: 'CAR',
            pickupLat: 36.8, pickupLng: 10.1, pickupLabel: 'Home', dropoffLat: 36.9, dropoffLng: 10.2, dropoffLabel: 'Work',
            distanceKm: 4.2, durationMin: 11, surgeMultiplier: 1.2, farePi: 0.35, tipPi: 0, isVip: false,
            createdAt: new Date('2026-12-12T10:00:00Z'), acceptedAt: null, completedAt: null,
            customerId: 'customer-secret', providerId: 'captain-secret', paymentIdentifier: 'pi-secret',
        };
        const view = rules.rideView(ride, null);
        assert.deepEqual(view.pickup, { lat: 36.8, lng: 10.1, label: 'Home' });
        assert.equal(view.farePi, 0.35);
        assert.equal(view.captain, null);
        const serialized = JSON.stringify(view);
        assert.ok(!serialized.includes('customer-secret'));
        assert.ok(!serialized.includes('captain-secret'));
        assert.ok(!serialized.includes('pi-secret'));

        const offer = rules.offerView({ ...ride, offerExpiresAt: new Date(Date.now() + 15000) });
        assert.ok(offer.expiresInSeconds > 0);
        assert.ok(!JSON.stringify(offer).includes('Home'));
        assert.equal(rules.roundCoord(36.8123456), 36.812);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

// The routes below are the ones ride.js, driver.html and map.js actually call.
const ROUTES = {
    'account.mts': ['/api/account/*', ['/api/account/register', '/api/account/login', '/api/account/me', '/api/account/logout']],
    'rides.mts': ['/api/rides/*', ['/api/rides/estimate', '/api/rides/request', '/api/rides/:id', '/api/rides/:id/complete', '/api/rides/:id/cancel']],
    'captains.mts': ['/api/captains/*', ['/api/captains/nearby']],
    'driver.mts': ['/api/driver/*', ['/api/driver/profile', '/api/driver/location', '/api/driver/status', '/api/driver/offers', '/api/driver/offers/:id/accept', '/api/driver/offers/:id/decline', '/api/driver/rides/:id', '/api/driver/rides/:id/arrive', '/api/driver/rides/:id/start', '/api/driver/rides/:id/complete', '/api/driver/rides/:id/cancel']],
};

test('a ride cannot be paid before it is COMPLETED', async () => {
    const payments = await readFile(new URL('../netlify/functions/payments.mts', import.meta.url), 'utf8');
    // The old build listed the live ride statuses as payable; that is the bug this
    // patch fixes, so the list must be gone.
    assert.ok(!/PAYABLE_RIDE_STATUSES/.test(payments));
    assert.ok(!/IN_PROGRESS\", \"COMPLETED\"/.test(payments));
    // The gate is the shared fare rule, and it runs again right before Pi is told
    // to approve or complete, so a ride cancelled mid-sheet cannot be charged.
    assert.ok(payments.includes('ridePayableAmount('));
    assert.ok(payments.includes('assertRideStillPayable('));
    // Duplicate callbacks: both approve and complete re-check and refuse to redo work.
    assert.ok(/row\.status === \"COMPLETED\"\) return/.test(payments));
    // A transaction that already happened is always recorded, even if the ride
    // stopped being payable in between, so Pi never leaves the rider stuck with an
    // incomplete payment. The money then shows as a refund owed.
    assert.ok(payments.includes("refundDue"));
});

test('every endpoint the frontend calls is deployed under a matching path', async () => {
    for (const [file, [configPath, routes]] of Object.entries(ROUTES)) {
        const source = await readFile(new URL(`../netlify/functions/${file}`, import.meta.url), 'utf8');
        assert.ok(source.includes(`path: "${configPath}"`), `${file} config path`);
        for (const route of routes) {
            assert.ok(source.includes(`"${route}"`), `${file} should serve ${route}`);
        }
    }
});

test('the ride API takes money nowhere and never trusts a client price', async () => {
    const rides = await readFile(new URL('../netlify/functions/rides.mts', import.meta.url), 'utf8');
    const driver = await readFile(new URL('../netlify/functions/driver.mts', import.meta.url), 'utf8');
    // Nothing on the server prices the trip: no estimate, no distance, no time.
    assert.ok(!/estimateRide/.test(rides));
    assert.ok(!/haversineKm|assertRideDistance/.test(rides));
    assert.ok(!/perMin|perKm/.test(rides));
    // The amount on the ride is the rider's own offer, checked only against the
    // absolute Pi bounds, and the captain has to repeat it. No endpoint here
    // creates, approves or completes a Pi payment; that only happens after the
    // ride is COMPLETED, in payments.mts.
    assert.ok(rides.includes('parseOfferedFare('));
    assert.ok(rides.includes('farePi: offeredFarePi'));
    for (const source of [rides, driver]) {
        assert.ok(!/pi\.createPayment|PI_API_KEY/.test(source));
        assert.ok(!/approvePayment|completePayment|cancelPayment|createPayment/.test(source));
    }
    // A rider cannot cancel someone else's ride and a captain cannot take a dead offer.
    assert.ok(rides.includes('ride.customerId !== user.id'));
    assert.ok(driver.includes('gt(ordersAndRides.offerExpiresAt, now)'));
});

test('the router resolves every ride route the way the browser calls it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taxipic-router-'));
    try {
        const source = await readFile(new URL('../server/http.ts', import.meta.url), 'utf8');
        await writeFile(join(dir, 'http.js'), stripTypeScriptTypes(source, { mode: 'transform' }));
        await writeFile(join(dir, 'package.json'), '{"type":"module"}');
        const { router } = await import(pathToFileURL(join(dir, 'http.js')).href);
        const seen = [];
        const handler = router([
            ['POST', '/api/rides/estimate', async () => { seen.push('estimate'); return Response.json({}); }],
            ['POST', '/api/rides/request', async () => { seen.push('request'); return Response.json({}); }],
            ['GET', '/api/rides/:id', async (_req, params) => { seen.push(`get:${params.id}`); return Response.json({}); }],
            ['POST', '/api/rides/:id/cancel', async (_req, params) => { seen.push(`cancel:${params.id}`); return Response.json({}); }],
        ]);
        const call = (method, path) => handler(new Request(`https://taxipic.test${path}`, { method }));
        assert.equal((await call('POST', '/api/rides/estimate')).status, 200);
        assert.equal((await call('POST', '/api/rides/request')).status, 200);
        assert.equal((await call('GET', '/api/rides/ride-1')).status, 200);
        assert.equal((await call('POST', '/api/rides/ride-1/cancel')).status, 200);
        assert.deepEqual(seen, ['estimate', 'request', 'get:ride-1', 'cancel:ride-1']);
        // A method nobody serves on a known path is a 405, and a path nobody
        // serves is a 404; both pages treat those as "not available on this build".
        assert.equal((await call('DELETE', '/api/rides/ride-1')).status, 405);
        assert.equal((await call('GET', '/api/rides')).status, 404);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
