# Business Rule: Launchpad Purchase Order Integration

Launchpad is a B2B purchasing layer that enriches CT payments with purchase order metadata at checkout time. This connector does not create the required custom type and does not write PO data to CT payment objects.

---

## Rule 1: Launchpad custom type must be pre-created by the merchant

**What:** The `payment-launchpad-purchase-order` custom type (key configurable via `CT_CUSTOM_TYPE_LAUNCHPAD_PURCHASE_ORDER_KEY`) is **not created by the connector** on deploy. The pre-undeploy script also does not remove it.

The type must be created manually in CT before the connector is deployed, with these fields:
- `launchpadPurchaseOrderNumber` (String) — the purchase order number
- `launchpadPurchaseOrderInvoiceMemo` (String) — memo line for the invoice

**Why:** The deploy script delegates custom type setup to the merchant's CT admin process.

**Implementation:** `launchpadPurchaseOrderCustomType` in `processor/src/custom-types/custom-types.ts` is a constants-only object (key + field name strings) — it is NOT a `TypeDraft` and cannot be used to create the CT type directly.

---

## Rule 2: Launchpad fields are optional on CT payment objects

**What:** The `launchpadPurchaseOrderNumber` and `launchpadPurchaseOrderInvoiceMemo` fields are optional. Not all payments carry Launchpad data — only B2B flows where the buyer submits a PO at checkout.

**Why:** Absence of Launchpad fields on a payment is normal and expected.

**Invariant:** Never treat a missing Launchpad custom field as an error. Only validate presence if the merchant's flow explicitly requires it.

---

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `CT_CUSTOM_TYPE_LAUNCHPAD_PURCHASE_ORDER_KEY` | `payment-launchpad-purchase-order` | Key for the Launchpad purchase order custom type in CT |
