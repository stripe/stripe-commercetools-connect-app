# Business Rule: Multirefund

Every refund, one or several on a charge, is recorded as its own transaction from the refund events, whatever `STRIPE_ENABLE_MULTI_OPERATIONS` (Rules 1-2).

---

## Rule 1: Every refund is its own transaction, whatever the flag

**What:** A refund is recorded from `refund.created` / `refund.updated` / `refund.failed`, never from
`charge.refunded`: one `Refund` transaction per Stripe refund, keyed by the refund's own `re_` id, at that refund's
own amount. `STRIPE_ENABLE_MULTI_OPERATIONS` plays no part.

**Why:** `charge.refunded` names the charge, not a refund, and fires when a refund is created. Each refund event
names exactly one refund.

**Invariant:** The connector keys no refund transaction it records by the PaymentIntent id, and none carries a
running total; two refunds of a charge are two transactions.

**Implementation:** `stripe-payment.service.ts` → `processStripeRefundEvent()`, `recordRefund()`.

---

## Rule 2: A refund's transaction follows the refund's status — pending, succeeded, failed

**What:** The refund's current status decides its transaction's state (`refundTransactionState`): `pending` and
`requires_action` → `Pending`; `succeeded` → `Success`; `failed` and `canceled` → `Failure`; a `succeeded` refund the
customer's bank returned (back to `requires_action`) → `Failure`, and `Success` again when it is paid out; a `pending`
read keeps a refund already recorded `Success` or `Failure` (a stale read never downgrades it); `requires_action` after
`Failure` stays `Failure` (commercetools does not allow `Failure → Pending`). Each event reads the refund
(`refunds.retrieve`), so deliveries out of order converge. A bank-transfer refund (created `pending`) reads `Pending`
until it settles.

`refunds.create` carries an **idempotency key** and stamps the commercetools payment id onto the refund's `metadata`,
because a `Refund` object does not inherit the PaymentIntent's metadata. A refund without the stamp (issued in the
Stripe Dashboard) is routed through its PaymentIntent's. `refundPayment` also records the refund at once, before the
webhook arrives.

**Invariant:** The connector records no refund as `Success` before Stripe reports it `succeeded`. Every
`refunds.create` carries an idempotency key and a `ct_payment_id` in its metadata, and is recorded on return. No
`refunds.create` is sent while a `Failure` refund of the payment is `pending`, `requires_action` or `succeeded` in
Stripe: the refund is refused (`rejected`, `[STRIPE_REFUND_STILL_OPEN]`).

**Implementation:** `stripe-payment.route.ts` → `refund.created` / `refund.updated` / `refund.failed` routing;
`stripe-payment.service.ts` → `processStripeRefundEvent`, `refundTransactionState`, `refundPayment`.

---

## Webhook routing summary

| Event | Either value of `STRIPE_ENABLE_MULTI_OPERATIONS` |
|---|---|
| `charge.refunded` | Logged, nothing written |
| `refund.created` | → `processStripeRefundEvent()` — the refund's own transaction, at its current state |
| `refund.updated` | → `processStripeRefundEvent()` — the transaction follows the refund's status |
| `refund.failed` | → `processStripeRefundEvent()` — `Failure` |

---

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `STRIPE_ENABLE_MULTI_OPERATIONS` | `false` | No effect on refunds |
| a credential set's `capabilities.multiOperations` (multi-account mode only) | `false` (an invalid value reads as `false`, `configuration-store.ts:530-536`) | The same, for payments on that set's accounts; set when the set is loaded through the admin endpoint. The default set keeps `STRIPE_ENABLE_MULTI_OPERATIONS` |
