# Changelog

## Latest

### v1.8.0

**Changed:**

- **Serve the processor behind your own domain**, with that domain as the session's `processorUrl`? List it in
  `STRIPE_ACCEPTED_PROCESSOR_URLS` before upgrading, or every session route answers `401`.
- **Do your sessions carry a custom `paymentInterface`** (anything other than `stripe`)? List it in
  `STRIPE_ACCEPTED_PAYMENT_INTERFACES` before redeploying, or every session route answers `401`. Existing Payments are
  not modified; those under a listed name keep counting as the connector's own. This connector does not read the checkout connector's
  `PAYMENT_INTERFACE`; `stripe` is always accepted.
- Of the storefront's `stripeConfig.paymentIntent.paymentMethodOptions` (or a `POST /payments` body), only `pix.expires_after_seconds` and `boleto.expires_after_days` (as numbers) are now applied and the rest is ignored with a warning in the processor log, so before upgrading, if your storefront sends `card.capture_method: 'manual'` or `setup_future_usage`, set them on the server instead (`STRIPE_CAPTURE_METHOD=manual` or a payment rule's `captureMethod`; `payment_method_save_usage` in `STRIPE_SAVED_PAYMENT_METHODS_CONFIG` or a payment rule's `setupFutureUsage`). The server setting applies to the whole payment, so methods that cannot be captured later (bank transfer, ACH Direct Debit, crypto) are no longer offered with it. A payment in progress with such an option at the upgrade is refused at confirmation: capture it in Stripe to keep it (the order is then created as usual) or cancel it to release the money; otherwise Stripe cancels it when the authorisation expires.
- Breaking: each refund is now recorded in commercetools as one `Refund` transaction keyed by the Stripe refund id, at that refund's own amount, from `refund.created` / `refund.updated` / `refund.failed`, with its state following the refund (`Pending`, `Success`, `Failure`) and refunds issued in the Stripe Dashboard included, and a refund no longer writes a `Chargeback` transaction — check anything that reads refund or chargeback transactions. Refunds no longer depend on `STRIPE_ENABLE_MULTI_OPERATIONS`, and payments refunded before this version keep their existing transactions.
- Post-deploy now updates the webhook endpoint `STRIPE_WEBHOOK_ID` names on every deploy when its URL differs or it lacks an event the connector handles (`refund.created` is new), keeping events you added, and fails the deploy if the update fails or the endpoint is disabled; with `STRIPE_WEBHOOK_ID` unset it only warns, naming the refund events to subscribe your endpoint to.
- The Stripe writes the connector sends now carry idempotency keys derived from the commercetools ids and the request, so a retry within 24 h returns the first result instead of creating a duplicate and an unchanged checkout remount within 24 h reuses its PaymentIntent and payment; the advanced subscription patch keeps a random key unless the caller sends its own `idempotencyKey`.
- A credential set's `mode` is `standalone` (a Stripe account of its own, sometimes called a direct account) or `platform` (a Stripe Connect platform and its connected accounts).
- With multi-account mode on, `/operations/status` also requires the `manage_key_value_documents` scope.
- With multi-account mode on, an event from a Stripe account not configured for that webhook endpoint is answered 200, discarded and logged as `[STRIPE_ACCOUNT_IGNORED]`.
- With multi-account mode on, a one-time webhook whose commercetools Payment cannot be read for a transient reason is answered non-2xx so Stripe retries, and one for a payment that does not exist is answered 200 and logged as `[STRIPE_PAYMENT_NOT_FOUND]`.
- With multi-account mode on, a cart that already has a payment the connector created for it continues on that payment's Stripe account, so reassigning a store affects new carts only.
- With multi-account mode on and no valid version of the rules document, payment creation and `/config-element` are refused (`[STRIPE_RULES_UNAVAILABLE]`) and can be retried, while confirmation, capture, cancel and refund of an existing payment are not affected.
- The processor now pins `@commercetools/connect-payments-sdk` 1.5.0 (was 1.2.2), with `@commercetools/platform-sdk` 9.5.0 and `@commercetools/ts-client` 5.0.3, and `@commercetools-backend/loggers` 27.11.4 (was 27.9.3) so a single copy is installed.
- In `createOrder` mode, the payment of a mid-cycle subscription change invoiced immediately (an upgrade, downgrade or quantity change) is added to the subscription's existing order instead of creating a new full order, a $0 or credit invoice of that kind records nothing and is logged, and a redelivered `invoice.paid` no longer records the payment twice.
- `docs/CHANGELOG.md` is no longer maintained and points to this changelog, and an example multi-account configuration is in `processor/examples/multi-account-configuration.json`.
- An unchanged checkout remount within 24 hours now reuses the PaymentIntent and commercetools Payment created at mount.
- With multi-account mode on, Stripe Tax through the tax connector works only for stores on the default account; other stores are refused before any Stripe call.

**Fixed:**

- ISK, UGX and MGA amounts are now converted between commercetools and Stripe units at every exchange with Stripe (payments, captures, refunds, subscription and shipping prices, coupons, Express Checkout and the amounts recorded back in commercetools), so these carts are charged their full value; other currencies are unchanged, ISK, UGX or MGA prices and amount-off coupons already created in Stripe are re-created once at the next checkout that uses them, and existing subscriptions move to the scaled price without proration. Orders and payments created before the upgrade are not corrected.
- Every refund on a payment, including each partial refund after the first, is now recorded in commercetools as its own transaction as soon as the connector issues it, and no refund records a chargeback.
- A `payment_intent.succeeded` webhook whose order creation meets no answer, a 409, a 429, any 5xx or a network failure from commercetools is now redelivered by Stripe, while any other status, such as a 400, is still answered 200.
- `/subscription/withSetupIntent` now reserves the creation on the commercetools cart before calling Stripe, so a second overlapping checkout on the same cart is answered with the first one's subscription and payment (or a retryable 409 `SubscriptionCreationInProgress` if the first fails before recording its subscription or takes over about 10 s), a checkout interrupted after Stripe created the subscription is completed by a later attempt of the shopper without a second subscription or payment as long as the cart keeps its Stripe customer and account, and while a checkout runs the line item's `stripeConnector_stripeSubscriptionId` holds a `reserved:…` marker.
- `/config-element` now reports the capture method of the payment rule that matches the cart (store, then country), falling back to `STRIPE_CAPTURE_METHOD`, so a cart whose rule sets another capture method can be paid from the Payment Element.
- An `invoice.payment_failed` event whose invoice Stripe reports as `paid` now records nothing and adds no payment, in every mode, so a late failure no longer marks a collected subscription charge as failed.

**Added:**

- Multiple Stripe accounts in one deployment, off by default: with `STRIPE_MULTI_ACCOUNT_ENABLED=true` and `STRIPE_CREDENTIALS_MASTER_KEY`, each store's payments, subscriptions, backoffice operations and webhooks run on its own Stripe account, read from encrypted, signed credential sets in the commercetools Custom Objects container `stripe-connector`, managed through an admin API under `/admin/configuration` (example in `processor/examples/multi-account-configuration.json`), with a webhook endpoint per credential set at `/stripe/webhooks/{ref}` and per-store payment rules.

**Security:**

