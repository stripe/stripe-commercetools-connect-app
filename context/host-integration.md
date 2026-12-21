# stripe-commercetools-connect-app — Host Integration

> Who this is for: developers of an application that calls or embeds this unit — a storefront that
> mounts its payment drop-in, or a merchant backend that manages subscriptions or payments through it.
> To install and run the unit itself, see `adopter-guide.md`.

---

## 1. Integration paths

| # | Path | How the host reaches the unit | Caller | Code |
| --- | --- | --- | --- | --- |
| P1 | **Direct embed.** The storefront page loads the unit's browser bundle and mounts its drop-in; the bundle calls the processor | `const { Enabler } = await import('{enabler URL}')` → `new Enabler({ processorUrl, sessionId, … })` → `createDropinBuilder('embedded')` → `build({})` → `mount(selector)` → `submit()` (§4) | host browser (the bundle, from the host's page); host backend creates the session | `enabler/vite.config.ts:11-18`, `enabler/src/main.ts:3` |
| P4 | **Subscription management from the host backend** (customer account pages) | `GET/POST/DELETE {processorUrl}/subscription-api/…` with a platform OAuth2 bearer token (§3a) | host backend | `processor/src/routes/stripe-subscription.route.ts:127-349`. Flow: `workflows/process-subscription-management.md` |

**Which path to choose.** A storefront that checks out its own carts uses **P1**. Subscription
self-service pages call **P4** from the backend, never from the browser (it needs a platform
OAuth2 token).

---

## 2. Before the first call

