# Business Rule: Stripe Tax Integration

This connector reads Stripe Tax calculation references from the CT cart when they are present. Tax calculations are produced by the Stripe Tax connector and consumed here during payment intent creation.

---

## Rule 1: Tax calculation references flow from the Stripe Tax connector to this connector via CT cart

**What:** When the Stripe Tax connector is active in the same CT project, it writes tax calculation IDs to the cart's custom field `connectorStripeTax_calculationReferences` (type: `String[]`). This connector reads that field during payment processing.

**Why:** Stripe Tax requires a calculation ID to be passed when the PaymentIntent is **created** (`buildPaymentIntentCreateParams` → `paymentIntents.create`, `stripe-payment.service.ts:1034`, `calculation` attached at `:1387-1395`) so that Stripe records the tax liability — the sync confirm endpoint does not touch tax. The two connectors share state via CT's cart custom fields — neither calls the other directly.

**Invariant:** This connector never writes to `connectorStripeTax_calculationReferences`. It only reads. Writes are the exclusive responsibility of the Stripe Tax connector.

**Implementation:** `processor/src/services/stripe-payment.service.ts:293` — reads `cart.custom?.fields?.[CT_CUSTOM_FIELD_TAX_CALCULATIONS]`. Constant defined in `processor/src/constants.ts` → `CT_CUSTOM_FIELD_TAX_CALCULATIONS = 'connectorStripeTax_calculationReferences'`.

---

## Rule 2: Tax integration is opt-in via the Stripe Tax connector deployment

**What:** If the Stripe Tax connector is not deployed in the CT project, the `connectorStripeTax_calculationReferences` field will not exist on the cart. This connector treats a missing or empty field as "no tax calculation" and proceeds normally without it.

**Why:** The tax integration must be backward-compatible — merchants without Stripe Tax should not be affected.

**Invariant:** Never throw or error on a missing `connectorStripeTax_calculationReferences` field. Treat `undefined` and empty array as equivalent.

---

## Rule 3: Only a single tax calculation reference is passed to Stripe — zero or multiple are dropped

**What:** A cart may accumulate multiple tax calculation references if it was recalculated (e.g., address changed). The connector passes a calculation to Stripe **only when the cart carries exactly one reference** (`taxCalculationCount = taxCalculationReferences?.length ?? 0` and `hasSingleTaxCalculation = taxCalculationCount === 1`, `stripe-payment.service.ts:971-972`): it sends `taxCalculationReferences[0]` in that case (`:1027`), so the `calculation` param is attached to the PaymentIntent only when a single reference exists (`:1387-1395`). With **zero or more than one** reference, no `calculation` is sent and Stripe records **no tax** for that PaymentIntent.

**Why:** The connector cannot reconcile which of several references is authoritative, so it declines to pass any rather than risk an inconsistent liability.

**Invariant:** At most one tax calculation reference is ever sent to Stripe, and only when exactly one exists on the cart.

---

## Rule 4: In multi-account mode, a tax calculation is sent only on the default account

**What:** With `STRIPE_MULTI_ACCOUNT_ENABLED=true`, payment intent creation refuses, before any Stripe call, a cart that carries exactly one tax calculation reference (the case Rule 3 sends) and whose account is not the default one. The processor logs `[STRIPE_TAX_CALCULATION_ACCOUNT_NOT_SUPPORTED]` with the store key and the credential set's ref, and answers that Stripe Tax is not available for purchases from this store.

**Why:** The Stripe Tax connector computes the calculation on the default account, and a calculation belongs to the account that made it; it cannot be attached to a PaymentIntent on another account. Multi-account tax in the Stripe Tax connector is not built.

**Invariant:** `createPaymentIntent` creates no PaymentIntent on a non-default account for a cart with one tax calculation reference. With the switch off, and on the default account, nothing changes: Rules 1–3 hold as written.

**Implementation:** `processor/src/services/stripe-payment.service.ts` (called in `createPaymentIntent` right after the account is resolved) → `refuseTaxCalculationOffDefaultAccount` → `taxCalculationAccountNotSupported` (`processor/src/services/credentials/account-resolver.ts:440-451`).

---

## Related

- The Stripe Tax connector — responsible for writing `connectorStripeTax_calculationReferences` to CT carts.
