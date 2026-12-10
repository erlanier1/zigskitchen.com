# Christmas orders: implementation and launch

The existing repository homepage and catering form are unchanged. A separate Node 24 service handles payments, verified webhooks, persistent orders and email confirmations.

## Hosting discrepancy found during publication

The business domain `https://zigskitchen.com` is served by an Apache host, not this repository's GitHub Pages deployment. The live homepage has the GizOps catering form at `https://www.gizops.com/api/contact-leads?accountSlug=zigs-kitchen`; the repository homepage instead has an older Formspree form. Both were left untouched. Do not repoint DNS to GitHub Pages or overwrite the live homepage: doing so could replace the current design and GizOps integration.

GitHub's preview is `https://erlanier1.github.io/zigskitchen.com/christmas-orders/`. Assets use relative paths so this preview works independently. Homepage and catering links go to the actual business website. The production `/christmas-orders/` route currently returns HTTP 404. Upload only the `christmas-orders/` directory to the Apache document root through the authorized hosting deployment, preserving all existing files. Hosting access is required. The flyer uses the intended business-domain route and must remain a pre-launch draft until that route works.

## Current state

- Ordering defaults to disabled. No real payment has been attempted.
- Phone 301-957-6767 was confirmed by the owner on December 10, 2026.
- Prices in the menu are the owner's supplied amounts; Stripe account prices still require verification.
- Delivery area, pickup address/hours, tax treatment and refund/cancellation policy remain unconfirmed.
- Payment hosting, persistent disk, Stripe sandbox credentials/test products, webhook endpoint and confirmation email sender are not provisioned by this change.

## Local preview

Use Node 24 or later. Copy `.env.example` to `.env` and run `npm start`. Open `http://localhost:8787/christmas-orders/`. Run `npm test` for validation, price-resolution and signature checks. This has no third-party npm dependencies.

## Sandbox acceptance

1. In the correct Stripe sandbox, create matching **test** products and one-time USD prices: jerk $150, smoked $100, ribs $150, pickup $0, delivery $25. Set the five `TEST_PRODUCT_*` variables. The supplied production IDs are used only in live mode.
2. Add the sandbox `sk_test_` key and webhook signing secret to the server environment. Never place secrets in GitHub, browser settings or chat. Set the confirmed fulfillment/policy values and a version identifier. Only select `none-confirmed` after the business confirms that no sales tax applies; otherwise configure Stripe Tax and use `automatic`.
3. Configure a verified Resend sender, API key and merchant notification address. The SQLite outbox retries failed mail; monitor pending rows. Provider idempotency is time-limited, so prolonged failures may result in duplicate emails, never duplicate paid orders.
4. Set `ORDERS_ENABLED=true` in the sandbox only. Route Stripe `checkout.session.completed` and `checkout.session.async_payment_succeeded` to `/api/webhook` using the correct endpoint signing secret. For local testing use the Stripe CLI forwarder.
5. Use Stripe test cards to exercise pickup and delivery, multiple quantities, Dec 23/24, valid/invalid ZIPs, declined payment, canceled checkout, tax calculation, webhook retries and confirmations. Check that each paid order creates one customer and one merchant notification, survives a restart and appears confirmed only after a verified webhook.
6. Test a near-cutoff clock in an isolated environment. Orders close at midnight after December 20 Eastern (`2026-12-21T05:00:00Z`). New sessions stop at 11:29 p.m. Eastern to allow Stripe's minimum expiration period. Sessions expire before midnight. Server validation is authoritative.

## Deploy service and frontend

Host `npm start` on a Node 24 server behind HTTPS, with a persistent disk for `DATABASE_PATH` and backups. Set `HOST=0.0.0.0` if your host requires it. Do not serve the repository root or the database directory publicly. Restrict and monitor database access; it contains customer contact/address data. Define a retention/deletion policy. Use a reverse proxy for TLS, body/time limits and rate limiting using trusted client IPs. The built-in per-process limiter uses the socket IP and does not trust forwarded headers.

Exclude `server/`, `.env*`, package metadata and this document from the GitHub Pages build through `_config.yml`. Set `window.ZIGS_ORDER_API` in `christmas-orders/settings.js` to the deployed service's HTTPS origin. Set `SITE_ORIGIN=https://zigskitchen.com` on the service; CORS permits that exact origin. Add a separate environment/config if using `www` or a preview domain.

For live launch, first record the owner's confirmed delivery ZIPs, pickup details, tax treatment and refund policy. Complete the sandbox acceptance matrix and publish the service. Then switch to the live key and signing secret, register the live webhook and verify all supplied production products/prices. Set `STRIPE_MODE=live` and `LIVE_LAUNCH_APPROVED=true` only when ready. The server verifies exact active one-time USD unit prices for all five products on every checkout and rejects ambiguous matching prices.

Verify the published `/christmas-orders/` route on mobile and desktop, HTTPS, the actual Stripe Checkout, webhook delivery, database persistence and emails before circulating the final flyer. No real cards should be used for testing. Keep the draft flyer marked **ordering opens soon** until these checks pass.

## Payment integrity

Prices, quantities, fulfillment fee and cutoff are server-controlled. Delivery appears once per order. Raw webhook bodies receive SHA-256 HMAC signature and timestamp verification, then the session is retrieved from Stripe. Only paid, complete USD sessions with the expected product quantities and subtotal become paid orders. SQLite atomically records paid state, the webhook event and notification outbox entries. A success redirect cannot mark an order paid. Confirmation lookup exposes only an opaque order reference, date and fulfillment, never contact/address data.

Only card payments are enabled to avoid accepting delayed payment methods beyond the cutoff. Stripe receipts and the webhook-backed confirmation email complement the confirmation page. A return visit without the original session URL should use the emailed reference; no public order list is exposed.

## References

- https://docs.stripe.com/api/checkout/sessions/create
- https://docs.stripe.com/checkout/fulfillment
- https://docs.stripe.com/events/manage-webhook-endpoints
