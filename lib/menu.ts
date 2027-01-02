import { PIZZA_BY_SIZE_INCLUDED_TOPPINGS, PIZZA_SIZES } from "@/lib/launch-config";
import { HALLOWEEN_AVAILABILITY, HALLOWEEN_WINGS_PRODUCT_ID, NEW_YEAR_AVAILABILITY, NEW_YEAR_PRICE, NEW_YEAR_PRODUCT_ID, NEW_YEAR_XL_PRICE } from "@/lib/seasonal";
import { BAKE_SAUCE_OPTIONS, CRUST_OPTIONS, EXTRA_CHEESE_OPTION, formatMoney, orderModifierSections, pizzaExtrasSection, pizzaSauceSection, type ModifierSection, type WeeklyAvailability } from "@/lib/domain";

// The pop and wing-sauce lists are not seed data: an option group stores the
// group, never its options, so both sides resolve the live list at render and at
// validation time. They live in lib/domain.ts, which the browser already
// imports, and are re-exported here so the seed reads in one place.
export { DRINK_OPTIONS, TWO_LITRE_DRINK_OPTIONS, WING_FLAVOURS } from "@/lib/domain";

export type ModifierSectionSeed = ModifierSection;

export type MenuProductSeed = {
  id: string;
  categoryId: string;
  name: string;
  description: string;
  productType: "pizza" | "simple" | "bundle" | "configurable";
  basePriceCents: number;
  taxable?: boolean;
  pickupEligible?: boolean;
  deliveryEligible?: boolean;
  configuration?: Record<string, unknown>;
  variations?: Array<{
    id: string;
    name: string;
    basePriceCents: number;
    extraToppingPriceCents: number;
    includedToppingUnitsBps?: number;
  }>;
};

export const MENU_SEED_VERSION = "2026-12-31-new-year";

export const MENU_CATEGORIES = [
  ["build-your-own", "Delivery pizzas", "pizza-by-size", 10],
  ["specialty-pizzas", "Specialty Pizzas", "specialty-pizzas", 20],
  ["deals", "Deals", "deals", 30],
  ["combos", "Combos", "combos", 40],
  ["two-for-one", "2 for 1 Pizzas", "two-for-one-pizzas", 50],
  ["wings", "Wings", "wings", 60],
  ["sides", "Side Orders", "side-orders", 70],
  ["drinks", "Drinks", "drinks", 80],
  ["desserts", "Sweet Treats", "sweet-treats", 90],
  ["pickup-specials", "Pickup Specials", "pickup-specials", 100],
  ["weekday-specials", "Weekday Specials", "weekday-specials", 120],
  ["staff-extras", "Counter Extras", "counter-extras", 130],
  ["game-night-deals", "Game Night Deals", "game-night-deals", 140],
  ["hamilton-heroes", "Hamilton Heroes", "hamilton-heroes", 110],
] as const;

/**
 * `[id, name, isMeat]`.
 *
 * `isMeat` no longer gates anything — it used to drive the halal topping filter —
 * but it is still true of the topping and the admin topping list labels each one
 * "Meat" or "Vegetarian" from it, so it stays.
 */
export const TOPPING_SEEDS = [
  ["pepperoni", "Pepperoni", true],
  ["italian-sausage", "Italian Sausage", true],
  ["hot-sausage", "Hot Sausage", true],
  ["ham", "Ham", true],
  ["mushrooms", "Mushrooms", false],
  ["tomatoes", "Tomatoes", false],
  ["green-peppers", "Green Peppers", false],
  ["hot-peppers", "Hot Peppers", false],
  ["jalapenos", "Jalapeños", false],
  ["onions", "Onions", false],
  ["green-olives", "Green Olives", false],
  ["anchovies", "Anchovies", true],
  ["pineapple", "Pineapple", false],
  ["garlic", "Garlic", false],
  ["real-bacon", "Real Bacon", true],
  ["bacon-bits", "Bacon Bits", true],
  ["black-olives", "Black Olives", false],
  ["real-chicken", "Real Chicken", true],
  ["feta-cheese", "Feta Cheese", false],
  ["sun-dried-tomatoes", "Sun-Dried Tomatoes", false],
  ["ground-beef", "Ground Beef", true],
  ["meatballs", "Meatballs", true],
  ["corn", "Corn", false],
] as const;

// Retained so pizzas configured before crust and bake/sauce were split into their
// own groups still validate. New products use CRUST_OPTIONS + BAKE_SAUCE_OPTIONS.
export const PIZZA_BASE_OPTIONS = [
  "Thin Crust",
  "Thick Crust",
  "Lightly Done",
  "Well Done",
  "Easy on the Sauce",
  "Extra Sauce",
] as const;

const slug = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const crust = (id: string, group?: string): ModifierSectionSeed => ({
  id, label: "Crust", group, source: "crust", options: [...CRUST_OPTIONS], min: 0, max: 1,
});

const bakeSauce = (id: string, group?: string): ModifierSectionSeed => ({
  id, label: "Bake & sauce", group, source: "bake_sauce", options: [...BAKE_SAUCE_OPTIONS], min: 0, max: 2,
});

// Cheese is a single choice whose only priced option is extra, charged at the same
// rate as an extra topping on that pizza. `included: 1` keeps the count allowance
// from charging for the choice itself.
const cheese = (id: string, extraPriceCents: number, group?: string): ModifierSectionSeed => ({
  id, label: "Cheese", group, source: "cheese", min: 1, max: 1, included: 1,
  optionPrices: { [EXTRA_CHEESE_OPTION]: extraPriceCents },
});

