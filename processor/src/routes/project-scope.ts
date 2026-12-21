import { ErrorAuthErrorResponse, Oauth2Authentication } from '@commercetools/connect-payments-sdk';
import { getConfig } from '../config/config';
import { getRequestContext } from '../libs/fastify/context/context';
import { log } from '../libs/logger';

const principal = () => (getRequestContext().authentication as Oauth2Authentication | undefined)?.getPrincipal();

/** The OAuth client of the request, for audit lines; `unknown` when the request carries none. */
export const callerClientId = (): string => principal()?.clientId ?? 'unknown';

/**
 * Whether the request's token holds one of `authorities` for THIS project. The SDK's authorization hook compares
 * scopes without their project (it keeps only the part before ':'), so `manage_project:other-project` passes it as
 * `manage_project`; run this after it.
 */
const holdsForThisProject = (authorities: readonly string[]): boolean => {
  const scopes = principal()?.scope?.split(' ') ?? [];
  const projectKey = getConfig().projectKey;
  return authorities.some((authority) => scopes.includes(`${authority}:${projectKey}`));
};

/**
 * A preHandler that refuses a token whose authority is for another project. `enforce` decides when it refuses;
 * otherwise the request is served and logged, so a route that never checked the project changes nothing for
 * callers until the check is enforced (multi-account mode, where these routes reach every configured account).
 */
export const requireThisProject =
  (authorities: readonly string[], enforce: () => boolean = () => true) =>
  async (): Promise<void> => {
    if (holdsForThisProject(authorities)) return;
    if (enforce()) throw new ErrorAuthErrorResponse('Not authorized', { skipLog: true });
    log.warn(
      '[STRIPE_SCOPE_OTHER_PROJECT] A token whose authority is not for this project was accepted. Served in single-account mode; refused in multi-account mode.',
      { clientId: callerClientId() },
    );
  };

/** Enforced only with multi-account mode on. */
export const inMultiAccountMode = (): boolean => getConfig().multiAccountEnabled;