| What the host needs | Where it comes from | Who creates it | Lifetime / scope |
| --- | --- | --- | --- |
| **Enabler URL** (`connector-enabler.es.js`, or `connector-enabler.umd.js` for a script tag) | the Connect deployment of the `enabler` application, `applicationType: assets` (`connect.yaml:2-3`; file names `enabler/vite.config.ts:17`) | operator (installs the connector) | per deployment. Shape `https://assets-{uuid}.{region}.commercetools.app/connector-enabler.es.js` |
| **Processor URL** (`processorUrl`) | the Connect deployment of the `processor` application, `applicationType: service`, endpoint `/` (`connect.yaml:4-6`) | operator | per deployment. Shape `https://service-{uuid}.{region}.commercetools.app` |
| **A cart** with line items and currency | the host's own cart logic | host backend | the session is bound to it: the processor reads the cart id from the session principal on every call (`processor/src/libs/fastify/context/context.ts:42-56`); a session without a cart is rejected with `401 Session is not active` before any handler runs. **One session per cart** |
| **A `customerId` on the cart** — required for any subscription, for bank transfer, and for saved payment methods | host cart logic (a signed-in customer) | host backend | a guest cart (no `customerId`) cannot create a subscription; one-time card and ACH work without one. Bank transfer needs a Stripe Customer (`adopter-guide.md → Bank transfers`). Without `customerId`, `GET /customer/session` answers 204 (`processor/src/services/stripe-customer.service.ts:134-138`, route `processor/src/routes/stripe-customer.route.ts:36-38`); how the Stripe customer is resolved or created: `workflows/process-customer-session.md` |
| **On a subscription cart, at most one discount the unit can bill** | host cart logic and the merchant's promotions | host backend / merchant | a subscription cart is refused with `400 UnsupportedCartDiscountForSubscription` (body: `code` and a `reason` only) before any payment when Stripe cannot bill its discount as the cart says — the cases are in `business-rules/mixed-carts.md`. The shopper can remove a code and pay; an **automatic** promotion cannot be removed, so a merchant should exclude subscription products in that promotion's cart predicate (`business-rules/mixed-carts.md`) |
| **Shipping info on the cart** before payment for a non-Express checkout | host cart logic | host backend | the unit creates the order from the cart on `payment_intent.succeeded`; order creation fails without shipment info (`processor/README.md`). On a subscription cart, shipping becomes a recurring item priced once at creation (`business-rules/mixed-carts.md`) |
| **A platform session id** (`sessionId`, sent as `x-session-id`) | the platform's Sessions API, called by the host backend (§3a, *Create a session*) | host backend | requires a token with `manage_sessions`; the response carries `expiryAt` and `state: "ACTIVE"` |
| **An API client for the host backend with `manage_sessions`** | the platform's Merchant Center / API Clients API | operator | the host's own client — **not** the connector's `CTP_CLIENT_ID`, whose documented scope list has `view_sessions` only (`connect.yaml:112`) |
| **A platform OAuth2 token** for P4 | the platform's auth server, client-credentials grant | host backend | P4's mutating routes call `authorize('manage_project', 'manage_subscriptions')` (`stripe-subscription.route.ts:194`, `:248`, `:305`). P4's `GET` requires the same authority in both modes (`stripe-subscription.route.ts:137`; §3a, *List a customer's subscriptions*) |
| **A return page** at `MERCHANT_RETURN_URL` | host | host (operator configures the URL, `connect.yaml:63-65`) | used by every redirect-based payment method (§5). A per-session `merchantReturnUrl` principal overrides it if present (`processor/src/services/stripe-payment.service.ts:1089`; subscriptions `processor/src/services/stripe-subscription.service.ts` `prepareSubscriptionData()`) |
| **Payment method domains registered** with the provider (wallets and several redirect methods) | provider dashboard | operator | Apple Pay requires registration of every domain and subdomain that shows it; Stripe performs Apple's merchant validation itself; test domains must also be registered |
| A Stripe customer, ephemeral key and customer-session secret | `GET /customer/session` (§3b #3) | **the unit, at runtime**, when the enabler is constructed | per construction, for a cart with a `customerId`; the unit may create a Stripe customer and writes its id onto the platform customer (`stripe-customer.service.ts:391-418`; `workflows/process-customer-session.md`) |

### What the unit trusts the host to have checked

- **P4 takes the `customerId` from the path.** For cancel, change and patch, the unit checks that the
  subscription is among the Stripe subscriptions of that customer (`validateCustomerSubscription()`,
  called from `cancelSubscription()`, `updateSubscription()`, `patchSubscription()`). **The host
  backend must derive `customerId` from its own authenticated user, never from browser input.**
- **P4's patch route passes `params` to Stripe's subscription update** (`processor/src/dtos/stripe-payment.dto.ts:140`);
  only `options` is narrowed, to `idempotencyKey` (`:146-153`). Do not expose this route to shopper-controlled
  input.
- **The session id is the shopper's capability for its cart.** The host must not log or share it.
- **`POST /payments` keeps only two browser options.** Of the body's `paymentMethodOptions`, only
  `pix.expires_after_seconds` and `boleto.expires_after_days`, each with a number, reach Stripe
  (`processor/src/constants.ts` `STOREFRONT_PAYMENT_METHOD_OPTIONS`, `stripe-payment.service.ts`
  `storefrontPaymentMethodOptions()`); every other option is removed with a warning that names it, and the
  request is not refused. The backend's own values (`card.request_multicapture`) cannot be replaced.
  `customer_balance` is discarded and replaced by the merchant's rule, so a shopper cannot choose the
  account bank-transfer funds go to (`applyBankTransferOverride()`).
- **What the unit enforces:** a `paymentReference` sent to `POST /subscription/confirm` must belong
  to the session's cart (`business-rules/payment-ownership-binding.md`), and `POST /confirmPayments`
  binds the PaymentIntent to the payment by `interfaceId` (`business-rules/payment-confirmation.md`).
  `POST /confirmPayments` refuses a PaymentIntent in `requires_capture` unless it was created with manual
  capture (`business-rules/payment-confirmation.md`).
- **`manage_subscriptions` is an existing platform scope with another meaning.** The platform
  defines it as permission to "view, create, update, and delete Subscriptions" (event-delivery
  destinations). Granting it to a host backend for P4 also grants that.

---

## 3. Calls

All processor routes are relative to `processorUrl`. Error bodies produced by the unit's error handler
have the shape `{ "message": "…", "statusCode": 4xx|5xx, "errors": [{ "code": "…", "message": "…" }] }`
(`processor/src/libs/fastify/error-handler.ts:54-58`); authentication failures add `error` and
`error_description` (`:36-48`). Routes that catch their own errors answer differently, stated per call.

### 3a. Calls the host makes

#### Create a session — platform, not this unit
- **To:** `POST https://session.{region}.commercetools.com/{projectKey}/sessions` · **From:** host backend
- **Auth:** `Bearer {token with manage_sessions}`
- **Request** — example. When the host sends `processorUrl`, it must be this deployment's URL
  (`CONNECT_SERVICE_URL`) or one listed in `STRIPE_ACCEPTED_PROCESSOR_URLS` (a domain in front of the
  processor); any other gets `401 Session was not issued for this processor`. When the deployment sets
  `STRIPE_ACCEPTED_APPLICATION_KEYS`, the session's `metadata.applicationKey`, when it has one, must be one of
  those keys even if its `processorUrl` is accepted (a session without one needs an accepted `processorUrl`);
  otherwise the same `401`. When the host sends `paymentInterface`, it must be `stripe` or a name listed in
  `STRIPE_ACCEPTED_PAYMENT_INTERFACES`; otherwise the same `401`. Without it, the Payment gets `stripe`.
  ```http
  POST /my-project/sessions
  Authorization: Bearer eyJ…
  Content-Type: application/json

  { "cart": { "cartRef": { "id": "15f31374-4600-45f4-bf84-c8c4615c63a2" } },
    "metadata": { "processorUrl": "https://service-1a2b.europe-west1.gcp.commercetools.app",
                  "allowedPaymentMethods": ["dropin"] } }
  ```
- **Response** — example; the host uses `id`:
  ```json
  { "id": "ab12cd34-…", "expiryAt": "2026-10-16T11:20:45.661Z", "state": "ACTIVE",
    "activeCart": { "cartRef": { "id": "15f31374-…" } }, "metadata": { … } }
  ```
- **Errors:** platform-defined.

#### List a customer's subscriptions — P4
- **To:** `GET /subscription-api/{ctCustomerId}` · **From:** host backend
- **Auth:** OAuth2 bearer; `manage_project` or `manage_subscriptions` required in both modes, 401 otherwise (`stripe-subscription.route.ts:137`).
- **Request** — `GET /subscription-api/7a1f…-customer` with `Authorization: Bearer eyJ…`. Optional query `storeKey` (`stripe-subscription.route.ts:31`): with multi-account mode on, the store's account is searched first, as a hint only; an empty value is no hint (`:35-38`)
- **Response** — `200 { "subscriptions": [ { "id": "sub_1Q…", "status": "active", "items": { "data": [ { "price": { "id": "price_1Q…", "unit_amount": 2500, "currency": "usd" } } ] }, "latest_invoice": { … }, "default_payment_method": { … } } ] }` — raw Stripe Subscription objects with `latest_invoice` and `default_payment_method` expanded (`stripe-subscription.service.ts` `getCustomerSubscriptions()`). Do not pass them to the browser unfiltered.
- **At most 10, never canceled ones.** The call sets neither `limit` nor `status`
  (`stripe-subscription.service.ts` `getCustomerSubscriptions()`); Stripe's default `limit` is 10, and with no `status`
  all subscriptions that have not been canceled are returned.
- **Errors:** `400 { "subscriptions": [], "error": "Failed to retrieve subscriptions" }` when an authorized call fails for an unknown platform customer, one with no Stripe id yet (`stripe-subscription.service.ts` `getCustomerSubscriptions()`), or a Stripe error — so the answer neither echoes the id nor tells those cases apart; the cause is logged at warn `[STRIPE_SUBSCRIPTION_LIST_FAILED]` (route `stripe-subscription.route.ts:171-181`). **Every saved Stripe customer id is checked before its subscriptions are read, in both modes**: the default account's single field `stripeConnector_stripeCustomerId`, and with multi-account mode on also every account of the customer's map. One whose `metadata.ct_customer_id` is absent or names another customer, or that is deleted or missing in Stripe, contributes nothing and is logged `[STRIPE_CUSTOMER_MAP_INVALID]` (`stripe-subscription.service.ts` `findCustomerSubscriptions()`). **That is not an error response:** when no saved id verifies, the call answers `200 { "subscriptions": [] }`, the same as a customer with no subscriptions. Remedy: when that Stripe customer really is this shopper's (a `cus_…` loaded by hand or from another system, without the metadata), set `metadata.ct_customer_id` on it to this customer's id; when it is someone else's, correct the saved id

#### Cancel a subscription — P4
- **To:** `DELETE /subscription-api/{ctCustomerId}/{subscriptionId}` · **From:** host backend
- **Auth:** OAuth2 + `authorize('manage_project', 'manage_subscriptions')` (`stripe-subscription.route.ts:192-196`)
- **Request** — `DELETE /subscription-api/7a1f…/sub_1Q…`
- **Response** — `200 { "id": "sub_1Q…", "status": "canceled", "outcome": "canceled", "message": "Subscription sub_1Q… has been successfully canceled." }`. Cancels immediately, `invoice_now: false`, `prorate: true` (`stripe-subscription.service.ts` `cancelSubscription()`). **This call does not update the platform cart** — see §5.
- **Errors:** `400 { "id": "…", "status": "failed", "outcome": "error", "message": "Subscription … does not belong to customer …" }` (`stripe-subscription.route.ts:228-234`; thrown at `stripe-subscription.service.ts` `validateCustomerSubscription()`). It is also the answer, in both modes, for a subscription on a saved Stripe customer that fails the check of *List* — the default account's field included: the subscription is not in the checked list, so cancel, update and patch refuse it (`validateCustomerSubscription()`, `stripe-subscription.service.ts:3155-3161`). Remedy as for *List*.

#### Change a subscription to another product variant — P4
- **To:** `POST /subscription-api/{ctCustomerId}` · **From:** host backend
- **Auth:** as *Cancel*
- **Request** — example (`processor/src/dtos/stripe-payment.dto.ts:131-136`):
  ```json
  { "subscriptionId": "sub_1Q…", "newSubscriptionVariantId": "{ctProductId}",
    "newSubscriptionVariantPosition": 2, "newSubscriptionPriceId": "{ctPriceId}" }
  ```
  **`newSubscriptionVariantPosition` is a variant id, despite its name**: `1` selects the master variant,
  any other value is matched against `variant.id` (`stripe-subscription.service.ts` `getVariantByPosition()`); it is
  required. Flow and price reuse: `workflows/process-subscription-management.md`.
- **Response** — `200 { "id": "sub_1Q…", "status": "active", "outcome": "updated", "message": "…" }`
- **Errors:** `400` with `outcome: "error"` and messages such as `Product with ID … not found in commercetools` (`stripe-subscription.service.ts` `updateSubscription()`)

#### Patch a subscription with raw provider parameters — P4
- **To:** `POST /subscription-api/advanced/{ctCustomerId}` · **From:** host backend
- **Auth:** as *Cancel*
- **Request** — `{ "id": "sub_1Q…", "params": { "description": "updated" }, "options": { "idempotencyKey": "host-generated-key" } }`. `params` carries raw provider subscription-update parameters; `options` keeps **only** `idempotencyKey` (`stripe-payment.dto.ts:146-153`).
- **Response** — as *Change*. **Does not update the platform.**
- **Errors:** `400 outcome:"error"`. Unknown keys in `options` are ignored and the call returns 200.

#### Apple Pay domain association — host-side redirect, not a call
- **To:** the host serves `/.well-known/apple-developer-merchantid-domain-association` as a redirect to `GET {processorUrl}/applePayConfig` · **From:** Apple, via the host's domain
- **Response** — the text of `STRIPE_APPLE_PAY_WELL_KNOWN` (`enabler/README.md:206-210`; `stripe-payment.service.ts:1925-1927`; default `'mockWellKnown'`, `processor/src/config/config.ts:415`). The provider performs Apple's merchant validation itself once the domain is registered (§2).

### 3b. Calls the unit's component makes from the host's page

The host does not write these on P1, but they appear in its network log and must be allowed by its
content security policy. All send `Content-Type: application/json` and `x-session-id: {sessionId}`
(`enabler/src/services/api-service.ts:48-53`) and use session auth.

| # | When | Request — example | Response — example | Errors the host sees |
| --- | --- | --- | --- | --- |
| 1 | construction | `GET /config-element/paymentElement` (or `/expressCheckout`) — `stripe-payment.route.ts:564-588` | `200 {"cartInfo":{"amount":12300,"currency":"USD"},"captureMethod":"automatic","webElements":"paymentElement","layout":"{\"type\":\"tabs\",\"defaultCollapsed\":false}","collectBillingAddress":"auto","paymentMode":"payment","flowType":"deferred"}` — `paymentMode` is decided by the cart, not the host (`stripe-subscription.service.ts` `getPaymentMode()`; `adopter-guide.md → Subscription checkout`) | non-2xx body is thrown to the constructor's promise (`api-service.ts:83-88`). On a bank-transfer cart whose instructions were already issued, this call fails with "The cart has already been paid in full". With multi-account mode on and no valid version of the rules document, it fails (`[STRIPE_RULES_UNAVAILABLE]`, `processor/src/services/payment-behavior-resolver.ts` `resolveCartBehavior()`, called from `stripe-payment.service.ts` `initializeCartPayment()`), and can be tried again |
| 2 | construction | `GET /operations/config` — `operation.route.ts:34-48` | `200 {"environment":"…","publishableKey":"pk_test_…"}` (`stripe-payment.service.ts` `config()`). With multi-account mode on: the publishable key of the account the cart pays into and, only for a connected account of a platform credential set, `"stripeAccount":"acct_…"` | as #1 (`api-service.ts:90-94`). With multi-account mode on, it fails for a cart whose store cannot take payments (`[STRIPE_STORE_REFUSED]`) or whose earlier payment cannot be continued (`[STRIPE_CART_ACCOUNT_REFUSED]`), and when a Payment of the cart cannot be read (`[STRIPE_CART_PAYMENT_UNREADABLE]`) — transient, so the call can be tried again (`stripe-customer.service.ts` `resolveCartTarget()`). The tags are in the processor log, not in the response. With no valid rules version a new cart is refused here as `[STRIPE_STORE_REFUSED]` (every store is refused, `configuration-store.ts` `refusalOfAll()`, `account-resolver.ts` `resolveForStore()`) |
| 3 | construction | `GET /customer/session` — **sent without `stripeCustomerId`** (`api-service.ts:58`) | `200 {"stripeCustomerId":"cus_…","ephemeralKey":"ek_…","sessionId":"cuss_…_secret_…"}`, or `204` for a cart without `customerId` or whose platform customer is missing (`stripe-customer.service.ts:134-144`) | error-handler shape |
| 4 | submit (`deferred`), or construction (`pi_first`, §4) | `GET /payments`, or `POST /payments` `{"paymentMethodOptions":{"pix":{"expires_after_seconds":3600}}}` when `stripeConfig.paymentIntent.paymentMethodOptions` is set — `stripe-payment.route.ts:55-87` | `200 {"clientSecret":"pi_…_secret_…","paymentReference":"{ctPaymentId}","merchantReturnUrl":"https://shop.example/return","cartId":"…"}` | error-handler shape. **A call after the cart changed, or after an attempt ended, creates a new PaymentIntent and a new platform Payment** (`stripe-payment.service.ts` `paymentIntentIdempotency()`, `:1130-1177`; the Payment kept or created by `keepOrCreateCtPayment()`, `:1185-1223`). With multi-account mode on it also fails for the account refusals of #2 (`resolveCartTarget()`, `stripe-payment.service.ts:904`), for a taxed cart not on the default account (`[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]`, `services/credentials/account-resolver.ts:447`) and with no valid version of the rules document (`[STRIPE_RULES_UNAVAILABLE]`, `payment-behavior-resolver.ts:308`); the tags are in the processor log, not in the response. Only the two options of §2 reach Stripe; any other is removed with a warning, and `customer_balance` is discarded (§2) |
| 5 | after provider confirmation, one-time | `POST /confirmPayments/{paymentReference}` `{"paymentIntent":"pi_…"}` — `stripe-payment.route.ts:89-135` | `200 {"outcome":"approved"}`, or `202 {"outcome":"pending"}` when the PaymentIntent is `processing` (`:118-119`). Both freeze the cart (`stripe-payment.service.ts:1650-1670`) | `400 {"outcome":"rejected"}` (`:132`) — PaymentIntent mismatch, a payment that is not the session cart's (its PaymentIntent's `cart_id` names another cart, or a payment this connector did not create; `[STRIPE_PAYMENT_NOT_OF_THIS_CART]`), provider lookup failure, status not in `succeeded`/`requires_capture`/`processing`, a PaymentIntent in `requires_capture` that was not created with manual capture, or amount ≠ the cart's **current** total (`business-rules/payment-confirmation.md`). The cause is only in the processor log |
| 6 | submit, `paymentMode: subscription` | `POST /subscription` body `{}` — `stripe-subscription.route.ts:67-76` | `200 {"subscriptionId":"sub_…","clientSecret":"…","paymentReference":"…","merchantReturnUrl":"…","cartId":"…"}`; freezes the cart (`stripe-subscription.service.ts` `createSubscription()`). A reconciled, already-`active` subscription comes back with `clientSecret: ""` | error-handler shape. Guest cart: fails (§2) |
| 7 | submit, `paymentMode: setup` | `POST /setupIntent` body `{}` — `stripe-subscription.route.ts:57-66` | `200 {"clientSecret":"seti_…_secret_…","merchantReturnUrl":"…"}` | error-handler shape |
| 8 | after provider setup confirmation | `POST /subscription/withSetupIntent` `{"setupIntentId":"seti_…"}` — `:96-115` | `200 {"subscriptionId":"sub_…","paymentReference":"…"}` | error-handler shape. `409 SubscriptionCreationInProgress` (retryable) while another call for the cart is still creating it |
| 9 | after #6 or #8 | `POST /subscription/confirm` `{"subscriptionId":"sub_…","paymentReference":"…","paymentIntentId":"pi_…"}` — `:116-144` | `200 {"outcome":"approved"}`; an async ACH payment is written `Charge/Pending` | `400 {"outcome":"rejected","error":"Payment reference does not belong to the current cart."}` and others (`:135-141`; `stripe-subscription.service.ts` `confirmSubscriptionPayment()`). Micro-deposit verification is not offered on subscriptions (`adopter-guide.md → ACH Direct Debit`) |
| 10 | Express: shopper changes address | `POST /shipping-methods` `{"country":"US","state":"NY","city":"New York","postalCode":"10001"}` — `processor/src/routes/stripe-shipping.route.ts:31-55` | `200 {"shippingRates":[{"id":"…","displayName":"Standard","amount":500}],"lineItems":[{"name":"…","amount":12300}]}`; writes the address and a default method onto the cart (`workflows/process-shipping.md`) | `400 {}` — empty body, cause only in the processor log (`:50-53`) |
| 11 | Express: shopper picks a rate | `POST /shipping-methods/update` `{"id":"…","amount":500,"displayName":"Standard"}` — `:56-80` | `200 {"lineItems":[…]}` (`workflows/process-shipping.md`) | `400 {}` (`:77`) |
| 12 | Express: sheet dismissed | `GET /shipping-methods/remove` — `:81-103` | `200 {"lineItems":[…]}`; leaves the cart unfrozen (`workflows/process-shipping.md`) | `400 {}` (`:100`) |

