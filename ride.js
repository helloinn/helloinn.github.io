// Ride request panel: pickup + destination + the fare the rider names -> real ride
// request handled by the existing dispatch engine.
//
// Money model (fixed fare): the rider types the fare, the server publishes only the
// allowed window (POST /api/rides/estimate), the offer carries that exact number,
// and the captain has to accept that same amount. Nothing is charged until the
// ride is COMPLETED; then the "pay with Pi" button opens the payment sheet and the
// server reads the amount from the ride row, never from this file.
//
// Honesty rules baked in here:
//   * the fare is the rider's number, never a hardcoded table or a fake estimate;
//   * the window (min/max Pi) comes from the server, not from a constant;
//   * "accepted" is only shown when the server reports a captain accepted;
//   * a missing endpoint (404), a missing session (401) and a server error (500)
//     each produce their own plain message instead of a fake success.

const messages = {
    ar: {
        needSignIn: 'سجّل الدخول أولاً باش تقدر تطلب رحلة.',
        choosePickup: 'حدّد نقطة الانطلاق (أو فعّل موقعك).',
        chooseDropoff: 'اضغط على الخريطة باش تحدد الوجهة.',
        estimating: 'نجيب حدود الأجرة...',
        request: 'اطلب الرحلة',
        requesting: 'نرسل طلبك...',
        accepted: 'وافق سائق على أجرتك. رح يوصلك قريب.',
        searching: 'طلبك مسجّل. ما في سائق متصل هلق، ورح يوصلك أول سائق يصير متصل.',
        searchingWithDrivers: 'طلبك مسجّل، وعرضناه على السائقين المتصلين. ننتظر الموافقة.',
        notDeployed: 'خدمة طلب الرحلات غير منشورة على هذه النسخة بعد (404). ما انطلب شي.',
        serverError: 'صار خطأ على الخادم. غالباً قاعدة البيانات غير مهيّأة. ما انطلب شي.',
        network: 'تعذر الاتصال بالخادم. تحقق من الإنترنت وأعد المحاولة.',
        cancelled: 'تم إلغاء الطلب.',
        cancel: 'إلغاء الطلب',
        distance: 'المسافة التقريبية: {km} كم',
        fareLabel: 'أجرتك (Pi)',
        fareHint: 'اكتب أجرتك من {min} إلى {max} Pi. الأجرة النهائية هي اللي يوافق عليها السائق.',
        fareNeeded: 'اكتب أجرتك أولاً.',
        fareRange: 'الأجرة لازم تكون بين {min} و {max} Pi.',
        yourOffer: 'أجرتك: {pi} Pi · ننتظر موافقة سائق',
        agreedFare: 'الأجرة المتفق عليها: {pi} Pi',
        fareNoRoute: 'حدد الوجهة وأجرتك باش يطلب الرحلة.',
        pay: 'ادفع {pi} Pi',
        paying: 'جارٍ الدفع...',
        paid: 'خلصت الأجرة. شكراً!',
        payNotReady: 'الدفع بـ Pi غير مهيّأ على هذا الخادم بعد.',
        pickupLabel: 'نقطة الانطلاق',
        dropoffLabel: 'الوجهة',
    },
    fr: {
        needSignIn: 'Connectez-vous pour demander une course.',
        choosePickup: 'Choisissez le point de départ (ou activez votre position).',
        chooseDropoff: 'Touchez la carte pour choisir la destination.',
        estimating: 'Lecture des limites de prix...',
        request: 'Demander la course',
        requesting: 'Envoi de la demande...',
        accepted: 'Un chauffeur a accepté votre prix.',
        searching: 'Demande enregistrée. Aucun chauffeur en ligne pour le moment.',
        searchingWithDrivers: 'Demande envoyée aux chauffeurs en ligne. En attente d’acceptation.',
        notDeployed: 'Le service de courses n’est pas déployé sur cette version (404). Rien n’a été envoyé.',
        serverError: 'Erreur serveur. La base de données n’est probablement pas configurée. Rien n’a été envoyé.',
        network: 'Connexion au serveur impossible. Vérifiez votre réseau.',
        cancelled: 'Demande annulée.',
        cancel: 'Annuler la demande',
        distance: 'Distance approximative : {km} km',
        fareLabel: 'Votre prix (Pi)',
        fareHint: 'Indiquez votre prix entre {min} et {max} Pi. Le prix final est celui accepté par le chauffeur.',
        fareNeeded: 'Indiquez d’abord votre prix.',
        fareRange: 'Le prix doit être entre {min} et {max} Pi.',
        yourOffer: 'Votre prix : {pi} Pi · en attente d’un chauffeur',
        agreedFare: 'Prix convenu : {pi} Pi',
        fareNoRoute: 'Choisissez la destination et votre prix pour demander.',
        pay: 'Payer {pi} Pi',
        paying: 'Paiement en cours...',
        paid: 'Course payée. Merci !',
        payNotReady: 'Le paiement Pi n’est pas configuré sur ce serveur.',
        pickupLabel: 'Départ',
        dropoffLabel: 'Destination',
    },
    en: {
        needSignIn: 'Sign in first to request a ride.',
        choosePickup: 'Set the pickup point (or turn on your location).',
        chooseDropoff: 'Tap the map to choose the destination.',
        estimating: 'Reading the fare limits...',
        request: 'Request ride',
        requesting: 'Sending your request...',
        accepted: 'A driver accepted your fare.',
        searching: 'Request saved. No driver is online right now.',
        searchingWithDrivers: 'Request sent to the online drivers. Waiting for one to accept.',
        notDeployed: 'Ride requests are not deployed on this version yet (404). Nothing was sent.',
        serverError: 'Server error. The database is probably not configured. Nothing was sent.',
        network: 'Could not reach the server. Check your connection.',
        cancelled: 'Request cancelled.',
        cancel: 'Cancel request',
        distance: 'Approximate distance: {km} km',
        fareLabel: 'Your fare (Pi)',
        fareHint: 'Type your fare between {min} and {max} Pi. The final price is the one the driver accepts.',
        fareNeeded: 'Type your fare first.',
        fareRange: 'The fare must be between {min} and {max} Pi.',
        yourOffer: 'Your fare: {pi} Pi · waiting for a driver',
        agreedFare: 'Agreed fare: {pi} Pi',
        fareNoRoute: 'Choose the destination and your fare to request.',
        pay: 'Pay {pi} Pi',
        paying: 'Paying...',
        paid: 'Ride paid. Thank you!',
        payNotReady: 'Pi payments are not configured on this server yet. ',
        pickupLabel: 'Pickup',
        dropoffLabel: 'Destination',
    },
};

