# Concepts

For anyone who needs to predict which Stripe account a payment goes to: the pieces, how they decide, and the
rules they must follow. [Back to the folder](README.md).

## The pieces

| Piece | What it is | Where it lives |
| --- | --- | --- |
| **Default account** | The account of `STRIPE_SECRET_KEY`. It stays the default with the switch on | Deployment configuration, as before |
| **Credential set** | One Stripe account the connector can charge on, with its keys, named by a `ref` (`set-a`, `connect-1`) | Custom Object `set-{ref}` |
| **Store → Stripe account assignment** (`routing`) | Which store pays into which set and account, plus the default-account option | Custom Object `routing` |
| **Per-store and per-country payment settings** (`rules`) | Capture method, flow type and the other settings that differ by store or country | Custom Object `rules` |
| **Admin endpoint** | `/admin/configuration`, the only way to write the documents above | The processor |

Every document lives in the Custom Objects container `stripe-connector`. **Each document is signed, and each
set's secrets are encrypted.** A document edited by hand no longer verifies and is not used: always write
through the admin endpoint ([security](security.md)).

## Two kinds of credential set

| Kind | API value | What it holds | Payments |
| --- | --- | --- | --- |
| **Standalone Stripe account** | `"mode": "standalone"` | One Stripe account of its own: its account id, secret key and publishable key | Made on that account |
| **Stripe Connect platform** | `"mode": "platform"` | The platform's account id and keys, and the list of **connected accounts** it charges for | **Direct charges**: made on the connected account, with the platform's key |

