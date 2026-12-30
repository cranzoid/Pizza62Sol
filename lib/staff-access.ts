/**
 * Who may open what in the admin, in one place.
 *
 * The till used to be one shared owner login, so the menu down the side listed
 * every screen and left the API to refuse. With each person signing in by PIN
 * that would show counter staff a dozen doors that do not open, so the screens
 * ask the same question the API asks. The API checks remain the enforcement;
 * this only decides what is worth showing.
 *
 * Pure and dependency-free so both the browser and the routes can use it.
 */
export type Viewer = { role: string; permissions: string[] };

export const can = (viewer: Viewer, permission: string): boolean =>
  viewer.role === "owner" || viewer.permissions.includes(permission);

/**
 * Past orders and the customer list: the shop's records, as opposed to the live
 * board. Its own permission because it is the one the owner decides person by
 * person. Anyone trusted with the sales figures could already see all of it.
 */
export const canViewHistory = (viewer: Viewer): boolean =>
  can(viewer, "view_order_history") || can(viewer, "view_analytics");

/** What someone needs to work the counter, and nothing more. */
export const TILL_STAFF_PERMISSIONS = [
  "view_orders",
  "acknowledge_orders",
  "change_order_status",
  "manual_order_override",
  "view_customer_contact",
] as const;

const TIME_PERMISSIONS = [
  "edit_time_records",
  "export_payroll",
  "manage_employees",
  "approve_time_off_requests",
  "approve_correction_requests",
];

const SECTION_RULES: Record<string, (viewer: Viewer) => boolean> = {
  overview: (viewer) => can(viewer, "view_analytics") || can(viewer, "pause_online_ordering"),
  orders: (viewer) => can(viewer, "view_orders"),
  till: (viewer) => can(viewer, "manual_order_override"),
  design: (viewer) => can(viewer, "manage_menu"),
  closeout: (viewer) => can(viewer, "view_analytics"),
  analytics: (viewer) => can(viewer, "view_analytics"),
  records: (viewer) => canViewHistory(viewer) || can(viewer, "manage_promotions"),
  giveaway: (viewer) => can(viewer, "manage_promotions"),
  giftcards: (viewer) => can(viewer, "manage_gift_cards"),
  customers: (viewer) => can(viewer, "view_customer_contact") && canViewHistory(viewer),
  website: (viewer) => can(viewer, "manage_settings"),
  settings: (viewer) => can(viewer, "manage_settings"),
  integrations: (viewer) => can(viewer, "manage_settings"),
  menu: (viewer) => can(viewer, "manage_menu"),
  team: (viewer) => can(viewer, "manage_employees"),
  timeclock: (viewer) => TIME_PERMISSIONS.some((permission) => can(viewer, permission)),
};

export function canOpenSection(viewer: Viewer, section: string): boolean {
  return SECTION_RULES[section]?.(viewer) ?? false;
}

/** The section asked for if it is allowed, otherwise the best place to land. */
export function allowedSection(viewer: Viewer, section: string): string {
  if (canOpenSection(viewer, section)) return section;
  return ["overview", "till", "orders"].find((entry) => canOpenSection(viewer, entry)) ?? "orders";
}

/**
 * Accounts made with only a name and a PIN still need a unique address in
 * `staff_users.email`. `.invalid` is reserved, so it can never receive mail.
 */
const PIN_ONLY_DOMAIN = "@staff.invalid";
export const pinOnlyEmail = (staffUserId: string) => `pin-${staffUserId}${PIN_ONLY_DOMAIN}`;
export const isPinOnlyEmail = (email: string) => email.endsWith(PIN_ONLY_DOMAIN);

/** The owner's PIN opens everything, so it has to be harder to guess. */
export const OWNER_PIN_MIN_LENGTH = 6;