const text = () => messages[document.documentElement.lang] || messages.en;
const byId = (id) => document.getElementById(id);
const fill = (template, values) => Object.keys(values).reduce(
    (out, key) => out.replace(`{${key}}`, String(values[key])),
    template,
);

const panel = byId('ride-panel');
const pickupText = byId('pickup-text');
const dropoffText = byId('dropoff-text');
const meta = byId('ride-meta');
const requestBtn = byId('request-ride-btn');
const cancelBtn = byId('cancel-ride-btn');
const statusEl = byId('ride-status');
const fareInput = byId('offered-fare');
const fareHint = byId('fare-hint');
const payBtn = byId('pay-ride-btn');

let points = { pickup: null, dropoff: null, userPoint: null, distanceKm: 0 };
let activeRide = null;
let pollTimer = null;
let bounds = { minPi: 0.0001, maxPi: 100000 };
let settlement = null;
let paidPi = 0;
let paying = false;

function setStatus(message) {
    if (statusEl) statusEl.textContent = message || '';
}

function token() {
    try {
        return sessionStorage.getItem('taxipic_session');
    } catch {
        return null;
    }
}

function authHeaders() {
    const value = token();
    return value ? { Authorization: `Bearer ${value}` } : {};
}

function formatPoint(point, fallback) {
    if (!point) return fallback;
    return `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`;
}

// The rider's number, or null when it is empty / not a usable amount. The bounds
// themselves are published by the server; this only mirrors them for fast feedback.
function readFare() {
    if (!fareInput) return null;
    const raw = String(fareInput.value || '').trim().replace(',', '.');
    if (!raw) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return null;
    // Same 1/10000 scale the server and the database use: the amount shown on the
    // card is the amount stored, so the captain accepts exactly what he reads.
    return Math.round(value * 10000) / 10000;
}

/**
 * An amount as it is stored: up to four decimals, trailing zeros dropped.
 * "1.2345" stays 1.2345 instead of being shown as 1.23 and charged as 1.2345.
 */
function formatPi(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '';
    return String(Math.round(n * 10000) / 10000);
}

function fareInBounds(fare) {
    return fare !== null && fare >= bounds.minPi && fare <= bounds.maxPi;
}

function renderFareHint() {
    const t = text();
    if (!fareHint) return;
    fareHint.textContent = fill(t.fareHint, { min: bounds.minPi, max: bounds.maxPi });
    if (fareInput) {
        fareInput.min = String(bounds.minPi);
        fareInput.max = String(bounds.maxPi);
    }
}