const toppings = (
  id: string,
  label: string,
  included: number,
  extraPriceCents: number,
  sharedGroup?: string,
  sharedIncluded?: number,
  group?: string,
): ModifierSectionSeed => ({
  id,
  label,
  group,
  source: "toppings",
  // H-02: shared-pool sections must allow an empty pizza (e.g. 6+0) because the
  // allowance is counted across the whole group, not per pizza. Only non-shared
  // sections with a built-in included allowance require at least one topping.
  min: sharedGroup ? 0 : included > 0 ? 1 : 0,
  max: 12,
  included,
  extraPriceCents,
  sharedGroup,
  sharedIncluded,
});

export const WING_STYLE_SECTION: ModifierSectionSeed = {
  id: "wing-style", label: "Wing style", options: ["Classic (non-breaded)", "Breaded"], min: 1, max: 1,
};

export function withWingStyle(sections: ModifierSectionSeed[]): ModifierSectionSeed[] {
  if (!sections.some((section) => section.source === "wing_flavours") || sections.some((section) => section.id === "wing-style")) return sections;
  const index = sections.findIndex((section) => section.source === "wing_flavours");
  return [...sections.slice(0, index), WING_STYLE_SECTION, ...sections.slice(index)];
}

const wingFlavours = (max: number): ModifierSectionSeed => ({
  id: "wing-flavours",
  label: "Sauces & dry rubs",
  source: "wing_flavours",
  min: 1,
  max,
});

const drinks = (count: number): ModifierSectionSeed[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `drink-${index + 1}`,
    label: `Pop ${index + 1}`,
    source: "drinks" as const,
    min: 1,
    max: 1,
  }));

const includedDip = (): ModifierSectionSeed => ({
  id: "included-dip",
  label: "Dip",
  group: "Included with your combo",
  options: ["Dipping Sauce"],
  min: 1,
  max: 1,
  included: 1,
});

const sliceTopping = (id: string, group: string): ModifierSectionSeed => ({
  id,
  label: "Choose 1 topping",
  group,
  source: "toppings",
  min: 1,
  max: 1,
  included: 1,
  extraPriceCents: 0,
});

// Every pizza inside a deal is built in the same order as a pizza ordered on its
// own: cheese, then crust, sauce and bake, then toppings, then extras. `index` is
// null for single-pizza deals so the existing "pizza-toppings" section id is
// preserved.
const pizzaSections = (
  index: number | null,
  includedToppings: number,
  extraPriceCents: number,
  options: { toppingLabel?: string; sharedGroup?: string; sharedIncluded?: number } = {},
): ModifierSectionSeed[] => {
  const suffix = index === null ? "" : `-${index}`;
  const group = index === null ? "Your pizza" : `Pizza ${index}`;
  return [
    cheese(`pizza${suffix}-cheese`, extraPriceCents, group),
    crust(`pizza${suffix}-crust`, group),
    pizzaSauceSection(`pizza${suffix}-sauce`, { group }),
    bakeSauce(`pizza${suffix}-bake-sauce`, group),
    toppings(
      `pizza${suffix}-toppings`,
      options.toppingLabel ?? "Toppings",
      includedToppings,
      extraPriceCents,
      options.sharedGroup,
      options.sharedIncluded,
      group,
    ),
    pizzaExtrasSection(`pizza${suffix}-extras`, group),
  ];
};

/**
 * A pizza asks which sauce it is made on and, last, for its extras. Pizza
 * products only — a panzerotti or a sub is not asked either.
 */
const SAUCE_AND_EXTRAS = { sauceEnabled: true, extrasEnabled: true } as const;

/**
 * Specialty pizzas made on one of the new sauces. That sauce starts selected and
 * is free on them; tomato is free everywhere; any other swap is the usual C$1.49.
 */
export const SIGNATURE_SAUCES: Readonly<Record<string, string>> = {
  "specialty-chicken-bbq": "BBQ",
  "specialty-butter-chicken": "Butter Chicken",
  "specialty-shawarma": "Shawarma",
};

const bundle = (
  id: string,
  categoryId: string,
  name: string,
  priceCents: number,
  description: string,
  sections: ModifierSectionSeed[],
  pickupOnly = false,
): MenuProductSeed => ({
  id,
  categoryId,
  name,
  description,
  productType: "bundle",
  basePriceCents: priceCents,
  pickupEligible: true,
  deliveryEligible: !pickupOnly,
  configuration: { sections: orderModifierSections(withWingStyle(sections)), specialInstructionsEnabled: true },
});

// Delivery only, and one price per size: the customer picks one to four
// toppings and pays the same either way, so there is a single variation rather
// than a 1-topping and a 3-topping one. Pickup buys these pizzas from the
// Pickup Specials category instead — see PIZZA_SIZES for why.
const standalonePizzas: MenuProductSeed[] = PIZZA_SIZES.map((size) => ({
  id: `${size.id}-pizza`,
  categoryId: "build-your-own",
  name: `${size.name} Pizza`,
  description: `Any ${PIZZA_BY_SIZE_INCLUDED_TOPPINGS} toppings for one price — pick as few as 1. Extra toppings are charged at the ${size.name.toLowerCase()} rate. Delivery only.`,
  productType: "pizza",
  basePriceCents: size.basePriceCents,
  pickupEligible: false,
  deliveryEligible: true,
  configuration: { variationLabel: "Your pizza", crustOptions: [...CRUST_OPTIONS], bakeSauceOptions: [...BAKE_SAUCE_OPTIONS], ...SAUCE_AND_EXTRAS, cheeseEnabled: true, specialInstructionsEnabled: true },
  variations: [
    {
      id: `${size.id}-pizza-four-toppings`,
      name: `Up to ${PIZZA_BY_SIZE_INCLUDED_TOPPINGS} Toppings`,
      basePriceCents: size.basePriceCents,
      extraToppingPriceCents: size.extraToppingPriceCents,
      includedToppingUnitsBps: PIZZA_BY_SIZE_INCLUDED_TOPPINGS * 10_000,
    },
  ],
}));

