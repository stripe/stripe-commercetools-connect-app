# Workflow: Recurring Payment (Subsequent Billing Cycles)

**Trigger:** Stripe generates an invoice on the subscription's billing cycle and charges the saved payment method.
**Actors:** Stripe (initiator), Processor, CT API.
**Outcome:** New CT order created (or payment added to existing order) reflecting the recurring charge.

This workflow is fully automatic — no customer or merchant action required. The connector processes Stripe webhook events.

---

## Flow

```
Stripe                    Processor                                        CT
  |                           |                                              |
  | POST /stripe/webhooks     |                                              |
  | invoice.paid              |                                              |
  |-------------------------->|                                              |
  |                           | processSubscriptionEventPaid() (awaited)     |
  |                           |                                              |
  |                           | extract subscriptionId from invoice          |
  |                           | resolve CT payment ID from subscription      |
  |                           | metadata (ct_payment_id), then look up the   |
  |                           | order by that payment ID                    |
  |                           |--------------------------------------------->|
  |                           |                                              |
  |                           | create AUTHORIZATION + CHARGE transaction    |
  |                           |                                              |
  |                           | if STRIPE_SUBSCRIPTION_PAYMENT_HANDLING      |
  |                           |   == "createOrder":                          |
  |                           |   invoice billed no period of the product    |
  |                           |   (proration only)? → payment on the         |
  |                           |   existing order ($0: log only), no new order|
  |                           |   else reconstruct cart from original order  |
  |                           |   → add ONE line: the variant, quantity and  |
  |                           |     unit amount of the billed invoice line's |
  |                           |     Price (one-time items dropped)           |
  |                           |   → set shipping/billing addresses           |
  |                           |   → apply current prices (externalPrice)     |
  |                           |   create CT Payment                          |
  |                           |   add payment to cart                        |
  |                           |   create CT Order from cart                  |
  |                           |--------------------------------------------->|
  |                           |                                              |
  |                           |   == "addPaymentToOrder":                    |
  |                           |   find existing CT Order                     |
  |                           |   create CT Payment                          |
  |                           |   add payment to existing order              |
  |                           |--------------------------------------------->|
  |   200 OK (after handler)  |                                              |
  |<--------------------------|                                              |
  |                           |                                              |
  | POST /stripe/webhooks     |                                              |
  | charge.succeeded /        |                                              |
  | payment_intent.succeeded  |                                              |
  | (subscription invoice)    |                                              |
  |-------------------------->|                                              |
  |   200 OK                  |                                              |
  |<--------------------------|                                              |
  |                           | isFromSubscriptionInvoice() → IGNORED        |
  |                           | (invoice.paid is the single source of truth; |
  |                           |  no CT write — prevents duplicate payments)  |
```

The webhook route awaits the handler and replies 200 only after it returns (`processor/src/routes/stripe-payment.route.ts:461-464, 503`). A handler that rethrows — a retryable CT error in `processSubscriptionEventPaid()` / `processSubscriptionEventFailed()` — becomes a 500 through the global error handler (`processor/src/libs/fastify/error-handler.ts:33`), so Stripe redelivers.

> **Recurring payments are driven solely by `invoice.paid`.** Stripe also emits `charge.succeeded` / `payment_intent.succeeded` for the same subscription invoice, but the route drops them via `isFromSubscriptionInvoice()` (`stripe-payment.route.ts`) so they never create a second CT payment/order. `processSubscriptionEventCharged()` is `@deprecated` and unwired. See `business-rules/recurring-billing.md`.

---

## Steps Detail

### invoice.paid processing
1. Extract invoice from event, get `subscription_id` and `customer`
2. Look up the original CT order via `resolvePaymentIdFromSubscription()`, which reads the CT payment ID from the Stripe **subscription's own metadata** (`ct_payment_id`), falling back to `findPaymentsByInterfaceId()` — then `getOrderByPaymentId({ paymentId })`. The line-item custom field `stripeConnector_stripeSubscriptionId` is **not** read on this path — neither to locate the order nor to rebuild the cart.
3. **Transaction shape depends on the pending state.** `populateTransactions()` (`subscriptionEventConverter.ts`) branches on `isPaymentChargePending`:
   - **Async settlement path (ACH `us_bank_account`):** when the CT Payment already carries a `Charge/Pending` — written at confirm for a `processing` PaymentIntent, see `process-subscription-creation.md` — `invoice.paid` transitions that existing charge **Pending → Success** (a single CHARGE transaction; no new AUTHORIZATION). This is the async ACH settlement that lands days after checkout; `invoice.payment_failed` transitions the same charge to **Failure**.
   - **Synchronous path (card):** with no pending charge, it creates AUTHORIZATION + CHARGE transactions with `amount = invoice.amount_paid`.
4. Branch on `STRIPE_SUBSCRIPTION_PAYMENT_HANDLING`:
   - **createOrder**: reconstruct cart → create payment → create order — only when the invoice has a line billing a
     period of the subscription's product item (`resolveRenewalLine()`). An invoice made only of proration lines (a
     mid-cycle upgrade, downgrade or quantity change with `always_invoice`) creates no order: when `amount_paid > 0`
     its payment is added to the subscription's existing order (`handleNoPeriodPaidInvoice()` →
     `handlePaidSubscriptionPaymentWithCart()`); a $0 or credit invoice is only logged.
   - **addPaymentToOrder**: find existing order → create payment → add to order

