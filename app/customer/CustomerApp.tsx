"use client";

import { useServerQuote } from "@/app/menu/useServerQuote";
import { drinkSummary } from "@/lib/drink-slots";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import Link from "next/link";
import { BrandLogo } from "@/app/BrandLogo";
import { HalloweenMark } from "@/app/customer/HalloweenMark";
import { NewYearOffer } from "@/app/customer/NewYearOffer";
import { HalloweenReveal } from "@/app/customer/HalloweenReveal";
import { CloverCardForm, type CloverCardFormHandle } from "@/app/customer/CloverCardForm";
import { useDialogBehavior } from "@/app/useDialogBehavior";
import {
  GenericCustomizer,
  PizzaCustomizer,
  toppingText,
  toOrderItems,
  type BuiltItem,
} from "@/app/menu/ItemCustomizer";
import type { Product, PublicCatalog as Catalog } from "@/lib/catalog-types";
import {
  compareMenuPrice,
  deliveryDistancePricing,
  formatMoney,
  hoursForDate,
  isNewYearEve,
  isWithinWeeklyAvailability,
  nextOrderSlots,
  storeStatus,
  zonedParts,
  type StoreStatus,
  type WeeklyHours,
  type WeeklyAvailability,
} from "@/lib/domain";
import {
  hasCustomizer,
  parseDeepLink,
  resolveDeepLink,
  withoutDeepLinkParams,
  type DeepLinkRequest,
} from "@/lib/deep-link";
import { orderAttribution, trackEvent, type CommerceItem } from "@/lib/marketing";
import { dailySpecialVisitKey, todaysSpecials, weekdayName } from "@/lib/daily-specials";
import { NEW_YEAR_PRODUCT_ID, HALLOWEEN_WINGS_PRODUCT_ID, halloweenDecorationsActive, isStorefrontProductVisible } from "@/lib/seasonal";
import { recommendUpsells, type UpsellRecommendation } from "@/lib/upsells";
import { centsToQualify, formatEntryNumber, type PublicGiveaway } from "@/lib/giveaway";
import { WEBSITE_PAY_AT_STORE_LIMIT_CENTS } from "@/lib/order-policy";

export type { PublicCatalog as Catalog } from "@/lib/catalog-types";
/** A line in the bag is one built item, with a quantity the shopper controls. */
type CartLine = BuiltItem;

/**
 * The server's price for the current cart (H-24).
 *
 * Mirrors `OrderQuote` in lib/order-service.ts. The browser deliberately does no
 * pricing of its own any more: it used to run its own copy of the discount and
 * HST arithmetic and label the result "estimated", which is the shape of problem
 * where a customer agrees to one number and is charged another.
 */
type Quote = {
  ok: boolean;
  lines: Array<{ index: number; unitPriceCents: number; lineTotalCents: number }>;
  totals: {
    menuSubtotalCents: number;
    discountCents: number;
    discountedMenuSubtotalCents: number;
    taxableSubtotalCents: number;
    nonTaxableSubtotalCents: number;
    taxCents: number;
    deliveryFeeCents: number;
    tipCents: number;
    totalCents: number;
    /** The tender, applied after the total. Never reduces HST or the tip. */
    giftCardAppliedCents: number;
    /** What the card is charged. The button and the summary both read this. */
    amountDueCents: number;
  };
  taxRateBps: number;
  deliveryFeeTaxable: boolean;
  appliedPromotions: Array<{ id: string; name: string; discountCents: number }>;
  coupon: { code: string; accepted: boolean; message: string | null } | null;
  giftCard: {
    suffix: string;
    accepted: boolean;
    balanceCents: number;
    appliedCents: number;
    remainingAfterCents: number;
    message: string | null;
  } | null;
  delivery: { minimumCents: number; shortfallCents: number; feeCents: number; meetsMinimum: boolean; distanceKm?: number | null } | null;
  estimateMinutes: number;
  issues: Array<{ index: number | null; productId: string | null; code: string; message: string }>;
};

const EMPTY_TOTALS: Quote["totals"] = {
  menuSubtotalCents: 0,
  discountCents: 0,
  discountedMenuSubtotalCents: 0,
  taxableSubtotalCents: 0,
  nonTaxableSubtotalCents: 0,
  taxCents: 0,
  deliveryFeeCents: 0,
  tipCents: 0,
  totalCents: 0,
  giftCardAppliedCents: 0,
  amountDueCents: 0,
};


/**
 * Keeps a server quote in step with the cart.
 *
 * Debounced, because it re-runs on every tip tap and every keystroke of a promo
 * code. Responses are sequenced so a slow earlier request cannot overwrite a
 * newer answer — without that, changing the tip twice quickly can leave the
 * screen showing the price for the first tip.
 */
function useOrderQuote(input: {
  cart: CartLine[];
  fulfilment: "pickup" | "delivery";
  tip?: { type: "none" } | { type: "percentage"; valueBps: number } | { type: "custom"; amountCents: number };
  couponCode?: string;
  giftCardCode?: string;
  schedule?: { type: "asap" | "scheduled"; scheduledFor?: number };
  /**
   * The delivery address, once it is complete enough to measure. The fee grows
   * with the distance from the store, so the total on the review screen has to
   * be priced from it — the order refuses a total higher than the one shown.
   */
  address?: { line1: string; unit: string; postalCode: string };
  enabled?: boolean;
  revision?: string;
}) {
  const { cart, fulfilment, tip, couponCode, giftCardCode, schedule, address, enabled = true } = input;
  const measurable = fulfilment === "delivery" && address && address.line1.trim().length >= 5 && /^[A-Z]\d[A-Z]\s?\d[A-Z]\d$/i.test(address.postalCode.trim());
  const body = JSON.stringify({
    fulfilment, items: toOrderItems(cart), tip, couponCode, giftCardCode, schedule,
    ...(measurable ? { address: { line1: address.line1.trim(), unit: address.unit.trim(), city: "Hamilton", province: "ON", postalCode: address.postalCode.trim() } } : {}),
  });
  return useServerQuote<Quote>("/api/orders/quote", enabled && cart.length ? body : null, input.revision);

}

const FALLBACK_PHONE = "(905) 547-5777";

const DEFAULT_PROMISES = [
  { title: "Built your way", text: "Simple topping selection" },
  { title: "Clear totals", text: "No surprise math at checkout" },
  { title: "Local & direct", text: "Order straight from Pizza 62" },
  { title: "Track every step", text: "Private, secure order updates" },
];

const HOMEPAGE_OFFER_CATEGORY_IDS = new Set(["hamilton-heroes", "pickup-specials", "deals"]);

function formatMinuteTime(value: number) {
  if (value === 1440) return "Midnight";
  const hour = Math.floor(value / 60);
  const minute = value % 60;
  const displayHour = hour % 12 || 12;
  return `${displayHour}${minute ? `:${String(minute).padStart(2, "0")}` : ""} ${hour < 12 ? "AM" : "PM"}`;
}

/** "45m", "3h 20m", "2d 4h" — how long until the restaurant opens. */
function countdown(milliseconds: number) {
  const total = Math.max(0, Math.round(milliseconds / 60_000));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = total % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/**
 * Set once the visitor has actually been asked delivery-or-pickup this visit.
 *
 * Session-scoped, not local: the answer is good for as long as the tab is open,
 * and the next visit asks again. A customer who ordered delivery on Friday is
 * not committed to delivery on Saturday just because the browser remembered.
 */
const METHOD_ASKED_KEY = "p62_fulfilment_asked";

function alreadyAskedMethod(): boolean {
  // "Asked" on the server, so the markup React hydrates never contains the
  // prompt. Nothing is lost: the prompt waits for the catalogue, which arrives
  // from a fetch long after hydration.
  if (typeof window === "undefined") return true;
  return window.sessionStorage.getItem(METHOD_ASKED_KEY) === "1";
}

/**
 * The day's-special pop-up is shown once a visit, not on every page load.
 *
 * A visit is the tab's session: reloading or coming back from checkout does
 * not bring it back, a new visit does. Storage can be missing or refuse writes
 * (private windows), so both sides are guarded; the worst case is the pop-up
 * once more, never a pop-up that cannot be closed — dismissing it is also
 * React state.
 */
const SPECIAL_SEEN_KEY = "p62_daily_special_seen";
const NEVER_CHANGES = () => () => {};
const SPECIAL_NOT_SEEN_ON_SERVER = () => false;

function specialSeenThisVisit(key: string): boolean {
  try {
    return window.sessionStorage.getItem(SPECIAL_SEEN_KEY) === key;
  } catch {
    return false;
  }
}

function rememberSpecialSeen(key: string) {
  try {
    window.sessionStorage.setItem(SPECIAL_SEEN_KEY, key);
  } catch {
    // Nothing to do: the dismissal still holds for this page.
  }
}

/**
 * The advertising deep link, read once per page load.
 *
 * Captured outside React, for the reason `readLinkCredentials` is: React reads
 * more than once. It re-renders from scratch when the server and browser
 * markups disagree, and double-invokes state initialisers under StrictMode. The
 * URL is also about to be rewritten to drop these parameters, so a later read
 * would find nothing and be indistinguishable from a visitor who arrived
 * without a link at all. One answer is captured here and handed to every caller.
 *
 * Server-side there is no URL to read, so the storefront renders as though no
 * link were present and the browser fills it in on hydration — the same
 * arrangement `alreadyAskedMethod` and `rememberedCart` already rely on.
 */
let capturedDeepLink: DeepLinkRequest | null = null;

function deepLink(): DeepLinkRequest {
  if (typeof window === "undefined") return { fulfilment: null, productId: null };
  capturedDeepLink ??= parseDeepLink(window.location.search);
  return capturedDeepLink;
}

function rememberedFulfilment(): "pickup" | "delivery" {
  if (typeof window === "undefined") return "pickup";
  return window.localStorage.getItem("p62_fulfilment") === "delivery"
    ? "delivery"
    : "pickup";
}

function rememberedCart(): CartLine[] {
  if (typeof window === "undefined") return [];
  const value = window.localStorage.getItem("p62_cart_draft");
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as CartLine[]).map(withoutRetiredChoices) : [];
  } catch {
    return [];
  }
}

/**
 * Strips choices the menu no longer offers from a restored cart line.
 *
 * Drafts live in `localStorage` with no expiry, so a basket built before halal
 * was withdrawn can still be sitting in a browser months later. The server
 * discards the same things on the way in, but repairing the line here means the
 * cart the customer *sees* matches what they will be charged for, rather than
 * listing an option that quietly disappears at checkout.
 */
function withoutRetiredChoices(line: CartLine): CartLine {
  const repaired = { ...line } as CartLine & { halal?: boolean };
  delete repaired.halal;
  repaired.modifiers = repaired.modifiers?.filter((modifier) => !RETIRED_MODIFIER_IDS.test(modifier.id));
  return repaired;
}

/** Section ids seeded for the withdrawn halal group: `pizza-halal`, `pizza-1-halal`, … */
const RETIRED_MODIFIER_IDS = /^pizza(-\d+)?-halal$/;

function commerceItems(lines: CartLine[]): CommerceItem[] {
  return lines.map((line) => ({
    itemId: line.productId,
    itemName: line.name,
    category: line.categoryId,
    price: line.unitPriceCents / 100,
    quantity: line.quantity,
  }));
}

function PizzaMark({ large = false }: { large?: boolean }) {
  return (
    <span className={`pizza-mark ${large ? "pizza-mark--large" : ""}`} aria-hidden="true">
      <span>62</span>
      <i className="pizza-dot pizza-dot--one" />
      <i className="pizza-dot pizza-dot--two" />
      <i className="pizza-dot pizza-dot--three" />
    </span>
  );
}

function ArrowIcon() {
  return <span aria-hidden="true">↗</span>;
}