const specialtyRecipes = [
  ["all-meat", "All Meat", "Pepperoni, Italian sausage, bacon, ham and ground beef.", ["pepperoni", "italian-sausage", "real-bacon", "ham", "ground-beef"], false],
  ["canadian", "Canadian", "Double pepperoni, mushrooms, bacon and extra cheese.", ["pepperoni", "mushrooms", "real-bacon"], true],
  ["deluxe", "Deluxe", "Pepperoni, mushrooms, green peppers, onions, bacon and tomatoes.", ["pepperoni", "mushrooms", "green-peppers", "onions", "real-bacon", "tomatoes"], false],
  ["hawaiian", "Hawaiian", "Double ham, pineapple, bacon and extra cheese.", ["ham", "pineapple", "real-bacon"], true],
  ["mexicana", "Mexicana", "Tomatoes, ground beef, hot peppers, onions and mushrooms.", ["tomatoes", "ground-beef", "hot-peppers", "onions", "mushrooms"], false],
  ["vegetarian", "Vegetarian", "Mushrooms, green peppers, tomatoes, green olives and onions.", ["mushrooms", "green-peppers", "tomatoes", "green-olives", "onions"], false],
  ["pizza-62-special", "Pizza 62 Special", "Chicken, onions, tomatoes, mushrooms and extra cheese.", ["real-chicken", "onions", "tomatoes", "mushrooms"], true],
  ["greek", "Greek Pizza", "Mushrooms, onions, tomatoes, feta cheese and black olives.", ["mushrooms", "onions", "tomatoes", "feta-cheese", "black-olives"], false],
  ["chicken-bbq", "Chicken BBQ Pizza", "BBQ sauce, chicken, extra cheese and onions.", ["real-chicken", "onions"], true],
  ["mediterranean", "Mediterranean Pizza", "Sun-dried tomatoes, black olives, onions and feta cheese.", ["sun-dried-tomatoes", "black-olives", "onions", "feta-cheese"], false],
  ["butter-chicken", "Butter Chicken Pizza", "Butter chicken sauce, butter chicken, tomatoes and onions.", ["real-chicken", "tomatoes", "onions"], false],
  ["meatball", "Meatball Pizza", "Meatballs, green peppers, bacon and onions.", ["meatballs", "green-peppers", "real-bacon", "onions"], false],
  ["shawarma", "Shawarma Pizza", "Shawarma sauce, chicken, onions and tomatoes.", ["real-chicken", "onions", "tomatoes"], false],
] as const;

// Extra-topping rates aligned to the corrected per-size rates (Medium 210, Large 230, X-Large 260).
const specialtyPrices = [
  ["Medium", 1699, 210],
  ["Large", 1999, 230],
  ["X-Large", 2399, 260],
] as const;

const specialtyPizzas: MenuProductSeed[] = specialtyRecipes.map(([id, name, description, recipeToppingIds, presetExtraCheese]) => ({
  id: `specialty-${id}`,
  categoryId: "specialty-pizzas",
  name,
  description,
  productType: "pizza",
  basePriceCents: 1699,
  configuration: {
    fixedRecipe: true, recipeToppingIds, presetExtraCheese, crustOptions: [...CRUST_OPTIONS], bakeSauceOptions: [...BAKE_SAUCE_OPTIONS],
    ...SAUCE_AND_EXTRAS, ...(SIGNATURE_SAUCES[`specialty-${id}`] ? { includedSauce: SIGNATURE_SAUCES[`specialty-${id}`] } : {}),
    cheeseEnabled: true, specialInstructionsEnabled: true,
  },
  variations: specialtyPrices.map(([variationName, price, extra]) => ({
    id: `specialty-${id}-${slug(variationName)}`,
    name: variationName,
    basePriceCents: price,
    extraToppingPriceCents: extra,
    includedToppingUnitsBps: (recipeToppingIds.length + (presetExtraCheese ? 1 : 0)) * 10_000,
  })),
}));

const deals: MenuProductSeed[] = [
  bundle("deal-two-large-wings", "deals", "2 Large Pizzas & 3 lb Wings", 5399, "Two large pizzas, 3 lb wings, 4 pops, veggie sticks, blue cheese and one dipping sauce.", [
    ...pizzaSections(1, 3, 230), ...pizzaSections(2, 3, 230), wingFlavours(2), ...drinks(4),
  ]),
  bundle("deal-two-medium-wings", "deals", "2 Medium Pizzas & 2 lb Wings", 4399, "Two medium pizzas, 2 lb wings, 4 pops, veggie sticks, blue cheese and one dipping sauce.", [
    ...pizzaSections(1, 3, 210), ...pizzaSections(2, 3, 210), wingFlavours(2), ...drinks(4),
  ]),
  bundle("deal-two-xl-wings", "deals", "2 X-Large Pizzas & 3 lb Wings", 5699, "Two X-large pizzas, 3 lb wings, 4 pops, veggie sticks, blue cheese and one dipping sauce.", [
    ...pizzaSections(1, 3, 260), ...pizzaSections(2, 3, 260), wingFlavours(2), ...drinks(4),
  ]),
];

