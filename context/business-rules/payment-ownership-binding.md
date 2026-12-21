# Business Rule: Payment Ownership Binding

Any endpoint that accepts a caller-supplied payment or PaymentIntent reference must verify that
reference belongs to the caller's own cart before writing a transaction to it.

This pattern exists independently in two places in the codebase. It is documented here as a single
rule so a third call site (e.g. a future refund-initiation or confirmation endpoint) applies the
same binding instead of re-discovering the need for it.

---

## Ownership binding is required before any transaction write from a caller-supplied reference

**What:** Before using a caller-supplied `paymentReference`/`paymentIntentId` to write an
`Authorization`/`Charge` transaction, verify it is actually attached to the caller's own cart or
CT payment record — not just that it resolves to *some* valid CT payment.

**Invariant:** Every storefront write path that accepts a caller-supplied commercetools payment reference rejects (fails closed, no transaction write, no downstream write) when that reference cannot be tied to the caller's own cart/payment. The one-time confirmation may retrieve the PaymentIntent from Stripe to tie it to the cart, since that tie (`cart_id`) lives on the PaymentIntent (`processor/src/services/stripe-payment.service.ts:1609-1612`, refusal at `:1620`).

**Implementation:**
- `processor/src/services/stripe-payment.service.ts:1644-1657` — `updatePaymentIntentStripeSuccessful()`
  rejects when `ctPayment.interfaceId !== paymentIntentId`.
  The path ties the named payment to the caller's cart before anything is written — with multi-account mode off,
  by requiring a Payment this connector created (`createdByThisConnector`, refused at
  `processor/src/services/stripe-payment.service.ts:1574-1576`) and the PaymentIntent's `cart_id` metadata naming
  the cart (`:1620`); with it on, by `confirmationStanding` (`:1579`). With the mode off, and for a legacy Payment
  with it on, the `cart_id` tie binds the PaymentIntent to the cart, and the `interfaceId` check above is what ties
  the named payment to that PaymentIntent on this path.
- `processor/src/services/stripe-subscription.service.ts` — `confirmSubscriptionPayment()`
  rejects unless `paymentReference` is a member of `cart.paymentInfo.payments[].id` (matched by
  `.id`, present even on the unexpanded cart).

---

## The saved Stripe customer id is a cache, never an authorization

**What:** `stripeConnector_stripeCustomerId` (and each entry of `stripeConnector_stripeCustomerIdsByAccount`) is a
custom field on the commercetools Customer. On the paths listed under *Implementation* — purchase creation, the
customer session, and the order minted from a paid subscription invoice — the connector checks the Stripe customer
against its connector-owned `metadata.ct_customer_id` before acting.

**Invariant:** a stored Stripe customer id that is not this customer in Stripe (other `ct_customer_id`, none,
deleted, missing) refuses the purchase before any Stripe object is created; and a paid subscription invoice — first
cycle or any renewal — whose Stripe customer is not the commercetools customer the order would go to writes nothing
and is held. Only a definitive answer (`resource_missing`/404/deleted, or the metadata) may refuse or hold; any other
Stripe failure fails the purchase or redelivers the event. The two checks are independent layers: one stops the
charge, the other stops the order.

**Implementation:**
- The predicate the purchase-time and order-time checks share: `processor/src/services/stripe-customer.service.ts` —
  `stripeCustomerOwnership()` (`valid | not-this-customer | gone`, rethrows non-answers). The subscription
  management API uses it as well (`savedCustomerIsThisCustomer()`, `stripe-subscription.service.ts`). The
  customer-session check (`validateStripeCustomerId()`: the id the caller passes, and the saved id with multi-account
  mode off) still decides the same question with its own error handling.
- Purchase: `stripeCustomerIdForPurchase()` (switch off: refuse, `[STRIPE_CUSTOMER_NOT_OWNED]`; switch on:
  `retrieveOrCreateStripeCustomerId`). Shared by the PaymentIntent, the SetupIntent and the subscription.
- Customer session: `retrieveOrCreateStripeCustomerId()` / `validateStripeCustomerId()`.
- Order: `processor/src/services/stripe-subscription.service.ts` — `paidByOwner()`, run at the top of
  `processSubscriptionEventPaid()` before any transaction is written, for every paid invoice whatever its payment
  state (a retry that pays a failed attempt, a pending charge, a cart already Ordered by `invoice.payment_failed`):
  `firstCyclePaidByOwner()` for `subscription_create` (owner = the customer of the originating payment's cart) and
  `renewalPaidByOwner()` otherwise (owner = the subscription's `ct_customer_id`; also at the top of
  `processSubscriptionEventCharged()`), both payment-handling modes. `createSubscriptionOrderFromCart()` runs it
  itself only for callers that have not (`ownershipChecked`). Held as `customer-mismatch`,
  `[STRIPE_SUBSCRIPTION_CUSTOMER_NOT_CART_OWNER]`.

- Subscription management API (`GET/cancel/update/patch /subscription-api`, both routes): `findCustomerSubscriptions()`
  checks every saved id — the map's and the default account's single field — with `savedCustomerIsThisCustomer()`
  before listing, and `validateCustomerSubscription()` authorizes changes only from that checked list
  (`[STRIPE_CUSTOMER_MAP_INVALID]`).
