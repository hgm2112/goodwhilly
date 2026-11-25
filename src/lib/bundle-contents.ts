import type { SupabaseClient } from "@supabase/supabase-js";
import { apiError } from "@/lib/api-helper";
import { bundleCopyCap } from "@/lib/bundle";
import type { Bundle, BundleWithItems, Item } from "@/lib/types";

/**
 * Server-side contents editing for a created bundle — add / substitute /
 * re-quantity / remove a line while the bundle is still `draft`/`allocated`
 * (i.e. before it is marked listed).
 *
 * Invariants every op keeps:
 *  - `items.quantity` = physical stock minus everything reserved, so stock
 *    changes only go through `changeStock` + a matching `item_movements` row
 *    (`reserve`/`release`, `ref_id` = bundle id).
 *  - ONE `allocated` row per (bundle, item) in `allocations`, its quantity
 *    equal to `bundle_items.quantity` (`setAllocation` upserts it, and marks
 *    it released when the line goes away).
 *  - `bundles.total_value_cents` = Σ `bundle_items.value_cents × quantity`.
 *  - Copy caps via `bundleCopyCap`: $20+ items at most once, cheaper items at
 *    most 5, and never more than the item's unreserved stock.
 *
 * supabase-js has no transactions, so each op records an undo stack while the
 * structural writes run (mirroring the create route's rollback) and only then
 * writes movements + the recomputed total.
 */

/** Statuses whose contents may still be edited. */
const EDITABLE_STATUSES = new Set(["draft", "allocated"]);
/** One line's quantity is 1..99 (same bound the create route validates). */
const MAX_LINE_QTY = 99;

export class ContentsError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Map a thrown contents error (or unexpected failure) to an API response. */
export function contentsApiError(e: unknown) {
  if (e instanceof ContentsError) {
    return apiError(e.message, e.status, e.code ? { code: e.code } : undefined);
  }
  console.error("bundle contents op failed:", e);
  return apiError("Couldn't update the bundle", 500, { code: "DB" });
}

type Line = BundleWithItems["items"][number];
type LineSnapshot = { id: string; quantity: number; value_cents: number; unit_cost_cents: number | null };

async function loadBundle(supabase: SupabaseClient, ownerId: string, bundleId: string): Promise<Bundle> {
  const { data, error } = await supabase
    .from("bundles")
    .select("*")
    .eq("id", bundleId)
    .eq("owner_id", ownerId)
    .single();
  if (error || !data) throw new ContentsError("Bundle not found", 404, "NOT_FOUND");
  return data as Bundle;
}

function assertEditable(bundle: Bundle): void {
  if (EDITABLE_STATUSES.has(bundle.status)) return;
  const message =
    bundle.status === "listed"
      ? "Bundle contents can only be edited before the bundle is listed"
      : bundle.status === "sold"
        ? "A sold bundle's contents are final"
        : "A cancelled bundle's contents can't be edited";
  throw new ContentsError(message, 409, "NOT_EDITABLE");
}

/** The bundle as the detail page renders it (lines joined with their items). */
export async function bundleWithItems(
  supabase: SupabaseClient,
  ownerId: string,
  bundleId: string,
): Promise<BundleWithItems> {
  const { data, error } = await supabase
    .from("bundles")
    .select("*, bundle_items(*, item:items(*))")
    .eq("id", bundleId)
    .eq("owner_id", ownerId)
    .single();
  if (error || !data) throw new ContentsError("Bundle not found", 404, "NOT_FOUND");
  const { bundle_items, ...rest } = data as Bundle & { bundle_items: Line[] | null };
  return { ...rest, items: bundle_items ?? [] };
}

/** All lines for a bundle with their joined items (used to build responses). */
async function fetchLines(supabase: SupabaseClient, bundleId: string): Promise<Line[]> {
  const { data, error } = await supabase
    .from("bundle_items")
    .select("*, item:items(*)")
    .eq("bundle_id", bundleId);
  if (error) throw new ContentsError("Couldn't load the bundle contents", 500, "DB");
  return (data ?? []) as Line[];
}

async function loadLine(
  supabase: SupabaseClient,
  bundleId: string,
  lineId: string,
): Promise<Line> {
  const { data, error } = await supabase
    .from("bundle_items")
    .select("*, item:items(*)")
    .eq("id", lineId)
    .eq("bundle_id", bundleId)
    .single();
  if (error || !data) throw new ContentsError("Bundle line not found", 404, "LINE_NOT_FOUND");
  return data as Line;
}