const combos: MenuProductSeed[] = [
  ["jumbo", "1 Jumbo Pizza & 3 lb Wings", 4500, 290, "One jumbo pizza with 3 toppings, 3 lb wings, veggie sticks, blue cheese and a free dipping sauce."],
  ["large", "1 Large Pizza & 3 lb Wings", 3800, 230, "One large pizza with 3 toppings, 3 lb wings, veggie sticks, blue cheese and a free dipping sauce."],
  ["medium", "1 Medium Pizza & 12 Wings", 2800, 210, "One medium pizza with 3 toppings, 12 wings, veggie sticks, blue cheese and a free dipping sauce."],
  ["slab", "1 Slab Pizza & 3 lb Wings", 5000, 290, "One slab pizza with 3 toppings, 3 lb wings, veggie sticks, blue cheese and a free dipping sauce."],
  ["xl", "1 X-Large Pizza & 3 lb Wings", 4100, 260, "One X-large pizza with 3 toppings, 3 lb wings, veggie sticks, blue cheese and a free dipping sauce."],
].map(([id, name, price, extra, description]) => bundle(`combo-${id}`, "combos", String(name), Number(price), String(description), [
  ...pizzaSections(null, 3, Number(extra)), wingFlavours(id === "medium" ? 1 : 2),
]));

const twoForOne: MenuProductSeed[] = [
  ["jumbo", "2 Jumbo Pizzas · 3 Toppings Each", 4099, 290],
  ["large", "2 Large Pizzas · 3 Toppings Each", 2999, 230],
  ["medium", "2 Medium Pizzas · 3 Toppings Each", 2699, 210],
  ["slab", "2 Slab Pizzas · 3 Toppings Each", 4999, 290],
  ["xl", "2 X-Large Pizzas · 3 Toppings Each", 3299, 260],
].map(([id, name, price, extra]) => bundle(`two-for-one-${id}`, "two-for-one", String(name), Number(price), "Two pizzas with up to three included toppings on each pizza.", [
  ...pizzaSections(1, 3, Number(extra)), ...pizzaSections(2, 3, Number(extra)),
]));

const wings: MenuProductSeed[] = [
  ["1-lb-wings", "1 lb Wings", 1049, 1],
  ["24-wings", "24 Wings", 3099, 2],
  ["30-wings", "30 Wings", 3799, 2],
  ["40-wings", "40 Wings", 4899, 2],
  ["50-wings", "50 Wings", 5499, 2],
  ["60-wings", "60 Wings", 6599, 2],
].map(([id, name, price, maximum]) => ({
  id: String(id), categoryId: "wings", name: String(name),
  description: "Chicken wings with your choice from all sauces and dry rubs.",
  productType: "configurable" as const, basePriceCents: Number(price),
  configuration: { sections: withWingStyle([wingFlavours(Number(maximum))]), specialInstructionsEnabled: true },
}));

const sides: MenuProductSeed[] = [
  ["standard-dip", "Dipping Sauce", 120],
  ["fries", "Fries", 799],
  ["garlic-bread", "Garlic Bread", 399],
  ["garlic-bread-cheese", "Garlic Bread with Cheese", 499],
  ["masala-fries", "Masala Fries", 999],
  ["meatball-sub", "Meatball Sub", 999],
  ["mozzarella-sticks", "Mozzarella Sticks", 899],
  ["onion-rings", "Onion Rings", 899],
  ["poutine", "Poutine", 899],
  ["samosa-poutine", "Samosa Poutine", 1199],
  ["shawarma-poutine", "Shawarma Poutine", 1299],
  ["shawarma-sub", "Shawarma Sub", 999],
  ["stuffed-jalapenos", "Jalapeños", 899],
  ["wedges", "Wedges", 799],
].map(([id, name, price]) => ({
  id: String(id), categoryId: "sides", name: String(name), description: "A Pizza 62 menu favourite.", productType: "simple" as const, basePriceCents: Number(price),
}));

/**
 * New side, 2026-10-06. Half-moon shaped, which is why the description says so:
 * it is the one thing about them a customer cannot guess from the name.
 * `isNew` puts a NEW badge on the card; the owner can switch it off in Menu
 * setup once it is no longer news.
 */
export const CHEESY_BREADSTICKS_PRODUCT_ID = "cheesy-breadsticks";
const cheesyBreadsticks: MenuProductSeed = {
  id: CHEESY_BREADSTICKS_PRODUCT_ID,
  categoryId: "sides",
  name: "Cheesy Breadsticks",
  description: "Our half-moon cheesy breadsticks, baked golden.",
  productType: "simple",
  basePriceCents: 699,
  configuration: { isNew: true },
};

