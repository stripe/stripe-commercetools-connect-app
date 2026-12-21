# Multiple Stripe accounts

For everyone deciding on, setting up or running one connector deployment with several Stripe accounts: start here.

**Setting it up for the first time? Go to the [quick start](quick-start.md).** It walks you through every step
with the Postman collection, and tells you what you should see after each one.

## In one page

**What it solves.** A merchant with several legal entities, regions or brands, each with its own Stripe
account, can run **one** connector deployment for all of them. Each commercetools store pays into the Stripe
account you assign to it, and every refund, capture, subscription renewal and webhook stays on the account the
payment was made in.

**Who it is for.**

| Your situation | What to do |
| --- | --- |
| One Stripe account for every store | Nothing. Leave the feature off; nothing in this folder applies |
| Several legal entities, each with its own Stripe account | Switch it on; one **standalone** credential set per account |
| A Stripe Connect platform charging on behalf of its connected accounts | Switch it on; one **platform** credential set listing those accounts |
| Both | Both kinds of credential set in the same deployment |

**What changes, and what does not.**

- **Off by default, and off changes nothing.** The switch is `STRIPE_MULTI_ACCOUNT_ENABLED`. A single-account
  merchant sees no change: every store keeps paying into the account of `STRIPE_SECRET_KEY`, exactly as before.
- **On:** each store pays into the account it is assigned to. A store you do not assign is refused, unless you
  turn on the default-account option: then it pays into the default account, **silently**. A store you forgot
  to assign, or a new store, is not flagged; it simply pays into the default account. Check your list of stores
  (Postman `06`).
- **Assignment is one-way.** Once assigned to another account, a store can be moved between accounts but can
  never go back to the default account.
- **The keys of each extra account are stored in commercetools, encrypted.** Only the connector can read them,
  with a master key that you generate and keep. The default account stays configured as it is today.
- **Each extra account gets its own webhook endpoint, created by the connector.** You create only the default
  account's endpoint, by hand, as before.
- **Existing payments, refunds and subscriptions never move.** Assigning a store to another account affects
  new carts only.

**Main limits** ([all of them](limits.md)).

- Between switching on and the first configuration call, every new purchase is refused: switch on outside
  selling hours.
- A store cannot be removed from the assignment in this release, only moved to another account, and never back
  to the default account.
- Stripe Tax works only for stores on the default account.
- A credential set's Stripe account and kind cannot change once loaded.

```mermaid
flowchart LR
  subgraph CT["commercetools"]
    S1["store-1"]
    S2["store-2"]
    S3["store-3"]
    S4["store-4"]
    S5["store-5"]
  end
  subgraph CN["Connector: one deployment"]
    D["Default account<br/>STRIPE_SECRET_KEY"]
    C1["Credential set set-a<br/>mode standalone"]
    C2["Credential set connect-1<br/>mode platform"]
  end
  subgraph ST["Stripe"]
    A0["Default Stripe account"]
    A1["Standalone Stripe account<br/>legal entity A"]
    P["Stripe Connect platform"]
    M["Connected account 1"]
    K["Connected account 2"]
  end
  S3 --> C1
  S4 --> C1
  S1 --> C2
  S2 --> C2
  S5 -->|"not assigned,<br/>default allowed"| D
  D --> A0
  C1 --> A1
  C2 --> P
  P -->|"direct charges"| M
  P -->|"direct charges"| K
```

## Words used in this folder

| Term | Meaning | API name |
| --- | --- | --- |
| **Default account** | The Stripe account of `STRIPE_SECRET_KEY`, configured in the deployment as before | — |
| **Standalone Stripe account** | A Stripe account of its own with its own API keys, no Connect platform (also called a direct account) | `"mode": "standalone"` |
| **Stripe Connect platform** | A platform account and its **connected accounts**, charged with **direct charges**: each payment is made on the connected account | `"mode": "platform"` |
| **Credential set** | One standalone account, or one platform with its connected accounts, with its keys. Named by a `ref` you choose | the document `set-{ref}` |
| **Store → Stripe account assignment** | Which store pays into which set and account, plus the default-account option | the document `routing` |
| **Per-store and per-country payment settings** | Capture method, flow type and the other payment settings that differ by store or by country | the document `rules` |
| **Admin endpoint** | `/admin/configuration`: the only way to write the three documents above | — |
| **Default-account option** | Whether a store with no assignment entry pays into the default account (`true`) or is refused (`false`) | `defaultAccountForUnmappedStores` |
| **Custom Objects container** | The commercetools key-value store where the three kinds of document live, all under one container name | `stripe-connector` |
| **Post-deploy** | The step commercetools Connect runs after every deploy: it creates the connector's custom types and creates or updates the webhook endpoints. A failure there shows only as a warning in the deployment's build details | — |
| **Service URL** | The processor's public URL, which Connect gives a deployment once it is running. A set loaded before it exists gets its webhook endpoint at the next deploy | `CONNECT_SERVICE_URL`; `pending-deploy` |
| **Verifies** | A stored document's signature checks out. A document changed outside the admin endpoint no longer verifies, and the connector ignores it | `verified` |
| **In force** | What the connector uses right now. When a document stops verifying or is deleted, running instances keep using its **last valid version** (the last one that verified) until they restart | `inForce` |
| **Preview / Apply** | A request with `"preview": true` checks everything and writes nothing; the same request without it writes | `preview` |

## What is in this folder

| Read | When you want to know |
| --- | --- |
| [quick-start.md](quick-start.md) | **The first setup, step by step, with Postman** |
| [concepts.md](concepts.md) | How the connector decides which account a payment goes to |
| [setup.md](setup.md) | Every setting, the checks before switching on, the same steps with `curl`, the admin endpoint |
| [security.md](security.md) | Where each secret lives; the master key: generate, keep, rotate, recover; who can change where money goes |
| [webhooks.md](webhooks.md) | Which webhook endpoint you create, which the connector creates, and what each deploy does to them |
| [operations.md](operations.md) | Day to day: add a store or an account, move a store, rotate keys, after every deploy, undeploy |
| [limits.md](limits.md) | What is not supported, and what to avoid |
| [troubleshooting.md](troubleshooting.md) | Every refusal, error answer and log tag: what it means and what to do |
| [faq.md](faq.md) | Short answers to the questions people ask first |
| [postman/](postman/README.md) | The Postman collection and its environment template: how to import, fill and use them |
| [Example configuration](../../processor/examples/multi-account-configuration.json) | A preview-only apply body, for the `curl` route of [setup](setup.md#step-by-step) |

**Never commit a filled Postman environment.** It holds Stripe secret keys.