async function readItem(supabase: SupabaseClient, ownerId: string, itemId: string): Promise<Item> {
  const { data, error } = await supabase
    .from("items")
    .select("*")
    .eq("id", itemId)
    .eq("owner_id", ownerId)
    .single();
  if (error || !data) throw new ContentsError("That item isn't in your inventory", 404, "ITEM_NOT_FOUND");
  return data as Item;
}

/** Bundle-eligible = active, in stock, priced (mirrors the create route). */
function assertEligible(item: Item): void {
  if (!item.active) {
    throw new ContentsError(
      `"${item.name}" is paused — unpause it before putting it in a bundle`,
      409,
      "NOT_ELIGIBLE",
    );
  }
  if ((item.value_cents ?? 0) <= 0) {
    throw new ContentsError(`"${item.name}" has no value yet — price it first`, 409, "NOT_ELIGIBLE");
  }
}

function assertQuantity(quantity: number): void {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_LINE_QTY) {
    throw new ContentsError(`quantity must be a whole number between 1 and ${MAX_LINE_QTY}`);
  }
}

function assertCopyCap(item: Item, unitsAfter: number): void {
  const cap = bundleCopyCap(item.value_cents);
  if (unitsAfter > cap) {
    throw new ContentsError(
      `"${item.name}" would exceed this bundle's copy limit (${cap})`,
      409,
      "DUP_CAP",
    );
  }
}

async function lineForItem(
  supabase: SupabaseClient,
  bundleId: string,
  itemId: string,
): Promise<LineSnapshot | null> {
  const { data } = await supabase
    .from("bundle_items")
    .select("id, quantity, value_cents, unit_cost_cents")
    .eq("bundle_id", bundleId)
    .eq("item_id", itemId)
    .maybeSingle();
  return (data as LineSnapshot | null) ?? null;
}

/** Adjust absolute stock for an item (`delta` may be negative). */
async function changeStock(
  supabase: SupabaseClient,
  ownerId: string,
  itemId: string,
  delta: number,
): Promise<void> {
  const { data: current, error } = await supabase
    .from("items")
    .select("quantity")
    .eq("id", itemId)
    .eq("owner_id", ownerId)
    .single();
  if (error || !current) throw new ContentsError("That item isn't in your inventory", 404, "ITEM_NOT_FOUND");
  const next = ((current as { quantity: number | null }).quantity ?? 0) + delta;
  if (next < 0) {
    throw new ContentsError("Not enough unreserved stock for that", 409, "INSUFFICIENT_STOCK");
  }
  const { error: updateError } = await supabase
    .from("items")
    .update({ quantity: next })
    .eq("id", itemId)
    .eq("owner_id", ownerId);
  if (updateError) throw new ContentsError("Inventory update failed", 500, "DB");
}

/**
 * Insert-or-update the bundle line for `item` at `quantity`, refreshing the
 * row's value snapshot when the item is currently priced (a touched line
 * re-prices; untouched lines keep their create-time snapshot). `existing` is
 * the line snapshot already read by the caller (avoids a redundant query).
 */
async function writeLine(
  supabase: SupabaseClient,
  bundleId: string,
  item: Item,
  quantity: number,
  existing: LineSnapshot | null,
): Promise<void> {
  const snapshot =
    (item.value_cents ?? 0) > 0
      ? { value_cents: item.value_cents, unit_cost_cents: item.unit_cost_cents }
      : existing
        ? { value_cents: existing.value_cents, unit_cost_cents: existing.unit_cost_cents }
        : null;
  if (!snapshot) throw new ContentsError(`"${item.name}" has no value yet — price it first`, 409, "NOT_ELIGIBLE");
  if (existing) {
    const { error } = await supabase
      .from("bundle_items")
      .update({ quantity, ...snapshot })
      .eq("id", existing.id);
    if (error) throw new ContentsError("Couldn't update the bundle", 500, "DB");
  } else {
    const { error } = await supabase
      .from("bundle_items")
      .insert({ bundle_id: bundleId, item_id: item.id, quantity, ...snapshot });
    if (error) throw new ContentsError("Couldn't update the bundle", 500, "DB");
  }
}