const configurableSides: MenuProductSeed[] = [
  {
    id: "pizza-three-item-sub", categoryId: "sides", name: "Pizza 3 Item Sub",
    description: "Pizza sub with three included toppings.", productType: "pizza", basePriceCents: 899,
    configuration: { variationLabel: "Included offer", specialInstructionsEnabled: true },
    variations: [{ id: "pizza-three-item-sub-offer", name: "3 Items", basePriceCents: 899, extraToppingPriceCents: 160, includedToppingUnitsBps: 30_000 }],
  },
  {
    id: "panzerotti-three-items", categoryId: "sides", name: "Panzerotti · 3 Items",
    description: "Panzerotti with three included toppings.", productType: "pizza", basePriceCents: 1199,
    configuration: { crustOptions: [...CRUST_OPTIONS], bakeSauceOptions: [...BAKE_SAUCE_OPTIONS], cheeseEnabled: true, specialInstructionsEnabled: true },
    variations: [{ id: "panzerotti", name: "Panzerotti", basePriceCents: 1199, extraToppingPriceCents: 210, includedToppingUnitsBps: 30_000 }],
  },
  {
    id: "salad", categoryId: "sides", name: "Salad", description: "Choose Greek or Caesar.",
    productType: "configurable", basePriceCents: 899,
    configuration: { sections: [{ id: "salad-choice", label: "Salad", options: ["Greek", "Caesar"], min: 1, max: 1 }] },
  },
];

const pickupPizza = (id: string, name: string, price: number, size: string, extra: number, included: number): MenuProductSeed => ({
  id, categoryId: "pickup-specials", name, description: `${included} topping${included === 1 ? "" : "s"} included.`,
  productType: "pizza", basePriceCents: price, pickupEligible: true, deliveryEligible: false,
  configuration: { crustOptions: [...CRUST_OPTIONS], bakeSauceOptions: [...BAKE_SAUCE_OPTIONS], ...SAUCE_AND_EXTRAS, cheeseEnabled: true, specialInstructionsEnabled: true },
  variations: [{ id: `${id}-size`, name: size, basePriceCents: price, extraToppingPriceCents: extra, includedToppingUnitsBps: included * 10_000 }],
});

const confirmedPickupPizza = (
  id: string,
  size: string,
  itemCount: 1 | 3,
  price: number,
  extraToppingPriceCents: number,
): MenuProductSeed => ({
  ...pickupPizza(
    id,
    `${size.startsWith("Slab") ? "Slab Pizza · 24 Slices" : `${size} Pizza`} · ${itemCount} Item${itemCount === 1 ? "" : "s"}`,
    price,
    size,
    extraToppingPriceCents,
    itemCount,
  ),
  description: `${itemCount} topping${itemCount === 1 ? "" : "s"} required and included. Pickup only.`,
  configuration: {
    crustOptions: [...CRUST_OPTIONS],
    bakeSauceOptions: [...BAKE_SAUCE_OPTIONS],
    ...SAUCE_AND_EXTRAS,
    cheeseEnabled: true,
    requireIncludedToppings: true,
    specialInstructionsEnabled: true,
  },
});

const sliceSpecials: MenuProductSeed[] = [
  {
    id: "slice-combo",
    categoryId: "pickup-specials",
    name: "Slice Combo",
    description: "One pizza slice with 1 topping, one dipping sauce and 1 canned pop.",
    productType: "configurable",
    basePriceCents: 450,
    taxable: false,
    pickupEligible: true,
    deliveryEligible: false,
    configuration: {
      sections: orderModifierSections([
        sliceTopping("slice-topping", "Your slice"),
        includedDip(),
        ...drinks(1),
      ]),
      specialInstructionsEnabled: true,
    },
  },
  {
    id: "two-slice-combo",
    categoryId: "pickup-specials",
    name: "2 Slice Combo",
    description: "Two pizza slices with 1 topping each, one dipping sauce and 1 canned pop.",
    productType: "configurable",
    basePriceCents: 725,
    taxable: false,
    pickupEligible: true,
    deliveryEligible: false,
    configuration: {
      sections: orderModifierSections([
        sliceTopping("slice-1-topping", "Slice 1"),
        sliceTopping("slice-2-topping", "Slice 2"),
        includedDip(),
        ...drinks(1),
      ]),
      specialInstructionsEnabled: true,
    },
  },
  {
    id: "pickup-one-slice",
    categoryId: "pickup-specials",
    name: "1 Slice",
    description: "One pizza slice with 1 topping.",
    productType: "configurable",
    basePriceCents: 275,
    taxable: false,
    pickupEligible: true,
    deliveryEligible: false,
    configuration: {
      sections: [sliceTopping("slice-topping", "Your slice")],
      specialInstructionsEnabled: true,
    },
  },
];

const singlePizzaPickupSpecials: MenuProductSeed[] = [
  confirmedPickupPizza("pickup-medium-one", "Medium", 1, 899, 210),
  confirmedPickupPizza("pickup-medium-three", "Medium", 3, 1249, 210),
  confirmedPickupPizza("pickup-large-one", "Large", 1, 1199, 230),
  confirmedPickupPizza("pickup-large-three", "Large", 3, 1499, 230),
  confirmedPickupPizza("pickup-xl-one", "X-Large", 1, 1299, 260),
  confirmedPickupPizza("pickup-xl-three", "X-Large", 3, 1599, 260),
  confirmedPickupPizza("pickup-jumbo-one", "Jumbo", 1, 2049, 290),
  confirmedPickupPizza("pickup-jumbo-three", "Jumbo", 3, 2399, 290),
  confirmedPickupPizza("pickup-slab-one", "Slab · 24 slices", 1, 2199, 290),
  confirmedPickupPizza("pickup-slab-three", "Slab · 24 slices", 3, 2599, 290),
];

