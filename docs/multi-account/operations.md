# Operations

For whoever runs the connector once multiple Stripe accounts are on: day-to-day changes, what to check after
every deploy, recovery, and what to alert on. [Back to the folder](README.md).

Every change goes through the admin endpoint ([setup](setup.md#the-admin-endpoint)); preview it first with
`"preview": true`. **Every apply only adds or changes:** what you send is added to what is stored, and nothing
absent from it is removed. Terms such as *verifies* and *in force* are in the [glossary](README.md#words-used-in-this-folder).

## Day to day

| I want to | How | Postman |
| --- | --- | --- |
| **Add a store** | Apply `{"stores": {"<store-key>": {"set": "<ref>", "account": "acct_…"}}}`. **It cannot be removed afterwards, and never goes back to the default account** ([limits](limits.md#other-limits)) | `04` |
| **Move a store** to another account | The same apply with the new set and account ([below](#moving-a-store)) | `04` |
| **A new commercetools store** | Not assigned until you assign it: refused, or paying into the default account if the option is on. Assign it before it sells, or decide it stays on the default account | `04`, `06` |
| **Add a standalone Stripe account** | Load a new `standalone` set, then assign stores to it | `02`, then `04` |
| **Add a connected account** to a platform | Reload the platform set with the account added to `connectedAccounts`, or assign a store to it under that set: the apply adds it to the list after checking it with Stripe | `03` or `04` |
| **Change a store's or a country's payment setting** | Apply `{"rules": {"stores": {…}}}` or `{"rules": {"countries": {…}}}`. To clear one field, resend that rule without it; to neutralise a country rule, send it as `{}` ([concepts](concepts.md#per-store-and-per-country-rules)) | `05` |
| **Let unassigned stores use the default account** | Apply `{"defaultAccountForUnmappedStores": true}` | `01` |
| **Rotate a set's Stripe secret key** | `PUT …/sets/{ref}/secret-key` with the new key. The connector checks it belongs to the set's account and can write its webhook endpoint | `07` |
| **Rotate a set's webhook signing secret** | Roll it in Stripe, then `PUT …/sets/{ref}/webhook-signing-secret` ([security](security.md#webhook-signing-secrets)) | `07` |
| **Rotate or recover the master key** | [security](security.md#the-master-key) | `07`, `01` |
| **Rotate the default account's keys** | Change `STRIPE_SECRET_KEY` and redeploy, as before. **Same Stripe account only** ([limits](limits.md)) | — |
| **See what the connector uses now** | `GET /admin/configuration` | `00`, `06` |

## After every deploy

**Open Merchant Center → the deployment's build details and look for a yellow warning.** If the post-deploy step
fails (for example, a set's webhook endpoint cannot be created or updated), commercetools Connect still marks
the deployment Deployed; the failure shows only there. The message names each failed set and a reason code
([webhooks](webhooks.md#a-sets-endpoint-at-each-deploy)). Fix the cause and deploy again.

Then:

1. **The default account's endpoint:** a failure fails the deploy; look for `[ENSURE_WEBHOOK_ENDPOINT]` in the
   post-deploy log. The deploy adds any event the endpoint lacks ([webhooks](webhooks.md#the-default-endpoint)).
   Without `STRIPE_WEBHOOK_ID`, compare the endpoint's events in the Stripe Dashboard with the list in the main
   README (*Webhooks*) after a connector upgrade, and add any missing one.
2. Send `06 · Check that everything is in force`, both requests.

## Moving a store

Assigning a store to another account changes where **new carts** pay. Nothing already made moves:

- payments already taken stay on their account, and their captures, refunds and disputes happen there;
- a cart that already has a payment keeps its account;
- subscriptions stay on the account they were bought in, and their renewals keep charging there;
- saved payment methods and Stripe customers are not copied: a returning shopper saves their card again in the
  new account.

Money taken in the old account's name stays with that legal entity: settle it between entities outside the
connector.

## Finding stores that fall back to the default account

With `defaultAccountForUnmappedStores: true`, a store with no entry pays into the default account without any
warning, whether you meant it or forgot it, and so does every store created later. The connector never reads your
list of stores, so `GET /admin/configuration` cannot show them. **Postman `06` → *Read — stores not in the
assignment*** reads your commercetools stores and lists the ones with no entry, and any entry whose store key does
not exist in commercetools. Run it after every assignment change and when stores are added.

## When a document does not verify

A document edited or restored by hand (in Merchant Center or through the commercetools API), or left
half-written by an interrupted write, does not verify. **It never verifies again**, even if its content is put
back exactly: its signature covers the document's id and version, and every hand edit changes the version.

Running instances keep the last valid version for now. Replace the document before the next deploy or restart,
and alert on `[STRIPE_CONFIG_INVALID]`. Every write that would build on it is refused with `DocumentUnverified`.

**To replace it, resend the full request with `"replaceUnverified": true`.** A replaced document starts empty,
never from its old content, so send everything it should hold: the whole set, every store of the assignment, or
every per-store and per-country setting.

- **Read the preview first.** For a replaced assignment, `changes.storesLosingRouting` lists the stores the
  connector uses now that your request leaves out; for replaced settings, `changes.rulesLost` lists the store and
  country rules it uses now that your request leaves out (`{"stores": […], "countries": […]}`). Postman prints both with ⚠️. Add them to the
  request before the apply if they should stay.
- **Check the account and mode you send.** A replacement is not always compared with the set's previous
  version, so send exactly the account and mode the set had.
- **Removing an account from `connectedAccounts` this way** leaves the payments and subscriptions already on it
  unmanaged by the connector until the account is listed again.
- **`replaceUnverified` never touches a document that verifies.** It cannot be used to remove a store from the
  assignment ([limits](limits.md#other-limits)).

## When a document was deleted

A set, the assignment (`routing`) or the per-store and per-country settings (`rules`) deleted in commercetools
while the connector is still using its previous version is protected the same way: a write that would build on it answers
409 `DocumentMissing`. Resend the **complete** document with `"replaceUnverified": true`.

- **For the settings:** an apply that would write `rules` answers `DocumentMissing`, and while the document is
  missing every apply writes it. Resend every store and country rule with `"replaceUnverified": true`; nothing of
  the deleted document is carried over. **Preview it first:** `changes.rulesLost` lists the store and country rules
  the connector uses now that your request would drop.
- **For the assignment:** likewise, every apply answers `DocumentMissing` until you resend every store, and the
  default-account option, with `"replaceUnverified": true`.
- **For a set:** loading it again creates a new webhook endpoint and leaves the old one in Stripe. Delete the
  old one in the Stripe Dashboard ([webhooks](webhooks.md#endpoints-left-behind)).

## Rotate the connector's commercetools API client

After the connector's API client (`CTP_CLIENT_ID`) is rotated, checkouts started before the rotation cannot be
confirmed. **Rotate it when no checkout is in flight**, for example outside selling hours, and give the new client
the same scopes, `manage_key_value_documents` included.

## Before disconnecting a connected account (platform sets only)

Disconnecting a connected account from the platform in Stripe does not stop its subscriptions: Stripe keeps
charging them, and the connector creates no order for them. **Cancel the account's subscriptions first, then
disconnect it.** Move its stores to another account before that, so that new carts do not use it.

## Undeploying

The pre-undeploy step does not touch Stripe. Every webhook endpoint the connector created for a set **stays
enabled**: delete each one in its account's Stripe Dashboard. The default account's endpoint is yours, created
by hand, and stays as before. The configuration documents in commercetools also stay.

## Uncommon situations

- **`409 ConfigurationConflict` with reason `account-in-several-sets`**, typically after two people put the same
  account in two sets at the same time. Unlike every other 409, **something was written**: the set document named
  in the answer's `key` was written and stays, and so does any set written before it in the same apply. The rules
  and the assignment of that request were not written. From then on, every store assigned to that account is refused, in both sets, until one set drops it.
  **Do not resend the request.** Instead:
  1. Find the two sets that claim the account in `GET /admin/configuration` (each set's `account` and
     `connectedAccounts`), and decide which one keeps it.
  2. Contact the team that operates the connector for you, or its support, with both set refs and the account.
     The admin endpoint cannot take an account out of a set, so the fix needs a change to the stored
     configuration that only they should make. Do not edit the configuration documents yourself.
  3. Once they confirm, check with Postman `06` that no store is refused.

  To avoid it, let only one person change sets at a time.
- **A Stripe endpoint left over** by a deleted set document or a set load retried after 24 hours:
  [webhooks](webhooks.md#endpoints-left-behind).
- **Never move a payment from one cart to another in commercetools.** Restrict write access to Payments to the
  connector's API client.
- **`[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER]`:** a commercetools customer points to a Stripe customer whose
  metadata `ct_customer_id` is absent or names someone else. Until it is fixed, the subscription management API
  shows none of that Stripe customer's subscriptions, nor those bought in that state. Fix it by case:
  - **The metadata is absent and that Stripe customer really is this customer's** (created by hand or in another
    system): set `metadata.ct_customer_id` on it to this customer's id. Changing the saved id instead does not fix
    it: those subscriptions stay out of the management API, and their next paid renewal is still held.
  - **It names someone else:** correct `stripeConnector_stripeCustomerId`, or the entry in
    `stripeConnector_stripeCustomerIdsByAccount`, by hand, to the Stripe customer whose metadata `ct_customer_id`
    is this customer.

## What to alert on

These tags are in the processor's application logs, which commercetools Connect keeps with the deployment (see
the deployment in Merchant Center, or the Connect API). To alert on them, forward those logs to your monitoring
tool; the connector does not do it, and how Connect forwards logs is commercetools' own setup.

| Log tag | Level | Why |
| --- | --- | --- |
| `[STRIPE_CONFIG_CHANGED]` | warn | Where money settles changed |
| `[STRIPE_CONFIG_INVALID]` | error | A document does not verify or the configuration cannot be read |
| `[STRIPE_STORE_REFUSED]`, `[STRIPE_CART_ACCOUNT_REFUSED]` | error | Shoppers cannot pay |
| `[STRIPE_RULES_UNAVAILABLE]` | error | No valid payment settings: new payments refused |
| `[STRIPE_WEBHOOK_SECRET_MISSING]` | error | A set's events are being refused |
| `[STRIPE_ACCOUNT_MISMATCH]` | error | An event or payment from the wrong account was dropped |
| `[STRIPE_PAYMENT_NOT_OF_THIS_CART]` | error | A confirmation named a payment that is not this connector's payment of the session's cart, and was refused. Expected for checkouts in progress right after rotating the connector's API client or changing its payment interface; otherwise investigate the caller |
| `[RECONCILE_WEBHOOK_ENDPOINTS]` | error | A set's endpoint failed at deploy |
