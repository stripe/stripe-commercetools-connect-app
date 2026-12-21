/**
 * The one place where a commercetools amount becomes a Stripe amount and back (SB3-285, ADR-031).
 *
 * commercetools keeps a centPrecision amount in the currency's ISO 4217 minor unit (`fractionDigits` is fixed by the
 * currency). Stripe's API takes the same unit for almost every currency, with three exceptions: ISK and UGX are
 * zero-decimal in ISO 4217 (and so in commercetools) but Stripe represents them with two decimals — 5 ISK is sent as
 * 500 (https://docs.stripe.com/currencies#special-cases) — and MGA, the other way round, has two decimals in ISO 4217
 * but is zero-decimal in Stripe. Passing `centAmount` straight through therefore made Stripe collect 1% of an ISK or
 * UGX cart and 100x an MGA cart, and every guard that compared the two raw integers agreed with itself.
 *
 * The scale is derived from the currency code alone. A `fractionDigits` read from a Money is deliberately NOT trusted:
 * several call sites default a missing one with `|| 2`, which turns ISK's legitimate 0 into 2 and would silently
 * cancel the scaling.
 *
 * The table holds, per currency, Stripe's decimals minus commercetools' decimals. Every currency not in it has 0, so
 * this is a no-op for USD, EUR, JPY, KWD and the rest.
 *   - ISK, UGX (+2): whole units in commercetools, two decimals in Stripe → multiply by 100 (exact).
 *   - MGA (−2): two decimals in commercetools (ISO 4217), whole ariary in Stripe → divide by 100. Validated live on
 *     2026-12-03: unscaled, a 10,000 MGA cart was collected as one million MGA (100x) and still produced a Paid order.
 *     A fraction of an ariary (a percentage discount gives 849.15) cannot be sent to Stripe, so it is rounded in the
 *     direction of the operation: UP for what the payer pays, DOWN for what goes back to the payer or lowers the price
 *     (refunds, amount-off coupons). The payer never pays less, nor gets back more, than the commercetools amount; the
 *     difference is below one ariary per amount. Where several rounded amounts must add up to one total (Stripe's
 *     line-by-line invoice, wallet lines, partial refunds and captures) the callers reconcile them; see ADR-031.
 */
const STRIPE_MINUS_CT_DECIMALS: Readonly<Record<string, number>> = {
  ISK: 2,
  UGX: 2,
  MGA: -2,
};

const exponentOf = (currencyCode: string | null | undefined): number =>
  (currencyCode && STRIPE_MINUS_CT_DECIMALS[currencyCode.toUpperCase()]) || 0;

/**
 * How many Stripe units make one commercetools minor unit for this currency: 100 for ISK/UGX, 0.01 for MGA, 1 for every
 * other currency. A missing currency yields 1, the behaviour every caller had before this module existed: nothing can
 * be scaled for a currency that is not known.
 */
export const stripeAmountFactor = (currencyCode: string | null | undefined): number => 10 ** exponentOf(currencyCode);

/** Whether converting this currency divides, so a commercetools amount can carry a fraction of the Stripe unit (MGA). */
export const stripeAmountMayRound = (currencyCode: string | null | undefined): boolean => exponentOf(currencyCode) < 0;

/**
 * commercetools centAmount → the integer Stripe's API expects. Exact when it multiplies (ISK/UGX) or for any other
 * currency. When it divides (MGA), a fraction of the Stripe unit is rounded `up` (the default: what the payer pays) or
 * `down` (what goes back to the payer, or lowers the price).
 */
export const toStripeAmount = (
  centAmount: number,
  currencyCode: string | null | undefined,
  rounding: 'up' | 'down' = 'up',
): number => {
  const exponent = exponentOf(currencyCode);
  if (exponent >= 0) return centAmount * 10 ** exponent;
  const divided = centAmount / 10 ** -exponent;
  return rounding === 'up' ? Math.ceil(divided) : Math.floor(divided);
};

/**
 * Converts amounts that are shown together and must add up to one charged total (the lines a wallet displays). Each is
 * converted on its own and, where conversion rounds (MGA), the remainder is put on the first amount so the sum equals
 * `toStripeAmount(totalCentAmount)` exactly. For every other currency the amounts are converted one by one, unchanged.
 */
export const toStripeAmountsSummingTo = (
  centAmounts: number[],
  currencyCode: string | null | undefined,
  totalCentAmount: number,
): number[] => {
  const converted = centAmounts.map((amount) => toStripeAmount(amount, currencyCode));
  if (!stripeAmountMayRound(currencyCode) || converted.length === 0) return converted;
  const remainder = toStripeAmount(totalCentAmount, currencyCode) - converted.reduce((sum, amount) => sum + amount, 0);
  converted[0] += remainder;
  return converted;
};

/**
 * Stripe amount → commercetools centAmount. Exact for MGA (it multiplies). Stripe requires ISK/UGX amounts divisible
 * by 100, so their division is exact in practice; it is rounded so a stray remainder can never produce a fractional
 * centAmount.
 */
export const fromStripeAmount = (stripeAmount: number, currencyCode: string | null | undefined): number => {
  const exponent = exponentOf(currencyCode);
  if (exponent === 0) return stripeAmount;
  if (exponent < 0) return stripeAmount * 10 ** -exponent;
  return Math.round(stripeAmount / 10 ** exponent);
};
