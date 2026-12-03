import { basketSignature, checkoutAttemptKey } from './checkout-attempt';
import { ApiError, request } from './api';
import { readToken } from './session';
import type {
  BasketQuote,
  CartLine,
  DeliveryType,
  PaymentMethod,
  PaymentOptions,
  PaymentSuccess,
  StoreCategory,
  StoreConfig,
  StoreProduct,
  StorePromo,
  RiderPosition,
  TrackedOrder,
} from '@/types';

/**
 * The public storefront endpoints, typed.
 *
 * Every call here is anonymous, with exactly two exceptions. `placeOrder`
 * requires the customer's token, because buying needs an account — signed out,
 * it refuses with a 401 before sending anything. `submitSuggestion` attaches
 * the token when there is one, so the store can ring back, and works without.
 * Everything in the account's own surface lives in `customer-api.ts`.
 *
 * The order endpoints are keyed on an unguessable tracking token rather than an
 * order id, which is what lets them stay public without exposing every
 * customer's address to anyone who can count.
 */

export interface ProductQuery {
  q?: string;
  category?: string;
  limit?: number;
  offset?: number;
  /**
   * `'popular'` orders by units actually sold in the last 30 days, over orders
   * that became sales — cancelled and failed deliveries do not count.
   *
   * The server does the counting and returns only the order. There is no sales
   * figure on the wire, on the same reasoning that keeps cost price and exact
   * stock off `StoreProductSerializer`: how much the shop moves in a month is
   * the store's business, and a competitor reading it learns the throughput.
   */
  sort?: 'popular';
}

export function fetchStoreConfig(signal?: AbortSignal): Promise<StoreConfig> {
  return request<StoreConfig>('/api/store/config', { signal });
}

/** The home-page banners, in the order the console arranged them. */
export function fetchPromos(signal?: AbortSignal): Promise<StorePromo[]> {
  return request<StorePromo[]>('/api/store/promos', { signal });
}

/**
 * One answer to the poll sticker.
 *
 * Signed in, the token goes along so the store can ring back; signed out, no
 * header is sent and the answer is a guest's. Explicit here rather than
 * through `authRequest`, because a public endpoint that carries a token is the
 * exception worth seeing at the call site. A stale token 401s it; the
 * interceptor has already cleared the session, so the customer can simply send
 * it again.
 */
export function submitSuggestion(text: string): Promise<{ id: number }> {
  const token = readToken();
  return request<{ id: number }>('/api/store/suggestions', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: { text },
  });
}

export interface CategoryQuery {
  /**
   * `'popular'` orders categories by units sold across their products in the last
   * 30 days, over orders that became sales. Omitted keeps the manager's own
   * `sort_order`, which exists so the shop front is a decision rather than an
   * accident.
   */
  sort?: 'popular';
}

export function fetchCategories(
  signal?: AbortSignal,
  query: CategoryQuery = {},
): Promise<StoreCategory[]> {
  const suffix = query.sort ? `?sort=${query.sort}` : '';
  return request<StoreCategory[]>(`/api/store/categories${suffix}`, { signal });
}

export function fetchProducts(
  query: ProductQuery = {},
  signal?: AbortSignal,
): Promise<StoreProduct[]> {
  const params = new URLSearchParams();
  if (query.q) params.set('q', query.q);
  if (query.category && query.category !== 'All') params.set('category', query.category);
  if (query.limit) params.set('limit', String(query.limit));
  if (query.offset) params.set('offset', String(query.offset));
  if (query.sort) params.set('sort', query.sort);

  const suffix = params.toString();
  return request<StoreProduct[]>(
    `/api/store/products${suffix ? `?${suffix}` : ''}`,
    { signal },
  );
}

/**
 * Every sellable product, paged until the catalogue runs out.
 *
 * `GET /api/store/products` is capped by `STORE_MAX_PAGE_SIZE` (200) server
 * side, and a caller that asks for more silently gets 200 with no indication
 * that there were more. That is fine for a grid with a "load more" button and
 * wrong for anything that needs the *whole* list to decide something — reorder
 * matched a past order's ids against a single 200-row page and reported every
 * product past that as **discontinued** to the customer.
 *
 * Stops when a page comes back short, which is the only end-of-list signal the
 * endpoint gives. `PAGE_CAP` is a runaway guard, not a product limit: without
 * it, a server that ignored `offset` would loop forever.
 */
