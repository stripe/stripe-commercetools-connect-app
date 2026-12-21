# Workflow: Price Synchronization

**Trigger:** Stripe sends `invoice.upcoming` webhook (~1 hour before next invoice is generated).
**Actors:** Stripe (initiator), Processor, CT API, Stripe API.
**Precondition:** `STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED=true`.

---

## Flow

```
Stripe                    Processor                        Stripe          CT
  |                           |                                |              |
  | POST /stripe/webhooks     |                                |              |
  | invoice.upcoming          |                                |              |
  |-------------------------->|                                |              |
  |                           | if price-sync flag off → stop  |              |
  |                           |                                |              |
  |                           | processSubscriptionEventUpcoming()             |
  |                           |                                |              |
  |                           | extract subscriptionId from    |              |
  |                           | invoice.parent.subscription_    |              |
  |                           | details.subscription           |              |
  |                           | subscriptions.retrieve(id)     |              |
  |                           |-------------------------------->|              |
  |                           | synchronizeSubscriptionPrice() |              |
  |                           | get items.data[0].price        |              |
  |                           | (current Stripe price)         |              |
  |                           |                                |              |
  |                           | products.retrieve(price.product)|             |
  |                           |-------------------------------->|              |
  |                           | read ct_product_id from the    |              |
  |                           | Stripe PRODUCT's metadata       |              |
  |                           | (not the price's metadata)      |              |
  |                           |                                |              |
  |                           | getProductMasterPrice(ctProductId)            |
  |                           |---------------------------------------------->|
  |                           | (current CT price)             |              |
  |                           |                                |              |
  |                           | compare CT price amount        |              |
  |                           | vs current Stripe price amount |              |
  |                           |                                |              |
  |         IF SAME AMOUNT — no action needed — stop           |              |
  |                           |                                |              |
  |         IF DIFFERENT AMOUNT:                               |              |
  |                           |                                |              |
  |                           | findStripePriceByProductAndPrice() searches   |
  |                           | metadata['ct_variant_sku'] == the SKU of the  |
  |                           | subscription's current Price                  |
  |                           |-------------------------------->|              |
  |                           |                                |              |
  |         IF NO MATCH IS REUSED:                             |              |
  |                           |                                |              |
  |                           | findStripeProductById(ctProductId):           |
  |                           | products.search metadata       |              |
  |                           |   ['ct_product_id'] == ctProductId            |
  |                           |-------------------------------->|              |
  |                           | (no Stripe Product found →     |              |
  |                           |  throws; sync aborted, logged) |              |
  |                           | prices.create({                |              |
  |                           |   amount: new CT amount,       |              |
  |                           |   interval: from subscription  |              |
  |                           |     item's current price,      |              |
  |                           |   metadata: {                  |              |
  |                           |     ct_variant_sku: that SKU   |              |
  |                           |     ct_price_id: the CT price id              |
  |                           |     ct_amount_scaled: 'true' (ISK/UGX only)     |
  |                           |   }})                          |              |
  |                           |-------------------------------->|              |
  |                           | subscriptions.update(id,       |              |
  |                           |   { items: [new price ID],     |              |
  |                           |     proration_behavior: 'none',|              |
  |                           |     billing_cycle_anchor:      |              |
  |                           |       'unchanged' })           |              |
  |                           |-------------------------------->|              |
  |                           |                                |              |
  |   200 OK                                                   |              |
  |<--------------------------|                                |              |
```

The webhook route awaits `processSubscriptionEventUpcoming()` and replies `200` only after it returns
(`processor/src/routes/stripe-payment.route.ts:469-472`, `processor/src/routes/stripe-payment.route.ts:503`).
The Stripe Product used for `prices.create` is found by `findStripeProductById()` — a
`stripe.products.search` on `metadata['ct_product_id']`, not a `products.retrieve`; when it finds none,
`getOrCreateStripePriceForProduct()` throws and `synchronizeSubscriptionPrice()` logs it and returns — no price is
created and the subscription is not updated.

---