export default function CustomerApp({ initialCatalog = null }: { initialCatalog?: Catalog | null }) {
  const [catalog, setCatalog] = useState<Catalog | null>(initialCatalog);
  const [loadingError, setLoadingError] = useState("");
  // An ad that said which way it meant outranks whatever the browser remembers
  // from last week. Set here rather than from an effect so the first render is
  // already the right one and the cart is never quoted against a stale method.
  const [chosenFulfilment, setFulfilment] = useState<"pickup" | "delivery">(
    () => deepLink().fulfilment ?? rememberedFulfilment(),
  );
  const [deliveryGate, setDeliveryGate] = useState(false);
  const [postalCode, setPostalCode] = useState("");
  const [gateMessage, setGateMessage] = useState("");
  const [cart, setCart] = useState<CartLine[]>(rememberedCart);
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  // Set only while a configurable recommendation is being built. It lets the
  // completed line retain which cart rule suggested it, without putting a
  // second customizer on top of the cart drawer.
  const [pendingUpsell, setPendingUpsell] = useState<UpsellRecommendation<Product> | null>(null);
  // Set once the deep-linked customizer has been closed or added, so that
  // closing it lands on the menu rather than reopening the same offer forever.
  const [deepLinkSpent, setDeepLinkSpent] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<Record<string, unknown> | null>(null);
  const menuRef = useRef<HTMLElement>(null);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => { void fetch("/api/catalog", { cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error("Menu unavailable");
      return response.json() as Promise<Catalog>;
    }).then((next) => { if (!cancelled) setCatalog(next); }).catch(() => {
      if (!cancelled && !initialCatalog) setLoadingError("We couldn't load the live menu. Please try again or call the store.");
    }); };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    trackEvent("website_visit");
    return () => { cancelled = true; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [initialCatalog]);

  useEffect(() => {
    if (!catalog || !menuRef.current) return;
    if (!("IntersectionObserver" in window)) return;
    let sent = false;
    const observer = new IntersectionObserver((entries) => {
      if (sent || !entries.some((entry) => entry.isIntersecting)) return;
      sent = true;
      trackEvent("menu_viewed", { visibleProducts: catalog.products.length });
      observer.disconnect();
    }, { threshold: 0.15 });
    observer.observe(menuRef.current);
    return () => observer.disconnect();
  }, [catalog]);

  // Topping ids resolved once, so the bag and the review screen can name a
  // topping the customer asked us to leave off without either of them carrying
  // the catalog around.
  const toppingNames = useMemo(
    () => new Map((catalog?.toppings ?? []).map((topping) => [topping.id, topping.name] as const)),
    [catalog],
  );

  const business = catalog?.settings.business?.value ?? {};
  const phone = (business.phone as string | undefined) ?? FALLBACK_PHONE;
  const businessName = String(business.name ?? "Pizza 62");
  const businessAddress = String(business.address ?? "55 Parkdale Ave N, Hamilton, ON L8H 5W7");
  const ordering = catalog?.settings.ordering?.value ?? {};
  // Only read for the delivery-or-pickup prompt, so the customer is choosing
  // against the real fee rather than being shown it after the cart is built.
  const deliveryFeeCents = Number(catalog?.settings.delivery?.value.feeCents ?? 350);
  // The fee grows with distance past the first few km (lib/domain.ts
  // `deliveryFeeForDistance`), so before there is an address it is a "from".
  const deliveryFeeVaries = deliveryDistancePricing(catalog?.settings.delivery?.value ?? {}).perKmCents > 0;

  // Which methods the restaurant is actually taking. `!== false` rather than a
  // truthiness check so a settings row that predates a flag still offers both,
  // which is what the storefront did before the flag existed.
  const pickupEnabled = ordering.pickupEnabled !== false;
  const deliveryEnabled = ordering.deliveryEnabled !== false;

  // A remembered method the restaurant has since switched off is corrected here
  // rather than left to be discovered at checkout. Derived rather than written
  // back to state so there is one answer, not a stored one racing a rendered one.
  const fulfilment: "pickup" | "delivery" =
    !deliveryEnabled && pickupEnabled ? "pickup" : !pickupEnabled && deliveryEnabled ? "delivery" : chosenFulfilment;

  useEffect(() => {
    window.localStorage.setItem("p62_fulfilment", fulfilment);
    window.localStorage.setItem("p62_cart_draft", JSON.stringify(cart));
  }, [fulfilment, cart]);

  const operations = catalog?.settings.operations?.value ?? {};
  const content = catalog?.settings.content?.value ?? {};
  const logoUrl = String(content.logoUrl ?? "");
  // Everything below is owner-controlled from the website editor; each falls back
  // to the built-in wording so an empty field never blanks the page.
  const theme = Object.fromEntries(
    ([["themePrimary", "--red"], ["themeAccent", "--yellow"], ["themeInk", "--ink"], ["themeSurface", "--paper"]] as const)
      .filter(([key]) => /^#[0-9a-fA-F]{6}$/.test(String(content[key] ?? "")))
      .map(([key, variable]) => [variable, String(content[key])]),
  ) as CSSProperties;
  const sectionOrder = (Array.isArray(content.sectionOrder) && content.sectionOrder.length
    ? content.sectionOrder.map(String)
    : ["promises", "menu", "deal", "hours"]).filter((id) => ["promises", "menu", "deal", "hours"].includes(id));
  const sectionVisible = (id: string) => id === "menu" || content[`show_${id}`] === undefined || Boolean(content[`show_${id}`]);
  const promises = (Array.isArray(content.promises) ? content.promises : [])
    .map((entry) => entry as { title?: string; text?: string })
    .concat(DEFAULT_PROMISES)
    .slice(0, 4)
    .map((entry, index) => ({
      title: String(entry?.title || DEFAULT_PROMISES[index].title),
      text: String(entry?.text || DEFAULT_PROMISES[index].text),
    }));
  const heroImageUrl = String(content.heroImageUrl ?? "");
  // How much of the included-topping allowance a half topping consumes, owner-set.
  const halfToppingUnitsBps = Number(operations.halfToppingUnitsBps ?? 5_000);
  const hours = useMemo<WeeklyHours>(
    () => (Array.isArray(catalog?.settings.hours?.value) ? catalog.settings.hours.value as unknown as WeeklyHours : []),
    [catalog],
  );
  const timeZone = String(business.timeZone ?? "America/Toronto");
  // A minute-resolution clock so the open/closed state and the countdown stay live
  // for someone who leaves the page open across opening or closing time.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const displayHours = hoursForDate(hours, now, timeZone);
  // H-08/H-10: the banner answers "can I order right now", which is not the same
  // question as "are the lights on". A closure overrides the weekly schedule, and
  // the last-order cutoff closes ordering before the door shuts — a kitchen that
  // closes at 22:00 cannot start a pizza at 21:59.
  // Memoised, not `catalog?.closures ?? []`: the fallback allocates a new array
  // on every render, which would make the store-status memo below recompute
  // continuously and re-render the whole page on each tick.
  const closures = useMemo(() => catalog?.closures ?? [], [catalog]);
  const lastOrderCutoffMinutes = Number(ordering.lastOrderCutoffMinutes ?? 0);
  const store = useMemo(
    () => storeStatus(now, hours, timeZone, { closures, fulfilment, lastOrderCutoffMinutes }),
    [now, hours, timeZone, closures, fulfilment, lastOrderCutoffMinutes],
  );
  // Counts down to the cutoff, not to closing. Shown only inside the last hour,
  // because a countdown that runs all day is wallpaper rather than information.
  const orderingEndsIn = store.acceptingUntil && store.acceptingUntil > now && store.acceptingUntil - now < 60 * 60_000
    ? countdown(store.acceptingUntil - now)
    : "";
  const [closedNoticeDismissed, setClosedNoticeDismissed] = useState(false);
  const [dismissedSpecialKey, setDismissedSpecialKey] = useState<string | null>(null);
  // Only while entries are actually open — judged against the page's own
  // clock too, so a tab left open past the last night stops advertising it.
  const liveGiveaway = catalog?.giveaway?.status === "open" && catalog.giveaway.endsAt > now ? catalog.giveaway : null;
  // Whatever the menu flags as the day's special and is running right now —
  // see lib/daily-specials.ts. The day is the restaurant's, not the visitor's.
  const specials = useMemo(
    () => (catalog ? todaysSpecials(catalog.products, new Date(now), { pickupEnabled, deliveryEnabled }) : []),
    [catalog, now, pickupEnabled, deliveryEnabled],
  );
  const halloween = halloweenDecorationsActive(new Date(now));
  const halloweenOffer = specials.find((product) => product.id === HALLOWEEN_WINGS_PRODUCT_ID);
  const newYear = specials.find((product) => product.id === NEW_YEAR_PRODUCT_ID);
  const midnightTonight = Boolean(newYear && isNewYearEve(now, timeZone) && store.open);
  const specialDay = newYear ? "New Year" : halloweenOffer ? "Halloween" : weekdayName(new Date(now), timeZone);
  const specialKey = dailySpecialVisitKey(specials, new Date(now), timeZone);
  const specialSeenEarlier = useSyncExternalStore(NEVER_CHANGES, () => specialSeenThisVisit(specialKey), SPECIAL_NOT_SEEN_ON_SERVER);
  const showDailySpecial = specials.length > 0 && dismissedSpecialKey !== specialKey && !specialSeenEarlier;
  const dismissSpecial = () => {
    setDismissedSpecialKey(specialKey);
    rememberSpecialSeen(specialKey);
  };
  const showClosedNotice = Boolean(catalog) && !store.open && !closedNoticeDismissed && !showDailySpecial;

  // The site used to open on pickup — inherited from a previous visit, or just
  // the default — and say so only in small type beside the estimate. A customer
  // who meant to order delivery could reach the payment step before the
  // difference showed up as an address form and a fee. Ask instead, so the
  // method is chosen rather than assumed.
  const [methodAsked, setMethodAsked] = useState(
    () => deepLink().fulfilment !== null || alreadyAskedMethod(),
  );

  // Behind the closed notice: a customer who arrives after hours needs to be
  // told the kitchen is shut before being asked how they want the food.
  const showMethodPrompt =
    Boolean(catalog) && !methodAsked && !showClosedNotice && !showDailySpecial && pickupEnabled && deliveryEnabled;
  const deliveryDialogRef = useDialogBehavior<HTMLFormElement>(deliveryGate, () => setDeliveryGate(false));
  const closedDialogRef = useDialogBehavior<HTMLDivElement>(showClosedNotice, () => setClosedNoticeDismissed(true));
  const specialDialogRef = useDialogBehavior<HTMLDivElement>(showDailySpecial, dismissSpecial);
  const opensIn = store.changesAt ? countdown(store.changesAt - now) : "";
  const opensAtLabel = store.changesAt
    ? new Date(store.changesAt).toLocaleString("en-CA", { weekday: "long", hour: "numeric", minute: "2-digit", timeZone })
    : "";
  const categories = catalog?.categories ?? [];
  const storefrontProducts = (catalog?.products ?? []).filter((product) => isStorefrontProductVisible(product, new Date(now)));
  const eligibleProducts = storefrontProducts.filter((product) =>
    fulfilment === "pickup" ? product.pickup_eligible : product.delivery_eligible,
  );
  // Cheapest first inside each category. The menu used to come out in seed
  // order, which reads as random to someone comparing four combos; price
  // ascending gives them somewhere to start.
  const productsIn = (categoryId: string) =>
    eligibleProducts.filter((product) => product.category_id === categoryId).sort(compareMenuPrice);
  // A category with nothing in it for this fulfilment is not shown, so the tabs
  // must not offer it either — Pizza by Size is delivery-only, and a pickup
  // customer tapping its tab would scroll to a section that is not on the page.
  const visibleCategories = categories.filter((category) =>
    eligibleProducts.some((product) => product.category_id === category.id),
  );
  const homepageOffers = storefrontProducts
    .filter((product) => HOMEPAGE_OFFER_CATEGORY_IDS.has(product.category_id))
    .map((product) => {
      const availability = product.configuration.availability as WeeklyAvailability | undefined;
      return {
        product,
        availability,
        availableNow: isWithinWeeklyAvailability(availability, new Date(now)),
        featured: Boolean(product.configuration.featured),
      };
    })
    .sort((left, right) => {
      // A featured offer leads the strip — but only while it is actually running.
      // One whose window has closed falls back to the same last place as every
      // other closed offer, rather than holding first position on a card the
      // customer cannot buy.
      const priority = (offer: typeof left) => offer.product === newYear ? -2 : offer.availability
        ? (offer.availableNow ? (offer.featured ? -1 : 0) : 3)
        : offer.featured ? -1
          : offer.product.category_id === "pickup-specials" ? 1 : 2;
      return priority(left) - priority(right) || compareMenuPrice(left.product, right.product);
    });
  const cartItemCount = cart.reduce((sum, line) => sum + line.quantity, 0);

  // H-24: the cart's totals come from the server, priced by the same code that
  // will charge the card. The browser used to run its own copy of the discount
  // and HST arithmetic here and call the answer "estimated"; two implementations
  // of tax drift, and when they do the customer is charged something they never
  // agreed to. There is now one implementation, and it lives on the server.
  const { quote: cartQuote, loading: cartQuoteLoading, failed: cartQuoteFailed, retry: retryCartQuote } = useOrderQuote({ cart, fulfilment, revision: JSON.stringify(catalog) });
  const upsellsEnabled = Boolean(catalog?.settings.featureFlags?.value.upsellsEnabled);
  const upsellRecommendations = useMemo(
    () => upsellsEnabled && catalog
      ? recommendUpsells({ cart, products: catalog.products, fulfilment, now: new Date(now) })
      : [],
    [upsellsEnabled, catalog, cart, fulfilment, now],
  );

  /**
   * The offer an ad click asked for, if it is one this page can honour.
   *
   * Derived rather than pushed into state from an effect: the catalogue arrives
   * either with the server render or from `/api/catalog` moments later, and
   * "which customizer is open" is a function of that catalogue and the URL, not
   * a second copy of it that has to be kept in step. `lib/deep-link` decides
   * whether the link is honourable at all — the product has to exist, be
   * orderable today, and be sold the way the link said.
   */
  const deepLinkProduct = useMemo(() => {
    if (deepLinkSpent || !catalog) return null;
    return resolveDeepLink({
      request: deepLink(),
      products: catalog.products,
      pickupEnabled,
      deliveryEnabled,
    }).product;
  }, [catalog, deepLinkSpent, pickupEnabled, deliveryEnabled]);

  // Behind the closed notice, for the same reason the method prompt is: a
  // customizer opened under that modal is one the customer cannot see.
  // Dismissing the notice re-renders and the offer is there waiting.
  const openCustomizerFor = selectedProduct ?? (showClosedNotice || showDailySpecial ? null : deepLinkProduct);
  const closeCustomizer = () => {
    const returnToCart = Boolean(pendingUpsell);
    setSelectedProduct(null);
    setPendingUpsell(null);
    setDeepLinkSpent(true);
    if (returnToCart) setCartOpen(true);
  };

  const completeOrder = (result: Record<string, unknown>) => {
    setCheckoutOpen(false);
    setConfirmation(result);
    if (result.duplicate !== true) {
      const price = result.price && typeof result.price === "object"
        ? result.price as Record<string, unknown>
        : {};
      trackEvent("purchase_completed", {
        orderNumber: result.orderNumber,
        transactionId: String(result.orderNumber ?? ""),
        currency: "CAD",
        // The money that actually moved today, not what the order cost.
        //
        // A gift card was already reported as revenue when it was bought (see
        // `gift_card_purchased`), so counting the full food total again when it
        // is spent would report the same dollar twice and teach the ad
        // platforms to bid on it. What is left after the card is the new money.
        value: Number(result.amountDueCents ?? price.totalCents ?? 0) / 100,
        items: commerceItems(cart),
      });
    }
    setCart([]);
  };

  const chooseFulfilment = (next: "pickup" | "delivery") => {
    setFulfilment(next);
    setDeliveryGate(next === "delivery");
    setGateMessage("");
    trackEvent("fulfilment_selected", { fulfilment: next });
    if (next === "pickup") {
      window.setTimeout(() => menuRef.current?.scrollIntoView({ behavior: "smooth" }), 80);
    }
  };

  /**
   * Closes the delivery-or-pickup prompt, with or without an answer.
   *
   * Dismissing it counts as asked — the question has been put in front of the
   * customer, and a dialog that cannot be closed is worse than the problem it
   * solves. The method stays visible in the hero and above the menu either way.
   */
  const answerMethodPrompt = (next?: "pickup" | "delivery") => {
    window.sessionStorage.setItem(METHOD_ASKED_KEY, "1");
    setMethodAsked(true);
    if (next) chooseFulfilment(next);
  };

  const methodDialogRef = useDialogBehavior<HTMLDivElement>(showMethodPrompt, () => answerMethodPrompt());

  const screenPostalCode = () => {
    const normalized = postalCode.toUpperCase().replace(/\s/g, "");
    if (!/^[A-Z][0-9][A-Z][0-9][A-Z][0-9]$/.test(normalized)) {
      setGateMessage("Enter a complete Canadian postal code, like L8K 4S2.");
      return;
    }
    setGateMessage("Thanks. Enter your full Hamilton address at checkout; the restaurant confirms delivery coverage when your order is received.");
    trackEvent("delivery_eligibility_checked", { result: "potential" });
    window.setTimeout(() => {
      setDeliveryGate(false);
      menuRef.current?.scrollIntoView({ behavior: "smooth" });
    }, 700);
  };

  const addLine = (line: CartLine) => {
    setCart((current) => [...current, line]);
    setCartOpen(true);
    trackEvent("add_to_cart", {
      productId: line.productId,
      quantity: line.quantity,
      currency: "CAD",
      value: (line.unitPriceCents * line.quantity) / 100,
      items: commerceItems([line]),
    });
    if (line.merchandising?.source === "upsell") {
      trackEvent("upsell_added", {
        productId: line.productId,
        ruleId: line.merchandising.ruleId,
        sourceProductIds: line.merchandising.sourceProductIds,
        currency: "CAD",
        value: (line.unitPriceCents * line.quantity) / 100,
      });
    }
  };

  const addSimple = (product: Product, merchandising?: CartLine["merchandising"]) => {
    if (product.setup_required || product.sold_out) return;
    addLine({
      key: crypto.randomUUID(),
      productId: product.id,
      name: product.name,
      categoryId: product.category_id,
      quantity: 1,
      unitPriceCents: product.base_price_cents,
      taxable: Boolean(product.taxable),
      freeDelivery: Boolean(product.configuration.freeDelivery),
      merchandising,
    });
  };

  // Stable, because the ad-landing effect below depends on it and a fresh
  // closure every render would have that effect reconsidering itself forever.
  const trackProductViewed = useCallback((product: Product) => {
    trackEvent("product_viewed", {
      productId: product.id,
      currency: "CAD",
      value: product.base_price_cents / 100,
      items: [{ itemId: product.id, itemName: product.name, category: product.category_id, price: product.base_price_cents / 100, quantity: 1 }],
    });
  }, []);

  const openProduct = (product: Product) => {
    setPendingUpsell(null);
    trackProductViewed(product);
    // The same predicate a deep link uses to decide whether it may open this
    // product at all. Shared rather than repeated, because the promise that an
    // ad click never adds to the cart holds only while there is one answer to
    // "does this product have a customizer".
    if (hasCustomizer(product)) setSelectedProduct(product);
    else addSimple(product);
  };

  const openUpsell = (recommendation: UpsellRecommendation<Product>) => {
    const { product, ruleId, sourceProductIds } = recommendation;
    const merchandising: NonNullable<CartLine["merchandising"]> = {
      source: "upsell",
      placement: "cart",
      ruleId,
      sourceProductIds,
    };
    trackEvent("upsell_selected", {
      productId: product.id,
      ruleId,
      sourceProductIds,
      requiresChoices: hasCustomizer(product),
    });
    if (hasCustomizer(product)) {
      setPendingUpsell(recommendation);
      setCartOpen(false);
      setSelectedProduct(product);
      return;
    }
    addSimple(product, merchandising);
  };

  const addCustomizedLine = (line: CartLine) => {
    const merchandising: CartLine["merchandising"] = pendingUpsell ? {
      source: "upsell",
      placement: "cart",
      ruleId: pendingUpsell.ruleId,
      sourceProductIds: pendingUpsell.sourceProductIds,
    } : undefined;
    addLine({ ...line, merchandising });
    setSelectedProduct(null);
    setPendingUpsell(null);
    setDeepLinkSpent(true);
  };

  const removeLine = (key: string, closeCheckoutWhenEmpty = false) => {
    const removed = cart.find((line) => line.key === key);
    setCart((current) => {
      const next = current.filter((line) => line.key !== key);
      if (closeCheckoutWhenEmpty && !next.length) setCheckoutOpen(false);
      return next;
    });
    trackEvent("remove_from_cart");
    if (removed?.merchandising?.source === "upsell") {
      trackEvent("upsell_removed", {
        productId: removed.productId,
        ruleId: removed.merchandising.ruleId,
        sourceProductIds: removed.merchandising.sourceProductIds,
      });
    }
  };

  const openOffer = (product: Product) => {
    // Pickup-only offers stay visible even if a returning visitor last selected
    // delivery. Selecting one makes the necessary fulfilment change explicit and
    // prevents a valid special from failing later when the cart is quoted.
    if (product.pickup_eligible && !product.delivery_eligible) setFulfilment("pickup");
    openProduct(product);
  };

  // Ordered the way the special is sold: a pickup-only special switches the
  // visitor to pickup rather than failing later at the cart, and one sold both
  // ways keeps whatever they already had.
  const openDailySpecial = (product: Product, requestedMethod = fulfilment) => {
    const nextFulfilment = (requestedMethod === "pickup" ? product.pickup_eligible && pickupEnabled : product.delivery_eligible && deliveryEnabled)
      ? requestedMethod
      : product.pickup_eligible && pickupEnabled ? "pickup" : "delivery";
    dismissSpecial();
    setClosedNoticeDismissed(true);
    window.sessionStorage.setItem(METHOD_ASKED_KEY, "1");
    setMethodAsked(true);
    setFulfilment(nextFulfilment);
    trackEvent("fulfilment_selected", { fulfilment: nextFulfilment, source: "daily_special_popup" });
    openProduct(product);
  };

  useEffect(() => {
    // The deep-link parameters are dropped from the address bar so the URL a
    // customer can bookmark, share or reload is the plain homepage rather than
    // one that reopens a customizer every time. Only those two: the campaign
    // parameters beside them are read by the first-party attribution capture.
    // Clearing the whole query string here would delete the attribution belonging
    // to the click that paid to arrive.
    const cleaned = withoutDeepLinkParams(window.location.href);
    if (cleaned) window.history.replaceState(null, "", cleaned);
  }, []);

  /**
   * What an ad landing does once, after the catalogue has arrived.
   *
   * A landing that opens a customizer sends the same view event a tap on the
   * offer card would, so the funnel counts it like any other look at the item.
   * One that cannot — an unknown, sold-out or withdrawn product, or a link that
   * only named a method — scrolls to the menu instead, which is the honest
   * landing for a click that was promised food.
   */
  const deepLinkLanded = useRef(false);
  useEffect(() => {
    if (deepLinkLanded.current || !catalog || showClosedNotice) return;
    if (!deepLink().fulfilment) return;
    deepLinkLanded.current = true;
    if (deepLinkProduct) trackProductViewed(deepLinkProduct);
    else menuRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [catalog, showClosedNotice, deepLinkProduct, trackProductViewed]);

  const siteSections: Record<string, React.ReactNode> = {
    promises: <>
        <section className="promise-strip" aria-label={`${businessName} ordering promises`}>
          {promises.map((promise, index) => <div key={promise.title}><b>0{index + 1}</b><span><strong>{promise.title}</strong><small>{promise.text}</small></span></div>)}
        </section>
    </>,
    menu: <>
        <section className="menu-section" id="menu" ref={menuRef}>
          <div className="section-heading">
            <div><p className="eyebrow dark"><span /> The menu</p><h2>What are you<br /><em>craving?</em></h2></div>
            <div className="menu-context">
              <span>Ordering for</span>
              <div className="segmented-control" role="group" aria-label="Ordering method">
                <button type="button" aria-pressed={fulfilment === "pickup"} className={fulfilment === "pickup" ? "active" : ""} onClick={() => chooseFulfilment("pickup")}>Pickup</button>
                <button type="button" aria-pressed={fulfilment === "delivery"} className={fulfilment === "delivery" ? "active" : ""} onClick={() => chooseFulfilment("delivery")}>Delivery</button>
              </div>
            </div>
          </div>
          {loadingError ? <div className="error-banner" role="alert">{loadingError}</div> : null}
          {!catalog && !loadingError ? <div className="menu-loading" role="status"><span />Loading the live menu…</div> : null}
          <nav className="category-tabs" aria-label="Menu categories">
            {visibleCategories.map((category) => <a key={category.id} href={`#category-${category.id}`}>{category.name}</a>)}
          </nav>
          {visibleCategories.map((category, categoryIndex) => {
            const products = productsIn(category.id);
            if (!products.length) return null;
            return (
              <div className="menu-category" id={`category-${category.id}`} key={category.id}>
                <div className="category-title"><span>0{categoryIndex + 1}</span><h3>{category.name}</h3><i /></div>
                <div className="product-grid">
                  {products.map((product, index) => {
                    const availability = product.configuration.availability as WeeklyAvailability | undefined;
                    const availableNow = isWithinWeeklyAvailability(availability);
                    return (
                    <article className={`product-card product-card--${(index % 4) + 1}`} key={product.id}>
                      <div className={`product-visual ${product.image_url ? "product-visual--image" : ""}`} style={product.image_url ? { backgroundImage: `url(${product.image_url})` } : undefined} aria-hidden="true">
                        {!product.image_url ? (product.product_type === "pizza" ? <div className="mini-pizza"><i /><i /><i /><i /></div> : product.product_type === "bundle" ? <div className="deal-type">DEAL<br />{String(index + 1).padStart(2, "0")}</div> : <div className="dip-cup">62</div>) : null}
                        {product.setup_required ? <span className="setup-ribbon">Setup required</span> : !availableNow ? <span className="setup-ribbon">{availability?.label ?? "Limited hours"}</span> : null}
                        {product.configuration.isNew ? <span className="new-badge">New</span> : null}
                      </div>
                      <div className="product-content">
                        <div className="product-kicker">{product.configuration.isNew ? "New on the menu" : product.product_type === "bundle" ? "Family favourite" : product.product_type === "pizza" ? "Make it yours" : "The essentials"}</div>
                        <h4>{product.name}</h4>
                        <p>{product.description}</p>
                        <div className="product-footer"><span><small>{product.product_type === "pizza" ? "from" : ""}</small>{formatMoney(product.base_price_cents)}</span>
                          <button disabled={Boolean(product.setup_required || product.sold_out || !availableNow)} onClick={() => openProduct(product)}>
                            {product.sold_out ? "Sold out" : product.setup_required ? "Owner setup" : !availableNow ? "Offer closed" : product.product_type === "simple" && !Array.isArray(product.configuration.sections) ? "Add" : "Customize"}<ArrowIcon />
                          </button>
                        </div>
                      </div>
                    </article>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </section>
    </>,
    deal: <>
        <section className="deal-feature" id="deals">
          <div className="deal-stamp">{String(content.dealBadge ?? "PICKUP ONLY").split(" ").map((word, index) => index === 0 ? <span key={word}>{word}<br /></span> : <b key={word}>{word}</b>)}</div>
          <div className="deal-copy"><p className="eyebrow"><span /> {String(content.dealEyebrow ?? "Pick it up & save")}</p><h2>{String(content.dealHeadline ?? "Two large. Six toppings.")}</h2><p>{String(content.dealDescription ?? "Split all six included toppings across both pizzas any way you want.")}</p></div>
          <div className="deal-price"><span>ONLY</span><strong>{String(content.dealPriceLabel ?? "$27.99")}</strong><a className="primary-button" href={`#category-${String(content.dealTargetCategoryId ?? "pickup-specials")}`}>Choose this deal <ArrowIcon /></a></div>
        </section>
    </>,
    hours: <>
        <section className="hours-section" id="hours">
          <div><p className="eyebrow dark"><span /> Hamilton&apos;s neighbourhood pizza</p><h2>Hot, local,<br /><em>ready when you are.</em></h2><p>Pickup at {businessAddress} or choose delivery and enter your Hamilton address at checkout.</p><a href={`tel:${phone.replace(/[^0-9+]/g, "")}`} onClick={() => trackEvent("phone_clicked", { location: "hours" })}>Call {phone} <ArrowIcon /></a></div>
          <div className="hours-card"><div className="hours-card-title"><span>Weekly hours</span><i>Hamilton time</i></div>
            {displayHours.map((entry) => <div className="hours-row" key={entry.weekday}><span>{entry.label}</span><b>{formatMinuteTime(entry.openMinute)} – {formatMinuteTime(entry.closeMinute)}</b></div>)}
            <small>Online orders are accepted until the configured closing time.</small>
          </div>
        </section>
    </>,
  };

  return (
    <div className={`customer-site${halloween ? " customer-site--halloween" : ""}`} style={theme}>
      <a className="skip-link" href="#menu">Skip to menu</a>
      {content.announcementEnabled && String(content.announcementText ?? "").trim() ? (
        <div className="announcement-bar">
          {String(content.announcementHref ?? "").trim()
            ? <a href={String(content.announcementHref)}>{String(content.announcementText)}</a>
            : <span>{String(content.announcementText)}</span>}
        </div>
      ) : null}
      {liveGiveaway ? (
        <div className="giveaway-strip">
          <span><b>Pizza 62 turns one!</b> Every order of {formatMoney(liveGiveaway.minimumCents).replace(".00", "")}+ before tax is an entry to win {liveGiveaway.prize} — until closing on {liveGiveaway.lastEntryDay}.</span>
          <Link href="/giveaway">How it works <ArrowIcon /></Link>
        </div>
      ) : null}
      {catalog && !store.open ? (
        <div className="closed-strip" role="status">
          <span className="closed-clock" aria-hidden="true">{store.changesAt ? opensIn : "—"}</span>
          <span><strong>We&apos;re closed right now.</strong> {store.changesAt ? `Opens ${opensAtLabel}.` : "Opening hours are not set."} You can still order ahead.</span>
          <button onClick={() => { setClosedNoticeDismissed(true); menuRef.current?.scrollIntoView({ behavior: "smooth" }); }}>Order for later</button>
        </div>
      ) : null}
      <header className="public-header">
        <a className="brand" href="#top" aria-label={`${businessName} home`}>
          <BrandLogo src={logoUrl} name={businessName} />
          <span className="brand-copy"><small>Hamilton, Ontario</small></span>
        </a>
        <nav aria-label="Primary navigation">
          <a href="#offers">Offers</a>
          <a href="#menu">Menu</a>
          <a href="#hours">Hours</a>
          <Link href="/gift-cards">Gift cards</Link>
          <Link href="/track">Track order</Link>
        </nav>
        <div className="header-actions">
          <nav className="header-shortcuts" aria-label="Mobile navigation">
            <a href="#offers">Offers</a>
            <a href="#menu">Menu</a>
            <Link href="/track">Track</Link>
          </nav>
          <a className="phone-link" href={`tel:${phone.replace(/[^0-9+]/g, "")}`} onClick={() => trackEvent("phone_clicked", { location: "header" })}>{phone}</a>
          <button className="cart-pill" onClick={() => { setCartOpen(true); trackEvent("cart_viewed", { currency: "CAD", value: (cartQuote?.totals.totalCents ?? 0) / 100, items: commerceItems(cart) }); }} aria-label={`Open cart with ${cartItemCount} item${cartItemCount === 1 ? "" : "s"}`}>
            <span>Bag</span><b>{cartItemCount}</b>
          </button>
        </div>
      </header>

      <main id="top">
        {newYear ? <NewYearOffer offer={newYear} midnight={midnightTonight} pickup={pickupEnabled} delivery={deliveryEnabled} onChoose={openDailySpecial} /> : null}
        {halloween ? <section className="halloween-banner" aria-labelledby="halloween-heading">
          <HalloweenMark className="halloween-banner__art" />
          <div className="halloween-banner__copy">
            <p className="halloween-kicker">Halloween at {businessName} · October 30–31</p>
            <h2 id="halloween-heading">All treats.{halloweenOffer ? <> <em>$1 wings.</em></> : <> <em>No tricks.</em></>}</h2>
            <p>{halloweenOffer ? "Your favourite wings, $1 each. Pickup or delivery. A frightfully good feast." : "Bring your appetite. We’ll take care of the Halloween feast."}</p>
            {halloweenOffer ? <small>Up to 40 wings · plus tax · usual delivery minimum &amp; fee apply</small> : null}
          </div>
          {halloweenOffer ? <div className="halloween-banner__actions">
            {pickupEnabled && halloweenOffer.pickup_eligible ? <button type="button" onClick={() => openDailySpecial(halloweenOffer, "pickup")}>Pickup wings <ArrowIcon /></button> : null}
            {deliveryEnabled && halloweenOffer.delivery_eligible ? <button type="button" onClick={() => openDailySpecial(halloweenOffer, "delivery")}>Deliver wings <ArrowIcon /></button> : null}
          </div> : <a className="halloween-menu-link" href="#menu">Explore the menu <ArrowIcon /></a>}
        </section> : null}
        <section className="offers-first" id="offers" aria-labelledby="offers-title">
          <div className="offers-first__heading">
            <div>
              <p className="eyebrow dark"><span /> Today at Pizza 62</p>
              <h2 id="offers-title">Start with<br /><em>a special.</em></h2>
            </div>
            <p>See today&apos;s available specials first, plus the ongoing pickup and family offers configured in our live menu.</p>
          </div>
          {!catalog && !loadingError ? <div className="offers-loading" role="status"><span />Loading today&apos;s offers…</div> : null}
          {loadingError ? <div className="error-banner" role="alert">Offers are temporarily unavailable. The rest of the site is still available below.</div> : null}
          {catalog && homepageOffers.length ? (
            <div className="offers-track" aria-label="Current offers">
              {homepageOffers.map(({ product, availability, availableNow, featured }) => {
                const pickupOnly = Boolean(product.pickup_eligible && !product.delivery_eligible);
                const categoryName = categories.find((category) => category.id === product.category_id)?.name ?? "Offer";
                const unavailable = Boolean(product.setup_required || product.sold_out || (availability && !availableNow));
                // A featured offer that is running says what it is — "Game day ·
                // Aug 29–30" is the reason to look at the card, and "Available
                // today" throws that away on the one card where it matters.
                const highlighted = featured && !unavailable;
                const badge = highlighted
                  ? String(availability?.label ?? "Featured offer")
                  : availability
                    ? (availableNow ? "Available today" : String(availability.label ?? "Limited hours"))
                    : pickupOnly ? "Pickup special" : categoryName;
                return (
                  <article className={`offer-card ${highlighted ? "offer-card--featured" : availability && availableNow ? "offer-card--today" : ""}`} key={product.id}>
                    <div className="offer-card__meta"><span>{badge}</span><small>{pickupOnly ? "Pickup only" : "Pickup or delivery"}</small></div>
                    <h3>{product.name}</h3>
                    <p>{product.description}</p>
                    <div className="offer-card__footer">
                      <strong><small>from</small>{formatMoney(product.base_price_cents)}</strong>
                      <button type="button" disabled={unavailable} onClick={() => openOffer(product)}>
                        {product.sold_out ? "Sold out" : product.setup_required ? "Owner setup" : availability && !availableNow ? "Not available now" : pickupOnly && fulfilment === "delivery" ? "Switch to pickup" : "Choose offer"}<ArrowIcon />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : null}
          <a className="offers-first__all" href="#category-deals">See the complete deals menu <ArrowIcon /></a>
        </section>

        <section className="hero-section">
          <div className="hero-grain" aria-hidden="true" />
          <div className="hero-copy">
            <p className="eyebrow"><span /> {String(content.heroEyebrow ?? "Hamilton-made since the first slice")}</p>
            <h1>{String(content.heroHeadline ?? "Big flavour.")}<br /><em>{String(content.heroAccent ?? "Zero fuss.")}</em></h1>
            <p className="hero-lede">{String(content.heroDescription ?? "Hot pizza, honest prices, and the kind of local service that remembers your order.")}</p>
            <div className="hero-method" role="group" aria-label="Choose how to get your order">
              <button aria-pressed={fulfilment === "delivery"} className={fulfilment === "delivery" ? "active" : ""} onClick={() => chooseFulfilment("delivery")}>
                <span className="method-icon">D</span><span><b>Delivery</b><small>About {String(ordering.deliveryEstimateMinutes ?? 30)} min</small></span><ArrowIcon />
              </button>
              <button aria-pressed={fulfilment === "pickup"} className={fulfilment === "pickup" ? "active" : ""} onClick={() => chooseFulfilment("pickup")}>
                <span className="method-icon">P</span><span><b>Pickup</b><small>About {String(ordering.pickupEstimateMinutes ?? 15)} min</small></span><ArrowIcon />
              </button>
            </div>
            <div className="hero-note"><span className={`pulse-dot ${store.open ? "" : "pulse-dot--closed"}`} /> {
              ordering.paused ? String(ordering.pauseMessage ?? "Online ordering is temporarily paused")
              // A closure explains itself. Falling back to the weekly schedule
              // here would tell a customer the store opens at 11 on a day it is
              // shut all day, which is worse than saying nothing.
              : store.closure ? `${store.closure.scope === "delivery" ? "Delivery closed" : store.closure.scope === "pickup" ? "Pickup closed" : "Closed"} · ${store.closure.reason}${store.changesAt ? ` · back ${new Date(store.changesAt).toLocaleString("en-CA", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone })}` : ""}`
              : store.open ? `Open now${orderingEndsIn ? ` · last orders in ${orderingEndsIn}` : store.changesAt ? ` · until ${new Date(store.changesAt).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit", timeZone })}` : ""}`
              // Past the cutoff the doors are open but the kitchen has stopped.
              // Saying "closed" would be a lie a customer standing outside can see.
              : store.acceptingUntil ? "Last orders have gone in for tonight · order ahead for tomorrow"
              : `Closed · opens ${opensAtLabel}${opensIn ? ` (in ${opensIn})` : ""}`
            }</div>
          </div>
          <div className={`hero-art ${heroImageUrl ? "hero-art--photo" : ""}`} role="img" style={heroImageUrl ? { backgroundImage: `url(${heroImageUrl})` } : undefined} aria-label={heroImageUrl ? `${businessName} food photograph` : "A playful illustration of a fresh pizza"}>
            {heroImageUrl ? null : <div className="pizza-scene">
              <div className="pizza-shadow" />
              <div className="pizza-disc">
                <span className="topping pepperoni p1" /><span className="topping pepperoni p2" /><span className="topping pepperoni p3" />
                <span className="topping basil b1" /><span className="topping basil b2" /><span className="topping basil b3" />
                <span className="topping onion o1" /><span className="topping onion o2" />
                <span className="pizza-slice-line l1" /><span className="pizza-slice-line l2" /><span className="pizza-slice-line l3" />
                <PizzaMark large />
              </div>
              <div className="floating-tag floating-tag--top"><small>FROM</small><strong>$8.99*</strong><span>*pickup only · medium · 1 topping</span></div>
              <div className="floating-tag floating-tag--bottom"><strong>13%</strong><span>HST, calculated right</span></div>
              <div className="scribble-note">made fresh<br />for Hamilton ↗</div>
            </div>}
          </div>
          <div className="hero-marquee" aria-hidden="true"><span>PIZZA • WINGS • DEALS • PICKUP • DELIVERY • HAMILTON •&nbsp;</span><span>PIZZA • WINGS • DEALS • PICKUP • DELIVERY • HAMILTON •&nbsp;</span></div>
        </section>

        {sectionOrder.map((id) => sectionVisible(id) ? <Fragment key={id}>{siteSections[id]}</Fragment> : null)}
      </main>

      <footer className="public-footer">
        <div className="footer-brand"><BrandLogo src={logoUrl} name={businessName} chip /><p>{String(content.footerTagline ?? "Hamilton pizza made for real life.")}</p></div>
        <div><b>Order</b><a href="#offers">Offers</a><a href="#menu">Menu</a><Link href="/gift-cards">Gift cards</Link><Link href="/track">Track an order</Link></div>
        <div><b>Information</b><a href="#hours">Hours & delivery</a><Link href="/privacy">Privacy</Link><Link href="/accessibility">Accessibility</Link></div>
        <div><b>Restaurant</b><a href={`tel:${phone.replace(/[^0-9+]/g, "")}`} onClick={() => trackEvent("phone_clicked", { location: "footer" })}>{phone}</a>{String(content.socialInstagram ?? "").trim() ? <a href={String(content.socialInstagram)} rel="noreferrer">Instagram</a> : null}{String(content.socialFacebook ?? "").trim() ? <a href={String(content.socialFacebook)} rel="noreferrer">Facebook</a> : null}<Link href="/admin">Staff portal</Link></div>
        <small>© {new Intl.DateTimeFormat("en-CA", { year: "numeric", timeZone }).format(now)} {businessName}. Prices shown in Canadian dollars.</small>
      </footer>

      {showDailySpecial ? (
        <div className="modal-backdrop special-backdrop" role="presentation" onMouseDown={dismissSpecial}>
          <div ref={specialDialogRef} className={`special-popup${newYear ? " special-popup--new-year" : halloweenOffer ? " special-popup--halloween" : ""}`} data-watermark={specialDay.toUpperCase()} role="dialog" aria-modal="true" aria-labelledby="special-title" tabIndex={-1} onMouseDown={(event) => event.stopPropagation()}>
            <button type="button" className="modal-close" onClick={dismissSpecial} aria-label={`Close ${specialDay} special`}>×</button>
            {newYear ? <NewYearOffer popup offer={newYear} midnight={midnightTonight} pickup={pickupEnabled} delivery={deliveryEnabled}
              onChoose={openDailySpecial} others={specials.filter((product) => product !== newYear)} onBrowse={() => {
                dismissSpecial();
                setMethodAsked(true);
                document.getElementById("offers")?.scrollIntoView();
              }} /> : halloweenOffer ? <HalloweenReveal
              offer={halloweenOffer}
              otherSpecials={specials.filter((product) => product.id !== HALLOWEEN_WINGS_PRODUCT_ID)}
              businessName={businessName}
              pickupEnabled={pickupEnabled}
              deliveryEnabled={deliveryEnabled}
              onChoose={openDailySpecial}
            /> : <>
              <div className="special-popup__intro">
                <p className="eyebrow"><span /> {specialDay} special</p>
                <h2 id="special-title">Today&apos;s<br /><em>special{specials.length === 1 ? "" : "s"}.</em></h2>
                <p>Here&apos;s what&apos;s on today at {businessName}.</p>
              </div>
              <div className="special-popup__offers">
                {specials.map((product, index) => {
                  const availability = product.configuration.availability as WeeklyAvailability | undefined;
                  const how = product.pickup_eligible && product.delivery_eligible ? "Pickup or delivery" : product.pickup_eligible ? "Pickup only" : "Delivery only";
                  const perUnit = product.configuration.quantitySelectable ? String(product.configuration.unitLabel ?? "item") : null;
                  return <article className={`special-offer${index === 0 ? " special-offer--primary" : ""}`} key={product.id}>
                    <span>{availability?.label ?? how}</span>
                    <h3>{product.name}</h3>
                    <p>{product.description}</p>
                    <strong>{product.product_type === "pizza" ? <small>from </small> : null}{formatMoney(product.base_price_cents)}{perUnit ? <small> each</small> : null}</strong>
                    <button type="button" onClick={() => openDailySpecial(product)}>Order now <ArrowIcon /></button>
                  </article>;
                })}
              </div>
            </>}
          </div>
        </div>
      ) : null}

      {showMethodPrompt ? (
        <div className="modal-backdrop" role="presentation" onMouseDown={() => answerMethodPrompt()}>
          <div ref={methodDialogRef} className="delivery-gate method-gate" role="dialog" aria-modal="true" aria-labelledby="method-title" tabIndex={-1} onMouseDown={(event) => event.stopPropagation()}>
            <button type="button" className="modal-close" onClick={() => answerMethodPrompt()} aria-label="Close">×</button>
            <div className="gate-number">01</div><p className="eyebrow dark"><span /> Before you build your order</p>
            <h2 id="method-title">Delivery, or<br /><em>picking it up?</em></h2>
            <p>Timing, the delivery fee and which offers you can use all follow from this. Pick one now — you can switch it any time from the menu.</p>
            <div className="method-choices">
              <button type="button" className="method-choice" onClick={() => answerMethodPrompt("delivery")}>
                <span className="method-icon">D</span>
                <span><b>Deliver it to me</b><small>About {String(ordering.deliveryEstimateMinutes ?? 30)} min · {deliveryFeeCents === 0 ? "no delivery fee" : `${deliveryFeeVaries ? "from " : ""}${formatMoney(deliveryFeeCents)} delivery`}</small></span>
                <ArrowIcon />
              </button>
              <button type="button" className="method-choice" onClick={() => answerMethodPrompt("pickup")}>
                <span className="method-icon">P</span>
                <span><b>I&apos;ll pick it up</b><small>About {String(ordering.pickupEstimateMinutes ?? 15)} min · {businessAddress}</small></span>
                <ArrowIcon />
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {deliveryGate ? (
        <div className="modal-backdrop" role="presentation" onMouseDown={() => setDeliveryGate(false)}>
          <form ref={deliveryDialogRef} className="delivery-gate" role="dialog" aria-modal="true" aria-labelledby="delivery-title" tabIndex={-1} onSubmit={(event) => { event.preventDefault(); screenPostalCode(); }} onMouseDown={(event) => event.stopPropagation()}>
            <button type="button" className="modal-close" onClick={() => setDeliveryGate(false)} aria-label="Close">×</button>
            <div className="gate-number">01</div><p className="eyebrow dark"><span /> Quick delivery check</p>
            <h2 id="delivery-title">Are we in your<br /><em>neighbourhood?</em></h2>
            <p>Enter your postal code for an initial Hamilton-area screen. Your full address is collected at checkout; no third-party address provider is used.</p>
            <label>Postal code<input autoFocus value={postalCode} onChange={(event) => setPostalCode(event.target.value)} placeholder="L8K 4S2" autoComplete="postal-code" /></label>
            {gateMessage ? <div className={gateMessage.startsWith("This") ? "gate-success" : "gate-error"} role="status">{gateMessage}</div> : null}
            <button type="submit" className="primary-button">Check my area <ArrowIcon /></button>
            <button type="button" className="text-button" onClick={() => chooseFulfilment("pickup")}>I&apos;ll pick it up instead</button>
          </form>
        </div>
      ) : null}

      {showClosedNotice ? (
        <div className="modal-backdrop" role="presentation" onMouseDown={() => setClosedNoticeDismissed(true)}>
          <div ref={closedDialogRef} className="delivery-gate closed-gate" role="dialog" aria-modal="true" aria-labelledby="closed-title" tabIndex={-1} onMouseDown={(event) => event.stopPropagation()}>
            <button className="modal-close" onClick={() => setClosedNoticeDismissed(true)} aria-label="Close">×</button>
            <div className="closed-face" aria-hidden="true"><i /><b /></div>
            <p className="eyebrow dark"><span /> Kitchen closed</p>
            <h2 id="closed-title">We&apos;re closed,<br /><em>but not for long.</em></h2>
            {store.changesAt ? <p>{businessName} opens <strong>{opensAtLabel}</strong> — that&apos;s in {opensIn}. Build your order now and schedule it for any time we&apos;re open; we&apos;ll start it then.</p> : <p>Opening hours have not been set yet. Please call {phone} to order.</p>}
            <div className="hours-preview">{displayHours.map((entry) => <div key={entry.weekday} className={entry.weekday === zonedParts(now, timeZone).weekday ? "today" : ""}><span>{entry.label}</span><b>{formatMinuteTime(entry.openMinute)} – {formatMinuteTime(entry.closeMinute)}</b></div>)}</div>
            <button className="primary-button" onClick={() => { setClosedNoticeDismissed(true); menuRef.current?.scrollIntoView({ behavior: "smooth" }); }}>Schedule an order <ArrowIcon /></button>
            <a className="text-button" href={`tel:${phone.replace(/[^0-9+]/g, "")}`} onClick={() => trackEvent("phone_clicked", { location: "closed_notice" })}>Call {phone}</a>
          </div>
        </div>
      ) : null}

      {openCustomizerFor && catalog ? (
        openCustomizerFor.product_type === "pizza" ? <PizzaCustomizer
          product={openCustomizerFor}
          variations={catalog.variations.filter((variation) => variation.product_id === openCustomizerFor.id)}
          toppings={catalog.toppings}
          halfToppingUnitsBps={halfToppingUnitsBps}
          onClose={closeCustomizer}
          onAdd={addCustomizedLine}
        /> : <GenericCustomizer
          product={openCustomizerFor}
          toppings={catalog.toppings}
          halfToppingUnitsBps={halfToppingUnitsBps}
          onClose={closeCustomizer}
          onAdd={addCustomizedLine}
        />
      ) : null}

      {cartOpen ? (
        <CartDrawer
          cart={cart}
          quote={cartQuote}
          loading={cartQuoteLoading}
          failed={cartQuoteFailed}
          onRetry={retryCartQuote}
          fulfilment={fulfilment}
          toppingNames={toppingNames}
          recommendations={upsellRecommendations}
          giveaway={liveGiveaway}
          onClose={() => setCartOpen(false)}
          onRemove={removeLine}
          onUpsell={openUpsell}
          onCheckout={() => { setCartOpen(false); setCheckoutOpen(true); trackEvent("checkout_started", { currency: "CAD", value: (cartQuote?.totals.totalCents ?? 0) / 100, items: commerceItems(cart) }); }}
        />
      ) : null}

      {checkoutOpen ? (
        <Checkout
          cart={cart}
          fulfilment={fulfilment}
          toppingNames={toppingNames}
          settings={catalog?.settings ?? {}}
          integrations={catalog?.integrations ?? { clover: false, email: false }}
          store={store}
          hours={hours}
          timeZone={timeZone}
          now={now}
          giveaway={liveGiveaway}
          onClose={() => setCheckoutOpen(false)}
          // An empty bag has nothing to check out. Staying on a review screen
          // with no items and a disabled pay button is a dead end.
          onRemove={(key) => removeLine(key, true)}
          onConfirmed={completeOrder}
        />
      ) : null}

      {confirmation ? (
        <Confirmation result={confirmation} onClose={() => setConfirmation(null)} />
      ) : null}
    </div>
  );
}

/**
 * One cart line, described the way the customer built it.
 *
 * Shared by the bag and the review screen so the two cannot describe the same
 * pizza differently — the review screen used to show `1 x Large Pizza` and
 * nothing else, which is exactly the point at which someone stops to check
 * whether the half-and-half they spent two minutes building survived.
 *
 * `omitToppings` holds topping ids, so the names come from the catalog map the
 * storefront already has; an id that no longer resolves is dropped rather than
 * printed raw.
 */
function lineOptions(line: CartLine, toppingNames: Map<string, string>): string[] {
  const options: string[] = [];
  if (line.variationName) options.push(line.variationName);
  if (line.extraCheese) options.push("Extra cheese");
  // A recipe topping left off is listed once, as "No …", not also as a topping.
  for (const topping of line.toppings ?? []) {
    if (!line.omitToppings?.includes(topping.toppingId)) options.push(toppingText(topping));
  }
  const drinks = drinkSummary(line.modifiers ?? [], line.modifierSections ?? []);
  const drinkIds = new Set(drinks.flatMap((entry) => [...entry.ids]));
  for (const modifier of line.modifiers ?? []) {
    if (drinkIds.has(modifier.id)) continue;
    options.push(`${modifier.label}: ${modifier.values.map((value) => toppingText(value)).join(", ")}`);
  }
  for (const omitted of line.omitToppings ?? []) {
    const name = toppingNames.get(omitted);
    if (name) options.push(`No ${name.toLowerCase()}`);
  }
  options.push(...drinks.filter((entry) => entry.text).map((entry) => `Included drinks: ${entry.text}`));
  return options;
}

// Half-and-half selection, the way pizzapizza.ca does it: pick the topping, then
// place it on the left, the whole pizza, or the right. A half consumes only the
// owner-configured share of the included allowance, so the price follows.
/**
 * The cart.
 *
 * H-23: switching pickup to delivery used to leave ineligible items sitting in
 * the cart, priced as if nothing had changed, until the server rejected the
 * whole order at the last step of checkout. The quote now reports per-line
 * problems by cart position, so an item that cannot be ordered says so *here*,
 * next to a button that removes it, rather than at the payment screen.
 */
function CartDrawer({ cart, quote, loading, failed, onRetry, fulfilment, toppingNames, recommendations, giveaway, onClose, onRemove, onUpsell, onCheckout }: {
  cart: CartLine[];
  quote: Quote | null;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  fulfilment: "pickup" | "delivery";
  toppingNames: Map<string, string>;
  recommendations: UpsellRecommendation<Product>[];
  giveaway: PublicGiveaway | null;
  onClose: () => void;
  onRemove: (key: string) => void;
  onUpsell: (recommendation: UpsellRecommendation<Product>) => void;
  onCheckout: () => void;
}) {
  const dialogRef = useDialogBehavior<HTMLElement>(true, onClose);
  const totals = quote?.totals ?? EMPTY_TOTALS;
  const quoteMoney = (cents: number) => cart.length && !quote ? "—" : formatMoney(cents);
  const lineIssue = (index: number) => quote?.issues.find((issue) => issue.index === index) ?? null;
  const orderIssues = quote?.issues.filter((issue) => issue.index === null) ?? [];
  const blocked = Boolean(quote && !quote.ok);
  return <div className="drawer-backdrop" role="presentation" onMouseDown={onClose}><aside ref={dialogRef} className="cart-drawer" role="dialog" aria-modal="true" aria-labelledby="cart-title" tabIndex={-1} onMouseDown={(event) => event.stopPropagation()}><div className="drawer-head"><div><p className="eyebrow dark"><span /> {fulfilment}</p><h2 id="cart-title">Your order</h2></div><button className="modal-close" onClick={onClose} aria-label="Close cart">×</button></div>
    <div className="cart-lines">{cart.length ? <>
      {cart.map((line, index) => { const issue = lineIssue(index); return <article className={`cart-line${issue ? " cart-line--blocked" : ""}`} key={line.key}><span className="line-number">{String(index + 1).padStart(2, "0")}</span><div><h3>{line.name}</h3>{lineOptions(line, toppingNames).map((option, position) => <small key={`${position}-${option}`}>{option}</small>)}{line.specialInstructions ? <small>Note: {line.specialInstructions}</small> : null}{issue ? <p className="cart-line-issue" role="status">{issue.message}</p> : null}<button onClick={() => onRemove(line.key)}>Remove</button></div><strong>{quote?.lines.find((entry) => entry.index === index) ? formatMoney(quote.lines.find((entry) => entry.index === index)!.lineTotalCents) : "—"}</strong></article>; })}
      <UpsellTray recommendations={recommendations} onChoose={onUpsell} />
    </> : <div className="empty-cart"><PizzaMark large /><h3>Your bag is empty</h3><p>Add something delicious from the live menu.</p></div>}</div>
    <div className="cart-summary">
      <div><span>Subtotal</span><b>{quoteMoney(totals.menuSubtotalCents)}</b></div>
      {totals.discountCents > 0 ? <div className="cart-discount"><span>Discount</span><b>−{formatMoney(totals.discountCents)}</b></div> : null}
      {fulfilment === "delivery" ? <div><span>Delivery</span><b>{!quote ? "—" : totals.deliveryFeeCents === 0 ? "Free" : formatMoney(totals.deliveryFeeCents)}</b></div> : null}
      <div><span>HST{quote ? ` ${(quote.taxRateBps / 100).toFixed(0)}%` : ""}</span><b>{quoteMoney(totals.taxCents)}</b></div>
      <div className="cart-total"><span>Total{loading ? <small>Updating…</small> : quote ? <small>Priced by Pizza 62</small> : null}</span><b>{quoteMoney(totals.totalCents)}</b></div>
      {cart.length && quote ? <GiveawayProgress giveaway={giveaway} totals={totals} /> : null}
      {orderIssues.map((issue) => <p className="cart-blocker" role="status" key={issue.code}>{issue.message}</p>)}
      {failed ? <p className="form-error" role="alert">Unable to update prices. <button type="button" onClick={onRetry}>Retry pricing</button></p> : null}
      <button className="primary-button" disabled={!cart.length || loading || !quote || blocked} onClick={onCheckout}>Go to checkout <ArrowIcon /></button>
      <p className="secure-note">Every price here is calculated by Pizza 62, not by your browser, so this is what you will be charged.</p>
    </div>
  </aside></div>;
}

function UpsellTray({ recommendations, onChoose }: {
  recommendations: UpsellRecommendation<Product>[];
  onChoose: (recommendation: UpsellRecommendation<Product>) => void;
}) {
  const signature = recommendations.map(({ product, ruleId }) => `${ruleId}:${product.id}`).join("|");
  const lastImpression = useRef("");
  useEffect(() => {
    if (!signature || lastImpression.current === signature) return;
    lastImpression.current = signature;
    trackEvent("upsell_impression", {
      placement: "cart",
      productIds: recommendations.map(({ product }) => product.id),
      ruleIds: recommendations.map(({ ruleId }) => ruleId),
    });
  }, [signature, recommendations]);

  if (!recommendations.length) return null;
  return <section className="upsell-tray" aria-labelledby="upsell-title">
    <div className="upsell-tray__heading">
      <div><span>Complete your order</span><h3 id="upsell-title">A little something extra?</h3></div>
      <small>Picked for your bag</small>
    </div>
    <div className="upsell-list">
      {recommendations.map((recommendation) => {
        const { product, reason } = recommendation;
        const requiresChoices = hasCustomizer(product);
        return <article className="upsell-card" key={`${recommendation.ruleId}-${product.id}`}>
          <div className={`upsell-card__image${product.image_url ? " has-image" : ""}`} style={product.image_url ? { backgroundImage: `url(${product.image_url})` } : undefined} aria-hidden="true">
            {!product.image_url ? product.name.slice(0, 2).toUpperCase() : null}
          </div>
          <div className="upsell-card__copy"><small>{reason}</small><strong>{product.name}</strong><span>{requiresChoices ? "from " : ""}{formatMoney(product.base_price_cents)}</span></div>
          <button type="button" onClick={() => onChoose(recommendation)} aria-label={`${requiresChoices ? "Choose" : "Add"} ${product.name}`}>
            {requiresChoices ? "Choose" : "Add"}<span aria-hidden="true">+</span>
          </button>
        </article>;
      })}
    </div>
  </section>;
}

function Checkout({ cart, fulfilment, toppingNames, settings, integrations, store, hours, timeZone, now, giveaway, onClose, onRemove, onConfirmed }: { cart: CartLine[]; fulfilment: "pickup" | "delivery"; toppingNames: Map<string, string>; settings: Catalog["settings"]; integrations: Catalog["integrations"]; store: StoreStatus; hours: WeeklyHours; timeZone: string; now: number; giveaway: PublicGiveaway | null; onClose: () => void; onRemove: (key: string) => void; onConfirmed: (result: Record<string, unknown>) => void }) {
  const dialogRef = useDialogBehavior<HTMLElement>(true, onClose);
  const [name, setName] = useState(""); const [phone, setPhone] = useState(""); const [email, setEmail] = useState("");
  const [line1, setLine1] = useState(""); const [unit, setUnit] = useState(""); const [postalCode, setPostalCode] = useState(""); const [deliveryInstructions, setDeliveryInstructions] = useState("");
  const [tip, setTip] = useState(0); const [customTip, setCustomTip] = useState(""); const [tipMode, setTipMode] = useState<"preset" | "custom">("preset");
  const [couponInput, setCouponInput] = useState(""); const [couponCode, setCouponCode] = useState("");
  // A second, separate box. Never merged with the promo one: a coupon reduces
  // the taxable food subtotal and a gift card pays a tax-inclusive total, so
  // they are different money doing different things, and one input that had to
  // guess which had been typed would sometimes guess wrong about HST.
  const [giftCardInput, setGiftCardInput] = useState(""); const [giftCardCode, setGiftCardCode] = useState("");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [scheduleType, setScheduleType] = useState<"asap" | "scheduled">(store.open ? "asap" : "scheduled"); const [scheduledFor, setScheduledFor] = useState("");
  const [chosenPaymentMethod, setPaymentMethod] = useState<"pay_at_store" | "online">(fulfilment === "delivery" ? "online" : "pay_at_store");
  const [submitting, setSubmitting] = useState(false); const [error, setError] = useState("");
  // Inline card entry, when Clover is configured for it and the SDK actually
  // loads. `cardFormBlocked` is the fallback signal: blockers stop payment
  // iframes often enough that the hosted page has to stay reachable, so a
  // failure here silently returns the customer to the redirect they had before.
  const [cardForm, setCardForm] = useState<CloverCardFormHandle | null>(null);
  const [cardFormBlocked, setCardFormBlocked] = useState(false);
  const cloverIframe = integrations.cloverIframe;
  const inlineCardAvailable = Boolean(cloverIframe?.enabled && cloverIframe.publicToken) && !cardFormBlocked;
  // C-07: one durable idempotency key per checkout attempt. It survives refreshes,
  // back-navigation and double-clicks. Only a confirmed decline starts a fresh
  // attempt; ambiguous failures retain the key to prevent duplicate charges.
  const [idempotencyKey, setIdempotencyKey] = useState(() => {
    if (typeof window === "undefined") return `${crypto.randomUUID()}-${crypto.randomUUID()}`;
    const storageKey = "p62_checkout_idempotency";
    const existing = window.localStorage.getItem(storageKey);
    if (existing) return existing;
    const generated = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
    window.localStorage.setItem(storageKey, generated);
    return generated;
  });
  const clearIdempotencyKey = () => {
    if (typeof window !== "undefined") window.localStorage.removeItem("p62_checkout_idempotency");
  };
  const tipPresets = (settings.taxAndTips?.value.tipPresetBps as number[] | undefined) ?? [1000, 1500, 1800];
  const estimate = fulfilment === "delivery" ? settings.ordering?.value.deliveryEstimateMinutes ?? 30 : settings.ordering?.value.pickupEstimateMinutes ?? 15;
  // Only times the kitchen can accept are offered, so a closed store still takes
  // orders and nobody picks a slot the server has to reject.
  const slots = useMemo(
    () => nextOrderSlots({ now, hours, timeZone, leadMinutes: Number(estimate) }),
    [now, hours, timeZone, estimate],
  );
  const slotLabel = (timestamp: number) => new Date(timestamp).toLocaleString("en-CA", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone });

  // The tip as the order API will receive it. A custom amount is entered in
  // dollars and sent in cents; an unparseable entry means no tip rather than a
  // guessed one.
  const customTipCents = Math.round(Number(customTip.replace(/[^0-9.]/g, "")) * 100);
  const tipRequest = tipMode === "custom"
    ? Number.isFinite(customTipCents) && customTipCents > 0
      ? ({ type: "custom", amountCents: customTipCents } as const)
      : ({ type: "none" } as const)
    : tip
      ? ({ type: "percentage", valueBps: tip } as const)
      : ({ type: "none" } as const);

  // H-24: the review screen is priced by the server, on exactly the cart, tip,
  // coupon and time that will be submitted. Whatever it shows is what will be
  // charged — there is no browser-side arithmetic left to disagree with it.
  const { quote, loading: quoting, failed: quoteFailed, retry: retryQuote } = useOrderQuote({
    cart,
    fulfilment,
    revision: JSON.stringify(settings),
    tip: tipRequest,
    couponCode: couponCode || undefined,
    giftCardCode: giftCardCode || undefined,
    schedule: { type: scheduleType, scheduledFor: scheduleType === "scheduled" && scheduledFor ? Number(scheduledFor) : undefined },
    address: { line1, unit, postalCode },
  });
  const totals = quote?.totals ?? EMPTY_TOTALS;
  const quoteMoney = (cents: number) => quote ? formatMoney(cents) : "—";
  const blockingIssues = quote?.issues ?? [];
  // Orders over the limit must be paid online (lib/order-policy.ts). The server
  // refuses them either way; this moves the customer to card before they try,
  // and back to their own choice if the cart drops under the limit again.
  //
  // Both that switch and whether the card form is shown go by the last price
  // the server gave, not the one being fetched. A tip tap or promo code
  // re-prices the order, and while it does `quote` is null; deciding from that
  // gap unmounted Clover's card form and wiped the card the customer had typed.
  const [settledQuote, setSettledQuote] = useState(quote);
  if (quote && quote !== settledQuote) setSettledQuote(quote);
  const settledAmountDueCents = (quote ?? settledQuote)?.totals.amountDueCents ?? 0;
  const payAtStoreOverLimit = settledAmountDueCents > WEBSITE_PAY_AT_STORE_LIMIT_CENTS;
  const paymentMethod = payAtStoreOverLimit ? "online" : chosenPaymentMethod;
  const contactComplete = name.trim().length > 1 && phone.trim().length >= 10 && /\S+@\S+\.\S+/.test(email);
  const addressComplete = fulfilment !== "delivery" || (line1.trim().length > 3 && postalCode.trim().length >= 6);

  /**
   * The order restated as three plain facts: where it is going, when it will be
   * there, and how it is being paid for.
   *
   * Before this, none of them appeared in the summary at all — the destination
   * was three fields in a fieldset, the time was a radio group, and the payment
   * method was a third fieldset below both. A customer checking their order
   * before paying had to re-read the form they had just filled in and assemble
   * the answer themselves, which is exactly the moment people abandon a
   * checkout, and exactly the moment a pickup order gets placed as a delivery.
   *
   * An incomplete answer renders as the thing still to do rather than as blank
   * space, so the summary never quietly omits a decision.
   */
  const storeAddress = String(settings.business?.value.address ?? "55 Parkdale Ave N, Hamilton, ON L8H 5W7");
  const itemCount = cart.reduce((count, line) => count + line.quantity, 0);
  const destination = fulfilment === "delivery"
    ? addressComplete
      ? [line1.trim(), unit.trim() ? `Unit ${unit.trim()}` : "", "Hamilton", postalCode.trim().toUpperCase()].filter(Boolean).join(", ")
      : ""
    : storeAddress;
  const readyAt = scheduleType === "scheduled"
    ? scheduledFor ? slotLabel(Number(scheduledFor)) : ""
    : `As soon as possible · about ${String(estimate)} min`;
  const payingWith = totals.giftCardAppliedCents > 0 && totals.amountDueCents === 0
    ? "Gift card — nothing else to pay"
    : paymentMethod === "online"
      ? inlineCardAvailable ? "Card, entered on this page" : "Card, on Clover's secure page"
      : fulfilment === "delivery" ? "Cash, debit or card to the driver" : "Cash, debit or card at the store";

  const submit = async () => {
    setSubmitting(true); setError(""); trackEvent("payment_attempted", { paymentMethod });
    try {
      // The card is turned into a single-use token before the order is sent, so
      // a card the customer mistyped fails here — with the form still in front of
      // them and nothing created — rather than after an order row exists.
      let paymentToken: string | undefined;
      // Nothing is owed, so there is no card to tokenise. Asking Clover for a
      // token here would fail on the empty fields of a form the customer was
      // never given a reason to fill in.
      if (paymentMethod === "online" && cardForm && totals.amountDueCents > 0) {
        try {
          paymentToken = await cardForm.tokenize();
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : "Please check the card details.");
          setSubmitting(false);
          return;
        }
      }
      const response = await fetch("/api/orders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        idempotencyKey, fulfilment, customer: { name, phone, email }, items: toOrderItems(cart), schedule: { type: scheduleType, scheduledFor: scheduleType === "scheduled" ? Number(scheduledFor) : undefined }, paymentMethod, paymentToken, tip: tipRequest, couponCode: couponCode || undefined, giftCardCode: giftCardCode || undefined,
        // What this screen said would be charged. The server prices the order
        // itself and simply refuses to exceed this — so a promotion that expired
        // or a gift card someone else drained while this sat open is a refusal
        // to review, not a silently larger charge.
        expectedAmountDueCents: totals.amountDueCents,
        address: fulfilment === "delivery" ? { line1, unit, city: "Hamilton", province: "ON", postalCode, instructions: deliveryInstructions } : undefined,
        // Which ad, if any, brought this customer here. Sent with the order
        // rather than only on an analytics event, because "did the Meta
        // campaign pay for itself" is a question about orders, and an analytics
        // event has no order to join to. Sanitised again server-side.
        attribution: orderAttribution(),
      }) });
      const result = await response.json() as Record<string, unknown>;
      if (!response.ok) {
        if (response.status === 402 && result.code === "PAYMENT_DECLINED") {
          // Clover definitively refused this attempt. A new card must use a new
          // key, both in our database and at Clover. Never rotate on a timeout
          // or generic server error: the original charge could have succeeded.
          const nextKey = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
          window.localStorage.setItem("p62_checkout_idempotency", nextKey);
          setIdempotencyKey(nextKey);
        }
        throw new Error(String(result.error ?? result.message ?? "Order was not accepted."));
      }
      // C-07: a terminal duplicate means the order already exists. Clear the key and
      // show the confirmation, otherwise the stale key would resolve every future
      // checkout from this browser to the same duplicate and block ordering for good.
      clearIdempotencyKey();
      if (result.duplicate) { onConfirmed({ ...result, fulfilment }); return; }
      if (typeof result.checkoutUrl === "string") {
        // Clover's return URL is configured once per merchant in its dashboard and
        // cannot carry per-order query parameters, the way Stripe's per-session
        // success_url could. So the tracking credentials are stashed here, before
        // the browser leaves for Clover, and recovered at /order/return. The
        // confirmation email remains the durable copy for a customer who comes
        // back on another device or with storage cleared.
        window.localStorage.setItem("p62_pending_order", JSON.stringify({
          orderNumber: result.orderNumber, trackingToken: result.trackingToken,
          feedbackToken: result.feedbackToken, estimateAt: result.estimateAt, startedAt: Date.now(),
          // Same rule as above: what Clover is about to charge, which is the
          // order total minus anything a gift card already covered.
          value: Number(result.amountDueCents ?? (result.price as Record<string, unknown> | undefined)?.totalCents ?? 0) / 100,
          items: commerceItems(cart),
        }));
        window.location.assign(result.checkoutUrl);
        return;
      }
      onConfirmed({ ...result, fulfilment });
    } catch (caught) { setError(caught instanceof Error ? caught.message : "The order was not accepted."); setSubmitting(false); }
  };
  return <div className="modal-backdrop"><section ref={dialogRef} className="checkout-modal" role="dialog" aria-modal="true" aria-labelledby="checkout-title" tabIndex={-1}><button className="modal-close" onClick={onClose} aria-label="Close">×</button><p className="eyebrow dark"><span /> Secure checkout</p><h2 id="checkout-title">Finish your <em>{fulfilment}</em> order</h2>
    {fulfilment === "delivery" && !integrations.clover ? <div className="setup-alert"><strong>Online delivery payment is ready for its Clover credentials</strong><p>The ordering flow and 30-minute estimate are configured. Add the Clover secrets in the hosting environment to accept delivery payment.</p></div> : null}
    <div className="checkout-grid"><div><fieldset><legend>Contact details</legend><label>Full name<input value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" /></label><label>Phone<input value={phone} onChange={(event) => setPhone(event.target.value)} autoComplete="tel" inputMode="tel" /></label><label>Email<input value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" inputMode="email" /></label></fieldset>
      {fulfilment === "delivery" ? <fieldset><legend>Delivery address</legend><label>Street address<input value={line1} onChange={(event) => setLine1(event.target.value)} autoComplete="street-address" /></label><label>Unit · optional<input value={unit} onChange={(event) => setUnit(event.target.value)} autoComplete="address-line2" /></label><label>Postal code<input value={postalCode} onChange={(event) => setPostalCode(event.target.value)} autoComplete="postal-code" placeholder="L8H 5W7" /></label><label>Delivery instructions<textarea value={deliveryInstructions} onChange={(event) => setDeliveryInstructions(event.target.value)} maxLength={500} /></label></fieldset> : null}
      <fieldset><legend>When?</legend>
        {!store.open ? <div className="closed-inline" role="status"><strong>We&apos;re closed right now</strong><p>You can still place this order — choose a time from the next opening and we&apos;ll have it ready then.</p></div> : null}
        <div className="checkout-options">
          <label className={scheduleType === "asap" ? "selected" : ""} aria-disabled={!store.open}><input type="radio" checked={scheduleType === "asap"} disabled={!store.open} onChange={() => setScheduleType("asap")} />ASAP <small>{store.open ? `About ${String(estimate)} min` : "Unavailable while closed"}</small></label>
          <label className={scheduleType === "scheduled" ? "selected" : ""}><input type="radio" checked={scheduleType === "scheduled"} onChange={() => setScheduleType("scheduled")} />Schedule later <small>Choose an opening time</small></label>
        </div>
        {scheduleType === "scheduled" ? <label>{fulfilment === "delivery" ? "Delivery" : "Pickup"} time
          <select value={scheduledFor} onChange={(event) => setScheduledFor(event.target.value)}>
            <option value="">Choose a time…</option>
            {slots.map((slot) => <option key={slot} value={String(slot)}>{slotLabel(slot)}</option>)}
          </select>
        </label> : null}
        {scheduleType === "scheduled" && !slots.length ? <p className="secure-note">No opening times are available in the next week. Please call the restaurant.</p> : null}
      </fieldset>
      <fieldset><legend>Payment</legend><label className={`payment-choice ${payAtStoreOverLimit ? "disabled" : ""}`}><input type="radio" disabled={payAtStoreOverLimit} checked={paymentMethod === "pay_at_store"} onChange={() => setPaymentMethod("pay_at_store")} /><span><b>{fulfilment === "delivery" ? "Pay at the door" : "Pay at store"}</b><small>{payAtStoreOverLimit ? `Orders over ${formatMoney(WEBSITE_PAY_AT_STORE_LIMIT_CENTS)} are paid online` : fulfilment === "delivery" ? "Cash, debit, or credit card to the driver" : "Cash, debit, or credit card"}</small></span></label><label className={`payment-choice ${integrations.clover ? "" : "disabled"}`}><input type="radio" disabled={!integrations.clover} checked={paymentMethod === "online"} onChange={() => setPaymentMethod("online")} /><span><b>Pay online by card</b><small>{integrations.clover ? (inlineCardAvailable ? "Card or Apple Pay, right here" : "Secure hosted checkout by Clover") : "Add Clover credentials to enable"}</small></span></label></fieldset>
      {paymentMethod === "online" && settledAmountDueCents > 0 && cloverIframe?.enabled && cloverIframe.publicToken && !cardFormBlocked
        ? <CloverCardForm
            publicToken={cloverIframe.publicToken}
            merchantId={cloverIframe.merchantId}
            sandbox={Boolean(cloverIframe.sandbox)}
            onReady={setCardForm}
            onUnavailable={(reason) => {
              // Logged, not swallowed. The fallback is silent by design — a
              // customer should get a working payment page, not a diagnosis —
              // but a silent fallback is indistinguishable from the hosted
              // checkout simply "taking over", which is exactly how a blocked
              // reCAPTCHA looked from the outside. This is the breadcrumb.
              console.error("[checkout] inline card form unavailable, falling back to Clover:", reason);
              trackEvent("card_form_unavailable", { reason });
              setCardFormBlocked(true);
              setCardForm(null);
            }}
          />
        : null}</div>
      <aside className="checkout-summary">
        <div className="summary-head">
          <h3>Your order</h3>
          <span>{itemCount} item{itemCount === 1 ? "" : "s"}</span>
        </div>

        {/* The three decisions, answered. See the note on `destination` above. */}
        <dl className="summary-plan">
          <div>
            <dt>{fulfilment === "delivery" ? "Deliver to" : "Pick up at"}</dt>
            <dd>{destination || <em>Add your address on the left</em>}</dd>
          </div>
          <div>
            <dt>{fulfilment === "delivery" ? "Arriving" : "Ready"}</dt>
            <dd>{readyAt || <em>Choose a time on the left</em>}</dd>
          </div>
          <div>
            <dt>Paying with</dt>
            <dd>{payingWith}</dd>
          </div>
        </dl>

        {/* Every choice the customer made, not just the product name — and
            removable here as well as in the bag. The review screen is where a
            customer actually re-reads what they are about to pay for, and being
            sent back to the bag to take one thing out is the point people
            abandon a checkout rather than fix it. */}
        <ul className="summary-items">
          {cart.map((line, index) => {
            const options = lineOptions(line, toppingNames);
            return <li key={line.key}>
              <span className="summary-qty">{line.quantity}</span>
              <div>
                <b>{line.name}</b>
                {options.length ? <small>{options.join(" · ")}</small> : null}
                {line.specialInstructions ? <small>Note: {line.specialInstructions}</small> : null}
                <button type="button" className="summary-remove" onClick={() => onRemove(line.key)} aria-label={`Remove ${line.name} from your order`}>Remove</button>
              </div>
              <b className="summary-price">{quote?.lines.find((entry) => entry.index === index) ? formatMoney(quote.lines.find((entry) => entry.index === index)!.lineTotalCents) : "—"}</b>
            </li>;
          })}
        </ul>

        {/* Folded away by default: a promo code is a thing a minority of
            customers have, and an empty box next to the total invites everyone
            else to go looking for one. Opens by itself once a code is applied,
            so an applied discount is never hidden behind a summary row. */}
        <details className="summary-extra" open={Boolean(couponCode)}>
          <summary>Have a promo code?</summary>
          <div className="coupon-row">
            <input
              value={couponInput}
              onChange={(event) => setCouponInput(event.target.value.toUpperCase())}
              placeholder="Enter promo code"
              aria-label="Promo code"
              autoComplete="off"
              spellCheck={false}
            />
            {couponCode ? (
              <button type="button" onClick={() => { setCouponCode(""); setCouponInput(""); }}>Remove</button>
            ) : (
              <button type="button" disabled={!couponInput.trim()} onClick={() => { setCouponCode(couponInput.trim()); trackEvent("coupon_used", { code: couponInput.trim() }); }}>Apply</button>
            )}
          </div>
          {quote?.coupon ? (
            <p className={quote.coupon.accepted ? "coupon-ok" : "coupon-bad"} role="status">
              {quote.coupon.accepted ? `${quote.coupon.code} applied.` : quote.coupon.message}
            </p>
          ) : null}
        </details>

        {/*
          The gift card, in its own box beside the promo one rather than sharing
          it. The two behave differently with real money: a promo code comes off
          the food before HST is worked out, a gift card pays the finished bill
          including HST and the tip. One combined input would have to guess which
          had been typed, and guessing wrong about that is guessing wrong about
          tax.

          Once applied it shows three numbers, not one. "Gift card applied" over
          a total that went down by an amount the customer cannot see is the same
          problem as an unexplained discount — what they actually want to know is
          what was on the card, what this order used, and what is left for next
          time. All three come from the server.
        */}
        <details className="summary-extra" open={Boolean(giftCardCode)}>
          <summary>Have a gift card?</summary>
          {quote?.giftCard?.accepted ? (
            <div className="giftcard-applied" role="status">
              <strong><span aria-hidden="true">✓</span> Gift card ending {quote.giftCard.suffix}</strong>
              <div><span>Available balance</span><b>{formatMoney(quote.giftCard.balanceCents)}</b></div>
              <div><span>Applied to this order</span><b>−{formatMoney(quote.giftCard.appliedCents)}</b></div>
              <div><span>Remaining balance</span><b>{formatMoney(quote.giftCard.remainingAfterCents)}</b></div>
              <button type="button" className="text-button" onClick={() => { setGiftCardCode(""); setGiftCardInput(""); }}>
                Remove gift card
              </button>
            </div>
          ) : (
            <>
              <div className="coupon-row">
                <input
                  value={giftCardInput}
                  onChange={(event) => setGiftCardInput(event.target.value.toUpperCase())}
                  placeholder="P62-ABCD-EFGH-JKLM-NPQR"
                  aria-label="Gift card code"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                />
                {giftCardCode ? (
                  <button type="button" onClick={() => { setGiftCardCode(""); setGiftCardInput(""); }}>Remove</button>
                ) : (
                  <button type="button" disabled={!giftCardInput.trim()} onClick={() => setGiftCardCode(giftCardInput.trim())}>Apply</button>
                )}
              </div>
              {quote?.giftCard && !quote.giftCard.accepted ? (
                <p className="coupon-bad" role="status">{quote.giftCard.message}</p>
              ) : null}
            </>
          )}
        </details>

        <div className="summary-tip">
          <p className="summary-label">Tip {fulfilment === "delivery" ? "the driver" : "the kitchen"} <span>optional</span></p>
          <div className="tip-grid">
            <button type="button" className={tipMode === "preset" && tip === 0 ? "active" : ""} onClick={() => { setTipMode("preset"); setTip(0); }}>None</button>
            {tipPresets.map((preset) => <button type="button" className={tipMode === "preset" && tip === preset ? "active" : ""} key={preset} onClick={() => { setTipMode("preset"); setTip(preset); }}>{preset / 100}%</button>)}
            <button type="button" className={tipMode === "custom" ? "active" : ""} onClick={() => setTipMode("custom")}>Other</button>
          </div>
          {tipMode === "custom" ? (
            <label className="custom-tip">Tip amount · C$
              <input inputMode="decimal" value={customTip} onChange={(event) => setCustomTip(event.target.value)} placeholder="0.00" />
            </label>
          ) : null}
          <small className="tip-note">Percentage tips are calculated on the food total after any discount, before HST, and exclude delivery.</small>
        </div>

        {/*
          H-24: the complete breakdown, every line of it, priced by the server.
          The customer cannot give informed consent to a number they were shown
          only as a single "estimated total".
        */}
        <div className="checkout-totals">
          <div><span>Subtotal</span><b>{quoteMoney(totals.menuSubtotalCents)}</b></div>
          {totals.discountCents > 0 ? (
            <div className="checkout-discount">
              <span>Discount{quote?.appliedPromotions.length ? ` · ${quote.appliedPromotions.map((entry) => entry.name).join(", ")}` : ""}</span>
              <b>−{formatMoney(totals.discountCents)}</b>
            </div>
          ) : null}
          {fulfilment === "delivery" ? <div><span>Delivery fee{quote?.delivery?.distanceKm != null ? ` · ${quote.delivery.distanceKm} km` : ""}</span><b>{!quote ? "—" : totals.deliveryFeeCents === 0 ? "Free" : formatMoney(totals.deliveryFeeCents)}</b></div> : null}
          <div>
            <span>HST {quote ? `${(quote.taxRateBps / 100).toFixed(0)}%` : ""}{quote?.deliveryFeeTaxable && fulfilment === "delivery" ? <small>on food and delivery</small> : null}</span>
            <b>{quoteMoney(totals.taxCents)}</b>
          </div>
          {totals.tipCents > 0 ? <div><span>Tip</span><b>{formatMoney(totals.tipCents)}</b></div> : null}
          {/*
            With a gift card on the order there are two figures, and both have
            to be on screen. `Total` is what the order costs — the number the
            HST was worked out on, the number on the receipt and the number the
            kitchen's ticket shows — and it does not move when a card is
            applied. `Amount due` is what actually gets charged. Showing only
            the second would hide the tax base; showing only the first would
            surprise someone at the card reader.
          */}
          <div className="checkout-grand-total">
            <span>{totals.giftCardAppliedCents > 0 ? "Total" : paymentMethod === "online" ? "Total charged now" : fulfilment === "delivery" ? "Total to pay the driver" : "Total to pay at the store"}{quoting ? <small>Updating…</small> : null}</span>
            <b>{quoteMoney(totals.totalCents)}</b>
          </div>
          {totals.giftCardAppliedCents > 0 ? (
            <>
              <div className="checkout-giftcard">
                <span>Gift card{quote?.giftCard ? ` ending ${quote.giftCard.suffix}` : ""}</span>
                <b>−{formatMoney(totals.giftCardAppliedCents)}</b>
              </div>
              <div className="checkout-grand-total checkout-amount-due">
                <span>{totals.amountDueCents === 0 ? "Amount due" : paymentMethod === "online" ? "Amount charged now" : fulfilment === "delivery" ? "Amount due at the door" : "Amount due at the store"}</span>
                <b>{formatMoney(totals.amountDueCents)}</b>
              </div>
            </>
          ) : null}
        </div>
        {quoteFailed ? <p className="form-error" role="alert">Unable to update prices. <button type="button" onClick={retryQuote}>Retry pricing</button></p> : null}
        {quote ? <GiveawayProgress giveaway={giveaway} totals={totals} /> : null}

        {blockingIssues.map((issue) => <p className="cart-blocker" role="status" key={`${issue.code}-${issue.index ?? "order"}`}>{issue.message}</p>)}

        <label className="terms-accept">
          <input type="checkbox" checked={termsAccepted} onChange={(event) => setTermsAccepted(event.target.checked)} />
          <span>
            I agree to the <Link href="/terms" target="_blank">terms</Link> and the{" "}
            <Link href="/cancellation" target="_blank">cancellation &amp; refund policy</Link>, and confirm the order above is correct.
          </span>
        </label>

        {error ? <div className="form-error" role="alert">{error}</div> : null}
        <button
          className="primary-button"
          disabled={
            submitting ||
            quoting ||
            !quote?.ok ||
            !termsAccepted ||
            !contactComplete ||
            !addressComplete ||
            (paymentMethod === "online" && totals.amountDueCents > 0 && !integrations.clover) ||
            (scheduleType === "scheduled" && !scheduledFor)
          }
          onClick={submit}
        >
          {/* A bill a gift card covers outright takes no card payment at all, so
              a button reading "Pay C$0.00" would be both wrong and alarming. */}
          {submitting
            ? "Confirming…"
            : !quote
              ? quoteFailed ? "Retry pricing to continue" : "Updating prices…"
            : totals.amountDueCents === 0 && totals.totalCents > 0
              ? "Place order · paid by gift card"
              : paymentMethod === "online"
                ? `Pay ${formatMoney(totals.amountDueCents)}`
                : `Place order · ${formatMoney(totals.amountDueCents)}`} <ArrowIcon />
        </button>
        {!contactComplete ? <small className="checkout-hint">Add your name, phone and email above to continue.</small> : null}
        {contactComplete && !addressComplete ? <small className="checkout-hint">Add your delivery address above to continue.</small> : null}
        {contactComplete && addressComplete && scheduleType === "scheduled" && !scheduledFor ? <small className="checkout-hint">Choose a {fulfilment === "delivery" ? "delivery" : "pickup"} time above to continue.</small> : null}
        <small className="summary-note">This total is calculated by Pizza 62 and is what you will be charged. {totals.giftCardAppliedCents > 0 && totals.amountDueCents === 0
          ? "Your gift card covers this order in full \u2014 no card is charged."
          : paymentMethod === "online" && inlineCardAvailable
            ? "Card details go straight to Clover and never reach this site."
            : "Card details are entered on Clover\u2019s secure page and never reach this site."}</small>
      </aside></div>
  </section></div>;
}

/**
 * "Add $1.50 more to enter the giveaway", or "this order is entered".
 *
 * Measured exactly as the server measures it — food after discounts, before
 * tax — from the server's own quote, so the line never promises an entry the
 * order will not get. See lib/giveaway.ts.
 */
function GiveawayProgress({ giveaway, totals }: { giveaway: PublicGiveaway | null; totals: Quote["totals"] }) {
  if (!giveaway) return null;
  const short = centsToQualify(giveaway, { subtotalCents: totals.menuSubtotalCents, discountCents: totals.discountCents });
  return <p className={short === 0 ? "giveaway-hint giveaway-hint--in" : "giveaway-hint"} role="status">
    {short === 0
      ? <>✓ This order enters our <Link href="/giveaway" target="_blank">Thanksgiving Giveaway</Link> to win {giveaway.prize}.</>
      : <>Add {formatMoney(short)} more (before tax) to enter our <Link href="/giveaway" target="_blank">Thanksgiving Giveaway</Link> for {giveaway.prize}.</>}
  </p>;
}

function Confirmation({ result, onClose }: { result: Record<string, unknown>; onClose: () => void }) {
  const dialogRef = useDialogBehavior<HTMLElement>(true, onClose);
  // C-07: a duplicate submission resolves to an order that already exists. Its
  // tracking/feedback tokens are stored only as hashes, so they cannot be re-issued
  // here — the links are omitted rather than rendered with an "undefined" token.
  const duplicate = result.duplicate === true;
  const orderNumber = String(result.orderNumber ?? "");
  // Said per order: this screen used to tell every customer, card-paid and
  // delivery included, that the order was "marked for payment at the store".
  const delivery = result.fulfilment === "delivery";
  const paymentNote = result.paymentStatus === "paid" || result.amountDueCents === 0
    ? "is received and paid."
    : delivery
      ? "is received. Please pay the driver at the door."
      : "is received and marked for payment at the store.";
  const trackingUrl = result.trackingToken
    ? `/track?order=${encodeURIComponent(orderNumber)}&token=${encodeURIComponent(String(result.trackingToken))}`
    : null;
  // No feedback link here, deliberately. This screen appears seconds after the
  // order is placed — before the pizza is made, let alone eaten — and asking
  // "how did we do?" at that moment reads as a review farm rather than a
  // question. The feedback request is queued at order time and released a set
  // delay after staff mark the order completed; see the outbox's
  // `waiting_completion` state and operations.feedbackDelayMinutes.
  const estimateAt = Number(result.estimateAt);
  const giveawayEntry = Number(result.giveawayEntryNumber);
  return <div className="modal-backdrop"><section ref={dialogRef} className="confirmation-card" role="dialog" aria-modal="true" aria-labelledby="confirmation-title" tabIndex={-1}><div className="confirmation-check">✓</div><p className="eyebrow dark"><span /> Confirmed by Pizza 62</p><h2 id="confirmation-title">{duplicate ? "This order is already in." : "You're all set."}</h2><p>{duplicate ? <>Order <strong>{orderNumber}</strong> was already placed, so we did not charge you twice or send a second order to the kitchen.</> : <>Order <strong>{orderNumber}</strong> {paymentNote}</>}</p>{Number.isFinite(estimateAt) && estimateAt > 0 ? <div className="confirmation-estimate"><span>{delivery ? "Estimated delivery" : "Estimated pickup"}</span><b>{new Date(estimateAt).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit", timeZone: "America/Toronto" })}</b></div> : null}{!duplicate && Number.isSafeInteger(giveawayEntry) && giveawayEntry > 0 ? <div className="giveaway-entry-badge"><span>You&apos;re in the Thanksgiving Giveaway</span><b>Entry #{formatEntryNumber(giveawayEntry)}</b><small>We&apos;ve emailed it to you too. <Link href="/giveaway">How it works</Link></small></div> : null}{trackingUrl ? <Link className="primary-button" href={trackingUrl}>Track your order <ArrowIcon /></Link> : <p className="confirmation-note">Use the tracking link from your original confirmation, or call Pizza 62 with order {orderNumber}.</p>}<button className="text-button" onClick={onClose}>Back to the menu</button></section></div>;
}
