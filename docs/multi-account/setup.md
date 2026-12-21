# Setup

For the person deploying and configuring the feature: every setting, what to prepare and check before switching
on, the setup with `curl`, and the admin endpoint's routes. The guided version with Postman is the
[quick start](quick-start.md). [Back to the folder](README.md).

## Settings

You set these in **the deployment's configuration** (in Merchant Center, or through the commercetools Connect
API), like every other key of the connector. `connect.yaml` only declares them; you never edit it.

| Key | Kind | What it does |
| --- | --- | --- |
| `STRIPE_MULTI_ACCOUNT_ENABLED` | standard | `false` (default) keeps one Stripe account, exactly as before. `true` charges each store in the account it is assigned to. Any other value stops the connector (below) |
| `STRIPE_CREDENTIALS_MASTER_KEY` | secured | Required with the switch on. Encrypts every set's secrets and signs every configuration document. Format `v1:<base64 of 32 random bytes>` ([security](security.md#the-master-key)) |
| `CT_CUSTOM_TYPE_STRIPE_TRANSACTION_KEY` | standard | Optional, default `payment-connector-stripe-transaction`. The custom type that records the Stripe account of a payment. Created at deploy, only with the switch on |
| `CTP_CLIENT_ID`, `CTP_CLIENT_SECRET` | secured | The connector's API client, which now also needs `manage_key_value_documents` ([below](#the-connectors-api-client)) |

- **A wrong switch value, or a missing or malformed master key with the switch on,** fails post-deploy, startup
  and undeploy until it is fixed. The log names what is wrong, never a secret's value. Look for it in
  Merchant Center → the deployment's build details ([operations](operations.md#after-every-deploy)).
