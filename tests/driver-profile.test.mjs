import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const schema = read('db/schema.ts');
const migration = read('netlify/database/migrations/20261028021132_create_taxipic_schema/migration.sql');
const accountFn = read('netlify/functions/account.mts');
const driverFn = read('netlify/functions/driver.mts');
const captainsFn = read('netlify/functions/captains.mts');
const emailServer = read('server/email.ts');
const map = read('map.js');
const index = read('index.html');
const piLogin = read('pi-login.js');
const driverPage = read('public/driver.html');

test('driver profile uses the existing vehicles and captain_status schema', () => {
    for (const field of ['transportType', 'modelInfo', 'plateNumber', 'color', 'licenseNumber']) {
        assert.match(schema, new RegExp(`\\b${field}\\b`), `schema is missing ${field}`);
    }
    for (const field of ['lat', 'lng', 'isOnline', 'lastSeenAt']) {
        assert.match(schema, new RegExp(`\\b${field}\\b`), `captainStatus is missing ${field}`);
    }
    assert.match(migration, /CREATE TABLE "vehicles"/);
    assert.match(migration, /CREATE TABLE "captain_status"/);
    assert.match(migration, /vehicles_driver_category_idx/);
});

test('signup only allows the two self-service roles', () => {
    assert.match(accountFn, /SELF_SERVICE_ROLES = new Set<Role>\(\["CUSTOMER", "TAXI_CAPTAIN"\]\)/);
    assert.match(accountFn, /SELF_SERVICE_ROLES\.has\(role\)/);
    assert.doesNotMatch(accountFn, /"MERCHANT"/, 'the signup route must not accept MERCHANT');
});

test('passwords are hashed, never stored or emailed as plain text', () => {
    assert.match(accountFn, /hashPassword\(password\)/);
    assert.match(accountFn, /passwordHash/);
    assert.doesNotMatch(accountFn, /values\(\{[^}]*\bpassword\s*:/s, 'the raw password must never reach the database');
    assert.doesNotMatch(emailServer, /\$\{[^}]*password/i, 'the confirmation email must never interpolate a password');
});

test('confirmation email is sent server-side and reports when it cannot be sent', () => {
    assert.match(emailServer, /RESEND_API_KEY/);
    assert.match(emailServer, /not_configured/);
    assert.match(accountFn, /sendEmail\(/);
    assert.match(accountFn, /confirmationEmail/);
    assert.doesNotMatch(index, /emailjs/i, 'the browser must not post user data to EmailJS');
});

test('driver routes require a taxi captain session and stay scoped to the owner', () => {
    assert.match(driverFn, /requireUser\(req, "TAXI_CAPTAIN"\)/);
    assert.match(driverFn, /"\/api\/driver\/profile"/);
    assert.match(driverFn, /"\/api\/driver\/location"/);
    assert.match(driverFn, /"\/api\/driver\/status"/);
    // Every vehicle / capsule read is filtered by the id that came from the session
    // (either the session user directly or the id passed into the scoped loader).
    assert.match(driverFn, /eq\(vehicles\.driverId, (?:userId|driverId)\)/);
    assert.match(driverFn, /eq\(captainStatus\.userId, (?:userId|driverId)\)/);
    // The profile is assembled by the two scoped loaders, and both are always called
    // with the id that came from the session, never with a client-supplied id.
    assert.match(driverFn, /loadVehicle\(user\.id\)/);
    assert.match(driverFn, /loadStatus\(user\.id\)/);
});

test('public taxi positions are online-only, fresh, rounded and anonymous', () => {
    assert.match(captainsFn, /eq\(captainStatus\.isOnline, true\)/);
    assert.match(captainsFn, /STALE_AFTER_MS/);
    assert.match(captainsFn, /round\(/);
    assert.match(captainsFn, /haversineKm/);
    assert.doesNotMatch(captainsFn, /plateNumber/, 'plate numbers must not be public');
});

test('the map has no fake taxis and shows an honest empty state', () => {
    assert.match(map, /\/api\/captains\/nearby/);
    assert.match(map, /driversNone/);
    assert.doesNotMatch(map, /fakeTaxi|demoTaxi|taxiPositions/i, 'no hardcoded demo taxis');
    // A marker may only be created from data returned by the server.
    assert.doesNotMatch(map, /L\.marker\(\[\s*36\./, 'no hardcoded marker coordinates');
    assert.match(map, /if \(!container\) return null/, 'initMap must not crash on a missing container');
});

test('registration form is honest about its email field and links', () => {
    assert.match(index, /id="register-email"[^>]*type="email"|type="email" id="register-email"/);
    assert.doesNotMatch(index, /البريد الإلكتروني أو رقم الهاتف/, 'the email field must not promise phone signup');
    assert.match(index, /\/api\/account\/register/);
    assert.match(index, /href="\/privacy\.html"/);
    assert.match(index, /href="\/terms\.html"/);
    assert.match(index, /href="\/driver\.html"/);
    assert.doesNotMatch(index, /overflow: hidden; position: relative/, 'body must stay scrollable');
    assert.match(index, /role="button" tabindex="0"/);
});

test('static pages and redirects that the footer links to exist', () => {
    for (const path of ['public/privacy.html', 'public/terms.html', 'public/driver.html', 'public/_redirects']) {
        assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `${path} is missing`);
    }
    assert.match(read('public/_redirects'), /\.well-known\/stellar\.toml/);
    assert.doesNotMatch(read('public/_headers'), /emailjs/i);
});

test('the driver page collects car details and publishes a real position', () => {
    for (const field of ['transportType', 'modelInfo', 'plateNumber', 'color', 'licenseNumber']) {
        assert.match(driverPage, new RegExp(`id="${field}"`), `driver page is missing ${field}`);
    }
    assert.match(driverPage, /\/api\/driver\/profile/);
    assert.match(driverPage, /\/api\/driver\/location/);
    assert.match(driverPage, /navigator\.geolocation/);
});

test('the login script survives being loaded without its buttons', () => {
    assert.match(piLogin, /if \(button && status\)/);
});