const CATALOGUE_PAGE = 200;
const PAGE_CAP = 25;

export async function fetchAllProducts(signal?: AbortSignal): Promise<StoreProduct[]> {
  const all: StoreProduct[] = [];

  for (let page = 0; page < PAGE_CAP; page += 1) {
    const batch = await fetchProducts(
      { limit: CATALOGUE_PAGE, offset: page * CATALOGUE_PAGE },
      signal,
    );
    all.push(...batch);
    if (batch.length < CATALOGUE_PAGE) break;
  }

  return all;
}

/**
 * One product, for its own page.
 *
 * A product page reached by a shared link or a reload has no list in memory to
 * read from, and fetching the whole catalogue to find one row works at seed
 * scale and falls over at a real one. Throws `ApiError` with status 404 for a
 * product that is unknown or no longer for sale — the caller renders
 * `not-found` on that.
 */
export function fetchProduct(id: number, signal?: AbortSignal): Promise<StoreProduct> {
  return request<StoreProduct>(`/api/store/products/${id}`, { signal });
}

/** The wire format the checkout and quote endpoints expect. */
function toBasketItems(lines: CartLine[]) {
  return lines.map((line) => ({
    product_id: line.product.id,
    quantity: line.quantity,
  }));
}

/**
 * Price a basket without placing it.
 *
 * The cart drawer calls this rather than adding up line totals in TypeScript,
 * so the figure a customer sees before paying is produced by the same code that
 * will charge them. A second implementation here would drift from the server's
 * the first time a fee changed, and the customer would notice at checkout.
 */
export function quoteBasket(
  lines: CartLine[],
  deliveryType: DeliveryType,
  paymentMethod: PaymentMethod,
  signal?: AbortSignal,
): Promise<BasketQuote> {
  return request<BasketQuote>('/api/store/quote', {
    method: 'POST',
    // The method is sent because cash carries its own fee: the bill on the
    // confirm step has to be the bill checkout will charge for *this* choice.
    body: {
      items: toBasketItems(lines),
      delivery_type: deliveryType,
      payment_method: paymentMethod,
    },
    signal,
  });
}

export interface CheckoutDetails {
  customer_name: string;
  customer_phone: string;
  customer_address: string;
  customer_landmark?: string;
  delivery_notes?: string;
  /**
   * The customer's position, when they agreed to share it.
   *
   * Optional and sent as a pair or not at all — the server rejects half of one,
   * because latitude without longitude is a client bug rather than a partial
   * answer. Omitting both is a normal, supported outcome: geolocation is a
   * browser permission prompt, and someone who declines it still typed an
   * address a rider can read.
   *
   * When present the server checks it against the delivery radius and uses it
   * to rank riders. When absent the order is stored with NULL coordinates,
   * which is the honest record — a position defaulted to the store's own would
   * make every such order read as 0.00 km from every rider.
   */
  customer_latitude?: number;
  customer_longitude?: number;
}

/**
 * The tier is a third parameter rather than a `CheckoutDetails` field, and
 * deliberately not optional: TypeScript then makes every caller state which
 * speed it is buying. A tier that could be silently omitted is a customer
 * charged for a delivery they did not pick.
 */
