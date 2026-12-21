import { Static, Type } from '@sinclair/typebox';

/**
 * Public shareable payment provider configuration. Do not include any sensitive data.
 */
export const ConfigResponseSchema = Type.Object({
  environment: Type.String(),
  publishableKey: Type.String(),
  /** Multi-account mode only: the connected account Stripe.js acts on with a platform's publishable key. Public, like the key. */
  stripeAccount: Type.Optional(Type.String()),
});

export type ConfigResponseSchemaDTO = Static<typeof ConfigResponseSchema>;
