# Taxipic

<p align="center">
  <img src="public/taxipic-logo.svg" alt="Taxipic application logo" width="220">
</p>

<p align="center"><strong>Ride-hailing · Delivery · Local commerce · Pi Network</strong></p>

<p align="center">
  <a href="https://github.com/helloinn/helloinn.github.io/actions/workflows/ci.yml"><img src="https://github.com/helloinn/helloinn.github.io/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="https://taxipic.netlify.app"><img src="https://img.shields.io/badge/Production-taxipic.netlify.app-ffcc33" alt="Production site"></a>
</p>

> If you push this project to a different repository, change `helloinn/helloinn.github.io` in the two CI badge links above to your own `owner/repo`, otherwise the badge shows a 404.

Taxipic is a Pi-enabled local services platform with customer, driver and merchant workflows. The provider marketplace gives each merchant an independent business profile and category-specific catalog.

| Area | Technology |
|---|---|
| Production URL | https://taxipic.netlify.app |
| Hosting | Netlify |
| Frontend | Vite, HTML/CSS/JavaScript, Leaflet |
| Pi integration | Pi SDK 2.0 and Pi Platform API v2 |
| Backend | Netlify Functions (TypeScript) |
| Database | Netlify Database / PostgreSQL with Drizzle ORM |
| Blockchain | Pi Network Horizon via `@stellar/stellar-sdk` |

## Product capabilities

- **Pi sign-in** — Pi SDK authentication, server-side identity verification and app sessions.
- **Email accounts** — customer and taxi-driver signup with scrypt-hashed passwords and a server-side confirmation email.
- **Taxi and delivery foundation** — location-aware dispatch and captain workflows.
- **Customer map** — the customer sees their own position and only real, currently-online taxis; when no captain is online the map says so instead of showing demo cars.
- **Driver page** — `/driver.html`: car type, model, colour, plate and licence plus an "online" switch that publishes the driver position.
- **Provider marketplace** — independent merchant profiles, provider-owned catalogs and availability controls.
- **Business-specific templates** — restaurants, supermarkets, groceries, juice shops, bakeries, pharmacies, fashion, electronics, salons, barbers, laundry, home services, auto services, florists, bookstores and general providers.
- **Pi payments** — server-side payment approval/completion and App-to-User payout support. Live payments require correctly configured network-specific credentials and wallets.
- **Rewards and subscriptions** — XP, reputation and subscription foundations.

## Provider portal

Open **https://taxipic.netlify.app/provider-portal.html** after the provider portal has been deployed, or run it locally through Netlify Dev.

Each provider can:
1. Sign in using Pi Browser.
2. Create or update one business profile.
3. Select a business category and its matching catalog template.
4. Maintain products or services, Pi prices, units, stock and availability.
5. Manage only records owned by their authenticated account.

Provider API routes:
- `GET /api/provider/catalog`
- `PUT /api/provider/profile`
- `POST /api/provider/items`
- `PATCH /api/provider/items/:id`
- `DELETE /api/provider/items/:id`

All provider endpoints require an authenticated app session. Catalog mutations are scoped to the signed-in merchant.

## Accounts, driver profile and the customer map

**Signup and sign-in** (`/` on the home page, "إنشاء حساب" / "تسجيل الدخول"):

- any person can create a **customer** account, and any taxi owner/driver can create a **taxi driver** account; the role is chosen with the two buttons above the form;
- the form only offers the two self-service roles. A signup request asking for `MERCHANT` or any other role is rejected by the server;
- passwords are stored as scrypt hashes (`server/auth.ts`), never as plain text and never emailed;
- a confirmation email is sent **server-side** (`server/email.ts`). The browser no longer posts personal data to EmailJS;
- if no email provider is configured the account is still created and the API honestly returns `confirmationEmail.sent = false`, and the page says the confirmation email was not sent.

Account API routes:

- `POST /api/account/register` — `{ name, email, password, role }` with `role` in `CUSTOMER | TAXI_CAPTAIN`
- `POST /api/account/login` — `{ email, password }`
- `POST /api/account/logout`
- `GET /api/account/me`

**Driver page** (`/driver.html`) — the taxi driver signs in (Pi or email/password), then saves:

