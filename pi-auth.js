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

export function signInWithPi(pi = window.Pi, request = fetch) {
    if (signInPromise) return signInPromise;
    signInPromise = (async () => {
        if (!pi) throw new Error('Open this app in Pi Browser to sign in.');
        await pi.init({ version: '2.0' });
        const { accessToken } = await pi.authenticate(['username'], onIncompletePaymentFound);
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