The bundle also loads Stripe.js and talks to the provider from the host's page
(`enabler/src/payment-enabler/payment-enabler-mock.ts:195-209`).

---

## 4. The surface the host drives

### Distribution

| | |
| --- | --- |
| Artifact | `connector-enabler.es.js` (ES module) and `connector-enabler.umd.js` (UMD, global `Connector`), CSS injected by the script (`enabler/vite.config.ts:3,7,14-17`) |
| Exported symbols | **`Enabler` only** (`enabler/src/main.ts:3`, the class `MockPaymentEnabler` re-exported). `DropinType` and the TypeScript types are **not** exported — pass the string `'embedded'` |
| Loading | `const { Enabler } = await import(enablerUrl)` — the module namespace, destructured |
| Package | none — `enabler/package.json:3` is `"private": true` |
| Provider SDK | the bundle loads Stripe.js itself with the processor's publishable key, and with `{ stripeAccount }` when call #2 returns one (`payment-enabler-mock.ts` `getStripeSDK`); the host must not load a second instance for this element |

### `new Enabler(options)` — `enabler/src/payment-enabler/payment-enabler.ts:228-301`

**Construction starts the network work immediately** (`payment-enabler-mock.ts:86-88`): calls #1 and #2
of §3b run in parallel (`api-service.ts:78-81`), then #3 (`payment-enabler-mock.ts:101`), and a Stripe
customer may be created. **Under `pi_first`, call #4 runs too — a PaymentIntent and a platform Payment —
but only when `paymentElementType` is exactly `'paymentElement'` and the cart's `paymentMode` is
`'payment'`** (`payment-enabler-mock.ts:243-298`). Each construction repeats all of this.
**Construct once per checkout page**, not per render.

