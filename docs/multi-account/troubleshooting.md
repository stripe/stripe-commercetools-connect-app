# Troubleshooting

For whoever is testing or on call: every symptom, admin endpoint answer and log tag of multiple Stripe accounts,
what it means and what to do. [Back to the folder](README.md).

**Start with `GET /admin/configuration`** (Postman `00`). It shows every document, whether it verifies
(`verified`, `reason`), and what the connector uses right now ([in force](README.md#words-used-in-this-folder)): `inForce.refuseAll` (a reason when every store is refused) and
`inForce.refusedStores` (each refused store and why). The Postman collection prints a hint for each error it
receives in the console and the test results.

## Symptoms

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Every new purchase in every store is refused | No valid assignment or settings: the first apply was not sent, a document does not verify, or the configuration cannot be read | Send the first apply (Postman `01`); look at `inForce.refuseAll` and the `verified` flags |
| One store's purchases are refused | No assignment entry and the default-account option is off, or its set does not verify | `inForce.refusedStores`; assign the store or reload its set |
| A cart is refused although its store is assigned | The cart already has a payment on another account, or that account is no longer configured | Expected: a cart keeps its first account. Start a new cart, or list the account again |
| Confirmations are refused after the connector's API client was rotated | Checkouts started before the rotation cannot be confirmed | Expected for checkouts in flight during the rotation; the shopper starts a new checkout ([operations](operations.md#rotate-the-connectors-commercetools-api-client)) |
| The deployment shows Deployed, but a set's events do not arrive | The post-deploy step failed; Connect shows it only as a yellow warning | Merchant Center → the deployment's build details; the reason code is in [webhooks](webhooks.md#a-sets-endpoint-at-each-deploy) |
| Post-deploy fails with a configuration message | A wrong switch value or a malformed master key | Fix the value ([security](security.md#the-master-key)) and deploy again |
| The admin endpoint answers 404 | The switch is off in this deployment, or the processor URL is wrong | Deploy with `STRIPE_MULTI_ACCOUNT_ENABLED=true`; check `processorUrl` |
| The admin endpoint answers 401 or 403 | The token does not hold `manage_project` of **this** project | Use the admin client, with `manage_project:{projectKey}` of this project |
| A set's events never arrive | Its endpoint is disabled, deleted, or has no usable signing secret | Stripe Dashboard → that endpoint; look for `[STRIPE_WEBHOOK_SECRET_MISSING]`; a deleted endpoint is recreated by a redeploy |
| An old endpoint in Stripe fails every delivery | It was left behind when a set was loaded again | Delete it ([webhooks](webhooks.md#endpoints-left-behind)) |
| Apple Pay or Google Pay do not show in a store | The storefront's domain is not registered in the Stripe account that store pays into | Register it in that account ([setup](setup.md#payment-method-domains)) |
| A store still pays into an account after you tried to remove it | A store cannot be removed from the assignment in this release | Assign it to another set and account ([limits](limits.md#other-limits)) |
| A store pays into the default account although you meant to assign it | It has no entry, and the default-account option is on | Postman `06` → *Read — stores not in the assignment*; assign it with `04` |
| `00` answers 404 after redeploying an existing deployment | The new keys did not reach the deployment | Redeploy with the complete configuration, secured keys included ([setup](setup.md#before-switching-on)) |
| The first payment on a set's account fails with a Stripe permission error, although the set loaded | A set load checks only some of a restricted key's permissions | Add the missing permission in Stripe ([setup](setup.md#stripe-keys)) |
| An apply answers 413 | The request is larger than 1 MiB | Split the stores over several applies |

## Admin endpoint answers

Every refusal carries a JSON path and a reason, never a submitted value: `errors[0].code`, and for a 400 the
list `errors[0].problems` of `{path, reason}`.

| Answer | Meaning | What is written | What to do |
| --- | --- | --- | --- |
| 400 `InvalidConfiguration` | A field is malformed, or Stripe refused (reasons below) | Nothing | Fix the field the path names |
| 404 `SetNotFound` | A rotation names a set that does not exist | Nothing | Check the ref in `GET /admin/configuration` |
| 409 `ConfigurationConflict`, no `reason` | Someone else wrote that document first | Nothing for that document | Read the configuration again and resend |
| 409 `ConfigurationConflict`, reason `account-in-several-sets` | After writing a set, the connector found another set claiming one of its accounts (two writes at once) | **The set named in `key` was written and stays**, and so does any set written before it in the same apply; the rules and the assignment of that request were not written. Every store assigned to that account is refused until one set drops it | **Do not resend.** Decide which set keeps the account, then contact the team that operates the connector ([operations](operations.md#uncommon-situations)) |
| 409 `DocumentUnverified` | A stored document does not verify: edited or restored by hand, or an interrupted write | Nothing | Resend the full request with `"replaceUnverified": true`. Preview it first: `changes.storesLosingRouting` and `changes.rulesLost` list what the replacement would drop ([operations](operations.md#when-a-document-does-not-verify)) |
| 409 `DocumentMissing` | A set, the assignment or the payment settings was deleted while the connector still uses its previous version | Nothing | Resend the complete document with `"replaceUnverified": true`. For the settings, the preview's `changes.rulesLost` lists the store and country rules your request would drop: read it before applying ([operations](operations.md#when-a-document-was-deleted)) |
| 409 in the middle of an apply | Another write landed meanwhile | The parts written before stay | Send the same request again: an apply only adds or changes, so what was written is simply written again |
| 502 `StripeUnavailable` | Stripe unreachable or a transient error | Nothing | Try again |
| 502 `DefaultAccountUnreadable` | The default account could not be read for the "not the default account" check | Nothing | Try again; check `STRIPE_SECRET_KEY` |
| 503 `ConfigurationUnreadable` | commercetools could not be read or written (`read-failed`, `truncated`, `write-failed`) | Nothing, or the documents written before it | Try again. On `truncated`, check the container's contents: keep the `stripe-connector` container for the connector's own documents, up to 500 |

| 400 reason | What to do |
| --- | --- |
| `secret-key-rejected` | Stripe rejected the key: check it is current and of the right account |
| `secret-key-other-account` | The key belongs to another Stripe account than `account` |
| `secret-key-cannot-read-account`, `secret-key-cannot-write-webhook-endpoints` | A restricted key lacks a permission ([setup](setup.md#before-switching-on)) |
| `connected-account-not-accessible` | Not connected to this platform, or the key lacks read access to connected accounts |
| `key-mode-mismatch` | Test and live keys mixed |
| `account-is-default` | The account is the default account; it cannot be in a set |
| `platform-own-account-not-routable` | Assign the store to a connected account, not the platform's own |
| `account-mismatch` | A standalone set's store must use that set's own account |
| `account-owned-by-set`, `account-listed-by-another-set`, `own-account-listed` | One account belongs to one set |
| `account-change-unsupported`, `mode-change-unsupported` | A set's account and kind are fixed; use a new ref ([limits](limits.md)) |
| `set-unavailable` | The set does not exist or does not verify: load it first |
| `account-not-in-set` | The account is neither the set's own nor one its platform lists (an apply adds an unlisted connected account itself, so this comes from a list replaced with `replaceUnverified`) |
| `stripe-request-refused` | Stripe refused the call for another reason than the key or a permission: check the account ids and the key's account; the Stripe log shows the request |
| `standalone-set` | A standalone set has no `connectedAccounts` |
| `invalid-set-ref` | A ref is lowercase letters, digits and inner hyphens, at most 50 characters |
| `invalid-store-key` | A store key is 2 to 256 letters, digits, `-` or `_`, exactly as in commercetools. The path gives its position in the request, not its value |
| `invalid-country` | A country key is two capital letters, as `DE` |
| `invalid-format`, `invalid-value`, `unknown-field` | The path names the field; check its spelling and format (`acct_…`, `pk_…`, `sk_…`/`rk_…`, `whsec_…`). An empty Postman variable sends `""` |
| `ignored-field` | A field the rules document does not take (`collectBillingAddress` stays a deployment setting) |
| `conflicting-fields` | `setupFutureUsage` with `flowType: pi_first` |
| `not-allowed-on-rotation` | A rotation never carries `replaceUnverified` |

The same reasons (`set-unavailable`, `account-mismatch`, `account-not-in-set`, `account-owned-by-set`,
`account-in-several-sets`, `platform-own-account-not-routable`, `invalid-account`) also appear in
`inForce.refusedStores`, for a stored entry that can no longer be honoured.

| A document's `reason` in `GET /admin/configuration`, or a 409's `reason` | Meaning |
| --- | --- |
| `mismatch` | Edited or restored by hand: it never verifies again. Resend it with `replaceUnverified` |
| `unsigned` | An interrupted write of the admin endpoint, or created by hand. Resend the same request with `replaceUnverified` |
| `unknown-key` | Signed with a master key that is no longer configured ([security](security.md#if-the-key-is-lost)) |
| `missing` | Deleted while the connector still uses its previous version ([operations](operations.md#when-a-document-was-deleted)) |

**A set load that created its endpoint and then failed to store it:** resend the same request within 24 hours,
and Stripe returns the same endpoint and secret. After 24 hours a second endpoint is created; delete the first
([webhooks](webhooks.md#endpoints-left-behind)).

## Log tags

| Tag | Meaning | What to do |
| --- | --- | --- |
| `[STRIPE_STORE_REFUSED]` | A new cart's store is not assigned, or its set is unavailable | `inForce.refusedStores` |
| `[STRIPE_CART_ACCOUNT_REFUSED]` | The cart's earlier payment records an account that is not configured, or several accounts | List the account again, or start a new cart |
| `[STRIPE_CART_PAYMENT_UNREADABLE]` | A payment of the cart could not be read | Transient; the request can be tried again |
| `[STRIPE_RULES_UNAVAILABLE]` | No valid payment settings document: `/config-element` and payment creation refused | Send an apply with `"rules"` |
| `[STRIPE_CONFIG_INVALID]` | A document does not verify, or the container cannot be read (`read-failed`, `truncated`) | The connector keeps using the last configuration that verified. Find the document in `GET /admin/configuration` and replace it before the next deploy or restart |
| `[STRIPE_CONFIG_RECOVERED]` | The configuration reads again | Nothing |
| `[STRIPE_CONFIG_CHANGED]` | A set load, rotation or assignment change | Confirm it was intended |
| `[STRIPE_WEBHOOK_SECRET_MISSING]` | A set has no usable signing secret: its deliveries answer 400 | Rotate its signing secret |
| `[STRIPE_WEBHOOK_UNKNOWN_SET]` | A delivery to an unknown ref | An old endpoint still points here; delete it in Stripe |
| `[STRIPE_ACCOUNT_IGNORED]` | A verified event from an account this endpoint does not serve; discarded | Check which endpoint the account's events go to |
| `[STRIPE_ACCOUNT_MISMATCH]` | An event names a payment recorded on another account; dropped | Investigate: events and payments of different accounts |
| `[STRIPE_ACCOUNT_CHECK_READ_FAILED]` | The payment could not be read for the account check; Stripe redelivers | Transient; alert on a sustained rate |
| `[STRIPE_PAYMENT_NOT_FOUND]` | An event names a payment that does not exist in commercetools | At error on `payment_intent.succeeded`: a charge with nothing to record it on |
| `[STRIPE_PAYMENT_NOT_OF_THIS_CART]` | A confirmation for a payment that is not this connector's payment of the session's cart; refused | Expected for checkouts in progress after the connector's API client was rotated or its payment interface changed; otherwise investigate the caller |
| `[STRIPE_SAVED_CUSTOMER_CHECK_FAILED]` | A saved Stripe customer could not be checked; the purchase fails | Transient; try again |
| `[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER]` | The saved Stripe customer belongs to someone else | [operations](operations.md#uncommon-situations) |
| `[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]` | A Stripe Tax cart on a non-default account | [limits](limits.md#other-limits) |
| `[RECONCILE_WEBHOOK_ENDPOINTS]` | A set's endpoint failed at deploy | [webhooks](webhooks.md#a-sets-endpoint-at-each-deploy) |
| `[STRIPE_SCOPE_OTHER_PROJECT]` | Multi-account mode off: a call to the subscription management routes or `/operations/payment-intents/{id}` carried a token issued for another commercetools project, and was served | Find the caller and give it a token of this project |
| `[ENSURE_WEBHOOK_ENDPOINT]` | The default endpoint's check and update (at deploy) | A failure fails the deploy (`Post-deploy failed:`), a disabled endpoint included: re-enable it in the Stripe Dashboard and deploy again |