### Cart reconstruction (createOrder mode)
1. Load original CT order
2. Create new cart with the same customer, currency, country, and tax settings (`createNewCartFromOrder()`) — **not** locale or store; neither is carried over
3. Add ONE line, derived from what this invoice billed (`resolveRenewalLine()`): the invoice line billing a period of the product item; its Price (expanded on the invoice read, `lines.data.pricing.price_details.price`) gives the SKU in `ct_variant_sku` (without a `deprecated_` prefix) and the unit amount, the line gives the quantity. A billed Price without `ct_variant_sku` (legacy) falls back to the subscription's current Price, with a warning. The original order's `productId` / `variantId` are reused when it already carries that SKU; otherwise the line is added by SKU. One-time items and the subscription tag are not read. An SKU that resolves to no variant is refused by commercetools: no order for the cycle, logged at error level.
   - Apply `externalPrice` = the billed unit amount when the commercetools price differs; the Stripe subscription is re-synced to the commercetools price only while it is still on the billed Price (a variant change made after the draft is never reverted)
4. Set shipping and billing addresses from invoice charge data
4b. Freeze the cart and check it holds exactly that standard line (gift lines allowed), no custom line, no shipping method and no discount code (`buildFrozenRenewalCart()`). If a connector read already included something else, that cart stays frozen and a new one is built, up to three times, then `RenewalCartIntegrityError` with nothing recorded.
5. Create CT Payment with AUTHORIZATION + CHARGE transactions (added to the frozen cart)
6. Re-read the cart after the payment, check again that it is Frozen and holds only that line, and create the order pinned to the version of that read (never a computed version); a change is refused before the order, a later write by the pin with a 409
7. Before the order, compare the cart's total (`taxedPrice.totalGross`, else `totalPrice`) with `invoice.total` in commercetools units (`fromStripeAmount`): any difference logs a warning `RENEWAL_TOTAL_DIVERGENCE` (invoice, cart, both amounts, direction). Logged only — the order is still created and its payment state unchanged (`logRenewalTotalDivergence()`)

---

## Payment Failure Flow

```
Stripe                    Processor                                        CT
  |                           |                                              |
  | POST /stripe/webhooks     |                                              |
  | invoice.payment_failed    |                                              |
  |-------------------------->|                                              |
  |                           | processSubscriptionEventFailed() (awaited;   |
  |                           |  200 OK only after it returns, see above)    |
  |                           |                                              |
  |                           | create AUTHORIZATION: FAILURE transaction    |
  |                           |--------------------------------------------->|
  |                           |                                              |
  |                           | if createOrder mode:                         |
  |                           |   create order in FAILED state               |
  |                           |--------------------------------------------->|
```

---

## Decision Points

| Point | Condition | Path |
|---|---|---|
| Amount | Always | Create AUTHORIZATION + CHARGE transactions |
| Payment handling | `createOrder` | New cart + new order per cycle that billed a period of the product |
| Invoice billed no period | `createOrder`, only proration lines | No order; payment (if `amount_paid > 0`) added to the existing order; $0 logged |
| Order total ≠ `invoice.total` | `createOrder` renewal | `RENEWAL_TOTAL_DIVERGENCE` warning; order still created |
| Payment handling | `addPaymentToOrder` | Payment added to original order |
| Price sync | Price changed since last cycle | `externalPrice` applied on cart reconstruction |
| Payment failure | `invoice.payment_failed` | Create FAILURE transaction; cart remains frozen (Stripe handles retries via Smart Retries/Dunning). A late failure whose invoice reads `paid` in Stripe records nothing |

**With multi-account mode on:**
- a renewal event can arrive at a credential set's endpoint (`POST /stripe/webhooks/{ref}`); before any write it is
  checked against the account recorded on the subscription's originating Payment (`eventMayWriteToPayment()`,
  `processor/src/services/credentials/account-resolver.ts:198`). A mismatch writes nothing, is answered 200 and is
  logged `[STRIPE_ACCOUNT_MISMATCH]`;
- the renewal Payment records the account the event was verified for, which the check proved is the originating
  Payment's, never the store's current routing (`stripe-subscription.service.ts:4359-4365`, `:4897-4903`).

---

## Error Paths

| Error | Cause | CT State |
|---|---|---|
| Original order not found | CT data gap | Cannot create recurring order; event logged |
| Cart reconstruction fails | CT API error or missing variant | Recurring payment recorded in Stripe; CT order not created |
| Subscription-invoice `charge.succeeded` / `payment_intent.succeeded` | Stripe emits them alongside `invoice.paid` | Ignored by `isFromSubscriptionInvoice()` — no CT write; only `invoice.paid` creates the payment/order |
| CT Payment creation fails | CT API error | Stripe charged; no CT record (requires manual reconciliation) |
