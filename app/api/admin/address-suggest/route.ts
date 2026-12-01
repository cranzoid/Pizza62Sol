/**
 * Delivery-address suggestions for the till, as the address is typed.
 *
 * Three sources, in this order:
 *
 * 1. Addresses this store has delivered to before — only for staff who may
 *    see customer contact details, because a list of where customers live is
 *    exactly that.
 * 2. Hamilton's own street names (lib/street-match.ts), so a misheard or
 *    misspelled street — "43 Isabella Street" for 43 Isabel Avenue — is
 *    offered spelled the way the city spells it.
 * 3. Azure Maps typeahead near the store (lib/delivery-area.ts), for any
 *    staff member taking an order — but only for streets that resemble what
 *    was typed. Maps' typeahead guesses wildly at a misspelling ("43
 *    isabella" came back as 43 King Street East), and a confident wrong
 *    suggestion is worse than none.
 *
 * Past addresses are shown with their street corrected the same way, so a
 * misspelling typed once is not offered back forever.
 *
 * A suggestion only fills the form. The order still goes through the full
 * address check, so picking one cannot make an address deliverable.
 */
import { authErrorResponse, requireStaff } from "@/lib/auth";
import { ensureDatabase, getSetting } from "@/db/runtime";
import { hasPermission } from "@/lib/domain";
import { lookupPostalCode, suggestDeliveryAddresses } from "@/lib/delivery-area";
import { correctStreetSpelling, matchStreets, splitAddress, streetResembles } from "@/lib/street-match";
import { previousDeliveryAddresses } from "@/lib/customer-lookup";

type Suggestion = {
  line1: string;
  unit: string;
  postalCode: string;
  postalPrefix: string;
  area: string;
  source: "previous" | "maps" | "street";
  /** What was typed or stored, when this suggestion spells the street differently. */
  correctedFrom?: string;
};

/** Spelling corrections rank after anything that matched as typed. */
const CORRECTION_SCORE = 2;
/** How many street-list suggestions to fetch a postal code for. */
const POSTAL_LOOKUPS = 2;

export async function GET(request: Request) {
  try {
    await ensureDatabase();
    const user = await requireStaff(request, "view_orders");
    const query = (new URL(request.url).searchParams.get("q") ?? "").trim().slice(0, 120);
    if (query.length < 3) return Response.json({ suggestions: [] });
    const canSeeAddresses = hasPermission(user.role, user.permissions, "view_customer_contact");
    const [business, delivery] = await Promise.all([
      getSetting<{ latitude: number | null; longitude: number | null }>("business"),
      getSetting<{ radiusKm: number }>("delivery"),
    ]);
    const near = business?.latitude != null && business?.longitude != null
      ? { latitude: business.latitude, longitude: business.longitude, radiusKm: Number(delivery?.radiusKm ?? 10) }
      : null;
    const { number, street } = splitAddress(query);
    const streets = matchStreets(street, 4).filter((match) => match.score < 4);
    // Only spellings that match a street well are worth a postal-code lookup,
    // and only with a house number — a code belongs to a house, not a street.
    const lookups = number
      ? streets.slice(0, POSTAL_LOOKUPS).map((match) => lookupPostalCode(`${number} ${match.name}`))
      : [];
    const [previous, maps, ...postals] = await Promise.all([
      canSeeAddresses ? previousDeliveryAddresses(query) : Promise.resolve([]),
      suggestDeliveryAddresses(query, near),
      ...lookups,
    ]);
    const key = (line1: string) => line1.toLowerCase().replace(/\s+/g, " ");
    const suggestions: Suggestion[] = [];
    const offered = new Set<string>();
    const offer = (entry: Suggestion) => {
      if (offered.has(`${key(entry.line1)}|${entry.unit}`)) return;
      offered.add(`${key(entry.line1)}|${entry.unit}`);
      suggestions.push(entry);
    };
    for (const entry of previous) {
      const fixed = correctStreetSpelling(entry.line1);
      offer({
        line1: fixed?.line1 ?? entry.line1,
        unit: entry.unit,
        postalCode: entry.postalCode,
        postalPrefix: entry.postalCode.slice(0, 3),
        area: "",
        source: "previous",
        ...(fixed ? { correctedFrom: entry.line1 } : {}),
      });
    }
    // Maps' wild guesses at a street that was not typed are dropped.
    const relevantMaps = maps.filter((entry) => streetResembles(street, splitAddress(entry.line1).street));
    const mapsByLine = new Map(relevantMaps.map((entry) => [key(entry.line1), entry]));
    const fromStreets = streets.map((match, index): Suggestion & { score: number } => {
      const line1 = [number, match.name].filter(Boolean).join(" ");
      const fromMaps = mapsByLine.get(key(line1));
      const postal = fromMaps ?? postals[index] ?? null;
      return {
        line1,
        unit: "",
        postalCode: postal?.postalCode ?? "",
        postalPrefix: postal?.postalPrefix ?? "",
        area: fromMaps?.area ?? "",
        source: match.corrected ? "street" : fromMaps ? "maps" : "street",
        ...(match.corrected ? { correctedFrom: query } : {}),
        score: match.score,
      };
    });
    // Streets that match as typed, then Maps, then spelling corrections.
    for (const { score, ...entry } of fromStreets) if (score < CORRECTION_SCORE) offer(entry);
    for (const entry of relevantMaps) offer({ ...entry, unit: "", source: "maps" });
    for (const { score, ...entry } of fromStreets) if (score >= CORRECTION_SCORE) offer(entry);
    return Response.json({ suggestions: suggestions.slice(0, 8) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return authErrorResponse(error);
  }
}