- **Every `CTP_*_URL` must match your project's region.** Their defaults point to `europe-west1`.
- **`STRIPE_PAYMENT_BEHAVIOR_RULES` is ignored with the switch on**; its rules move to the per-store and
  per-country payment settings ([concepts](concepts.md#per-store-and-per-country-rules)).

## Before switching on

- **Already installed? Resend the complete configuration when you redeploy.** This version adds keys to
  `connect.yaml`. commercetools confirmed (2026-11-30) that an existing deployment picks up new keys when the
  redeploy carries the **complete** configuration: every key, secured ones included. To tell it worked, send
  Postman `00` once the deployment runs: a 404 means the switch did not reach the deployment; a 200 means it did.
- **Use a dedicated API client for the connector; never share it with a storefront or any other application.**
- **Prepare an API client with `manage_project:{projectKey}`** for the admin calls before deploying.
- **Plan the refusal window.** From the moment the new version starts until the first apply (step 5 below,
  Postman `01`) is accepted, every new purchase in every store is refused. Choose a time that is quiet in every
  time zone you sell in, have the apply ready, and send it as soon as Postman `00` answers.
- **Run [the five checks](#the-five-checks) on a test deployment first.**

### The connector's API client

commercetools cannot change a client's scopes after it is created, so adding `manage_key_value_documents`
means **creating a new API client** with the current scopes plus that one, and deploying with its
`CTP_CLIENT_ID` and `CTP_CLIENT_SECRET`. That is a rotation of the connector's client: a payment started with the
old client can no longer be confirmed ([operations](operations.md#rotate-the-connectors-commercetools-api-client)).
Do it in the same deploy as the switch, in the same quiet window. The connector requests no particular scope
(there is no `CTP_SCOPE` setting): what the client holds is what it gets. With the switch on, the status check
(`GET /operations/status`) also requires `manage_key_value_documents`.

### Stripe keys

A restricted secret key, for any credential set, needs the root README's list (*Prerequisite*, item 3) **plus**:

- read access to its own account;
- for a platform set, read access to connected accounts.

**A set load checks only three things:** that the key reads its own account, that it can write webhook
endpoints, and, for a platform, that it reads each listed connected account. A key missing another permission
is accepted and fails at the first payment, refund or subscription that needs it: place a test payment per
account (Postman `06`). **Keep each set's secret key in your secrets manager:** Stripe shows a live secret key
only once, and you need it again to recover from a lost master key; otherwise, roll a new one in Stripe.

### Connect platforms

The connector charges a connected account with **direct charges**: the payment, its refunds and its disputes are
on the connected account. It checks only that the platform's key can read each listed account; it does not
check the account's capabilities. Stripe's documentation states that, for direct charges:

- the connected account must have the `card_payments` capability;
- refunds and chargebacks reduce the connected account's balance;
- direct charges are not recommended for legacy (v1) Express and Custom accounts.

The connector takes no application fee. Who bears Stripe's fees, and whether the platform covers a connected
account's negative balance, depends on the platform's own Connect configuration, not on the connector.

### Payment method domains

Apple Pay and Google Pay show only on a domain registered in the Stripe account that takes the payment.
Register your storefront's domains in **every** account a store pays into:

- **the default account and each standalone account:** Stripe Dashboard → Settings → Payment method domains
  (`https://dashboard.stripe.com/settings/payment_method_domains`);
- **each connected account:** Stripe asks platforms using direct charges to register through the API, with the
  platform's secret key and the connected account's id. Put the key in a curl config file
  ([below](#commands-without-secrets-on-screen)), `stripe-platform.curl`, holding the line
  `user = "<the platform's secret key>:"`, then:

  ```bash
  curl -K stripe-platform.curl https://api.stripe.com/v1/payment_method_domains -H "Stripe-Account: acct_…" -d "domain_name=shop.example.com"
  ```

### Commands without secrets on screen

The `curl` commands on this page never carry a secret on the command line, where it would stay in your shell
history and be visible to other processes, and never print one. They read secrets from curl config files that
only you can read:

1. Create a private working folder on your own disk, not one synced to a cloud drive or backed up:
   `mkdir -m 700 <folder> && cd <folder> && umask 077`. Nobody else can open the folder, so no file in it, an
   editor's backup or swap copy included, is readable by others; the `umask` keeps what this shell creates private
   too.
2. With an editor, create `admin-client.curl` holding one line,
   `user = "<admin client id>:<admin client secret>"`. Then run `chmod 600 *.curl` in the folder: an editor
   started outside this shell does not follow its `umask`. This also covers `stripe-platform.curl` if you created
   it above; do the same after creating any other file below.
3. Get a token for the admin client without printing it, and keep it in a second config file:

   ```bash
   TOKEN=$(curl -s -K admin-client.curl "$CTP_AUTH_URL/oauth/token" -d "grant_type=client_credentials&scope=manage_project:$CTP_PROJECT_KEY" | jq -r .access_token)
   printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > admin-token.curl
   unset TOKEN
   ```

   `printf` is built into the shell, so the token is not on any command line. Fetch a new one the same way when
   calls start answering 401.
4. Every call below reads the token with `-K admin-token.curl`. A request body that holds a Stripe secret key is
   written with an editor to a file in the same folder, made private with `chmod 600 <file>`, and sent with
   `-d @<file>`.
5. When you are done, delete the whole working folder, including any backup, swap or autosave copies your editor
   left in it.

### The five checks

Behaviours the connector relies on that no provider documentation states. Run them on a **test** deployment
with the switch on. `$CTP_API_URL` is your region's API URL; the token is the admin client's, in
`admin-token.curl` ([above](#commands-without-secrets-on-screen)).

| # | How to run it | Expect | If it does not happen |
| --- | --- | --- | --- |
| 1 | Create a Custom Object in a container of your own, then create it again with `version: 0` (commands below) | The second call answers 409 | Do not switch on until it is understood: two people writing the configuration at once could empty a document. Let only one person write at a time |
| 2 | Postman `03` → Preview with a `connectedAccountId1` that is not connected to the platform; then with a restricted key lacking connected-accounts read | Both answer 400 `connected-account-not-accessible` | If the answer is `secret-key-rejected`, only the reason's name is wrong: the load is still refused and nothing is written. You may continue |
| 3 | Assign a test store to a connected account and complete a test purchase in it | It completes | Do not assign stores to connected accounts: the purchase fails before anything is charged |
| 4 | After any test purchase, read its Payment: `curl -K admin-token.curl "$CTP_API_URL/$CTP_PROJECT_KEY/payments/{id}"` | The payment was created by the connector's own API client (`CTP_CLIENT_ID`) | **Do not switch on:** no checkout could be confirmed. With the switch off, the one-time confirmation relies on this too: if it fails there, every one-time checkout is refused after the shopper has paid |
| 5 | Use the payment of a test purchase made **with the switch on** (check 3 or 4). With that shopper's own token (scope `manage_my_payments`), `GET $CTP_API_URL/$CTP_PROJECT_KEY/me/payments/{id}` must answer 200 and show `stripeConnector_ctCartId` on the first transaction's custom fields; if it does not, use another such payment. Then send `POST` to the same URL (the `/me/` one, not `/payments/{id}`) with `{"version": <v>, "actions": [{"action": "setTransactionCustomField", "transactionId": "<the first transaction's id>", "name": "stripeConnector_ctCartId", "value": "x"}]}`, taking `<v>` and the transaction id from that `GET` answer | commercetools refuses because the payment **can no longer be updated** through My Payments. Only that refusal counts: any other error (version, transaction, field, permission of the token) means the request was wrong; fix it and send it again | **Do not switch on** |

Check 1:

```bash
curl -K admin-token.curl "$CTP_API_URL/$CTP_PROJECT_KEY/custom-objects" -H "Content-Type: application/json" -d '{"container": "switch-on-check", "key": "version-zero", "value": "first"}'
curl -K admin-token.curl "$CTP_API_URL/$CTP_PROJECT_KEY/custom-objects" -H "Content-Type: application/json" -d '{"container": "switch-on-check", "key": "version-zero", "value": "second", "version": 0}'
curl -K admin-token.curl -X DELETE "$CTP_API_URL/$CTP_PROJECT_KEY/custom-objects/switch-on-check/version-zero"
```

## Step by step

The calls use `$PROCESSOR_URL` (your processor's URL) and the admin client's token in `admin-token.curl`
([above](#commands-without-secrets-on-screen)). The [quick start](quick-start.md) runs the same steps from the
Postman collection, which fetches the token itself.

1. **Choose the sets and their refs.** A ref uses lowercase letters, digits and hyphens, does not start or end
   with a hyphen, and has at most 50 characters (else `invalid-set-ref`). **Refs appear in public webhook URLs:**
   choose ones that do not reveal internal entity or region names.
2. **If you use `STRIPE_PAYMENT_BEHAVIOR_RULES`, rewrite its rules** for the `rules` document
   ([concepts](concepts.md#per-store-and-per-country-rules)).
3. **Get a token** for the admin client into `admin-token.curl`, as in
   [Commands without secrets on screen](#commands-without-secrets-on-screen).

4. **Set the keys and deploy** (with the complete configuration, on an existing deployment). Post-deploy adds the
   multi-account fields to commercetools. It fails if `stripeConnector_stripeCustomerIdsByAccount` already exists
   on a customer type with a type other than String, or if the transaction type's key names an existing type that
   is not for transactions or has a field that is not a String; the type in conflict is not changed. **Check the
   build details for a warning** ([operations](operations.md#after-every-deploy)). From here until step 5, every
   new purchase is refused.
5. **As soon as the processor answers, keep every store selling on the default account** (Postman `01`):

   ```bash
   curl -K admin-token.curl "$PROCESSOR_URL/admin/configuration/apply" -H "Content-Type: application/json" -d '{"defaultAccountForUnmappedStores": true, "rules": {}, "preview": false}'
   ```

   Put the rules of step 2 in `"rules"`, or leave it `{}`. This writes the assignment, with no store and the
   default-account option on, and the per-store and per-country settings.
6. **Load each credential set** (Postman `02`, `03`), first with `"preview": true`. With an editor, write the body
   to `set-connect-1.json`:

   ```json
   {"mode": "platform", "account": "acct_1ExamplePlatform", "secretKey": "<your secret key>", "publishableKey": "<your publishable key>", "connectedAccounts": ["acct_1ExampleConnected1", "acct_1ExampleConnected2"], "capabilities": {"multiOperations": false}, "preview": true}
   ```

   and send it:

   ```bash
   curl -K admin-token.curl -X PUT "$PROCESSOR_URL/admin/configuration/sets/connect-1" -H "Content-Type: application/json" -d @set-connect-1.json
   ```

   Then remove `"preview": true` from the file and send it again. The connector checks the key and the listed accounts with Stripe,
   creates the webhook endpoint `/stripe/webhooks/{ref}` in that account, stores its signing secret encrypted,
   and answers with the set (secrets shown as their last 4 characters). If the deployment has no service URL yet,
   the endpoint is created at the next deploy (`pending-deploy`). For a standalone Stripe account, send
   `"mode": "standalone"` and no `connectedAccounts`.
7. **Assign the stores** (Postman `04`). **A store cannot be removed from the assignment, and can never go back to
   the default account:** assign carefully ([limits](limits.md#other-limits)). Copy
   [processor/examples/multi-account-configuration.json](../../processor/examples/multi-account-configuration.json), edit its stores, accounts
   and rules, and send it. As shipped it is a preview and writes nothing:

   ```bash
   curl -K admin-token.curl "$PROCESSOR_URL/admin/configuration/apply" -H "Content-Type: application/json" -d @multi-account-configuration.json
   ```

   Compare the preview's `changes.routing.added` with your list of stores, then set `"preview": false` and send
   it again.
   - **An apply only adds or changes:** its stores and rules are added to what is stored; nothing absent from it
     is removed.
   - **The example sets `defaultAccountForUnmappedStores` to `false`:** once applied, every store it does not
     name is refused. **Set it to `true` if any store should keep paying into the default account.**
8. **Verify** (Postman `06`) with `GET /admin/configuration`: every document `verified: true`,
   `inForce.refuseAll` is `null`, `inForce.refusedStores` is empty. Then check each set's endpoint in its Stripe
   Dashboard, compare the assigned stores with your list, and place one test payment per set.

## The admin endpoint

It exists only with the switch on, and answers only a token holding `manage_project` of **this** project. It
never returns a secret.

| Route | What it does | Preview |
| --- | --- | --- |
| `GET /admin/configuration` | Every document, whether it verifies, and what the connector uses right now (`inForce`) | Reads only |
| `PUT /admin/configuration/sets/{ref}` | Loads or reloads a credential set | `"preview": true` |
| `PUT /admin/configuration/sets/{ref}/secret-key` | Rotates a set's Stripe secret key: `{"secretKey": "…"}` | None |
| `PUT /admin/configuration/sets/{ref}/webhook-signing-secret` | Rotates a set's signing secret: `{"webhookSigningSecret": "whsec_…"}` | None |
| `POST /admin/configuration/apply` | The assignment, the per-store and per-country settings, and the default-account option | `"preview": true` |

| Body field | Set load | Apply |
| --- | --- | --- |
| `mode`, `account`, `secretKey`, `publishableKey` | Required | — |
| `connectedAccounts` | Platform sets only | — |
| `capabilities.multiOperations` | Optional; `false` on a first load, unchanged on a reload that omits it | — |
| `stores` | — | `{"<store key>": {"set": "<ref>", "account": "acct_…"}}`. A store key is 2 to 256 letters, digits, `-` or `_` |
| `rules` | — | `{"stores": {…}, "countries": {…}}` |
| `defaultAccountForUnmappedStores` | — | `true` or `false`. **Omitted: unchanged** (`false` when the assignment is created without it) |
| `preview` | Optional | Optional |
| `replaceUnverified` | Optional | Optional |

- **How many stores per apply:** the connector sets no count limit. A request body is limited to 1 MiB (the
  server's default); a larger one is answered 413. Split a long list over several applies: each one adds to the
  previous. All stores live in one document, `routing`; commercetools' own size limit for one Custom Object
  applies to it, and is not established here.
- `replaceUnverified: true` is only for replacing a document that no longer verifies or was deleted
  ([operations](operations.md#when-a-document-does-not-verify)). A rotation refuses it.

Every refusal names a field and a reason, never a submitted value. The answers are listed in
[troubleshooting](troubleshooting.md#admin-endpoint-answers).