- `POST /payments` now passes to Stripe only `pix.expires_after_seconds` and `boleto.expires_after_days` (as numbers) from `paymentMethodOptions`, removing every other option and logging it by name while the request still succeeds, and `POST /confirmPayments` refuses a PaymentIntent in `requires_capture` unless it was created with manual capture.
- The enabler's build tool `vite` is updated from 7.3.7 to 7.3.8, so `commercetools connect validate` passes its dependency analysis; the built enabler is unchanged.
- A purchase, a subscription's paid cycle and the subscription management routes now use a Stripe customer only when its `metadata.ct_customer_id` equals the commercetools customer's id — otherwise the purchase is refused before anything is created in Stripe, the cycle is held and the management routes skip that customer — so before upgrading set `metadata.ct_customer_id` on the Stripe customer itself for any `cus_…` id loaded by hand or from another system (customers the connector created carry it already).
- `POST /confirmPayments/:id` refuses with HTTP 400, writing nothing, a payment whose PaymentIntent was created for another cart than the session's or was not created by the connector, whether multi-account mode is on or off; no configuration change is needed.
- Every session route now answers `401 Session was not issued for this processor`, before any Stripe or commercetools call, to a session whose `processorUrl` is neither `CONNECT_SERVICE_URL` nor listed in the new optional `STRIPE_ACCEPTED_PROCESSOR_URLS`, whose `paymentInterface` is neither `stripe` nor listed in the new optional `STRIPE_ACCEPTED_PAYMENT_INTERFACES`, or — when the new `STRIPE_ACCEPTED_APPLICATION_KEYS` is set — whose `applicationKey` is not listed; set `STRIPE_ACCEPTED_APPLICATION_KEYS` to your storefront's applicationKey(s), and before upgrading add your own processor domain or your custom `paymentInterface` to the matching setting if your sessions carry one, or every session request gets `401`.
- `/stripe/webhooks` refuses every event with 400 when `STRIPE_WEBHOOK_SIGNING_SECRET` is empty or only whitespace.
- With multi-account mode on, a one-time payment webhook whose Stripe account differs from the account recorded on the payment is answered 200, writes nothing and is logged as `[STRIPE_ACCOUNT_MISMATCH]`.
- `GET /subscription-api/:customerId` now requires the `manage_project` or `manage_subscriptions` scope in both modes, as cancelling, updating and patching already did, and answers 401 otherwise: a merchant backend that lists subscriptions must hold one of the two.
- When listing a customer's subscriptions fails, `GET /subscription-api/:customerId` answers 400 `{ "subscriptions": [], "error": "Failed to retrieve subscriptions" }` whatever the cause, and logs the cause at warn as `[STRIPE_SUBSCRIPTION_LIST_FAILED]`.
- With multi-account mode on, a subscription webhook whose Stripe account differs from the subscription's payment is answered 200, writes nothing and is logged as `[STRIPE_ACCOUNT_MISMATCH]`.
- With multi-account mode on, the admin endpoint, the subscription management routes (list, cancel, update, patch) and `POST /operations/payment-intents/:id` (capture, refund, cancel) accept only a token issued for this commercetools project and answer 401 otherwise; give every caller a token of this project.
- With multi-account mode on, an apply that would re-create a deleted rules document while its last valid version is still in force answers 409 `DocumentMissing` unless it carries `replaceUnverified: true`, listing in `changes.rulesLost` the store and country rules the replacement drops.
- Session endpoints still answer `401 Session is not active`, before any handler runs, to a commercetools session that is not bound to a cart: with `connect-payments-sdk` 1.5.0 the connector enforces the binding itself on every session route.
- A retried or concurrent subscription-creation request for the same cart on `/subscription` or `/subscription/withSetupIntent` now reconciles onto the subscription already created for that cart and its Stripe customer instead of creating a second Stripe Subscription, a reordered or replicated cart gets a fresh subscription, and on a retry a still-`draft` `send_invoice` invoice is sent.
- A recurring order now holds only the line the renewal invoice billed (its variant, quantity and unit amount, plus a gift line from a cart discount), created from a frozen cart pinned to the version read; a renewal cart with a shipping method or discount code is refused, and a renewal whose order total differs from the invoice total is created and logged as `RENEWAL_TOTAL_DIVERGENCE`.
- The processor's `semver` dependency goes to 7.8.6, which addresses advisory GHSA-rfgr-cjwv-66j6.

**Configuration:**

- New setting `CT_CUSTOM_TYPE_STRIPE_TRANSACTION_KEY` (processor): optional, default `payment-connector-stripe-transaction`
- New setting `STRIPE_ACCEPTED_APPLICATION_KEYS` (processor): optional
- New setting `STRIPE_ACCEPTED_PAYMENT_INTERFACES` (processor): optional
- New setting `STRIPE_ACCEPTED_PROCESSOR_URLS` (processor): optional
- New setting `STRIPE_CREDENTIALS_MASTER_KEY` (processor): optional
- New setting `STRIPE_MULTI_ACCOUNT_ENABLED` (processor): optional, default `false`

---

### v1.7.11

**Changed:**

- Documentation and maintenance updates.

**Fixed:**

- When a paid subscription's first invoice is not confirmed as an order, the Stripe subscription's collection is paused (kept as draft) and the commercetools payment is flagged. The hold is reversible; clearing the flag resumes later cycles.
- Subscription first-cycle and renewal invoices preserve the complete checkout shipping address; a cart without a complete address still receives the charge address.
- The subscription first-cycle amount check compares the full invoice total (after discounts), so a customer balance no longer blocks a legitimate order.
- On a subscription cart, a discount the connector cannot represent exactly on Stripe's first invoice is refused with HTTP 400 before any Stripe object is created: a single relative code on a single-line subscription is accepted, while codes on prorated anchors, trials that also bill fees, automatic or code-less discounts, and more than one total-price code are refused. Stripe's first-invoice collection must equal the cart total.
- A cart with more than one subscription line item is refused with HTTP 400 before any Stripe object is created.
- Custom line items on a subscription cart (for example a setup fee or service charge) are billed on the subscription's first invoice at their total price, using a Stripe product reused per slug; non-positive items are skipped.
- Stripe error objects in the processor's logs are redacted to a diagnostic whitelist, so logs never contain payment client secrets or bank-transfer instructions; HTTP responses are unchanged.

---

### v1.7.10

**Changed:**

- Documentation and maintenance updates.

**Fixed:**

- Bump vite to 7.3.7 for CVE-2026-112942

---

### ACH Direct Debit on Subscriptions

Adds ACH Direct Debit (`us_bank_account`) as a subscription payment method, and the async-rail safety work
around it. **No configuration**: ACH is a Stripe Dashboard toggle, and none of this is behind a flag.

**Added:**

- **ACH Direct Debit on subscriptions**: `POST /subscription/confirm` now retrieves the real PaymentIntent status. `succeeded`/`requires_capture` → `Charge/Success`; `processing` (the ACH debit is in flight, ~2–4 business days) → `Charge/Pending`, resolved later by `invoice.paid` (→ `Success`) or `invoice.payment_failed` (→ `Failure`). Any other status throws as out of scope. A subscription can now sit in `Charge/Pending` for days with no order yet; consumers must handle that state.
- **ACH late-return flagging**: a subscription-invoice `payment_intent.payment_failed` arriving *after* the invoice was already paid is a post-settlement bank reversal, possible for ~60 days. `processSubscriptionEventLateReturn` now sets the native `paymentStatus.interfaceCode='ach_late_return'` (plus a human-readable `interfaceText`) — but only when an existing `Charge/Success` proves the money had settled; a still-`Pending` charge is an ordinary failure owned by `invoice.payment_failed`. No transaction, order-state or custom-field change: resolution stays in the Stripe Dashboard, like a dispute. The flag should be wired to an alerting channel.
- **`customer.subscription.deleted` is now registered and handled**: `processSubscriptionEventDeleted` resolves the cart from the subscription's `ct_payment_id` metadata and unfreezes it — idempotent, skips a cart that is not frozen, and touches no payment or order state. The cart still stays frozen through the Smart Retry window; only terminal cancellation releases it.

**Changed:**

- **A transient commercetools write failure in a subscription handler now makes Stripe redeliver.** Errors matching a transient pattern (`ConcurrentModification | 409 | 429 | 502 | 503 | ETIMEDOUT | ECONNRESET`) are now rethrown, which responds non-2xx and lets Stripe's own redelivery recover. Permanent errors — bad credentials, a missing customer — keep the previous logged-and-swallowed behaviour.

**Fixed:**

- A freeze on the micro-deposit rail (new `isMicrodepositNextAction`, kept separate from `isBankTransferNextAction`).
- **The subscription-invoice guard is now keyed on the connector's own metadata.** Now keyed on `METADATA_SUBSCRIPTION_ID_FIELD`, with the invoice reads kept as a fallback for accounts pinned to a pre-Basil version. This also covers `payment_intent.processing` and `payment_intent.payment_failed`, not just the `succeeded` cases.

**Documentation:**

- `context/business-rules/payment-confirmation.md` gains the backstop rule, and `context/business-rules/subscription-lifecycle.md` the async `Charge/Pending` states.

