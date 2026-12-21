# Quick start

For the person configuring multiple Stripe accounts for the first time: what to prepare, what to do in which
order, and what you should see after each step. [Back to the folder](README.md).

Every configuration call runs from the [Postman collection](postman/README.md).
Each step below names the folder that runs it. The same calls with `curl` are in [setup](setup.md#step-by-step).

## The whole setup at a glance

```mermaid
flowchart TD
  P["Pre-flight checklist"] --> S1["1. Generate the master key"]
  S1 --> S2["2. Deploy with the switch on"]
  S2 --> S3["3. Keep every store on the default account<br/>Postman 01, as soon as 00 answers"]
  S3 --> Q{"Kinds of Stripe account?"}
  Q -->|"standalone"| S4["4. Add each standalone account<br/>Postman 02"]
  Q -->|"Connect platform"| S5["5. Add each platform and its connected accounts<br/>Postman 03"]
  S4 --> S6["6. Assign stores to Stripe accounts<br/>Postman 04"]
  S5 --> S6
  S6 --> S7["7. Per-store and per-country settings, if any<br/>Postman 05"]
  S7 --> S8["8. Check everything is in force, then one test payment per account<br/>Postman 06"]
```

**From the moment the new version starts until the apply of step 3 is accepted, every new purchase in every
store is refused.** In every time zone you sell in, choose a quiet window, and have step 3 ready before you
deploy.

## Pre-flight checklist

Have every line ready before you start.

**Your plan**

- [ ] **The complete list of your commercetools store keys.** Postman `06` → *Read — stores not in the
      assignment* lists them for you once the switch is on; before that, query the commercetools API
      (`GET /{projectKey}/stores`).
- [ ] For each store, the Stripe account it pays into. **Stores that should keep paying into the default
      account are never assigned**: once a store is assigned to another account, it can never go back to the
      default account ([limits](limits.md#other-limits)).
- [ ] A short name (`ref`) for each credential set: lowercase letters, digits and hyphens, at most 50 characters,
      for example `set-a` or `connect-1`. Refs appear in public webhook URLs: choose ones that do not reveal
      internal entity or region names.
- [ ] Stores that use **Stripe Tax** stay on the default account ([limits](limits.md#other-limits)).
- [ ] If you use `STRIPE_PAYMENT_BEHAVIOR_RULES` today, its rules rewritten for the per-store and per-country
      payment settings ([concepts](concepts.md#per-store-and-per-country-rules)). With the switch on, that variable
      is ignored.

**Stripe**

- [ ] For each **standalone Stripe account**: its account id (`acct_…`), a secret key (`sk_…` or a restricted
      `rk_…`) and its publishable key (`pk_…`). Test keys with test keys, live keys with live keys. **Keep each
      secret key in your secrets manager:** Stripe shows a live secret key only once, and you need it again to
      recover from a lost master key.
- [ ] For each **Stripe Connect platform**: the platform's account id, its secret and publishable keys, and the
      account ids of the connected accounts you will charge. Each connected account must be able to take card
      payments itself (direct charges; [setup](setup.md#connect-platforms)).
- [ ] A restricted key holds the root README's list (*Prerequisite*, item 3) **plus** read access to its own
      account and, for a platform, read access to connected accounts ([setup](setup.md#before-switching-on)).
- [ ] The payment method domains of your storefront registered in **every** Stripe account a store pays into,
      standalone and connected alike, or Apple Pay and Google Pay will not show ([setup](setup.md#payment-method-domains)).
- [ ] None of these accounts is the default account (the account of `STRIPE_SECRET_KEY`). A platform whose own
      account is the default account is allowed.
- [ ] The default account's webhook endpoint exists, as it does today ([webhooks](webhooks.md)).

**commercetools**

- [ ] **A new API client for the connector** with its current scopes plus `manage_key_value_documents`.
      commercetools cannot add a scope to an existing client, so this is a rotation of the connector's client:
      payments started with the old client cannot be confirmed afterwards. Put it in the same deploy as the
      switch, in the same quiet window ([operations](operations.md#rotate-the-connectors-commercetools-api-client)).
      The connector reads no scope setting (there is no `CTP_SCOPE`): the client's own scopes are what counts.
- [ ] A **second** API client, for the configuration calls, with `manage_project:{projectKey}`. Never the
      connector's own client, never shared with a storefront.
- [ ] Every `CTP_*_URL` of the deployment matches your project's region. Their defaults point to `europe-west1`.

**Tools and timing**

- [ ] Postman, with the [collection](postman/multi-account-admin.postman_collection.json) and the
      [environment template](postman/multi-account-admin.template.postman_environment.json) imported, the
      environment selected and filled ([how](postman/README.md)).
- [ ] The five checks of [setup](setup.md#the-five-checks) run once on a test deployment.
- [ ] A window that is quiet in every time zone you sell in, for steps 2 and 3.

## Steps

### 1. Generate the master key

**Do:** generate it straight into your clipboard, never on screen. On macOS:
`printf 'v1:%s' "$(openssl rand -base64 32)" | pbcopy`; Linux and Windows commands are in
[security](security.md#the-master-key). Paste it into your secrets manager (commercetools never shows it again),
keep it ready for step 2, then clear the clipboard, including any clipboard history or synced clipboard
([security](security.md#the-master-key)). Never put it in a ticket, a chat, an email or an exported
Postman environment.
**Postman:** none.
**When this step is done you should see** a 47-character value (`v1:` and 44 characters) saved in your secrets
manager, and nothing printed in your terminal.
**If it goes wrong:** [security, the master key](security.md#the-master-key).

### 2. Deploy with the switch on

**Do:** in the deployment's configuration, set `STRIPE_MULTI_ACCOUNT_ENABLED=true`,
`STRIPE_CREDENTIALS_MASTER_KEY` (step 1), and `CTP_CLIENT_ID` and `CTP_CLIENT_SECRET` of the connector's new API
client. **Redeploying an existing deployment: resend the complete configuration**, every key including the
secured ones, or the deployment may not pick up the new keys ([setup](setup.md#before-switching-on)).
**Postman:** keep folder `01` open and ready. As the deployment finishes, send `00 · See the current
configuration` until it answers.
**When this step is done you should see:**

- in Postman `00`, a 200 with no documents and `inForce.refuseAll` set to `"no valid routing document"`. That is
  expected: **send step 3 now**;
- the deployment marked Deployed **and no yellow warning** in Merchant Center → the deployment's build details.
  A failed post-deploy step shows only there ([operations](operations.md#after-every-deploy)).

**If it goes wrong:** a 404 from `00` means the switch is not on in this deployment: the new keys were not picked
up, so resend the complete configuration. A 401 or 403 means the token is not for this project
([troubleshooting](troubleshooting.md#symptoms)).

### 3. Keep every store on the default account (do this right away)

**Do:** if you had `STRIPE_PAYMENT_BEHAVIOR_RULES`, put its rules in the body's `"rules"`; otherwise leave `{}`.
Send the preview, read it, then send the apply.
**Postman:** `01 · Keep every store on the default account (do this first)`.
**When this step is done you should see** the apply answer `preview: false` and `written` listing `rules` and
`routing`; and `00` shows `inForce.refuseAll: null` and `inForce.defaultAccountForUnmappedStores: true`. Shoppers
can pay again, every store on the default account.
**If it goes wrong:** [troubleshooting, admin endpoint answers](troubleshooting.md#admin-endpoint-answers).

### 4. Add each standalone Stripe account

**Do:** fill the `standalone…` variables of the environment and send the preview, then the apply. Repeat for each
standalone account, changing the variables each time. Set `capabilities.multiOperations` to `true` only if that
account uses multicapture ([concepts](concepts.md#multicapture-and-multirefund)).
**Postman:** `02 · Add a standalone Stripe account`.
**When this step is done you should see** `webhookEndpoint.status: "created"` with an id `we_…`, and in that
account's Stripe Dashboard (Developers → Webhooks) an endpoint at `…/stripe/webhooks/{ref}`. Nothing pays into
the account yet: no store is assigned to it.
**If it goes wrong:** each refusal names a field and a reason
([troubleshooting](troubleshooting.md#admin-endpoint-answers)). `pending-deploy` instead of `created` means the
deployment had no service URL yet: deploy again and the connector creates the endpoint. The load checks only some
key permissions: a key missing another one fails at the first payment, so do step 8's test payment.

### 5. Add each Stripe Connect platform and its connected accounts

**Do:** fill the `connectPlatform…` and `connectedAccountId…` variables and send the preview, then the apply.
List every connected account you will assign a store to.
**Postman:** `03 · Add a Stripe Connect platform and its connected accounts`.
**When this step is done you should see** `webhookEndpoint.status: "created"` and, in the platform's Stripe
Dashboard, one Connect endpoint at `…/stripe/webhooks/{ref}`: it also receives the connected accounts' events.
**If it goes wrong:** `connected-account-not-accessible` means the account is not connected to this platform, or
the key cannot read connected accounts ([troubleshooting](troubleshooting.md#admin-endpoint-answers)).

### 6. Assign stores to Stripe accounts

> **Assign carefully: a store cannot be removed from the assignment in this release, and can never go back to
> the default account.** You can move it to another account later, not take it out
> ([limits](limits.md#other-limits)). Keep `defaultAccountForUnmappedStores: true` while any store should still
> pay into the default account.

**Do:**

1. In the body's `stores`, write one line per store key, with the set's ref and the Stripe account id **written
   out**: the environment variables hold only the last set you loaded. List every store; there are no prefixes
   or wildcards. A store key is 2 to 256 letters, digits, `-` or `_`, exactly as in commercetools.
2. For a standalone set, the account is the set's own account; for a platform set, one of its connected accounts.
3. Send the preview. **Compare its `Stores added` with your list from the checklist**, line by line, and read any
   ⚠️ about a store key that does not exist in commercetools.
4. Send the apply.

**Postman:** `04 · Assign stores to Stripe accounts`.
**When this step is done you should see** in the apply's `changes.routing` each store under `added` (or
`changed`), and in `00` no store under `inForce.refusedStores`.
**If it goes wrong:** `platform-own-account-not-routable`, `account-mismatch`, `set-unavailable` and the other
reasons are in [troubleshooting](troubleshooting.md#admin-endpoint-answers).

### 7. Per-store and per-country payment settings, if you need them

**Do:** set the exceptions. A country rule applies in every store selling to that country, whatever its Stripe
account; to give one legal entity its own capture method, write a store rule for each of its stores. A store's
rule wins over its country's ([concepts](concepts.md#per-store-and-per-country-rules)).
**An applied rule cannot be removed:** delete from the body every rule you did not write before sending.
**Postman:** `05 · Per-store and per-country payment settings (capture method…)`.
**When this step is done you should see** each store and country you sent under `changes.rules` as `added` or
`changed`, and `written` listing `rules`.
**If it goes wrong:** an unknown field or a value out of range is refused with its path
([troubleshooting](troubleshooting.md#admin-endpoint-answers)).

### 8. Check that everything is in force

**Do:** send both requests of `06`, then place one test payment in one store of each Stripe account.
**Postman:** `06 · Check that everything is in force`.
**When this step is done you should see** every test pass: every document `verified: true`,
`inForce.refuseAll: null`, no refused store, a webhook endpoint for every set, and **every store that is not
assigned is one you meant to keep on the default account**. Each test payment shows in its own Stripe account,
and its order in commercetools.
**If it goes wrong:** [troubleshooting](troubleshooting.md), starting from the failed test's message.

## Afterwards

Adding a store or an account, moving a store and rotating keys: [operations](operations.md). Rotating a set's
Stripe secret key or webhook signing secret: Postman `07`. After **every** deploy, check the build details for a
warning ([operations](operations.md#after-every-deploy)). **A new commercetools store added later is not
assigned:** with the default-account option on, it pays into the default account until you assign it.