/** Put a line back the way it was (undo step: prior snapshot, or delete). */
async function restoreLine(
  supabase: SupabaseClient,
  bundleId: string,
  itemId: string,
  prior: LineSnapshot | null,
): Promise<void> {
  if (!prior) {
    await supabase.from("bundle_items").delete().eq("bundle_id", bundleId).eq("item_id", itemId);
    return;
  }
  await supabase
    .from("bundle_items")
    .update({
      quantity: prior.quantity,
      value_cents: prior.value_cents,
      unit_cost_cents: prior.unit_cost_cents,
    })
    .eq("id", prior.id);
}

async function removeLineRow(supabase: SupabaseClient, lineId: string): Promise<void> {
  const { error } = await supabase.from("bundle_items").delete().eq("id", lineId);
  if (error) throw new ContentsError("Couldn't update the bundle", 500, "DB");
}

/**
 * Keep the single `allocated` allocation row for (bundle, item) equal to the
 * line's quantity. `quantity <= 0` marks every allocated row released instead.
 * Uses a direct update (and only inserts when nothing was there) to avoid an
 * extra read on the hot path.
 */
async function setAllocation(
  supabase: SupabaseClient,
  bundleId: string,
  itemId: string,
  quantity: number,
  releaseNote: string | null,
): Promise<void> {
  if (quantity <= 0) {
    const { error } = await supabase
      .from("allocations")
      .update({ status: "released", released_at: new Date().toISOString(), release_note: releaseNote })
      .eq("bundle_id", bundleId)
      .eq("item_id", itemId)
      .eq("status", "allocated");
    if (error) throw new ContentsError("Couldn't update the bundle", 500, "DB");
    return;
  }
  const { data, error } = await supabase
    .from("allocations")
    .update({ quantity })
    .eq("bundle_id", bundleId)
    .eq("item_id", itemId)
    .eq("status", "allocated")
    .select("id");
  if (error) throw new ContentsError("Couldn't update the bundle", 500, "DB");
  if ((data ?? []).length > 0) return;
  const { error: insertError } = await supabase
    .from("allocations")
    .insert({ bundle_id: bundleId, item_id: itemId, quantity, status: "allocated" });
  if (insertError) throw new ContentsError("Couldn't update the bundle", 500, "DB");
}

async function logMovement(
  supabase: SupabaseClient,
  ownerId: string,
  itemId: string,
  delta: number,
  reason: "reserve" | "release",
  bundleId: string,
  note: string,
): Promise<void> {
  await supabase.from("item_movements").insert({
    item_id: itemId,
    owner_id: ownerId,
    delta,
    reason,
    ref_id: bundleId,
    note,
  });
}

/** Persist a known bundle total (delta-computed by the caller). */
async function setBundleTotal(supabase: SupabaseClient, bundleId: string, total: number): Promise<void> {
  const { error } = await supabase
    .from("bundles")
    .update({ total_value_cents: total })
    .eq("id", bundleId);
  if (error) throw new ContentsError("Couldn't update the bundle total", 500, "DB");
}

/** Run recorded undo steps (newest first), each best-effort. */
async function runUndo(stack: Array<() => Promise<void>>): Promise<void> {
  for (const undo of stack.reverse()) {
    try {
      await undo();
    } catch {
      // best effort — the original error is what the caller sees
    }
  }
}

function wrap(e: unknown): ContentsError {
  if (e instanceof ContentsError) return e;
  return new ContentsError("Couldn't update the bundle — nothing was changed", 500, "DB");
}

/**
 * POST — add `quantity` units of `itemId` to the bundle (merging into an
 * existing line for that product when there is one).
 */
