# Postman collection

For the person configuring multiple Stripe accounts with Postman: what the two files are, how to import and fill
them, the order to run the folders, and how to read the results. [Back to the folder](../README.md).

## The two files

| File | What it is |
| --- | --- |
| [`multi-account-admin.postman_collection.json`](multi-account-admin.postman_collection.json) | The requests, in numbered folders, one folder per task. Every folder and request has a description in Postman's documentation pane |
| [`multi-account-admin.template.postman_environment.json`](multi-account-admin.template.postman_environment.json) | An empty environment: the values the requests use. You fill it in Postman |

**Import both** (File → Import), then **select the environment** in Postman's environment selector. Without a
selected environment, the requests refuse to run.

## Fill these first

**Keep every value on your computer; never share one.** In Postman 12, a variable's value is local by default:
leave the *Shared value* column empty and never use *Share* or *Update shared value*. In Postman 11 and earlier,
and in the VS Code extension, type every value in *Current value*, never in *Initial value*. Shared and initial
values sync to Postman's cloud and are visible to everyone in the workspace; your Stripe secret keys and the admin
client secret must never be among them.

| Variable | Where to find it |
| --- | --- |
| `processorUrl` | Merchant Center → the connector's deployment: the processor's URL, with no trailing slash |
| `ctpAuthUrl`, `ctpApiUrl` | Your commercetools region's auth and API URLs (the same as the deployment's `CTP_AUTH_URL` and `CTP_API_URL`) |
| `projectKey` | Your commercetools project key |
| `ctAdminClientId`, `ctAdminClientSecret` | The admin API client you created with `manage_project:{projectKey}`; never the connector's own client |
| `standalone…` | Folder 02: the standalone Stripe account's id and keys, from its Stripe Dashboard (Developers → API keys) |
| `connectPlatform…`, `connectedAccountId…` | Folder 03: the platform's id and keys, and its connected accounts' ids |
| `rotateSetRef`, `newSecretKey`, `newWebhookSigningSecret` | Folder 07 only, when you rotate |

Fill only what the folders you use need. The collection's own description lists every variable.

## The folders, in order

| Folder | When |
| --- | --- |
| `00` See the current configuration | Any time; right after deploying with the switch on, to know when to send `01` |
| `01` Keep every store on the default account | **Right after switching on**: until it is applied, every new purchase is refused |
| `02` Add a standalone Stripe account | Once per standalone account |
| `03` Add a Stripe Connect platform | Once per platform |
| `04` Assign stores to Stripe accounts | After `02`/`03`. A store cannot be removed afterwards |
| `05` Per-store and per-country payment settings | Only if some stores or countries need their own settings |
| `06` Check that everything is in force | After every change, and after every deploy |
| `07` Rotate a secret key or webhook signing secret | Maintenance |

The full walkthrough is the [quick start](../quick-start.md).

## Preview, then Apply

- **A Preview writes nothing.** It checks everything and shows what would change. Always read it.
- **Then send the Apply of the same folder** with the same content: that is what writes. A step is done only when
  its Apply has answered ✅.
- Folder `07` has no Preview: its requests write.

## Reading the results

Every request prints readable lines in the **Test Results** tab of the response, and in the **Console** (View →
Show Postman Console).

| Line | Meaning |
| --- | --- |
| ✅ | What happened, or a check that passed |
| ⚠️ | Something to read before going on, for example a store key that does not exist |
| ❌ | The request was refused: the error code, each refused field with what to fix, and a `Next:` line |
| 👉 `Next:` | The last line: what to send next |

## Safety rules

- **Never commit or share a filled environment.** It holds Stripe secret keys and the admin client's secret.
- **Secrets are typed `secret`** in the environment, so Postman masks them.
- **The admin token is cached in the environment's local value** (*current value* in Postman 11 and earlier;
  `adminToken`, typed secret), never in the collection. Local values stay on your machine; never share the token's
  value, and when you export or share the environment, export it **without its local (current) values**.
- Never put a secret in a request body you save in the collection: bodies use the environment's variables.