export async function placeOrder(
  lines: CartLine[],
  details: CheckoutDetails,
  deliveryType: DeliveryType,
  paymentMethod: PaymentMethod = 'cod',
): Promise<TrackedOrder> {
  const items = toBasketItems(lines);

  // A header, not a body field, mirroring the server: the checkout body is the
  // money boundary and carries product ids and quantities only. See
  // `lib/checkout-attempt.ts` for why the key is derived from the basket rather
  // than minted per click.
  //
  // Computed once and reused by the retry below, which is the entire point of
  // an idempotency key: if the first attempt somehow committed before failing,
  // the retry is handed the same order rather than placing a second one.
  //
  // The payment method is part of the attempt. Otherwise a customer who tried
  // cash, hit an error, and switched to "Pay online" with the same basket would
  // be handed back the cash order as a replay.
  const idempotencyKey = checkoutAttemptKey(
    basketSignature(
      items.map(({ product_id, quantity }) => ({ productId: product_id, quantity })),
    ) + (paymentMethod === 'online' ? '#online' : ''),
  );
  const body = { ...details, delivery_type: deliveryType, payment_method: paymentMethod, items };

  // **Checkout needs a signed-in customer** — the server answers 401 without
  // one. Signed out, refuse here with that same 401 rather than sending a
  // request that cannot succeed, so the checkout page has exactly one error to
  // handle: `isUnauthenticated` means "send them to sign in".
  const token = readToken();
  if (!token) throw new ApiError('Sign in to place your order.', 401);

  // A stale token is a 401 too. The interceptor in `api.ts` clears the session
  // on the way past, and the page sends the customer to sign in and back.
  // There is no retry as a guest any more: there is no guest checkout. The
  // idempotency key survives the detour, because it is derived from the basket.
  return request<TrackedOrder>('/api/store/orders', {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey, Authorization: `Bearer ${token}` },
    body,
  });
}

export function trackOrder(token: string, signal?: AbortSignal): Promise<TrackedOrder> {
  return request<TrackedOrder>(`/api/store/orders/${encodeURIComponent(token)}`, { signal });
}

/**
 * Razorpay Checkout options for an order still `Awaiting payment` — the
 * tracking page's "Pay now". Reuses the Razorpay order checkout created, so the
 * amount is the server's and cannot drift.
 */
export function startPayment(token: string): Promise<PaymentOptions> {
  return request<PaymentOptions>(`/api/store/orders/${encodeURIComponent(token)}/payment`, {
    method: 'POST',
  });
}

/**
 * Hand Razorpay's success report to the server, which checks the signature and
 * then asks Razorpay itself what was paid before the order is placed. The
 * browser's word is never the evidence.
 */
export function verifyPayment(token: string, success: PaymentSuccess): Promise<TrackedOrder> {
  return request<TrackedOrder>(
    `/api/store/orders/${encodeURIComponent(token)}/payment/verify`,
    {
      method: 'POST',
      body: {
        razorpay_order_id: success.razorpay_order_id,
        razorpay_payment_id: success.razorpay_payment_id,
        razorpay_signature: success.razorpay_signature,
      },
    },
  );
}

export function cancelOrder(token: string, reason: string): Promise<TrackedOrder> {
  return request<TrackedOrder>(`/api/store/orders/${encodeURIComponent(token)}/cancel`, {
    method: 'POST',
    body: { reason },
  });
}

/**
 * Where the rider is right now, or `null` when there is nothing to draw.
 *
 * Polled on its own, a few seconds apart, while the much larger order payload
 * is fetched rarely — which on Aizawl mobile data is the difference between a
 * live view and a page that stutters. The route is public under the tracking
 * token for the same reason the order is, and it is the one place the page
 * learns anything about a rider's position; see `RiderPosition`.
 *
 * This is the seam a push source would replace. A Firebase listener, if one is
 * ever wired up, produces the same `RiderPosition | null` and everything above
 * this function stays as it is.
 */
export async function fetchRiderPosition(
  token: string,
  signal?: AbortSignal,
): Promise<RiderPosition | null> {
  const answer = await request<{ rider: RiderPosition | null }>(
    `/api/store/orders/${encodeURIComponent(token)}/rider-location`,
    { signal },
  );
  return answer.rider ?? null;
}

/**
 * Tell the rider where the customer is actually waiting.
 *
 * Opt-in from the tracking page, and never the checkout position: the server
 * keeps this in its own row and does not let it move where the bag is going.
 * It answers 204, and 409 once the order is over — by then there is nobody to
 * tell.
 */
export function shareCustomerPosition(
  token: string,
  position: { latitude: number; longitude: number; accuracy_m?: number | null },
): Promise<void> {
  return request<void>(`/api/store/orders/${encodeURIComponent(token)}/location`, {
    method: 'POST',
    body: {
      latitude: position.latitude,
      longitude: position.longitude,
      accuracy_m: position.accuracy_m ?? null,
    },
  });
}