export async function addLine(
  supabase: SupabaseClient,
  ownerId: string,
  bundleId: string,
  itemId: string,
  quantity: number,
): Promise<BundleWithItems> {
  assertQuantity(quantity);
  const [bundle, item, prior] = await Promise.all([
    loadBundle(supabase, ownerId, bundleId),
    readItem(supabase, ownerId, itemId),
    lineForItem(supabase, bundleId, itemId),
  ]);
  assertEditable(bundle);
  assertEligible(item);
  const unitsAfter = (prior?.quantity ?? 0) + quantity;
  assertCopyCap(item, unitsAfter);

  const undo: Array<() => Promise<void>> = [];
  try {
    await changeStock(supabase, ownerId, itemId, -quantity);
    undo.push(() => changeStock(supabase, ownerId, itemId, quantity));
    const [lineRes, allocRes] = await Promise.allSettled([
      writeLine(supabase, bundleId, item, unitsAfter, prior),
      setAllocation(supabase, bundleId, itemId, unitsAfter, null),
    ]);
    if (lineRes.status === "rejected" || allocRes.status === "rejected") {
      const cleanup: Array<() => Promise<void>> = [];
      if (allocRes.status === "fulfilled") {
        cleanup.push(() => setAllocation(supabase, bundleId, itemId, prior?.quantity ?? 0, null));
      }
      if (lineRes.status === "fulfilled") {
        cleanup.push(() => restoreLine(supabase, bundleId, itemId, prior));
      }
      cleanup.push(() => changeStock(supabase, ownerId, itemId, quantity));
      await runUndo(cleanup);
      undo.length = 0;
      throw wrap(lineRes.status === "rejected" ? lineRes.reason : (allocRes as PromiseRejectedResult).reason);
    }
    undo.push(() => restoreLine(supabase, bundleId, itemId, prior));
    undo.push(() => setAllocation(supabase, bundleId, itemId, prior?.quantity ?? 0, null));
  } catch (e) {
    await runUndo(undo);
    throw wrap(e);
  }

  const oldContrib = prior ? prior.value_cents * prior.quantity : 0;
  const lineValueCents = (item.value_cents ?? 0) > 0 ? item.value_cents! : (prior?.value_cents ?? 0);
  const newContrib = lineValueCents * unitsAfter;
  const nextTotal = bundle.total_value_cents - oldContrib + newContrib;

  const [, , lines] = await Promise.all([
    logMovement(
      supabase,
      ownerId,
      itemId,
      -quantity,
      "reserve",
      bundleId,
      `Added to bundle "${bundle.name}"`,
    ),
    setBundleTotal(supabase, bundleId, nextTotal),
    fetchLines(supabase, bundleId),
  ]);
  return { ...bundle, total_value_cents: nextTotal, items: lines };
}

/**
 * DELETE — remove a line entirely: its reserved units return to inventory.
 */
export async function removeContentsLine(
  supabase: SupabaseClient,
  ownerId: string,
  bundleId: string,
  lineId: string,
): Promise<BundleWithItems> {
  const [bundle, line] = await Promise.all([
    loadBundle(supabase, ownerId, bundleId),
    loadLine(supabase, bundleId, lineId),
  ]);
  assertEditable(bundle);
  const snapshot: LineSnapshot = {
    id: line.id,
    quantity: line.quantity,
    value_cents: line.value_cents,
    unit_cost_cents: line.unit_cost_cents,
  };

  const undo: Array<() => Promise<void>> = [];
  try {
    await changeStock(supabase, ownerId, line.item_id, line.quantity);
    undo.push(() => changeStock(supabase, ownerId, line.item_id, -line.quantity));
    const [lineRes, allocRes] = await Promise.allSettled([
      removeLineRow(supabase, lineId),
      setAllocation(supabase, bundleId, line.item_id, 0, "Line removed from bundle"),
    ]);
    if (lineRes.status === "rejected" || allocRes.status === "rejected") {
      const cleanup: Array<() => Promise<void>> = [];
      if (allocRes.status === "fulfilled") {
        cleanup.push(() => setAllocation(supabase, bundleId, line.item_id, line.quantity, null));
      }
      if (lineRes.status === "fulfilled") {
        cleanup.push(async () => {
          await supabase.from("bundle_items").insert({
            bundle_id: bundleId,
            item_id: line.item_id,
            quantity: snapshot.quantity,
            value_cents: snapshot.value_cents,
            unit_cost_cents: snapshot.unit_cost_cents,
          });
        });
      }
      cleanup.push(() => changeStock(supabase, ownerId, line.item_id, -line.quantity));
      await runUndo(cleanup);
      undo.length = 0;
      throw wrap(lineRes.status === "rejected" ? lineRes.reason : (allocRes as PromiseRejectedResult).reason);
    }
    undo.push(async () => {
      await supabase.from("bundle_items").insert({
        bundle_id: bundleId,
        item_id: line.item_id,
        quantity: snapshot.quantity,
        value_cents: snapshot.value_cents,
        unit_cost_cents: snapshot.unit_cost_cents,
      });
    });
    undo.push(() => setAllocation(supabase, bundleId, line.item_id, line.quantity, null));
  } catch (e) {
    await runUndo(undo);
    throw wrap(e);
  }

  const nextTotal = bundle.total_value_cents - line.value_cents * line.quantity;
  const [, , lines] = await Promise.all([
    logMovement(
      supabase,
      ownerId,
      line.item_id,
      line.quantity,
      "release",
      bundleId,
      `Removed from bundle "${bundle.name}"`,
    ),
    setBundleTotal(supabase, bundleId, nextTotal),
    fetchLines(supabase, bundleId),
  ]);
  return { ...bundle, total_value_cents: nextTotal, items: lines };
}