## Steps Detail

With multi-account mode on, `invoice.upcoming` can also arrive at a credential set's endpoint
(`POST /stripe/webhooks/{ref}`), and the sync then runs on the subscription's account: every Stripe read and write
below goes to that account. An event from an account not configured for that endpoint is answered 200 and
discarded (`[STRIPE_ACCOUNT_IGNORED]`, `processor/src/routes/stripe-payment.route.ts` `answerVerifiedEvent()`).

### 1. Guard check
- If `STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED=false` → return immediately (no-op). `processSubscriptionEventUpcoming()`.

### 2. Subscription retrieval
- Extract the subscription ID from `invoice.parent.subscription_details.subscription` (`processSubscriptionEventUpcoming()`) — not from a top-level `invoice.subscription` field.
- Retrieve the current subscription from Stripe to get its items and current price.

### 3. CT price lookup — via the Stripe **Product**, not the Price
- Take `subscriptionItem.price.product` (a Stripe **Product** id) from the current subscription item (`synchronizeSubscriptionPrice()`).
- Retrieve that Stripe Product (`stripe.products.retrieve()`) and read its `ct_product_id` metadata (`METADATA_PRODUCT_ID_FIELD`) — **not** a `ct_price_id` read off the Price's own metadata.
- Call `getCommercetoolsProductPrice(ctProductId)`, which internally calls `getProductMasterPrice(ctProductId)` — a real CT lookup by product ID, not by a price ID.

### 4. Price comparison
- Compare `currentStripePrice.unit_amount` vs the CT master price's `centAmount`.
- Same → log "already synchronized", return. Different → proceed.

### 5. Reuse attempt, then price creation (`getOrCreateStripePriceForProduct()`)
- `findStripePriceByProductAndPrice()` searches Stripe prices where `metadata['ct_variant_sku']` equals the SKU of the subscription's current Price (`deprecated_` stripped; the product id only when that Price has none) — the same key and value checkout-time prices (`createStripePrice()`) write, so it can match them. A match is reused only with the same amount and currency, for ISK/UGX only when it carries `ct_amount_scaled`, and only if its interval also matches the subscription item's current interval.
- When no match is reused, a new Stripe price is created with `unit_amount` = the new CT amount, `recurring.interval`/`interval_count` copied from the current subscription item's price, and metadata `ct_variant_sku` = that SKU, `ct_price_id` = the commercetools price id, and for ISK/UGX `ct_amount_scaled: 'true'`.

### 6. Subscription update
- `updateSubscriptionPrice()` updates the subscription item to the new price ID with `proration_behavior: 'none'` and `billing_cycle_anchor: 'unchanged'`.

---

## Timing Constraint

Stripe sends `invoice.upcoming` approximately **1 hour** before the invoice is finalized. The price sync must complete within this window. If it doesn't:
- The invoice is generated with the old price
- The sync applies on the *next* upcoming event (next cycle)
- The customer is charged the old price for one more cycle

This is an inherent limitation of the Stripe event model. It is not an error — it means price changes can lag by up to one billing cycle.

---

## Decision Points

| Point | Condition | Path |
|---|---|---|
| Feature flag | `STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED` not `'true'` (`processor/src/config/config.ts:440`) | No-op; return |
| Price comparison | CT amount == Stripe amount | No action |
| Price comparison | CT amount != Stripe amount | Attempt reuse → create + update |
| CT product not found | Product deleted in CT | `getCommercetoolsProductPrice()` returns `undefined`; `synchronizeSubscriptionPrice()` logs a warning and returns |

---

## Error Paths

| Error | Cause | Effect |
|---|---|---|
| No `ct_product_id` on the Stripe Product | Product created without this metadata | `synchronizeSubscriptionPrice()` logs a warning and returns; sync skipped for this subscription |
| CT product not found | Product deleted | Sync skipped; old price used for next cycle |
| Stripe price creation fails | Stripe API error | Old price remains; subscriber charged old amount |
| Subscription update fails | Stripe API error | New price created but not applied |
