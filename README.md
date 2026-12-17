# Technologist Academy Node Service Template

## Best sellers and product details

- `GET /products/best-sellers` returns up to 12 products ranked by total positive
  units in active order items. Cancelled, canceled, and refunded orders are
  excluded case-insensitively, as are Stripe orders awaiting payment; other
  statuses, including pending, count.
  Rankings are all-time, with ascending product ID breaking ties. No qualifying
  orders returns `[]`; unsold products are never substituted.
- `GET /products/:productID` returns a product, `400` for an invalid positive
  integer ID, or `404` for a missing product.

A starter repository for building Node.js HTTP services in the Technologist Academy.

This provides an Express service with TypeScript, a production build, Biome linting, and Vitest tests. `GET /health` returns service status and the current UTC timestamp. 

## Authorization

Bearer tokens identify the caller and are rejected if the account was deleted;
services check the current database role for
admin operations. `GET /customers`, `POST /customers`, `DELETE /customers/:id`,
`GET /products/admin`, `POST /products`, `PATCH /products/:id`, disabled
`DELETE /products/:id`, and `GET /orders/admin` require an admin. A customer
may also `PATCH /customers/:id` for their own ID; admins may update any account.
Orders, baskets, reviews and Stripe checkouts use the caller's customer ID.

Previously unauthenticated routes retained as public by design: `POST /login`,
`POST /register`, `GET /health`, `GET /health/ready`, `GET /products`,
`GET /products/category`, `GET /products/categories`,
`GET /products/best-sellers`, `GET /products/:productID` and
`GET /products/:productID/in-stock`. No new login requirement was added to
these routes. `POST /stripe/webhook` does not use a bearer token; it verifies
Stripe's signature. No previously unauthenticated privileged routes were found;
all authenticated routes now reject deleted accounts' otherwise-valid tokens.

`POST /register` returns the same HTTP 202 response for valid requests whether
the email is new or already registered. It does not issue a token; users sign in
separately. Email uniqueness remains enforced by the database.

## Requirements

| Tool | Version | Notes |
| --- | --- | --- |
| [nvm](https://github.com/nvm-sh/nvm) | latest | Required. Manages your Node version per project. |
| Node.js | 22 | Pinned in [.nvmrc](.nvmrc). Install it with nvm, not with a system installer. |
| npm | 10+ | Ships with Node 22. |

Install nvm, then from the repository root run:

```sh
nvm install   # reads .nvmrc and installs Node 22
nvm use       # switches this shell to Node 22
```

Run `nvm use` every time you open a new terminal in this project, or configure your shell to do it automatically. Using a different Node version may cause confusing build failures.

Verify you are on the right version:

```sh
node -v   # should print v22.x.x
```

## Quick start

```sh
nvm use
npm ci             # install exact dependency versions from package-lock.json
cp .env.example .env
npm run dev        # start the service with hot reload
```

Then in another terminal:

```sh
curl http://localhost:3000/health
# {"status":"UP","time":"2026-10-15T12:00:00.000Z"}
```

Use `npm ci` rather than `npm install`. It installs the exact versions recorded in `package-lock.json`, so everyone on the team runs identical dependencies. Use `npm install` only when you are deliberately adding or upgrading a package.

## Google sign-in

Google sign-in is enabled when all three backend variables are configured:
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI`. Register
the exact redirect URI `https://<frontend-host>/auth/google/callback` (or
`http://localhost:3001/auth/google/callback` for local development) in the
Google OAuth client. Keep the client secret only in the backend environment.
The frontend also needs `GOOGLE_CLIENT_ID` and the same `GOOGLE_REDIRECT_URI`.
Existing password accounts are linked only after the account owner confirms
their password; matching email addresses never link accounts automatically.
`POST /auth/google/link` requires an authenticated session and the account's
current `password` in addition to the Google authorization fields.
The Google identity table and nullable password column are created by the
checked-in Prisma migration.

## Secret scanning

The [Secret scanning workflow](.github/workflows/gitleaks.yml) runs Gitleaks
on every opened, reopened, or updated pull request. It scans all commits unique
to the pull request, not just the final files, and fails if a secret is detected.
Findings are redacted in the job logs. No Gitleaks license secret is required.

## Logging

The backend writes structured JSON logs to the console.
Each request uses its incoming `X-Correlation-ID` or a generated UUID, and
returns the ID in the response header. Logs outside a request use
`no-correlation-id`. Do not include secrets or sensitive personal data in logs.