function render() {
    const t = text();
    if (pickupText) pickupText.textContent = formatPoint(points.pickup, t.pickupLabel);
    if (dropoffText) dropoffText.textContent = formatPoint(points.dropoff, t.dropoffLabel);

    const fare = readFare();
    const agreed = activeRide && Number(activeRide.agreedFarePi) > 0 ? Number(activeRide.agreedFarePi) : null;

    if (meta) {
        if (agreed !== null) {
            meta.textContent = fill(t.agreedFare, { pi: formatPi(agreed) });
        } else if (activeRide && Number(activeRide.offeredFarePi) > 0) {
            meta.textContent = fill(t.yourOffer, { pi: formatPi(activeRide.offeredFarePi) });
        } else {
            const parts = [];
            if (points.pickup && points.dropoff && points.distanceKm) {
                parts.push(fill(t.distance, { km: points.distanceKm.toFixed(1) }));
            }
            parts.push(fare !== null && fareInBounds(fare)
                ? fill(t.yourOffer.includes('{pi}') ? t.yourOffer : t.fareLabel, { pi: formatPi(fare), min: bounds.minPi, max: bounds.maxPi })
                : t.fareNoRoute);
            meta.textContent = parts.join(' · ');
        }
    }

    if (requestBtn) {
        requestBtn.textContent = t.request;
        requestBtn.disabled = !(points.pickup && points.dropoff) || !fareInBounds(fare) || Boolean(activeRide);
    }
    if (cancelBtn) {
        cancelBtn.textContent = t.cancel;
        cancelBtn.classList.toggle('hidden', !activeRide);
    }

    // Payment is offered only for a finished ride that still owes money.
    if (payBtn) {
        const due = activeRide && activeRide.status === 'COMPLETED' && settlement
            && (settlement.state === 'DUE' || settlement.state === 'PARTIAL')
            && Number(settlement.balanceDuePi) > 0;
        payBtn.classList.toggle('hidden', !due);
        payBtn.disabled = paying || !due;
        if (due) {
            payBtn.textContent = paying
                ? t.paying
                : fill(t.pay, { pi: Number(settlement.balanceDuePi).toFixed(2) });
        }
    }
}

async function readError(response, fallbackKey) {
    const t = text();
    if (response.status === 401) return t.needSignIn;
    if (response.status === 404) return t.notDeployed;
    if (response.status >= 500) return t.serverError;
    try {
        const body = await response.json();
        if (body && typeof body.error === 'string') return body.error;
    } catch {
        /* not JSON: fall through to the generic message */
    }
    return t[fallbackKey];
}

// The server prices nothing any more, so this call only fetches the allowed
// window and the payment timing. No estimate is ever invented in the browser.
async function loadFareRules() {
    if (!token() || !points.pickup || !points.dropoff) return;
    try {
        const response = await fetch('/api/rides/estimate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({ pickup: points.pickup, dropoff: points.dropoff, vehicleType: 'CAR' }),
            cache: 'no-store',
        });
        if (!response.ok) return;
        const data = await response.json();
        if (data && data.offerBounds) {
            bounds = {
                minPi: Number(data.offerBounds.minPi) || bounds.minPi,
                maxPi: Number(data.offerBounds.maxPi) || bounds.maxPi,
            };
            renderFareHint();
            render();
        }
    } catch {
        /* keep the last known window; the request is validated again on the server */
    }
}

async function requestRide() {
    const t = text();
    if (!points.pickup || !points.dropoff) {
        setStatus(points.pickup ? t.chooseDropoff : t.choosePickup);
        return;
    }
    const fare = readFare();
    if (fare === null) {
        setStatus(t.fareNeeded);
        return;
    }
    if (!fareInBounds(fare)) {
        setStatus(fill(t.fareRange, { min: bounds.minPi, max: bounds.maxPi }));
        return;
    }
    if (!token()) {
        setStatus(t.needSignIn);
        const loginBtn = byId('login-btn');
        if (loginBtn) loginBtn.click();
        return;
    }

    requestBtn.disabled = true;
    setStatus(t.requesting);
    try {
        const response = await fetch('/api/rides/request', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            // offeredFarePi is the rider's own number: the server stores it as the
            // offer and the captain has to accept this exact amount.
            body: JSON.stringify({
                pickup: points.pickup,
                dropoff: points.dropoff,
                vehicleType: 'CAR',
                offeredFarePi: fare,
            }),
            cache: 'no-store',
        });
        if (!response.ok) {
            setStatus(await readError(response, 'serverError'));
            requestBtn.disabled = false;
            return;
        }
        const data = await response.json();
        const ride = data.ride || {};
        activeRide = ride.id ? ride : null;
        settlement = data.settlement || null;
        if (data.offerBounds) {
            bounds = {
                minPi: Number(data.offerBounds.minPi) || bounds.minPi,
                maxPi: Number(data.offerBounds.maxPi) || bounds.maxPi,
            };
        }
        if (ride.status === 'ACCEPTED' || ride.status === 'ARRIVED' || ride.status === 'IN_PROGRESS') {
            setStatus(t.accepted);
        } else if (ride.status === 'SEARCHING') {
            setStatus(t.searchingWithDrivers);
        } else {
            setStatus(`${t.searching} (${ride.status || 'SEARCHING'})`);
        }
        render();
        if (activeRide) startPolling();
    } catch {
        setStatus(t.network);
        requestBtn.disabled = false;
    }
}

