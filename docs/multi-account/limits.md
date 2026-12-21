# Limits

For anyone planning a rollout: what this release does not support, and what to avoid. [Back to the folder](README.md).

## Changes that are not supported

Each of these would leave existing payments, refunds or subscriptions on an account the connector no longer
manages:

| Change | Why it matters |
| --- | --- |
| Replacing `STRIPE_SECRET_KEY` with a key of a **different** Stripe account | The default account's existing objects stay on the old account |
| Turning the switch off while objects live on non-default accounts | Those objects lose their account |
| Removing a credential set, or pointing it at a different Stripe account, while objects live on it | The same |
| Removing a connected account from a platform set while objects live on it | The same |
| Moving an account from a standalone set to a platform set | A set's kind (`mode`) cannot change |

**In the first three, when subscriptions live on the account, Stripe keeps charging the buyer and no order is
created in commercetools.** In the fourth, that account's events are answered 200 and discarded, and only a log
line records it.

**Disconnecting a connected account from its platform in Stripe** has the same effect on its subscriptions:
they keep charging, and the connector creates no order for them. Cancel them before disconnecting
([operations](operations.md#before-disconnecting-a-connected-account-platform-sets-only)).

## Other limits

- **A store cannot be removed from the assignment in this release, and can never go back to the default
  account.** An apply only adds or changes entries, `replaceUnverified` does not prune a document that verifies,
  and no set may name the default account. Assign carefully: before every apply, compare the preview's stores
  with your list; to move a store, assign it to another set and account.
- **A forgotten store is not flagged.** With `defaultAccountForUnmappedStores: true`, every store without an
  entry, a new one included, pays into the default account silently. `GET /admin/configuration` does not list
  them; Postman `06` → *Read — stores not in the assignment* does
  ([operations](operations.md#finding-stores-that-fall-back-to-the-default-account)).
- **Moving a store moves nothing already made.** Payments, refunds, disputes, subscriptions and their renewals,
  Stripe customers and saved payment methods stay on the old account ([operations](operations.md#moving-a-store)).
- **A rule cannot be removed either.** One field is cleared by resending the rule without it; a country rule is
  neutralised by sending it as `{}`; a store rule, once written, always shields that store from its country's
  rule ([concepts](concepts.md#per-store-and-per-country-rules)).
- **Rules are not per Stripe account.** A country rule applies in every store of that country, on every account.
- **A reload never takes a connected account out of a platform's list,** and a set's account and kind never
  change on reload.
- **Every new purchase is refused right after switching on,** until the first apply writes the assignment and
  the payment settings. Keep every store on the default account first
  ([quick start](quick-start.md#3-keep-every-store-on-the-default-account-do-this-right-away)).
- **Stripe Tax works only for stores on the default account.** A taxed cart of another account is refused
  before any Stripe call (`[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]`). Before assigning a store to another
  account, check whether it uses Stripe Tax.
- **Never move a payment from one cart to another in commercetools.** Restrict write access to Payments to the
  connector's API client.
- **Rotating the connector's API client (`CTP_CLIENT_ID`)** while checkouts are in progress: those checkouts
  cannot be confirmed
  ([operations](operations.md#rotate-the-connectors-commercetools-api-client)).
- **One apply is at most 1 MiB of JSON** (answered 413 beyond). The connector sets no limit on the number of stores
  per apply: split a long list over several applies. Every store is kept in the one `routing`
  document, so commercetools' size limit for one Custom Object applies to the total; that limit is not
  established here.
- **Keep the `stripe-connector` container for the connector's own documents;** it supports up to 500 of them
  (sets, assignment and settings together).
- **List only connected accounts whose owners you trust to operate their own Stripe data:** renewals rely on data
  held in that account.
- **Cancel, update and patch of a subscription on a non-default account answer a generic message;** the details
  are in the log.
- **Stripe Search on a connected account** is a behaviour the connector relies on that Stripe does not document
  for this case: [setup](setup.md#before-switching-on) check 3 confirms it.
- **The connector never deletes a webhook endpoint in Stripe,** not even at undeploy
  ([webhooks](webhooks.md#endpoints-left-behind)).