To also send logs to Application Insights, set
`APPLICATIONINSIGHTS_CONNECTION_STRING` in the local `.env` or the deployed
environment. Without it, Application Insights is disabled and console
logging continues. `LOG_LEVEL` controls the minimum logged severity and
defaults to `info`. Container console logs and Application Insights traces
can both appear in the linked Log Analytics workspace; avoid counting both
as separate events in alerts.
On shutdown, the backend flushes Application Insights and waits for queued
console logs before exiting.

### Admin audit events

Admin-only service actions emit structured `admin_audit` events for successes,
denials and failures, including admin-only reads. Events contain the action,
outcome, actor ID and target ID when known, timestamp and correlation ID; they
never include request bodies, passwords or error details. Failed HTTP requests
reaching an audited route are recorded when identifiable as admin-only.
Malformed JSON rejected before routing is not audited.
For customer updates, an unauthenticated request or an invalid target ID cannot
be distinguished from a self-service attempt and is not classified as an admin
event. Customer self-service actions are never audit logged, even for admins.

Audit events go to the console and, when configured, Application Insights.
They are emitted regardless of `LOG_LEVEL`; configure external collection and
retention as needed, since application logs are not a transactional audit store.
The existing general HTTP request log is separate from admin audit events.

## Customer, product, and order IDs

Customer records use `customerID` and product records use `productID`, including
API responses from `/customers`, `/products`, and
`/products/category`. Clients must use these fields instead of `id`. JWT subjects
still contain the numeric customer ID as a string.

The Prisma schema also defines:

- `Order`: `orderID`, `customerID`, `status`, `date`, and `type`. Each order belongs
  to a customer. `status` and `type` are required strings; `date` defaults to the
  creation time.
- `ProductOrder`: `ProductID`, `OrderID`, and `Quantity`. The product/order pair is
  the composite primary key, allowing one quantity per product in each order.
- `BasketEntry`: `customerID`, `productID`, and `quantity`, with the customer/product
  pair as its composite primary key.

The ID migration renames existing columns without replacing their values.
Existing basket relationships are preserved.
Apply pending migrations to the intended database and regenerate the client:

```sh
npx prisma migrate deploy --config prisma7.config.ts
npx prisma generate --config prisma7.config.ts
```

### Order stock validation

`POST /orders` requires an `Authorization: Bearer <accessToken>` header and a JSON
body containing `type`, for example `{"type":"delivery"}`.
New orders always start with status `pending`; a submitted `status` is ignored.
The customer ID comes from the token.
Products and quantities come directly from that customer's stored basket;
client-supplied `customerID` and `orderItems` fields are ignored.

An empty basket returns `400 Bad Request` with `{"error":"Basket is empty"}`.
The basket is read, stock is deducted, the order and its items are created, and that customer's
basket is cleared in one serializable transaction. Failed checkout leaves the
basket intact; failure to clear the basket rolls back order creation too.
Concurrent checkout conflicts fail rather than creating duplicate orders.

The endpoint checks each basket product against its current stock before
creating the order or its items. Quantities for repeated product IDs are added
together for this check. A quantity equal to available stock is allowed.
Insufficient stock returns `409 Conflict` with
`{"error":"Insufficient stock","productIDs":[7]}`, identifying the first product
that exceeds available stock. No order is created on failure.

Stock deductions use conditional updates so stock cannot fall below zero.
All deductions, order creation and basket clearing commit or roll back together.
Serialization conflicts return `409 Conflict` asking the client to retry checkout.

All `/orders` routes require a Bearer token. `GET /orders` lists only the signed-in
customer's orders. Reading, updating or deleting an individual order is scoped to the
token customer ID and returns `404` when that customer does not own it.
Ownership cannot be changed through order updates.

The optional PostgreSQL checkout tests exercise actual rollback and concurrent
checkout behaviour. To run them, set `TEST_DATABASE_URL` to a dedicated test
database and apply the Prisma migrations before running:

```sh
DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy --config prisma7.config.ts
npm test -- test/order_checkout_postgres.test.mjs
```

Fixtures and cleanup use Prisma Client with generated IDs and unique emails.
Only records created by the tests are removed; existing records are not truncated.
Prisma query extensions inject failures to verify transaction rollback without
SQL triggers. Without `TEST_DATABASE_URL`, these integration tests are skipped.
Do not point it at a production database.

