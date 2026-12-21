# Workflow: Customer Session

**Trigger:** Frontend requests a Stripe customer session to enable saved payment methods in the Payment Element.
**Actors:** Browser (Enabler), Processor, Stripe API, CT API.
**Outcome:** Frontend receives `stripeCustomerId`, `ephemeralKey`, and `sessionId` (client secret) to initialize the Payment Element with saved payment method support.

---

## GET /customer/session?stripeCustomerId=cus_xxx

```
Browser                   Processor (StripeCustomerService)         Stripe           CT
  |                               |                                    |               |
  | GET /customer/session         |                                    |               |
  | ?stripeCustomerId=cus_xxx     |                                    |               |
  |------------------------------>|                                    |               |
  |                               | getCart()                          |               |
  |                               |-------------------------------------------------->|
  |                               | if no cart.customerId → return (skip)             |
  |                               |                                    |               |
  |                               | getCtCustomer(customerId)          |               |
  |                               |-------------------------------------------------->|
  |                               | if customer not found → return (skip)             |
  |                               |                                    |               |
  |                               | retrieveOrCreateStripeCustomerId() |               |
  |                               | (see below)                        |               |
  |                               |                                    |               |
  |                               | createEphemeralKey(stripeCustomerId)               |
  |                               |------------------------------------>|               |
  |                               | createSession(stripeCustomerId)    |               |
  |                               |------------------------------------>|               |
  |  { stripeCustomerId,          |                                    |               |
  |    ephemeralKey,              |                                    |               |
  |    sessionId }                |                                    |               |
  |<------------------------------|                                    |               |
```

---

## Customer ID resolution — retrieveOrCreateStripeCustomerId()

This method implements a priority chain to find or create the Stripe customer. Each step validates against CT's `ct_customer_id` metadata on the Stripe customer to prevent ID reuse across projects.

```
1. stripeCustomerId param provided?
   → validate via stripe.customers.retrieve()
      → metadata[ct_customer_id] == ctCustomerId AND not deleted?
         YES → use it
         NO  → continue

2. CT customer has saved stripeConnector_stripeCustomerId field?
   → validate same way
      YES → use saved ID
      NO  → continue

3. Search Stripe: metadata[ct_customer_id]:'<ctCustomerId>'
   → found?
      YES → saveStripeCustomerId() to CT, use it
      NO  → continue

4. Create new Stripe customer:
   → email: cart.customerEmail || customer.email || shippingAddress.email
   → name: firstName + lastName (or shipping address name)
   → phone: address phone or mobile
   → address: streetNumber + streetName, city, postalCode, state, country
   → metadata: { ct_customer_id: customer.id }
   → saveStripeCustomerId() to CT customer custom field
```

### saveStripeCustomerId()

Writes `stripeConnector_stripeCustomerId` to the CT customer via `updateCustomerById()`. Uses `getCustomFieldUpdateActions()` to handle both "set type + field" (first time) and "update field" (type already set) scenarios.

### With multi-account mode on

The chain above runs in the Stripe account of the cart (`stripe-customer.service.ts` `stripeCustomerIdForPurchase()`, `:303-322`), with these differences:
- **The saved id is per account.** The default account's is the single `stripeConnector_stripeCustomerId` field;
  another account's is its entry in `stripeConnector_stripeCustomerIdsByAccount`, a JSON map from account id to
  customer id, and is never written to the single field (`savedStripeCustomerId()`, `:325-330`;
  `writeCustomerMapEntry()`, `:434-450`).
- **A saved id is replaced only when Stripe says the customer is gone** there (`resource_missing`, a 404, or a
  deleted customer) (`savedCustomerStatus()`, `:251-268`, over `stripeCustomerOwnership()`, `:275-293`).
- **A saved id that is another person's customer, or carries no `ct_customer_id`,** is kept and not used for this
  purchase, and `[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER]` is logged (`checkSavedStripeCustomerId()`, `:226-244`).
  A Stripe failure that is not an answer fails the purchase, which can be tried again
  (`[STRIPE_SAVED_CUSTOMER_CHECK_FAILED]`).

With the switch off, a purchase uses the saved single field only once Stripe confirms it is this customer
(`savedCustomerStatus()`); another customer, none, deleted or missing refuses the purchase before any Stripe object is
created (`[STRIPE_CUSTOMER_NOT_OWNED]`), and nothing is found, created or saved instead —
`business-rules/payment-ownership-binding.md`.

---

## Session and ephemeral key

| Object | Stripe call | Returned as |
|---|---|---|
| Ephemeral key | `stripe.ephemeralKeys.create({ customer })` | `ephemeralKey` (secret string) |
| Customer session | `stripe.customerSessions.create({ customer, components: { payment_element: { enabled: true, features: {...} } } })` | `sessionId` (client_secret) |

The `features` object in the session comes from `STRIPE_SAVED_PAYMENT_METHODS_CONFIG`. Set `{"payment_method_save":"disabled"}` to hide the "save card" toggle.

---

## Edge cases

| Condition | Behavior |
|---|---|
| Cart has no `customerId` (guest checkout) | Returns `undefined` — Payment Element initializes without saved methods |
| CT customer not found | Returns `undefined` — same as guest |
| `stripeCustomerId` param invalid or deleted | Falls through to next resolution step |
| Stripe search returns no results | New customer created and saved |
| `saveStripeCustomerId()` fails | Error thrown (`stripe-customer.service.ts:175`), leaving partial state: the Stripe customer was already created (`stripe-customer.service.ts:210`) but its ID is not saved on the CT customer (`:212`). The next request finds it by the step-3 metadata search (`:204-206`), since it carries `ct_customer_id`, and saves it then |
| Multi-account mode on: the saved id for the cart's account is another person's customer in Stripe, or has no `ct_customer_id` | Kept, not used for this purchase, not overwritten; `[STRIPE_SAVED_CUSTOMER_NOT_THIS_CUSTOMER]` is logged with the account. The chain goes on to the search and creation steps, and the customer found or created is not saved. Remedy: when the metadata is absent and that Stripe customer really is this shopper's, set `ct_customer_id` on it; when it names another person, correct the saved id by hand (`checkSavedStripeCustomerId()`, `:226-244`) |
