/**
 * Shapes returned by the Django API, as the storefront sees them.
 *
 * These are hand-written rather than generated, so the rule is: if you change a
 * serializer in `edawr-backend/api/serializers.py`, change the matching type
 * here in the same commit. Only the *public* shapes are here — the API's
 * `StoreProductSerializer`, never `ProductSerializer` with its cost price and
 * supplier; the console has its own types for those.
 */

/**
 * The public view of a product. Deliberately narrower: no cost price, no
 * supplier, no shelf location, and stock reduced to two booleans so the exact
 * inventory level is not published to competitors.
 */
export interface StoreProduct {
  id: number;
  name: string;
  category: string | null;
  brand: string | null;
  unit: string | null;
  price: number;
  mrp: number;
  description: string | null;
  image_url: string | null;
  in_stock: boolean;
  low_stock: boolean;
  discount_percent: number;
  /** Rupees off MRP, quantised by the server. 0 when there is no discount. */
  saving: number;
}

export interface StoreCategory {
  name: string;
  image_url: string | null;
  product_count: number;
}

/**
 * A banner on the home page, from `GET /api/store/promos`.
 *
 * Only what the storefront needs to draw it. Whether it is live was decided
 * server-side; the console's view of the same row carries the status and the
 * window, and this one deliberately does not.
 */
export interface StorePromo {
  id: number;
  title: string;
  subtitle: string | null;
  /** Relative `/uploads/<name>` path, or null for a banner that is title on navy. */
  image_url: string | null;
  /**
   * A path on this site, or one of the external destinations the API allows —
   * `https://`/`http://`, `tel:`, `mailto:`. Null means the full catalogue.
   * `lib/promo-link.ts` is what turns it into a destination and a button label.
   *
   * (This used to say the API refuses a URL. It did once; the allowlist in
   * `PromoSerializer.validate_link` replaced that, because a banner may
   * advertise something that is not a page of the shop.)
   */
  link: string | null;
}

/** Which delivery speed an order is on. Matches `Order.DELIVERY_TYPE_CHOICES`. */
export type DeliveryType = 'instant' | 'slow';

/**
 * One delivery speed, priced by the server.
 *
 * `fee` is here so the picker can show what each option costs without doing
 * arithmetic — the same reason `/api/store/quote` exists.
 */
export interface DeliveryTier {
  key: DeliveryType;
  label: string;
  fee: number;
  promise_minutes: number;
}

/** The store's own rules, so no fee or promise is hardcoded in the UI. */
export interface StoreConfig {
  store_name: string;
  store_city: string;
  /** Fastest first. */
  delivery_tiers: DeliveryTier[];
  free_delivery_above: number;
  handling_fee: number;
  min_order_value: number;
  /** The default tier's window — what the store promises when nobody has chosen. */
  promise_minutes: number;
  /** The default tier's fee. Prefer reading `delivery_tiers`. */
  delivery_fee: number;

  /**
   * Whether the shop will take an order right now — opening hours *and* the
   * manager's pause switch, resolved server-side into one boolean.
   *
   * Read this before the address form, not after it. The alternative is
   * collecting a basket and a delivery address and only then refusing, which is
   * the worst moment to tell someone you are closed.
   */
  is_open: boolean;
  /**
   * Why not, in a sentence written for a customer. Empty when open.
   *
   * The same string `POST /api/store/orders` would refuse with, produced by the
   * same server method — so the message on the cart and the message at checkout
   * cannot disagree.
   */
  closed_reason: string;
  /** Local wall clock at the store, `HH:MM:SS`. */
  opens_at: string;
  closes_at: string;

  /** How far the store delivers, and from where. */
  delivery_radius_km: number;
  store_latitude: number;
  store_longitude: number;

  /**
   * Whether checkout takes `payment_method: "online"` (Razorpay). False until
   * the server has its keys; optional so an older API mid-deploy reads as no.
   */
  online_payments?: boolean;

  /**
   * What choosing cash adds to the bill, for the label on the payment option.
   * **Display only** — the total still comes from the quote. Zero while
   * `online_payments` is false: cash is then the only way to pay and costs
   * nothing extra.
   */
  cod_fee?: number;

  /**
   * Whether "Forgot password?" can text a reset code. False until the server
   * has an SMS provider, and then the reset page sends the customer to the
   * shop for a code instead. Optional so an older API mid-deploy reads as no.
   */
  password_reset_by_sms?: boolean;
}

/** One priced row of a quoted basket, as the server computed it. */
export interface BasketQuoteLine {
  product_id: number;
  name: string;
  quantity: number;
  price: number;
  /**
   * `price × quantity`, quantised server-side.
   *
   * The reason this field exists: without it the cart had nowhere to get a row
   * total from and multiplied in TypeScript, which is the second pricing engine
   * the whole design forbids. Render this; never compute it.
   */
  line_total: number;
}

export interface UnavailableItem {
  product_id: number;
  name: string;
  reason: string;
  available: number;
}