| Option | Required | Used for | Read at |
| --- | --- | --- | --- |
| `processorUrl` | yes | base of every §3b call | `payment-enabler-mock.ts:93-96` |
| `sessionId` | yes | `x-session-id` header | same |
| `paymentElementType` | no — but **set it**: `'paymentElement'` or `'expressCheckout'` | which element is created | `:98-100` |
| `locale` | no | passed to `stripe.elements()` | `:120, 368, 377` |
| `onComplete(result)` | no | §5 | `dropin-embedded.ts:179, 183, 209, 240` |
| `onError(error)` | no | §5; also called by a failed `pi_first` setup before it throws (`payment-enabler-mock.ts:324`) | `enabler/src/dropin/dropin-embedded.ts:146` |
| `stripeConfig.elements.{appearance, layout, collectBillingAddress}` | no | **override** the operator's `STRIPE_APPEARANCE_*`, `STRIPE_LAYOUT`, `STRIPE_COLLECT_BILLING_ADDRESS` (`'auto'`, `'never'`, `'if_required'`, `payment-enabler.ts:50`) | `payment-enabler-mock.ts:468-497` |
| `stripeConfig.paymentIntent.paymentMethodOptions` | no | sent as the `POST /payments` body; only `pix.expires_after_seconds` and `boleto.expires_after_days` reach Stripe; the rest is removed with a warning (§2) | `dropin-embedded.ts:168`, `payment-enabler-mock.ts:296-298` |