**Out of scope, by decision:**

- **ACH micro-deposit verification on subscriptions.** `confirmSubscriptionPayment` throws on `requires_action`, so the rail is not offered for a subscription cart. The one-time path handles micro-deposits; extending it to subscriptions is separate work.
- **Modelling an ACH late return as a commercetools reversal.** Reversals stay with Stripe, in line with the same decision already taken for disputes and chargebacks.

---

### Bank Transfers (`customer_balance`)

Adds bank transfers as a payment method. **Ships disabled**: nothing changes for an existing deployment
unless `STRIPE_PAYMENT_FLOW=pi_first` is set. For a merchant on default settings that variable is the
entire configuration, alongside the Bank transfers toggle they already control in the Stripe Dashboard.

**Added:**

- **`STRIPE_PAYMENT_FLOW`**: `deferred` (default) or `pi_first`. Selects how Stripe Elements is initialised. Bank transfers and BLIK cannot render in the deferred flow at all; `pi_first` creates the PaymentIntent before the Element mounts and initialises Elements with its `clientSecret`. An invalid value is reported to the deploy log and falls back to `deferred` rather than aborting startup.
- **`STRIPE_PAYMENT_BEHAVIOR_RULES`**: JSON map of cart country or commercetools store key to per-market overrides. Supports `flowType`, `captureMethod`, `setupFutureUsage` and `euBankTransferCountry`.
- **`euBankTransferCountry`**: the only new rule field, and optional. Chooses which of the merchant's IBANs a EUR shopper is instructed to wire funds to. Omit it and Stripe shows an Irish IBAN; the payment works either way. Accepts `DE`, `FR`, `IE`, `NL` — Stripe's IBAN-localisation list, which is *not* the list of markets that can pay: EUR bank transfers are accepted for accounts in 34 countries, so a Spanish merchant takes them and still shows one of those four IBANs.
- **Webhook events**: `payment_intent.partially_funded`, `customer_cash_balance_transaction.created`, `refund.updated` and `refund.failed` are now registered and routed.
- **`/pending` support**: `payment_intent.requires_action` carrying `display_bank_transfer_instructions` writes an `Authorization/Pending` for the full amount, and the order is created only when funds arrive.

**Changed:**

- **The cart is no longer frozen when the PaymentIntent is created.** Each rail now freezes at its own commitment point — instant rails at confirmation, bank transfer when Stripe issues funding instructions.
- **Confirmation validates the cart's current total.**
- `confirmPayments` now logs why it rejected a confirmation.
- `refunds.create` now carries an idempotency key and stamps the commercetools payment id onto the refund's metadata.
- `customer_balance` payment method options supplied by the client are discarded rather than rejected. The protection that matters — a browser must not choose which bank account funds are wired to — is unchanged.

**Fixed:**

- **`isFromSubscriptionInvoice` is now keyed on the connector's own `subscription_id` metadata.**
- **A rejected refund now writes a correcting `Refund/Failure`.** `charge.refunded` fires when the Refund object is *created* — which on a delayed rail is not the same as succeeded, since a bank-transfer refund is created `pending`. `refund.updated` and `refund.failed` are now handled and write a correcting `Refund/Failure`.
- The `capture_method` override on bank-transfer carts no longer rewrites `automatic_async`, which is compatible with `customer_balance`.

**Documentation:**

- `context/business-rules/refunds-and-disputes.md` separates refunds, card chargebacks and ACH revocations, with sources. Records that disputes stay in the Stripe Dashboard for every connector, and that a bank transfer has no dispute object at all: reversal is possible only in USD and CAD, within five days, and surfaces as a `customer_cash_balance_transaction` of type `funding_reversed`.
- `context/workflows/process-bank-transfer-payment.md`.

**Out of scope, by decision:**

- **Bank transfer on subscriptions.** Declined by Stripe on 2026-08-06: a renewal debits a cash balance the shopper must keep pre-funded, which needs a top-up flow, handling for an empty balance at renewal, and cash-balance reconciliation. Both guards enforcing this record that reason.
- **Refund destination.** Stripe's default is used; a per-market toggle is a backlog item.
- **Guest bank transfers.** Not a decision but a Stripe constraint — `customer_balance` requires a Customer object, so the method never renders for an unauthenticated cart.

---

### Subscription Confirm Ownership Binding and Error Sanitization

Adds ownership binding on `POST /subscription/confirm`, and sanitizes an error response on the same route.

**Security:**
- **Subscription confirm ownership binding**: Now rejects unless `paymentReference` is a member of `cart.paymentInfo.payments[].id`, with a mode-aware `interfaceId` check. The pattern is documented in `context/business-rules/payment-ownership-binding.md` so future caller-facing confirmation endpoints apply it directly.
- **Error response sanitization**: Now returns `error.message` or a generic message only, matching the pattern already used elsewhere in the route.
- **Server-side error log sanitization**: `updatePaymentIntentStripeSuccessful` now uses `log.error('Error updating PaymentIntent to successful in CT', { error })`, consistent with every other catch block in `stripe-payment.service.ts`.
- **Dependency updates**: pinned `fast-uri@3.1.4` (processor + enabler), `immutable@5.1.9` (enabler), `find-my-way@9.7.0` and `qs@6.15.3` (processor), and `postcss@8.5.24`, `minimatch@10.2.6`/`brace-expansion@5.0.8` (enabler) via `overrides` to clear high-severity SCA findings. Removed the unused `@fastify/static` dependency from processor, which also cleared its own high-severity finding (`GHSA-8pvw-jcv7-9cmj`, `GHSA-83w8-p2f5-377r`).

---

### Subscription Webhook Payment De-duplication and First-Cycle Order Fixes

Corrects subscription payment/order handling on recurring cycles and first-cycle order creation.

**Fixed:**
- **Subscription webhooks**: `invoice.paid` (`processSubscriptionEventPaid`) is now the single source of truth for subscription payments. Subscription-invoice `charge.succeeded` / `payment_intent.succeeded` events are ignored in the webhook route via `isFromSubscriptionInvoice()`. **This supersedes** the `charge.succeeded` config-branching (`handleRecurringChargeOrder`) described in the previous entry — `processSubscriptionEventCharged` is now `@deprecated` and no longer wired.
- **Transactions keyed by Stripe invoice id**: subscription CT transactions are keyed by the invoice id (`in_…`) instead of the PaymentIntent id; recurring mixed-cart order composition is corrected accordingly.
- **PaymentIntent metadata under the invoice-id scheme**: Stripe PaymentIntent metadata (CT order / payment ids) continues to be updated correctly under the new invoice-id keying.
- **First-cycle order created from the frozen cart**: the first subscription order is created from the frozen cart.
- **First-cycle failure handling**: a failed first-cycle payment yields the expected behavior; the failure is reflected on the CT payment/order.
- **Product sale price honored**: subscription line items now charge the effective per-unit amount (`price.discounted ?? price.value`), so a product's sale price is used instead of the list price. Cart-level coupons remain out of scope.

**Security:**
- Processor and Enabler: updated dependencies via `npm audit fix`.

**Config & Docs:**
- Documented `STRIPE_SUBSCRIPTION_PAYMENT_HANDLING` in `processor/.env.template`.
- Refreshed the connector `context/` (recurring-billing, recurring-payment workflow).

---

### Subscription Order Creation Improvements

**Added:**
- **`OrderPaymentState` enum**: Introduced `Paid` and `Failed` states to represent the CT order payment outcome per event type. Failed subscription events now create orders with `paymentState: Failed` instead of `Paid`.
- **Shared `createSubscriptionOrderFromCart` helper**: Consolidates the address-update + order-creation tail block that was duplicated across `processSubscriptionEventPaid`, `processSubscriptionEventCharged`, and `processSubscriptionEventFailed`.
- **Concurrent-event handling**: `createSubscriptionOrderFromCart` catches `ConcurrentModification` / `409` version-conflict errors and skips gracefully, preventing duplicate order creation when `invoice.paid` and `charge.succeeded` fire in quick succession.

