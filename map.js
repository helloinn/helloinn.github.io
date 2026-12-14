import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

// Map layer for Taxipic.
//
// Two providers, one behaviour:
//   1. Google Maps  -> used when VITE_GOOGLE_MAPS_API_KEY is set at build time
//                      (see README, section "Google Maps"). The key is a
//                      browser key: it is public by design, and you restrict it
//                      by HTTP referrer in Google Cloud, never by hiding it.
//   2. Leaflet      -> automatic fallback when there is no key, when the Google
//                      script fails to load, or when the key is rejected
//                      (billing / referrer restriction). The app keeps working.
//
// IMPORTANT: every taxi shown here comes from /api/captains/nearby, which only
// returns captains who are really online. This file contains no demo or
// hardcoded taxi positions: when the server returns nothing, the map says so
// instead of inventing cars.
//
// The customer's own position comes from the browser Geolocation API, and the
// pickup / destination points are chosen by tapping the map.

const GOOGLE_KEY = String(import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();

const DEFAULT_CENTER = { lat: 36.8065, lng: 10.1815 };
const ACCURACY_GATE_M = 100;
const SMOOTHING = 0.35;
const REFRESH_MS = 20000;
const DEFAULT_RADIUS_KM = 5;
const GOOGLE_LOAD_TIMEOUT_MS = 12000;
const ROAD_FACTOR = 1.3; // straight line -> road distance, same factor as server/pricing.ts

const messages = {
    ar: {
        locating: 'جاري البحث عن موقعك...',
        found: 'تم تحديد موقعك.',
        denied: 'لم نتمكن من قراءة موقعك. اسمح بالوصول إلى الموقع من إعدادات المتصفح وحاول مرة أخرى.',
        unsupported: 'جهازك أو المتصفح لا يدعم تحديد الموقع.',
        timeout: 'تأخر تحديد الموقع. جرّب مكاناً مفتوحاً أو أعد المحاولة.',
        waiting: 'في انتظار إشارة أدق من الـ GPS...',
        driversNeedSignIn: 'سجّل الدخول لرؤية السائقين القريبين منك.',
        driversNone: 'لا يوجد سائقون متصلون الآن. تقدر تطلب رحلة وسنوصلك بأقرب سائق عند توفره.',
        driversUnavailable: 'خدمة مواقع السائقين غير متاحة على هذه النسخة حالياً.',
        driversFound: 'سائق متصل قريب منك: {n}',
        driverPopup: 'سيارة {model} · {color}',
        providerGoogle: 'الخريطة: خرائط Google.',
        providerLeaflet: 'الخريطة: خريطة بديلة (OpenStreetMap). خرائط Google تشتغل لما يضيف صاحب الموقع مفتاح API.',
        providerFailed: 'تعذر تحميل خرائط Google (المفتاح أو الفوترة). رجعنا للخريطة البديلة، وكل شي يشتغل عادي.',
        tapPickup: 'اضغط على الخريطة لتحديد نقطة الانطلاق.',
        tapDropoff: 'اضغط على الخريطة لتحديد الوجهة.',
        pickupSet: 'تم تحديد نقطة الانطلاق.',
        dropoffSet: 'تم تحديد الوجهة.',
    },
    fr: {
        locating: 'Recherche de votre position...',
        found: 'Position détectée.',
        denied: "Impossible de lire votre position. Autorisez la localisation dans le navigateur puis réessayez.",
        unsupported: 'Votre appareil ou navigateur ne prend pas en charge la géolocalisation.',
        timeout: 'La localisation a expiré. Essayez dans un endroit dégagé.',
        waiting: 'En attente d’un signal GPS plus précis...',
        driversNeedSignIn: 'Connectez-vous pour voir les chauffeurs proches.',
        driversNone: 'Aucun chauffeur en ligne pour le moment. Votre demande sera proposée au premier chauffeur disponible.',
        driversUnavailable: 'Le service de position des chauffeurs n’est pas disponible sur cette version.',
        driversFound: 'Chauffeurs en ligne à proximité : {n}',
        driverPopup: 'Voiture {model} · {color}',
        providerGoogle: 'Carte : Google Maps.',
        providerLeaflet: 'Carte : fond de carte alternatif (OpenStreetMap). Google Maps s’active dès qu’une clé API est configurée.',
        providerFailed: 'Google Maps n’a pas pu se charger (clé ou facturation). Retour au fond de carte alternatif.',
        tapPickup: 'Touchez la carte pour choisir le point de départ.',
        tapDropoff: 'Touchez la carte pour choisir la destination.',
        pickupSet: 'Point de départ choisi.',
        dropoffSet: 'Destination choisie.',
    },
    en: {
        locating: 'Locating you...',
        found: 'Location found.',
        denied: 'We could not read your location. Allow location access in your browser and try again.',
        unsupported: 'Your device or browser does not support geolocation.',
        timeout: 'Locating took too long. Try again in an open area.',
        waiting: 'Waiting for a more accurate GPS signal...',
        driversNeedSignIn: 'Sign in to see drivers near you.',
        driversNone: 'No drivers are online right now. Your request will go to the first available driver.',
        driversUnavailable: 'Live driver positions are not available on this version yet.',
        driversFound: 'Drivers online nearby: {n}',
        driverPopup: '{model} car · {color}',
        providerGoogle: 'Map: Google Maps.',
        providerLeaflet: 'Map: alternative basemap (OpenStreetMap). Google Maps turns on once an API key is configured.',
        providerFailed: 'Google Maps could not load (key or billing). Fell back to the alternative basemap.',
        tapPickup: 'Tap the map to set the pickup point.',
        tapDropoff: 'Tap the map to set the destination.',
        pickupSet: 'Pickup point set.',
        dropoffSet: 'Destination set.',
    },
};

const currentText = () => messages[document.documentElement.lang] || messages.en;

const byId = (id) => document.getElementById(id);

let provider = null; // 'google' | 'leaflet' | null
let map = null; // google.maps.Map | L.Map
let layer = null; // per-provider marker/layer adapter
let googleFailed = false;

let userPoint = null;
let pickup = null;
let dropoff = null;
let pickupLocked = false; // true once the rider picked a pickup by hand
let mode = null; // 'pickup' | 'dropoff' | null
let centered = false;

let watchId = null;
let lastDriverFetch = 0;
const driverMarkers = new Map();

function setStatus(key, count) {
    const el = byId('map-status');
    if (!el) return;
    const raw = currentText()[key] || '';
    el.textContent = typeof count === 'number' ? raw.replace('{n}', String(count)) : raw;
}

function setProviderNote(key) {
    const el = byId('map-provider');
    if (!el) return;
    el.textContent = currentText()[key] || '';
}

function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
}

