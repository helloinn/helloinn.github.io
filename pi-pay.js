// Pi User-to-App payment helper for Taxipic.
// The browser never decides the price: it asks the server for a payment intent,
// then hands the Pi payment id and txid back to the server for approval/completion.
//
// Session storage key and API shape match ride.js and driver.html
// (sessionStorage 'taxipic_session', Authorization: Bearer <sessionToken>).

const SESSION_KEY = 'taxipic_session';
let cachedConfig = null;

function sessionToken() {
    try {
        return sessionStorage.getItem(SESSION_KEY);
    } catch {
        return null;
    }
}

export async function paymentConfig({ refresh = false } = {}) {
    if (cachedConfig && !refresh) return cachedConfig;
    try {
        const response = await fetch('/api/payments/config', { headers: { Accept: 'application/json' }, cache: 'no-store' });
        if (!response.ok) throw new Error('unavailable');
        cachedConfig = await response.json();
    } catch {
        cachedConfig = { enabled: false, network: null, testnet: false };
    }
    return cachedConfig;
}

async function postJson(path, body) {
    const value = sessionToken();
    if (!value) throw new Error('سجّل الدخول أولاً.');
    const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${value}` },
        body: JSON.stringify(body),
        cache: 'no-store',
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
}

/**
 * Reads the money state of a ride from the server: what was agreed, what is due,
 * and whether the fare may be paid yet (settlement.state === 'DUE').
 */
export async function rideSettlement(rideId) {
    const value = sessionToken();
    if (!value) throw new Error('سجّل الدخول أولاً.');
    const response = await fetch(`/api/rides/${encodeURIComponent(rideId)}`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${value}` },
        cache: 'no-store',
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
}

/**
 * Creates the payment in Pi Browser and drives the three server phases.
 * Resolves only after the server has verified and completed the payment.
 *
 * Only valid after the passenger arrives: the server refuses an intent for a ride
 * that is not COMPLETED, so this is a friendly error, not the real guard.
 */
export async function payForRide(rideId, { onStage } = {}) {
    const config = await paymentConfig();
    if (!config.enabled) throw new Error('الدفع بـ Pi غير مهيّأ على هذا الخادم بعد.');

    const pi = window.Pi;
    if (!pi || !pi.createPayment) throw new Error('افتح التطبيق داخل متصفح Pi باش تدفع.');

    // The fare belongs to a finished ride. Check before opening the Pi sheet so the
    // rider is not asked to pay for a trip that is still running.
    const current = await rideSettlement(rideId);
    if (current?.ride?.status !== 'COMPLETED') {
        throw new Error('الأجرة بتنحسب وتنطلب بعد وصول الحريف.');
    }
    const state = current?.settlement?.state;
    if (state === 'PAID') throw new Error('هالرحلة مدفوعة.');
    if (state === 'NO_CHARGE' || state === 'REFUND_DUE') throw new Error('هالرحلة ملغية، ما في أجرة.');
    if (state !== 'DUE' && state !== 'PARTIAL') throw new Error('ما في مبلغ مستحق على هالرحلة.');

    await pi.init({ version: '2.0' });

    // Step 1: the server prices the ride from its own row and opens a payment record.
    const intent = await postJson('/api/payments/intent', { purpose: 'RIDE', referenceId: rideId });
    onStage?.('opening');

    return new Promise((resolve, reject) => {
        pi.createPayment(
            {
                amount: String(intent.amount),
                memo: intent.memo,
                metadata: intent.metadata,
            },
            {
                // Step 2: the server checks amount, payer and network before approving.
                onReadyForServerApproval: async (paymentId) => {
                    onStage?.('approving');
                    try {
                        await postJson('/api/payments/approve', { paymentId });
                    } catch (error) {
                        reject(error);
                    }
                },
                // Step 3: the server verifies the blockchain transaction, then completes it.
                onReadyForServerCompletion: async (paymentId, txid) => {
                    onStage?.('completing');
                    try {
                        const result = await postJson('/api/payments/complete', { paymentId, txid });
                        onStage?.('done');
                        resolve(result.payment);
                    } catch (error) {
                        reject(error);
                    }
                },
                onCancel: (paymentId) => {
                    // The rider closed the sheet after approving: mark it cancelled server-side.
                    if (paymentId) postJson('/api/payments/cancel', { paymentId }).catch(() => {});
                    onStage?.('cancelled');
                    reject(new Error('تم إلغاء الدفع.'));
                },
                onError: (error) => {
                    onStage?.('error');
                    reject(error instanceof Error ? error : new Error('فشل الدفع.'));
                },
            },
        ).catch((error) => {
            onStage?.('error');
            reject(error instanceof Error ? error : new Error('فشل الدفع.'));
        });
    });
}

/**
 * Pi hands back a payment that was left half-finished (app closed mid-payment).
 * Finishing it server-side keeps the ledger honest instead of losing the payment.
 */
export async function resumeIncompletePayment(payment) {
    if (!payment || !payment.identifier) return null;
    const txid = payment.transaction?.txid;
    if (txid) return postJson('/api/payments/complete', { paymentId: payment.identifier, txid });
    return postJson('/api/payments/approve', { paymentId: payment.identifier });
}