**Changed:**
- **Config-based branching in `processSubscriptionEventCharged`**: Recurring `charge.succeeded` events now respect the `subscriptionPaymentHandling` config (`createOrder` vs. `addToExisting`) through a new `handleRecurringChargeOrder` private method, consistent with how `invoice.paid` already worked.
- **`handleSubscriptionPaymentCreateNewOrder`**: Now accepts an optional `paymentState` parameter (defaults to `Paid`) passed through to order creation.
- **`createOrderFromCart`**: Now accepts an optional `paymentState` parameter (defaults to `Paid`) instead of hardcoding `'Paid'`.
- **`StripePaymentService.createOrder`**: Forwards `paymentState` to `createOrderFromCart`.

**Refactored:**
- Extracted `handleRecurringChargeOrder`, `handleFailedEventOrder`, and `resolveFailedPayment` private methods to reduce cognitive complexity in `processSubscriptionEventCharged` and `processSubscriptionEventFailed`.
- Extracted `hasCompleteAddress`, `unfreezeCartIfNeeded`, and `refreezeCart` private methods from `updateCartAddress` to reduce cognitive complexity and improve readability.
- Removed unused `Stripe` import from `ct-payment-creation.service.ts`.

**Tests:**
- Added `stripe-subscription.service.payment.spec.ts` with coverage for: concurrent events, cart state validation (`Ordered` guard), payment state propagation (`Paid` / `Failed`), and config-based branching.

**Security:**
- Processor: resolved `brace-expansion` advisory (`GHSA-f886-m6hf-6m8v`) by adding an `overrides` entry pinning `brace-expansion` to `2.0.3`.
- Enabler: updated `vite` to `^7.3.2`.

---

### Cart Freezing and Unfreezing for Express Checkout

**Added:**
- **Cart Protection During Payment Flow**: Carts are automatically frozen after PaymentIntent or Subscription creation to prevent modifications during the payment process
- **Temporary Cart Unfreezing for Express Checkout**: Carts are temporarily unfrozen during Express Checkout shipping operations to allow address and shipping method updates
- **Automatic Cart Re-freezing**: Carts are automatically re-frozen after Express Checkout shipping updates complete
- **Cancellation Handling**: When Express Checkout is cancelled, the cart remains unfrozen to allow users to modify the cart

**Changed:**
- **Express Checkout Shipping Methods**: `getShippingMethods()` now temporarily unfreezes frozen carts to update shipping addresses and methods
- **Express Checkout Shipping Updates**: `updateShippingRate()` now temporarily unfreezes frozen carts to update selected shipping methods
- **Express Checkout Cancellation**: `removeShippingRate()` unfreezes carts when users cancel Express Checkout, allowing cart modifications

**Technical Details:**

#### Cart Freezing Behavior
The connector implements cart freezing to protect cart integrity during payment flows:

1. **After Payment Creation**: When a PaymentIntent is created, the cart is frozen to prevent modifications (products, quantities, discounts, addresses, shipping)
2. **After Subscription Creation**: When a subscription is created, the cart is frozen to maintain consistency between commercetools and Stripe
3. **During Express Checkout**: Frozen carts are temporarily unfrozen to allow Express Checkout components to update shipping information
4. **After Express Checkout Updates**: Carts are automatically re-frozen after shipping updates complete
5. **On Cancellation**: If Express Checkout is cancelled, the cart remains unfrozen to allow user modifications

#### Express Checkout Flow
The Express Checkout shipping service handles cart state management:

```typescript
// Example: getShippingMethods flow
const wasFrozen = isCartFrozen(ctCart);
if (wasFrozen) {
  cartToUpdate = await unfreezeCart(ctCart);
  // Update shipping address and methods
  updatedCart = await updateShippingAddress(cartToUpdate, address);
  // Re-freeze after updates
  updatedCart = await freezeCart(updatedCart);
}
```

#### Benefits
- **Express Checkout Compatibility**: Allows Express Checkout to update shipping information even when cart is frozen
- **User Experience**: Maintains cart state appropriately based on payment flow stage

#### Files Modified
- `processor/src/services/stripe-shipping.service.ts`: Added cart freezing/unfreezing logic for Express Checkout operations
- `processor/src/services/stripe-payment.service.ts`: Added cart freezing after PaymentIntent creation
- `processor/src/services/stripe-subscription.service.ts`: Added cart freezing after subscription creation
- `processor/src/services/commerce-tools/cart-client.ts`: Contains `freezeCart()`, `unfreezeCart()`, and `isCartFrozen()` utility functions

---

### Boleto Payment Handling Enhancement

**Added:**
- **Special Boleto Flow Handling**: Added special handling for Boleto payments when `paymentIntent.status === "requires_action"` with `next_action.type === "boleto_display_details"`
- **Correct Payment Completion**: Boleto payments now complete successfully when vouchers are generated, as this is the expected completion flow for Boleto payments
- **Improved Error Handling**: Other payment methods with `requires_action` status continue to follow the original error handling flow

**Technical Details:**

#### Boleto Payment Flow
For Boleto payments, when Stripe returns a payment intent with `status === "requires_action"` and `next_action.type === "boleto_display_details"`, this indicates that the voucher has been successfully generated. This is the normal completion state for Boleto payments, not an error condition.

The implementation in `enabler/src/services/stripe-service.ts`:
```typescript
if (paymentIntent.status === "requires_action") {
  // Boleto: voucher was generated successfully - this is the expected flow
  if (paymentIntent.next_action?.type === "boleto_display_details") {
    return paymentIntent;
  }

  // For all other requires_action types, follow the original flow
  const error: any = new Error("Payment requires additional action");
  error.type = "requires_action";
  error.next_action = paymentIntent.next_action;
  throw error;
}
```

#### Benefits
- **Correct Boleto Flow**: Boleto payments complete successfully when vouchers are generated
- **Better User Experience**: Users can see their Boleto vouchers without encountering errors
- **Proper Error Handling**: Other payment methods that require action still trigger appropriate error handling
- **Stripe API Compliance**: Aligns with Stripe's Boleto payment flow expectations

#### Files Modified
- `enabler/src/services/stripe-service.ts`: Added special handling for Boleto `boleto_display_details` action type

---

### Enhanced Enabler Configuration with stripeConfig Support

**Added:**
- **Frontend Configuration Override**: New `stripeConfig` option in Enabler allows frontend to override backend configuration for Stripe Elements and PaymentIntent
- **Stripe Elements Configuration**: Support for overriding `appearance`, `layout`, and `collectBillingAddress` from frontend
- **Payment Method Options**: Support for configuring payment method-specific options (e.g., PIX expiration, Boleto settings) via `paymentIntent.paymentMethodOptions`
- **Type-Safe Configuration**: Uses native Stripe types (`Appearance`, `LayoutObject`) for better type safety and autocompletion

**Technical Details:**

#### stripeConfig Structure
The new `stripeConfig` option in `EnablerOptions` provides:
- **`elements`**: Configuration for Stripe Elements
  - `appearance`: Overrides `STRIPE_APPEARANCE_PAYMENT_ELEMENT` or `STRIPE_APPEARANCE_EXPRESS_CHECKOUT`
  - `layout`: Overrides `STRIPE_LAYOUT` configuration
  - `collectBillingAddress`: Overrides `STRIPE_COLLECT_BILLING_ADDRESS` setting
- **`paymentIntent`**: Configuration for PaymentIntent creation
  - `paymentMethodOptions`: Payment method-specific options (e.g., `pix.expires_after_seconds`, `boleto.expires_after_days`)

#### Usage Example
```typescript
const enabler = new Enabler({
  processorUrl: PROCESSOR_URL,
  sessionId: sessionId,
  paymentElementType: 'paymentElement',
  stripeConfig: {
    elements: {
      appearance: {
        theme: 'night',
        variables: { colorPrimary: '#7c3aed' },
      },
      layout: {
        type: 'accordion',
        defaultCollapsed: false,
      },
      collectBillingAddress: 'never',
    },
    paymentIntent: {
      paymentMethodOptions: {
        pix: { expires_after_seconds: 3600 },
      },
    },
  },
});
```

#### Benefits
- **Frontend Control**: Merchants can customize Stripe Elements appearance per implementation without backend changes
- **Payment Method Customization**: Configure payment method-specific options (PIX, Boleto, etc.) from frontend
- **Type Safety**: Native Stripe types ensure correct configuration
- **Backward Compatible**: All `stripeConfig` properties are optional

