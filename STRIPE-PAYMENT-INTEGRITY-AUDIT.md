# Stripe payment integrity audit

## Scope and threat model

This targeted review covers a customer manipulating a product ID or price in
browser requests before Stripe Checkout. It is not a complete security audit
or a confirmation of other disclosure scenarios.

## Data flow and trust boundaries

- The browser sends basket product IDs and quantities to the backend. The
  backend reserves stock and snapshots product prices from the database.
  Stripe line items use those snapshots, not a browser-supplied price.
- Session creation sends Stripe the product names, quantities, GBP prices,
  checkout ID in metadata, expiry and return URLs. A cancellation URL includes
  an HMAC token; treat checkout URLs and tokens as sensitive.
- Stripe-hosted Checkout separately collects payment and customer information.
- The frontend relays raw webhook bytes and the signature. The backend verifies
  the signature and checks test mode, session identity, amount and currency
  before recording a paid order.

## Finding and remediation

**Hidden products could be ordered by ID.** Before remediation, basket and
order creation did not enforce product visibility, and hiding did not address
existing unpaid Stripe checkouts. A customer who knew an ID could purchase an
item the administrator had hidden. This finding concerns product availability;
the reviewed checkout path did not use a client-supplied price.

The backend now checks visibility when adding to baskets and reserving stock.
Hiding waits for eligible open Stripe sessions to expire before committing the
visibility change; creating or processing checkouts block the change. Paid
sessions are not cancelled. A cancellation restores stock but only returns
currently visible items to the basket. The customer is given a discreet
availability notice when the checkout still contains a hidden product.

**Hidden product details were public.** The supplied threat model also
identifies disclosure of hidden-product prices. The public product-by-ID
endpoint previously returned hidden products to anyone who knew their IDs.
Public product and stock lookups now treat hidden products as unavailable;
best-seller rankings exclude them. Administrators retain access through the
admin listing, and existing order history retains its product details.

## Operational limits and verification gaps

- Stripe and PostgreSQL cannot commit atomically. If hiding fails after some
  sessions have expired, those sessions may still be cancelled even though the
  product remains visible. Reconciliation handles unsettled expired sessions;
  investigate failures rather than assuming the hide succeeded.
- Hiding can be blocked while a session is being created, while payment is
  processing, or when Stripe is unavailable. Retry after resolving the condition.
  A customer-facing availability explanation depends on the item's current
  visibility, not a persisted cancellation reason.
- Frontend product listings and the home carousel cache product details for up
  to 60 seconds, so a recently hidden product can remain visible there until
  cached data expires. Historical order details also remain visible to the
  customer who placed the order.
- Request logging includes paths and IP addresses; Stripe error messages may
  also be logged. Application Insights handling and hosted log redaction have
  not been independently verified. Do not copy checkout URLs, tokens, payment
  details or real customer data into logs or this document.
- This review does not establish coverage of all third-party payment methods
  or a refund policy. Processing or completed payments must not be reported as
  cancelled without confirmation.
