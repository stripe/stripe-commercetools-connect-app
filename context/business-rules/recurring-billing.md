# Business Rule: Recurring Billing

## Overview

After the initial subscription is created, Stripe generates invoices automatically on each billing cycle. The connector receives these via webhooks and creates CT orders or adds payments to existing orders depending on configuration.

---

## Rule 1: Each recurring payment event creates a new CT order (default behavior)

**What:** When `invoice.paid` arrives for a recurring cycle (not the first payment), `handleOrderProcessingForPaidEvent()` creates a new CT cart reconstructed from the original order, creates a payment, and creates an order from that cart.

**Why:** Each billing cycle represents a new delivery/fulfillment event. A separate CT order per cycle enables independent fulfillment, tracking, and accounting per period.

**Invariant:** The reconstructed cart carries one line — the variant (the `ct_variant_sku` of the Stripe Price this invoice billed the product at) at the quantity and unit amount this invoice billed — and the original order's addresses, and is frozen and checked before the payment and the order are recorded. One-time items of a mixed cart are never re-added — they are billed on the first invoice only (`business-rules/mixed-carts.md` Rule 1) — and the line-item subscription tag is not read. Never create an order with different items than what Stripe billed for the cycle.
A paid invoice that bills no period of the product (only prorations, from a mid-cycle change) creates no renewal order: in `createOrder` mode its payment is added to the subscription's existing order, and a $0 or credit invoice records nothing. A difference between the order's total and `invoice.total` is logged as `RENEWAL_TOTAL_DIVERGENCE`, never refused.

**Implementation:** `stripe-subscription.service.ts` → `processSubscriptionEventPaid()` → `handleOrderProcessingForPaidEvent()` → `handleSubscriptionPaymentCreateNewOrder()`. (Not `handleRecurringChargeOrder()` — that is only called by the `@deprecated`, unwired `processSubscriptionEventCharged()`; see Rule 3.)

---

## Rule 2: `addPaymentToOrder` mode adds payments to the existing order instead

**What:** When `STRIPE_SUBSCRIPTION_PAYMENT_HANDLING=addPaymentToOrder`, recurring `invoice.paid` events add a new payment to the existing CT order rather than creating a new one.

**Why:** Some merchants model subscriptions as a single ongoing order with multiple payments (e.g., installment plans or continuous service). Creating a new order per cycle would not fit their data model.

**Invariant:** The mode is set at deployment time and must not change mid-subscription.

**Implementation:** `stripe-subscription.service.ts` → `handleOrderProcessingForPaidEvent()` — branches on `STRIPE_SUBSCRIPTION_PAYMENT_HANDLING`.

---

## Rule 3: Recurring payments are processed from `invoice.paid` only — subscription-invoice `charge.*` / `payment_intent.*` events are ignored

**What:** The first payment on a subscription is recorded by `POST /subscription/confirm` (`confirmSubscriptionPayment()`) and by the first-cycle `invoice.paid` (`billing_reason: subscription_create`, in `processSubscriptionEventPaid()`), which creates the order from the frozen cart (`createSubscriptionOrderFromCart()`). Its `payment_intent.succeeded` is not processed: subscription creation stamps the subscription id into the PaymentIntent's metadata (`createSubscription()` → `processor/src/services/ct-payment-creation.service.ts:148-154`), so `isFromSubscriptionInvoice()` returns true (`processor/src/utils.ts:73-84`) and the route drops the event (`processor/src/routes/stripe-payment.route.ts`). Every subsequent recurring payment is processed **exclusively** from `invoice.paid` via `processSubscriptionEventPaid()`. Stripe also emits `charge.succeeded` / `payment_intent.succeeded` for the same subscription invoice, but the webhook route drops those when they originate from a subscription invoice — the `isFromSubscriptionInvoice()` guard in `stripe-payment.route.ts` stops them before `processStripeEvent()`. `processSubscriptionEventCharged()` still exists but is `@deprecated` and no longer wired.

**Why:** `invoice.paid` is the single source of truth, and subscription CT transactions are keyed by the Stripe **invoice id** (`in_…`) rather than the PaymentIntent id.

**Invariant:** A subscription-invoice `charge.succeeded` / `payment_intent.succeeded` must never trigger CT payment or order creation.

**Implementation:** `stripe-payment.route.ts` → `isFromSubscriptionInvoice()` guard on `charge.succeeded` / `payment_intent.succeeded`; `stripe-subscription.service.ts` → `processSubscriptionEventPaid()` (source of truth); `processSubscriptionEventCharged()` marked `@deprecated`.

---

## Rule 4: Cart reconstruction for recurring orders adds one line, the SKU on the subscription's Stripe Price, at the invoiced quantity

**What:** `createNewCartFromOrder()` adds a single line built by `resolveRenewalLine()` from the invoice line billing a period of the product item: the SKU is the `ct_variant_sku` of that line's Price (a `deprecated_` prefix is stripped; a legacy Price without one falls back to the subscription's current Price, logged), the line is priced at that Price's unit amount, and the quantity is the line's. No such line → no renewal order. When the original order already carries that SKU, its `productId` / `variantId` are reused; otherwise the line is added by SKU. `buildFrozenRenewalCart()` then copies the addresses, freezes the cart and checks it holds exactly that standard line (gift lines allowed), no custom line, no shipping method and no discount code; otherwise that cart stays frozen and a new one is built (three attempts, then `RenewalCartIntegrityError`, with no payment or order). After the payment the cart is read again, checked again (still Frozen, same line) and the order is pinned to the version of that read, never to a computed one. Variant-**position** resolution (`getVariantByPosition()`) is not used here; it serves only the merchant-initiated `updateSubscription()` endpoint.

**Why:** What the renewal delivers must be what Stripe charged for.

**Invariant:** The renewal line is derived from the subscription's Stripe Price and the cycle's invoice only, and the cart is frozen before the payment is recorded.

**Implementation:** `resolveRenewalLine()`, `createNewCartFromOrder()`, `buildFrozenRenewalCart()`, `renewalCartHoldsOnly()` in `stripe-subscription.service.ts`.

---

## Rule 5: An asynchronous recurring payment is `Charge/Pending` until `invoice.paid`, never `Success` at confirm

**What:** `confirmSubscriptionPayment()` retrieves the real PaymentIntent status instead of assuming a synchronous card. `succeeded` / `requires_capture` write `Charge/Success`; `processing` — an ACH `us_bank_account` debit in flight — sets `isAsyncProcessing` and writes `Charge/Pending`; any other status (e.g. `requires_action` micro-deposit verification) throws as out of scope. The Pending charge becomes `Success` only when `invoice.paid` confirms real settlement, and `Failure` on `invoice.payment_failed`. `send_invoice` and trial modes are Pending by type and skip the status check entirely.

**Invariant:** No `Charge/Success` exists on a subscription payment whose PaymentIntent is still `processing`. The transition out of `Pending` is owned by `invoice.paid` / `invoice.payment_failed`, never by the confirm endpoint.

**Implementation:** `stripe-subscription.service.ts` → `confirmSubscriptionPayment()` (`isAsyncProcessing` branch); settlement in `processSubscriptionEventPaid()` / `processSubscriptionEventFailed()`.
