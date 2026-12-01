import assert from "node:assert/strict";
import test from "node:test";
import { initializeMarketing, MARKETING_CONSENT_KEY, trackEvent } from "@/lib/marketing";

function browser() {
  const scripts = new Map<string, { id: string; src: string }>();
  const storage = () => {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    };
  };
  const win = {
    location: { pathname: "/" },
    localStorage: storage(),
    sessionStorage: storage(),
    dataLayer: [] as unknown[],
  };
  const doc = {
    documentElement: { dataset: { ga4Id: "G-YBN2YD8SJY" } },
    getElementById: (id: string) => scripts.get(id),
    createElement: () => ({ id: "", src: "", async: false }),
    head: { appendChild: (script: { id: string; src: string }) => scripts.set(script.id, script) },
  };
  const previous = ["window", "document", "fetch"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: async () => new Response(null, { status: 204 }) });
  return {
    win, scripts,
    restore() {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("Google receives Arguments commands, initializes once, and preserves purchase value and deduplication", () => {
  const env = browser();
  try {
    initializeMarketing();
    initializeMarketing();
    const commands = () => env.win.dataLayer.map((entry) => {
      // Google distinguishes gtag commands from ordinary data-layer arrays.
      assert.equal(Object.prototype.toString.call(entry), "[object Arguments]");
      return Array.from(entry as IArguments);
    });
    assert.equal(env.scripts.size, 1);
    assert.equal(env.scripts.get("p62-google-tag")?.src, "https://www.googletagmanager.com/gtag/js?id=G-YBN2YD8SJY");
    assert.equal(commands().filter(([command]) => command === "js").length, 1);
    assert.deepEqual(commands().filter(([command]) => command === "config"), [["config", "G-YBN2YD8SJY"]]);
    const purchase = { transactionId: "P62-TEST", currency: "CAD", value: 37.96,
      items: [{ itemId: "pizza", itemName: "Large pizza", price: 37.96, quantity: 1 }],
      email: "must-not-send@example.test", phone: "must-not-send" };
    trackEvent("purchase_completed", purchase);
    trackEvent("purchase_completed", purchase);
    const purchases = commands().filter(([command, event]) => command === "event" && event === "purchase");
    assert.equal(purchases.length, 1);
    assert.deepEqual(purchases[0][2], { currency: "CAD", value: 37.96, transaction_id: "P62-TEST",
      items: [{ item_id: "pizza", item_name: "Large pizza", item_category: undefined, price: 37.96, quantity: 1 }] });
  } finally { env.restore(); }
});

test("an explicit measurement opt-out or a staff page never loads Google", () => {
  const env = browser();
  try {
    env.win.localStorage.setItem(MARKETING_CONSENT_KEY, "denied");
    initializeMarketing();
    trackEvent("purchase_completed", { transactionId: "P62-DECLINED", value: 10 });
    assert.equal(env.scripts.size, 0);
    assert.equal(env.win.dataLayer.length, 0);
    env.win.localStorage.setItem(MARKETING_CONSENT_KEY, "granted");
    env.win.location.pathname = "/admin";
    initializeMarketing();
    assert.equal(env.scripts.size, 0);
  } finally { env.restore(); }
});
