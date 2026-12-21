# Webhooks

For whoever owns the Stripe Dashboards and the deploys: which webhook endpoint you create, which the connector
creates, what each deploy and undeploy does to them, and how deliveries are answered. [Back to the folder](README.md).

## The webhook path of each account

```mermaid
flowchart LR
  subgraph ST["Stripe"]
    A0["Default account"]
    A1["Standalone account<br/>set set-a"]
    P["Connect platform<br/>set connect-1"]
    M["Connected account 1"]
    K["Connected account 2"]
  end
  subgraph CN["Connector"]
    W0["/stripe/webhooks<br/>secret: STRIPE_WEBHOOK_SIGNING_SECRET"]
    W1["/stripe/webhooks/set-a<br/>secret: stored in the set's document"]
    W2["/stripe/webhooks/connect-1<br/>secret: stored in the set's document"]
  end
  A0 -->|"endpoint you created"| W0
  A1 -->|"endpoint the connector created"| W1
  M -.->|"events through the platform"| P
  K -.->|"events through the platform"| P
  P -->|"Connect endpoint the connector created"| W2
```

Each endpoint is verified with its own signing secret, and an event is then accepted only from the accounts that
endpoint serves: the set's own account for a standalone set, the listed connected accounts for a platform set.

## Who creates each endpoint

| Account | Who creates its endpoint | What the connector does with it |
| --- | --- | --- |
| **Default account** | **You, by hand, before the first deploy.** Any URL and any events: the deploy replaces them | Post-deploy finds it by `STRIPE_WEBHOOK_ID` and points it at `/stripe/webhooks` with the connector's events |
| **Each credential set** | **The connector**, when you load the set | Creates `/stripe/webhooks/{ref}` in that account, stores its signing secret encrypted, and reconciles it on every deploy. A platform set's endpoint is a Connect endpoint: it receives its connected accounts' events, not the platform's own |

## Why the default endpoint is created by hand

Stripe returns an endpoint's signing secret only once, when the endpoint is created. The default account's
secret belongs in `STRIPE_WEBHOOK_SIGNING_SECRET`, a secured configuration value the connector cannot write. So
the endpoint must exist, and its secret be in the configuration, before the deploy. A set's secret goes to its
own Custom Object, which the connector does write; that is what lets the connector create a set's endpoint
itself.

## The default endpoint

- **Brought up to date on every deploy.** It is updated when its URL differs from the deployment's or it lacks
  any event the connector subscribes to; the events you added yourself are kept. A disabled endpoint fails
  the deploy and is left as it is, never re-enabled: re-enable it in the Stripe Dashboard, or point
  `STRIPE_WEBHOOK_ID` at the endpoint in use, then deploy again.
- **A failed update fails post-deploy.** Check the post-deploy log for `[ENSURE_WEBHOOK_ENDPOINT]`.
- **With `STRIPE_WEBHOOK_ID` empty,** the deploy continues with a message naming `refund.created`,
  `refund.updated` and `refund.failed`, and the connector does not touch your endpoint: subscribe it yourself to
  every event in the main README (*Webhooks*), or refunds and subscription renewals never reach commercetools.

## A set's endpoint at each deploy

Every deploy reconciles every set's endpoint: the deployment's URL, the connector's events. Every set is tried;
**if any fails, the post-deploy step fails and names each failed set and a reason code**, never a secret or a
Stripe message. **commercetools Connect still marks the deployment Deployed:** the failure shows only as a
yellow warning in Merchant Center → the deployment's build details. Check it after every deploy
([operations](operations.md#after-every-deploy)).

| Reason code | What it means | What to do |
| --- | --- | --- |
| `endpoint-disabled` | Stripe (after failed deliveries) or a person disabled it | Fix the cause, re-enable it in the Stripe Dashboard, deploy again. The connector never re-enables it |
| `endpoint-metadata-mismatch` | The stored endpoint was not created for this set | It is not touched. Check which endpoint the set's `webhookEndpointId` names |
| `service-url-missing` | The deployment has no service URL yet | Deploy again once it has one |
| `secret-key-rejected`, `secret-key-cannot-write-webhook-endpoints`, `stripe-request-refused` | Stripe refused the set's key | Check the key and its permissions; rotate it |
| `secretKey-…`, `unverified-…`, `invalid-…` | The set's document does not decrypt or does not verify | Reload the set ([operations](operations.md#when-a-document-does-not-verify)) |
| `write-failed`, `ConfigurationConflict` | The endpoint was created but its id could not be stored | Deploy again within 24 hours: Stripe returns the same endpoint and secret |

**Not a failure:**

- **An endpoint gone from Stripe is created again.** This is how to recover an endpoint deleted by mistake:
  redeploy.
- **An endpoint whose API version differs from `STRIPE_API_VERSION`** is reported at warn and kept, because
  Stripe cannot change it in place. To move it to the configured version, delete it in the Stripe Dashboard and
  deploy, in a quiet window: Stripe sends that set nothing while it has no endpoint.

## Endpoints left behind

The connector never deletes an endpoint in Stripe. Delete these yourself, in that account's Stripe Dashboard
(Developers → Webhooks):

| When | What stays | What to do |
| --- | --- | --- |
| You deleted a set's document and loaded the set again | The old endpoint: the load created a new one (but see 24 hours, below) | Delete the endpoint whose id is not the set's `webhookEndpointId` (`GET /admin/configuration`) |
| A set load created its endpoint, failed to store it, and was retried more than 24 hours later | The first endpoint | The same |
| You undeployed the connector | Every endpoint the connector created, **still enabled** | Delete each set's endpoint in its account. The default account's endpoint is yours, created by hand, as before |

**24 hours.** When a load has to create a set's endpoint, a load of the same set within 24 hours with the same
parameters gets the same endpoint back from Stripe (an idempotent request), not a new one. If you deleted that
endpoint in Stripe in between, the set now names an endpoint that no longer exists: redeploy, and post-deploy
creates a new one.

## How deliveries are answered

| Delivery | Answer | Log tag |
| --- | --- | --- |
| To an unknown `ref`, to a set with no usable signing secret, or with a signature that does not match | Refused; Stripe retries it | `[STRIPE_WEBHOOK_UNKNOWN_SET]`; `[STRIPE_WEBHOOK_SECRET_MISSING]`, then `[STRIPE_WEBHOOK_SECRET_RECOVERED]` once fixed; or the signature error |
| Verified, but from an account that endpoint does not serve | 200, discarded | `[STRIPE_ACCOUNT_IGNORED]` |
| Verified, about a payment recorded on another account | 200, nothing written | `[STRIPE_ACCOUNT_MISMATCH]` |
| Verified, from an account of that set | Processed on that account | the handler's own lines |