### Drop-in lifecycle

| Step | Call | Side effects |
| --- | --- | --- |
| 1 | `const builder = await enabler.createDropinBuilder('embedded')` | awaits construction; rejects if any of #1–#3 (or #4 under `pi_first`) failed |
| 2 | `const dropin = builder.build({})` | none |
| 3 | `dropin.mount('#payment')` | mounts the provider element. For Express, also wires `shippingaddresschange` → #10, `shippingratechange` → #11, `cancel` → #12, `confirm` → `submit()` (`dropin-embedded.ts:63-122`) |
| 4 | **Payment Element: the host renders its own pay button and calls `dropin.submit()`.** Express: the wallet sheet's confirm calls it | runs the `paymentMode` branch (`dropin-embedded.ts:124-148`); ends in `onComplete`, `onError`, or a page navigation (§5) |
| — | unmount | there is no unmount method — the drop-in has only `submit` and `mount` (`payment-enabler.ts:396-407`). The host removes the DOM node; a new `Enabler` repeats construction side effects |

---

## 5. Outcome

**How the host learns it:** one of the two callbacks, or — for redirect-based methods — a navigation to
its own return page. **The callback values do not all mean what their names say:**

| What the host receives | What it means | Source |
| --- | --- | --- |
| `onComplete({ isSuccess: true, paymentReference, paymentIntent })`, one-time | confirmed with the provider and accepted by the processor: `Authorization/Success` written on the platform Payment, cart frozen. **No order yet** | `dropin-embedded.ts:183-187`; `stripe-payment.service.ts:1750-1813` |
| same, `paymentMode: subscription` | subscription created and confirmed; `paymentIntent` is a `pi_…` | `dropin-embedded.ts:240-244` |
| same, `paymentMode: setup` | subscription created from a saved method; **`paymentIntent` carries a SetupIntent id (`seti_…`)** | `dropin-embedded.ts:209-213` |
| `onComplete({ isSuccess: false })` | **not a failure.** Emitted only for outcome `pending`: the PaymentIntent is `processing` (ACH, async settlement); `Authorization/Pending` written and the cart frozen. Tell the shopper the payment is processing | `dropin-embedded.ts:178-181`; `stripe-payment.service.ts:1775-1799`; `workflows/process-crypto-payment.md` |
| `onError(err)` with `err.type === 'requires_action'` and `err.next_action` | the provider returned `requires_action`. For a bank transfer under `pi_first` this is the issuance of wire instructions — the storefront must render them; Stripe.js does not (`workflows/process-bank-transfer-payment.md`, steps 3–5). For ACH micro-deposits it means verification has started | `enabler/src/services/stripe-service.ts:64-75`; freeze by webhook, `stripe-payment.route.ts:198-230` |
| `onError(err)` with `err.type === 'payment_failed'` | declined; `err.last_payment_error` is the provider's | `stripe-service.ts:76-81` |
| `onError(…)` with a provider `submit` error or a processor JSON body | a validation failure or a processor rejection | `dropin-embedded.ts:126-130, 145-147` |
| **Navigation** to `{merchantReturnUrl}?cartId=…&paymentReference=…&payment_intent=…&payment_intent_client_secret=…` | a redirect-based method left the page. No callback fires and #5 is never called; the webhook path drives the outcome (`workflows/process-crypto-payment.md`, Notes). The setup-intent path returns to the bare URL (`stripe-service.ts:98`) | `stripe-service.ts:42-44`, `:55`. The provider appends `payment_intent` and `payment_intent_client_secret`, and redirects only for redirect-based methods under `redirect: "if_required"` |