export function distanceKm(a, b) {
    if (!a || !b) return 0;
    const R = 6371;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function publishPoints() {
    const straight = pickup && dropoff ? distanceKm(pickup, dropoff) : 0;
    window.dispatchEvent(new CustomEvent('taxipic:points', {
        detail: {
            pickup,
            dropoff,
            userPoint,
            distanceKm: Math.round(straight * ROAD_FACTOR * 100) / 100,
            provider,
        },
    }));
}

/* ------------------------------------------------------------------ *
 * Google Maps adapter
 * ------------------------------------------------------------------ */

function loadGoogleMaps(key) {
    if (window.google && window.google.maps) return Promise.resolve(window.google.maps);
    return new Promise((resolve, reject) => {
        const callbackName = '__taxipicGoogleMapsReady';
        let settled = false;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { delete window[callbackName]; } catch { window[callbackName] = undefined; }
            fn(value);
        };
        const timer = setTimeout(() => finish(reject, new Error('google-maps-timeout')), GOOGLE_LOAD_TIMEOUT_MS);
        window[callbackName] = () => finish(resolve, window.google.maps);

        const script = document.createElement('script');
        const params = new URLSearchParams({
            key,
            libraries: 'places',
            loading: 'async',
            callback: callbackName,
            v: 'weekly',
            language: document.documentElement.lang || 'ar',
        });
        script.src = `https://maps.googleapis.com/maps/api/js?${params.toString()}`;
        script.async = true;
        script.onerror = () => finish(reject, new Error('google-maps-script-error'));
        document.head.appendChild(script);
    });
}

