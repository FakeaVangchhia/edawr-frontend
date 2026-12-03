import type { PaymentOptions, PaymentSuccess } from '@/types';

/**
 * Razorpay Checkout, loaded on demand and wrapped in a promise.
 *
 * The script is injected only when a customer actually chooses to pay online,
 * so nobody paying cash downloads it. It is allowed by the CSP's
 * `'strict-dynamic'` (a script inserted by our own nonced bundle) and its
 * iframe by the `frame-src` entry in `src/proxy.ts`.
 *
 * **Nothing here decides that an order is paid.** A resolved promise means
 * Razorpay *says* the payment succeeded; `verifyPayment` then has the server
 * check that claim against Razorpay before the order moves. The amount comes
 * from the server's options and is passed straight through — never computed.
 */

const SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';

interface RazorpayInstance {
  open(): void;
  on(event: 'payment.failed', handler: (response: { error?: { description?: string } }) => void): void;
}

type RazorpayConstructor = new (options: Record<string, unknown>) => RazorpayInstance;

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

/** The customer closed the window without paying. Not an error to shout about. */
export class PaymentDismissed extends Error {
  constructor() {
    super('Payment was not completed.');
    this.name = 'PaymentDismissed';
  }
}

let loading: Promise<RazorpayConstructor> | null = null;

function loadCheckout(): Promise<RazorpayConstructor> {
  if (typeof window === 'undefined') return Promise.reject(new Error('Not in a browser.'));
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  if (loading) return loading;

  loading = new Promise<RazorpayConstructor>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      if (window.Razorpay) resolve(window.Razorpay);
      else reject(new Error('The payment window could not be loaded.'));
    };
    script.onerror = () => {
      // Allow a retry on the next tap; a flaky connection is the usual cause.
      loading = null;
      script.remove();
      reject(new Error('The payment window could not be loaded. Check your connection and try again.'));
    };
    document.body.appendChild(script);
  });
  return loading;
}

/**
 * Open Razorpay Checkout for one order. Resolves with the success report,
 * rejects with `PaymentDismissed` if the customer closes it, or with an Error
 * carrying Razorpay's own sentence if the payment fails outright.
 */
export async function payWithRazorpay(options: PaymentOptions): Promise<PaymentSuccess> {
  const Razorpay = await loadCheckout();

  return new Promise<PaymentSuccess>((resolve, reject) => {
    let settled = false;
    const instance = new Razorpay({
      key: options.key_id,
      order_id: options.razorpay_order_id,
      amount: options.amount,
      currency: options.currency,
      name: options.name,
      description: options.description,
      prefill: options.prefill,
      timeout: options.timeout,
      // The brand's Deep Navy, so the modal reads as part of the store.
      theme: { color: '#080E20' },
      // Retries inside the modal are fine; a failed attempt does not end it.
      retry: { enabled: true },
      // UPI at the top, because that is what the customer chose on our payment
      // step ("UPI"). `show_default_blocks` keeps Razorpay's own list of cards,
      // netbanking and wallets underneath, so someone without a UPI app on this
      // phone is not stuck. Only `{ method: 'upi' }`, with no flow named:
      // Razorpay picks intent or QR for the device, and the UPI Collect flow is
      // deprecated.
      config: {
        display: {
          blocks: {
            upi: { name: 'Pay by UPI', instruments: [{ method: 'upi' }] },
          },
          sequence: ['block.upi'],
          preferences: { show_default_blocks: true },
        },
      },
      handler: (response: PaymentSuccess) => {
        settled = true;
        resolve(response);
      },
      modal: {
        // Back button closes the modal on Android rather than leaving the page.
        handleback: true,
        ondismiss: () => {
          if (!settled) reject(new PaymentDismissed());
        },
      },
    });
    instance.open();
  });
}
