import { Cart, CommercetoolsCartService } from '@commercetools/connect-payments-sdk';
import { getCartIdFromContext } from '../libs/fastify/context/context';
import { wrapStripeError } from '../clients/stripe.client';
import {
  getShippingMethodsFromCart,
  removeShippingRate,
  updateShippingAddress,
  updateShippingRate,
} from './commerce-tools/shipping-client';
import { freezeCart, unfreezeCart, isCartFrozen } from './commerce-tools/cart-client';
import { ShippingMethod } from '@commercetools/platform-sdk/dist/declarations/src/generated/models/shipping-method';
import { StripeShippingServiceOptions } from './types/stripe-shipping.type';
import { log } from '../libs/logger';
import { getLocalizedString, redactError } from '../utils';
import { toStripeAmount, toStripeAmountsSummingTo } from '../stripe-amount';
import { _BaseAddress } from '@commercetools/platform-sdk/dist/declarations/src/generated/models/common';
import {
  ShippingMethodsRequestSchemaDTO,
  ShippingMethodsResponseSchemaDTO,
  ShippingUpdateRequestSchemaDTO,
} from '../dtos/operations/shipping.dto';

export class StripeShippingService {
  private ctCartService: CommercetoolsCartService;

  constructor(opts: StripeShippingServiceOptions) {
    this.ctCartService = opts.ctCartService;
  }

  public async getShippingMethods(address: ShippingMethodsRequestSchemaDTO): Promise<ShippingMethodsResponseSchemaDTO> {
    try {
      const ctCart = await this.ctCartService.getCart({ id: getCartIdFromContext() });

      // Unfreeze cart temporarily for Express Checkout shipping updates
      let cartToUpdate = ctCart;
      const wasFrozen = isCartFrozen(ctCart);

      if (wasFrozen) {
        try {
          cartToUpdate = await unfreezeCart(ctCart);
          log.info(`Cart temporarily unfrozen for Express Checkout shipping address update.`, {
            ctCartId: cartToUpdate.id,
          });
        } catch (error) {
          log.error(`Error unfreezing cart for shipping address update.`, {
            error: redactError(error),
            ctCartId: ctCart.id,
          });
          throw wrapStripeError(error);
        }
      }

      let updatedCart = await updateShippingAddress(cartToUpdate, address as _BaseAddress);
      const response = await getShippingMethodsFromCart(updatedCart);

      if (response.results.length === 0) {
        throw new Error('No shipping methods found for the given address.');
      }

      const shippingMethods = response.results.map((shippingMethod: ShippingMethod) => {
        const zoneRate = shippingMethod.zoneRates[0];
        const shippingRate = zoneRate?.shippingRates[0];
        return {
          id: shippingMethod.id,
          displayName: shippingMethod.name,
          // Express Checkout reads these amounts, so in Stripe units (SB3-285).
          amount: shippingRate?.price
            ? toStripeAmount(shippingRate.price.centAmount, shippingRate.price.currencyCode)
            : 0,
        };
      });
      if (updatedCart && updatedCart.shippingInfo && updatedCart.shippingInfo?.shippingMethod) {
        const shippingMethodId = updatedCart.shippingInfo.shippingMethod.id;
        const index = shippingMethods.findIndex((method) => method.id === shippingMethodId);
        if (index > -1) {
          const [shippingMethod] = shippingMethods.splice(index, 1);
          shippingMethods.unshift(shippingMethod);
        }
      } else {
        updatedCart = await updateShippingRate(updatedCart, shippingMethods[0].id);
      }

      // Re-freeze cart after shipping updates
      if (wasFrozen) {
        try {
          updatedCart = await freezeCart(updatedCart);
          log.info(`Cart re-frozen after Express Checkout shipping address update.`, {
            ctCartId: updatedCart.id,
          });
        } catch (error) {
          log.error(`Error re-freezing cart after shipping address update.`, {
            error: redactError(error),
            ctCartId: updatedCart.id,
          });
          // Continue even if re-freeze fails
        }
      }

      const lineItems = await this.getCartLineItems(updatedCart);

      return {
        shippingRates: shippingMethods,
        lineItems,
      };
    } catch (error) {
      throw wrapStripeError(error);
    }
  }