function createGoogleLayer(container, maps) {
    const gmap = new maps.Map(container, {
        center: DEFAULT_CENTER,
        zoom: 13,
        mapTypeControl: false,
        streetViewControl: false,
        fullscreenControl: false,
        clickableIcons: false,
        gestureHandling: 'greedy',
    });

    const pin = (color) => ({
        path: 'M 0,-30 C -10,-30 -16,-22 -16,-14 C -16,-4 0,10 0,10 C 0,10 16,-4 16,-14 C 16,-22 10,-30 0,-30 Z',
        fillColor: color,
        fillOpacity: 1,
        strokeColor: '#ffffff',
        strokeWeight: 2,
        scale: 1,
        anchor: new maps.Point(0, 10),
    });

    const state = {
        gmap,
        userMarker: null,
        accuracy: null,
        pickupMarker: null,
        dropoffMarker: null,
        line: null,
    };

    const taxiIcon = () => ({
        path: 'M 0,-22 C -9,-22 -14,-16 -14,-8 C -14,0 0,12 0,12 C 0,12 14,0 14,-8 C 14,-16 9,-22 0,-22 Z',
        fillColor: '#FFCC00',
        fillOpacity: 1,
        strokeColor: '#090a0f',
        strokeWeight: 1.5,
        scale: 1,
        anchor: new maps.Point(0, 12),
    });

    return {
        map: gmap,

        setUser(point, accuracy) {
            const position = { lat: point.lat, lng: point.lng };
            if (!state.userMarker) {
                state.userMarker = new maps.Marker({
                    map: gmap,
                    position,
                    title: currentText().found,
                    icon: {
                        path: maps.SymbolPath.CIRCLE,
                        scale: 8,
                        fillColor: '#FFCC00',
                        fillOpacity: 1,
                        strokeColor: '#ffffff',
                        strokeWeight: 2,
                    },
                    zIndex: 40,
                });
                state.accuracy = new maps.Circle({
                    map: gmap,
                    center: position,
                    radius: accuracy || 0,
                    strokeColor: '#FFCC00',
                    strokeOpacity: 0.6,
                    strokeWeight: 1,
                    fillColor: '#FFCC00',
                    fillOpacity: 0.12,
                });
            } else {
                state.userMarker.setPosition(position);
                state.accuracy.setCenter(position);
                state.accuracy.setRadius(accuracy || 0);
            }
        },

        setPickup(point) {
            if (!point) {
                if (state.pickupMarker) state.pickupMarker.setMap(null);
                state.pickupMarker = null;
                this.drawLine();
                return;
            }
            const position = { lat: point.lat, lng: point.lng };
            if (!state.pickupMarker) {
                state.pickupMarker = new maps.Marker({ map: gmap, position, icon: pin('#4CAF50'), zIndex: 30, title: 'pickup' });
            } else {
                state.pickupMarker.setPosition(position);
            }
            this.drawLine();
        },

        setDropoff(point) {
            if (!point) {
                if (state.dropoffMarker) state.dropoffMarker.setMap(null);
                state.dropoffMarker = null;
                this.drawLine();
                return;
            }
            const position = { lat: point.lat, lng: point.lng };
            if (!state.dropoffMarker) {
                state.dropoffMarker = new maps.Marker({ map: gmap, position, icon: pin('#ff4d4d'), zIndex: 30, title: 'dropoff' });
            } else {
                state.dropoffMarker.setPosition(position);
            }
            this.drawLine();
        },

        drawLine() {
            if (!pickup || !dropoff) {
                if (state.line) { state.line.setMap(null); state.line = null; }
                return;
            }
            const path = [{ lat: pickup.lat, lng: pickup.lng }, { lat: dropoff.lat, lng: dropoff.lng }];
            if (!state.line) {
                state.line = new maps.Polyline({
                    map: gmap,
                    path,
                    strokeColor: '#FFCC00',
                    strokeOpacity: 0.9,
                    strokeWeight: 4,
                });
            } else {
                state.line.setPath(path);
            }
        },

        setDrivers(captains) {
            const seen = new Set();
            captains.forEach((captain) => {
                if (typeof captain.lat !== 'number' || typeof captain.lng !== 'number') return;
                seen.add(captain.id);
                const position = { lat: captain.lat, lng: captain.lng };
                const title = currentText().driverPopup
                    .replace('{model}', captain.modelInfo || 'Taxi')
                    .replace('{color}', captain.color || '-');
                const existing = driverMarkers.get(captain.id);
                if (existing) { existing.setPosition(position); existing.setTitle(title); return; }
                const marker = new maps.Marker({ map: gmap, position, title, icon: taxiIcon(), zIndex: 20 });
                driverMarkers.set(captain.id, marker);
            });
            driverMarkers.forEach((marker, id) => {
                if (!seen.has(id)) { marker.setMap(null); driverMarkers.delete(id); }
            });
        },

        clearDrivers() {
            driverMarkers.forEach((marker) => marker.setMap(null));
            driverMarkers.clear();
        },

        panTo(point, zoom) {
            gmap.panTo({ lat: point.lat, lng: point.lng });
            if (zoom) gmap.setZoom(zoom);
        },

        fit(points) {
            const list = points.filter(Boolean);
            if (!list.length) return;
            if (list.length === 1) { gmap.setCenter({ lat: list[0].lat, lng: list[0].lng }); return; }
            const bounds = new maps.LatLngBounds();
            list.forEach((p) => bounds.extend({ lat: p.lat, lng: p.lng }));
            gmap.fitBounds(bounds, 48);
        },

        onClick(cb) {
            gmap.addListener('click', (event) => {
                if (!event.latLng) return;
                cb({ lat: event.latLng.lat(), lng: event.latLng.lng() });
            });
        },

        refreshSize() {
            maps.event.trigger(gmap, 'resize');
        },
    };
}

