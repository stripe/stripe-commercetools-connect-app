import type { Appearance, LayoutObject } from "@stripe/stripe-js";

/**
 * Configuration for Stripe Elements appearance and layout.
 * Uses native Stripe types for type safety and autocompletion.
 * @see https://stripe.com/docs/elements/appearance-api
 * @see https://stripe.com/docs/payments/payment-element#layout
 */
export interface StripeElementsConfig {
  /**
   * Customizes the appearance of the Payment Element or Express Checkout.
   * If provided, overrides the backend configuration (STRIPE_APPEARANCE_PAYMENT_ELEMENT).
   * @see https://stripe.com/docs/elements/appearance-api
   * @example
   * ```typescript
   * appearance: {
   *   theme: 'night',
   *   variables: {
   *     colorPrimary: '#7c3aed',
   *     borderRadius: '12px',
   *   }
   * }
   * ```
   */
  appearance?: Appearance;

  /**
   * Configures the layout of the Payment Element.
   * If provided, overrides the backend configuration (STRIPE_LAYOUT).
   * @see https://stripe.com/docs/payments/payment-element#layout
   * @example
   * ```typescript
   * layout: {
   *   type: 'accordion',
   *   defaultCollapsed: false,
   *   radios: true,
   * }
   * ```
   */
  layout?: LayoutObject;

  /**
   * Controls how billing address is collected in the Payment Element.
   * If provided, overrides the backend configuration (STRIPE_COLLECT_BILLING_ADDRESS).
   * - 'auto': Stripe decides based on the payment method
   * - 'never': Never show address fields (you provide the address)
   * - 'if_required': Show address fields only if required by the payment method
   * @default 'auto'
   */
  collectBillingAddress?: 'auto' | 'never' | 'if_required';
}

/**
 * Configuration for Stripe PaymentIntent options.
 * Contains options that affect the PaymentIntent creation.
 * @see https://stripe.com/docs/api/payment_intents/create
 */
export interface StripePaymentIntentConfig {
  /**
   * Payment method specific options for the Stripe PaymentIntent, sent to the processor on POST /payments.
   * The processor applies only pix.expires_after_seconds and boleto.expires_after_days, each a number; any
   * other option is ignored (the processor logs its name), and backend defaults are never replaced.
   * @see https://stripe.com/docs/api/payment_intents/create#create_payment_intent-payment_method_options
   * @example
   * ```typescript
   * paymentMethodOptions: {
   *   pix: {
   *     expires_after_seconds: 3600,
   *   },
   *   boleto: {
   *     expires_after_days: 15,
   *   }
   * }
   * ```
   */
  paymentMethodOptions?: Record<string, Record<string, unknown>>;
}

/**
 * Main container object for all Stripe-related configurations.
 * Groups Elements and PaymentIntent configurations using native Stripe types.
 * 
 * @example
 * ```typescript
 * stripeConfig: {
 *   elements: {
 *     appearance: { theme: 'night' },
 *     layout: { type: 'accordion' },
 *     collectBillingAddress: 'never',
 *   },
 *   paymentIntent: {
 *     paymentMethodOptions: {
 *       pix: { expires_after_seconds: 3600 },
 *     },
 *   },
 * }
 * ```
 */
export interface StripeConfig {
  /**
   * Configuration for Stripe Elements (appearance, layout, billing address).
   */
  elements?: StripeElementsConfig;

  /**
   * Configuration for PaymentIntent (payment method options).
   * @see https://stripe.com/docs/api/payment_intents/create
   */
  paymentIntent?: StripePaymentIntentConfig;
}

/**
 * Represents the payment enabler. The payment enabler is the entry point for creating the components.
 *
 * Usage:
 *    const enabler = new Enabler({
 *      processorUrl: __VITE_PROCESSOR_URL__,
 *      sessionId: sessionId,
 *      config: {
 *
 *      },
 *      onComplete: ({ isSuccess, paymentReference }) => {
 *        console.log('onComplete', { isSuccess, paymentReference });
 *      },
 *    });
 *
 *    enabler.createComponentBuilder('card')
 *      .then(builder => {
 *          const paymentElement = builder.build({
 *            showPayButton: false,
 *          });
 *          paymentElement.mount('#card-component')
 *      })
 *
 *    enabler.createComponentBuilder('invoice')
 *      .then(builder => {
 *          const paymentElement = builder.build({});
 *          paymentElement.mount('#invoice-component')
 *      })
 */
export interface PaymentEnabler {
  /**
   * Creates a payment component builder of the specified type.
   * @param type - The type of the payment component builder.
   * @returns A promise that resolves to the payment component builder.
   * @throws {Error} If the payment component builder cannot be created.
   */
  createComponentBuilder: (
    type: string
  ) => Promise<PaymentComponentBuilder | never>;

  /**
   * Creates a payment drop-in builder of the specified type.
   * @param type - The type of the payment drop-in builder.
   * @returns A promise that resolves to the payment drop-in builder.
   * @throws {Error} If the payment drop-in builder cannot be created.
   */
  createDropinBuilder: (
    type: DropinType
  ) => Promise<PaymentDropinBuilder | never>;
}

/**
 * Represents the interface for a payment component.
 */
export interface PaymentComponent {
  /**
   * Mounts the payment component to the specified selector.
   * @param selector - The selector where the component will be mounted.
   */
  mount(selector: string): void;

  /**
   * Submits the payment.
   */
  submit(): void;

  /**
   * Shows the validation for the payment component.
   */
  showValidation?(): void;

  /**
   * Checks if the payment component is valid.
   * @returns A boolean indicating whether the payment component is valid.
   */
  isValid?(): boolean;