**Who does what next**

| The unit does, by itself | The host must do |
| --- | --- |
| Create the **order** from the cart when the PaymentIntent succeeds — webhook-driven, asynchronous (`stripe-payment.service.ts:1981-1984`, `:2397`). It refuses when the amount collected no longer matches the cart, before and after it copies the charge address (`:2286-2303`, `:2361-2377`), pinning the cart version (`:2467-2480`) — `business-rules/payment-confirmation.md`. A refusal leaves a paid-without-order state for the merchant to reconcile; the unit never refunds | Show a confirmation without an order number, or **find the order itself** — the unit never returns an order id. Do not let the shopper add to the cart between payment and order: an enlarged cart is refused, not charged |
| Copy the charge's address onto the cart only when the cart has no complete shipping address | Put the validated shipping address on the cart before payment (§2) |
| Settle `pending` payments and write their transactions from webhooks | Not treat `isSuccess: false` as failure; not retry checkout. **Treat a `Frozen` cart as "payment in flight", never as unusable** |
| Subscriptions: on every `invoice.paid`, a new order per cycle under the default `STRIPE_SUBSCRIPTION_PAYMENT_HANDLING=createOrder`, or a payment added to the first order under `addPaymentToOrder` (`stripe-subscription.service.ts` `handleOrderProcessingForPaidEvent()`; `business-rules/recurring-billing.md`). An ACH subscription payment stays `Charge/Pending` for days with no order. Unfreeze the cart on `customer.subscription.deleted` (`stripe-subscription.service.ts` `processSubscriptionEventDeleted()`) | Nothing per renewal |
| On `DELETE /subscription-api/…`: cancel at the provider **only**; the call itself writes nothing to the platform (`stripe-subscription.service.ts` `cancelSubscription()`) | Not read the cart's subscription field as the subscription's state after an API cancel; not expect the cart to be unfrozen when the call returns |
| Nothing on the return page | Read `payment_intent` / `redirect_status` from the URL and render the result |