A set may also carry `capabilities.multiOperations` ([below](#multicapture-and-multirefund)).

## How a payment finds its account

```mermaid
flowchart TD
  A["A shopper starts paying for a cart"] --> C{"Cart already has a payment<br/>of this connector?"}
  C -->|"yes"| D{"Its recorded account<br/>still configured?"}
  D -->|"yes"| E["That payment's account"]
  D -->|"no"| R["Refused"]
  C -->|"no"| B{"Assignment in force?"}
  B -->|"no: never applied,<br/>or does not verify"| R
  B -->|"yes"| F{"Store has an<br/>assignment entry?"}
  F -->|"yes"| G{"Entry usable?<br/>set verifies, account allowed"}
  G -->|"yes"| H["The assigned set and account"]
  G -->|"no"| R
  F -->|"no"| I{"defaultAccountForUnmappedStores<br/>is true?"}
  I -->|"yes"| J["Default account"]
  I -->|"no"| R
```

1. **A cart that already has a payment of this connector keeps that payment's account.** Moving its store to
   another account later does not move it: a reassignment affects new carts only.
2. **Otherwise, the store's assignment entry decides.**
3. **A store with no entry is refused,** unless the default-account option (`defaultAccountForUnmappedStores`)
   is on; then it pays into the default account. That option is the only way for a store to use the default
   account with the switch on, so **a store, once assigned, can never return to the default account**: no
   entry may name it, and no entry can be removed.

**The option does not tell forgotten stores apart.** With it on, every store without an entry pays into the
default account, whether you meant it or forgot the store, and so does a store created later. The connector
never reads your list of stores: `GET /admin/configuration` shows the stores that have an entry, not the ones
that fall back. Postman `06` → *Read — stores not in the assignment* compares the two.

Whatever the account, creating a payment also needs valid per-store and per-country settings; without them it
is refused too ([below](#per-store-and-per-country-rules)).

Refused means the shopper cannot pay, and nothing is created in Stripe or commercetools. **A refused store is
never sent to the default account by mistake.**

Payments, refunds, captures and subscriptions created before stay on the account recorded on them. A payment
created before the switch was turned on records no account and stays on the default account.

## Configuration rules

- **One account belongs to one set.** Not twice as a set's own account, not listed by two platforms.
- **No set may use the default account,** neither as a standalone set's account nor in a platform's list
  (`account-is-default`): every event would arrive twice. A platform set whose own account is the default
  account is allowed.
- **A store cannot be assigned to a platform's own account** (`platform-own-account-not-routable`): the
  platform's endpoint only receives its connected accounts' events. The platform's own account can still sell
  as the default account.
- **A standalone set's store uses that set's own account** (`account-mismatch` otherwise).
- **Assigning a store to a connected account the platform set does not list yet adds it to the list,** after
  checking with Stripe that it is connected to that platform.
- **A set's account and kind cannot change on reload,** and a reload never takes an account out of a
  platform's list ([limits](limits.md)).

## Per-store and per-country rules

The per-store and per-country payment settings (`rules`). With the switch on, `STRIPE_PAYMENT_BEHAVIOR_RULES` is
ignored for every store, the default account's included; its rules move to the `rules` document. Store keys go
under `stores`, two-letter country codes under `countries`. The defaults stay in the deployment
(`STRIPE_CAPTURE_METHOD`, `STRIPE_PAYMENT_FLOW`…): the document holds only the exceptions.

The same example as [processor/examples/multi-account-configuration.json](../../processor/examples/multi-account-configuration.json):

```json
{
  "rules": {
    "stores": { "store-3": { "captureMethod": "manual" } },
    "countries": {
      "DE": { "captureMethod": "automatic", "euBankTransferCountry": "DE" },
      "MX": { "flowType": "deferred" }
    }
  }
}
```

| Field | Values |
| --- | --- |
| `captureMethod` | `automatic`, `automatic_async`, `manual` |
| `flowType` | `deferred`, `pi_first` |
| `setupFutureUsage` | `off_session`, `on_session`, or none (`""`, `none`, `null`, `undefined`) |
| `euBankTransferCountry` | `DE`, `FR`, `IE`, `NL` |

- **Lookup order: store, then country, then the deployment's defaults.** The first match wins. A field the
  match leaves out takes the deployment's default, **never the next match**. Example: with the rules above, a `DE` cart of `store-3` takes
  `captureMethod: manual` from its store rule and every other field from the deployment: the `DE` country rule
  never reaches that store's carts.
- **Rules are not per Stripe account.** A country rule applies to every cart of that country, in every store,
  on every account. To give one legal entity its own setting, for example manual capture for legal entity A
  only, write a store rule for **each** of that entity's stores:
  `{"rules": {"stores": {"store-3": {"captureMethod": "manual"}, "store-4": {"captureMethod": "manual"}}}}`.
- **The country is the cart's country**, falling back to the billing address for `captureMethod` and
  `setupFutureUsage` only; `flowType` and `euBankTransferCountry` never use the billing address. Where a
  shopper's choice of country must not change the payment terms, use store rules, not country rules.
- **An empty store rule `{}` shields that store from its country's rule:** the store matches first, its rule
  sets nothing, so every field takes the deployment's default. An empty country rule `{}` has no effect at all.
- **A rule cannot be removed.** An apply only adds or replaces rules. To neutralise a country rule, set it to
  `{}`; to make a store follow its country again is not possible once it has a rule; to clear one field, resend
  the rule without it.
- **A store rule applies to every cart of its store.** With the switch off, a store-key rule was reached only
  by a cart with no country. Review each one before carrying it over.
- **No valid `rules` document means no new payment.** The connector refuses rather than guess with the
  deployment's defaults.

| Rule field | On a subscription |
| --- | --- |
| `flowType` | Applies, through `/config-element` |
| `captureMethod` | No effect: Stripe creates the invoice's PaymentIntent |
| `setupFutureUsage` | Does not apply: subscriptions always save the method for renewals |
| `euBankTransferCountry` | Does not apply to an automatically charged subscription |

## Multicapture and multirefund

| Account | Turned on by |
| --- | --- |
| Default account | `STRIPE_ENABLE_MULTI_OPERATIONS=true`, as before |
| A credential set's accounts | `"capabilities": {"multiOperations": true}` in the set's load body (`false` when omitted; a reload without it keeps the stored value) |

With it on, the connector asks Stripe for multicapture (`request_multicapture: if_available`) on every card
payment of that account, and accepts partial captures. Refunds do not depend on it: every refund is recorded as its
own transaction on every account. It also needs multicapture
enabled in that Stripe account. A partial capture is only possible on a payment that was authorised and not yet
captured, that is one made with manual capture: `STRIPE_CAPTURE_METHOD=manual` for the whole deployment, or a
`captureMethod: "manual"` rule for the stores or countries concerned.

## What happens in each account

Everything a purchase creates in Stripe is created in the account the cart pays into:

| Object | Where |
| --- | --- |
| Stripe customer | One per account. A customer who buys from stores on two accounts has one Stripe customer in each |
| Saved payment methods | Used only in the account where they were saved |
| Subscription products and prices | Created in each account that sells them, the first time they are needed there |
| Coupons from commercetools discount codes | Created in the account of the cart that uses them |
| Subscriptions and their renewals | On the account of the purchase that created them, for good |
| Subscription price sync (`invoice.upcoming`) | Runs on the account the event comes from |

For a connected account, all of these are created on the connected account (direct charges), not on the
platform. The connector takes no application fee.
