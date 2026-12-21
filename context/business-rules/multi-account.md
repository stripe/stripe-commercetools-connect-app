# Multi-Account

The rules that let one deployment of the connector serve several Stripe accounts.

## Rule 1: The commercetools SDK must expose Custom Objects and custom fields on a transaction draft

**What:** The connector's commercetools platform SDK must provide `CustomObjectDraft` and an optional
`custom` field on `TransactionDraft`. Multi-account mode stores each account's encrypted credential set
and the store routing as Custom Objects, and records the Stripe account a Payment was
created in on its initial transaction's custom fields.
**Why:** Both storage places are commercetools platform features reached through the SDK; the
connector has no other channel to them. Writing Custom Objects also needs the API client scope
`manage_key_value_documents:{projectKey}` (only the read-only `view_key_value_documents` exists
besides it), which is why `connect.yaml` asks for it when `STRIPE_MULTI_ACCOUNT_ENABLED` is `true`.
**Bindingness:** external — the commercetools platform SDK `@commercetools/platform-sdk` 9.5.0, pinned by
`@commercetools/connect-payments-sdk` 1.5.0, declares `CustomObjectDraft` and
`TransactionDraft.custom?: CustomFieldsDraft`; writing Custom Objects requires the scope
`manage_key_value_documents`
**Invariant:** The installed `@commercetools/platform-sdk` declares `interface CustomObjectDraft` and a
`custom?: CustomFieldsDraft` member inside `interface TransactionDraft`.
**Implementation:** `processor/package.json:27` (`@commercetools/connect-payments-sdk` 1.5.0, which pins
`@commercetools/platform-sdk` 9.5.0); declared in the SDK at
`generated/models/custom-object.d.ts:64` and `generated/models/payment.d.ts:430` (the field at `:462`).
The credential store reads the container through `processor/src/services/commerce-tools/custom-object-client.ts`
(`getCustomObjectsInContainer`, `:13`); the admin endpoint writes them through `writeCustomObject` in the same file
(`custom-object-client.ts:26`), called by `processor/src/services/credentials/configuration-writer.ts:134`. The
transaction fields (account and cart) are written at Payment creation, with the switch on only, by
`initialTransactionCustom` in `processor/src/services/ct-payment-creation.service.ts:44-50`.
`processor/src/services/credentials/account-resolver.ts` is the one place that resolves and checks the Stripe account
of a call.
**What breaks if violated:** An SDK upgrade that drops or renames either type breaks the build of
multi-account mode: credential sets and routing cannot be stored, and a Payment cannot record its
account.

## Rule 2: A request names its connected account in `stripeAccount`, and an event names it in `account`