const pickupSpecials: MenuProductSeed[] = [
  ...sliceSpecials,
  ...singlePizzaPickupSpecials,
  {
    ...bundle("pickup-large-wings", "pickup-specials", "Large Pizza, 1 lb Wings, 3 Pops & Dip", 2599, "Large pizza with 3 toppings, 1 lb wings, 3 canned pops and 1 dipping sauce.", [
      ...pizzaSections(null, 3, 230), wingFlavours(1), ...drinks(3), includedDip(),
    ]),
    configuration: {
      sections: orderModifierSections([
        ...pizzaSections(null, 3, 230), WING_STYLE_SECTION, wingFlavours(1), ...drinks(3), includedDip(),
      ]),
      specialInstructionsEnabled: true,
      // Delivery is offered but charged at the normal distance rate: owner's
      // decision, 2026-12-17 (it used to include free delivery).
    },
  },
  { ...wings.find((item) => item.id === "1-lb-wings")!, id: "pickup-one-lb-wings", categoryId: "pickup-specials", deliveryEligible: false },
  pickupPizza("pickup-medium-five", "Medium Pizza · 5 Toppings", 1299, "Medium", 210, 5),
  bundle("pickup-two-large-six", "pickup-specials", "2 Large Pizzas · 6 Toppings Shared", 2799, "Share six included toppings across both large pizzas any way you like.", [
    ...pizzaSections(1, 0, 230, { sharedGroup: "six-shared", sharedIncluded: 6 }),
    ...pizzaSections(2, 0, 230, { sharedGroup: "six-shared", sharedIncluded: 6 }),
  ], true),
];

export const LABOR_DAY_WINGS_PRODUCT_ID = "labor-day-dollar-wings";
export const LABOR_DAY_COMBO_PRODUCT_ID = "pickup-large-wings";

export const LABOR_DAY_AVAILABILITY: WeeklyAvailability = {
  weekdays: [0, 1, 2, 3, 4, 5, 6],
  startMinute: 0,
  endMinute: 1440,
  timeZone: "America/Toronto",
  startDate: "2026-09-07",
  endDate: "2026-09-07",
  label: "Labor Day · Sept 7",
};

const laborDayWings: MenuProductSeed = {
  id: LABOR_DAY_WINGS_PRODUCT_ID,
  categoryId: "pickup-specials",
  name: "Labor Day Wings · $1 Each",
  description: "Chicken wings for $1 each. Choose your quantity and sauce or dry rub. Pickup only.",
  productType: "configurable",
  basePriceCents: 100,
  pickupEligible: true,
  deliveryEligible: false,
  configuration: {
    sections: withWingStyle([wingFlavours(1)]),
    specialInstructionsEnabled: true,
    availability: LABOR_DAY_AVAILABILITY,
    featured: true,
    quantitySelectable: true,
    maxQuantity: 40,
    unitLabel: "wing",
  },
};

/**
 * The Game Day Special: two large 3-topping pizzas, 2 lb wings, garlic bread and
 * a 2 L pop for C$49.99 plus tax, on 29 and 30 August 2026 only.
 *
 * A product of its own rather than a coupon on an existing deal, deliberately.
 * The nearest thing on the menu — "2 Large Pizzas & 3 lb Wings" at C$53.99 —
 * is a different meal (3 lb of wings, four pops, veggie sticks, blue cheese, a
 * dip; no garlic bread, no 2 L bottle), so discounting it to C$49.99 would sell
 * the wrong food at the game-day price and, worse, would change what someone
 * standing at the counter gets when they ask for the regular deal. A separate
 * product leaves every existing price exactly where it is.
 *
 * The two dates are enforced by `availability`, which the storefront reads to
 * decide what to show and `validateItems` re-checks on the server — so the offer
 * cannot be ordered on the 31st by anyone holding a stale page, at the till
 * included.
 */
export const GAME_DAY_SPECIAL_PRODUCT_ID = "game-day-special";

export const GAME_DAY_AVAILABILITY: WeeklyAvailability = {
  // Bounded by the dates, not the weekdays: all seven are allowed so the window
  // has exactly one definition and moving it is a matter of changing the dates.
  weekdays: [0, 1, 2, 3, 4, 5, 6],
  startMinute: 0,
  endMinute: 1440,
  timeZone: "America/Toronto",
  startDate: "2026-08-29",
  endDate: "2026-08-30",
  label: "Game day · Aug 29–30",
};

// Large-pizza rates, because both pizzas in the offer are large: a fourth
// topping is charged at C$2.30 the same as it is anywhere else on the menu.
const gameDaySections: ModifierSectionSeed[] = [
  ...pizzaSections(1, 3, 230),
  ...pizzaSections(2, 3, 230),
  wingFlavours(2),
  // Named on the ticket for the same reason the slice combo names its dip: the
  // kitchen builds from the modifier list, and an included item that appears
  // nowhere on it is an included item that does not get made.
  {
    id: "included-garlic-bread",
    label: "Garlic bread",
    group: "Included with your combo",
    options: ["Garlic Bread"],
    min: 1,
    max: 1,
    included: 1,
  },
  // `two_litre_drinks`, not `drinks`: the bottles come in Coke and Pepsi only,
  // and offering the full fifteen-flavour can list would sell a bottle that has
  // to be phoned about. Sits in the same group as the garlic bread so the two
  // included extras are asked for together, after the pizzas and the wings.
  { id: "two-litre-pop", label: "2 L pop", group: "Included with your combo", source: "two_litre_drinks", min: 1, max: 1 },
];