- car type (`CAR`, `MOTORCYCLE`, `BICYCLE`), model, colour, plate number and licence number (stored in the existing `vehicles` table, category `TAXI`);
- the live position and the online switch (stored in the existing `captain_status` table).

Driver API routes (require a `TAXI_CAPTAIN` session; a driver can only read and write their own record):

- `GET /api/driver/profile`
- `PUT /api/driver/profile` — `{ transportType, modelInfo, color?, plateNumber?, licenseNumber? }`
- `PUT /api/driver/location` — `{ location: { lat, lng }, isOnline }`
- `PUT /api/driver/status` — `{ isOnline }`

**Customer map** (`map.js`) — shows the customer position from the browser GPS and the taxis returned by:

- `GET /api/captains/nearby?lat=..&lng=..&radiusKm=..` (requires a session)

That endpoint returns only captains that are online **and** whose position was refreshed in the last 10 minutes, with coordinates rounded to about 110 m. Plate numbers and driver identity are never included. **There is no demo or fake taxi data anywhere in the frontend**: if no captain is online, the map displays an explicit empty-state message.

## Google Maps (and the automatic fallback)

`map.js` has two providers behind one behaviour:

1. **Google Maps** when `VITE_GOOGLE_MAPS_API_KEY` is set **at build time**;
2. **Leaflet + OpenStreetMap** otherwise, or if the Google script fails to load, or if Google rejects the key (`window.gm_authFailure`). The page then prints "الخريطة: خريطة بديلة" so nobody wonders why the style changed.

Setup, in order:

1. Google Cloud Console: create a project, enable **billing** (Google will not serve tiles without it), then enable **Maps JavaScript API** (and **Places API** if you want address search later).
2. Credentials -> API key -> *Application restrictions* = **Websites**: `https://taxipic.netlify.app/*` and `http://localhost:5173/*`. *API restrictions* = only the two APIs above.
3. Netlify -> Site configuration -> Environment variables -> `VITE_GOOGLE_MAPS_API_KEY = <your key>`, then redeploy (Vite inlines the value during the build, so a redeploy is required).
4. Local: copy `.env.example` to `.env`, fill the value, `npm run build`.

About the key: a Google Maps **browser** key is public by design, it ships in the JS bundle. That is not a leak to hide, it is a key to restrict by referrer and API. Do not put a server key, a service-account JSON or a Pi secret anywhere in the frontend.

Without a key the app is fully usable: the Leaflet map does the same job (position, pickup, destination, nearby taxis).

**Pickup and destination** — on the map view the customer can tap the pickup row or the destination row and then tap the map, or press "تحديد موقعي" to use the browser GPS as the pickup. Both points are shown as coordinates, the straight-line distance is displayed as approximate, and the real price always comes from the server (below). Tapping the map with no row selected sets the destination.

**Ride requests** (Bolt-like, real dispatch, no invented drivers):

- `POST /api/rides/estimate` — `{ pickup: {lat,lng}, dropoff: {lat,lng}, vehicleType? }` -> server pricing from `server/pricing.ts`
- `POST /api/rides/request` — creates the ride (`orders_and_rides`, status `SEARCHING`) and hands it to `dispatchJob()` in `server/dispatch.ts`
- `GET /api/rides/:id` — poll your own ride
- `POST /api/rides/:id/cancel` — cancel while nobody accepted

If no captain is online the ride stays `SEARCHING` and the page says exactly that; it never claims a driver accepted. All four routes need a signed-in session.

The driver page (`/driver.html`) also has a map: the driver presses "أظهر موقعي على الخريطة وأكّده", drags or taps the pin to correct an inaccurate GPS fix, and that corrected point is what goes online. That page is static (copied from `public/`), so it always uses the Leaflet layer.

The driver profile needs **no new migration**: `vehicles`, `captain_status` and their unique indexes already exist in `netlify/database/migrations/20261028021132_create_taxipic_schema/migration.sql`.

## Local development

**Requirements:** Node.js 22.13+ and npm.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

For a local frontend plus Netlify Functions, use the Netlify CLI:

```bash
npx netlify dev
```