#### Files Modified
- `enabler/src/payment-enabler/payment-enabler.ts`: Added `stripeConfig` to `EnablerOptions` interface
- `enabler/src/payment-enabler/payment-enabler-mock.ts`: Implemented `stripeConfig` handling
- `enabler/src/dropin/dropin-embedded.ts`: Integrated `stripeConfig` for payment intent creation
- `enabler/index.html`: Added example usage of `stripeConfig`

---

### New POST /payments Endpoint with Payment Method Options

**Added:**
- **New Endpoint**: `POST /payments` endpoint that accepts payment method options in request body
- **Payment Method Options Support**: Allows frontend to specify payment method-specific options (e.g., PIX expiration, multicapture settings) when creating payment intents
- **Backward Compatibility**: Existing `GET /payments` endpoint remains unchanged for backward compatibility

**Technical Details:**

#### Endpoint Details
- **Route**: `POST /payments`
- **Authentication**: Session authentication required
- **Request Body**: 
  ```typescript
  {
    paymentMethodOptions?: Record<string, Record<string, unknown>>
  }
  ```
- **Response**: Same as `GET /payments` (PaymentResponseSchemaDTO)

#### Use Cases
- Configure PIX payment expiration times
- Set Boleto expiration dates
- Configure multicapture settings per payment
- Customize payment method behavior on a per-payment basis

#### Files Modified
- `processor/src/routes/stripe-payment.route.ts`: Added new POST endpoint
- `processor/src/services/stripe-payment.service.ts`: Enhanced `createPaymentIntent` to accept payment method options
- `processor/src/services/types/stripe-payment.type.ts`: Added request schema types

#### Benefits
- **Flexible Configuration**: Per-payment customization of payment method options
- **Frontend Control**: Frontend can specify payment options without backend changes
- **Backward Compatible**: Existing GET endpoint continues to work

---

### New Environment Variables and Configuration Options

**Added:**
- **`CTP_CHECKOUT_URL`**: New required environment variable for commercetools Checkout API URL
- **`STRIPE_API_VERSION`**: Optional environment variable for Stripe API version (default: `2025-12-15.clover`)
- **`HEALTH_CHECK_TIMEOUT`**: Optional environment variable for health check timeout in milliseconds (default: `5000`)
- **`LOGGER_LEVEL`**: Optional environment variable for logging level (default: `info`)
- **Custom Type Configuration Variables**: New environment variables for customizing commercetools custom type keys:
  - `CT_CUSTOM_TYPE_LAUNCHPAD_PURCHASE_ORDER_KEY` (default: `payment-launchpad-purchase-order`)
  - `CT_CUSTOM_TYPE_STRIPE_CUSTOMER_KEY` (default: `payment-connector-stripe-customer-id`)
  - `CT_CUSTOM_TYPE_SUBSCRIPTION_LINE_ITEM_KEY` (default: `payment-connector-subscription-line-item-type`)
  - `CT_PRODUCT_TYPE_SUBSCRIPTION_KEY` (default: `payment-connector-subscription-information`)

**Technical Details:**

#### New Required Variables
- **`CTP_CHECKOUT_URL`**: Required for commercetools Checkout API integration
  - Example: `https://checkout.europe-west1.gcp.commercetools.com`
  - Used for checkout-related operations

#### New Optional Variables
- **`STRIPE_API_VERSION`**: Controls which Stripe API version to use
  - Default: `2025-12-15.clover`
  - Allows merchants to pin to specific Stripe API versions

- **`HEALTH_CHECK_TIMEOUT`**: Configures health check timeout
  - Default: `5000` milliseconds
  - Used in `/operations/status` endpoint

- **`LOGGER_LEVEL`**: Sets logging verbosity
  - Default: `info`
  - Values: `error`, `warn`, `info`, `debug`

#### Custom Type Variables
These variables allow customization of commercetools custom type keys used by the connector:
- Used during post-deploy script execution
- Allows merchants to use custom naming conventions
- All have sensible defaults matching the connector's standard naming

#### Files Modified
- `processor/src/config/config.ts`: Added new configuration variables
- `connect.yaml`: Added new environment variables to deployment configuration
- `processor/src/services/stripe-payment.service.ts`: Integrated `CTP_CHECKOUT_URL` usage

#### Migration Guide
- **For New Deployments**: Set `CTP_CHECKOUT_URL` as required variable
- **For Existing Deployments**: Add `CTP_CHECKOUT_URL` to your environment variables
- **Optional Variables**: Can be added as needed for customization

---

### Current Project Dependencies

---

### Multiple Refunds and Multicapture Implementation

**Added:**
- **Multicapture Support**: Enhanced `capturePayment()` method to support multiple partial captures with proper `final_capture` handling
- **Advanced Refund Processing**: New `processStripeEventRefunded()` method that fetches refund details from Stripe API for accurate refund amounts and IDs
- **Multicapture Event Handling**: New `processStripeEventMultipleCaptured()` method for handling incremental capture amounts using previous attributes
- **Enhanced Webhook Routing**: Added dedicated handlers for `charge.updated` and `charge.refunded` events with proper routing logic
- **New Event Type Support**: Added `CHARGE__UPDATED` event type to StripeEvent enum for multicapture support
- **Comprehensive Test Coverage**: Updated test suites to cover new multicapture and refund functionality

**Changed:**
- **Simplified Payment Updates**: Removed manual commercetools payment updates from capture/cancel methods (now handled automatically by webhooks)
- **Enhanced Event Converter**: Updated `StripeEventConverter` to handle `CHARGE__UPDATED` events and removed captured-only restriction for refunds
- **Improved Webhook Logic**: Enhanced webhook routing to properly handle subscription vs. non-subscription events for refunds and multicapture
- **Better Error Handling**: Added comprehensive validation and error handling for multicapture scenarios

**Technical Details:**

#### Multicapture Implementation
- **Partial Capture Detection**: Automatically detects partial captures by comparing `amount_received` with `amountPlanned`
- **Final Capture Handling**: Sets `final_capture: false` for partial captures to allow future captures
- **Incremental Amount Calculation**: Calculates incremental captured amounts by comparing current and previous `amount_captured` values
- **Balance Transaction Tracking**: Uses Stripe balance transaction ID as PSP reference for better tracking

#### Enhanced Refund Processing
- **API-Based Refund Details**: Fetches actual refund details from Stripe API instead of relying on event data
- **Accurate Amount Tracking**: Uses actual refund amounts and IDs from Stripe API for precise transaction records
- **Multiple Refund Support**: Handles scenarios with multiple refunds on the same charge
- **Comprehensive Logging**: Enhanced logging for refund processing with detailed transaction information

#### Webhook Event Routing
- **Dedicated Handlers**: Separate processing methods for different event types (refunds vs. multicapture)
- **Subscription Awareness**: Proper routing between subscription and non-subscription event handling
- **Event Type Support**: Added support for `charge.updated` events for multicapture scenarios

#### Files Modified
- `processor/src/services/stripe-payment.service.ts`: Added multicapture and refund processing methods
- `processor/src/routes/stripe-payment.route.ts`: Enhanced webhook routing for new event types
- `processor/src/services/converters/stripeEventConverter.ts`: Added CHARGE__UPDATED support
- `processor/src/services/types/stripe-payment.type.ts`: Added CHARGE__UPDATED event type
- `processor/test/services/stripe-payment.service.spec.ts`: Updated tests for new functionality
- `processor/test/routes.test/stripe-payment.spec.ts`: Enhanced webhook routing tests
- `processor/test/services/converters/stripeEvent.converter.spec.ts`: Added converter tests for new events

#### Benefits
- **Flexible Payment Capture**: Support for multiple partial captures on the same payment intent
- **Accurate Refund Tracking**: Precise refund amount and ID tracking using Stripe API
- **Better Transaction Management**: Improved transaction handling with proper PSP reference tracking
- **Enhanced Webhook Processing**: More robust webhook event handling with dedicated processors
- **Improved Error Handling**: Better validation and error management for edge cases

#### Breaking Changes
None - all changes are backward compatible and enhance existing functionality.

