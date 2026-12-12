"use client";

/**
 * Arranging the order-taking screen by dragging things around it.
 *
 * For the owner and whoever runs the counter, not for someone technical. So it
 * is the till itself rather than a form about the till: the same categories
 * down the side and the same tiles beside them, picked up and put down. Nothing
 * changes for staff until Save is pressed, and the website is never affected.
 *
 * - Drag a category up or down the side.
 * - Drag an item to a new spot in its category.
 * - Drag an item onto another category to show it there instead.
 *
 * Built on dnd-kit because the till is a touch tablet, where the browser's own
 * drag and drop is unreliable: a short press picks a tile up, so an ordinary
 * swipe still scrolls.
 */
import { useEffect, useState, type CSSProperties } from "react";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardCode,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
} from "@dnd-kit/core";
import { rectSortingStrategy, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Dashboard } from "@/app/staff/StaffPortal";
import { formatMoney, isWithinWeeklyAvailability, type WeeklyAvailability } from "@/lib/domain";
import {
  EMPTY_TILL_LAYOUT,
  moveCategory,
  moveItem,
  moveItemToCategory,
  parseTillLayout,
  resolveTillLayout,
  sameTillLayout,
  TILL_LAYOUT_KEY,
  tillCategoryTones,
  type TillLayout,
} from "@/lib/till-layout";

type Product = Dashboard["products"][number];
type Category = Dashboard["categories"][number];

// Categories and products are separate tables, so their ids could coincide.
const CATEGORY = "category:";
const ITEM = "item:";
const idOf = (dragId: string | number) => String(dragId).replace(/^(category|item):/, "");
const isCategory = (dragId: string | number) => String(dragId).startsWith(CATEGORY);

/**
 * A category only ever lands among categories. An item lands on a category when
 * the finger is over one, and otherwise on the nearest item.
 */
const collisions: CollisionDetection = (args) => {
  const categories = args.droppableContainers.filter((entry) => isCategory(entry.id));
  if (isCategory(args.active.id)) return closestCenter({ ...args, droppableContainers: categories });
  const over = pointerWithin({ ...args, droppableContainers: categories });
  return over.length ? over : closestCenter({ ...args, droppableContainers: args.droppableContainers.filter((entry) => !isCategory(entry.id)) });
};

/** Why an item may not be on the till this minute, so its tile here is not a puzzle. */
function availabilityNote(product: Product): string {
  if (product.sold_out) return "Sold out";
  if (!isWithinWeeklyAvailability(product.configuration.availability as WeeklyAvailability | undefined)) return "Not on right now";
  if (!product.delivery_eligible) return "Pickup only";
  if (!product.pickup_eligible) return "Delivery only";
  return "";
}

function ItemFace({ product, price }: { product: Product; price: string }) {
  return <>
    <strong>{product.name}</strong>
    <span className="pos-item-foot"><em>{availabilityNote(product)}</em><b>{price}</b></span>
    <span className="design-grip" aria-hidden="true">⠿</span>
  </>;
}

function SortableItem({ product, price, tone }: { product: Product; price: string; tone: number }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: ITEM + product.id });
  const style: CSSProperties = { transform: CSS.Translate.toString(transform), transition };
  return (
    <button type="button" ref={setNodeRef} style={style} className={`pos-item design-drag pos-tone-${tone}${isDragging ? " design-drag--gone" : ""}`} {...attributes} {...listeners}>
      <ItemFace product={product} price={price} />
    </button>
  );
}

function SortableCategory({ category, count, tone, open, receiving, onOpen }: { category: Category; count: number; tone: number; open: boolean; receiving: boolean; onOpen: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, isOver } = useSortable({ id: CATEGORY + category.id });
  const style: CSSProperties = { transform: CSS.Translate.toString(transform), transition };
  return (
    <button
      type="button"
      ref={setNodeRef}
      style={style}
      className={`pos-cat design-drag pos-tone-${tone}${isDragging ? " design-drag--gone" : ""}${receiving && isOver && !open ? " design-cat--target" : ""}`}
      {...attributes}
      {...listeners}
      aria-pressed={open}
      onClick={onOpen}
    >
      {category.name}
      <small>{count} item{count === 1 ? "" : "s"}</small>
      <span className="design-grip" aria-hidden="true">⠿</span>
    </button>
  );
}