Configure the local database connection and development-only credentials through your local environment. Never commit `.env` files, API keys, access tokens, wallet seeds or private keys.

## Database migrations

Migration files are versioned in `netlify/database/migrations/`.

The provider marketplace migration is:

```text
netlify/database/migrations/20261109094312_provider_marketplace.sql
```

Before applying a migration:
1. Confirm the target database and environment.
2. Take and verify a restorable database backup.
3. Apply the SQL using the database migration workflow configured for the target Netlify site. If your deployment exposes a direct PostgreSQL connection, the equivalent controlled command is:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f netlify/database/migrations/20261109094312_provider_marketplace.sql
```

4. Verify the new columns and indexes, then run the provider portal smoke tests.
5. Never apply a production migration using Testnet credentials or an unverified database URL.

Do not manually edit an already-applied migration. Add a new numbered migration for subsequent schema changes.

## Pi Testnet and Mainnet release path

Pi Developer Portal binds an app to the network selected when that app is created. The network cannot be changed later. Maintain **two separate Pi Developer Portal apps**:

- **Testnet app:** development, QA and payment-flow testing with Test-Pi.
- **Mainnet app:** production release, connected to the production URL and production app wallet.

Recommended release sequence:

1. Register/configure the Testnet app and a distinct development URL.
2. Configure Testnet app credentials and a dedicated Testnet app wallet in the development deployment.
3. Complete authentication, U2A payment, A2U payout, cancellation, retry, database and provider-isolation tests.
4. Back up production data and apply reviewed migrations to the intended database.
5. Register/configure the separate Mainnet app in Pi Developer Portal. Verify the app URL and validation file there.
6. Configure the Mainnet Server API Key and Mainnet app wallet only in the production secret store. Do not reuse Testnet credentials.
7. Verify wallet ownership, balances, payment limits, server logs, rollback/incident procedures and Pi app approval requirements.
8. Run a controlled low-value production smoke test only after explicit operator approval.

**Important:** the code being Mainnet-capable does not mean the app is approved, deployed, funded or ready to process live Pi. Mainnet activation requires the separate Mainnet app registration, correct production secrets/wallet, production database and a verified deployment.

## Environment secrets

Set secrets in Netlify environment configuration, not in source control.

| Variable | Purpose |
|---|---|
| `PI_API_KEY` | Pi Platform server API key |
| `PI_WALLET_PRIVATE_SEED` | App wallet seed used for App-to-User payments |
| `DATABASE_URL` | PostgreSQL connection, only if required by the configured database runtime |
| `RESEND_API_KEY` | Optional. Transactional email provider key used for signup confirmation emails |
| `TAXIPIC_EMAIL_FROM` | Optional. Verified sender, for example `Taxipic <no-reply@yourdomain.com>`. Confirmation email is skipped until both email variables are set |

Use different values and wallets for Testnet and Mainnet deployments. Never place private seeds in browser code, README files, issue comments or CI logs.

## Deployment checks

See [Netlify and Vercel deployment troubleshooting](docs/DEPLOYMENT_CHECKS.md) for the distinction between source-code CI failures, Netlify site configuration, and Vercel authorization checks.

## Developer test plan

See:
- [Provider portal test plan](docs/PROVIDER_PORTAL_TEST_PLAN.md)
- [Testnet-to-Mainnet release checklist](docs/MAINNET_RELEASE_CHECKLIST.md)

GitHub Actions type-checks the server/database TypeScript, runs the automated Node test suite and builds the production frontend on pushes and pull requests. Passing CI is necessary, but does not replace live Pi Browser, database migration or payment testing.

## Pi configuration

- Production app URL: `https://taxipic.netlify.app`
- Validation file: `https://taxipic.netlify.app/pi-app-validation.txt`
- Static source: `public/pi-app-validation.txt`

Verify that the URL registered in each Pi Developer Portal app matches its own deployment. The Testnet app must use its separate development URL.

## Security and legal

- Never expose `PI_API_KEY` or wallet private seeds to the client.
- Keep production and Testnet databases, secrets and app wallets isolated.
- Do not treat Test-Pi as real value.
- Review [Privacy policy](privacy.md) and [Terms of service](terms.md) before public launch.