const gameDaySpecial: MenuProductSeed = {
  ...bundle(
    GAME_DAY_SPECIAL_PRODUCT_ID,
    "deals",
    "Game Day Special",
    4999,
    "Two large 3-topping pizzas, 2 lb wings, garlic bread and a 2 L pop.",
    gameDaySections,
  ),
  configuration: {
    sections: orderModifierSections(withWingStyle(gameDaySections)),
    specialInstructionsEnabled: true,
    availability: GAME_DAY_AVAILABILITY,
    // Leads the homepage offers strip and is drawn in its own colour while it is
    // running. Read by the storefront only; it changes nothing about pricing.
    featured: true,
  },
};

const heroSections: ModifierSectionSeed[] = [
  ...pizzaSections(null, 3, 230, { toppingLabel: "Choose up to 3 toppings" }),
  { id: "dipping-sauce", label: "Dipping sauce", options: ["Add dipping sauce"], min: 0, max: 1, included: 0, extraPriceCents: 120 },
];

const heroes: MenuProductSeed[] = [
  {
    ...bundle("hamilton-hero-deal", "hamilton-heroes", "Hamilton Heroes Offer", 1698, "One large pizza with 3 toppings and free standard delivery. Available Monday to Friday, 5–9 PM.", heroSections),
    description: "Large pizza with 3 toppings and free standard delivery.",
    configuration: {
      sections: orderModifierSections(heroSections),
      specialInstructionsEnabled: true,
      freeDelivery: true,
      availability: { weekdays: [1, 2, 3, 4, 5], startMinute: 1020, endMinute: 1260, timeZone: "America/Toronto", label: "Mon–Fri · 5–9 PM" },
    },
  },
];

export const MONDAY_WINGS_PRODUCT_ID = "monday-dollar-wings";
export const MONDAY_WINGS_AVAILABILITY: WeeklyAvailability = {
  weekdays: [1], startMinute: 0, endMinute: 1440, timeZone: "America/Toronto", label: "Mondays · pickup only",
};
const mondayWings: MenuProductSeed = {
  ...laborDayWings, id: MONDAY_WINGS_PRODUCT_ID, name: "Monday Wings · $1 Each",
  description: "$1 per wing, up to 40 wings. Choose Classic (non-breaded) or Breaded and your sauce. Mondays, pickup only.",
  // `dailySpecial` is what puts it in the website's day's-special pop-up.
  configuration: { ...laborDayWings.configuration, availability: MONDAY_WINGS_AVAILABILITY, dailySpecial: true },
};

// A separate, date-bounded item keeps Monday's pickup-only offer intact. The
// insert-only seed adds this to existing databases without editing live items.
const halloweenWings: MenuProductSeed = {
  ...mondayWings,
  id: HALLOWEEN_WINGS_PRODUCT_ID,
  categoryId: "deals",
  name: "Halloween Wings · $1 Each",
  description: "$1 per wing, up to 40 wings. Choose Classic (non-breaded) or Breaded and your sauce or dry rub. October 31 only, for pickup and delivery. Plus tax; usual delivery minimum and fee apply.",
  pickupEligible: true,
  deliveryEligible: true,
  configuration: {
    ...mondayWings.configuration,
    availability: HALLOWEEN_AVAILABILITY,
    hideOutsideAvailability: true,
    availabilityAppliesToSchedule: true,
  },
};

// Only genuinely missing Loyverse items are added. Existing public prices remain authoritative.
const staffOnly = (product: MenuProductSeed): MenuProductSeed => ({
  ...product, configuration: { ...product.configuration, staffOnly: true },
});
// Flagged for the day's-special pop-up already. They are counter-only, so the
// website shows them only once the owner publishes one in Menu setup.
const weekday = (product: MenuProductSeed, day: number, label: string) => staffOnly({
  ...product, categoryId: "weekday-specials", pickupEligible: true, deliveryEligible: false,
  configuration: { ...product.configuration, dailySpecial: true, availability: { weekdays: [day], startMinute: 0, endMinute: 1440, timeZone: "America/Toronto", label } },
});
export const STAFF_IMPORTED_PRODUCTS: MenuProductSeed[] = [
  ...([
    ["buffalo-chicken-wrap", "Buffalo Chicken Wrap", 999],
    ["chicken-burger", "Chicken Burger", 649],
    ["chicken-fingers-fries", "Chicken Fingers with Fries", 899],
    ["fried-chicken-dumplings", "Fried Chicken Dumplings", 999],
    ["shawarma-style-wrap", "Shawarma Style Wrap", 1099],
    ["free-garlic-bread", "Free Garlic Bread", 0],
  ] as const).map(([id, name, price]) => staffOnly({ id, name, categoryId: id === "free-garlic-bread" ? "staff-extras" : "sides", description: "Counter menu item imported from Loyverse.", productType: "simple", basePriceCents: price })),
  staffOnly({ ...wings[0], id: "12-wings", name: "12 Wings", basePriceCents: 1499 }),
  staffOnly({ id: "nachos-salsa", name: "Nachos with Salsa Sauce", categoryId: "sides", description: "Large nachos with salsa sauce.", productType: "simple", basePriceCents: 1449 }),
  staffOnly(pickupPizza("dollar-medium-pizza", "$1 Medium Pizza", 100, "Medium", 160, 0)),
  weekday(bundle("monday-large-special", "weekday-specials", "Monday Special · Large 3-Topping Pizza", 1149, "One large pizza with 3 toppings.", pizzaSections(null, 3, 230)), 1, "Mondays"),
  weekday(bundle("tuesday-medium-special", "weekday-specials", "Tuesday Special · 2 Medium 1-Topping Pizzas", 1349, "Two medium pizzas with 1 topping each.", [...pizzaSections(1, 1, 210), ...pizzaSections(2, 1, 210)]), 2, "Tuesdays"),
  weekday(bundle("wednesday-pizza-wings", "weekday-specials", "Wednesday Special · Medium Pepperoni & 1 lb Wings", 1599, "Medium pepperoni pizza and 1 lb wings.", [...pizzaSections(null, 1, 210).map((section) => section.source === "toppings" ? { ...section, source: undefined, options: ["Pepperoni"], min: 1, max: 1 } : section), wingFlavours(1)]), 3, "Wednesdays"),
  staffOnly(bundle("game-night-large-wings", "game-night-deals", "Game Night · Large Pizza, 1 lb Wings & 3 Pops", 2499, "Large 3-topping pizza, 1 lb wings and 3 pops.", [...pizzaSections(null, 3, 230), wingFlavours(1), ...drinks(3)])),
  staffOnly(bundle("game-night-two-medium", "game-night-deals", "Game Night · 2 Medium Pizzas & 4 Pops", 2699, "Two medium 3-topping pizzas and 4 pops.", [...pizzaSections(1, 3, 210), ...pizzaSections(2, 3, 210), ...drinks(4)])),
];

