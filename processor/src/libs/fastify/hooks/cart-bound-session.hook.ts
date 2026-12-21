import { getCartIdFromContext } from '../context/context';
import { rejectForeignSessionAudience } from './session-audience';

/**
 * Rejects (401) a commercetools session that is not bound to a cart, before the route handler runs.
 * Register it in the route's `preHandler` array AFTER the SDK session hook, which is what puts the
 * session into the request context — never with a plugin-level addHook, which would run first. ADR-028.
 *
 * It also rejects (401) a session issued for another processor, connector or commercetools application (ADR-033):
 * a declared processorUrl that is neither CONNECT_SERVICE_URL nor in STRIPE_ACCEPTED_PROCESSOR_URLS; a declared
 * paymentInterface that is neither 'stripe' nor in STRIPE_ACCEPTED_PAYMENT_INTERFACES (always on); and, when
 * STRIPE_ACCEPTED_APPLICATION_KEYS is set, an applicationKey not listed there. It runs here because this hook is
 * already on every session route, and the wiring spec proves it.
 */
export class CartBoundSessionHook {
  public authenticate() {
    return async (): Promise<void> => {
      getCartIdFromContext();
      await rejectForeignSessionAudience();
    };
  }
}