/**
 * PATCH — substitute the line's item (`newItemId`) and/or set its quantity
 * (`quantity`, null = keep). Substituting reserves the replacement first,
 * then releases the old line (rollback undoes the reserve if that fails).
 */
export async function patchContentsLine(
  supabase: SupabaseClient,
  ownerId: string,
  bundleId: string,
  lineId: string,
  newItemId: string | null,
  quantity: number | null,
): Promise<BundleWithItems> {
  const [bundle, line] = await Promise.all([
    loadBundle(supabase, ownerId, bundleId),
    loadLine(supabase, bundleId, lineId),
  ]);
  assertEditable(bundle);
  const newQty = quantity ?? line.quantity;
  assertQuantity(newQty);
  const targetId = newItemId ?? line.item_id;

  // ── Same item: pure quantity change ───────────────────────────────────────
  if (targetId === line.item_id) {
    const delta = newQty - line.quantity;
    if (delta === 0) return bundleWithItems(supabase, ownerId, bundleId);
    const item = line.item;
    if (delta > 0) {
      assertEligible(item);
      assertCopyCap(item, newQty); // unique(bundle_id, item_id): this is the item's only line
    }

    const priorLine: LineSnapshot = {
      id: line.id,
      quantity: line.quantity,
      value_cents: line.value_cents,
      unit_cost_cents: line.unit_cost_cents,
    };
    const undo: Array<() => Promise<void>> = [];
    try {
      if (delta > 0) {
        await changeStock(supabase, ownerId, item.id, -delta);
        undo.push(() => changeStock(supabase, ownerId, item.id, delta));
      }
      const [lineRes, allocRes] = await Promise.allSettled([
        writeLine(supabase, bundleId, item, newQty, priorLine),
        setAllocation(supabase, bundleId, item.id, newQty, null),
      ]);
      if (lineRes.status === "rejected" || allocRes.status === "rejected") {
        const cleanup: Array<() => Promise<void>> = [];
        if (allocRes.status === "fulfilled") {
          cleanup.push(() => setAllocation(supabase, bundleId, item.id, line.quantity, null));
        }
        if (lineRes.status === "fulfilled") {
          cleanup.push(() => restoreLine(supabase, bundleId, item.id, priorLine));
        }
        if (delta > 0) cleanup.push(() => changeStock(supabase, ownerId, item.id, delta));
        await runUndo(cleanup);
        undo.length = 0;
        throw wrap(lineRes.status === "rejected" ? lineRes.reason : (allocRes as PromiseRejectedResult).reason);
      }
      undo.push(() => restoreLine(supabase, bundleId, item.id, priorLine));
      undo.push(() => setAllocation(supabase, bundleId, item.id, line.quantity, null));
      if (delta < 0) {
        await changeStock(supabase, ownerId, item.id, -delta); // give |delta| back
        undo.push(() => changeStock(supabase, ownerId, item.id, delta));
      }
    } catch (e) {
      await runUndo(undo);
      throw wrap(e);
    }

    const nextValueCents = (item.value_cents ?? 0) > 0 ? item.value_cents! : line.value_cents;
    const nextTotal = bundle.total_value_cents - line.value_cents * line.quantity + nextValueCents * newQty;
    const [, , lines] = await Promise.all([
      logMovement(
        supabase,
        ownerId,
        item.id,
        -delta,
        delta > 0 ? "reserve" : "release",
        bundleId,
        `Quantity in bundle "${bundle.name}" set to ×${newQty}`,
      ),
      setBundleTotal(supabase, bundleId, nextTotal),
      fetchLines(supabase, bundleId),
    ]);
    return { ...bundle, total_value_cents: nextTotal, items: lines };
  }

  // ── Different item: substitute ────────────────────────────────────────────
  const [target, targetPrior] = await Promise.all([
    readItem(supabase, ownerId, targetId),
    lineForItem(supabase, bundleId, targetId),
  ]);
  assertEligible(target);
  const unitsAfter = (targetPrior?.quantity ?? 0) + newQty;
  assertCopyCap(target, unitsAfter);

  const undo: Array<() => Promise<void>> = [];
  try {
    // Reserve the replacement first — nothing has changed if this fails.
    await changeStock(supabase, ownerId, target.id, -newQty);
    undo.push(() => changeStock(supabase, ownerId, target.id, newQty));
    const [targetLineRes, targetAllocRes] = await Promise.allSettled([
      writeLine(supabase, bundleId, target, unitsAfter, targetPrior),
      setAllocation(supabase, bundleId, target.id, unitsAfter, null),
    ]);
    if (targetLineRes.status === "rejected" || targetAllocRes.status === "rejected") {
      const cleanup: Array<() => Promise<void>> = [];
      if (targetAllocRes.status === "fulfilled") {
        cleanup.push(() => setAllocation(supabase, bundleId, target.id, targetPrior?.quantity ?? 0, null));
      }
      if (targetLineRes.status === "fulfilled") {
        cleanup.push(() => restoreLine(supabase, bundleId, target.id, targetPrior));
      }
      cleanup.push(() => changeStock(supabase, ownerId, target.id, newQty));
      await runUndo(cleanup);
      undo.length = 0;
      throw wrap(targetLineRes.status === "rejected" ? targetLineRes.reason : (targetAllocRes as PromiseRejectedResult).reason);
    }
    undo.push(() => restoreLine(supabase, bundleId, target.id, targetPrior));
    undo.push(() => setAllocation(supabase, bundleId, target.id, targetPrior?.quantity ?? 0, null));

    // Then release the old line.
    await changeStock(supabase, ownerId, line.item_id, line.quantity);
    undo.push(() => changeStock(supabase, ownerId, line.item_id, -line.quantity));
    const [oldLineRes, oldAllocRes] = await Promise.allSettled([
      removeLineRow(supabase, line.id),
      setAllocation(supabase, bundleId, line.item_id, 0, "Substituted out of bundle"),
    ]);
    if (oldLineRes.status === "rejected" || oldAllocRes.status === "rejected") {
      const cleanup: Array<() => Promise<void>> = [];
      if (oldAllocRes.status === "fulfilled") {
        cleanup.push(() => setAllocation(supabase, bundleId, line.item_id, line.quantity, null));
      }
      if (oldLineRes.status === "fulfilled") {
        cleanup.push(async () => {
          await supabase.from("bundle_items").insert({
            bundle_id: bundleId,
            item_id: line.item_id,
            quantity: line.quantity,
            value_cents: line.value_cents,
            unit_cost_cents: line.unit_cost_cents,
          });
        });
      }
      cleanup.push(() => changeStock(supabase, ownerId, line.item_id, -line.quantity));
      await runUndo(cleanup);
      await runUndo(undo);
      undo.length = 0;
      throw wrap(oldLineRes.status === "rejected" ? oldLineRes.reason : (oldAllocRes as PromiseRejectedResult).reason);
    }
    undo.push(async () => {
      await supabase.from("bundle_items").insert({
        bundle_id: bundleId,
        item_id: line.item_id,
        quantity: line.quantity,
        value_cents: line.value_cents,
        unit_cost_cents: line.unit_cost_cents,
      });
    });
    undo.push(() => setAllocation(supabase, bundleId, line.item_id, line.quantity, null));
  } catch (e) {
    await runUndo(undo);
    throw wrap(e);
  }

  const oldLineContrib = line.value_cents * line.quantity;
  const oldTargetContrib = targetPrior ? targetPrior.value_cents * targetPrior.quantity : 0;
  const targetValueCents = (target.value_cents ?? 0) > 0 ? target.value_cents! : (targetPrior?.value_cents ?? 0);
  const newTargetContrib = targetValueCents * unitsAfter;
  const nextTotal = bundle.total_value_cents - oldLineContrib - oldTargetContrib + newTargetContrib;

  const [, , , lines] = await Promise.all([
    logMovement(
      supabase,
      ownerId,
      target.id,
      -newQty,
      "reserve",
      bundleId,
      `Substituted into bundle "${bundle.name}"`,
    ),
    logMovement(
      supabase,
      ownerId,
      line.item_id,
      line.quantity,
      "release",
      bundleId,
      `Substituted out of bundle "${bundle.name}"`,
    ),
    setBundleTotal(supabase, bundleId, nextTotal),
    fetchLines(supabase, bundleId),
  ]);
  return { ...bundle, total_value_cents: nextTotal, items: lines };
}