#### Migration Guide
No migration required - existing functionality remains unchanged with enhanced capabilities.

#### Performance Impact
- **Improved Efficiency**: Reduced manual payment updates through webhook-based processing
- **Better API Utilization**: More efficient use of Stripe API for refund and capture operations
- **Enhanced Logging**: Better debugging capabilities with comprehensive transaction logging

#### Security
- **Enhanced Validation**: Improved validation for multicapture and refund scenarios
- **Accurate Transaction Records**: More precise transaction tracking improves audit capabilities

---

### Refactored Price Synchronization Configuration (Breaking Change)

**Breaking Change:**
- **Removed `upcomingInvoice` option** from `STRIPE_SUBSCRIPTION_PAYMENT_HANDLING` environment variable
- **Added new environment variable**: `STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED` for price synchronization control
- **Added comprehensive documentation**: New `docs/subscription-price-synchronization.md` file covering price synchronization and enhanced subscription management

**Rationale:**
The `upcomingInvoice` option was confusing because it mixed payment handling strategy with price synchronization functionality. Price synchronization is independent of how payments are handled and should be controlled separately.

**Migration Guide:**
- **Old Configuration**: `STRIPE_SUBSCRIPTION_PAYMENT_HANDLING=upcomingInvoice`
- **New Configuration**: 
  ```bash
  STRIPE_SUBSCRIPTION_PAYMENT_HANDLING=createOrder  # or addPaymentToOrder
  STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED=true
  ```

**Updated Configuration Options:**
- **`STRIPE_SUBSCRIPTION_PAYMENT_HANDLING`**: Now only handles payment strategy:
  - `createOrder` (default): Creates a new order for each subscription payment
  - `addPaymentToOrder`: Adds payment to existing order
- **`STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED`**: New boolean flag for price synchronization:
  - `true`: Enables automatic price synchronization via `invoice.upcoming` webhook (price changes take effect in **current** billing cycle)
  - `false` (default): Price updates happen via `createOrder` method after payment (price changes take effect in **next** billing cycle)

**Benefits:**
- **Clearer separation of concerns**: Payment handling vs price synchronization
- **More flexible configuration**: Can enable price sync with any payment handling strategy
- **Better naming**: `STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED` clearly indicates its purpose
- **Easier to understand**: No confusion about what `upcomingInvoice` actually does

---

### Enhanced Subscription Service Architecture and Testing Infrastructure

**Added:**
- **New Price Client Service**: Added `price-client.ts` service for enhanced product price management and retrieval
- **Comprehensive Test Suite Restructuring**: Split subscription service tests into focused modules:
  - `stripe-subscription.service.business-logic.spec.ts`: Business logic and payment handling tests
  - `stripe-subscription.service.core.spec.ts`: Core subscription functionality tests
  - `stripe-subscription.service.lifecycle.spec.ts`: Subscription lifecycle management tests
  - `stripe-subscription.service.payment.spec.ts`: Payment processing and confirmation tests
  - `stripe-subscription.service.price.spec.ts`: Price management and calculation tests
  - `stripe-subscription.service.utils.spec.ts`: Utility functions and helper method tests
- **Enhanced Configuration Testing**: Added `config.spec.ts` for comprehensive configuration validation
- **Improved Mock Data Management**: Enhanced mock data structures for better test coverage and reliability
- **Advanced Payment Intent Handling**: Enhanced error handling for payment intents with additional status checks
- **Enhanced Subscription Metadata Management**: Improved metadata tracking for subscriptions with comprehensive field mapping

**Changed:**
- **Subscription Service Refactoring**: Major architectural improvements to the subscription service with better separation of concerns
- **Test Coverage Enhancement**: Achieved comprehensive test coverage across all subscription service methods and edge cases
- **Mock Data Improvements**: Enhanced mock data structures for shipping information, Stripe API responses, and subscription scenarios
- **Error Handling Improvements**: Better error management throughout the subscription service with detailed logging
- **Payment Processing Enhancements**: Improved payment intent configuration with conditional shipping and advanced payment method options

**Technical Details:**

#### New Price Client Service Features
- **`getProductById()`**: Retrieves products with expanded price information
- **`getProductMasterPrice()`**: Gets current price from product master variant
- **Enhanced Price Management**: Comprehensive price retrieval with error handling and logging

#### Test Architecture Improvements
- **Modular Test Structure**: Tests organized by functionality for better maintainability
- **Comprehensive Coverage**: All subscription service methods now have dedicated test coverage
- **Enhanced Mock Data**: Improved mock data for realistic testing scenarios
- **Better Test Organization**: Clear separation between unit tests and integration tests

#### Subscription Service Enhancements
- **Improved Method Signatures**: Updated method signatures for better type safety
- **Enhanced Error Handling**: Comprehensive error handling with detailed error messages
- **Better Logging**: Enhanced logging throughout the service for better debugging
- **Metadata Management**: Improved metadata handling for subscriptions and payments

#### Files Added
- `processor/src/services/commerce-tools/price-client.ts`: New price management service
- `processor/test/config/config.spec.ts`: Configuration testing
- `processor/test/services/commerce-tools/price-client.spec.ts`: Price client tests
- `processor/test/services/stripe-subscription.service.business-logic.spec.ts`: Business logic tests
- `processor/test/services/stripe-subscription.service.core.spec.ts`: Core functionality tests
- `processor/test/services/stripe-subscription.service.lifecycle.spec.ts`: Lifecycle tests
- `processor/test/services/stripe-subscription.service.payment.spec.ts`: Payment tests
- `processor/test/services/stripe-subscription.service.price.spec.ts`: Price management tests
- `processor/test/services/stripe-subscription.service.utils.spec.ts`: Utility tests

#### Files Modified
- `processor/src/services/stripe-subscription.service.ts`: Major refactoring and enhancements
- `processor/src/config/config.ts`: Added new configuration options
- `processor/src/services/types/stripe-subscription.type.ts`: Enhanced type definitions
- `processor/test/services/stripe-subscription.service.spec.ts`: Restructured main test file
- Multiple test utility files: Enhanced mock data and test helpers

### Performance Impact
- **Improved Test Performance**: Modular test structure allows for faster, focused testing
- **Better Error Handling**: Reduced failed operations through improved error management
- **Enhanced Logging**: Better debugging capabilities with comprehensive logging
- **Optimized Price Retrieval**: More efficient product price management

### Security
- **Enhanced Validation**: Improved validation for subscription operations
- **Comprehensive Testing**: Enhanced security through comprehensive test coverage

---

### Added invoice.upcoming Webhook Event Support and Subscription Configuration

**Added:**
- **New Webhook Event**: Added support for `invoice.upcoming` webhook event to handle upcoming subscription invoice notifications
- **Enhanced Webhook Configuration**: Updated webhook endpoint configuration to include the new event type
- **New Configuration Options**: Added environment variables to control subscription payment handling and price synchronization
- **Comprehensive Documentation**: Updated documentation in both processor README and main project README
- **Improved Test Coverage**: Added comprehensive test coverage to verify webhook configuration includes the new event

**Configuration Options:**
- **`STRIPE_SUBSCRIPTION_PAYMENT_HANDLING`**: Controls payment handling strategy:
  - `createOrder` (default): Creates a new order for each subscription payment
  - `addPaymentToOrder`: Adds payment to existing order
- **`STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED`**: Controls automatic price synchronization:
  - `true`: Enables automatic price synchronization via `invoice.upcoming` webhook
  - `false` (default): Disables price synchronization

**Technical Details:**
- Added `invoice.upcoming` to the webhook endpoint configuration in `processor/src/connectors/actions.ts`
- Enhanced test coverage in `processor/test/connectors/actions.spec.ts` to verify webhook configuration
- Updated `processor/README.md` to document the new configuration options and deprecate old environment variable
- Added subscription configuration variables to main project README environment variables section
- Replaced deprecated `CREATE_NEW_ORDER_FOR_SUBSCRIPTION_PAYMENTS` with new configuration system

---

### Enhanced Payment Amount Handling and Error Management

