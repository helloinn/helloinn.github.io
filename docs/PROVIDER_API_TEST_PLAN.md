# Provider API — QA Test Plan

This plan covers the authenticated `/api/provider/*` routes. The browser portal page at `/provider-portal.html` was removed, so there is no UI scenario left to test; the API stays live for the backend and for any future client.

## Test environment

- Use a dedicated Pi Testnet Developer Portal app and a non-production deployment.
- Use a disposable test database with migration `20261109094312_provider_marketplace.sql` applied.
- Use two different Pi test accounts: Provider A and Provider B.
- Do not use production API keys, wallet seeds, customer data or live Pi.

## Automated checks

Run:

```bash
npm ci
npm run typecheck
npm test
npm run build
```

The provider regression tests verify that the provider category registry, schema/migration and owner-scoped update/delete queries remain aligned.

## Manual end-to-end scenarios

### 1. Authentication and session
- Authenticate as Provider A against the Testnet app and obtain an app session.
- Confirm a valid app session is created only after the server verifies the Pi access token.
- Try opening the API without a session; it must return an authentication error.
- Try an expired/invalid session; it must not reveal a catalog.

### 2. Business profile and templates
- Create a profile for each supported category: restaurant, supermarket, grocery, juice shop, bakery, pharmacy, fashion, electronics, beauty salon, barber, laundry, home services, auto service, flowers, bookstore and other.
- Verify the expected template key is returned for the chosen category.
- Save valid latitude/longitude boundaries and reject out-of-range values.
- Update the profile and confirm the same provider profile is updated rather than duplicated.
- Verify logo/cover URLs are optional and use HTTPS.

### 3. Catalog lifecycle
- Add a product with a positive Pi price, category, unit, SKU and optional stock.
- Add a service for a service-oriented provider.
- Re-request the catalog and confirm the saved items persist.
- Update item title, price, details, stock and availability.
- Disable an item and confirm it remains in the catalog but is unavailable.
- Delete an item and confirm it is removed.
- Reject zero/negative prices, invalid stock, malformed options and oversized input.

### 4. Provider isolation (critical)
- Create a profile and items for Provider A and Provider B.
- Authenticate as Provider A and attempt to PATCH or DELETE Provider B's item ID.
- The API must return not found/denied and must not alter Provider B's record.
- Confirm GET catalog returns only the current provider's profile and items.

## Acceptance criteria

- Automated tests and production build pass.
- The migration is applied to the test database and schema checks pass.
- All supported provider categories can create and reload a profile.
- Provider A cannot read, update or delete Provider B's catalog.
- No real Pi payment or payout is triggered by provider profile/catalog tests.
- Test evidence (commit, workflow run, database migration result and API responses) is attached to the pull request before merge.
