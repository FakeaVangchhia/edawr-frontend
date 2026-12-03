'use client';

/* eslint-disable @next/next/no-img-element -- Product and category images are
   served by the Django backend, and its hostname is only known at runtime from
   NEXT_PUBLIC_API_URL. next/image needs `remotePatterns` configured at build
   time, which would mean baking the API host into the bundle — the one thing
   `lib/api.ts` exists to avoid. Plain <img> it is. */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Banknote,
  Check,
  Crosshair,
  Loader2,
  MapPin,
  Pencil,
  Plus,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, SESSION_ENDED_TOAST_ID, assetUrl } from '@/lib/api';
import { addAddress, selectAddress, selectedAddress, toDeliveryAddress } from '@/lib/addresses';
import { clearCart } from '@/lib/cart-store';
import { DEFAULT_DELIVERY_TYPE, cashFee, hasTierChoice } from '@/lib/delivery';
import { formatMoney } from '@/lib/format';
import {
  GEOLOCATION_MESSAGES,
  distanceFromStore,
  isDeliverable,
  requestPosition,
  type Coordinates,
} from '@/lib/geolocation';
import { clearCheckoutAttempt } from '@/lib/checkout-attempt';
import { saveProfile } from '@/lib/profile';
import { recentOrdersArePersisted, rememberOrder } from '@/lib/recent-orders';
import { PaymentDismissed, payWithRazorpay } from '@/lib/razorpay';
import { placeOrder, verifyPayment } from '@/lib/store-api';
import { checkoutBlocked, flaggedItems, parseUnavailable } from '@/lib/unavailable';
import { isValidAddress, isValidIndianMobile, isValidName } from '@/lib/validation';
import {
  BillLines,
  DeliveryTierPicker,
  MinimumOrderNotice,
} from '@/components/BasketSummary';
import { ImageFallback } from '@/components/ProductCard';
import { Skeleton } from '@/components/ui/skeleton';
import { TextField } from '@/components/ui/TextField';
import { useAddressBook, useCart, useProfile, useSession, useStoreConfig } from '@/hooks/useStoreData';
import { useDraft } from '@/hooks/useDraft';
import { useQuote } from '@/hooks/useQuote';
import { cn } from '@/lib/utils';
import type { DeliveryType, PaymentMethod, UnavailableItem } from '@/types';

/**
 * Confirm and place the order, in three steps: where it goes, how it is paid
 * for, and one last look before it is placed.
 *
 * Three things this page deliberately does not do:
 *
 * **It sends no money.** The request body carries product ids, quantities, the
 * customer's details, a tier key and a payment method — no price, no fee, no
 * total. The server computes every figure from its own catalogue, including
 * the cash-on-delivery fee. A checkout that posted a total would be a checkout
 * where the customer names their own price.
 *
 * **It offers no payment methods it cannot honour.** Cash on delivery always;
 * UPI only when `/api/store/config` says `online_payments`, which the server
 * sets only once its Razorpay keys exist. The "+₹10" beside cash is the
 * config's own figure, and the total on the confirm step is a quote for the
 * method actually chosen — the client never adds the fee itself.
 *
 * **Paying by UPI places the order first.** The server creates it as
 * `Awaiting payment` (holding the stock) and returns Razorpay Checkout options;
 * this page opens Checkout and hands the result to `verifyPayment`, which has
 * the server ask Razorpay what was really paid. Closing the window does not
 * lose the order — the tracking page offers "Pay now" until it expires.
 */

type Step = 'address' | 'payment' | 'review';

const STEPS: readonly { key: Step; label: string }[] = [
  { key: 'address', label: 'Address' },
  { key: 'payment', label: 'Payment' },
  { key: 'review', label: 'Confirm' },
];

const STEP_INTRO: Record<Step, string> = {
  address: 'Where should the rider bring it?',
  payment: 'Pay by UPI now, or in cash at your door.',
  review: 'One last look. Your order leaves the store the moment you confirm.',
};

function stepIndex(step: string | null): number {
  const found = STEPS.findIndex((entry) => entry.key === step);
  return found === -1 ? 0 : found;
}

/**
 * Move to a step by pushing it onto the browser's history.
 *
 * `window.history.pushState` rather than `router.push`: Next keeps
 * `useSearchParams` in step with it without re-rendering the route, so the
 * form keeps everything typed into it — and the phone's back button, which is
 * how most customers here go back, returns to the previous step instead of
 * leaving checkout altogether. The `tier` the cart put on the URL rides along.
 */