---

## 6. Running a host locally against a deployed unit

- **The built bundle reads no environment variable**; `processorUrl` and `sessionId` are passed in.
  Production session creation belongs on the host backend (§3a).
- **Test mode is inferred from the key.** `environment` becomes `test` when the publishable key contains
  `_test_` (`payment-enabler-mock.ts:131-133`).
- **Apple Pay and Google Pay do not render on `localhost`.** Wallets and several redirect methods need a
  registered HTTPS domain, locally too; use a tunnel and register it in a sandbox.
- **Against a locally run processor, nothing completes on its own.** Orders, settlements and subscription
  renewals arrive by provider webhook to the URL that post-deploy registered (`README.md`). Against
  the deployed processor this does not apply.
- **JWT-protected routes** (`/operations/status`, `/operations/payment-components`, `operation.route.ts:50-80`)
  are for the platform; locally they need the mock in `jwt-server/server.js` (`docker-compose.yaml:4-15`).
  A P1 host never calls them.
- **Local ports** of the repository's compose file: processor 8080, enabler dev page 3000, JWT mock 9002
  (`docker-compose.yaml:47`, `:31`, `:15`). A locally run processor needs Node ≥ 24.22.1 (pinned for local
  dev by `.nvmrc` and the `processor`/`enabler` `docker-compose` images, both `node:24.22.1` — `jwt-server`
  stays on `node:alpine`).