// `min: 0` so a cart saved before the choice existed still checks out, as a large.
export const NEW_YEAR_SIZE_SECTION: ModifierSectionSeed = {
  id: "pizza-size", label: "Size", group: "Your pizza", source: "pizza_size",
  options: ["Large", "X-Large"], min: 0, max: 1, included: 1, optionPrices: { "X-Large": NEW_YEAR_XL_PRICE },
};
export const NEW_YEAR_XL_SENTENCE = `Make it X-Large for ${formatMoney(NEW_YEAR_XL_PRICE)} more.`;

const newYearCombo = bundle(
  NEW_YEAR_PRODUCT_ID, "deals", "New Year · Large Pizza & 1 lb Wings", NEW_YEAR_PRICE,
  "One large 3-topping pizza and 1 lb of classic or breaded wings with your choice of sauce or dry rub. " + NEW_YEAR_XL_SENTENCE + " Through Jan 3. Plus tax. Delivery fee applies.",
  [NEW_YEAR_SIZE_SECTION, ...pizzaSections(null, 3, 230), wingFlavours(1)],
);

export const MENU_PRODUCTS: MenuProductSeed[] = [
  laborDayWings,
  mondayWings,
  halloweenWings,
  {
    ...newYearCombo,
    configuration: {
      ...newYearCombo.configuration,
      availability: NEW_YEAR_AVAILABILITY,
      dailySpecial: true,
      featured: true,
      hideOutsideAvailability: true,
      availabilityAppliesToSchedule: true,
    },
  },
  gameDaySpecial,
  ...standalonePizzas,
  ...specialtyPizzas,
  ...deals,
  ...combos,
  ...twoForOne,
  ...wings,
  ...sides,
  cheesyBreadsticks,
  ...configurableSides,
  {
    id: "one-pop",
    categoryId: "drinks",
    name: "1 Pop",
    description: "1 canned pop.",
    productType: "configurable",
    basePriceCents: 160,
    configuration: { sections: drinks(1), specialInstructionsEnabled: true },
  },
  {
    id: "four-pops",
    categoryId: "drinks",
    name: "4 Pops",
    description: "4 canned pops.",
    productType: "configurable",
    basePriceCents: 499,
    configuration: { sections: drinks(4), specialInstructionsEnabled: true },
  },
  { id: "water-bottle", categoryId: "drinks", name: "Water Bottle", description: "Chilled bottled water.", productType: "simple", basePriceCents: 160 },
  { id: "chocolate-brownie", categoryId: "desserts", name: "Chocolate Brownie", description: "A rich chocolate brownie for a sweet finish.", productType: "simple", basePriceCents: 299 },
  ...pickupSpecials,
  ...heroes,
  ...STAFF_IMPORTED_PRODUCTS,
];

/** Products explicitly confirmed for the 2026-08-27 menu release. */
export const PICKUP_SPECIALS_RELEASE_PRODUCT_IDS = [
  "slice-combo",
  "two-slice-combo",
  "pickup-one-slice",
  "one-pop",
  "four-pops",
  ...singlePizzaPickupSpecials.map((product) => product.id),
] as const;

/**
 * The Pizza by Size products, whose price, topping allowance and fulfilment all
 * changed in the 2026-08-28 release. Exported for the data migration that has to
 * reprice rows an insert-only seed will not touch.
 */
export const PIZZA_BY_SIZE_PRODUCT_IDS = standalonePizzas.map((product) => product.id);

/**
 * What the feedback thank-you code (THANKS62) can be spent on.
 *
 * The offer is a garlic bread or a drink, and it has to be *only* that: a
 * C$3.99 fixed discount with no product targeting comes off a C$30 pizza order
 * just as happily, which is a different — and much more expensive — promotion
 * than the one the email describes.
 *
 * Product ids rather than the `sides` and `drinks` categories, because those
 * categories are most of the menu either side of the two items meant here. The
 * list is what `applyPromotions` matches lines against and what the customer is
 * told the code is good for, so the two cannot drift apart.
 */
export const FEEDBACK_REWARD_PRODUCT_IDS = [
  "garlic-bread",
  "garlic-bread-cheese",
  "one-pop",
  "four-pops",
  "water-bottle",
] as const;
