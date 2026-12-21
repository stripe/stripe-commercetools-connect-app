# Payment Confirmation (one-time synchronous gate)

Invariants enforced by the one-time synchronous confirmation endpoint (`POST /confirmPayments/:id` → `updatePaymentIntentStripeSuccessful`) when it writes a payment result to commercetools. Subscription/setup confirmation is a separate path (`confirmSubscriptionPayment`) and is not covered here.

## Rule 1: The real PaymentIntent status governs the CT transaction

**What:** The gate must retrieve the PaymentIntent from Stripe and only write a CT transaction when its status is in `['succeeded', 'requires_capture', 'processing']`. A `processing` PI writes `Authorization/Pending` (never `Success`); `succeeded`/`requires_capture` write `Authorization/Success`. `requires_capture` counts only when the PaymentIntent's own `capture_method` is `manual`. Otherwise the gate refuses (400 rejected) before the amount check, the freeze and any write.
**Invariant:** A CT `Authorization/Success` is never written for a PaymentIntent whose real status is `processing`.
**Implementation:** `processor/src/services/stripe-payment.service.ts` — `updatePaymentIntentStripeSuccessful`.

---

## Rule 2: The provider is the source of truth for amount and currency

**What:** The gate validates the PI `amount`/`currency` against the cart's **current** total — `expectedCentAmount = toStripeAmount((ctCart.taxedPrice?.totalGross ?? ctCart.totalPrice).centAmount, currency)`, in Stripe units (ISK/UGX ×100, MGA ÷100, every other currency unchanged), currency compared case-insensitively — and rejects on mismatch. It does **not** compare against `ctPayment.amountPlanned`; `amountPlanned` is used only as the amount written on the resulting CT transaction. Rule 5 applies the same live-total comparison on the async webhook path.
**Invariant:** A CT transaction is written only when `PI.amount === toStripeAmount((taxedPrice?.totalGross ?? totalPrice).centAmount, currency)` and the currencies match. The comparison is in Stripe units: ISK and UGX are whole units in commercetools and two-decimal in Stripe. MGA diverges the other way and is divided by 100; for every other currency the two are equal.
**Implementation:** `processor/src/services/stripe-payment.service.ts` — `updatePaymentIntentStripeSuccessful` (`currentCartTotal` / `expectedCentAmount` comparison before `updatePayment`).

---

## Rule 3: Identity binding via `interfaceId`

**What:** The gate rejects unless `ctPayment.interfaceId === paymentIntentId`.
**Invariant:** A CT payment is only updated with a PaymentIntent it was created for.
**Implementation:** `processor/src/services/stripe-payment.service.ts` — `updatePaymentIntentStripeSuccessful` (interfaceId check, before `retrieve()`).

---

## Rule 4: Fail-closed on `retrieve()` failure

**What:** If `paymentIntents.retrieve()` fails or times out, the gate throws; the route responds `400 REJECTED`. No CT transaction is written.
**Invariant:** No CT write occurs when the PaymentIntent status could not be retrieved.
**Implementation:** `processor/src/services/stripe-payment.service.ts` — `retrieveForConfirmation`: the try/catch around the retrieve throws `Invalid PaymentIntent: could not retrieve from Stripe`. The cart binding's refusals in `confirmationTarget` come before any Stripe call and also write nothing.

---

## Rule 5: The async order-creation webhook re-validates amount before creating the order

**What:** `handlePaymentIntentSucceededFlow` (the `payment_intent.succeeded` webhook path) must not create the CT order unless the paid amount matches the cart's **current** total in Stripe units: `PI.amount === toStripeAmount((taxedPrice?.totalGross ?? totalPrice).centAmount, currency)`, `PI.amount_received === PI.amount`, and currencies match (case-insensitive). It also skips cleanly when the cart is already `Ordered` (idempotency).
**Invariant:** No CT order is created on `payment_intent.succeeded` when `PI.amount`/`amount_received`/currency diverge from the current cart total, compared in Stripe units (`paidAmountMatchesTotal` converts the cart side with `toStripeAmount`).
**Implementation:** `processor/src/services/stripe-payment.service.ts` — `handlePaymentIntentSucceededFlow` (amount/currency guard + `cartState === 'Ordered'` guard before `createOrder`).

---

## Rule 5b: A cart whose total moves when the address is written does not mint an order

**What:** After `updateCartAddress`, compare the cart's orderable total — `taxedPrice?.totalGross ?? totalPrice`, the same base Rule 5 uses — against what it was before. If it moved, no order is created. The cart version is pinned on **every** path, and a `ConcurrentModification` is resolved by re-reading and re-deciding rather than by declining to pin.

**Invariant:** No CT order is created on `payment_intent.succeeded` when the orderable total after `updateCartAddress` differs from the one before it; and no order is ever created from a cart version other than the one validated.

**Implementation:** `stripe-payment.service.ts` — `orderableCartTotal`, the `totalChanged` block in `handlePaymentIntentSucceededFlow`, and `createOrderPinned`.

---