/* ------------------------------------------------------------------ *
 * Leaflet adapter (fallback, no key needed)
 * ------------------------------------------------------------------ */

function createLeafletLayer(container) {
    const lmap = L.map(container, { zoomControl: true }).setView([DEFAULT_CENTER.lat, DEFAULT_CENTER.lng], 13);
    // Public OpenStreetMap raster tiles: no key, no account, no billing.
    // The CARTO dark basemap needed an API key, which is why the fallback map
    // showed a grey "API KEY REQUIRED" box instead of streets.
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        // Required by the OSM tile usage policy: this credit must stay visible.
        attribution: '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
    }).addTo(lmap);

    const taxiIcon = () => L.divIcon({ className: 'taxi-marker', html: '🚕', iconSize: [28, 28], iconAnchor: [14, 14] });
    const pinIcon = (color) => L.divIcon({
        className: 'point-marker',
        html: `<span style="display:block;width:16px;height:16px;border-radius:50%;border:2px solid #fff;background:${color};box-shadow:0 0 6px rgba(0,0,0,.5)"></span>`,
        iconSize: [16, 16],
        iconAnchor: [8, 8],
    });

    const state = { userMarker: null, accuracy: null, pickupMarker: null, dropoffMarker: null, line: null };

    return {
        map: lmap,

        setUser(point, accuracy) {
            const latlng = [point.lat, point.lng];
            if (!state.userMarker) {
                state.userMarker = L.circleMarker(latlng, {
                    radius: 8, color: '#fff', weight: 2, fillColor: '#FFCC00', fillOpacity: 1,
                }).addTo(lmap);
                state.accuracy = L.circle(latlng, {
                    radius: accuracy || 0, color: '#FFCC00', weight: 1, fillColor: '#FFCC00', fillOpacity: 0.12,
                }).addTo(lmap);
            } else {
                state.userMarker.setLatLng(latlng);
                state.accuracy.setLatLng(latlng).setRadius(accuracy || 0);
            }
        },

        setPickup(point) {
            if (!point) {
                if (state.pickupMarker) state.pickupMarker.remove();
                state.pickupMarker = null;
                this.drawLine();
                return;
            }
            const latlng = [point.lat, point.lng];
            if (!state.pickupMarker) state.pickupMarker = L.marker(latlng, { icon: pinIcon('#4CAF50') }).addTo(lmap);
            else state.pickupMarker.setLatLng(latlng);
            this.drawLine();
        },

        setDropoff(point) {
            if (!point) {
                if (state.dropoffMarker) state.dropoffMarker.remove();
                state.dropoffMarker = null;
                this.drawLine();
                return;
            }
            const latlng = [point.lat, point.lng];
            if (!state.dropoffMarker) state.dropoffMarker = L.marker(latlng, { icon: pinIcon('#ff4d4d') }).addTo(lmap);
            else state.dropoffMarker.setLatLng(latlng);
            this.drawLine();
        },

        drawLine() {
            if (!pickup || !dropoff) {
                if (state.line) { state.line.remove(); state.line = null; }
                return;
            }
            const latlngs = [[pickup.lat, pickup.lng], [dropoff.lat, dropoff.lng]];
            if (!state.line) state.line = L.polyline(latlngs, { color: '#FFCC00', weight: 4, opacity: 0.9 }).addTo(lmap);
            else state.line.setLatLngs(latlngs);
        },

        setDrivers(captains) {
            const seen = new Set();
            captains.forEach((captain) => {
                if (typeof captain.lat !== 'number' || typeof captain.lng !== 'number') return;
                seen.add(captain.id);
                const latlng = [captain.lat, captain.lng];
                const label = currentText().driverPopup
                    .replace('{model}', escapeHtml(captain.modelInfo || 'Taxi'))
                    .replace('{color}', escapeHtml(captain.color || '-'));
                const existing = driverMarkers.get(captain.id);
                if (existing) { existing.setLatLng(latlng); existing.setPopupContent(label); return; }
                const marker = L.marker(latlng, { icon: taxiIcon(), title: label }).addTo(lmap).bindPopup(label);
                driverMarkers.set(captain.id, marker);
            });
            driverMarkers.forEach((marker, id) => {
                if (!seen.has(id)) { marker.remove(); driverMarkers.delete(id); }
            });
        },

        clearDrivers() {
            driverMarkers.forEach((marker) => marker.remove());
            driverMarkers.clear();
        },

        panTo(point, zoom) {
            lmap.flyTo([point.lat, point.lng], zoom || lmap.getZoom());
        },

        fit(points) {
            const list = points.filter(Boolean);
            if (!list.length) return;
            if (list.length === 1) { lmap.setView([list[0].lat, list[0].lng], 16); return; }
            lmap.fitBounds(L.latLngBounds(list.map((p) => [p.lat, p.lng])), { padding: [30, 30] });
        },

        onClick(cb) {
            lmap.on('click', (event) => {
                if (!event.latlng) return;
                cb({ lat: event.latlng.lat, lng: event.latlng.lng });
            });
        },

        refreshSize() {
            lmap.invalidateSize();
        },
    };
}