function pushStep(step: Step): void {
  const url = new URL(window.location.href);
  if (step === 'address') url.searchParams.delete('step');
  else url.searchParams.set('step', step);
  window.history.pushState(null, '', url.toString());
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

interface FieldErrors {
  name?: string;
  phone?: string;
  address?: string;
}

/**
 * The fields, top to bottom, which is the order errors are reported in.
 *
 * Doubles as the id of each input, so `focusField` can find the one to jump to
 * without a ref per field threaded through `Field`.
 *
 * Typed as `keyof FieldErrors` so a field added to that interface and forgotten
 * here is a type error rather than a silent one. It is only ever used to *pick
 * what to focus*, never to decide whether the form is valid — see `validate`.
 */
const FIELD_ORDER: readonly (keyof FieldErrors)[] = [
  'name',
  'phone',
  'address',
];

/**
 * Send the customer to the first thing they need to fix.
 *
 * Without this, a failed validation was close to silent. The submit button on a
 * phone is a fixed bar at the bottom of the viewport, and the field it is
 * complaining about — usually the name, the very first one — is a full screen
 * above it. Tapping the button marked a box in red that the customer could not
 * see, and from where they were sitting nothing happened at all.
 *
 * Scroll first and focus with `preventScroll`, rather than letting focus do the
 * scrolling: the header is `sticky top-0`, so the browser's own "just barely on
 * screen" position puts the field underneath it.
 */
function focusField(key: keyof FieldErrors): void {
  const element = document.getElementById(key);
  if (!element) return;
  element.scrollIntoView({ block: 'center', behavior: 'smooth' });
  element.focus({ preventScroll: true });
}

/**
 * `+919812345678` as `9812345678`, for a field a customer types by hand.
 *
 * The account stores the normalised form; the server normalises whatever comes
 * back, so showing the local ten digits costs nothing and reads like a phone
 * number rather than like a database row.
 */
function localPhone(stored: string | undefined): string {
  if (!stored) return '';
  const digits = stored.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** Where the customer is, and which earlier steps they can jump back to. */
function StepIndicator({
  current,
  reached,
  onSelect,
  disabled,
}: {
  current: number;
  reached: number;
  onSelect: (step: Step) => void;
  disabled: boolean;
}) {
  // The connectors flex to whatever width is left, so three steps fit a 360px
  // phone; below 380px only the current step keeps its label, which still
  // fits a 320px one. Fixed-width connectors overflowed the gutter at 400px.
  return (
    <ol className="mt-6 flex max-w-md items-center text-sm" aria-label="Checkout steps">
      {STEPS.map((entry, index) => {
        const done = index < current;
        const active = index === current;
        // Any step already reached is a link back, forwards included: someone
        // who went back to fix their address can return to the confirm step
        // without re-choosing how to pay.
        const reachable = index <= reached && !active && !disabled;
        return (
          <li key={entry.key} className={cn('flex items-center', index > 0 && 'flex-1')}>
            {index > 0 && (
              <span
                aria-hidden
                className={cn(
                  'mx-1.5 h-px min-w-3 flex-1',
                  index <= current ? 'bg-primary' : 'bg-border',
                )}
              />
            )}
            <button
              type="button"
              onClick={() => onSelect(entry.key)}
              disabled={!reachable}
              aria-current={active ? 'step' : undefined}
              aria-label={`Step ${index + 1}: ${entry.label}`}
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 rounded-full py-1 pr-2 pl-0.5 font-medium whitespace-nowrap transition-colors',
                active ? 'text-foreground' : 'text-muted-foreground',
                reachable && 'hover:bg-surface hover:text-foreground',
              )}
            >
              <span
                className={cn(
                  'num grid size-6 shrink-0 place-items-center rounded-full border text-xs',
                  active && 'border-primary bg-primary text-primary-foreground',
                  done && 'border-primary bg-secondary text-foreground',
                  !active && !done && 'border-border',
                )}
              >
                {done ? <Check className="size-3.5" aria-hidden /> : index + 1}
              </span>
              <span className={cn(!active && 'hidden min-[380px]:inline')}>{entry.label}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** One tappable payment method. A radio in behaviour, a card in looks. */
function PaymentOption({
  selected,
  onSelect,
  disabled,
  icon,
  title,
  note,
  badge,
}: {
  selected: boolean;
  onSelect: () => void;
  disabled: boolean;
  icon: ReactNode;
  title: string;
  note: string;
  badge?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      disabled={disabled}
      className={cn(
        'flex w-full items-center gap-3 rounded-3xl border p-4 text-left transition-colors duration-200',
        selected ? 'border-primary bg-surface' : 'border-border/70 hover:bg-surface/60',
        disabled && 'opacity-60',
      )}
    >
      <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-amber-soft">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">{title}</span>
          {badge}
        </span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{note}</span>
      </span>
      <span
        aria-hidden
        className={cn(
          'grid size-5 shrink-0 place-items-center rounded-full border',
          selected ? 'border-primary bg-primary text-primary-foreground' : 'border-border',
        )}
      >
        {selected && <Check className="size-3" />}
      </span>
    </button>
  );
}

/** A small pill beside a payment option's title. */
function Badge({ tone, children }: { tone: 'good' | 'neutral'; children: ReactNode }) {
  return (
    <span
      className={cn(
        'num rounded-full px-2 py-0.5 text-[11px] font-semibold',
        tone === 'good' ? 'bg-secondary text-foreground' : 'bg-amber-soft text-amber-foreground',
      )}
    >
      {children}
    </span>
  );
}

/** A summary block on the confirm step, with a way back to change it. */
function ReviewBlock({
  title,
  onChange,
  disabled,
  children,
}: {
  title: string;
  onChange: () => void;
  disabled: boolean;
  children: ReactNode;
}) {
  return (
    <div className="rounded-3xl bg-surface p-5">
      <div className="flex items-center justify-between gap-4">
        <h3 className="text-sm font-semibold">{title}</h3>
        <button
          type="button"
          onClick={onChange}
          disabled={disabled}
          className="inline-flex items-center gap-1 text-sm font-medium underline-offset-4 hover:underline disabled:pointer-events-none disabled:opacity-60"
        >
          <Pencil className="size-3.5" aria-hidden />
          Change
        </button>
      </div>
      <div className="mt-2 space-y-1 text-sm text-muted-foreground">{children}</div>
    </div>
  );
}

export function CheckoutPage() {
  const router = useRouter();
  const params = useSearchParams();
  const { lines, hydrated } = useCart();
  const config = useStoreConfig();
  const book = useAddressBook();
  const profile = useProfile();
  const session = useSession();

  // The tier is carried from the cart so the customer is not silently moved to
  // a different speed — and re-validated, because a URL is user input.
  const requested = params.get('tier');
  const initialTier: DeliveryType =
    requested === 'instant' || requested === 'slow' ? requested : DEFAULT_DELIVERY_TYPE;

  // The address book and the profile are both localStorage-backed, so both are
  // empty on the first render and real one tick later. Every field seeded from
  // them is therefore *derived* from them — `useState(profile.name)` captured
  // the empty value and never let go of it, which is why the remembered name
  // and number never appeared here.
  const saved = selectedAddress(book);
  const savedAddress = saved ? toDeliveryAddress(saved) : '';
  const savedLandmark = saved?.landmark ?? '';

  const [deliveryType, setDeliveryType] = useState<DeliveryType>(initialTier);
  // The account first, the device-local profile second. `useDraft` is built
  // for exactly this — a source that arrives a tick after the first render —
  // so a signed-in customer sees their own details rather than two blank
  // boxes followed by a flash of them.
  const [name, setName] = useDraft(session?.name || profile.name);
  const [phone, setPhone] = useDraft(localPhone(session?.phone) || profile.phone);

  const [address, setAddress, resetAddress] = useDraft(savedAddress);
  const [landmark, setLandmark, resetLandmark] = useDraft(savedLandmark);
  const [notes, setNotes] = useState('');
  // UPI is selected first wherever it is offered: it is the cheaper option
  // and needs nothing at the door. `paymentMethod` below falls back to cash
  // whenever the server is not offering UPI, whatever this says.
  const [paymentChoice, setPaymentChoice] = useState<PaymentMethod>('online');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [isPlacing, setIsPlacing] = useState(false);
  const [failure, setFailure] = useState('');
  const [unavailable, setUnavailable] = useState<UnavailableItem[]>([]);

  // The furthest step this visit has legitimately reached. The URL says which
  // step to show, but a URL is user input: a reload, or a pasted link, landing
  // on `?step=review` has confirmed nothing, so the step shown is capped here.
  const [reached, setReached] = useState(0);

  // The customer's position, if they chose to share it. `null` is a supported
  // final state, not a pending one — see lib/geolocation.ts.
  const [coords, setCoords] = useState<Coordinates | null>(null);
  const [isLocating, setIsLocating] = useState(false);
  const [locationNote, setLocationNote] = useState('');

  // **Checkout needs an account** — the server refuses an order without one
  // (401). Signed out, or signed out mid-visit by an expired session, the
  // customer is sent to sign in and brought back here with the same tier; the
  // basket lives in this browser, so nothing is lost on the way.
  //
  // `hydrated` is what makes `session` trustworthy: until it flips, every
  // localStorage-backed hook is still reading its server snapshot, and a
  // signed-in customer would be bounced to sign-in on the first frame.
  const signInHref = `/signin?next=${encodeURIComponent(`/checkout?tier=${deliveryType}`)}`;
  const signedOut = hydrated && !session;
  useEffect(() => {
    if (signedOut) router.replace(signInHref);
  }, [signedOut, signInHref, router]);

  // Guards the state writes after `await placeOrder`. The 409 path calls
  // `setUnavailable` and `setFailure` after a round trip the customer may have
  // navigated away from, and React drops those writes on an unmounted tree —
  // taking the backend's actual sentence ("Some items are no longer available:
  // Amul Taaza Milk.") with them.
  const mounted = useRef(true);

  // A field to focus once the address step is on screen. Set when a later
  // step finds a problem: the field does not exist until React has rendered
  // the step it lives on, so focusing it has to wait for that commit.
  const focusAfterStep = useRef<keyof FieldErrors | null>(null);

  // Flips on unmount, and every state write after an `await` below is guarded by
  // it. Declared above the early returns because hooks cannot be conditional.
  //
  // `mounted` starts true rather than being set in the effect: React 19 in
  // StrictMode mounts, unmounts and remounts, and an effect that only ever sets
  // `true` on mount would leave the ref false through the second render.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A step on the URL at first load is left over from an earlier visit — a
  // reload, or the back button from the order page. Nothing has been
  // confirmed yet, so start at the address and drop the stale step, or the
  // forward button would later lead somewhere this visit never went.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('step')) {
      url.searchParams.delete('step');
      window.history.replaceState(null, '', url.toString());
    }
  }, []);

  const outsideArea = isDeliverable(coords, config) === false;
  const distanceKm = distanceFromStore(coords, config);
  // `is_open` is false while the shop is shut or a manager has paused orders.
  // Checked here as well as on the cart because a customer can sit on this page
  // through a closing time, and because the server will refuse anyway — this is
  // what stops them finding that out after filling in the whole form.
  const storeClosed = config ? !config.is_open : false;
  // Read the config every render rather than trusting the stored choice: if the
  // server switches online payment off mid-session, this falls back to cash
  // instead of submitting a method that would be refused.
  const onlineAvailable = Boolean(config?.online_payments);
  const paymentMethod: PaymentMethod = onlineAvailable ? paymentChoice : 'cod';
  // The config's figure, for the "+₹10" label only. What is charged is the
  // quote below, priced by the server for whichever method is selected.
  const codFee = cashFee(config);

  const { quote, isLoading, error } = useQuote(lines, deliveryType, paymentMethod, hydrated);

  const current = Math.min(stepIndex(params.get('step')), reached);
  const step = STEPS[current].key;

  useEffect(() => {
    if (step !== 'address' || !focusAfterStep.current) return;
    focusField(focusAfterStep.current);
    focusAfterStep.current = null;
  }, [step]);

  if (!hydrated) return <CheckoutSkeleton />;

  // Shown for the moment before the redirect above lands — and as a working
  // link if it does not.
  if (signedOut) {
    return (
      <div className="container-page py-20 text-center lg:py-28">
        <h1 className="text-2xl font-semibold">Sign in to place your order</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Your basket is saved. Sign in, or create an account with your mobile number, and
          you will come straight back here.
        </p>
        <Link
          href={signInHref}
          className="mt-8 inline-flex h-12 items-center rounded-full bg-primary px-7 text-sm font-semibold text-primary-foreground"
        >
          Sign in
        </Link>
      </div>
    );
  }

  if (lines.length === 0 && !isPlacing) {
    return (
      <div className="container-page py-20 text-center lg:py-28">
        <h1 className="text-2xl font-semibold">Nothing to check out</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Your basket is empty, so there is no order to place yet.
        </p>
        <Link
          href="/products"
          className="mt-8 inline-flex h-12 items-center rounded-full bg-primary px-7 text-sm font-semibold text-primary-foreground transition-all duration-300 ease-[var(--ease-apple)] hover:-translate-y-0.5 hover:shadow-lift"
        >
          Start shopping
        </Link>
      </div>
    );
  }

  // True once the customer has taken the field over, which is tracked rather
  // than inferred from emptiness. Falling back whenever the box was empty meant
  // a saved address could not be cleared: deleting the last character refilled
  // it, so anyone delivering somewhere else had to leave a stray character in.
  const addressOverridden = address !== savedAddress;

  const validate = (): boolean => {
    const next: FieldErrors = {};
    if (!isValidName(name)) {
      next.name = 'Enter the name the rider should ask for.';
    }
    if (!isValidIndianMobile(phone)) {
      next.phone = 'Enter a 10-digit mobile number, like 98123 45678.';
    }
    if (!isValidAddress(address)) {
      next.address = 'Enter a full address a rider could actually find.';
    }
    setErrors(next);

    // Report the topmost problem by taking the customer to it. Everything else
    // stays marked, so fixing this one and submitting again lands on the next.
    // Every field lives on the address step, so a problem found from a later
    // step goes back there first.
    const first = FIELD_ORDER.find((key) => next[key]);
    if (first) {
      if (step === 'address') {
        focusField(first);
      } else {
        focusAfterStep.current = first;
        pushStep('address');
      }
    }

    // Validity is the *count of errors*, not "did FIELD_ORDER match one". A new
    // key added to `FieldErrors` and not to `FIELD_ORDER` would otherwise leave
    // this returning true with an error populated, and place the order with an
    // invalid field — which TypeScript could not catch. The list above decides
    // only where to send the customer.
    return Object.keys(next).length === 0;
  };

  const goTo = (target: Step) => {
    if (target === step) return;
    pushStep(target);
  };

  /** The primary button's job on each step: confirm it and move on. */
  const advance = () => {
    if (isPlacing) return;
    setFailure('');
    if (step === 'address') {
      if (!validate()) return;
      setReached((furthest) => Math.max(furthest, 1));
      pushStep('payment');
      return;
    }
    if (step === 'payment') {
      setReached((furthest) => Math.max(furthest, 2));
      pushStep('review');
      return;
    }
    void submit();
  };

  const locate = async () => {
    if (isLocating) return;
    setIsLocating(true);
    setLocationNote('');

    const { coords: found, failure: why } = await requestPosition();
    if (!mounted.current) return;

    if (found) {
      setCoords(found);
      setLocationNote('');
    } else if (why) {
      // Never an error state. The address field is the real input and this is a
      // hint layered on it, so the copy says so rather than demanding a retry.
      setLocationNote(GEOLOCATION_MESSAGES[why]);
    }
    setIsLocating(false);
  };

  const submit = async () => {
    if (isPlacing) return;
    setFailure('');
    setUnavailable([]);
    // Again, here: the fields can be edited after the address step was passed
    // (the browser's forward button returns to Confirm without re-checking).
    if (!validate()) return;

    setIsPlacing(true);
    try {
      const order = await placeOrder(
        lines,
        {
          customer_name: name.trim(),
          customer_phone: phone.trim(),
          customer_address: address.trim(),
          customer_landmark: landmark.trim(),
          delivery_notes: notes.trim(),
          // Sent as a pair or not at all: the server rejects half a position,
          // because latitude without longitude is a client bug rather than a
          // partial answer.
          ...(coords
            ? {
                customer_latitude: coords.latitude,
                customer_longitude: coords.longitude,
              }
            : {}),
        },
        deliveryType,
        paymentMethod,
      );

      // Remember the token before anything else: the account's order list finds
      // it too, but this browser's recent-orders list is what shows it at once.
      rememberOrder({
        token: order.tracking_token,
        orderId: order.id,
        placedAt: order.created_at,
        total: order.grand_total,
        itemCount: order.items.length,
      });
      saveProfile({ name: name.trim(), phone: phone.trim() });

      // The idempotency key has been redeemed. Leaving it in storage means the
      // next checkout's first act is reading a spent one, and a used key
      // lingering in a customer's browser is exactly what confuses whoever is
      // later debugging a duplicate order.
      clearCheckoutAttempt();

      // An online order exists now and holds its stock; take the money. Every
      // outcome below ends on the tracking page, which shows the truth from the
      // server — this block only decides what to say on the way there.
      if (order.payment) {
        try {
          const success = await payWithRazorpay(order.payment);
          await verifyPayment(order.tracking_token, success);
          toast.success('Payment received', {
            description: `Order placed — arriving in about ${order.promised_minutes} minutes`,
          });
        } catch (paymentError) {
          if (paymentError instanceof PaymentDismissed) {
            toast('Your order is waiting for payment', {
              description: 'Pay from the order page, or it will be cancelled automatically.',
            });
          } else if (paymentError instanceof ApiError) {
            // Razorpay said yes but our server could not confirm it yet (a
            // dropped connection, usually). The webhook and the expiry sweep
            // both ask Razorpay directly, so a real payment is not lost.
            toast('Confirming your payment', {
              description: 'This can take a minute. The order page will update by itself.',
            });
          } else {
            toast.error('Payment could not start', {
              description:
                paymentError instanceof Error
                  ? paymentError.message
                  : 'Try again from the order page.',
            });
          }
        }
        router.push(`/order/${order.tracking_token}`);
        clearCart();
        return;
      }

      // Private browsing and a full quota both make the write throw, and the
      // order then looks remembered until the next reload loses it. The
      // customer's only other copy of the token is the URL they are about to be
      // sent to, so this is the one moment they can be told to keep it.
      toast.success('Order placed', {
        description: recentOrdersArePersisted()
          ? `Arriving in about ${order.promised_minutes} minutes`
          : 'Save this page — this browser cannot remember your order.',
      });
      // `isPlacing` stays true from here: emptying the basket would otherwise
      // re-render this page through the `lines.length === 0` branch above, and
      // the customer would see "Nothing to check out" flash over a successful
      // order while the router was still working. That branch checks the flag.
      router.push(`/order/${order.tracking_token}`);
      clearCart();
    } catch (caught: unknown) {
      if (!mounted.current) return;

      // The session ran out between opening checkout and placing the order.
      // `api.ts` has cleared it, so the sign-in gate above takes over on the
      // next render; this only says why the page is changing — in place of the
      // generic "You have been signed out." the interceptor just showed, which
      // is why it shares that toast's id rather than stacking under it.
      if (caught instanceof ApiError && caught.isUnauthenticated) {
        toast.error('Sign in to place your order', {
          id: SESSION_ENDED_TOAST_ID,
          description: 'Your basket is saved — you will come back here.',
        });
        setIsPlacing(false);
        return;
      }

      // A 409 means the catalogue moved under a basket that was valid when it
      // was built. Naming the exact rows is the difference between a customer
      // fixing it in one tap and a customer giving up.
      if (caught instanceof ApiError && caught.isConflict) {
        setUnavailable(parseUnavailable(caught.payload.unavailable));
        setFailure(caught.message);
      } else {
        setFailure(
          caught instanceof Error ? caught.message : 'We could not place your order just now.',
        );
      }
      setIsPlacing(false);
    }
  };

  const flagged = flaggedItems(unavailable, quote);
  const blocked = checkoutBlocked({ quote, flagged, storeClosed, outsideArea });

  // The confirm step's quote must be for the method on screen. `useQuote`
  // already discards an answer for another method, so a mismatch here is an
  // older API that does not echo the method — accepted, because it priced
  // cash and UPI the same.
  const quotedForMethod =
    quote !== null && (quote.payment_method === undefined || quote.payment_method === paymentMethod);

  const total =
    !storeClosed && quote && quotedForMethod && flagged.length === 0 ? (
      <span className="num">{formatMoney(quote.grand_total)}</span>
    ) : null;

  const actionLabel: ReactNode = isPlacing ? (
    paymentMethod === 'online' ? (
      'Opening UPI…'
    ) : (
      'Placing order…'
    )
  ) : storeClosed ? (
    'Store closed'
  ) : step === 'address' ? (
    'Continue to payment'
  ) : step === 'payment' ? (
    'Review order'
  ) : paymentMethod === 'online' ? (
    total ? (
      <>Pay {total} by UPI</>
    ) : (
      'Pay by UPI'
    )
  ) : (
    <>Place order{total ? <> · {total}</> : null}</>
  );

  // The final button needs a priced, unblocked basket for the method on
  // screen. The two before it need only what is already known to stop the
  // order — closed, unavailable rows, outside the area, under the minimum — and
  // not a quote: a slow quote must not hold someone on the address step, and
  // the reason for any refusal is beside the button either way.
  const knownBlock =
    storeClosed ||
    flagged.length > 0 ||
    outsideArea ||
    (quote !== null && !quote.meets_minimum);
  const actionDisabled =
    isPlacing ||
    (step === 'review' ? blocked || isLoading || !quotedForMethod : knownBlock);

  const fullAddress = [address.trim(), landmark.trim() && `Landmark: ${landmark.trim()}`]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="container-page py-8 pb-24 lg:py-12 lg:pb-12">
      <h1 className="text-3xl font-semibold lg:text-5xl">Checkout</h1>
      <p className="mt-2 text-muted-foreground">{STEP_INTRO[step]}</p>

      <StepIndicator current={current} reached={reached} onSelect={goTo} disabled={isPlacing} />

      {/*
        A real form, which it was not.

        Every field was a bare input and both buttons were `type="button"`, so
        pressing Enter anywhere in the checkout did nothing at all — and a phone
        keyboard showed a "return" key rather than "Go", because the browser had
        no form to know it could submit. Wrapping it also lets the browser treat
        name, phone and address as one address block for autofill instead of
        three unrelated boxes. Submitting moves to the next step; only on the
        last one does it place the order.

        `noValidate` because the messages here are written for a customer and
        `validate()` reports them all at once; the browser's own bubble shows
        one at a time and cannot say "a 10-digit mobile number, like 98123
        45678".

        The mobile action bar is a fixed element outside this element, so it
        submits by `form="checkout-form"` rather than by nesting.
      */}
      <form
        id="checkout-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          advance();
        }}
        className="mt-8 grid gap-8 lg:grid-cols-[1fr_380px] lg:gap-12"
      >
        <div className="space-y-6">
          {step === 'address' && (
            <section className="rounded-4xl border border-border/70 p-6" aria-labelledby="step-address">
              <div className="flex items-center justify-between gap-4">
                <h2 id="step-address" className="text-lg font-semibold">
                  Confirm delivery address
                </h2>
                <Link
                  href="/addresses"
                  className="inline-flex items-center gap-1 text-sm font-medium underline-offset-4 hover:underline"
                >
                  <Plus className="size-3.5" aria-hidden />
                  Manage
                </Link>
              </div>

              {book.entries.length > 0 && (
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  {book.entries.map((entry) => {
                    const active = entry.id === saved?.id && !addressOverridden;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => {
                          selectAddress(entry.id);
                          resetAddress();
                          resetLandmark();
                          setErrors((existing) => ({ ...existing, address: undefined }));
                        }}
                        aria-pressed={active}
                        className={cn(
                          'rounded-3xl border p-4 text-left transition-all duration-300 ease-[var(--ease-apple)]',
                          active
                            ? 'border-primary bg-secondary'
                            : 'border-border/70 hover:border-primary/25 hover:bg-surface',
                        )}
                      >
                        <span className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold">{entry.label}</span>
                          {active && (
                            <span className="grid size-5 shrink-0 place-items-center rounded-full bg-primary">
                              <Check className="size-3 text-primary-foreground" aria-hidden />
                            </span>
                          )}
                        </span>
                        <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                          {toDeliveryAddress(entry)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <TextField
                  id="name"
                  label="Your name"
                  value={name}
                  onChange={(value) => {
                    setName(value);
                    setErrors((existing) => ({ ...existing, name: undefined }));
                  }}
                  placeholder="Who should the rider ask for?"
                  error={errors.name}
                  autoComplete="name"
                />
                <TextField
                  id="phone"
                  label="Mobile number"
                  value={phone}
                  onChange={(value) => {
                    setPhone(value);
                    setErrors((existing) => ({ ...existing, phone: undefined }));
                  }}
                  placeholder="98123 45678"
                  error={errors.phone}
                  inputMode="tel"
                  autoComplete="tel"
                />
              </div>

              <div className="mt-4">
                <TextField
                  id="address"
                  label="Delivery address"
                  value={address}
                  onChange={(value) => {
                    setAddress(value);
                    setErrors((existing) => ({ ...existing, address: undefined }));
                  }}
                  placeholder="House, street, locality"
                  error={errors.address}
                  autoComplete="street-address"
                />
              </div>

              <div className="mt-4 rounded-3xl bg-surface p-4">
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={locate}
                    disabled={isLocating || isPlacing}
                    className="inline-flex h-10 items-center gap-2 rounded-full border border-border px-4 text-sm font-semibold transition-colors hover:bg-background disabled:pointer-events-none disabled:opacity-60"
                  >
                    {isLocating ? (
                      <Loader2 className="size-4 animate-spin" aria-hidden />
                    ) : (
                      <Crosshair className="size-4" aria-hidden />
                    )}
                    {coords ? 'Update my location' : 'Share my location'}
                  </button>
                  <p className="text-xs text-muted-foreground">
                    Optional. It helps the rider find you and lets us check we
                    deliver to your area.
                  </p>
                </div>

                {/* Always mounted, text swapped. A conditionally rendered
                    aria-live region is inserted at the same moment its content
                    first changes, and most screen readers announce nothing at
                    all — the region has to already exist to be watched. */}
                <p
                  role="status"
                  aria-live="polite"
                  className={cn(
                    'mt-2 min-h-4 text-xs',
                    outsideArea ? 'font-medium text-destructive' : 'text-muted-foreground',
                  )}
                >
                  {outsideArea
                    ? `That is about ${distanceKm} km from the store, outside the ${config?.delivery_radius_km} km delivery area.`
                    : coords
                      ? `Location shared${distanceKm !== null ? ` · ${distanceKm} km from the store` : ''}.`
                      : locationNote}
                </p>
              </div>

              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <TextField
                  id="landmark"
                  label="Landmark (optional)"
                  value={landmark}
                  onChange={setLandmark}
                  placeholder="Near the church, opposite the bank"
                  onEnter={() => document.getElementById('notes')?.focus()}
                />
                <TextField
                  id="notes"
                  label="Note for the rider (optional)"
                  value={notes}
                  onChange={setNotes}
                  placeholder="Gate code, or where to leave it"
                  // The last field. Enter dismisses the keyboard rather than
                  // moving on; the action bar is then in plain sight.
                  onEnter={() => document.getElementById('notes')?.blur()}
                />
              </div>

              {book.entries.length === 0 && isValidAddress(address) && (
                <button
                  type="button"
                  onClick={() => {
                    addAddress({
                      label: 'Home',
                      line: address.trim(),
                      city: config?.store_city ?? '',
                      landmark: landmark.trim(),
                    });
                    toast.success('Address saved on this device');
                  }}
                  className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium underline-offset-4 hover:underline"
                >
                  <MapPin className="size-3.5" aria-hidden />
                  Save this address for next time
                </button>
              )}
            </section>
          )}

          {step === 'address' && hasTierChoice(config) && (
            <section className="rounded-4xl border border-border/70 p-6">
              <h2 className="text-lg font-semibold">Delivery speed</h2>
              <div className="mt-4">
                <DeliveryTierPicker
                  config={config}
                  quote={quote}
                  selected={deliveryType}
                  onSelect={setDeliveryType}
                  disabled={isPlacing}
                />
              </div>
            </section>
          )}

          {step === 'payment' && (
            <section className="rounded-4xl border border-border/70 p-6" aria-labelledby="step-payment">
              <h2 id="step-payment" className="text-lg font-semibold">
                Choose how to pay
              </h2>
              {onlineAvailable ? (
                <div role="radiogroup" aria-labelledby="step-payment" className="mt-4 grid gap-3">
                  <PaymentOption
                    selected={paymentMethod === 'online'}
                    onSelect={() => setPaymentChoice('online')}
                    disabled={isPlacing}
                    icon={<Smartphone className="size-5 text-primary" aria-hidden />}
                    title="UPI"
                    badge={codFee > 0 ? <Badge tone="good">No extra fee</Badge> : undefined}
                    note="Google Pay, PhonePe, Paytm or any UPI app. Cards and netbanking work too. Nothing to pay at the door."
                  />
                  <PaymentOption
                    selected={paymentMethod === 'cod'}
                    onSelect={() => setPaymentChoice('cod')}
                    disabled={isPlacing}
                    icon={<Banknote className="size-5 text-amber" aria-hidden />}
                    title="Cash on delivery"
                    badge={codFee > 0 ? <Badge tone="neutral">+{formatMoney(codFee)}</Badge> : undefined}
                    note={
                      codFee > 0
                        ? `Pay the rider when it arrives. A ${formatMoney(codFee)} cash handling fee is added to the bill.`
                        : 'Pay the rider when it arrives.'
                    }
                  />
                </div>
              ) : (
                <div className="mt-4 flex items-center gap-3 rounded-3xl bg-surface p-4">
                  <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-amber-soft">
                    <Banknote className="size-5 text-amber" aria-hidden />
                  </span>
                  <span>
                    <span className="block text-sm font-semibold">Cash on delivery</span>
                    <span className="block text-xs text-muted-foreground">
                      Pay the rider at your door. It is the only method this store takes today.
                    </span>
                  </span>
                </div>
              )}
              {onlineAvailable && (
                <p className="mt-4 flex items-start gap-2 text-xs text-muted-foreground">
                  <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  UPI payments are handled by Razorpay. We never see your UPI PIN or card
                  details, and the order is only confirmed once Razorpay tells us the money
                  arrived.
                </p>
              )}
            </section>
          )}

          {step === 'review' && (
            <section className="rounded-4xl border border-border/70 p-6" aria-labelledby="step-review">
              <h2 id="step-review" className="text-lg font-semibold">
                Confirm your order
              </h2>
              <div className="mt-4 space-y-3">
                <ReviewBlock title="Delivering to" onChange={() => goTo('address')} disabled={isPlacing}>
                  <p className="font-medium text-foreground">
                    {name.trim()} · <span className="num">{phone.trim()}</span>
                  </p>
                  <p>{fullAddress}</p>
                  {notes.trim() && <p>Note: {notes.trim()}</p>}
                  {coords && <p>Location shared with the rider.</p>}
                </ReviewBlock>

                <ReviewBlock title="Paying by" onChange={() => goTo('payment')} disabled={isPlacing}>
                  {paymentMethod === 'online' ? (
                    <p>
                      <span className="font-medium text-foreground">UPI</span> — you pay{' '}
                      {total ?? 'the total'} in the next screen, with any UPI app.
                    </p>
                  ) : (
                    <p>
                      <span className="font-medium text-foreground">Cash on delivery</span> — have{' '}
                      {total ?? 'the total'} ready for the rider
                      {quote?.cod_fee ? (
                        <>
                          , including the <span className="num">{formatMoney(quote.cod_fee)}</span>{' '}
                          cash handling fee
                        </>
                      ) : null}
                      .
                    </p>
                  )}
                </ReviewBlock>
              </div>
            </section>
          )}
        </div>

        <aside className="lg:sticky lg:top-24 lg:self-start">
          <div className="space-y-6 rounded-4xl border border-border/70 p-6">
            <div>
              <h2 className="text-lg font-semibold">Your order</h2>
              <ul className="mt-4 space-y-3">
                {lines.map((line) => {
                  const image = assetUrl(line.product.image_url);
                  const problem = flagged.find((item) => item.product_id === line.product.id);
                  return (
                    <li
                      key={line.product.id}
                      className={cn(
                        'flex items-center gap-3 rounded-2xl',
                        problem && 'bg-destructive-soft p-2',
                      )}
                    >
                      {image ? (
                        <img
                          src={image}
                          alt=""
                          loading="lazy"
                          width={100}
                          height={100}
                          className="size-11 shrink-0 rounded-xl bg-surface object-cover"
                        />
                      ) : (
                        <ImageFallback
                          name={line.product.name}
                          className="size-11 shrink-0 rounded-xl"
                        />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">
                          {line.product.name}
                        </span>
                        <span className="num block text-xs text-muted-foreground">
                          Qty {line.quantity} · {formatMoney(line.product.price)}
                        </span>
                        {problem && (
                          <span className="block text-xs font-medium text-destructive">
                            {problem.reason}
                          </span>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="border-t pt-6">
              <BillLines quote={quote} />
              <p className="mt-3 text-xs text-muted-foreground">
                {paymentMethod === 'online'
                  ? 'Paying by UPI.'
                  : onlineAvailable
                    ? 'Paying cash on delivery.'
                    : 'Cash on delivery.'}
              </p>
              {isLoading && (
                <p className="animate-pulse-soft mt-3 text-xs text-muted-foreground">
                  Pricing your basket…
                </p>
              )}
              {error && <p className="mt-3 text-xs text-destructive">{error}</p>}
            </div>

            <MinimumOrderNotice quote={quote} config={config} />

            {storeClosed && (
              <div
                role="status"
                className="rounded-2xl bg-amber-soft px-4 py-3 text-sm text-amber"
              >
                <p className="font-semibold">The store is closed</p>
                {/* The server's own sentence, so what is shown here and what
                    checkout would refuse with cannot drift apart. */}
                <p className="mt-1">{config?.closed_reason}</p>
                <p className="mt-1 text-xs">
                  Your basket is saved. Come back when we open and it will still
                  be here.
                </p>
              </div>
            )}

            {/* Shown for the quote's list too, not only after a refused
                checkout: the button is already disabled by then, and a
                disabled button with no reason beside it reads as broken. */}
            {(failure || flagged.length > 0) && (
              <div className="rounded-2xl bg-destructive-soft px-4 py-3 text-sm text-destructive">
                <p>{failure || 'Some items in your basket are no longer available.'}</p>
                {flagged.length > 0 && (
                  <Link href="/cart" className="mt-2 inline-block font-semibold underline">
                    Fix your basket
                  </Link>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={actionDisabled}
              className="hidden h-13 w-full items-center justify-center gap-2 rounded-full bg-primary text-base font-semibold text-primary-foreground transition-all duration-300 ease-[var(--ease-apple)] hover:-translate-y-0.5 hover:shadow-lift disabled:pointer-events-none disabled:opacity-60 lg:flex"
            >
              {isPlacing && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {actionLabel}
            </button>
          </div>
        </aside>
      </form>

      <div className="fixed inset-x-0 bottom-[var(--tabbar-height)] z-30 border-t border-border/70 bg-background/92 px-5 py-3 backdrop-blur-xl lg:hidden">
        <button
          type="submit"
          form="checkout-form"
          disabled={actionDisabled}
          className="flex h-13 w-full items-center justify-center gap-2 rounded-full bg-primary text-base font-semibold text-primary-foreground transition-transform duration-300 ease-[var(--ease-apple)] active:scale-[0.99] disabled:pointer-events-none disabled:opacity-60"
        >
          {isPlacing && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {actionLabel}
        </button>
      </div>
    </div>
  );
}

function CheckoutSkeleton() {
  return (
    <div className="container-page py-8 lg:py-12">
      <Skeleton className="h-12 w-52 rounded-2xl" />
      <Skeleton className="mt-6 h-8 w-80 rounded-full" />
      <div className="mt-8 grid gap-8 lg:grid-cols-[1fr_380px] lg:gap-12">
        <div className="space-y-6">
          <Skeleton className="h-80 rounded-4xl" />
          <Skeleton className="h-40 rounded-4xl" />
        </div>
        <Skeleton className="h-96 rounded-4xl" />
      </div>
    </div>
  );
}