**What:** A Stripe request is sent to a connected account of a platform set through the request option
`stripeAccount`. An event delivered to a Connect endpoint names the connected account it comes from in
`Event.account`; the field is absent for the platform account's own events.
**Why:** Direct charges on a connected account are made with the platform's key and
this option; there is no other per-request channel. The webhook account check decides which account an event
belongs to from this field alone.
**Bindingness:** external — the Stripe Node library `stripe` 20.4.1 declares `RequestOptions.stripeAccount?: string`
and `EventBase.account?: string` ("The connected account that originates the event")
**Invariant:** In `stripe` 20.4.1, `RequestOptions` declares `stripeAccount?: string` and the event base type declares
`account?: string`; an event without `account` is the endpoint owner's own event.
**Implementation:** declared in the package at `types/lib.d.ts:117` (client config) and `:140` (`RequestOptions`),
and `types/Events.d.ts:333` (inside `interface EventBase`, `:319`). Relied on by
`processor/src/services/credentials/account-resolver.ts:74` (a connected account's target carries `stripeAccount`)
and `:89` (merged into every request's options); `processor/src/routes/stripe-payment.route.ts:522`
(`/stripe/webhooks`) and `:592` (`/stripe/webhooks/:ref`), where `event.account` is checked.
**What breaks if violated:** A renamed option sends every connected-account call to the platform account, which
holds none of those objects; a renamed event field makes every connected account's event look like the platform's
own, so the account check discards it or applies it to the wrong account.

## Rule 3: A webhook endpoint's `connect` flag and API version are fixed at creation

**What:** `connect` is a create parameter only: it is not returned on the endpoint object and cannot be updated.
`api_version` is returned but cannot be updated. `metadata` and `status` are returned. An update accepts only
`description`, `disabled`, `enabled_events`, `expand`, `metadata` and `url`.
**Why:** The connector cannot read back whether a stored endpoint is a Connect endpoint, so it marks the set it was
created for in `metadata` and checks that before touching it; and it cannot move an endpoint to a new API version,
so a difference is reported, never fixed in place.
**Bindingness:** external — `stripe` 20.4.1 declares `connect?: boolean` on `WebhookEndpointCreateParams` only, no
`connect` on `WebhookEndpoint`, and no `connect` or `api_version` on `WebhookEndpointUpdateParams`
**Invariant:** In `stripe` 20.4.1, `WebhookEndpoint` has `api_version`, `metadata` and `status` and no `connect`, and
`WebhookEndpointUpdateParams` has neither `connect` nor `api_version`.
**Implementation:** declared in the package at `types/WebhookEndpointsResource.d.ts:24` (`connect?: boolean`, create
params) and `:437` (update params); `types/WebhookEndpoints.d.ts:48` (`api_version`), `:83` (`metadata`), `:93`
(`status`). Relied on by `processor/src/services/credentials/configuration-admin.ts:668` and `:673` (`connect` and
`metadata` set at creation), `:777-778` (the metadata checked before any update) and `:784-792` (a version
difference logged at warn).
**What breaks if violated:** Nothing breaks at once — a library that starts returning or updating these fields
leaves the connector's checks correct but redundant. Read it the other way: if `metadata` stopped being returned,
every stored endpoint would fail `endpoint-metadata-mismatch` and every deploy would fail.

## Rule 4: An empty signing secret must never reach `constructEvent`

**What:** An empty or whitespace secret is refused before verification.
**Bindingness:** external — `stripe` 20.4.1
**Invariant:** The connector refuses an empty or whitespace secret before `constructEvent`.
**Implementation:** `processor/src/routes/stripe-payment.route.ts` (`verifyStripeEvent`: no usable secret,
logged `[STRIPE_WEBHOOK_SECRET_MISSING]` and refused), shared by both webhook routes.

## Rule 5: A webhook route with a path parameter gets the raw body only by declaring it

**What:** The raw body, which signature verification needs, is attached to a route that declares
`config: { rawBody: true }`; the plugin is registered with `global: false` and a `routes` list that matches paths
exactly and supports no wildcards, so `/stripe/webhooks/:ref` is not covered by the list.
**Why:** A route without the raw body verifies a re-serialised JSON body, and every signature check fails.
**Bindingness:** external — `fastify-raw-body` 5.0.0 adds its pre-parsing hook to a route whose `config.rawBody` is
`true` or whose path is in `routes`
**Invariant:** In `fastify-raw-body` 5.0.0, a route gets the raw body when `routeOptions.config.rawBody === true` or
its exact path is listed; both webhook routes declare `rawBody: true`.
**Implementation:** in the package at `plugin.js:30-36` (the `onRoute` hook). Relied on by
`processor/src/server/server.ts:28-34` (registration, `global: false`, `routes: ['/stripe/webhooks']`) and
`processor/src/routes/stripe-payment.route.ts` (`/stripe/webhooks` and `/stripe/webhooks/:ref`).
**What breaks if violated:** Every event to a credential set's endpoint fails verification and is answered 400;
Stripe retries, and if it disables the endpoint the next deploy fails with `endpoint-disabled`.

## Rule 6: The admin endpoint checks a scope's project

**What:** A commercetools OAuth2 scope reads `{authority}:{projectKey}`. The `/admin/configuration*` endpoint always
checks that the caller's `manage_project` scope is for this project.
**Why:** The admin endpoint decides which Stripe account receives every store's money. A token of another project
must not reach it.
**Implementation:** `requireThisProject` (`processor/src/routes/project-scope.ts`), always enforced on
`/admin/configuration*` (`processor/src/routes/admin-configuration.route.ts`).
