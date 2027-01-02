import type { Product } from "@/lib/catalog-types";
import { formatMoney, type Fulfilment, type ModifierSection } from "@/lib/domain";

function Firework({ side }: { side: string }) {
  return <svg className={`nye-burst nye-burst--${side}`} viewBox="-60 -60 120 120" aria-hidden="true">
    {Array.from({ length: 18 }, (_, i) => <g key={i} transform={`rotate(${20 * i})`}>
      <path d={i % 2 ? "M0 13 Q3 24 2 34" : "M0 7 Q1 24 0 45"} stroke="currentColor" fill="none" strokeWidth={i % 2 ? 0.8 : 1.6} strokeLinecap="round" />
      <circle cy={i % 2 ? 40 : 52} r={i % 3 ? 1.2 : 2} fill={i % 3 ? "currentColor" : "#fff5da"} />
    </g>)}
  </svg>;
}

export function NewYearOffer({ offer, midnight, pickup, delivery, onChoose, popup, others, onBrowse }: {
  offer: Product; midnight: boolean; pickup: boolean; delivery: boolean;
  onChoose: (item: Product, method?: Fulfilment) => void;
  popup?: boolean; others?: Product[]; onBrowse?: () => void;
}) {
  // Read from the live deal, so the banner never promises a price checkout does not charge.
  const size = (offer.configuration.sections as ModifierSection[] | undefined)?.find((section) => section.source === "pizza_size");
  const xlCents = size?.optionPrices?.["X-Large"];
  return <section className={popup ? "nye nye--popup" : "nye nye--banner"}>
    <Firework side="left" /><Firework side="right" />
    <div className="nye-copy">
      <p>Pizza 62 &nbsp; ✦ &nbsp; Hamilton &nbsp; ✦ &nbsp; 2027</p>
      <h2 id={popup ? "special-title" : undefined}>Happy <em>New Year!</em></h2>
      <h3>1 large 3-topping pizza <span>+</span> 1 lb of wings</h3>
      {xlCents ? <div className="nye-xl">Make it X-Large for {formatMoney(xlCents)} more</div> : null}
      {popup && <div>Pick your toppings, then choose classic or breaded wings and your favourite sauce or dry rub.</div>}
    </div>
    <div className="nye-price">
      <strong>{formatMoney(offer.base_price_cents)}</strong>
      <small>Plus tax · Delivery fee applies</small>
    </div>
    <div className="nye-order">
      <b>{midnight && "Open until midnight tonight · "}Deal ends Jan 3</b>
      <div>
        {pickup && Boolean(offer.pickup_eligible) && <button type="button" onClick={() => onChoose(offer, "pickup")}>Pickup</button>}
        {delivery && Boolean(offer.delivery_eligible) && <button type="button" onClick={() => onChoose(offer, "delivery")}>Delivery</button>}
      </div>
    </div>
    {others?.map((item) => <button className="nye-other" key={item.id} onClick={() => onChoose(item)}>{item.name} · {formatMoney(item.base_price_cents)}</button>)}
    {popup && <button type="button" className="nye-other" onClick={onBrowse}>See all offers →</button>}
  </section>;
}