export function TillDesigner({ dashboard, onSaved, onDirtyChange, onOpenTill }: {
  dashboard: Dashboard;
  onSaved: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  onOpenTill: () => void;
}) {
  const record = dashboard.settings[TILL_LAYOUT_KEY];
  const live = resolveTillLayout(dashboard.categories, dashboard.products, parseTillLayout(record?.value) ?? undefined);
  // The arrangement being worked on, with the saved version it started from.
  // Null until something moves. The dashboard refreshes every 30 seconds, and
  // it must not put back a tile that has just been dragged.
  const [draft, setDraft] = useState<{ layout: TillLayout; version: number } | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  // Re-resolved so an item added to the menu mid-arrangement still turns up.
  const layout = draft ? resolveTillLayout(dashboard.categories, dashboard.products, draft.layout) : live;
  const original = resolveTillLayout(dashboard.categories, dashboard.products);
  const dirty = draft !== null && !sameTillLayout(layout, live);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const products = new Map(dashboard.products.map((product) => [product.id, product]));
  const categoryById = new Map(dashboard.categories.map((category) => [category.id, category]));
  const tones = tillCategoryTones(dashboard.categories);
  // Hidden and unfinished items keep their place in the layout but are not shown.
  const itemsIn = (categoryId: string) =>
    (layout.items[categoryId] ?? []).map((id) => products.get(id)!).filter((product) => product.active && !product.setup_required);
  const categories = layout.categories.map((id) => categoryById.get(id)!).filter((category) =>
    category.active && (itemsIn(category.id).length > 0 || dashboard.products.some((product) => product.active && product.category_id === category.id)));
  const open = categories.find((category) => category.id === openId) ?? categories[0];
  const items = open ? itemsIn(open.id) : [];
  const priceOf = (product: Product) => {
    const prices = dashboard.variations.filter((variation) => variation.product_id === product.id && variation.active).map((variation) => variation.base_price_cents);
    return prices.length > 1 ? `from ${formatMoney(Math.min(...prices))}` : formatMoney(prices[0] ?? product.base_price_cents);
  };

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
    // Space picks up and puts down; Enter is left to open a category.
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: [KeyboardCode.Space], cancel: [KeyboardCode.Esc], end: [KeyboardCode.Space, KeyboardCode.Enter] },
    }),
  );

  const change = (next: TillLayout, text: string | null = null) => {
    setDraft({ layout: next, version: draft?.version ?? record?.version ?? 0 });
    setMessage(text ? { tone: "ok", text } : null);
  };
  const drop = ({ active, over }: DragEndEvent) => {
    setDragging(null);
    if (!over || active.id === over.id || !open) return;
    // Until a category is tapped the first one is open. Keep showing it when
    // another is dragged above it.
    setOpenId(open.id);
    const moved = idOf(active.id);
    const target = idOf(over.id);
    if (isCategory(active.id)) change(moveCategory(layout, moved, target));
    else if (!isCategory(over.id)) change(moveItem(layout, open.id, moved, target));
    else if (target !== open.id) change(moveItemToCategory(layout, moved, target), `${products.get(moved)?.name} is now under ${categoryById.get(target)?.name}.`);
  };

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/admin/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "till_layout.save",
          // Back to the original is stored as "no layout", so price order keeps
          // working for items added or repriced later.
          layout: sameTillLayout(layout, original) ? EMPTY_TILL_LAYOUT : layout,
          expectedVersion: draft.version,
        }),
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string };
      if (response.status === 409) {
        setMessage({ tone: "bad", text: `${result.error ?? "The layout changed."} Press Undo changes to see theirs, then arrange it again.` });
        await onSaved();
        return;
      }
      if (!response.ok) throw new Error(result.error ?? "The layout could not be saved.");
      await onSaved();
      setDraft(null);
      setMessage({ tone: "ok", text: "Saved. The order screen now looks like this. A till that is already open catches up within 30 seconds." });
    } catch (error) {
      setMessage({ tone: "bad", text: error instanceof TypeError ? "No connection, so nothing was saved. Your changes are still here; try again." : error instanceof Error ? error.message : "The layout could not be saved." });
    } finally {
      setSaving(false);
    }
  };

  const held = dragging ? idOf(dragging) : null;
  const heldCategory = dragging && isCategory(dragging) ? categoryById.get(held!) : undefined;
  const heldItem = dragging && !isCategory(dragging) ? products.get(held!) : undefined;

  return (
    <section className="staff-panel design" aria-label="Design the order screen">
      <div className="design-head">
        <div>
          <p>This is the <b>Take an order</b> screen. Hold anything and drag it where you want it, then press Save. The website does not change.</p>
          <ul>
            <li>Drag a category up or down the list.</li>
            <li>Tap a category to see its items, then drag them into order.</li>
            <li>Drop an item on another category to move it there.</li>
          </ul>
        </div>
        <div className="design-actions">
          <button type="button" className="design-save" disabled={!dirty || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
          <button type="button" disabled={!dirty || saving} onClick={() => { setDraft(null); setMessage(null); }}>Undo changes</button>
          <button type="button" disabled={saving || sameTillLayout(layout, original)} onClick={() => change(original, "Back to the original order.")}>Reset to original</button>
          <button type="button" disabled={saving} onClick={onOpenTill}>Open order screen</button>
        </div>
      </div>
      <p className={`design-status${message?.tone === "bad" ? " design-status--bad" : dirty ? " design-status--dirty" : ""}`} role="status">
        {message?.text ?? (dirty ? "You have changes that are not saved yet." : "Nothing to save.")}
        {message?.tone === "ok" && dirty ? " Not saved yet." : ""}
      </p>

      <DndContext
        sensors={sensors}
        collisionDetection={collisions}
        onDragStart={({ active }) => { setDragging(String(active.id)); setMessage(null); }}
        onDragCancel={() => setDragging(null)}
        onDragEnd={drop}
      >
        {/* A long press on Android would otherwise open the browser's own menu. */}
        <fieldset className="design-canvas" disabled={saving} onContextMenu={(event) => event.preventDefault()}>
          <nav className="pos-cats" aria-label="Categories">
            <SortableContext items={categories.map((category) => CATEGORY + category.id)} strategy={verticalListSortingStrategy}>
              {categories.map((category) => (
                <SortableCategory key={category.id} category={category} count={itemsIn(category.id).length} tone={tones.get(category.id) ?? 0} open={category.id === open?.id} receiving={Boolean(heldItem)} onOpen={() => setOpenId(category.id)} />
              ))}
            </SortableContext>
          </nav>
          <div className="pos-menu">
            <h2 className="design-title">{open?.name ?? "No categories"}</h2>
            <div className="pos-items">
              <SortableContext items={items.map((product) => ITEM + product.id)} strategy={rectSortingStrategy}>
                {items.map((product) => <SortableItem key={product.id} product={product} price={priceOf(product)} tone={tones.get(open!.id) ?? 0} />)}
              </SortableContext>
            </div>
            {open && !items.length ? <div className="pos-empty">Nothing here now, so staff will not see this category. Drop an item on it to bring it back.</div> : null}
          </div>
        </fieldset>
        <DragOverlay>
          {heldCategory ? <div className={`pos-cat design-held pos-tone-${tones.get(heldCategory.id) ?? 0}`}>{heldCategory.name}</div> : null}
          {heldItem && open ? <div className={`pos-item design-held pos-tone-${tones.get(open.id) ?? 0}`}><ItemFace product={heldItem} price={priceOf(heldItem)} /></div> : null}
        </DragOverlay>
      </DndContext>
    </section>
  );
}