The SQL injection login tests also use `TEST_DATABASE_URL`. Run them after
applying the migrations as above:

```sh
npm test -- test/sql_injection_login.test.ts
```

The HTTP test checks input validation. The PostgreSQL test exercises the real
customer lookup with SQL-like input, even when that input bypasses validation.
It is skipped when `TEST_DATABASE_URL` is unset.

### Local Stripe test checkout

Stripe Checkout is disabled by default and accepts **test keys only**. Local
mode (the default) requires a loopback frontend origin and PostgreSQL host.
Do not use this implementation for live payments. Stripe Tax is not enabled.

Apply the migrations to a **dedicated local test database**, not a shared or
deployed database, and regenerate Prisma Client. Configure these environment
variables privately for the backend:

```text
STRIPE_CHECKOUT_ENABLED=true
STRIPE_SECRET_KEY=<sandbox restricted API key>
STRIPE_WEBHOOK_SECRET=<Stripe CLI webhook signing secret>
STRIPE_FRONTEND_ORIGIN=http://localhost:3101
DATABASE_URL=<dedicated local PostgreSQL connection URL>
PORT=3100
```

This checkout has a private, ignored `.env.stripe.local` file for those values.
Create a restricted key in the selected Stripe sandbox with Checkout Sessions
write and Payment Intents read access. Never commit keys or paste them into
chat. The Stripe CLI must be signed into the same sandbox. Run
`stripe listen --events checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed --forward-to localhost:3100/stripe/webhook`
and put its printed signing secret in `STRIPE_WEBHOOK_SECRET`; do not share that
secret. Keep the listener running while testing.

Start the backend from this directory:

```sh
set -a
source .env.stripe.local
set +a
npm run dev
```

Configure and start the frontend as described in its README.

Checkout reserves stock and snapshots server-side prices in GBP. The basket is
cleared when the reservation is created. A verified webhook marks the order paid;
returning to the website alone does not. Expired or explicitly cancelled
sessions, and asynchronous payment failures, release stock and return still-visible
items to the basket without overwriting subsequent basket changes.
New Stripe sessions display the sandbox disclosure and test-card instructions on
the hosted payment page. Their cancellation return URLs include a checkout-specific
HMAC token derived from the webhook secret. The authenticated status endpoint
returns the expected token so the frontend can verify the return before
automatically submitting its same-origin cancellation form. Unsigned or older
return links retain manual cancellation, and GET requests do not cancel orders.
Creation returns `{ url, checkoutID }` so the frontend can track its own tab's
checkout. Authenticated `POST /stripe/checkout/:id/resume` retrieves the same
session, or reconciles a completed/expired session instead of returning a stale
payment link. Cancellation checks Stripe first: a payment already completed or
processing is reconciled and reported as a conflict, never falsely reported as
cancelled. Order responses include only the checkout ID/state needed for recovery
controls, not its Stripe session ID.
A card decline can be retried in Stripe, so its reservation remains until the
session is cancelled or expires. The backend periodically reconciles unfinished
session creation requests and Stripe session states while it is running. It keeps
stock reserved while an asynchronous payment is still processing. If an
uncertain session cannot be recovered, the reservation remains in place and the
failure is logged for investigation. Creation parameters are stored before
contacting Stripe and replayed unchanged with the original idempotency key.
For older reservations without saved parameters, or retries past 23 hours, the
backend searches existing Stripe sessions by checkout ID instead of creating a
new session. Missing or ambiguous matches require manual investigation; do not
release stock until the Stripe payment outcome is confirmed. A secret rotation
can make an older return token invalid, in which case use manual cancellation.

Hiding a product expires its open unpaid checkout sessions before the product
is hidden. A checkout being created or a payment processing blocks hiding; retry
after it resolves. Stripe failures also block hiding. Some sessions may already
have expired if a later session prevents the update, leaving the product visible.

Orders belonging to Stripe checkouts cannot be changed or deleted through the
legacy order endpoints. When Stripe checkout is enabled, creating an order
through `POST /orders` is blocked. Run the integration tests with a dedicated
database using `TEST_DATABASE_URL` as described above; they do not send
payments to Stripe.

Administrators must cancel active Stripe checkouts before deleting their
customer account. Completed and cancelled Stripe checkout records are removed
with the customer's orders.