**Added:**
- **Extended PaymentAmount Type**: Created `ExtendedPaymentAmount` interface that extends the base `PaymentAmount` type to include `totalCentAmount` property for quantity calculations
- **Enhanced Payment Intent Error Handling**: Added comprehensive error handling for additional payment intent statuses including `requires_action` and `payment_failed`

**Changed:**
- **`getLineItemPriceId()` Method**: Now uses `ExtendedPaymentAmount` type for better type safety and quantity support
- **`getSubscriptionPaymentAmount()` Method**: Returns `ExtendedPaymentAmount` with proper quantity calculations
- **Payment Intent Status Handling**: Enhanced error management for payment intents that require additional action or have failed payments

**Technical Details:**
- Added `ExtendedPaymentAmount` interface in `processor/src/services/types/stripe-subscription.type.ts`
- Updated subscription service methods to use the new extended type
- Enhanced `stripe-service.ts` in enabler to handle `requires_action` and `payment_failed` payment intent statuses
- Improved error messages and error object structure for better debugging


---

### Enhanced Subscription Service with Mixed Cart Support and One-Time Item Invoicing

### Added
- **One-Time Item Invoicing**: New functionality to create separate invoices for one-time items in mixed carts, allowing better management of subscription + one-time item scenarios
- **Mixed Cart Support**: Enhanced subscription creation logic to handle carts containing both subscription items and one-time items
- **Line Item Price Management**: New method `getAllLineItemPrices()` to retrieve all line item prices excluding subscription items
- **Enhanced Error Handling**: Improved error handling for scenarios where no subscription product is found in the cart
- **Quantity Support**: Enhanced quantity handling for subscription items with proper validation
- **Comprehensive Test Coverage**: Expanded test coverage to validate new features and ensure correct behavior with mixed item carts
- **Attribute Name Prefix Support**: Added support for `stripeConnector_` prefixed attribute names in product types
- **Enhanced Product Type Management**: Improved product type creation and update logic with better error handling
- **Attribute Transformation Utility**: Enhanced `transformVariantAttributes` function to automatically strip `stripeConnector_` prefixes

### Changed
- **Subscription Creation Logic**: Updated to ensure only subscription and shipping items are included in Stripe subscriptions
- **Cart Validation**: Modified error handling to restrict subscriptions to a single line item in the cart, improving validation logic
- **Payment Amount Calculation**: Enhanced calculation of total payment amounts to account for item quantities
- **Product Type Attributes**: Updated all subscription-related product type attributes to use `stripeConnector_` prefix for better organization
- **Attribute Name Mapping**: Modified `transformVariantAttributes` to automatically map prefixed attribute names to internal field names
- **Product Type Update Logic**: Improved product type update process with better error handling and validation
- **Function Signatures**: Updated `handleRequest` function to support both synchronous and asynchronous operations
- **Dependency Updates**: Updated `dotenv` to version 17.2.0 and `eslint-plugin-jest` to version 29.0.1

### Technical Details

#### New Subscription Service Features
- **`getAllLineItemPrices()`**: Retrieves all line item prices excluding subscription items for one-time item processing
- **`createOneTimeItemsInvoice()`**: Creates separate Stripe invoices for one-time items in mixed carts
- **Enhanced `createSubscription()`**: Now handles mixed carts by creating separate invoices for one-time items
- **Quantity Support**: Proper handling of line item quantities in subscription creation
- **Mixed Cart Validation**: Improved validation for carts containing both subscription and one-time items

#### One-Time Item Invoicing Process
1. **Item Identification**: Automatically identifies one-time items (non-subscription items) in the cart
2. **Price Retrieval**: Gets Stripe price IDs for all one-time items
3. **Invoice Creation**: Creates separate Stripe invoices for one-time items with proper metadata
4. **Invoice Finalization**: Automatically finalizes invoices for immediate payment processing
5. **Metadata Tracking**: Includes cart ID and type metadata for proper tracking

#### Enhanced Subscription Management
- **New `updateSubscription` Method**: Comprehensive subscription update functionality for product variant and price changes
- **Product Variant Switching**: Support for switching between master variant and specific variants
- **Price Updates**: Automatic price synchronization with commercetools product pricing
- **Configuration Inheritance**: Subscription attributes automatically inherited from new product variants
- **API Endpoint**: New `POST /subscription-api/:customerId` endpoint for subscription updates
- **Use Cases**: Product variant changes, price updates, subscription configuration changes, product migration

#### Attribute Name Changes
All subscription-related product type attributes now use the `stripeConnector_` prefix:
- `stripeConnector_description` → maps to `description`
- `stripeConnector_recurring_interval` → maps to `recurring_interval`
- `stripeConnector_recurring_interval_count` → maps to `recurring_interval_count`
- `stripeConnector_off_session` → maps to `off_session`
- `stripeConnector_collection_method` → maps to `collection_method`
- `stripeConnector_days_until_due` → maps to `days_until_due`
- `stripeConnector_cancel_at_period_end` → maps to `cancel_at_period_end`
- `stripeConnector_cancel_at` → maps to `cancel_at`
- `stripeConnector_billing_cycle_anchor_day` → maps to `billing_cycle_anchor_day`
- `stripeConnector_billing_cycle_anchor_time` → maps to `billing_cycle_anchor_time`
- `stripeConnector_billing_cycle_anchor_date` → maps to `billing_cycle_anchor_date`
- `stripeConnector_trial_period_days` → maps to `trial_period_days`
- `stripeConnector_trial_end_date` → maps to `trial_end_date`
- `stripeConnector_missing_payment_method_at_trial_end` → maps to `missing_payment_method_at_trial_end`
- `stripeConnector_proration_behavior` → maps to `proration_behavior`

#### Enhanced Utility Functions
- **`transformVariantAttributes`**: Now automatically strips `stripeConnector_` prefixes from attribute names
- **`handleRequest`**: Updated to support async functions with proper error handling
- **Product Type Management**: Improved creation and update logic with comprehensive error handling

#### Files Modified
- `processor/src/services/stripe-subscription.service.ts`: Added mixed cart support and one-time item invoicing
- `processor/src/custom-types/custom-types.ts`: Updated all subscription attributes to use `stripeConnector_` prefix
- `processor/src/utils.ts`: Enhanced `transformVariantAttributes` function with prefix stripping
- `processor/src/connectors/actions.ts`: Improved product type management and async function support
- `processor/src/services/commerce-tools/product-type-client.ts`: Added `updateProductType` function
- `processor/test/services/stripe-subscription.service.spec.ts`: Added comprehensive tests for new features
- `processor/test/utils/utils.spec.ts`: Added tests for attribute name transformation
- `processor/package-lock.json`: Updated dependencies

#### Product Type Management Improvements
- **Smart Update Logic**: Checks if product type exists and compares attributes before updating
- **Product Usage Validation**: Prevents updates when product type is in use by existing products
- **Error Handling**: Comprehensive error handling with detailed logging
- **Graceful Degradation**: Continues deployment even if product type updates fail

#### Testing Enhancements
- Added test case for `stripeConnector_` prefix stripping in `transformVariantAttributes`
- Enhanced test coverage for attribute name transformation
- Added comprehensive tests for mixed cart scenarios and one-time item invoicing
- Improved test reliability and coverage

### Breaking Changes
None - all changes are backward compatible. The `transformVariantAttributes` function now handles both prefixed and non-prefixed attribute names.

### Migration Guide
No migration required - existing functionality remains unchanged. The system automatically handles both old and new attribute name formats.

### Dependencies
- Updated `dotenv` from 16.5.0 to 17.2.0
- Updated `eslint-plugin-jest` from 28.11.0 to 29.0.1

### Performance Impact
- Minimal performance impact
- Improved error handling reduces failed operations
- Better logging for debugging and monitoring
- Enhanced attribute name handling improves data consistency
- Mixed cart support provides more flexible cart configurations

### Security
- No security changes
- Enhanced validation for product type operations
- Better attribute name standardization enhances data integrity
- Proper invoice creation ensures secure payment processing

---

## [Previous] - Attribute Name Standardization and Product Type Management

