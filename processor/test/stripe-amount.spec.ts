import { describe, expect, test } from '@jest/globals';
import { fromStripeAmount, stripeAmountFactor, toStripeAmount, toStripeAmountsSummingTo } from '../src/stripe-amount';

// SB3-285: ISK and UGX are whole units in commercetools (ISO 4217) and two-decimal in Stripe's API.
describe('stripe-amount', () => {
  test.each(['ISK', 'isk', 'UGX', 'ugx'])('%s scales by 100', (currency) => {
    expect(stripeAmountFactor(currency)).toBe(100);
  });

  test.each(['USD', 'EUR', 'JPY', 'KRW', 'KWD', 'HUF', 'TWD', 'MXN'])('%s is not scaled', (currency) => {
    expect(stripeAmountFactor(currency)).toBe(1);
    expect(toStripeAmount(1234, currency)).toBe(1234);
    expect(fromStripeAmount(1234, currency)).toBe(1234);
  });

  // MGA, the opposite direction (validated live 2026-12-03): commercetools keeps two decimals (10,000.00 MGA is
  // 1000000) while Stripe takes whole ariary, so 1000000 was collected as one million MGA — a 100x overcharge.
  describe('MGA (whole ariary in Stripe, two decimals in commercetools)', () => {
    test.each(['MGA', 'mga'])('%s divides by 100', (currency) => {
      expect(toStripeAmount(1000000, currency)).toBe(10000);
    });

    test('10,000 MGA round-trips through 10,000', () => {
      expect(fromStripeAmount(10000, 'mga')).toBe(1000000);
      expect(fromStripeAmount(toStripeAmount(1000000, 'MGA'), 'MGA')).toBe(1000000);
    });

    // SB3-307: the rounding follows the operation, so the payer never pays less nor gets back more.
    test('what goes back to the payer (refund, amount-off) is rounded down', () => {
      expect(toStripeAmount(84915, 'MGA', 'down')).toBe(849);
      expect(toStripeAmount(84900, 'MGA', 'down')).toBe(849);
      expect(toStripeAmount(50000, 'ISK', 'down')).toBe(5000000);
    });

    test('lines shown to a wallet are distributed so they add up to the charged total', () => {
      // 849.15 + 849.15 + 1000.50 = 2698.80 → charged 2699; rounded one by one they would show 2701.
      const lines = toStripeAmountsSummingTo([84915, 84915, 100050], 'MGA', 269880);
      expect(lines.reduce((a, b) => a + b, 0)).toBe(2699);
      expect(lines).toEqual([848, 850, 1001]);
      // Every other currency is converted line by line, unchanged.
      expect(toStripeAmountsSummingTo([150000, 500], 'USD', 999)).toEqual([150000, 500]);
    });

    test('a fraction of an ariary the payer pays is rounded up to the whole ariary', () => {
      expect(toStripeAmount(84915, 'MGA')).toBe(850);
      expect(toStripeAmount(84901, 'MGA')).toBe(850);
      expect(toStripeAmount(84900, 'MGA')).toBe(849);
    });
  });

  test('50,000 ISK round-trips through 5,000,000', () => {
    expect(toStripeAmount(50000, 'ISK')).toBe(5000000);
    expect(fromStripeAmount(5000000, 'isk')).toBe(50000);
  });

  test('500,000 UGX round-trips through 50,000,000', () => {
    expect(toStripeAmount(500000, 'UGX')).toBe(50000000);
    expect(fromStripeAmount(50000000, 'ugx')).toBe(500000);
  });

  test('a Stripe ISK amount not divisible by 100 never yields a fractional centAmount', () => {
    expect(Number.isInteger(fromStripeAmount(5000050, 'ISK'))).toBe(true);
  });
});
