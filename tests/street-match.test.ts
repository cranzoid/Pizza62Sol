/**
 * Recognising Hamilton streets as people actually say and type them.
 *
 * The case that started it (owner, December 2026): a customer at 43 Isabel
 * Avenue says "Isabella Street", staff type "Isabella" or "Isabelle", and Azure
 * Maps offered 43 King Street East instead.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { correctStreetSpelling, matchStreets, splitAddress, streetResembles } = await import("@/lib/street-match");
const { toAddressSuggestions } = await import("@/lib/delivery-area");

const best = (typed: string) => matchStreets(splitAddress(typed).street, 1)[0]?.name ?? null;

test("Isabella and Isabelle, Street or nothing, are Isabel Avenue", () => {
  for (const typed of ["43 isabella", "43 Isabella Street", "43 isabelle st", "43 Isabell Ave"]) {
    assert.equal(best(typed), "Isabel Avenue", typed);
    assert.deepEqual(correctStreetSpelling(typed), { line1: "43 Isabel Avenue", street: "Isabel Avenue" }, typed);
  }
});

test("a street typed correctly is matched and never rewritten", () => {
  assert.equal(best("43 isabel"), "Isabel Avenue");
  assert.equal(correctStreetSpelling("43 Isabel Avenue"), null);
  assert.equal(correctStreetSpelling("43 isabel ave"), null);
  assert.equal(correctStreetSpelling("55 Parkdale Ave N"), null);
});

test("abbreviations and directions are understood", () => {
  assert.equal(best("31 king st e"), "King Street East");
  assert.equal(best("parkdale ave n"), "Parkdale Avenue North");
  assert.equal(best("main st w"), "Main Street West");
});

test("partly typed names complete to nearby streets", () => {
  assert.equal(best("kenilw"), "Kenilworth Avenue North");
  assert.equal(best("queenst"), "Queenston Road");
});

test("common slips are corrected", () => {
  assert.equal(correctStreetSpelling("120 Ottowa St N")?.line1, "120 Ottawa Street North");
  assert.equal(correctStreetSpelling("900 Quenston Rd")?.line1, "900 Queenston Road");
});

test("a misspelling that could be two streets is left for a person to choose", () => {
  // MacNab Street North and South are both real; the direction decides.
  assert.equal(correctStreetSpelling("10 Mcnab St"), null);
  const options = matchStreets("mcnab st", 3).map((match) => match.name);
  assert.ok(options.includes("MacNab Street North") && options.includes("MacNab Street South"));
});

test("too little to go on matches nothing", () => {
  assert.deepEqual(matchStreets("ab"), []);
  assert.equal(correctStreetSpelling("12"), null);
  assert.equal(correctStreetSpelling("43 Zzyzx Road"), null);
});

test("Maps' guesses at a different street are recognised as unrelated", () => {
  assert.equal(streetResembles("isabella", "King Street East"), false);
  assert.equal(streetResembles("isabella", "Dundurn Street North"), false);
  assert.equal(streetResembles("isabella", "Isabel Avenue"), true);
  assert.equal(streetResembles("king st", "King Street East"), true);
});

test("the house number is kept apart from the street", () => {
  assert.deepEqual(splitAddress("43 Isabella Street"), { number: "43", street: "Isabella Street" });
  assert.deepEqual(splitAddress("12a Barton St E"), { number: "12A", street: "Barton St E" });
  assert.deepEqual(splitAddress("Barton"), { number: "", street: "Barton" });
});

test("a Maps address range keeps the typed number and offers only the postal prefix", () => {
  const [suggestion] = toAddressSuggestions(
    [{ type: "Address Range", address: { streetName: "Isabel Avenue", countrySubdivisionCode: "ON", postalCode: "L8H", municipality: "Hamilton" } }],
    "43 isabel avenue",
  );
  assert.deepEqual(suggestion, { line1: "43 Isabel Avenue", postalCode: "", postalPrefix: "L8H", area: "Hamilton" });
});

test("spellings from real Pizza 62 delivery orders are recognised", () => {
  // Street parts only, from past delivery orders; each was typed by a customer
  // or at the till.
  const cases: Array<[string, string]> = [
    ["1 Brightone Avenue", "Brighton Avenue"],
    ["1 britania avenue", "Britannia Avenue"],
    ["1 toltonn", "Tolton Avenue"],
    ["1 rpoxborogh avenue", "Roxborough Avenue"],
    ["1 silvia cresent", "Sylvia Crescent"],
    ["1 kocrane road", "Cochrane Road"],
    ["1 hauxley north", "Huxley Avenue North"],
    ["1 dunsmere", "Dunsmure Road"],
  ];
  for (const [typed, street] of cases) assert.equal(correctStreetSpelling(typed)?.street, street, typed);
});

test("what people add around the street does not stop it being found", () => {
  assert.equal(best("94Frederick Ave"), "Frederick Avenue");
  assert.equal(best("1 Owen Pl, Hamilton ON L8G 2H3, Canada"), "Owen Place");
  assert.equal(best("1 Melvin Ave #712"), "Melvin Avenue");
  assert.equal(best("1 brampton strrt"), "Brampton Street");
  assert.equal(best("1 cameron avenuse south"), "Cameron Avenue South");
  assert.equal(best("1 millwood 0lace"), "Millwood Place");
  assert.equal(best("1 parkrow north"), "Park Row North");
  assert.equal(best("1 woodstreet east"), "Wood Street East");
});