### Hosted dev sandbox checkout

The same checkout can run on the Azure dev site without taking real payments.
Keep the test key and webhook checks enabled. In addition to the checkout
settings above, configure:

```text
STRIPE_CHECKOUT_MODE=dev
STRIPE_FRONTEND_ORIGIN=<exact HTTPS frontend origin, without a trailing slash>
STRIPE_DEV_DATABASE_HOST=<exact dev PostgreSQL hostname>
DATABASE_URL=<dev PostgreSQL URL with sslmode=verify-full>
```

Dev mode rejects a different database host, host/address query overrides,
non-PostgreSQL URLs and an HTTP frontend. Localhost is not accepted in dev
mode. Other mode names are rejected.

The backend stays private. Register the public frontend's `/stripe/webhook`
URL in the same Stripe sandbox. The frontend relays the unmodified payload and
signature here; the backend still verifies the signature and rejects live
events. Use the signing secret for that registered endpoint, not the Stripe
CLI listener's secret. Store the restricted sandbox key and signing secret in
Azure Key Vault.

Before enabling checkout, check migration status and apply committed migrations
using `npx prisma migrate status --config prisma7.config.ts` and
`npx prisma migrate deploy --config prisma7.config.ts` against the intended dev
database. Do not use `db push --force-reset` or seed shared data. Follow the
infrastructure README for the rollout order.

### Product seed

The configured Prisma seed inserts the sample products from `scripts/seed.ts`.
Each product has a unique, stable `seedKey`; rerunning the seed inserts missing
keys without changing existing product names, prices, quantities or visibility.
The operation is transactional and concurrent runs cannot insert the same key
twice. A removed seeded product is recreated on the next run.

The runtime image applies migrations at startup, then runs the product seed only
when `SEED_PRODUCTS_ON_START=true` (default `false`). A seed failure prevents
the application starting and is reported in container logs. Restore database
access or resolve the reported conflict before restarting; partial inserts roll
back. Invalid flag values also prevent startup.

The telescopic fork image is served by the frontend. Deploy the frontend image
asset before seeding that product so its image is available to customers.

The database integration test requires a local PostgreSQL account allowed to
create temporary databases. It creates and removes its own randomly named test
database and refuses non-local hosts:

```sh
TEST_SEED_DATABASE_URL=postgresql://user:password@localhost:5432/postgres \
  npx vitest run test/product_seed.integration.test.mjs
```

For the container startup integration test, also set `TEST_SEED_IMAGE` to a
built backend image and `TEST_SEED_POSTGRES_CONTAINER` to the local PostgreSQL
container used by that URL. The test joins its network namespace and expects
PostgreSQL to listen on port 5432 there:

```sh
TEST_SEED_DATABASE_URL=postgresql://user:password@localhost:5432/postgres \
  TEST_SEED_IMAGE=team-c-backend \
  TEST_SEED_POSTGRES_CONTAINER=local-postgres \
  npx vitest run test/product_seed_container.integration.test.mjs
```

Before enabling in either environment, inspect the existing products and review
the intended mapping to seed keys in `scripts/seed.ts`. Assign keys only to
confirmed matching records; never match solely on automatically generated
product IDs, which can differ between environments. The seed fails if a missing
key has a name matching an existing, differently keyed product. Renamed or
deleted products cannot be automatically reconciled, so a manual review is
essential to avoid duplicates or recreating a deliberately deleted product.
Back up and reconcile the data before enabling, particularly in production.
The shared migration adds a nullable unique `seedKey` column in both databases,
even while startup seeding is disabled.

After applying migrations and generating Prisma Client, the seed can also be
run explicitly against the configured database:

```sh
npx prisma db seed --config prisma7.config.ts
```

The separate `npx tsx src/seed.ts` command creates sample orders for development.
It requires an existing customer and two products.
Each run adds three new orders; it does not replace or deduplicate previous
samples. All sample orders and their product links are inserted in one
transaction. Only run this against a development database.

## Current customer name

After signing in with `POST /login`, a successful response has this shape:

```json
{ "success": true, "token": "YOUR_TOKEN" }
```

Send the returned `token` to `GET /me` in the `Authorization` header:

```sh
curl http://localhost:3000/me \
  -H "Authorization: Bearer YOUR_ACCESS_TOKEN"
```

The API verifies the token's signature and expiry, then uses its `sub` customer ID
to look up the customer's current name. A successful response contains only:

