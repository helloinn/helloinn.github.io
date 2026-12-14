// App session handling for the browser.
//
// The session token is only ever created by the server (POST /api/auth/pi or
// POST /api/account/login). It is kept in sessionStorage so a page navigation
// inside the same tab keeps the signed-in state, and it is never put in a URL.

const STORAGE_KEY = 'taxipic_session';
let signInPromise = null;

export function getSessionToken() {
    try {
        return sessionStorage.getItem(STORAGE_KEY);
    } catch {
        return null;
    }
}

export function setSessionToken(token) {
    try {
        if (token) sessionStorage.setItem(STORAGE_KEY, token);
        else sessionStorage.removeItem(STORAGE_KEY);
    } catch {
        // Private mode without storage: the session simply lasts for this page only.
    }
}

export function clearSession() {
    setSessionToken(null);
}

const INIT_TIMEOUT_MS = 15000;
const AUTH_TIMEOUT_MS = 60000;

/** An error with a machine-readable code so the UI can pick the right message. */
export class PiAuthError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'PiAuthError';
        this.code = code;
    }
}

/** Is this page inside Pi Browser? window.Pi alone is not enough. */
export function isPiBrowser(pi = typeof window === 'undefined' ? undefined : window.Pi) {
    return !!pi && typeof pi.init === 'function' && typeof pi.authenticate === 'function';
}

/** Bound an SDK call: Pi Browser can leave the promise pending forever. */
function withTimeout(promise, ms, code, message) {
    let timer;
    const guard = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new PiAuthError(message, code)), ms);
    });
    return Promise.race([Promise.resolve(promise), guard]).finally(() => clearTimeout(timer));
}

export function signInWithPi(pi = window.Pi, request = fetch) {
    if (signInPromise) return signInPromise;
    signInPromise = (async () => {
        if (!isPiBrowser(pi)) {
            throw new PiAuthError('Open this app in Pi Browser to sign in.', 'NOT_PI_BROWSER');
        }
        await withTimeout(pi.init({ version: '2.0' }), INIT_TIMEOUT_MS, 'INIT_TIMEOUT',
            'Pi Browser did not answer. Close and reopen the app.');
        const authResult = await withTimeout(
            pi.authenticate(['username'], onIncompletePaymentFound),
            AUTH_TIMEOUT_MS,
            'AUTH_TIMEOUT',
            'Pi sign-in timed out. Please try again.',
        );
        const { accessToken } = authResult || {};
        if (!accessToken) throw new Error('Pi did not provide an access token. Please try again.');
        const response = await request('/api/auth/pi', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accessToken }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Pi sign-in failed. Please try again.');
        if (!result.sessionToken || !result.user?.username) throw new Error('Invalid sign-in response.');
        setSessionToken(result.sessionToken);
        return result.user;
    })().finally(() => { signInPromise = null; });
    return signInPromise;
}

function onIncompletePaymentFound() {
    // Username-only sign-in grants no payment permissions or payment rewards.
}

// API authorization uses only the app session issued after server verification.
export function authenticatedFetch(url, options = {}) {
    const token = getSessionToken();
    if (!token) throw new Error('Please sign in first.');
    const target = new URL(url, window.location.origin);
    if (target.origin !== window.location.origin) throw new Error('Invalid API origin.');
    const headers = new Headers(options.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(target, { ...options, headers });
}
