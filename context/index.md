# Knowledge Base Index — stripe-commercetools-connect-app

**What this connector covers:** Stripe Payment Element and Express Checkout for commercetools, plus
recurring Stripe subscriptions from a cart, mixed carts, SetupIntents, coupon sync, opt-in price sync,
asynchronous rails (ACH, bank transfer, crypto) and merchant operations.

**What it does NOT cover:** subscription pause, free trials without a payment method, quantity changes, more
than one subscription product per cart, bank transfer or ACH micro-deposits on subscriptions, subscriptions
or bank transfer for a guest cart, disputes, tax on subscription invoices. Full list:
`feature-scope.md` → Out of Scope.

Routes questions to documents; the documents are listed in [All documents](#all-documents).

---

## Route by question

### "Can I / is it possible to …?"

| Question | Document |
| --- | --- |
| Does this connector support feature X? | `feature-scope.md` |
| Can I do subscriptions? | `feature-scope.md` — yes; then `business-rules/subscription-lifecycle.md` |
| Can I mix subscription and one-time items in one cart? | `feature-scope.md` + `business-rules/mixed-carts.md` |
| Can I sync commercetools prices to Stripe? | `feature-scope.md` + `business-rules/price-sync.md` |
| Can I sync discount codes to Stripe? | `business-rules/coupon-sync.md` |
| Can I pause a subscription? | `feature-scope.md` → Out of Scope — no |
| Can a shopper pay by bank transfer? | `adopter-guide.md` → Bank transfers — yes, but it ships disabled behind `STRIPE_PAYMENT_FLOW=pi_first`, and not on subscriptions |
| Can a guest check out? | one-time payments only — `host-integration.md` §2 |
| Does this connector handle Launchpad B2B purchase orders? | `business-rules/launchpad-integration.md` |
| Can one deployment charge several Stripe accounts, one per store? | with `STRIPE_MULTI_ACCOUNT_ENABLED=true`, customers, one-time payments, subscriptions (creation, catalog, coupons, confirmation, renewals, price sync, the management API), the backoffice operations and every webhook run on the resolved account; a cart with a Payment of this connector stays on that Payment's account (`ARCHITECTURE.md` section 3 → Layout, the service and Credentials rows; section 4 → the webhook account check). A Stripe Tax cart on an account other than the default one is refused at PaymentIntent creation. With `false`, one Stripe account as before; what changes is a 400 on a repeated `?storeKey` (`ARCHITECTURE.md` section 3), and the ownership checks, which run in both modes: a purchase whose saved Stripe customer is not this customer is refused, a paid subscription invoice whose paying Stripe customer is not the order's customer is held, and the subscription management API skips a saved customer that is not this customer (`ARCHITECTURE.md` section 9, the `STRIPE_MULTI_ACCOUNT_ENABLED` row) |
| Why is a confirmation of a `requires_capture` PaymentIntent refused? | `business-rules/payment-confirmation.md` Rule 1 |
| Which Stripe account does a cart's purchase go to, and does reassigning its store move it? | `ARCHITECTURE.md` section 3 → the customer service row (`resolveCartTarget`) — the account of the cart's earlier Payment of this connector, else its store's; a reassignment affects new carts only |
| How does the subscription management API find a subscription on another account, and what is `?storeKey`? | `ARCHITECTURE.md` section 3 → Entry points (the `/subscription-api` rows) |

### "How do I integrate or deploy it?"

| Question | Document |
| --- | --- |
| How do I install and configure it? | `adopter-guide.md` |
| How does my storefront or backend call this connector? | `host-integration.md` |
| Environment variable defaults and invalid-value behaviour | `ARCHITECTURE.md` section 9 |
| How do I set `STRIPE_MULTI_ACCOUNT_ENABLED` and `STRIPE_CREDENTIALS_MASTER_KEY`, and what aborts startup? | `ARCHITECTURE.md` section 9 |

### "How does X work?"

| Question | Document |
| --- | --- |
| How does the payment flow work end to end? | `ARCHITECTURE.md` sections 3–5 |
| How does subscription creation work? | `workflows/process-subscription-creation.md` + `business-rules/subscription-lifecycle.md` |
| How are subscriptions updated and canceled? | `workflows/process-subscription-management.md` |
| How are recurring invoice events handled? | `workflows/process-recurring-payment.md` + `business-rules/recurring-billing.md` |
| How does the customer session work? | `workflows/process-customer-session.md` |
| How does Express Checkout shipping work? | `workflows/process-shipping.md` |
| How do mixed carts work? | `business-rules/mixed-carts.md` |
| How does coupon sync work? | `business-rules/coupon-sync.md` |
| How does price sync work? | `workflows/process-price-sync.md` + `business-rules/price-sync.md` |
| How does Stripe Tax integrate? | `business-rules/tax-integration.md` |
| How does multi-capture / multi-refund work? | `business-rules/multi-operations.md` |
| How is a refund recorded in commercetools — which event, which id, which state (pending, failed, returned)? | `business-rules/multi-operations.md` + `business-rules/refunds-and-disputes.md` Rules 1 and 4 |
| How do Stripe events map to commercetools transactions? | `ARCHITECTURE.md` section 4 + `business-rules/payment-confirmation.md` |
| How is a caller-supplied payment reference authorized before use? | `business-rules/payment-ownership-binding.md` |
| How does the multi-account configuration store read, verify and decrypt the credential sets (`processor/src/services/credentials/`)? | `ARCHITECTURE.md` section 3 → Layout, Credentials |
| In multi-account mode, which credential set and Stripe account does a call use, and when is an account trusted (`processor/src/services/credentials/account-resolver.ts`)? | `ARCHITECTURE.md` section 3 → Layout, Credentials (the account resolver row) |
| How is the Stripe client built — once, per credential set, on key rotation? | `ARCHITECTURE.md` section 3 → Layout, Stripe client |
| How is the multi-account configuration written — load a credential set, rotate a secret, route stores, set rules (`/admin/configuration*`, `processor/src/routes/admin-configuration.route.ts`)? | `ARCHITECTURE.md` section 3 → Layout (the admin route and the `configuration-admin.ts` and `configuration-writer.ts` rows) and Entry points |
| Which webhook endpoint does a credential set get, and when is it created? | `ARCHITECTURE.md` section 4 (Registered) and section 9 (`CONNECT_SERVICE_URL`) |
| How does `/stripe/webhooks/{ref}` answer a delivery — unknown ref, missing secret, bad signature, an account the set does not accept? | `ARCHITECTURE.md` section 3 → Entry points and section 4 (Two routes) |
| Which commercetools fields does multi-account mode add, and when can post-deploy fail on them? | `ARCHITECTURE.md` section 7 → Types post-deploy creates or checks |
| Where do per-store and per-country behaviour rules live in multi-account mode, and can a store key clash with a country code? | the `rules` document's separate `stores` and `countries` maps — `ARCHITECTURE.md` section 3 → Layout, Credentials |
| In multi-account mode, which rule does a cart get (store or country, merged or not), what happens to `STRIPE_PAYMENT_BEHAVIOR_RULES`, and what is refused when the `rules` document is invalid (`[STRIPE_RULES_UNAVAILABLE]`)? | `ARCHITECTURE.md` section 3 → Layout, Resolver, and section 9 (`STRIPE_PAYMENT_BEHAVIOR_RULES`) |
| How do I switch multi-account mode on and operate it — settings, checks before switching on, the first apply, rotating the master key, troubleshooting — and is there an example configuration? | `../docs/multi-account/` — start at its `README.md`; step by step in `setup.md`, master key in `security.md`, `troubleshooting.md`, `faq.md`, its quick start `quick-start.md`, and `postman/` (a Postman collection, placeholders only); the preview-only apply body is `../processor/examples/multi-account-configuration.json` (inside `processor/`, because `connect validate` tests each application alone) |
| In multi-account mode, which publishable key — and `stripeAccount` — does the browser get from `GET /operations/config`? | `ARCHITECTURE.md` section 3 → Layout (payment service row) and Entry points, section 5 (Initialization) + `host-integration.md` (call #2) |
| How does the connector read Custom Objects from commercetools? | `ARCHITECTURE.md` section 3 → Layout, Clients (`custom-object-client.ts`) |
| How does the connect-payments-sdk or the Stripe API behave here? | `reference/ct-connect-payments-sdk.md`, `reference/stripe-v20-payment-intents.md` |

### "How do the asynchronous rails work?"

Bank transfer, ACH and crypto share one problem: the money arrives days after the shopper leaves. Start here
rather than in the card-shaped documents.

| Question | Document |
| --- | --- |
| The full bank transfer funding flow, step by step | `workflows/process-bank-transfer-payment.md` |
| Why an ACH subscription payment is `Charge/Pending`, not `Success` | `business-rules/subscription-lifecycle.md` Rule 7 |
| Why an order can be refused after the money was captured | `business-rules/payment-confirmation.md` Rule 5 |
| Why a cart whose total changes on address write creates no order | `business-rules/payment-confirmation.md` Rule 5b |
| What a recurring order contains, and why a shopper's tag on a line cannot add to it | `business-rules/recurring-billing.md` |
| Why a subscription order checks the cart against a sealed total | `business-rules/payment-confirmation.md` Rule 7 |
| Why a subscription order can be refused after the invoice was paid | `business-rules/payment-confirmation.md` Rule 6 |
| Why the subscription guard compares `totalPrice` while the one-time guard compares `totalGross` | `business-rules/payment-confirmation.md` Rule 6 (subscription invoices carry no tax) |
| Why a discount code on the cart may never reach the Stripe subscription | `business-rules/coupon-sync.md` Rule 3 |
| Why a discount code's usage cap is not visible on the Stripe Dashboard | `business-rules/coupon-sync.md` Rule 5 |
| Why an exhausted Stripe coupon is never deleted and recreated | `business-rules/coupon-sync.md` Rule 4 |
| How crypto/stablecoin settlement is modelled | `workflows/process-crypto-payment.md` |

### "What happens when X fails?"

| Question | Document |
| --- | --- |
| What happens when a subscription invoice fails? | `business-rules/recurring-billing.md` + `workflows/process-recurring-payment.md` → Payment Failure Flow |

### "What are the rules for X?"

| Question | Document |
| --- | --- |
| Rules for the subscription lifecycle | `business-rules/subscription-lifecycle.md` |
| Rules for recurring billing | `business-rules/recurring-billing.md` |
| Rules for mixed carts | `business-rules/mixed-carts.md` |
| Rules for price sync | `business-rules/price-sync.md` |
| Rules for coupon sync | `business-rules/coupon-sync.md` |
| Rules for confirming a payment and creating the order (amount gates, cart freeze) | `business-rules/payment-confirmation.md` |
| Rules for authorizing caller-supplied payment references | `business-rules/payment-ownership-binding.md` |
| Which session routes reject a session with no cart, and how | `ARCHITECTURE.md` → Entry points |
| Refund vs chargeback vs ACH revocation — who initiates what | `business-rules/refunds-and-disputes.md` |
| Rules for multi-capture and multi-refund | `business-rules/multi-operations.md` |
| Rules for Stripe Tax | `business-rules/tax-integration.md` |
| Rules for Launchpad | `business-rules/launchpad-integration.md` |
| Rules for multi-account mode (what it depends on outside the code) | `business-rules/multi-account.md` |

---

## Reading order by role

### Adopting this connector (installing for the first time)

1. `adopter-guide.md` — prerequisites, deploy steps, subscription product setup; its *Multiple Stripe accounts* section maps multiple Stripe accounts to `../docs/multi-account/`
2. `host-integration.md` — how your storefront and backend call it

### New to this connector (developer onboarding)

1. `ARCHITECTURE.md` — modules, routes, events, configuration
2. `feature-scope.md` — what's supported and what's not
3. `business-rules/subscription-lifecycle.md` — the core domain

### Implementing a subscription feature

1. The repository's `CLAUDE.md` — coding rules and what never to do
2. `business-rules/subscription-lifecycle.md` and `business-rules/recurring-billing.md`
3. `ARCHITECTURE.md` section 3 for the relevant endpoint, section 4 for the events it touches
4. `feature-scope.md` — confirm the behaviour is in scope

### Debugging a subscription issue

1. `business-rules/subscription-lifecycle.md` — expected subscription states
2. `business-rules/recurring-billing.md` — expected invoice handling

---

## All documents

| File | What it is |
| --- | --- |
| `ARCHITECTURE.md` | Modules, routes and their callers, webhook events, contracts, data model, configuration, out of scope |
| `feature-scope.md` | What is supported, partially supported and out of scope |
| `index.md` | This router |
| `adopter-guide.md` | Installing, configuring and verifying the connector |
| `host-integration.md` | How a storefront or merchant backend calls or embeds the connector |
| `business-rules/coupon-sync.md` | Discount code → Stripe coupon rules |
| `business-rules/launchpad-integration.md` | Launchpad purchase-order custom type and fields |
| `business-rules/mixed-carts.md` | Subscription + one-time items in one cart |
| `business-rules/multi-operations.md` | Multicapture and multirefund |
| `business-rules/multi-account.md` | Multi-account mode: the SDK types and the scope its storage depends on |
| `business-rules/payment-confirmation.md` | Confirm gate, amount guards, cart freeze, order creation |
| `business-rules/payment-ownership-binding.md` | Authorizing caller-supplied payment references |
| `business-rules/price-sync.md` | commercetools → Stripe price sync |
| `business-rules/recurring-billing.md` | Recurring invoice handling and order creation |
| `business-rules/refunds-and-disputes.md` | Refunds, chargebacks, cash-balance reversals |
| `business-rules/subscription-lifecycle.md` | Subscription creation, freeze, ACH, late return |
| `business-rules/tax-integration.md` | Stripe Tax calculation references from the cart |
| `workflows/process-bank-transfer-payment.md` | Bank transfer (`customer_balance`) funding flow |
| `workflows/process-crypto-payment.md` | Crypto / stablecoin settlement |
| `workflows/process-customer-session.md` | `GET /customer/session` and Stripe customer resolution |
| `workflows/process-price-sync.md` | Price sync on `invoice.upcoming` |
| `workflows/process-recurring-payment.md` | Subsequent billing cycles |
| `workflows/process-shipping.md` | Express Checkout shipping |
| `workflows/process-subscription-creation.md` | Direct and SetupIntent subscription creation |
| `workflows/process-subscription-management.md` | Update, cancel, deletion webhook, ACH late return |
| `reference/ct-connect-payments-sdk.md` | connect-payments-sdk usage in this connector |
| `reference/stripe-v20-payment-intents.md` | Stripe API v20 PaymentIntents, SetupIntents and subscriptions |
