import Stripe from 'stripe';
import { createHash } from 'crypto';
import { getConfig } from '../config/config';
import { StripeApiError, StripeApiErrorData } from '../errors/stripe-api.error';
import { log } from '../libs/logger';
import { redactError } from '../utils';

const createClient = (secretKey: string): Stripe => {
  const properties = new Map(Object.entries(process.env));
  const appInfoUrl = properties.get('CONNECT_SERVICE_URL') ?? 'https://example.com';
  return new Stripe(secretKey, {
    apiVersion: getConfig().stripeApiVersion as Stripe.LatestApiVersion,
    appInfo: {
      name: 'Stripe app for Commercetools Connect',
      version: '1.0.00',
      url: appInfoUrl, //need to be updated
      partner_id: 'pp_partner_c0mmercet00lsc0NNect', // Used by Stripe to identify your connector
    },
  });
};

// One client per credential set, reused: a client keeps no per-call state, and the account a call acts in
// travels in that call's request options. Built on first use, never at import, so no module freezes a set.
let defaultClient: Stripe | undefined;
const setClients = new Map<string, { fingerprint: string; client: Stripe }>();

/** The client of the default set: the STRIPE_* keys of the environment, as before. */
export const stripeApi = (): Stripe => (defaultClient ??= createClient(getConfig().stripeSecretKey));

/** The client of a stored credential set. A rotated secret key gets a new client on its next use. */
export const stripeClientForSet = (set: { ref: string; secretKey: () => string }): Stripe => {
  const secretKey = set.secretKey();
  const fingerprint = createHash('sha256').update(secretKey).digest('hex');
  const cached = setClients.get(set.ref);
  if (cached?.fingerprint === fingerprint) return cached.client;
  const client = createClient(secretKey);
  setClients.set(set.ref, { fingerprint, client });
  return client;
};

export const wrapStripeError = (e: unknown): Error => {
  const raw = (e as { raw?: unknown } | null | undefined)?.raw;
  if (raw) {
    const errorData = JSON.parse(JSON.stringify(raw)) as StripeApiErrorData;
    return new StripeApiError(errorData, { cause: e });
  }

  log.error('Unexpected error calling Stripe API:', { error: redactError(e) });
  // Behaviour preserved deliberately: a non-Stripe value is returned unchanged, as it always has been.
  // The signature has always claimed `Error` while this branch could hand back anything a `catch` caught,
  // so callers doing `throw wrapStripeError(e)` can still throw a non-Error. That is a real latent defect
  // and not this branch's to fix — changing it alters what propagates out of every Stripe call site.
  return e as Error;
};