### Added
- **Attribute Name Prefix Support**: Added support for `stripeConnector_` prefixed attribute names in product types
- **Enhanced Product Type Management**: Improved product type creation and update logic with better error handling
- **Attribute Transformation Utility**: Enhanced `transformVariantAttributes` function to automatically strip `stripeConnector_` prefixes
- **Comprehensive Test Coverage**: Added tests for attribute name transformation and prefix handling
- **Async Function Support**: Enhanced `handleRequest` function to properly support async operations

### Changed
- **Product Type Attributes**: Updated all subscription-related product type attributes to use `stripeConnector_` prefix for better organization
- **Attribute Name Mapping**: Modified `transformVariantAttributes` to automatically map prefixed attribute names to internal field names
- **Product Type Update Logic**: Improved product type update process with better error handling and validation
- **Function Signatures**: Updated `handleRequest` function to support both synchronous and asynchronous operations
- **Dependency Updates**: Updated `dotenv` to version 17.2.0 and `eslint-plugin-jest` to version 29.0.1

### Technical Details

#### Attribute Name Changes
All subscription-related product type attributes now use the `stripeConnector_` prefix:
- `stripeConnector_description` → maps to `description`
- `stripeConnector_recurring_interval` → maps to `recurring_interval`
- `stripeConnector_recurring_interval_count` → maps to `recurring_interval_count`
- `stripeConnector_off_session` → maps to `off_session`
- `stripeConnector_collection_method` → maps to `collection_method`
- `stripeConnector_days_until_due` → maps to `days_until_due`
- `stripeConnector_cancel_at_period_end` → maps to `cancel_at_period_end`
- `stripeConnector_cancel_at` → maps to `cancel_at`
- `stripeConnector_billing_cycle_anchor_day` → maps to `billing_cycle_anchor_day`
- `stripeConnector_billing_cycle_anchor_time` → maps to `billing_cycle_anchor_time`
- `stripeConnector_billing_cycle_anchor_date` → maps to `billing_cycle_anchor_date`
- `stripeConnector_trial_period_days` → maps to `trial_period_days`
- `stripeConnector_trial_end_date` → maps to `trial_end_date`
- `stripeConnector_missing_payment_method_at_trial_end` → maps to `missing_payment_method_at_trial_end`
- `stripeConnector_proration_behavior` → maps to `proration_behavior`

#### Enhanced Utility Functions
- **`transformVariantAttributes`**: Now automatically strips `stripeConnector_` prefixes from attribute names
- **`handleRequest`**: Updated to support async functions with proper error handling
- **Product Type Management**: Improved creation and update logic with comprehensive error handling

#### Files Modified
- `processor/src/custom-types/custom-types.ts`: Updated all subscription attributes to use `stripeConnector_` prefix
- `processor/src/utils.ts`: Enhanced `transformVariantAttributes` function with prefix stripping
- `processor/src/connectors/actions.ts`: Improved product type management and async function support
- `processor/src/services/commerce-tools/product-type-client.ts`: Added `updateProductType` function
- `processor/test/utils/utils.spec.ts`: Added tests for attribute name transformation
- `processor/package-lock.json`: Updated dependencies

#### Product Type Management Improvements
- **Smart Update Logic**: Checks if product type exists and compares attributes before updating
- **Product Usage Validation**: Prevents updates when product type is in use by existing products
- **Error Handling**: Comprehensive error handling with detailed logging
- **Graceful Degradation**: Continues deployment even if product type updates fail

#### Testing Enhancements
- Added test case for `stripeConnector_` prefix stripping in `transformVariantAttributes`
- Enhanced test coverage for attribute name transformation
- Improved test reliability and coverage

### Breaking Changes
None - all changes are backward compatible. The `transformVariantAttributes` function now handles both prefixed and non-prefixed attribute names.

### Migration Guide
No migration required - existing functionality remains unchanged. The system automatically handles both old and new attribute name formats.

### Dependencies
- Updated `dotenv` from 16.5.0 to 17.2.0
- Updated `eslint-plugin-jest` from 28.11.0 to 29.0.1

### Performance Impact
- Minimal performance impact
- Improved error handling reduces failed operations
- Better logging for debugging and monitoring
- Enhanced attribute name handling improves data consistency

### Security
- No security changes
- Enhanced validation for product type operations
- Better attribute name standardization enhances data integrity

---

## [Previous] - Subscription Service Enhancements

### Added
- **Recurring Shipping Fee Support**: Comprehensive support for recurring shipping fees in subscriptions
- **Automatic Shipping Price Management**: Automatic creation and management of Stripe shipping prices
- **Enhanced Metadata Tracking**: Improved metadata handling for shipping methods and prices
- **Comprehensive Test Coverage**: Extensive test coverage for all subscription operations
- **Payment Mode Handling**: Improved handling of different payment modes in the enabler
- **Enhanced Payment Method Options**: Added support for multicapture and advanced payment method configurations
- **Shipping Address Integration**: Re-enabled shipping address integration in payment intents

### Changed
- **Method Signatures**: Updated method signatures to use proper object parameters for better type safety
- **API Documentation**: Updated API documentation to reflect Stripe API compliance
- **Error Handling**: Improved error handling and logging throughout the subscription service
- **Enabler Debugging**: Added comprehensive logging for subscription creation and payment confirmation
- **Payment Intent Configuration**: Enhanced payment intent creation with conditional shipping and payment method options

### Technical Details

#### New Methods Added
- `getSubscriptionShippingPriceId(cart: Cart)`: Retrieves or creates shipping price IDs for subscriptions
- `getStripeShippingPriceByMetadata(shipping: ShippingInfo)`: Searches for existing shipping prices by metadata
- `createStripeShippingPrice(props: CreateStripeShippingPriceProps)`: Creates new Stripe prices for shipping methods

#### Type Definitions Added
- `CreateStripeShippingPriceProps`: Interface for shipping price creation parameters
- Enhanced `FullSubscriptionData` interface with optional `shippingPriceId` field

#### Constants Added
- `METADATA_SHIPPING_PRICE_AMOUNT`: New metadata field for tracking shipping price amounts

#### Files Modified
- `processor/src/services/stripe-subscription.service.ts`: Core subscription service with shipping fee support
- `processor/src/services/types/stripe-subscription.type.ts`: New type definitions
- `processor/src/constants.ts`: New metadata constant
- `processor/test/services/stripe-subscription.service.spec.ts`: Comprehensive test coverage
- `processor/test/utils/mock-cart-data.ts`: Enhanced mock data for shipping information
- `processor/README.md`: Updated documentation with shipping fee functionality
- `README.md`: Updated main documentation with new features
- `.gitignore`: Added `.DS_Store` to ignored files
- `enabler/src/dropin/dropin-embedded.ts`: Enhanced payment mode handling and debugging
- `enabler/src/payment-enabler/payment-enabler-mock.ts`: Improved initialization
- `processor/src/services/stripe-payment.service.ts`: Enhanced payment intent configuration

#### Enabler Improvements
- **Payment Mode Handling**: Added conditional logic to prevent element updates in setup mode
- **Debug Logging**: Added comprehensive logging for subscription creation and payment confirmation
- **Error Handling**: Improved error handling in payment submission flow
- **Payment Confirmation**: Enhanced payment confirmation with better response handling

#### Payment Service Enhancements
- **Shipping Address Integration**: Re-enabled shipping address integration with conditional logic
- **Payment Method Options**: Added support for multicapture and advanced card configurations
- **Conditional Shipping**: Added conditional shipping address inclusion based on billing address collection setting

#### Test Coverage
- Added tests for all subscription service methods
- Enhanced mock data for shipping information and Stripe API responses
- Comprehensive error handling and edge case testing
- Mock improvements for Commercetools client authentication

### Documentation Updates
- Added detailed documentation for subscription shipping fee functionality
- Created technical implementation guide for shipping fee integration
- Updated API documentation to reflect Stripe API compliance
- Added comprehensive testing documentation and examples

### Breaking Changes
None - all changes are backward compatible

### Migration Guide
No migration required - existing functionality remains unchanged

### Dependencies
No new dependencies added

### Performance Impact
- Minimal performance impact
- Improved error handling reduces failed operations
- Better logging for debugging and monitoring
- Enhanced payment method options may improve payment success rates

### Security
- No security changes
- Enhanced validation for shipping information
- Better payment method configuration enhances security 