async function pollOnce() {
    if (!activeRide) return;
    try {
        const response = await fetch(`/api/rides/${encodeURIComponent(activeRide.id)}`, {
            headers: authHeaders(),
            cache: 'no-store',
        });
        if (!response.ok) return;
        const data = await response.json();
        const ride = data.ride || {};
        activeRide = ride;
        settlement = data.settlement || settlement;
        const t = text();
        if (ride.status === 'ACCEPTED' || ride.status === 'ARRIVED' || ride.status === 'IN_PROGRESS') {
            setStatus(t.accepted);
            stopPolling();
        } else if (ride.status === 'CANCELLED') {
            setStatus(t.cancelled);
            activeRide = null;
            settlement = null;
            stopPolling();
        } else if (ride.status === 'COMPLETED') {
            // The trip is over: the agreed amount is due now, and only now.
            const agreedPi = Number(settlement && settlement.agreedPi);
            if (settlement && Number(settlement.balanceDuePi) > 0) {
                setStatus(Number.isFinite(agreedPi) && agreedPi > 0
                    ? fill(t.agreedFare, { pi: agreedPi.toFixed(2) })
                    : t.pay);
            } else if (settlement && settlement.state === 'PAID') {
                setStatus(t.paid);
            } else {
                setStatus('');
            }
            stopPolling();
        }
        render();
    } catch {
        /* a failed poll is not a failed ride: the next tick retries */
    }
}

function startPolling() {
    stopPolling();
    pollTimer = setInterval(pollOnce, 5000);
}

function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
}

async function cancelRide() {
    if (!activeRide) return;
    const t = text();
    try {
        const response = await fetch(`/api/rides/${encodeURIComponent(activeRide.id)}/cancel`, {
            method: 'POST',
            headers: authHeaders(),
            cache: 'no-store',
        });
        if (!response.ok) {
            setStatus(await readError(response, 'serverError'));
            return;
        }
        activeRide = null;
        settlement = null;
        stopPolling();
        setStatus(t.cancelled);
        render();
    } catch {
        setStatus(t.network);
    }
}

// Paying is a separate, explicit step after the ride. pi-pay.js asks the server
// for the intent (the amount comes from the ride row) and drives the three Pi
// callbacks; this handler only reports the outcome.
async function payRide() {
    if (!activeRide || paying) return;
    const t = text();
    paying = true;
    render();
    try {
        const module = await import('./pi-pay.js');
        const result = await module.payForRide(activeRide.id);
        paidPi = Number(result && result.amountPi) || paidPi;
        settlement = settlement ? { ...settlement, state: 'PAID', balanceDuePi: 0 } : settlement;
        setStatus(t.paid);
    } catch (error) {
        const message = error && typeof error.message === 'string' ? error.message : '';
        setStatus(message || t.payNotReady);
        // Re-read the real state instead of trusting the local guess.
        if (token() && activeRide) {
            try {
                const response = await fetch(`/api/rides/${encodeURIComponent(activeRide.id)}`, {
                    headers: authHeaders(),
                    cache: 'no-store',
                });
                if (response.ok) {
                    const data = await response.json();
                    activeRide = data.ride || activeRide;
                    settlement = data.settlement || settlement;
                }
            } catch {
                /* keep the last known state */
            }
        }
    } finally {
        paying = false;
        render();
    }
}

window.addEventListener('taxipic:points', (event) => {
    points = event.detail || points;
    render();
    // Refresh the server window whenever both ends are known and the rider is signed in.
    if (points.pickup && points.dropoff && token()) loadFareRules();
});

if (fareInput) fareInput.addEventListener('input', render);
if (requestBtn) requestBtn.addEventListener('click', requestRide);
if (cancelBtn) cancelBtn.addEventListener('click', cancelRide);
if (payBtn) payBtn.addEventListener('click', payRide);
if (panel) {
    renderFareHint();
    render();
    // A reloaded page can still show a finished ride that owes money.
    if (token() && points.pickup && points.dropoff) loadFareRules();
}
