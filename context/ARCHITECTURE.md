# Architecture — stripe-commercetools-connect-app

## At a glance

| # | Section | Read it when |
| --- | --- | --- |
| 1 | [Overview](#1-overview) | you need the one-paragraph picture |
| 2 | [Projects and placement](#2-projects-and-placement) | you need to know what deploys and why there is one `context/` |
| 3 | [Processor](#3-processor) | you are changing a route, a service or its caller |
| 4 | [Webhook events](#4-webhook-events) | you are adding, routing or debugging a Stripe event |
| 5 | [Enabler](#5-enabler) | you are changing the browser bundle or what it calls |
| 6 | [Cross-module and cross-application contracts](#6-cross-module-and-cross-application-contracts) | you change a response shape, a metadata key or a custom field |
| 7 | [commercetools data model](#7-commercetools-data-model) | you touch custom types, the subscription product type or Stripe metadata |
| 8 | [Elements initialization: `deferred` and `pi_first`](#8-elements-initialization-deferred-and-pi_first) | you touch `flowType`, bank transfer or the cart freeze |
| 9 | [Key Configuration](#9-key-configuration) | you set or read an environment variable |
| 10 | [Out of Scope](#10-out-of-scope) | someone asks "does it do X?" |

Every `file:line` is relative to the repository root.

---

## 1. Overview

A commercetools Connect payment connector for Stripe. It takes one-time payments through the Stripe
Payment Element and Express Checkout, sells recurring Stripe subscriptions from a commercetools cart
(including mixed carts of subscription and one-time items), saves payment methods through SetupIntents,
and mirrors every outcome back onto commercetools Payments and Orders from Stripe webhooks. It also
syncs commercetools discount codes to Stripe coupons, optionally syncs commercetools prices onto running
subscriptions, and exposes merchant-side capture, cancel and refund operations and a subscription
management API. Two modules ship together: a backend **processor** and a browser **enabler**.

---

## 2. Projects and placement

| Project | Type | Stack | Purpose |
| --- | --- | --- | --- |
| `processor/` | service (`applicationType: service`, `connect.yaml:4-6`) | TypeScript on Node `>=24.22.1` (`processor/package.json:22-24`), Fastify 5, `@commercetools/connect-payments-sdk` 1.5.0, `stripe` ^20.1.0 | Every Stripe and commercetools call; webhooks; post-deploy and pre-undeploy |
| `enabler/` | ui (browser bundle) | TypeScript, Vite library build, `@stripe/stripe-js`; Node `>=24.22.1` at build time | Mounts the Payment Element or Express Checkout Element in the host's page and calls the processor |
| `jwt-server/` | local development utility (`server.js`), no manifest | Node | Not deployed; not a module |

**One `context/` for both modules, at the repository root.** Both are deployed by the single
`connect.yaml`. The enabler has no function without the processor: it reads its configuration, customer
session, PaymentIntents and subscriptions only from processor routes, at the URL the commercetools
session supplies (`processorUrl`, read in `processor/src/libs/fastify/context/context.ts:103-106`).
Deployed alone, every enabler call targets a service that does not exist. The processor is partly
operable alone (webhooks, the subscription management API, merchant operations), but the enabler's
contract with it — twelve HTTP endpoints and their response shapes — means a change on either side has
to be read against the other.

```text
./
├── connect.yaml          # deploys processor (service) and enabler (assets)
├── processor/            # backend
│   └── src/
│       ├── routes/       # Fastify routes (stripe-payment, stripe-subscription, stripe-shipping, stripe-customer, operation; admin-configuration and the per-set webhook route with the multi-account switch on)
│       ├── services/     # payment, subscription, coupon, shipping, customer, ct-payment-creation, converters/, commerce-tools/, credentials/ (multi-account store, account resolver and admin writer; the admin endpoint and post-deploy write the configuration; with the switch on, customers, one-time payments, subscriptions, the backoffice operations and every webhook handler run on the resolved account)
│       ├── connectors/   # post-deploy, pre-undeploy, actions (webhook endpoint, custom types, product type; with the switch on, post-deploy reconciles each credential set's webhook endpoint)
│       ├── clients/      # stripe.client.ts (the Stripe client per credential set), stripe-webhook-endpoints.ts (the events and URL of every webhook endpoint)
│       ├── config/       # config.ts — every environment variable
│       ├── custom-types/ # commercetools type and product-type drafts
│       ├── mappers/      # subscription, bank transfer
│       ├── stripe-amount.ts # the only commercetools ↔ Stripe amount conversion (ISK/UGX ×100, MGA ÷100)
│       └── utils.ts      # predicates and shared guards (isFromSubscriptionInvoice, paidAmountMatchesTotal, retry classifier)
├── enabler/              # browser bundle
│   └── src/
│       ├── main.ts       # export { MockPaymentEnabler as Enabler }
│       ├── payment-enabler/  # construction, Elements creation, flowType handling
│       ├── dropin/       # DropinEmbeddedBuilder — mount, submit, Express events
│       └── services/     # api-service (processor calls), stripe-service (Stripe.js confirms)
├── jwt-server/           # local development only
└── docs/                 # team design notes and diagrams
```

---

## 3. Processor

### Layout

| Layer | Path | Purpose |
| --- | --- | --- |
| Routes | `processor/src/routes/stripe-payment.route.ts` | payments, confirm, config-element, Apple Pay file, the Stripe webhook routes — `/stripe/webhooks` and, with the multi-account switch on, `/stripe/webhooks/:ref` (`setWebhooksRoutes`) — their signature check (`verifyStripeEvent`) and the event dispatcher (`dispatchStripeEvent`) |
| Routes | `processor/src/routes/stripe-subscription.route.ts` | subscription creation and the `/subscription-api` management API |
| Routes | `processor/src/routes/stripe-shipping.route.ts` | Express Checkout shipping |
| Routes | `processor/src/routes/stripe-customer.route.ts` | Stripe customer session |
| Routes | `processor/src/routes/operation.route.ts` | `/operations/*` — config, status, components, payment modifications |
| Routes | `processor/src/routes/admin-configuration.route.ts` | `/admin/configuration*` — the multi-account admin endpoint, **registered only with `STRIPE_MULTI_ACCOUNT_ENABLED=true`** (`processor/src/server/plugins/stripe-payment.plugin.ts:83-94`). Authentication runs in `onRequest`, before the body (which may carry a secret) is parsed: OAuth2, `authorize('manage_project')`, then a check that the token holds `manage_project:{projectKey}` of this project — `requireThisProject(['manage_project'])`, always enforced (`admin-configuration.route.ts:25-29`, `:148-154`; the check itself is `processor/src/routes/project-scope.ts`). No schema uses `enum`, so the shared error handler never echoes a submitted value (`:33-34`); every response field is declared (`:66-142`) |
| Service | `processor/src/services/stripe-payment.service.ts` | one-time payments, confirm gate, webhook processing (`processStripeEvent`), order creation, refunds, multicapture. With `STRIPE_MULTI_ACCOUNT_ENABLED=true`: the PaymentIntent is created on the cart's account (`createPaymentIntent`, `:896-1110`, the target resolved once at `:904` by `resolveCartTarget`), with its per-cart rules from `resolveCartBehavior` (`:910`; refused with `[STRIPE_RULES_UNAVAILABLE]` when the rules document has no valid version, see the resolver row), for the customer `stripeCustomerIdForPurchase` gives (`:967`); `config()` (`:344-360`, `GET /operations/config`) reads the session's cart and returns the publishable key of the account `resolveCartTarget` gives it — the credential set's key, the default key for the default account — plus `stripeAccount` for a connected account of a platform set, and fails for a cart that cannot be paid rather than answer with the default key; a cart sending a Stripe Tax calculation reference while on any account but the default one is refused before any Stripe call (`[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]`); confirm runs on the account recorded on the Payment and only for this connector's Payment of the session's cart (`confirmationTarget`, `:1567-1593`; `retrieveForConfirmation`, `:1602-1624`): a Payment not created by this connector for this cart is refused before any Stripe call (`[STRIPE_PAYMENT_NOT_OF_THIS_CART]`), and a legacy Payment (this connector's, nothing recorded) is confirmed on the default account only when the PaymentIntent's `cart_id` names the cart; capture, cancel, refund and reverse (`targetForBackoffice`, `:577-587`) run on the account recorded on the Payment, the default account when none is, and a recorded account that is malformed or not configured is rejected before any Stripe call; multicapture reads the set's capability (`multiOperationsFor`); refunds do not depend on it; the webhook account check (`eventAccountMatchesPayment`, `:2025-2053`) runs before the first commercetools write of the four one-time handlers — `processStripeEvent`, `freezeCartForBankTransfer`, `processStripeEventMultipleCaptured`, and `processStripeRefundEvent`, which reads the payment with the same classification in either mode and skips one that does not exist (section 4). With the switch off every call keeps its previous arguments and nothing is read |
| Service | `processor/src/services/stripe-subscription.service.ts` | subscription create/confirm/update/cancel/list, `invoice.*` handlers, price sync, recurring orders. **With the switch on, on the resolved account:** `prepareSubscriptionData` resolves the cart's account once (`resolveCartTarget`, `:503`) and the customer (`stripeCustomerIdForPurchase`, `:514`), SetupIntent, catalog (products and prices, custom line items included), coupons, the subscription, `sendInvoice` and the Payment all use it; the subscription webhooks run the account check (section 4); renewals record the verified account; price sync runs on the event's account; the management API walks the customer's accounts (`findCustomerSubscriptions`, section 3). With the switch off, every call and key as before |
| Service | `processor/src/services/stripe-coupon.service.ts` | discount code → Stripe coupon, read and created in the purchase's account (`target`), with the same id (the commercetools discount code id) in every account |
| Service | `processor/src/services/stripe-shipping.service.ts` | shipping methods, rate selection, freeze/unfreeze around them |
| Service | `processor/src/services/stripe-customer.service.ts` | Stripe customer resolution, ephemeral key, CustomerSession. `resolveCartTarget` (`:66-85`) is the one place a purchase resolves its account, one-time payments, subscriptions and the customer session alike. **A cart that already has a Payment of this connector stays on the account recorded on it** (`resolveFromCartPayments`, `:97-109`): only a Payment this connector's API client created for this cart counts (`isConnectorPaymentOfCart`); none recorded is the default account; Payments that disagree, or a recorded account not configured, are refused (`[STRIPE_CART_ACCOUNT_REFUSED]`); a Payment that cannot be read fails the request (`[STRIPE_CART_PAYMENT_UNREADABLE]`, `:112-122`). A cart with none follows its store's routing, and a store that cannot take payments is refused before any Stripe call (`[STRIPE_STORE_REFUSED]`, `ErrorInvalidOperation`), never sent to the default account. `stripeCustomerIdForPurchase` (`:303-322`) is the purchase's customer: with the switch off, the stored `stripeConnector_stripeCustomerId` once Stripe confirms its `ct_customer_id` is this customer, else the purchase is refused before any Stripe object (`[STRIPE_CUSTOMER_NOT_OWNED]`); with it on, find-or-create on the cart's account. A saved id is replaced only when Stripe says it is gone; one whose `ct_customer_id` metadata is absent or names another customer is kept and not used (`[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER]`), and another Stripe failure fails the purchase (`[STRIPE_SAVED_CUSTOMER_CHECK_FAILED]`) (`checkSavedStripeCustomerId`, `savedCustomerStatus`, `:226-268`; the ownership predicate is `stripeCustomerOwnership`, `:275-293`). With the switch on, find-or-create, the ephemeral key and the session run on the cart's account; the default account's customer stays in `stripeConnector_stripeCustomerId`, any other account's is its own entry of `stripeConnector_stripeCustomerIdsByAccount`, never the single field as a fallback (`savedStripeCustomerId`, `:325-330`); a map write keeps the other entries and is retried once on a 409 (`saveCustomerMapEntry`/`writeCustomerMapEntry`, `:424-450`) |
| Service | `processor/src/services/ct-payment-creation.service.ts` | commercetools Payment creation and Stripe metadata linking. With the switch on, every Payment's initial transaction records the cart it was created for (`stripeConnector_ctCartId`) and, for a named account only, the account (`stripeConnector_stripeAccountId`; none for the default account) (`initialTransactionCustom`, `:45-51`); with it off nothing is recorded. Renewal Payments record the subscription's verified account and the cart they are created for. The metadata adds `ct_store_key` (a trace, never routing input), and the metadata update and the invoice read (`getStripeInvoiceExpanded`, `:241-256`) run on the payment's account |
| Resolver | `processor/src/services/payment-behavior-resolver.ts` | per-cart overrides of the environment defaults. `resolveCartBehavior(cart)` (`:293-317`) is the one entry point, called only by `createPaymentIntent` and `initializeCartPayment` (`/config-element`); it returns two matches — `bounded` (`captureMethod`, `setupFutureUsage`) and `trusted` (`flowType`, `euBankTransferCountry`). **With `STRIPE_MULTI_ACCOUNT_ENABLED` off:** `STRIPE_PAYMENT_BEHAVIOR_RULES` — `bounded` by `cart.country`, then the billing country, then the store key (`extractDiscriminator`, `:177-178`), `trusted` by `cart.country`, then the store key (`extractTrustedDiscriminator`, `:199-200`). **With it on:** the `rules` document of the configuration store only, the variable being ignored (section 9) — the cart's store key in `stores`, then the country in `countries`, the first match winning and never merged with the next; a field the matched rule leaves out takes the environment default (`firstMatch`, `:273-281`); `bounded` uses `cart.country` then the billing country, `trusted` `cart.country` only (`:314-315`). With no valid version of the `rules` document (`rulesInForce`), both callers are refused before any Stripe call, a cart with a Payment included: `ErrorInvalidOperation`, logged at error `[STRIPE_RULES_UNAVAILABLE]` with the cart id and store key, never made with the environment defaults (`:306-312`). Confirmation, capture, cancel, refund, reverse, `GET /operations/config` and subscriptions read no rules and are never refused by this |
| Converters | `processor/src/services/converters/stripeEventConverter.ts`, `subscriptionEventConverter.ts` | Stripe events → commercetools transactions |
| Clients | `processor/src/services/commerce-tools/*.ts` | raw commercetools API calls (cart freeze/unfreeze, orders, payments, customers, types, prices, shipping methods, and the Custom Objects of one container — `getCustomObjectsInContainer`, one page of up to 500 with its total, `custom-object-client.ts:13-20`, and `writeCustomObject`, which posts a draft and lets a 409 propagate, `:26-29`); every call goes through `paymentSDK` (`processor/src/payment-sdk.ts`), except `session-client.ts`, a direct Sessions API read (its own `fetch`, timeout, retry on `401`/`403` and cache) with only the token taken from the SDK's authorization service |
| Credentials | `processor/src/services/credentials/configuration-store.ts`, `credentials-crypto.ts` | the multi-account configuration store. `loadConfiguration()` (`configuration-store.ts:109-118`) reads container `stripe-connector` — `routing`, `rules` (separate `stores` and `countries` maps) and one `set-{ref}` per credential set — verifies each document's signature, decrypts the Stripe secrets, caches the result 5 s, and throws with `STRIPE_MULTI_ACCOUNT_ENABLED` off. Fails closed: a document that does not verify keeps its last valid version, and with none the stores it affects are refused, never sent to the single account. A platform set lists its connected accounts (`connectedAccounts`; a bad entry rejects the set, a list on a standalone set is reported and read as empty, `:544-562`). Routing carries the option `defaultAccountForUnmappedStores` (anything but `true` reads as off, `:442-451`). A routing entry is refused when its account is not one its platform set lists (a standalone set: not its own) (`account-not-in-set`), is another set's own account (`account-owned-by-set`), is owned or listed by more than one valid set (`account-in-several-sets`) — one account, one set — or is a platform set's own account, whose `connect: true` endpoint never receives the platform's own events (`platform-own-account-not-routable`) (`routingRefusal` and its helpers, `:347-404`). `routingRefusal`, `Claimant` and the field patterns are exported so the admin writer never writes what this reader refuses (`:33-36`, `:347-366`); the snapshot carries `routingInForce`, whether routing has a current or last valid version (`:69-73`), and `rulesInForce`, the same for `rules` (`:74-78`, set at `:144` and `:164`): without it `rules` is empty by substitution, and the resolver refuses the purchase |
| Credentials | `processor/src/services/credentials/configuration-admin.ts` | the admin endpoint's operations and post-deploy's reconciliation of every set's webhook endpoint, **the only writer of the container**, through the endpoint and through post-deploy's reconciliation (header comment, `:40-48`). It takes `WEBHOOK_ENABLED_EVENTS` and `setWebhookUrl` from `processor/src/clients/stripe-webhook-endpoints.ts` (`:5`) and imports nothing from `connectors/`. `readConfigurationView` (`:357-378`): every document with its version and whether it verifies, each set with its secrets as their last 4 characters, and what is in force. `loadCredentialSet` (`:551-596`): checks the key belongs to the declared account (`:260-263`), that both keys share a mode, that no set takes the default account as a standalone set's own or a listed one (`:312-320`; an unreadable default account refuses with 502, no default key skips the check), and that each newly listed account is reachable (`:271-287`); then creates or updates the set's webhook endpoint (`:629-686`: `{CONNECT_SERVICE_URL}stripe/webhooks/{ref}`, `WEBHOOK_ENABLED_EVENTS`, `connect` for a platform set, `api_version` `STRIPE_API_VERSION`, metadata `{ ref, mode }` (`:673`), a derived idempotency key so a retry within 24 h replays the same endpoint and secret (`:678-679`); without `CONNECT_SERVICE_URL` nothing is created, `pending-deploy`), and writes the set. `reconcileWebhookEndpoints` (`:705-712`), run by post-deploy, tries every stored set: a set that does not verify, has an invalid ref, account or mode, or has no `CONNECT_SERVICE_URL` fails with a code (`:715-722`); a stored endpoint is read first (`:739`) and left untouched, failing the set, when its metadata is not `{ ref, mode }` of the set (absent included, `endpoint-metadata-mismatch`) or it is disabled (`endpoint-disabled`) (`:776-781`); an `api_version` other than `STRIPE_API_VERSION` is a warning only (`:784-792`); otherwise the URL and the events are sent on every deploy (`:744`), and a set with no endpoint, or whose endpoint is gone from Stripe, gets one created with the same key a load would use, its secret written encrypted into the set, signed and audited with actor `post-deploy` (`:746`, `:795-809`). A failure returns a reason code, never a value; its cause is logged redacted (`:748-756`). `connect` is never sent on an update and never read back: Stripe does not return it. A reload keeps the account and mode and its list only grows (`:515-521`). `rotateSecretKey` (first proves the new key can write the endpoint by resending its url and events unchanged, `:856-889`) and `rotateWebhookSigningSecret` (`:891-900`). `applyConfiguration` (`:1315-1325`): routing, rules and `defaultAccountForUnmappedStores`, one entry or a whole mapping, as an **upsert** (nothing is removed), with `preview`; a store routed under a platform set to an account it does not list adds that account to the list first, checked like a load (`:1016-1047`). A document that does not verify, or one deleted while its last valid version is in force in this process, is replaced only with `replaceUnverified: true`, which carries nothing from it; otherwise the apply answers 409 (`DocumentMissing` for a deleted one, `:388-416`). **This holds for `rules` as for routing:** an apply that writes rules — a routing-only apply included, since it re-creates a missing `rules` document (`:1158`) — is refused while the deleted document's last valid version is in force (`:1167-1169`); a replacement reports the store and country keys of the last valid rules it leaves out, `changes.rulesLost` (`:1131-1134`, `:1193`), and its audit line is at warn (`rulesAudit`, `:1289-1296`). Stripe errors are logged as type, code, status and request id only, never their message (`:225-247`) |
| Credentials | `processor/src/services/credentials/configuration-writer.ts` | the storage side of every admin write. A fresh read of the container, never the reader's 5 s cache; a truncated page or a failed read is a 503 (`:86-97`). `writeDocument` signs with the document's id and next version and writes with optimistic concurrency; a document that does not exist is created empty at `version: 0` and signed by its first update, and a create that does not land at version 1 is a 409 that signs nothing (`:106-138`). A 409 is answered, never retried. Ownership checks at write time (`account-owned-by-set`, `account-listed-by-another-set`, `own-account-listed`, `:219-246`). The audit line `[STRIPE_CONFIG_CHANGED]` names who, which document and which fields, never a value (`:151-173`); at `warn` when where money settles changes |
| Credentials | `processor/src/services/credentials/account-resolver.ts` | which credential set and which Stripe account a call uses: `resolveForStore` (a new purchase, by the store's routing; an unmapped store goes to the default account only with `defaultAccountForUnmappedStores` on, `:221-230`), `resolveForPayment` (the account recorded on the Payment's first transaction; none recorded → the default account, `:269-273`), `resolveForEvent` (a webhook verified with a set: its own account or one it lists, `:289-299`; no set is the default endpoint, where an event that names an account is refused), `resolveEventOnSet` (the same rule on a set already read, so the signing secret and the account check come from one read, `:275-283`), `resolveForSet` (`:302-306`) and `resolveCustomerAccounts` (where a customer's subscriptions may live, from the per-account customer map). A recorded account is used only if configured — a set's own account or one a platform set lists; routing adds none (`:243-262`). Refusals are returned (`{ ok: false, reason }`), never thrown. `stripeAccount` (the `Stripe-Account` header) is set only for a connected account of a platform set (`:73-74`); `stripeClientFor(target)` picks the client (`:77-78`). The calls themselves take `stripeClientFor(target)` and `requestOptionsFor`/`requestOptionsArgs` (`:85-100`), which send nothing extra for the default account, so its calls keep their previous arguments; `multiOperationsFor` (`:103-104`) is a set's `capabilities.multiOperations`, or `STRIPE_ENABLE_MULTI_OPERATIONS` for the default set; `recordedAccountMatches` (`:132-133`) is the webhook account check's comparison — nothing recorded is the default account, a non-string value matches no account. `eventMayWriteToPayment` (`:198-218`) is the one webhook account check every handler calls, and the one home of the `[STRIPE_ACCOUNT_MISMATCH]` line; `isConnectorPaymentOfCart` (`:162-163`) — the Payment's `paymentInterface` is one of this connector's payment interface names (`stripe` plus `STRIPE_ACCEPTED_PAYMENT_INTERFACES`), `createdBy.clientId` is the connector's API client (`createdByThisConnector`, `:145-153`), and its first transaction records this cart — decides both which account a cart's purchase goes to and whether a confirmation may continue; `confirmationStanding` (`:175-181`) answers `of-this-cart`, `legacy` (this connector's Payment with nothing recorded, so on the default account) or `not-of-this-cart`, and `notOfThisCart` (`:184-190`) logs `[STRIPE_PAYMENT_NOT_OF_THIS_CART]`. One temporary rule at the end of the file: `taxCalculationAccountNotSupported` (`:440-451`). With the switch off every answer is the default account and the store is never read. **Callers:** a purchase (`resolveForStore`, through `stripe-customer.service.ts:66-85`, after the cart's own Payments), an operation on an existing Payment (`resolveForPayment`), the subscription management API (`resolveCustomerAccounts`), and the webhook routes — `/stripe/webhooks` calls `resolveForEvent(undefined, event.account)`, `/stripe/webhooks/:ref` calls `resolveEventOnSet` (`processor/src/routes/stripe-payment.route.ts:522`, `:592`) |
| Stripe client | `processor/src/clients/stripe.client.ts` | `stripeApi()` builds the default client (the `STRIPE_*` keys) on first use and reuses it (`:28`); `stripeClientForSet(set)` keeps one client per set ref, rebuilt when the secret key's SHA-256 fingerprint changes, so a rotated key takes effect without a redeploy (`:31-39`). No service builds a client at import: each call site calls `stripeApi()` |
| Stripe client | `processor/src/clients/stripe-webhook-endpoints.ts` | what every webhook endpoint of the connector is made of: `WEBHOOK_ENABLED_EVENTS` (`:14-36`, 17 events) and `setWebhookUrl` (`:42-46`, `{CONNECT_SERVICE_URL}stripe/webhooks/{ref}`, undefined without a service URL). It imports neither the deploy scripts nor the credentials module, so `connectors/actions.ts` (which imports the event list from it) and `configuration-admin.ts` do not depend on each other |

### Entry points

All HTTP routes listen on `0.0.0.0:8080` (`processor/src/main.ts:9-14`). Only the operations routes carry
a prefix, `/operations` (`processor/src/server/plugins/operation.plugin.ts:9`); every other route is at
the root. **Caller** is read from the auth hook and from the enabler's call sites, never from the route
name.

**"session header" means two preHandlers, in this order** on each of the 13 routes that carry it: the
SDK session hook, then `CartBoundSessionHook` (`processor/src/libs/fastify/hooks/cart-bound-session.hook.ts`),
which rejects a session not bound to a cart with `401 Session is not active` before the handler runs
(`processor/src/libs/fastify/context/context.ts:47-56`). `GET /applePayConfig`, the Stripe webhook and the
JWT/OAuth2 routes do not run it. `processor/test/server/cart-bound-session.wiring.spec.ts` discovers the routes
that run the SDK hook in `src/server/plugins/`, loaded as `server.ts` loads it, and asserts the 401 on each.
The same hook then rejects with `401 Session was not issued for this processor` a session issued for another
processor or connector and, with `STRIPE_ACCEPTED_APPLICATION_KEYS` set, another application, and logs
`[SESSION_AUDIENCE_MISMATCH]` (`processor/src/libs/fastify/hooks/session-audience.ts`):
a declared `processorUrl` that is neither `CONNECT_SERVICE_URL` nor in `STRIPE_ACCEPTED_PROCESSOR_URLS`, after
normalization; a declared `paymentInterface` that is neither `stripe` nor in `STRIPE_ACCEPTED_PAYMENT_INTERFACES`
(the list `acceptedPaymentInterfaces()` in `processor/src/libs/fastify/context/context.ts`, which is also what
`createdByThisConnector` in `processor/src/services/credentials/account-resolver.ts` compares a Payment against); and,
with `STRIPE_ACCEPTED_APPLICATION_KEYS` set, a session `applicationKey` not listed there, even with an accepted
`processorUrl` (a session without an applicationKey needs an accepted `processorUrl`). The SDK principal carries no
`applicationKey`, so the connector reads it from the Sessions API itself, through the commercetools client layer,
cached per session id for 5 minutes (`processor/src/services/commerce-tools/session-client.ts`).

| Method and path | Handler | Auth | Caller | File |
| --- | --- | --- | --- | --- |
| `GET /operations/config` | `config()` → `{ environment, publishableKey }`; with `STRIPE_MULTI_ACCOUNT_ENABLED=true`, the key of the cart's account and, for a connected account of a platform set only, `stripeAccount` (optional in `processor/src/dtos/operations/config.dto.ts:9-10`); a cart that cannot be paid fails the call (section 3, payment service row) | session header | enabler (`enabler/src/services/api-service.ts:80`) | `processor/src/routes/operation.route.ts:35` |
| `GET /operations/status` | health: commercetools permissions + Stripe `paymentMethods.list`; with `STRIPE_MULTI_ACCOUNT_ENABLED=true` the permissions also include `manage_key_value_documents` (`stripe-payment.service.ts:384-385`) | JWT (Merchant Center issuer) | host platform | `operation.route.ts:51` |
| `GET /operations/payment-components` | `{ dropins: [{type:'embedded'}], components: [] }` | JWT | host platform | `operation.route.ts:67` |
| `POST /operations/payment-intents/:id` | `modifyPayment` — capture, cancel, refund, reverse; one action per call. A refund (or a reverse that refunds) is refused with `rejected` and `[STRIPE_REFUND_STILL_OPEN]` while a `Failure` refund of the payment is `pending`, `requires_action` or `succeeded` in Stripe | OAuth2 + `manage_project`, `manage_checkout_payment_intents` | host platform or a project OAuth2 client | `operation.route.ts:83` |
| `GET /customer/session` | Stripe customer + ephemeral key + CustomerSession, or 204 | session header | enabler (`api-service.ts:58`) | `stripe-customer.route.ts:17` |
| `POST /setupIntent` | `createSetupIntent()` | session header | enabler (`api-service.ts:144`) | `stripe-subscription.route.ts:58` |
| `POST /subscription` | `createSubscription()` | session header | enabler (`api-service.ts:162`) | `stripe-subscription.route.ts:68` |
| `POST /subscription/withSetupIntent` | `createSubscriptionFromSetupIntent()` | session header | enabler (`api-service.ts:182`) | `stripe-subscription.route.ts:78` |
| `POST /subscription/confirm` | `confirmSubscriptionPayment()` → 200 `approved` / 400 `rejected` | session header | enabler (`api-service.ts:204`) | `stripe-subscription.route.ts:101` |
| `GET /subscription-api/:customerId` | list the customer's Stripe subscriptions (one page per account) | OAuth2 + `manage_project` or `manage_subscriptions` in both modes (401 otherwise; `:137`) | a host backend; no caller in this repository | `stripe-subscription.route.ts:132` |
| `DELETE /subscription-api/:customerId/:subscriptionId` | `cancelSubscription` — Stripe only | OAuth2 | a host backend | `stripe-subscription.route.ts:190` |
| `POST /subscription-api/:customerId` | `updateSubscription` — new variant/price | OAuth2 | a host backend | `stripe-subscription.route.ts:244` |
| `POST /subscription-api/advanced/:customerId` | `patchSubscription` — caller-supplied Stripe `params` | OAuth2 | a host backend | `stripe-subscription.route.ts:301` |
| | **All four `/subscription-api` routes:** an optional `?storeKey` query parameter (`StoreKeyQuery`, `:32`), a hint only — an empty value is no hint, a repeated one is a schema 400 in both modes. With the switch on, the service walks the customer's accounts: the hint's account first, then every configured account of `stripeConnector_stripeCustomerIdsByAccount` — each map id checked in its account to carry this customer's `ct_customer_id`, else skipped with `[STRIPE_CUSTOMER_MAP_INVALID]` — then the default account's single field, checked the same way in both modes (`[STRIPE_CUSTOMER_MAP_INVALID]`); cancel, update and patch run on the account the subscription was found in (`findCustomerSubscriptions`, `validateCustomerSubscription`, `stripe-subscription.service.ts`). With it off, only the default account, as before | | | |
| `GET /payments`, `POST /payments` | `createPaymentIntent()` | session header | enabler (`api-service.ts:105-113`) | `stripe-payment.route.ts:56`, `:73` |
| `POST /confirmPayments/:id` | confirm gate → 200 `approved` / 202 `pending` / 400 `rejected` | session header | enabler (`api-service.ts:128-133`) | `stripe-payment.route.ts:94` |
| `POST /stripe/webhooks` | the default set's endpoint; Stripe event dispatcher (section 4) | `constructEvent` signature check, 400 on failure with Stripe's message; **400 without verifying when `STRIPE_WEBHOOK_SIGNING_SECRET` is empty or only whitespace**. With the switch on, a verified event that names an account is answered 200 and discarded (`[STRIPE_ACCOUNT_IGNORED]`) | Stripe | `stripe-payment.route.ts` |
| `POST /stripe/webhooks/:ref` | a credential set's endpoint (section 4): every verified event is dispatched with the set's target, and each handler checks it against the Payment's account (`:592`) | the set's signing secret, read from the configuration on every delivery; no usable secret or a failed signature, one fixed 400 body (`:308`, `:591`). **Switch on only** | Stripe | `stripe-payment.route.ts` |
| `GET /config-element/:payment` | `initializeCartPayment()` — Elements config, `paymentMode`, `flowType` | session header | enabler (`api-service.ts:79`) | `stripe-payment.route.ts:565` |
| `GET /applePayConfig` | returns `STRIPE_APPLE_PAY_WELL_KNOWN` | — | Apple, through a redirect the host serves — see `host-integration.md` §3a | `stripe-payment.route.ts:589` |
| `GET /admin/configuration` | `readConfigurationView` — documents, sets (secrets as last 4), routing, rules, what is in force | OAuth2 + `manage_project` of this project; **switch on only** | an operator's API client | `admin-configuration.route.ts:158` |
| `PUT /admin/configuration/sets/:ref` | `loadCredentialSet` — load or reload a set, validated in Stripe, with its webhook endpoint; `preview`, `replaceUnverified` | as above | an operator's API client | `admin-configuration.route.ts:164` |
| `PUT /admin/configuration/sets/:ref/secret-key`, `…/webhook-signing-secret` | `rotateSecretKey`, `rotateWebhookSigningSecret` | as above | an operator's API client | `admin-configuration.route.ts:171`, `:178` |
| `POST /admin/configuration/apply` | `applyConfiguration` — routing, rules, `defaultAccountForUnmappedStores`; upsert, `preview`, `replaceUnverified` | as above | an operator's API client | `admin-configuration.route.ts:185` |
| `POST /shipping-methods` | set shipping address, list methods | session header | enabler (`api-service.ts:219`) | `stripe-shipping.route.ts:35` |
| `POST /shipping-methods/update` | set shipping method | session header | enabler (`api-service.ts:242`) | `stripe-shipping.route.ts:60` |
| `GET /shipping-methods/remove` | unfreeze cart, clear shipping method | session header | enabler (`api-service.ts:264`) | `stripe-shipping.route.ts:84` |
| CLI `post-deploy` | webhook endpoint, custom types, product type, Launchpad type check; with `STRIPE_MULTI_ACCOUNT_ENABLED=true`, the multi-account fields (section 7), then every credential set's webhook endpoint (`reconcileSetWebhookEndpoints`, `post-deploy.ts:67-79`): one failed set fails the deploy once, naming each failed set and its reason code (section 4) | — | Connect, at deploy (`connect.yaml:8`) | `processor/src/connectors/post-deploy.ts:81-93` |
| CLI `pre-undeploy` | removes the subscription product type and two custom types | — | Connect, at undeploy (`connect.yaml:9`) | `processor/src/connectors/pre-undeploy.ts:11-21` |

### Payment confirmation by mode

| Mode | Path | What decides the outcome |
| --- | --- | --- |
| One-time (`payment`) | `POST /payments` → Stripe.js confirm → `POST /confirmPayments/:id` | `updatePaymentIntentStripeSuccessful` (`processor/src/services/stripe-payment.service.ts:1633`) retrieves the real PaymentIntent and fails closed on a retrieve error (`retrieveForConfirmation`, `:1602-1624`; only for a payment of the session's cart — with the switch on, this connector's Payment of that cart; with it off, one this connector created whose PaymentIntent's `cart_id` names it — `[STRIPE_PAYMENT_NOT_OF_THIS_CART]` otherwise); allows only `succeeded`, `requires_capture`, `processing` (`:1669`), and refuses `requires_capture` on a PaymentIntent whose own `capture_method` is not `manual` (`:1685-1692`); compares amount and currency against the cart's live total, `taxedPrice.totalGross ?? totalPrice` (`:1722-1736`); freezes the cart (`:1750-1762`); answers `APPROVED` or, for `processing`, writes `Authorization/Pending` and answers `PENDING` (HTTP 202) |
| Subscription | `POST /subscription` → Stripe.js confirm → `POST /subscription/confirm` | `confirmSubscriptionPayment` reads the real PaymentIntent: `succeeded`/`requires_capture` → `Charge/Success`; `processing` (ACH) → `Charge/Pending`, settled later by `invoice.paid` or `invoice.payment_failed`; any other status throws. `send_invoice` and trials are Pending by type and skip the status read (all in `confirmSubscriptionPayment`) |
| Setup | `POST /setupIntent` → Stripe.js confirm → `POST /subscription/withSetupIntent` → `POST /subscription/confirm` | as Subscription |

Asynchronous rails never reach the confirm gate on the one-time path: a bank transfer or ACH
micro-deposit confirm returns `requires_action`, and the webhook does the work (section 4). The full flows
are in `workflows/`.

---

## 4. Webhook events

**Registered** — `WEBHOOK_ENABLED_EVENTS`, the list post-deploy sends to Stripe for the default endpoint,
`processor/src/clients/stripe-webhook-endpoints.ts:14-36` (17 events). With the multi-account switch on, the admin endpoint
creates each credential set's endpoint with the same list (`processor/src/services/credentials/configuration-admin.ts:659-686`),
so every account sends the same events, to `/stripe/webhooks/{ref}`. **For the default endpoint, post-deploy
updates it when its URL differs or it lacks any event of the list**, sending the union of its events and the list, and
**fails the deploy** when it cannot read, update or verify it, or it is disabled (left unchanged, never re-enabled)
(`ensureDefaultWebhookEndpoint`, `processor/src/connectors/actions.ts:82-115`, called at `processor/src/connectors/post-deploy.ts:42`). With
`STRIPE_WEBHOOK_ID` unset it only warns, naming the refund events a hand-managed endpoint must send
(`post-deploy.ts:32-38`). **A set's endpoint is sent the URL and the list on every deploy**, and a deploy fails
when a set's endpoint cannot be reconciled (`reconcileWebhookEndpoints`, `configuration-admin.ts:705-815`;
section 3).

**Two routes** (`processor/src/routes/stripe-payment.route.ts`). `/stripe/webhooks` verifies with
`STRIPE_WEBHOOK_SIGNING_SECRET`; with the switch on, an event that names an account is answered 200 and discarded
(`[STRIPE_ACCOUNT_IGNORED]`, event id, type and account only), since connected and standalone
accounts have endpoints of their own. `/stripe/webhooks/:ref` (switch on only) reads the
configuration on every delivery and verifies with that set's secret; an event from an account the set does not
accept is discarded the same way. Every verified event is dispatched with the set's target (`:555`). On both
routes no usable secret (empty or only whitespace; on a set, also one that does not decrypt, which the store reads
as absent, `configuration-store.ts:516-519`) is a 400 that never calls `constructEvent`, alerted once per episode
(`[STRIPE_WEBHOOK_SECRET_MISSING]`). The once-only alert state is at `:310-367`.

**Dispatched** — the `switch (event.type)` in `dispatchStripeEvent`, `processor/src/routes/stripe-payment.route.ts`.
Every handler, one-time and subscription, receives the event's target: the default one on `/stripe/webhooks`,
the set and account on `/stripe/webhooks/:ref`. The route answers 200 after it returns (`answerVerifiedEvent`, `:502-503`); a handler
that throws reaches the error handler and the response is non-2xx, which is what makes Stripe redeliver.

**The webhook account check**, with `STRIPE_MULTI_ACCOUNT_ENABLED=true` only. Before its first commercetools
write, each of the one-time handlers reads the Payment the event names and compares the event's account with the
one recorded on it (`eventAccountMatchesPayment`, `processor/src/services/stripe-payment.service.ts:2025-2030`;
nothing recorded is the default account). A mismatch writes nothing, is answered 200 and logged at error
`[STRIPE_ACCOUNT_MISMATCH]`. A Payment that does not exist (404 or `ResourceNotFound`) is answered 200 and logged
`[STRIPE_PAYMENT_NOT_FOUND]`, at error on `payment_intent.succeeded`, at warn otherwise (`:263-278`). Any other read
failure is logged at warn `[STRIPE_ACCOUNT_CHECK_READ_FAILED]` with the numeric status and raised as
`AccountCheckReadError` (`:2033-2053`). The classification reads the structured status and code, never the message
(`:166-191`). The bank-transfer freeze freezes the cart of the checked Payment, and a PaymentIntent whose `cart_id`
names another cart is a mismatch too (`cartToFreezeFor`, `:2644-2669`); a bank-transfer event runs two checked
handlers, so a mismatch logs two lines. The handlers' Stripe calls (`refunds.list`, `charges.retrieve`,
`balanceTransactions.list`, metadata writes) use the event's account.

**`invoice.paid`, `invoice.payment_failed`, `customer.subscription.deleted` and a subscription invoice's late
return run the same check**, through the shared `eventMayWriteToPayment`
(`processor/src/services/credentials/account-resolver.ts:198-218`): a subscription belongs to the account recorded
on the Payment it came from. `invoice.paid` and `invoice.payment_failed` read the invoice on the event's account,
then check the subscription's originating Payment and, when commercetools has a Payment for the invoice's
PaymentIntent (a failed attempt's), that one too (`subscriptionPaymentForEvent`, `invoicePaymentForEvent`,
`processor/src/services/stripe-subscription.service.ts:3274-3310`); `customer.subscription.deleted` (`:4571-4575`)
and a subscription invoice's late return (`:3344`) check the Payment they read. A mismatch writes nothing, is
answered 200 and logged `[STRIPE_ACCOUNT_MISMATCH]`; a Payment not found yet behaves as before. Renewals record the
verified account on the renewal Payment, and the subscription's metadata repoints to it on that account.

| Event | Registered | Dispatch (`stripe-payment.route.ts`) | Effect |
| --- | --- | --- | --- |
| `payment_intent.succeeded` | `:81` | `:417` → `processStripeEvent` unless the event belongs to a subscription invoice (`:421`) | `Charge/Success`; promotes a lingering `Authorization/Pending` to Success; creates the order behind the amount, currency, already-`Ordered`, post-address and version-pin guards (`stripe-payment.service.ts:2252-2404`) |
| `payment_intent.canceled`, `payment_intent.payment_failed` | `:89`, `:90` | `:417` → `processStripeEvent`; a subscription-invoice `payment_failed` goes to `processSubscriptionEventLateReturn` with the target (`:424-428`) | Failure transaction and cart unfreeze; for a subscription invoice that was already paid, the ACH late-return flag only |
| `charge.succeeded` | `:79` | `:417` → `processStripeEvent` unless subscription invoice | captured: payment fields + `Authorization Initial→Success` fixup; uncaptured: an Authorization transaction |
| `payment_intent.processing` | `:92` | `:436` → `processStripeEvent` unless subscription invoice | `Authorization/Pending` for the full `pi.amount`; re-throws on failure |
| `payment_intent.requires_action` | `:91` | `:410` → `handleBankTransferPendingEvent` (`:198-230`) | skipped for subscription invoices; processed only when `isBankTransferNextAction` **or** `isMicrodepositNextAction` (`:217`); then `processStripeEvent` writes `Authorization/Pending` for the full `pi.amount` **for both rails** (`processor/src/services/converters/stripeEventConverter.ts:156-170`) and `freezeCartForBankTransfer` freezes the cart (`stripe-payment.route.ts:229`; with the switch on, the checked Payment's cart). Card 3DS and Boleto stay log-only |
| `payment_intent.partially_funded` | `:93` | `:411` → same handler and predicate | no transaction; only the interface interaction is persisted |
| `customer_cash_balance_transaction.created` | `:94` | `:414` → `logCustomerCashBalanceTransaction` | log only, built field by field; `funding_reversed` and `adjusted_for_overdraft` at `error` (`:173-175`); no commercetools write |
| `charge.refunded` | registered | `CHARGE__REFUNDED` case → log only | nothing written, whatever multi-operations |
| `refund.created`, `refund.updated`, `refund.failed` | registered | → `handleRefundEvent` → `processStripeRefundEvent` | owns the `Refund` transaction: reads the refund, routes on its `ct_payment_id` stamp or its PaymentIntent's, account check, then one transaction keyed by the refund's `re_` id at its own amount, state from its status (`refundTransactionState`: pending/requires_action → Pending, succeeded → Success, failed/canceled → Failure; a returned success → Failure; a stale `pending` keeps a recorded Success/Failure; `requires_action` after Failure stays Failure); re-throws on failure. `refundPayment` also writes it on return and records a paid one as `Success` before refusing a new refund |
| `charge.captured` | `:80` | `:407` | log only |
| `invoice.paid` | `:95` | `:461` → `processSubscriptionEventPaid` (account check first) | transactions, then the order (`createOrder`) or a payment added to the first order (`addPaymentToOrder`); sole source of truth for subscription money. When a guard blocks a paid first cycle, collection is held instead: the subscription is paused (`keep_as_draft`) and the payment flagged |
| `invoice.payment_failed` | `:96` | `:465` → `processSubscriptionEventFailed` (account check first) | failure transaction; cart stays frozen |
| `invoice.upcoming` | `:98` | `:469` → `processSubscriptionEventUpcoming` | price sync when enabled, on the event's account |
| `customer.subscription.deleted` | `:97` | `:473` → `processSubscriptionEventDeleted` (account check first) | unfreezes the cart |

Subscription-invoice `payment_intent.succeeded`, `canceled` and `charge.succeeded` are dropped without
processing (`stripe-payment.route.ts`): `invoice.paid` is the single source of truth for recurring money
(`business-rules/recurring-billing.md`). The drop is keyed on the connector's own
`subscription_id` metadata (`processor/src/utils.ts:73-85`).

**What re-throws.** `processStripeEvent` (`stripe-payment.service.ts:1935`) re-throws for
`payment_intent.processing`, `payment_intent.requires_action` (`ASYNC_PENDING_EVENTS`, `:100-103`) and a
`PaidWithoutOrderError`. `processStripeRefundEvent` re-throws every failure.
`processStripeEventMultipleCaptured` lets an `AccountCheckReadError` out (`rethrowIfAccountCheckUnread`, `:153-155`).

---

## 5. Enabler

**Exported:** one symbol, `MockPaymentEnabler` re-exported as `Enabler` (`enabler/src/main.ts:3`).
`DropinEmbeddedBuilder` is used internally and not exported. **Built** as a Vite library, formats `es`
and `umd`, global name `Connector`, files `connector-enabler.{es,umd}.js` (`enabler/vite.config.ts:14-17`).
How a host loads and drives it is in `host-integration.md` §4.

### Initialization

```text
getConfigData(paymentElementType)   GET /config-element/{paymentElementType} + GET /operations/config
getCustomerOptions()                GET /customer/session
loadStripe(publishableKey)          or loadStripe(publishableKey, { stripeAccount }) when the response carries it
[pi_first only, see section 8]      GET|POST /payments before mount → clientSecret
getElements(...)                    elements({ mode, amount, currency, ... }) or elements({ clientSecret })
getPaymentElement(...)              elements.create('expressCheckout' | 'payment')
createDropinBuilder('embedded')
```

`enabler/src/payment-enabler/payment-enabler-mock.ts:98-101` (config and customer), `:199-207`
(`loadStripe`, with `{ stripeAccount }` only when `/operations/config` returns it; otherwise one argument), `:331-395` (`getElements`), `:421-437`
(`getPaymentElement`). The element **created** is chosen by the `paymentElementType` option
(`=== "expressCheckout"`, `:426`); the **mount** branch is chosen by the processor's `webElements` value
(`=== "paymentElement"`, `enabler/src/dropin/dropin-embedded.ts:64`).

### Payment modes

| `paymentMode` (from `/config-element`) | Submit path |
| --- | --- |
| `payment` | `GET/POST /payments` (deferred only) → `stripe.confirmPayment` → `POST /confirmPayments/:id` |
| `subscription` | `POST /subscription` → `stripe.confirmPayment` → `POST /subscription/confirm` |
| `setup` | `POST /setupIntent` → `stripe.confirmSetup` → `POST /subscription/withSetupIntent` → `POST /subscription/confirm` |

An outcome of `pending` reaches `onComplete({ isSuccess: false })` (`dropin-embedded.ts:178-181`).

### Express Checkout events

| Stripe Element event | Processor call | Effect |
| --- | --- | --- |
| `shippingaddresschange` | `POST /shipping-methods` | sets the address, returns methods and line items |
| `shippingratechange` | `POST /shipping-methods/update` | sets the method (unfreeze → update → re-freeze) |
| `cancel` | `GET /shipping-methods/remove` | unfreezes and clears the method |

---

## 6. Cross-module and cross-application contracts

**Enabler → processor (HTTP).** Twelve endpoints. `/config-element` returns `captureMethod` as the cart rule's
value, else `STRIPE_CAPTURE_METHOD`, the same value the PaymentIntent takes (`stripe-payment.service.ts:1849-1850`,
`:959`). `flowType` reaches the wire only because `ConfigElementResponseSchema` declares it — Fastify drops
undeclared properties from a 200 response (`processor/src/dtos/stripe-payment.dto.ts:74-87`).

**Processor ← commercetools session.** `cartId`, `allowedPaymentMethods`, `paymentInterface`,
`processorUrl`, `merchantReturnUrl` from the session principal (`processor/src/libs/fastify/context/context.ts:47-111`).
`cartId` is optional in the principal since connect-payments-sdk 1.5.0; its getter throws
`401 Session is not active` when it is absent (`context.ts:47-56`).

**Processor ← a tax connector, through the cart.** The processor reads
`connectorStripeTax_calculationReferences` (`processor/src/constants.ts:27`, read at
`stripe-payment.service.ts:292-293`, `:970`), a `String[]` of Stripe Tax calculation ids that **nothing in this
repository writes**. When the array has exactly one element it is passed to the PaymentIntent; zero or
several are dropped (`business-rules/tax-integration.md` Rule 3). With `STRIPE_MULTI_ACCOUNT_ENABLED=true`, a cart that would send its one reference while on any account but the default one (its own earlier Payment's account, else its store's) is refused before any Stripe call, since the calculation lives in the default account (`[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]`). The subscription path never reads it.

**Processor → Stripe metadata** — the keys in `processor/src/constants.ts:1-17`, listed in section 7.

---

## 7. commercetools data model

### Types post-deploy creates or checks

| Type (default key) | Resource | Fields | Post-deploy |
| --- | --- | --- | --- |
| `payment-connector-stripe-customer-id` (`CT_CUSTOM_TYPE_STRIPE_CUSTOMER_KEY`) | customer | `stripeConnector_stripeCustomerId` | created when its key is absent (`processor/src/services/commerce-tools/custom-type-helper.ts:42-73`) |
| the same customer type, multi-account field | customer | `stripeConnector_stripeCustomerIdsByAccount` — a JSON string `{ "acct_…": "cus_…" }` for every account but the default one, whose customer stays in `stripeConnector_stripeCustomerId` (`processor/src/custom-types/custom-types.ts:36-58`) | **only with `STRIPE_MULTI_ACCOUNT_ENABLED=true`** (`processor/src/connectors/post-deploy.ts:56-59`), after the row above. First, every customer type is checked, and one that already has the field with a type other than `String` fails the deploy, changing nothing (`actions.ts:142-149`, `:159-168`) |
| `payment-connector-stripe-transaction` (`CT_CUSTOM_TYPE_STRIPE_TRANSACTION_KEY`) | transaction | `stripeConnector_stripeAccountId` — the Stripe account a Payment was created in — and `stripeConnector_ctCartId` — the commercetools cart it was created for — both on its first transaction (`custom-types.ts:60-100`). Written by `createCtPayment` with the switch on: the cart always, the account for a named account only, never for the default account; renewal Payments included (`processor/src/services/ct-payment-creation.service.ts:45-51`) | **only with the switch on**; handled by its own key only, never on a merchant's transaction type: created when absent, completed with a missing field, left alone when complete. The key in use by another resource, or the field present with a type other than `String`, fails the deploy; the type in conflict is not changed (`actions.ts:133-135`, `:128-155`). Pre-undeploy removes neither multi-account field: on the customer it removes only `stripeConnector_stripeCustomerId` (`actions.ts:210-218`) |
| `payment-connector-subscription-line-item-type` (`CT_CUSTOM_TYPE_SUBSCRIPTION_LINE_ITEM_KEY`) | line item | `stripeConnector_productSubscriptionId`, `stripeConnector_stripeSubscriptionId` (the Stripe subscription id — or, while the SetupIntent route creates one, a `reserved:<epochMs>:<version>:<owner>` marker), `stripeConnector_stripeSubscriptionError` | as above, for line-item types |
| `payment-connector-subscription-information` (`CT_PRODUCT_TYPE_SUBSCRIPTION_KEY`) | product type | 15 attributes below | created if absent; updated by delete-then-create **only when no product uses it** (`actions.ts:237-250`) |
| `payment-launchpad-purchase-order` (`CT_CUSTOM_TYPE_LAUNCHPAD_PURCHASE_ORDER_KEY`) | payment | `launchpadPurchaseOrderNumber`, `launchpadPurchaseOrderInvoiceMemo` | **existence check only — never created** (`actions.ts:57-62`); must be created by the merchant |

Subscription line items are detected by the product type's **name**, not by the configurable key
(`getAllLineItemPrices`, `findSubscriptionLineItem`; `business-rules/subscription-lifecycle.md` Rule 3).

### Subscription product type attributes

Declared in `processor/src/custom-types/custom-types.ts:149-434`.

| Attribute | Required | Values |
| --- | --- | --- |
| `stripeConnector_recurring_interval` | yes | `day`, `week`, `month`, `year` |
| `stripeConnector_recurring_interval_count` | yes | number |
| `stripeConnector_off_session` | yes | boolean |
| `stripeConnector_collection_method` | yes | `charge_automatically`, `send_invoice` |
| `stripeConnector_description` | no | text |
| `stripeConnector_days_until_due` | no | number; only for `send_invoice`, default 1 (`processor/src/mappers/subscription-mapper.ts:22`) |
| `stripeConnector_cancel_at_period_end` | no | boolean |
| `stripeConnector_cancel_at` | no | date-time |
| `stripeConnector_billing_cycle_anchor_day` | no | number |
| `stripeConnector_billing_cycle_anchor_time` | no | time |
| `stripeConnector_billing_cycle_anchor_date` | no | date-time |
| `stripeConnector_trial_period_days` | no | number |
| `stripeConnector_trial_end_date` | no | date-time |
| `stripeConnector_missing_payment_method_at_trial_end` | no | `cancel`, `create_invoice`, `pause` |
| `stripeConnector_proration_behavior` | no | `none`, `create_prorations`, `always_invoice` |

### Stripe metadata written by the connector

| Key (`processor/src/constants.ts`) | Meaning |
| --- | --- |
| `cart_id`, `ct_project_key`, `ct_payment_id`, `ct_customer_id`, `ct_order_id` | commercetools identities on PaymentIntents and Subscriptions; `ct_payment_id` is how every webhook finds its Payment |
| `subscription_id` | set on a subscription's PaymentIntent; the key `isFromSubscriptionInvoice` reads |
| `ct_store_key` | the cart's store, **only with `STRIPE_MULTI_ACCOUNT_ENABLED=true`**, so with it off the metadata and every idempotency key digested from it are unchanged; a trace for the account-check log lines, never routing input |
| `ct_product_id` | on Stripe Products only |
| `ct_variant_sku`, `ct_price_id` | on Stripe Prices; price sync writes the subscription's variant SKU and the commercetools price id |
| `ct_shipping_price_amount` | on shipping Prices; part of the reuse search |
| `ct_amount_scaled` | `'true'` on an ISK/UGX subscription product Price created with the scaled amount; the key lives in `stripe-subscription.service.ts`, not `constants.ts`. Without it such a Price is never reused |
| `ct_cart_total_amount`, `ct_cart_total_currency` | the cart total sealed onto a Subscription at creation; read back at `invoice.paid` (`business-rules/payment-confirmation.md` Rule 7) |
| `ct_order_blocked`, `ct_order_blocked_invoice` | written onto a Subscription whose paid first cycle (or, for `customer-mismatch`, any paid cycle) a guard blocked — the reason (`cart-drift` \| `amount-mismatch` \| `customer-mismatch`) and the invoice; `customer-mismatch` is also written on a **renewal** whose paying Stripe customer is not the subscription's customer; the commercetools payment gets `paymentStatus.interfaceCode = subscription_order_blocked`. Cleared by hand |

---

## 8. Elements initialization: `deferred` and `pi_first`

`STRIPE_PAYMENT_FLOW`, or a matching rule's `flowType`, chooses how Elements is initialized.

| | `deferred` (default) | `pi_first` |
| --- | --- | --- |
| `elements()` receives | `{ mode, amount, currency, captureMethod, … }` | `{ clientSecret }` |
| PaymentIntent created | at submit | before mount, by the enabler |
| Needed by | every method in scope except below | bank transfer (`customer_balance`) and BLIK |

- **The processor resolves `flowType` from the trusted rule** — `cart.country`, then the store key, with the
  multi-account switch off, and the store key, then `cart.country`, with it on (section 3, resolver row) — at
  both places it is read, through the same `resolveCartBehavior`, so `/config-element` and the PaymentIntent
  cannot disagree (`stripe-payment.service.ts:939-940`, `:1846-1848`). `euBankTransferCountry` uses the same
  trusted rule (`:999`).
- **Of the `paymentMethodOptions` a `POST /payments` sends,** only `pix.expires_after_seconds` and
  `boleto.expires_after_days`, each a number, reach Stripe (`STOREFRONT_PAYMENT_METHOD_OPTIONS`,
  `processor/src/constants.ts:39`; `storefrontPaymentMethodOptions`, `stripe-payment.service.ts:1420`, applied at
  `:994`); any other option is removed with a warning, and the backend's own options win over what is kept
  (`mergePaymentMethodOptions`, `:1473`).
- **The enabler fetches the PaymentIntent early only when** `flowType` is `pi_first`, `paymentElementType`
  is exactly `paymentElement` and `paymentMode` is `payment` (`enabler/src/payment-enabler/payment-enabler-mock.ts:243-291`).
  Otherwise it stays deferred.
- **Under `pi_first` the cart is frozen at each rail's commitment point, not at PaymentIntent creation.**
  Instant rails freeze in the confirm gate (`stripe-payment.service.ts:1750-1762`); bank transfer and ACH
  micro-deposits freeze in the `requires_action` handler (`freezeCartForBankTransfer`, `:2602-2635`);
  subscriptions freeze at creation. The confirm gate compares against the cart's live total.
- The creation key is derived from the cart id, the cart's ended attempts and the parameters
  (`stripe-payment.service.ts:1171-1176`). With the switch on, the key also carries the account (`:1175`).
- **The subscription path does not use the PaymentIntent behaviour rules:** `StripeSubscriptionService`
  never calls `resolveCartBehavior` (so a missing `rules` document never refuses it) and runs its own SetupIntent `usage`
  (`createStripeSetupIntent`).

---

## 9. Key Configuration

Read in `processor/src/config/config.ts` unless stated. **Only one variable is checked for presence
at startup**: `STRIPE_CREDENTIALS_MASTER_KEY`, and only when `STRIPE_MULTI_ACCOUNT_ENABLED` is
`true`. Three things abort: a `STRIPE_MULTI_ACCOUNT_ENABLED` value other than `true` or `false`
(`:329-333`), a missing or malformed master key with the switch on (`:344-363`), and, with the switch
off only, a structurally malformed `STRIPE_PAYMENT_BEHAVIOR_RULES` (with it on, the
variable is not parsed, `:276-282`). **`config.ts` is evaluated when a module imports it, so
the same aborts stop startup (`main.ts:4` → `server/server.ts:7`), post-deploy and pre-undeploy
(`processor/src/connectors/post-deploy.ts:4-11` and `pre-undeploy.ts:3` → `actions.ts:11` →
`libs/logger/index.ts:4`) before their own `try` blocks run.** The multi-account checks run first
(`:367`, `:371-373`), before the behaviour rules are parsed (`:570`). `connect.yaml` marks some keys
required for the deploy form; the code checks only the ones above.

| Variable | Module | Default | Effect, and what an invalid value does |
| --- | --- | --- | --- |
| `CTP_PROJECT_KEY`, `CTP_CLIENT_ID`, `CTP_CLIENT_SECRET` | processor | placeholders (`:389-391`) | commercetools access; a placeholder fails at runtime, not at boot. With `STRIPE_MULTI_ACCOUNT_ENABLED=true` the client also needs `manage_key_value_documents` (`connect.yaml:112`): the configuration store reads the `stripe-connector` container with it (`processor/src/services/commerce-tools/custom-object-client.ts:13-20`), and the admin endpoint and post-deploy write it (`:26-29`); `/operations/status` then checks the scope (section 3). On the request side, with the switch on, every purchase reads the cart's Payments and, when none is this connector's, the store (its routing), and the webhook route `/stripe/webhooks/:ref` reads it on every delivery |
| `CTP_AUTH_URL`, `CTP_API_URL`, `CTP_SESSION_URL`, `CTP_CHECKOUT_URL` | processor | europe-west1 URLs (`:394-397`) | platform endpoints |
| `CTP_JWKS_URL`, `CTP_JWT_ISSUER` | processor | Merchant Center europe-west1 (`:392-393`) | JWT auth of `/operations/status` and `/operations/payment-components` |
| `STRIPE_SECRET_KEY` | processor | `'stripeSecretKey'` (`:408`) | every Stripe call; a missing key fails at runtime |
| `STRIPE_WEBHOOK_SIGNING_SECRET` | processor | `''` (`:409`) | signature of `/stripe/webhooks`; missing, empty or only whitespace → every delivery 400 without verifying, one `[STRIPE_WEBHOOK_SECRET_MISSING]` per episode (`processor/src/routes/stripe-payment.route.ts`). Read once at module load, so a restored secret takes a restart. `connect.yaml` declares it required |
| `STRIPE_PUBLISHABLE_KEY` | processor → enabler | `''` (`:414`) | returned by `/operations/config` for Stripe.js. With `STRIPE_MULTI_ACCOUNT_ENABLED=true`, only for a cart whose account has no credential set (the default account); any other cart gets its set's publishable key (`processor/src/services/stripe-payment.service.ts:356`) |
| `STRIPE_CAPTURE_METHOD` | processor | `automatic` (`:410`) | `capture_method` for carts without a rule; `manual` excludes `customer_balance`, `us_bank_account` and `crypto` from the resolved methods |
| `STRIPE_PAYMENT_FLOW` | processor | `deferred` (`:532-549`) | `deferred` or `pi_first`, case-sensitive; blank → deferred; **invalid → reported, `deferred`, startup continues** — which also turns bank transfer and BLIK off |
| `STRIPE_PAYMENT_BEHAVIOR_RULES` | processor | unset (`:267-311`) | **With `STRIPE_MULTI_ACCOUNT_ENABLED=true`, ignored: a set value is reported once at load on the console (`[config] … is ignored … Startup continues.`) and never parsed, so nothing below applies, and per-store rules come only from the `rules` document (`:276-282`; section 3, resolver row).** With it off: a JSON map from cart country or store key to overrides of `flowType`, `captureMethod`, `setupFutureUsage`, `euBankTransferCountry`. Exceptions only; no wildcard; no `bankTransfer` flag (removed). **Malformed JSON, a non-object map or a non-object rule abort startup** (switch off only); an unknown field or invalid value is reported and dropped; `pi_first` with an `off_session`/`on_session` `setupFutureUsage` is reported and the mandate dropped (`:219-239`). The same validator (`validateBehaviorRule`, `:196`) also checks each rule of the multi-account `rules` document, reporting to the logger instead of the console |
| `STRIPE_SAVED_PAYMENT_METHODS_CONFIG` | processor | unset → `{}`; `connect.yaml:62` default `{"payment_method_save":"disabled"}` | saved-method features |
| `STRIPE_COLLECT_BILLING_ADDRESS` | processor → enabler | `auto` (`:418`) | `auto`, `never` or `if_required` (`enabler/src/dtos/mock-payment.dto.ts:52`) |
| `STRIPE_LAYOUT` | processor → enabler | `{"type":"tabs","defaultCollapsed":false}` (`:413`) | Payment Element layout JSON |
| `STRIPE_APPEARANCE_PAYMENT_ELEMENT`, `STRIPE_APPEARANCE_EXPRESS_CHECKOUT` | processor → enabler | unset (`:411-412`) | appearance JSON strings |
| `STRIPE_APPLE_PAY_WELL_KNOWN` | processor | `'mockWellKnown'` (`:415`) | body of `GET /applePayConfig` |
| `STRIPE_API_VERSION` | processor | `2025-12-15.clover` (`:416`) | API version on every request |
| `MERCHANT_RETURN_URL` | processor | `''` (`:421`) | fallback; the session's value wins |
| `STRIPE_SUBSCRIPTION_PAYMENT_HANDLING` | processor | `createOrder` (`:430-431`) | `createOrder`: a new order per `invoice.paid`; `addPaymentToOrder`: a payment added to the first order |
| `STRIPE_SUBSCRIPTION_PRICE_SYNC_ENABLED` | processor | `false` (`:440`) | only the string `true` enables price sync on `invoice.upcoming` |
| `STRIPE_ENABLE_MULTI_OPERATIONS` | processor | `false` (`:453`) | only `true` enables multicapture routing (refunds do not depend on it). With `STRIPE_MULTI_ACCOUNT_ENABLED=true` it applies to the default set only; a credential set uses its own `capabilities.multiOperations` at every read (`multiOperationsFor`, `processor/src/services/credentials/account-resolver.ts:103-104`) |
| `STRIPE_MULTI_ACCOUNT_ENABLED` | processor | `false` (`connect.yaml:85-87`); unset, blank or whitespace → `false` (`processor/src/config/config.ts:328-329`) | `false` keeps one Stripe account, exactly as before. The deploy-form description (`connect.yaml:86`) states the full multi-account behaviour — each store charged in the account its routing entry names, an unmapped store refused unless the default-account option is on — and one-time payments and subscriptions both follow it: with `true`, a cart's first purchase is charged in the account its store routes to, a cart that already has a Payment of this connector stays on that Payment's account, and everything after it — confirmation, backoffice operations, webhooks, renewals, subscription management — runs on the account recorded on the Payment. Readers of `config.multiAccountEnabled` (`processor/src/config/config.ts:462`): the configuration store, which throws with it off (`processor/src/services/credentials/configuration-store.ts:110-112`); the account resolver, which answers the default account with it off (`processor/src/services/credentials/account-resolver.ts:71`) and is called by purchases, operations on a Payment, the subscription management API and the webhook routes (section 3); the payment, subscription, coupon, customer and payment-creation services and the webhook account check, which keep every call, metadata, idempotency key and log line as before with it off (`processor/src/services/stripe-payment.service.ts:2026`, `:2645`; `processor/src/services/ct-payment-creation.service.ts`) — with three exceptions: the purchase check, which does read the switch — with it off the customer service retrieves the saved Stripe customer and refuses the purchase when it is not this customer, with it on it finds or creates one (`stripeCustomerIdForPurchase`, `processor/src/services/stripe-customer.service.ts:303-322`, the branch at `:309`); the order-time check, which does not read the switch — on every paid subscription invoice, in both modes, the subscription service retrieves the paying Stripe customer and holds the cycle when it is not the order's customer (`paidByOwner`, `firstCyclePaidByOwner`, `renewalPaidByOwner`, `processor/src/services/stripe-subscription.service.ts`); and the subscription management API's check, which does not read the switch either — in both modes it checks every saved Stripe customer id it reads (with it off only the default account's single field, with it on also the map's), and skips one that is not this customer, so its subscriptions are neither listed nor changed (`findCustomerSubscriptions`, `processor/src/services/stripe-subscription.service.ts`); post-deploy, which with it on adds the multi-account fields and reconciles every set's webhook endpoint (`processor/src/connectors/post-deploy.ts:53-56`, sections 4 and 7); the processor plugin, which with it on registers the `/admin/configuration` routes and `/stripe/webhooks/:ref` (`processor/src/server/plugins/stripe-payment.plugin.ts:83-94`); `/operations/status`, which with it on also requires `manage_key_value_documents` (`processor/src/services/stripe-payment.service.ts:384-385`); and the admin writer, which throws with it off (`processor/src/services/credentials/configuration-writer.ts:79-83`). `true` also makes the master key mandatory (`:371-373`); off, `getCredentialsMasterKeys()` throws (`:380-385`). Accepted values are exactly `true` and `false`, case-sensitive after trim; **anything else (`TRUE`, `1`, `yes`) aborts startup** with the value echoed (`:329-333`) |
| `STRIPE_CREDENTIALS_MASTER_KEY` | processor | none — `securedConfiguration`, optional (`connect.yaml:120-121`) | **Read only when the switch is `true`** (`:371-373`); a malformed key with the switch off is ignored. Comma-separated `v<n>:<base64 of 32 bytes>` entries, whitespace around each part trimmed (`:349-351`), version `^v[1-9][0-9]*$`, exactly 32 bytes, canonical base64 only — unpadded or URL-safe is rejected (`:354`); versions unique (`:361-363`). **Missing, malformed or duplicate → startup aborts**; the error names the entry's position, never its value (`:344-358`). Parsed at load into a frozen list in input order, **kept out of the exported `config`** (`:369-373`), and read only through `getCredentialsMasterKeys()` (`:380-385`), which throws with the switch off; `config.spec.ts` fails if anything outside `processor/src/services/credentials/` imports it. The credential store derives two keys from an entry (HKDF: one encrypts the Stripe secrets, one signs the documents); the first entry writes, any listed entry reads (`processor/src/services/credentials/credentials-crypto.ts:20-29`). A trailing comma makes an empty entry and aborts |
| `CT_CUSTOM_TYPE_STRIPE_CUSTOMER_KEY`, `CT_CUSTOM_TYPE_SUBSCRIPTION_LINE_ITEM_KEY`, `CT_PRODUCT_TYPE_SUBSCRIPTION_KEY`, `CT_CUSTOM_TYPE_LAUNCHPAD_PURCHASE_ORDER_KEY`, `CT_CUSTOM_TYPE_STRIPE_TRANSACTION_KEY` | processor | the default keys in section 7 (`processor/src/custom-types/custom-types.ts:5`, `:13`, `:68`, `:107`, `:151`) | type keys; `CT_CUSTOM_TYPE_STRIPE_TRANSACTION_KEY` is optional (`connect.yaml:96-98`) and used only when post-deploy runs with `STRIPE_MULTI_ACCOUNT_ENABLED=true` |
| `HEALTH_CHECK_TIMEOUT`, `LOGGER_LEVEL`, `MOCK_ENVIRONMENT`, `MOCK_CLIENT_KEY` | processor | `5000`, `info`, `TEST`, `stripe` (`:398-405`) | — |
| `CONNECT_SERVICE_URL` | processor, post-deploy | platform-injected | webhook URL = this + `stripe/webhooks` (`post-deploy.ts:36`). The admin endpoint reads it too, for a credential set's endpoint, this + `stripe/webhooks/{ref}` (`processor/src/clients/stripe-webhook-endpoints.ts:38-46`); absent or blank → no endpoint is created and the load answers `pending-deploy` (`processor/src/services/credentials/configuration-admin.ts:629-640`). Post-deploy reads it for each set as well: absent or blank fails every set (`service-url-missing`, `:721`); present, a `pending-deploy` set gets its endpoint created (`:746`). It is also this deployment's audience: a session whose declared `processorUrl` matches neither it nor `STRIPE_ACCEPTED_PROCESSOR_URLS` after normalization gets `401` (`processor/src/libs/fastify/hooks/session-audience.ts`) |
| `STRIPE_ACCEPTED_PROCESSOR_URLS` | processor | unset | optional, comma-separated processor URLs accepted as a session's `processorUrl` besides `CONNECT_SERVICE_URL` — for a merchant serving the processor behind its own domain; entries normalized (scheme, lower-case host, default port and trailing slash dropped), blanks ignored, an entry that is not a URL never matches and is logged once, read per request (`processor/src/libs/fastify/hooks/session-audience.ts`) |
| `STRIPE_ACCEPTED_APPLICATION_KEYS` | processor, post-deploy | unset | comma-separated commercetools applicationKeys whose sessions this deployment serves, exact; set → a session with another applicationKey, or with none and no accepted `processorUrl`, gets `401`, and the session is read from the Sessions API (cached 5 min per session id, 5 s timeout per Sessions API call, a failed read → `500`); unset → the connector does not check which application a session belongs to, and post-deploy prints a warning naming it (`processor/src/libs/fastify/hooks/session-audience.ts`, `processor/src/connectors/post-deploy.ts`) |
| `STRIPE_ACCEPTED_PAYMENT_INTERFACES` | processor | unset (`stripe` alone) | optional, comma-separated `paymentInterface` names this connector's sessions may carry besides `stripe`, exact, blanks ignored, read per call; a session declaring any other one gets `401` before the handler, a session declaring none gets `stripe` on its Payment, and a Payment counts as created by this connector only under `stripe` or a listed name (`processor/src/libs/fastify/context/context.ts`, `processor/src/libs/fastify/hooks/session-audience.ts`, `processor/src/services/credentials/account-resolver.ts`) |
| `STRIPE_WEBHOOK_ID` | processor, post-deploy | `''` | the endpoint post-deploy updates; blank → no webhook configured, deploy continues (`post-deploy.ts:29-38`) |

---

## 10. Out of Scope

| Not supported | What the code shows |
| --- | --- |
| Subscription pause | no pause route among the subscription routes (`processor/src/routes/stripe-subscription.route.ts:127-349`) |
| A free trial without collecting a payment method | both create paths need a payment method: a `default_incomplete` PaymentIntent (`createSubscription`) or the SetupIntent's method (`createSubscriptionFromSetupIntent`) |
| Changing a subscription's quantity | updates keep the current quantity (`updateSubscription`, `updateSubscriptionPrice`, `updateSubscriptionPriceIfNeeded`) |
| More than one subscription product per cart | rejected at subscription creation with a 400 (`assertSingleSubscriptionLineItem`, called from `prepareSubscriptionData`, before any Stripe object) |
| A negative (credit) custom line item on a subscription cart | rejected with a 400 `NegativeCustomLineItemNotSupported` (`assertNoNegativeCustomLineItem`, in `prepareSubscriptionData`, before any Stripe object) |
| A subscription cart discount that does not target the cart total | rejected with a 400 `UnsupportedCartDiscountForSubscription` — a non-cart-total code, **more than one** cart-total code, or an **automatic/code-less direct discount** on the total, a line item or shipping (`assertSupportedSubscriptionDiscounts`, in `prepareSubscriptionData`, before any Stripe object); only a single cart-total discount is supported — or a single percentage line-item code when the subscription is the only billed line; a code on a trial billing one-time charges or a prorating anchor is refused — a discount only on custom line items is allowed |
| Bank transfer on a subscription | subscription-invoice events are skipped by the bank-transfer handler (`processor/src/routes/stripe-payment.route.ts:203-206`), by decision |
| ACH micro-deposit verification on a subscription | the subscription confirm throws on `requires_action` |
| Guest checkout for subscriptions or bank transfer | one-time payments work for a guest cart; subscriptions and bank transfer need a customer (`host-integration.md` §2) |
| commercetools update after an API cancel | `cancelSubscription` writes nothing to commercetools |
| Correcting commercetools after an ACH late return | only a `paymentStatus.interfaceCode` flag is written; the reversal is handled in the Stripe Dashboard |
| Correcting commercetools after a cash-balance clawback | log only |
| Disputes | no `charge.dispute.*` event is registered or dispatched (`business-rules/refunds-and-disputes.md` Rule 2) |
| Tax on subscription invoices | no `automatic_tax` or tax rates anywhere on the subscription path |
| Stripe Terminal | no Terminal call anywhere in `processor/src` |