  /**
   * Gets the state of the payment component.
   * @returns An object representing the state of the payment component.
   */
  getState?(): {
    card?: {
      endDigits?: string;
      brand?: string;
      expiryDate?: string;
    };
  };

  /**
   * Checks if the payment component is available for use.
   * @returns A promise that resolves to a boolean indicating whether the payment component is available.
   */
  isAvailable?(): Promise<boolean>;
}

/**
 * Represents the interface for a payment component builder.
 */
export interface PaymentComponentBuilder {
  /**
   * Indicates whether the component has a submit action.
   */
  componentHasSubmit?: boolean;

  /**
   * Builds a payment component with the specified configuration.
   * @param config - The configuration options for the payment component.
   * @returns The built payment component.
   */
  build(config: ComponentOptions): PaymentComponent;
}

/**
 * Represents the options for the payment enabler.
 */
export type EnablerOptions = {
  /**
   * The URL of the payment processor.
   */
  processorUrl: string;

  /**
   * The session ID for the payment.
   */
  sessionId: string;

  /**
   * The locale for the payment.
   */
  locale?: string;

  /**
   * A callback function that is called when an action is required during the payment process.
   * @returns A promise that resolves when the action is completed.
   */
  onActionRequired?: () => Promise<void>;

  /**
   * A callback function that is called when the payment is completed.
   * @param result - The result of the payment.
   */
  onComplete?: (result: PaymentResult) => void;

  /**
   * A callback function that is called when an error occurs during the payment process.
   * @param error - The error that occurred.
   */
  onError?: (error: any) => void;

  /**
   * Represents the type of payment element to be created, could be 'paymentElement|expressCheckout'.
   * This variable should be a string value that defines the type of payment element being used in the application.
   */
  paymentElementType?: string;
  /**
   * The Stripe customer ID.
   */
  stripeCustomerId?: string;

  /**
   * Stripe configuration object that groups all Stripe-related options.
   * Uses native Stripe types for type safety and autocompletion.
   * 
   * @example
   * ```typescript
   * stripeConfig: {
   *   elements: {
   *     appearance: {
   *       theme: 'night',
   *       variables: { colorPrimary: '#7c3aed' },
   *     },
   *     layout: {
   *       type: 'accordion',
   *       defaultCollapsed: false,
   *     },
   *     collectBillingAddress: {
   *       billingDetails: { address: 'never' },
   *     },
   *   },
   *   paymentIntent: {
   *     paymentMethodOptions: {
   *       pix: { expires_after_seconds: 3600 },
   *     },
   *   },
   * }
   * ```
   */
  stripeConfig?: StripeConfig;
};

/**
 * Represents the payment method code.
 */
export enum PaymentMethod {
  /* Apple Pay */
  applepay = "applepay",
  /* Bancontact card */
  bancontactcard = "bcmc",
  /* Card */
  card = "card",
  /* EPS */
  eps = "eps",
  /* Google Pay */
  googlepay = "googlepay",
  /* iDeal */
  ideal = "ideal",
  /* iDeal */
  invoice = "invoice",
  /* Klarna Pay Later */
  klarna_pay_later = "klarna",
  /* Klarna Pay Now */
  klarna_pay_now = "klarna_paynow",
  /* Klarna Pay Over Time */
  klarna_pay_overtime = "klarna_account",
  /* PayPal */
  paypal = "paypal",
  /* Purchase Order */
  purchaseorder = "purchaseorder",
  /* TWINT */
  twint = "twint",
  dropin = "dropin",
}

/**
 * Represents the result of a payment.
 */
export type PaymentResult =
  | {
      /**
       * Indicates whether the payment was successful.
       */
      isSuccess: true;

      /**
       * The payment reference.
       */
      paymentReference: string;

      /**
       * The payment intent id.
       */
      paymentIntent: string;
    }
  | {
      /**
       * Indicates whether the payment was unsuccessful.
       */
      isSuccess: false;
    };

/**
 * Represents the options for a payment component.
 */
export type ComponentOptions = {
  /**
   * Indicates whether to show the pay button.
   */
  showPayButton?: boolean;

  /**
   * A callback function that is called when the pay button is clicked.
   * @returns A Promise indicating whether the payment should proceed.
   */
  onPayButtonClick?: () => Promise<void>;
};

/**
 * Represents the payment drop-in types.
 */
export enum DropinType {
  /*
   * The embedded drop-in type which is rendered within the page.
   */
  embedded = "embedded",
  /*
   * The hosted payment page (HPP) drop-in type which redirects the user to a hosted payment page.
   */
  hpp = "hpp",
}

/**
 * Represents the interface for a drop-in component.
 */
export interface DropinComponent {
  /**
   * Submits the drop-in component.
   */
  submit(): void;

  /**
   * Mounts the drop-in component to the specified selector.
   * @param selector - The selector where the drop-in component will be mounted.
   */
  mount(selector: string): void;
}

/**
 * Represents the options for a drop-in component.
 */
export type DropinOptions = {
  /**
   * Indicates whether to show the pay button.
   **/
  showPayButton?: boolean;

  /**
   * A callback function that is called when the drop-in component is ready.
   * @returns A Promise indicating whether the drop-in component is ready.
   */
  onDropinReady?: () => Promise<void>;

  /**
   * A callback function that is called when the pay button is clicked.
   * @returns A Promise indicating whether the payment should proceed.
   */
  onPayButtonClick?: () => Promise<void>;
};

/**
 * Represents the interface for a payment drop-in builder.
 */
export interface PaymentDropinBuilder {
  /**
   * Indicates whether the drop-in component has a submit action.
   */
  dropinHasSubmit: boolean;

  /**
   * Builds a drop-in component with the specified configuration.
   * @param config - The configuration options for the drop-in component.
   * @returns The built drop-in component.
   */
  build(config: DropinOptions): DropinComponent;
}
