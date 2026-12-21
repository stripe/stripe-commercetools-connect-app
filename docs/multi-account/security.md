# Security

For whoever reviews the setup and whoever holds the keys: where each secret lives and why, how to look after the master
key, and who can change where money goes. [Back to the folder](README.md).

## Where each secret lives

| Secret | Where | Readable by |
| --- | --- | --- |
| Default account: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SIGNING_SECRET` | Deployment `securedConfiguration`, as before | The connector only |
| Master key: `STRIPE_CREDENTIALS_MASTER_KEY` | Deployment `securedConfiguration` | The connector only |
| Each credential set's secret key and webhook signing secret | Custom Object `set-{ref}`, **encrypted** | Any API client with Custom Objects read access sees ciphertext only |
| Publishable keys, account ids, the assignment, the payment settings | Custom Objects, **signed**, not encrypted (none is secret) | Readable; a change made outside the admin endpoint fails verification |

**Why not put every set in the deployment configuration?** A secured value holds about 200 characters, so
several sets do not fit, and every change would mean a redeploy. In Custom Objects, a set's key rotates on its
own, with no redeploy, and every running instance picks it up within seconds.

## What protects what

| Mechanism | Protects |
| --- | --- |
| **AES-256-GCM** on each secret field | The secret itself. An encrypted value cannot be moved to another set or field |
| **HMAC-SHA256** on each document, bound to the object's id and version | Everything else: which store pays where, the settings, the account ids. An old copy, or a copy restored by hand, never verifies again |
| **HKDF** from the master key | Separate keys for encrypting and for signing |
| **Key version** (`v1`, `v2`) on every value | Rotating the master key without downtime |

The code is in `processor/src/services/credentials/credentials-crypto.ts`.

## The master key

**What it is.** 32 random bytes, written in base64 with a version in front: `v1:<44 characters>`. It is a key,
not a password, and you never encrypt anything with it yourself: the connector does. Base64 is only a way to
write bytes as text.

**Generate it** once, straight into your clipboard, **never printed on screen**:

| Where | Command |
| --- | --- |
| macOS | `printf 'v1:%s' "$(openssl rand -base64 32)" \| pbcopy` |
| Linux (X11) | `printf 'v1:%s' "$(openssl rand -base64 32)" \| xclip -selection clipboard` |
| Linux (Wayland) | `printf 'v1:%s' "$(openssl rand -base64 32)" \| wl-copy` |
| Windows PowerShell 5.1 or 7 | `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); "v1:" + [Convert]::ToBase64String($b) \| Set-Clipboard` |
| Any system with Node.js | `node -e "process.stdout.write('v1:'+require('crypto').randomBytes(32).toString('base64'))" \|` followed by the clipboard command above |

The result is 47 characters: `v1:` and 44 of base64. Paste it straight into the deployment's configuration in
Merchant Center and into your secrets manager, then clear the clipboard: copy anything else, and if your system
keeps a clipboard history or syncs the clipboard across devices (Windows `Win+V`, a clipboard manager), delete the
entry there too. Never put it in a
ticket, a chat, an email, a document or an exported Postman environment.

**It is checked when the connector starts.** `connect.yaml` cannot check a value's format, so the connector
does: the version must be `v` and a number, the value valid base64 of exactly 32 bytes, and no version listed
twice. Anything else fails post-deploy, and the log names the entry, never its value
(`processor/src/config/config.ts`, `parseCredentialsMasterKeys`).

**Keep a copy in your secrets manager.** commercetools never shows a secured value again once saved. You need it
to reinstall, to move the connector, and to rotate.

### Rotating it

Every value carries the version of the key that wrote it. The first key listed writes; every listed key reads.
So a rotation lists both until everything is rewritten:

1. Put the new key first and keep the old one: `v2:<new>,v1:<old>`. Redeploy.
2. For every set, send `PUT …/sets/{ref}/secret-key` and `PUT …/sets/{ref}/webhook-signing-secret` with their
   current values (Postman `07`). Resending the same value is accepted, and each write re-encrypts and re-signs.
3. Send one apply that rewrites the assignment and the settings unchanged:
   `{"defaultAccountForUnmappedStores": <its current value>, "rules": {}}`.
4. Check that every document carries `v2`. `GET /admin/configuration` does not show key versions; read the
   container through the commercetools API with the admin client's token
   ([setup](setup.md#commands-without-secrets-on-screen)):


   ```bash
   curl -sS -K admin-token.curl "$CTP_API_URL/$CTP_PROJECT_KEY/custom-objects/stripe-connector?limit=500&withTotal=true" | jq -c 'def ver: if type == "string" and test("^v[1-9][0-9]*$") then . else "unexpected-format" end; def v: if . == null then null elif type == "string" then (split(":") | if length == 4 then (.[0] | ver) else "unexpected-format" end) else "unexpected-format" end; def pl: if . == null then {} elif type == "object" then . else {secretKey: 0} end; if (.results | type) != "array" then {readFailed: .statusCode, message} else ({total, count}, (.results[] | .value as $x | if ($x | type) != "object" then {key, signedWith: "unexpected-format"} else {key, signedWith: ($x.signature | if type == "object" then (.kid | ver) else "unexpected-format" end), secretKey: ($x.payload | pl | .secretKey | v), webhookSigningSecret: ($x.payload | pl | .webhookSigningSecret | v)} end)) end'
   ```

   If it prints nothing (no connection: `curl` names the error, never a secret) or only `readFailed` and
   commercetools' message (an expired token, for example), the read failed: get a new token
   ([setup](setup.md#commands-without-secrets-on-screen)) and run it again. Otherwise the first line gives `total`
   and `count`: they must be equal, or the list is incomplete. Then it prints one line per document, every document
   included, with only the key version that signed it (`signedWith`) and the version that encrypted each secret
   field. `signedWith` must read `v2` on every document; each secret field must read `v2`, or `null` where a
   document has none. A value shown as `unexpected-format` (a missing signature included) was not written by the
   connector, or was written only in part, and is not printed: treat that document as one that does not verify
   ([operations](operations.md#when-a-document-does-not-verify)). Read only; never edit the documents.
5. Only then remove the old key and redeploy.

Removing the old key too early refuses the stores whose documents still carry it. Putting it back undoes that.

**Rotation needs the current key.** It answers a leaked key or a rotation policy, not a lost key.

### If the key is lost

What is lost is the stored configuration, which no longer verifies under a new key. The Stripe accounts are not
affected, but **you need each set's Stripe secret key again**: take it from your secrets manager, or roll a new
one in the Stripe Dashboard (Stripe shows a live secret key only once). **Once a new master key is deployed,
every new purchase in every store is refused until the assignment and the settings are written again.** A
document that does not verify is replaced only by a request carrying `"replaceUnverified": true`, and a replaced
document starts empty. In order:

1. Set a new key and redeploy (with the complete configuration).
2. Send Postman `01` with `"replaceUnverified": true` and the **complete** per-store and per-country settings.
   Choose the option deliberately: `true` sends **every** store, the ones assigned before included, to the default
   account until step 4; `false` refuses them until step 4.
3. Reload every set (Postman `02`, `03`) with `"replaceUnverified": true`, its same account and mode, and its
   secret key. The connector creates a new webhook endpoint for it. **Delete each set's old endpoint in its Stripe
   Dashboard:** it still receives events, and every delivery fails its signature.
4. Assign every store again (Postman `04`), then verify (Postman `06`).

## Who can change where money goes

| Who | What they can change | How to restrict it |
| --- | --- | --- |
| **Any API client holding `manage_project` of this project** | Through the admin endpoint: load a set, move a store, change the settings and the default-account option. This decides which account a store's money goes to | Give `manage_project` to as few API clients as you can; alert on `[STRIPE_CONFIG_CHANGED]` (warn), which every set load, rotation and assignment change logs |
| **Merchant Center users who can edit the deployment** | `STRIPE_SECRET_KEY` (the default account: where every unassigned store pays), the switch (off sends every store back to the default account), the master key (a new one stops every sale until the configuration is loaded again) | Limit who can manage the deployment in Merchant Center |
| **Any API client holding `manage_key_value_documents`**, the connector's own included | Can delete or overwrite the configuration documents, which interrupts payments; it cannot redirect money, because documents are signed | Give that scope only to the connector's client, and keep its secret only in the deployment |

**Tokens must be issued for this project.** With multi-account mode on, the admin endpoint, the subscription
management routes and `/operations/payment-intents/{id}` accept only a token issued for this commercetools
project, and answer 401 otherwise. Give every caller a token of this project. With multi-account mode off, the
subscription management routes and `/operations/payment-intents/{id}` still serve such a call and log
`[STRIPE_SCOPE_OTHER_PROJECT]`: if you see it, find the caller and give it a token of this project.

## Why not an external secrets manager

A secrets manager (Google Secret Manager, AWS Secrets Manager, Azure Key Vault) was considered as a required
store and not chosen as the default:

| It would add | It would not remove |
| --- | --- |
| Separate custody: the key and the encrypted data in different systems | The need to say which store uses which account: that configuration is not secret and still lives in commercetools |
| An audit trail of reads, not only of changes | A secret in the deployment: the connector runs on commercetools' infrastructure, so it would need a credential for your cloud, stored where the master key is stored today |
| Rotation under your existing policies | |

And it would put one more service in the path of every payment, for every merchant, with one integration per
cloud provider.

**What this design does not give you:** custody is not separated. Whoever obtains both the master key and read
access to the Custom Objects can decrypt every set's secrets. If your security policy requires separate custody
or read auditing, an external secrets manager is the answer; the design leaves room to add one as an option.

## Webhook signing secrets

**Rotating a signing secret is the only way to revoke a leaked one.** Deleting a set's document does not revoke
it. Roll the secret in Stripe, then send
`PUT …/sets/{ref}/webhook-signing-secret` (Postman `07`). Afterwards, check that no `[STRIPE_CONFIG_INVALID]` or
`[STRIPE_WEBHOOK_SECRET_MISSING]` names that set.
