# FAQ

For anyone with a quick question: short answers, each with a link to the full one. [Back to the folder](README.md).

## Before you start

**We have one Stripe account. Does any of this affect us?**
No. The feature is off by default, and off changes nothing. [More](README.md#in-one-page)

**What is the difference between a standalone account and a Connect platform?**
A standalone Stripe account has its own keys and takes its own payments. A Stripe
Connect platform charges on behalf of its connected accounts with direct charges: the payment is made on the
connected account, with the platform's key. [More](concepts.md#two-kinds-of-credential-set)

**Where do I start?**
At the [quick start](quick-start.md): a checklist, then eight steps, each with its Postman folder.

**Is there a tool, or only `curl`?**
A Postman collection, one folder per task, with previews and readable results:
[postman/](postman/README.md). The `curl` version is in [setup](setup.md#step-by-step).

## The master key

**Is `STRIPE_CREDENTIALS_MASTER_KEY` an encrypted value?**
No. It is the key the connector encrypts with: 32 random bytes you generate once. You never encrypt anything
yourself. [More](security.md#the-master-key)

**Why base64?**
32 random bytes include characters that cannot be typed into a text field. Base64 writes them as 44 ordinary
characters, which is what the generation commands produce (straight into your clipboard, never on screen). It is not a password, so a phrase you choose is
not accepted.

**What if I enter a wrong value?**
The form accepts anything, because `connect.yaml` cannot check a format. The connector checks it when it starts,
so post-deploy fails, and the log says which entry is wrong without showing it.

**Do I need to keep it?**
Yes, in your secrets manager. commercetools never shows it again, and you need it to reinstall or rotate.

**I lost it. Can I rotate it?**
No: rotating needs the current key. Set a new one and load the configuration again. Your Stripe keys are not
lost; they are still in each Stripe Dashboard. [How](security.md#if-the-key-is-lost)

## Where things live

**Why are the Stripe keys in Custom Objects and not in the deployment configuration?**
A secured value holds about 200 characters, so several accounts do not fit, and every change would need a
redeploy. In Custom Objects each key is encrypted, and rotates on its own without a redeploy.
[More](security.md#where-each-secret-lives)

**Why not a secrets manager (Google, AWS, Azure)?**
It would separate custody, but add a service to the path of every payment, and still need a credential stored
where the master key is today. If your policy requires one, it can be added as an option.
[More](security.md#why-not-an-external-secrets-manager)

**Do settings like `captureMethod` live in Custom Objects too?**
Only the exceptions. The defaults stay in the deployment configuration (`STRIPE_CAPTURE_METHOD`…); per-store and
per-country exceptions go in the `rules` document. [More](concepts.md#per-store-and-per-country-rules)

**Can I edit the Custom Objects by hand?**
No. Every document is signed, so a hand edit does not verify, is not used, and never verifies again, even if
you put the old content back. Write through the admin endpoint or the Postman collection.
[More](operations.md#when-a-document-does-not-verify)

## Setup

**Why do I create one webhook by hand, and the connector creates the others?**
Stripe shows a webhook's signing secret only when it is created. The default account's secret must be in the
deployment configuration, which the connector cannot write; each other account's secret goes to a Custom Object,
which it can. [More](webhooks.md#why-the-default-endpoint-is-created-by-hand)

**Why two API clients?**
The connector's client runs payments. The admin client decides where money goes. Keeping them apart means the
connector, and anything that obtains its client, cannot move a store to another account.

**Does switching on interrupt sales?**
Yes, briefly: from the deploy until the first apply, every new purchase is refused. Send the first apply right
after the deploy, outside selling hours. [More](quick-start.md#3-keep-every-store-on-the-default-account-do-this-right-away)

**The deployment says Deployed. Is it fine?**
Not necessarily. A failed post-deploy step shows only as a yellow warning in the deployment's build details.
Check them after every deploy. [More](operations.md#after-every-deploy)

## Day to day

**If I move a store to another account, do its existing payments move?**
No. Existing payments, refunds and subscriptions stay on their account; a cart that already has a payment keeps
its account. Only new carts use the new one. [More](concepts.md#how-a-payment-finds-its-account)

**Can I take a store out of the assignment, or send it back to the default account?**
Neither, in this release. You can move it to another account only. [More](limits.md#other-limits)

**What happens to a store I do not assign?**
Its purchases are refused, unless you turn on `defaultAccountForUnmappedStores`; then it pays into the default
account, without any warning. Postman `06` lists such stores.
[More](operations.md#finding-stores-that-fall-back-to-the-default-account)

**Are subscriptions, products, prices and coupons created in each account?**
Yes. Everything a purchase creates in Stripe is created in the account the cart pays into, the first time it is
needed there; renewals stay on the subscription's account, and price sync runs on the account the event comes
from. [More](concepts.md#what-happens-in-each-account)

**Which connected accounts work?**
Ones that can take card payments themselves (the `card_payments` capability), since payments are direct
charges. The connector checks only that the platform can read the account, and takes no application fee.
[More](setup.md#connect-platforms)

**Who bears disputes on a connected account?**
With direct charges, refunds and chargebacks reduce the connected account's balance (Stripe's documentation).
Whether the platform covers a negative balance depends on the platform's Connect configuration.

**How many stores can one apply carry?**
The connector sets no count limit; a request is at most 1 MiB. Split a long list over several applies.
[More](setup.md#the-admin-endpoint)

**Are saved cards shared across accounts?**
No. A saved card is used only in the account where it was saved.

**We undeployed. Is anything left in Stripe?**
Yes: the webhook endpoints the connector created stay enabled. Delete them in each account's Dashboard.
[More](operations.md#undeploying)