```json
{ "firstName": "Alex", "lastName": "Smith" }
```

Missing, invalid, or expired tokens, and tokens for customers that no longer
exist, receive `401 Unauthorized`. Set a strong, non-empty `JWT_SECRET` on the
backend, matching the secret used to issue login tokens. Never expose it to the
frontend.

## Making it your own

After clicking **Use this template** on GitHub and creating your own repository:

1. Clone your new repository and run the quick start steps above.
2. Update the identity fields in [package.json](package.json):
   - `name` — your service name in kebab-case, e.g. `booking-service`
   - `description` — one line describing what your service does
   - `author` and `license`
   - `version` — reset to `0.1.0` if you prefer to start fresh
3. Replace this README with documentation for your own service.
4. Update `PORT` in [.env.example](.env.example) if your service should default to a different port, and keep it in sync with your own `.env`.
5. Delete or replace the sample `/health` route once you have real endpoints — though keeping a health check is good practice for deployments.

Never commit your `.env` file. It is already listed in [.gitignore](.gitignore); `.env.example` is the committed template that documents which variables are needed.

## Scripts

| Script | Command | What it does |
| --- | --- | --- |
| `npm run dev` | `tsx watch src/index.ts` | Runs the service from TypeScript source and restarts on file changes. Use this while developing. |
| `npm run typecheck` | `tsc` | Checks types without emitting files. |
| `npm run build` | `tsc` then `esbuild` | Type-checks, then bundles the service into `dist/index.js` for production. |
| `npm start` | `node dist/index.js` | Runs the built output. Requires `npm run build` first. |
| `npm test` | `vitest run` | Runs all tests in `test/`. |
| `npm run test:ui` | `vitest --ui` | Opens the local Vitest test dashboard. |
| `npm run test:coverage` | `vitest run --coverage` | Generates reports in `coverage/`; requires 100% statements, branches, functions, and lines across `src/`. |
| `npm run lint` | `biome check .` | Checks formatting, imports, and lint rules without changing files. |
| `npm run lint:fix` | `biome check --write .` | Applies safe automatic lint and formatting fixes. |

`npm ci` installs Husky hooks through the `prepare` script. The pre-push hook runs `npm run lint` and blocks the push on failure. Run `npm run lint:fix`, review the changes, and rerun lint before pushing. Hooks can be bypassed locally, so CI checks are required as well.

Tests use Vitest, with an HTTP test for the health endpoint and mocked startup, port validation, and shutdown tests. No manually running service or browser binaries are required. Test discovery and source coverage thresholds are configured in `vitest.config.ts`.

## Continuous Integration

Backend CI runs on pull requests targeting `main` or `master`, and on pushes to either branch (including merges). The `Backend Checks` job installs locked dependencies, builds, lints, and runs tests with enforced 100% coverage. Coverage reports are uploaded as a workflow artifact.

To block merges when checks fail, a repository administrator must configure GitHub **Settings > Rules > Rulesets** (or branch protection) for the default branch:

- Require a pull request before merging.
- Require status checks to pass, selecting `Backend Checks` after its first workflow run.
- Require the branch to be up to date before merging and prevent bypasses as appropriate for the team.

Committing a workflow alone does not enforce merge protection. GitHub must run the workflow successfully before its check can be selected. The frontend repository needs its own corresponding workflow; this repository contains only the backend.

## Project structure

```
.
├── src/
│   ├── index.ts          # entry point: config, server startup, shutdown
│   └── app.ts            # builds the Express app and registers routes
├── .env                  # your local secrets and config (not committed)
├── .env.example          # template listing required env variables
├── .github/              # GitHub configuration
├── .gitignore            # files git should ignore
├── .npmrc                # pins the public npm registry for this project
├── .nvmrc                # the Node version this project uses
├── package.json          # project metadata, scripts and dependencies
├── package-lock.json     # exact dependency versions, committed
└── tsconfig.json         # TypeScript compiler and type-checking options
```

Generated folders — `node_modules/` and `dist/` — are ignored by git and safe to delete and regenerate.

### Why `app.ts` and `index.ts` are separate

[src/app.ts](src/app.ts) creates and configures the Express app but never starts listening. [src/index.ts](src/index.ts) reads configuration and starts the server. Keeping those responsibilities separate makes route registration independent from server startup.

## Adding a new route