> **Every path that can create an order is enumerated in a test.**
> `processor/test/architecture/order-creation-choke-points.spec.ts` holds a registry of each call site
> that reaches `createOrderFromCart`, with what protects it, including the recurring-cycle path. A new
> path fails the build until it is declared; a declared one that disappears fails too.

## Rule 6: The subscription order-creation webhook re-validates the collected amount before creating the order

**What:** `createSubscriptionOrderFromCart` (reached from `invoice.paid` and from `charge.succeeded` on a pending charge) must not create the CT order when `invoice.total` / `invoice.currency` diverge from the total of the cart the order is minted from — the cart **after** `updateCartAddress`, since the shipping address is shopper-controlled. When it validates, it pins that cart version via `expectedVersion` so a cart that moved after validation cannot still mint an order. It continues to skip cleanly when the cart is already `Ordered` (idempotency).

The comparison is against **`cart.totalPrice`**, not `taxedPrice?.totalGross ?? totalPrice` as in Rules 2 and 5. This is a deliberate divergence, not an inconsistency: the subscription invoice is assembled from Stripe Prices built off the line items' own price values plus the shipping price. `totalPrice` is the figure the invoice is actually built from, in both the tax-included and the tax-on-top configuration.

**Hard block, scoped:** the order is refused in the configuration where the first invoice *must* equal the cart total — `billing_reason: 'subscription_create'`, `collection_method: 'charge_automatically'`, no trial (`subscription.trial_end` absent), not prorated (no line Stripe marks as a proration, `billing_cycle_anchor = start_date`), `total > 0`. It compares the invoice **`total`** with the cart, not `amount_paid`, so a customer credit or debt balance does not block an honest order. A discounted invoice is not exempt: the subscription rule refuses, before any Stripe object, every cart whose discount the invoice-wide coupon cannot reproduce, so the only coupon that reaches a first invoice reproduces the commercetools discount — and the comparison allows a rounding tolerance of one minor unit on a discounted invoice (Stripe rounds a percentage coupon once on the subtotal, half-up; commercetools HalfEven by default). Outside the guarded configuration (trial, free anchor days, a prorated anchor, `send_invoice`, recurring cycles) a divergence is still logged for reconciliation and the order **is** created. When the guard blocks a paid first cycle, collection is held: the Stripe subscription is paused (`keep_as_draft`) and the CT payment flagged `paymentStatus.interfaceCode = subscription_order_blocked`, so it does not renew into monthly charges with no order; resolution is by hand.

Every condition of this guard is read from Stripe-owned data — the invoice and the subscription — and never from the cart.

Rule 5 enforces this on the one-time path, but it can never run for subscriptions: the webhook dispatcher deliberately drops subscription-invoice `payment_intent.succeeded` and `charge.*` events because `invoice.paid` is the single source of truth for subscription money.

**Invariant:** No CT order is created from a subscription invoice when, in the guarded configuration, `invoice.total` differs from the cart total as Stripe bills it (`stripeInvoiceTotalFor(cart)`: `toStripeAmount(cart.totalPrice.centAmount, currency)`, plus, for MGA, the rounding each Price carried line by line, and with an invoice-wide percentage code that subtotal minus its percentage rounded half-up, an expectation never below the commercetools total) beyond the tolerance (1 commercetools minor unit on a discounted invoice, 0 otherwise, scaled to Stripe units with the amount — for MGA that is one whole ariary, so a discounted MGA invoice up to one ariary under or over the expectation is admitted) or the currencies differ. The comparison is in Stripe units, which matters only for ISK, UGX and MGA.

**Implementation:** `processor/src/services/stripe-subscription.service.ts` — `createSubscriptionOrderFromCart` (amount guard + `expectedVersion` pin) and `isFirstCycleAmountGuardApplicable` (scope). The comparison itself is `paidAmountMatchesTotal` in `processor/src/utils.ts`, shared with Rule 5's `paidAmountMatchesCart`.

---

## Rule 7: The cart an order is minted from must be the cart the subscription was priced from

**What:** At `subscriptions.create`, the cart's `totalPrice` and currency are sealed onto the Stripe Subscription's metadata (`ct_cart_total_amount`, `ct_cart_total_currency`). At `invoice.paid`, the cart is compared against that seal inside `createSubscriptionOrderFromCart`, before the cart-address write and before the order (the `cartDriftedFromPricedTotal` check, ahead of `updateCartAddress`). If it no longer matches, no order is created.

**Unlike Rule 6, this has no exemptions.**

**Evaluated on the cart as read at webhook time, before `updateCartAddress`.** The seal predates any address, so this compares like with like. Rule 6 still validates the post-address snapshot, because that is the one the order is minted from.

**Invariant:** For any subscription carrying a seal, no CT order is created at `invoice.paid` unless `cart.totalPrice` equals the sealed amount and currency.

**Subscriptions created before this shipped carry no seal and fall back to Rule 6's behaviour.**

**Implementation:** `stripe-subscription.service.ts` — `sealCartTotal` (write, both `subscriptions.create` call sites), `cartDriftedFromPricedTotal` (read), and the block in `createSubscriptionOrderFromCart`.