  public async updateShippingRate(
    shippingRate: ShippingUpdateRequestSchemaDTO,
  ): Promise<ShippingMethodsResponseSchemaDTO> {
    try {
      const ctCart = await this.ctCartService.getCart({ id: getCartIdFromContext() });

      // Unfreeze cart temporarily for Express Checkout shipping method update
      let cartToUpdate = ctCart;
      const wasFrozen = isCartFrozen(ctCart);

      if (wasFrozen) {
        try {
          cartToUpdate = await unfreezeCart(ctCart);
          log.info(`Cart temporarily unfrozen for Express Checkout shipping method update.`, {
            ctCartId: cartToUpdate.id,
          });
        } catch (error) {
          log.error(`Error unfreezing cart for shipping method update.`, {
            error: redactError(error),
            ctCartId: ctCart.id,
          });
          throw wrapStripeError(error);
        }
      }

      let updatedCart = await updateShippingRate(cartToUpdate, shippingRate.id);

      // Re-freeze cart after shipping method update
      if (wasFrozen) {
        try {
          updatedCart = await freezeCart(updatedCart);
          log.info(`Cart re-frozen after Express Checkout shipping method update.`, {
            ctCartId: updatedCart.id,
          });
        } catch (error) {
          log.error(`Error re-freezing cart after shipping method update.`, {
            error: redactError(error),
            ctCartId: updatedCart.id,
          });
          // Continue even if re-freeze fails
        }
      }

      const lineItems = await this.getCartLineItems(updatedCart);
      return {
        lineItems: lineItems,
      };
    } catch (error) {
      throw wrapStripeError(error);
    }
  }

  public async removeShippingRate(): Promise<ShippingMethodsResponseSchemaDTO> {
    try {
      const ctCart = await this.ctCartService.getCart({ id: getCartIdFromContext() });

      // Unfreeze cart when user cancels Express Checkout
      let cartToUpdate = ctCart;
      const wasFrozen = isCartFrozen(ctCart);

      if (wasFrozen) {
        try {
          cartToUpdate = await unfreezeCart(ctCart);
          log.info(`Cart unfrozen after Express Checkout cancellation.`, {
            ctCartId: cartToUpdate.id,
          });
        } catch (error) {
          log.error(`Error unfreezing cart after Express Checkout cancellation.`, {
            error: redactError(error),
            ctCartId: ctCart.id,
          });
          throw wrapStripeError(error);
        }
      }

      const updatedCart = await removeShippingRate(cartToUpdate);

      // Note: Cart remains unfrozen after cancellation to allow user to modify cart
      // We don't re-freeze here because the payment flow was cancelled

      const lineItems = await this.getCartLineItems(updatedCart);
      return {
        lineItems: lineItems,
      };
    } catch (error) {
      throw wrapStripeError(error);
    }
  }

  private async getCartLineItems(ctCart: Cart) {
    try {
      const lineItems: Array<{ name: string; amount: number }> = [];
      const shippingAmount = ctCart.shippingInfo?.price?.centAmount ?? 0;

      if (ctCart.taxedPrice) {
        // With Stripe Tax: show net subtotal (products only) + tax + shipping
        const netTotal = ctCart.taxedPrice.totalNet?.centAmount ?? ctCart.totalPrice.centAmount;
        lineItems.push({ name: 'Subtotal', amount: netTotal - shippingAmount });

        const taxAmount = ctCart.taxedPrice.totalTax?.centAmount ?? 0;
        if (taxAmount > 0) {
          lineItems.push({ name: 'Tax', amount: taxAmount });
        }
      } else {
        ctCart.lineItems.forEach((item) => {
          lineItems.push({ name: getLocalizedString(item.name), amount: item.totalPrice.centAmount });
        });
      }

      if (ctCart.shippingInfo?.price != null) {
        lineItems.push({
          name: ctCart.shippingInfo.shippingMethodName ?? 'Shipping',
          amount: shippingAmount,
        });
      }

      // Cart-level discounts that target the total (discount codes) are not reflected in
      // lineItem.totalPrice, so the displayed items would otherwise exceed the amount actually charged.
      // Stripe requires the Express Checkout line items to reconcile with the charged total and supports
      // representing discounts as negative-amount line items — surface the cart total discount as one.
      // The taxed branch shows a net Subtotal that already accounts for it, so it is skipped.
      const cartDiscount = ctCart.discountOnTotalPrice?.discountedAmount?.centAmount ?? 0;
      if (!ctCart.taxedPrice && cartDiscount > 0) {
        lineItems.push({ name: 'Discount', amount: -cartDiscount });
      }

      // Built in commercetools units above; Express Checkout reads them, so they leave in Stripe units (SB3-285). The
      // enabler sets the wallet total to their sum, which must equal the PaymentIntent: one conversion of the charged
      // total. Where conversion rounds (MGA), the remainder goes on the first line (ADR-031 §2).
      const chargedTotal = ctCart.taxedPrice?.totalGross ?? ctCart.totalPrice;
      const amounts = toStripeAmountsSummingTo(
        lineItems.map((item) => item.amount),
        ctCart.totalPrice.currencyCode,
        chargedTotal.centAmount,
      );
      return lineItems.map((item, index) => ({ ...item, amount: amounts[index] }));
    } catch (error) {
      log.error(`Error getting cart line items: ${error}`);
      return [];
    }
  }
}