Say you want a `GET /bookings` endpoint.

**1. Create the router** in `src/controllers/bookings.ts`:

```ts
import { Router, type Request, type Response } from 'express'

export const bookingsRouter = Router()

bookingsRouter.get('/', (_req: Request, res: Response) => {
  res.json({ bookings: [] })
})
```

**2. Register it** in [src/app.ts](src/app.ts):

```ts
import { bookingsRouter } from './controllers/bookings'

// inside createApp(), before `return app`
app.use('/bookings', bookingsRouter)
```

Imports do not need a `.js` extension — this project is configured for bundler-style module resolution.

**3. Verify:**

```sh
npm run typecheck
npm run build
```

If your route reads a JSON request body, add `app.use(express.json({ limit: '100kb' }))` in `createApp()` before your routes.

### Customer routes

[src/controllers/customer_controller.ts](src/controllers/customer_controller.ts) exports
`createCustomerRouter(customerService)`, mounted at `/customers` in
[src/app.ts](src/app.ts). The controller is created once per router, not per request.

- `GET /customers` returns customer IDs, first names, last names, and emails, never passwords.
- `POST /customers` delegates to the existing customer creation handler.

These routes currently have no authentication or authorization middleware. Restrict
access to the customer listing before exposing customer data publicly.

## Configuration

Environment variables are loaded from `.env` by [dotenv](https://github.com/motdotla/dotenv) at startup.

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | yes | Port the service listens on. The service exits at startup if it is missing or invalid. |

The server binds to `0.0.0.0` so it is reachable from outside a container. Add new variables to both your `.env` and [.env.example](.env.example).

## Troubleshooting

### Docker builds

From the backend directory:

```sh
docker build -t team-c-backend .
docker build -f Dockerfile.dev -t team-c-backend:dev .
docker run --rm --init -p 3000:3000 --env-file .env team-c-backend
```

Set `PORT=3000` in the runtime environment and provide `DATABASE_URL` and
`JWT_SECRET`. A database running in another Compose service must be addressed by
its service name, not `localhost`.

Compose runs a separate one-shot `db-init` service using the development image.
It waits for PostgreSQL to be healthy, then runs `prisma db push` and
`prisma db seed` with `prisma7.config.ts`. The backend starts only after both
commands succeed. Backend restarts do not rerun database setup.

Initialization happens against a running database, not during the image build.
No destructive `--accept-data-loss` flag is used. The product seed skips
existing keys, but existing unlinked products must first be reconciled.
Use Compose initialization only with a development database.

If Prisma reports `unable to get local issuer certificate` on a company network,
the container may not trust the company's HTTPS inspection CA (for example,
Zscaler), even though the host does. Obtain the approved CA bundle in PEM format
from IT or export the already-trusted root and intermediate CA certificates from
the system keychain into one PEM file, then pass it as a BuildKit secret:

```sh
docker build --secret id=corporate_ca,src=/absolute/path/company-root-ca.crt \
  --no-cache -t team-c-backend .
docker build --secret id=corporate_ca,src=/absolute/path/company-root-ca.crt \
  --no-cache -f Dockerfile.dev -t team-c-backend:dev .
```

Both images add these public CAs to their trust store for system tools and Node.js.
It is not a private key; never supply a private key or disable TLS verification.
The certificate does not need to be copied into the repository.
Include intermediate CAs if the inspection proxy does not send its complete
certificate chain. Use `--no-cache` when changing the CA bundle, because BuildKit
does not invalidate cached layers when secret contents change.

For Compose builds, add the following to the Compose configuration that defines
the backend (paths are relative to that Compose file):

```yaml
services:
  backend:
    build:
      secrets:
        - corporate_ca
secrets:
  corporate_ca:
    file: ${CORPORATE_CA_CERT}
```

Set `CORPORATE_CA_CERT` to the absolute path of the approved CA file before
running `docker compose build backend`. This is only needed on networks requiring
the company CA.

**`Cannot find module` or unexpected type errors** — you may be on the wrong Node version. Run `nvm use`, then `rm -rf node_modules && npm ci`.

**`PORT environment variable is not set`** — you have not created your `.env`. Run `cp .env.example .env`.

**`EADDRINUSE`** — another process is already using that port. Stop it, or change `PORT` in `.env`.

**`npm start` fails with a missing file** — run `npm run build` first to generate `dist/`.
