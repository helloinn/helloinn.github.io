# Changes in this update

## Google Maps, pickup/destination and real ride requests
- **Google Maps is back as the primary map**, this time loaded properly: `map.js` reads `VITE_GOOGLE_MAPS_API_KEY` at build time, injects the Maps JS API script, and `public/_headers` now allows `maps.googleapis.com` / `maps.gstatic.com` in `script-src`, `style-src`, `img-src` and `connect-src`. No key is committed anywhere; see `.env.example` and the README section "Google Maps".
- **Automatic fallback**: no key, a failed script load, or a rejected key (`gm_authFailure`) drops back to Leaflet/CARTO and the page says which map is in use. The app never breaks because of Google.
- **Pickup and destination**: tap the pickup row or the destination row, then tap the map; or press "تحديد موقعي" to use GPS as the pickup. Coordinates, approximate distance, and a real server price.
- **New ride endpoints** (`netlify/functions/rides.mts`): `POST /api/rides/estimate`, `POST /api/rides/request`, `GET /api/rides/:id`, `POST /api/rides/:id/cancel`. Requests go through the existing `server/pricing.ts` and `server/dispatch.ts`; if no captain is online the ride stays `SEARCHING` and the page says so.
- **Driver page map**: the driver can show, drag and confirm their exact position before going online (`public/driver.html`).
- **New tests**: `tests/geo.test.mjs` (distance maths) and `tests/maps-and-buttons.test.mjs` (no fake taxis, no hardcoded key, CSP allows Google, the three buttons hit real endpoints).

## Earlier fixes in this update
- **Sign-in button did nothing**: `index.html` had its own inline `Pi.init({ sandbox: true })` and never called the server. It now uses the existing `pi-login.js` / `pi-auth.js` flow (server-verified session). Same look.
- **Map never loaded**: `map.js` used Google Maps, which wasn't loaded and was blocked by the security policy. Replaced with Leaflet (already a dependency) on CARTO tiles, which the policy already allows.
- **Conflicting domain info**: removed the `CNAME` file (pointed to a workers.dev host; the README says none is needed) and the root `_headers` (`X-Frame-Options: ALLOWALL` is invalid and conflicted with `public/_headers`).
- **Missing file**: README mentioned `public/_redirects`, which didn't exist. Added it.
- **No test command**: added `npm test`.

## Improvements
- High-accuracy GPS: continuous tracking, no cached fixes, coarse readings ignored, jitter smoothing, accuracy circle.
- `netlify.toml` with build settings only. Site name and domain are unchanged.
- `server/subscriptions.ts`: VIP and Merchant plans with stacked renewals, plus a test.
- `token/issue-token.mjs` and `public/.well-known/stellar.toml` for the app token.
- Professional `README.md` and `DEVELOPER_REQUIREMENTS.md`.

## Not changed
- Netlify site, domain, App Studio auth backend, validation keys, database schema, pricing, dispatch.

---

# 2026-12-12 — real accounts, driver page, honest map

Frontend and API work to make the app usable by real taxi drivers, plus fixes for the broken links and the map.

- **No more demo taxis.** `map.js` no longer draws hardcoded cars. It reads only `GET /api/captains/nearby`, which returns captains that are online right now, and shows an explicit empty state when nobody is online.
- **Customer map hardened.** Null guards for every DOM element, high-accuracy GPS, accuracy circle, position smoothing, stale-marker cleanup, three languages.
- **Signup fixed.** The register form field is a real email field with an email-only placeholder (it used to say "email or phone" while being `type="email"`), the password has a minimum length and `autocomplete="new-password"`, and the two role buttons now send the same role values the database uses (`CUSTOMER`, `TAXI_CAPTAIN`).
- **Signup is real.** `POST /api/account/register` and `POST /api/account/login` (`netlify/functions/account.mts`) create a hashed-password account and a server session. EmailJS was removed from the page: personal data is no longer posted to a public third-party script.
- **Confirmation email.** `server/email.ts` sends the signup confirmation from the server. It needs `RESEND_API_KEY` and `TAXIPIC_EMAIL_FROM`; without them the account is still created, the API returns `confirmationEmail.sent = false`, and the page says the email was not sent.
- **Driver page.** `/driver.html` (`public/driver.html`): Pi or email sign-in, then car type, model, colour, plate, licence, and an online switch that publishes the driver position. Backed by `netlify/functions/driver.mts` (`/api/driver/profile`, `/api/driver/location`, `/api/driver/status`), scoped to the signed-in captain.
- **Customer-facing taxi feed.** `netlify/functions/captains.mts` (`/api/captains/nearby`): online captains only, positions refreshed in the last 10 minutes, coordinates rounded to ~110 m, no plate numbers or identities in the response.
- **No migration needed.** The driver profile and positions use the existing `vehicles` and `captain_status` tables from `20261028021132_create_taxipic_schema`.
- **Legal pages exist.** `public/privacy.html` and `public/terms.html` are now real pages linked from the footer of every page. Both are clearly marked as drafts that still need legal review.
- **Accessibility.** Clickable `div` elements are keyboard reachable (`role`, `tabindex`, Enter/Space), status lines announce with `aria-live`, focus outlines are visible, and the page no longer clips content (`overflow: hidden` removed from `body`).
- **Links fixed.** CI badges point at the real repository, the footer links to privacy, terms and the driver page, and `public/_redirects` serves `/.well-known/stellar.toml` from `stellar.toml`.
- **`CNAME` removed again.** It had been re-added; it pins a GitHub Pages custom domain while the app is deployed on Netlify. Re-add it only if Pages hosting is used again.

Tests: `npm test` covers the new account, driver and map contracts in `tests/driver-profile.test.mjs`.
