import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Regression guards for the map + ride-request layer and for the three buttons
// the owner asked to fix. These are source-level assertions on purpose: they run
// without a browser, a database or a Google key, and they fail loudly if anyone
// re-introduces fake taxi positions, a hardcoded API key, or a button that only
// pretends to work.

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('map.js supports Google Maps and keeps a working fallback', async () => {
    const source = await read('map.js');
    assert.match(source, /VITE_GOOGLE_MAPS_API_KEY/, 'Google key must come from the environment');
    assert.match(source, /maps\/api\/js\?/, 'must load the Google Maps JS API');
    assert.match(source, /gm_authFailure/, 'must notice a rejected Google key');
    assert.match(source, /import L from 'leaflet'/, 'Leaflet stays as the fallback');
    assert.match(source, /taxipic:points/, 'must announce the chosen pickup/destination');
});

test('map.js never invents taxis: markers come from the server only', async () => {
    const raw = await read('map.js');
    // Comments may legitimately say "no demo taxis"; only real code counts.
    const source = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.match(source, /\/api\/captains\/nearby/, 'driver positions must come from the API');
    assert.doesNotMatch(source, /demoDrivers|mockDrivers|fakeDrivers|sampleDrivers/i, 'no demo taxi data allowed');
    // No literal coordinate pairs hardcoded for drivers (pickup defaults are fine
    // because they come from the Geolocation API, not from a list).
    const hardcoded = source.match(/\{\s*lat:\s*\d+\.\d+\s*,\s*lng:\s*\d+\.\d+\s*\}/g) || [];
    assert.ok(hardcoded.length <= 1, `only the default map centre may be a literal, found ${hardcoded.length}`);
});

test('no Google API key is committed to the repo', async () => {
    const files = ['map.js', 'ride.js', 'index.html', 'public/driver.html', '.env.example'];
    for (const file of files) {
        const source = await read(file);
        assert.doesNotMatch(source, /AIza[0-9A-Za-z_-]{10,}/, `${file} must not contain a Google key`);
    }
});

test('ride.js prices and books through the real endpoints', async () => {
    const source = await read('ride.js');
    assert.match(source, /\/api\/rides\/estimate/, 'price must come from the server');
    assert.match(source, /\/api\/rides\/request/, 'ride creation must hit the server');
    assert.match(source, /\/api\/rides\/[^']*cancel|rid\s*\+\s*'\/cancel'|`\/api\/rides\/\$\{[^}]+\}\/cancel`/, 'cancel must hit the server');
    assert.match(source, /404/, 'a missing endpoint must be reported, not hidden');
    assert.doesNotMatch(source, /farePi:\s*\d/, 'no hardcoded fare in the browser');
});

test('the ride request backend refuses to fake an accepted ride', async () => {
    const source = await read('netlify/functions/rides.mts');
    assert.match(source, /SEARCHING/, 'a new ride starts as SEARCHING');
    assert.match(source, /dispatchJob/, 'dispatch must go through the real engine');
    assert.match(source, /requireUser/, 'ride endpoints require a session');
});

test('login, Pi login and create-account call real endpoints', async () => {
    const page = await read('index.html');
    assert.match(page, /\/api\/account\/login/);
    assert.match(page, /\/api\/account\/register/);
    // The old placeholder behaviour must be gone.
    assert.doesNotMatch(page, /login not available|غير متاح حالياً|coming soon/i);
    // Pi sign-in is exchanged server-side, never trusted from the client.
    const piAuth = await read('pi-auth.js');
    assert.match(piAuth, /\/api\/auth\/pi/, 'Pi access token must be exchanged on the server');
    const piLogin = await read('pi-login.js');
    assert.match(piLogin, /signInWithPi|pi-auth/, 'the Pi button must reuse the shared Pi sign-in');
});

test('CSP allows the Google Maps hosts and the Leaflet CDN', async () => {
    const headers = await read('public/_headers');
    const csp = headers.split('\n').find((line) => line.includes('Content-Security-Policy'));
    assert.ok(csp, 'CSP header must exist');
    for (const host of ['https://maps.googleapis.com', 'https://maps.gstatic.com', 'https://unpkg.com']) {
        assert.ok(csp.includes(host), `CSP must allow ${host}`);
    }
    assert.ok(/connect-src[^;]*https:\/\/maps\.googleapis\.com/.test(csp), 'connect-src must allow the Maps API');
});

test('the documented environment template lists every optional integration', async () => {
    const source = await read('.env.example');
    for (const key of ['VITE_GOOGLE_MAPS_API_KEY', 'NETLIFY_DB_URL', 'RESEND_API_KEY', 'PI_API_KEY']) {
        assert.ok(source.includes(key), `.env.example must document ${key}`);
    }
    assert.doesNotMatch(source, /AIza[0-9A-Za-z_-]{10,}/, '.env.example must stay empty of real keys');
});