/** What a basket would cost. Always computed by the server. */
export interface BasketQuote {
  items_total: number;
  delivery_fee: number;
  handling_fee: number;
  /**
   * What paying cash adds — `COD_FEE` on the server, zero for UPI and zero
   * whenever cash is the only way to pay. Optional so a quote from an older
   * API mid-deploy still renders; absent reads as no fee.
   */
  cod_fee?: number;
  grand_total: number;
  /** The method this bill was priced for, echoed back like `delivery_type`. */
  payment_method?: PaymentMethod;
  free_delivery_shortfall: number;
  meets_minimum: boolean;
  unavailable: UnavailableItem[];
  /** Per-row totals, so no client multiplies a price by a quantity. */
  lines: BasketQuoteLine[];
  /**
   * The tier this bill was actually priced at, echoed back.
   *
   * Read this rather than the UI's own selection when showing the customer
   * what they are about to pay for: if a request is dropped or lands out of
   * order, this is what makes the mismatch visible instead of showing one
   * tier's ETA above another tier's total.
   */
  delivery_type: DeliveryType;
  promised_minutes: number;
}

/**
 * Mirrors `Order.STATUS_CHOICES` on the server, `Failed` included.
 *
 * `Failed` is what a rider reports when the bag never reached the customer —
 * nobody at the address, a refused delivery, a stolen bike. It is terminal and
 * it restocks nothing on its own. Leaving it out of this union does not stop
 * the server sending it; it only stops the storefront recognising it, which
 * shows the customer an order still cheerfully on its way.
 */
export type OrderStatus =
  // An online checkout whose payment has not been confirmed. The stock is
  // held; the store does nothing with it until Razorpay confirms the money.
  | 'Awaiting payment'
  | 'Placed'
  | 'Packing'
  | 'Ready'
  | 'Dispatched'
  | 'Delivered'
  | 'Cancelled'
  | 'Failed';

export interface OrderItem {
  id: number;
  order_id: number;
  product_id: number;
  quantity: number;
  name: string;
  price: number;
  mrp: number;
  unit: string | null;
  image_url: string | null;
  line_total: number;
}

export interface RiderSummary {
  id: number;
  name: string;
  phone: string;
}

export type PaymentMethod = 'cod' | 'online';

export type PaymentStatus =
  | 'cod_due'
  | 'cod_collected'
  | 'awaiting'
  | 'paid'
  | 'refund_pending'
  | 'refunded'
  | 'unpaid';

/**
 * Razorpay Checkout options, from the server. `amount` is in **paise** and is
 * only ever passed through to Razorpay — never displayed or recomputed; the
 * order's `grand_total` is the figure to show.
 */
export interface PaymentOptions {
  provider: 'razorpay';
  key_id: string;
  razorpay_order_id: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  expires_at: string | null;
  /** Seconds Razorpay should keep its window open. */
  timeout: number;
  prefill: { name: string; contact: string };
}

/** What Razorpay Checkout's success handler receives, sent back verbatim. */
export interface PaymentSuccess {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

/** What the customer sees on the tracking page. */
export interface TrackedOrder {
  id: number;
  tracking_token: string;
  customer_name: string;
  customer_phone: string;
  customer_address: string;
  customer_landmark: string | null;
  delivery_notes: string | null;
  status: OrderStatus;
  status_label: string;
  cancellation_reason: string | null;
  can_cancel: boolean;
  items_total: number;
  delivery_fee: number;
  handling_fee: number;
  /** The cash fee this order was charged. Absent from an older API. */
  cod_fee?: number;
  grand_total: number;
  payment_method: PaymentMethod;
  /**
   * The money in one word, derived server-side from what actually happened.
   * Optional so a tracking page served by an older API still renders.
   */
  payment_status?: PaymentStatus;
  /** When an unpaid online order gives its stock back. Null otherwise. */
  payment_expires_at?: string | null;
  refunded_at?: string | null;
  /**
   * Present only on the checkout response of an online order: open Razorpay
   * Checkout with these, now.
   */
  payment?: PaymentOptions;
  delivery_type: DeliveryType;
  delivery_type_label: string;
  promised_minutes: number;
  promised_at: string;
  minutes_remaining: number;
  is_late: boolean;
  created_at: string;
  packed_at: string | null;
  dispatched_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  rider: RiderSummary | null;
  items: OrderItem[];
}

/**
 * Where the rider is, from `GET /api/store/orders/{token}/rider-location`.
 *
 * The narrowest thing the API says about a member of staff: a point, the way
 * it is moving, and how far it is from the delivery address. No id, no name,
 * no accuracy. The route answers `null` for every reason there is nothing to
 * draw — not dispatched yet, delivered, never reported, or reported too long
 * ago — and the page treats them all as one state, because distinguishing them
 * would say when a rider's phone went dark.
 */
export interface RiderPosition {
  latitude: number;
  longitude: number;
  /** Degrees clockwise from north, or null when the handset did not know. */
  heading: number | null;
  /** The server's clock, which is what freshness is measured against. */
  received_at: string;
  /**
   * Straight-line kilometres to the delivery address, or null for an order
   * placed without coordinates. Null and zero are different facts.
   */
  distance_km: number | null;
}

/** One line in the basket: the product, plus how many of it. */
export interface CartLine {
  product: StoreProduct;
  quantity: number;
}