/* ------------------------------------------------------------------ *
 * Provider setup
 * ------------------------------------------------------------------ */

function handleMapClick(point) {
    if (mode === 'pickup') {
        pickup = point;
        pickupLocked = true;
        mode = null;
        layer.setPickup(pickup);
        setStatus('pickupSet');
        publishPoints();
        return;
    }
    if (mode === 'dropoff') {
        dropoff = point;
        mode = null;
        layer.setDropoff(dropoff);
        setStatus('dropoffSet');
        layer.fit([pickup, dropoff]);
        publishPoints();
        return;
    }
    // No explicit mode: the first tap sets the destination, the second moves it.
    dropoff = point;
    layer.setDropoff(dropoff);
    setStatus('dropoffSet');
    layer.fit([pickup, dropoff]);
    publishPoints();
}

export async function initMap() {
    const container = byId('taxipic-map');
    if (!container) return null;

    if (layer) {
        layer.refreshSize();
        return layer.map;
    }

    if (GOOGLE_KEY && !googleFailed) {
        try {
            const maps = await loadGoogleMaps(GOOGLE_KEY);
            layer = createGoogleLayer(container, maps);
            provider = 'google';
            // Google calls this global when the key is rejected (billing, referrer).
            window.gm_authFailure = () => {
                googleFailed = true;
                setProviderNote('providerFailed');
            };
            setProviderNote('providerGoogle');
        } catch (error) {
            googleFailed = true;
            console.warn('Google Maps unavailable, using the Leaflet fallback:', error);
        }
    }

    if (!layer) {
        layer = createLeafletLayer(container);
        provider = 'leaflet';
        setProviderNote(googleFailed ? 'providerFailed' : 'providerLeaflet');
    }

    map = layer.map;
    layer.onClick(handleMapClick);
    // The panel can be hidden while the map is created, so both providers need a resize hint.
    setTimeout(() => { if (layer) layer.refreshSize(); }, 200);
    publishPoints();
    return map;
}

/* ------------------------------------------------------------------ *
 * Drivers (real captains only)
 * ------------------------------------------------------------------ */

