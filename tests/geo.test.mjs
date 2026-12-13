import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

// The nearby-captain query and the pickup/destination picking both depend on the
// distance maths in server/geo.ts, so check it here without touching a database.

async function loadGeo() {
    const source = await readFile(new URL('../server/geo.ts', import.meta.url), 'utf8');
    const dir = await mkdtemp(join(tmpdir(), 'taxipic-geo-'));
    const file = join(dir, 'geo.mjs');
    await writeFile(file, stripTypeScriptTypes(source, { mode: 'transform' }));
    return { geo: await import(pathToFileURL(file)), dir };
}

test('haversineKm matches a known distance and is symmetric', async () => {
    const { geo, dir } = await loadGeo();
    try {
        // Tunis centre -> Carthage, roughly 15 km as the crow flies.
        const oneWay = geo.haversineKm(36.8065, 10.1815, 36.8528, 10.3233);
        const otherWay = geo.haversineKm(36.8528, 10.3233, 36.8065, 10.1815);
        assert.ok(oneWay > 12 && oneWay < 18, `expected ~15 km, got ${oneWay}`);
        assert.equal(oneWay.toFixed(6), otherWay.toFixed(6));
        assert.equal(geo.haversineKm(36.8, 10.1, 36.8, 10.1), 0);
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test('boundingBox wraps the point and grows with the radius', async () => {
    const { geo, dir } = await loadGeo();
    try {
        const small = geo.boundingBox(36.8065, 10.1815, 1);
        const big = geo.boundingBox(36.8065, 10.1815, 10);
        assert.ok(small.minLat < 36.8065 && small.maxLat > 36.8065);
        assert.ok(small.minLng < 10.1815 && small.maxLng > 10.1815);
        assert.ok(big.maxLat - big.minLat > small.maxLat - small.minLat);
        // A radius big enough to cross the antimeridian must stay a valid range.
        const wrapped = geo.boundingBox(0, 179.9, 500);
        assert.ok(wrapped.minLng <= wrapped.maxLng, 'longitude range must not invert');
    } finally { await rm(dir, { recursive: true, force: true }); }
});