async function fetchDrivers(point) {
    lastDriverFetch = Date.now();
    let token = null;
    try {
        token = sessionStorage.getItem('taxipic_session');
    } catch {
        token = null;
    }
    if (!token) {
        if (layer) layer.clearDrivers();
        setStatus('driversNeedSignIn');
        return;
    }
    try {
        const query = new URLSearchParams({
            lat: String(point.lat),
            lng: String(point.lng),
            radiusKm: String(DEFAULT_RADIUS_KM),
        });
        const response = await fetch(`/api/captains/nearby?${query.toString()}`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
        });
        if (response.status === 401) {
            if (layer) layer.clearDrivers();
            setStatus('driversNeedSignIn');
            return;
        }
        if (!response.ok) {
            // 404 means the driver-location API is not deployed on this build.
            if (layer) layer.clearDrivers();
            setStatus('driversUnavailable');
            return;
        }
        const data = await response.json();
        const captains = Array.isArray(data.captains) ? data.captains : [];
        if (layer) layer.setDrivers(captains);
        if (captains.length) setStatus('driversFound', captains.length);
        else setStatus('driversNone');
    } catch {
        if (layer) layer.clearDrivers();
        setStatus('driversUnavailable');
    }
}

/* ------------------------------------------------------------------ *
 * GPS
 * ------------------------------------------------------------------ */

function smooth(previous, next) {
    if (!previous) return next;
    return {
        lat: previous.lat + (next.lat - previous.lat) * SMOOTHING,
        lng: previous.lng + (next.lng - previous.lng) * SMOOTHING,
        accuracy: next.accuracy,
    };
}

function onPosition(position) {
    const coords = position && position.coords;
    if (!coords) return;
    const raw = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy || 0 };
    if (!Number.isFinite(raw.lat) || !Number.isFinite(raw.lng)) return;
    if (raw.accuracy > ACCURACY_GATE_M && userPoint) {
        setStatus('waiting');
        return;
    }

    const point = smooth(userPoint, raw);
    userPoint = point;

    if (layer) {
        layer.setUser(point, point.accuracy);
        // The pickup follows the GPS until the rider chooses one by hand.
        if (!pickupLocked) {
            pickup = { lat: point.lat, lng: point.lng };
            layer.setPickup(pickup);
            publishPoints();
        }
        if (!centered) {
            layer.panTo(point, 16);
            centered = true;
        }
    }

    setStatus('found');
    window.dispatchEvent(new CustomEvent('taxipic:position', { detail: point }));

    if (Date.now() - lastDriverFetch > REFRESH_MS) fetchDrivers(point);
}

function onError(error) {
    const code = error && error.code;
    if (code === 1) setStatus('denied');
    else if (code === 3) setStatus('timeout');
    else if (code === 2) setStatus('waiting');
    else setStatus('unsupported');
}

export function startTracking() {
    initMap();
    if (watchId !== null) return;
    if (!('geolocation' in navigator)) {
        setStatus('unsupported');
        return;
    }
    setStatus('locating');
    watchId = navigator.geolocation.watchPosition(onPosition, onError, {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 20000,
    });
}

export function stopTracking() {
    if (watchId !== null && 'geolocation' in navigator) navigator.geolocation.clearWatch(watchId);
    watchId = null;
}

export function getPoints() {
    return { pickup, dropoff, userPoint, provider };
}

export function clearPoints() {
    pickup = null;
    dropoff = null;
    pickupLocked = false;
    mode = null;
    if (layer) { layer.setPickup(null); layer.setDropoff(null); }
    publishPoints();
}

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */

const locateBtn = byId('locate-btn');
if (locateBtn) locateBtn.addEventListener('click', () => startTracking());

const pickupRow = byId('pickup-row');
if (pickupRow) pickupRow.addEventListener('click', () => {
    mode = 'pickup';
    setStatus('tapPickup');
});

const dropoffRow = byId('dropoff-row');
if (dropoffRow) dropoffRow.addEventListener('click', () => {
    mode = 'dropoff';
    setStatus('tapDropoff');
});

window.addEventListener('taxipic:show-map', async () => {
    await initMap();
    if (userPoint) fetchDrivers(userPoint);
    else startTracking();
});

window.addEventListener('taxipic:recenter', () => {
    if (layer && userPoint) layer.panTo(userPoint, 16);
});

window.addEventListener('taxipic:clear-points', () => clearPoints());

setInterval(() => {
    if (layer && userPoint) fetchDrivers(userPoint);
}, REFRESH_MS);

export { map };
