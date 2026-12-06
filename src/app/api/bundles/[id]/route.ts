import { NextResponse } from "next/server";
import { authUser, apiError } from "@/lib/api-helper";
import { listingLinkConflict } from "@/lib/bundle";
import { normalizeName } from "@/lib/utils";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Item } from "@/lib/types";

type Params = { params: Promise<{ id: string }> };

const ALLOWED_STATUS = new Set(["draft", "allocated", "listed", "sold", "cancelled"]);

function parseReleases(raw: unknown): Map<string, string | null> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const map = new Map<string, string | null>();
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const { itemId, locationId } = entry as { itemId?: unknown; locationId?: unknown };
    if (typeof itemId !== "string" || !itemId.trim()) continue;
    map.set(
      itemId.trim(),
      typeof locationId === "string" && locationId.trim() ? locationId.trim() : null,
    );
  }
  return map.size ? map : undefined;
}

async function findOrCreateDestinationRow(
  supabase: SupabaseClient,
  ownerId: string,
  source: Item,
  destLocationId: string | null,
): Promise<Item | null> {
  let query = supabase.from("items").select("*").eq("owner_id", ownerId);
  query = source.upc ? query.eq("upc", source.upc) : query.is("upc", null);
  query = destLocationId ? query.eq("location_id", destLocationId) : query.is("location_id", null);
  const { data: rows } = await query;
  const existing = ((rows ?? []) as Item[]).find(
    (r) => normalizeName(r.name) === normalizeName(source.name),
  );
  if (existing) return existing;

  // Copy the source item into the destination location as a fresh row (qty 0; caller adds).
  const {
    id: _id,
    created_at: _ca,
    updated_at: _ua,
    quantity: _q,
    location_id: _loc,
    ...rest
  } = source as Item & Record<string, unknown>;
  void _id;
  void _ca;
  void _ua;
  void _q;
  void _loc;
  const { data: created, error } = await supabase
    .from("items")
    .insert({ ...rest, owner_id: ownerId, location_id: destLocationId, quantity: 0 })
    .select()
    .single();
  if (error || !created) {
    // Race / unique conflict: re-read the existing row.
    let retry = supabase.from("items").select("*").eq("owner_id", ownerId);
    retry = source.upc ? retry.eq("upc", source.upc) : retry.is("upc", null);
    retry = destLocationId ? retry.eq("location_id", destLocationId) : retry.is("location_id", null);
    const { data: rows2 } = await retry;
    return ((rows2 ?? []) as Item[]).find((r) => normalizeName(r.name) === normalizeName(source.name)) ?? null;
  }
  return created as Item;
}

/**
 * Release allocated stock. When `releases` maps an item to a destination
 * location different from its current location, the released quantity is moved
 * to that location's matching item row (merged if it exists, created if not)
 * instead of being added back to the original row.
 */
async function releaseAllocations(
  supabase: SupabaseClient,
  ownerId: string,
  bundleId: string,
  note: string,
  releases?: Map<string, string | null>,
) {
  const { data: allocations } = await supabase
    .from("allocations")
    .select("*")
    .eq("bundle_id", bundleId)
    .eq("status", "allocated");

  for (const allocation of allocations ?? []) {
    const { data: source } = await supabase
      .from("items")
      .select("*")
      .eq("id", allocation.item_id)
      .eq("owner_id", ownerId)
      .single();

    if (source) {
      const sourceItem = source as Item;
      const hasOverride = releases?.has(allocation.item_id) ?? false;
      const destLoc = hasOverride ? (releases!.get(allocation.item_id) ?? null) : (sourceItem.location_id ?? null);
      const sameLocation = (sourceItem.location_id ?? null) === destLoc;

      if (sameLocation) {
        await supabase
          .from("items")
          .update({ quantity: (sourceItem.quantity ?? 0) + allocation.quantity })
          .eq("id", allocation.item_id);
        await supabase.from("item_movements").insert({
          item_id: allocation.item_id,
          owner_id: ownerId,
          delta: allocation.quantity,
          reason: "release",
          ref_id: bundleId,
          note,
        });
      } else {
        const target = await findOrCreateDestinationRow(supabase, ownerId, sourceItem, destLoc);
        if (target) {
          await supabase
            .from("items")
            .update({ quantity: (target.quantity ?? 0) + allocation.quantity })
            .eq("id", target.id);
          await supabase.from("item_movements").insert({
            item_id: target.id,
            owner_id: ownerId,
            delta: allocation.quantity,
            reason: "release",
            ref_id: bundleId,
            note: `${note} (moved from original location)`,
          });
        } else {
          // Fallback: restore to original row so stock is never lost.
          await supabase
            .from("items")
            .update({ quantity: (sourceItem.quantity ?? 0) + allocation.quantity })
            .eq("id", allocation.item_id);
          await supabase.from("item_movements").insert({
            item_id: allocation.item_id,
            owner_id: ownerId,
            delta: allocation.quantity,
            reason: "release",
            ref_id: bundleId,
            note,
          });
        }
      }
    }

    await supabase
      .from("allocations")
      .update({ status: "released", released_at: new Date().toISOString(), release_note: note })
      .eq("id", allocation.id);
  }
  return (allocations ?? []).length;
}

/** GET /api/bundles/:id — full bundle with items + allocations. */
export async function GET(request: Request, { params }: Params) {
  const auth = await authUser();
  if (!auth) return apiError("Unauthorized", 401);
  const { supabase, user } = auth;
  const { id } = await params;

  const { data: bundle, error } = await supabase
    .from("bundles")
    .select("*, bundle_items(*, item:items(*)), allocations(*)")
    .eq("id", id)
    .eq("owner_id", user.id)
    .single();
  if (error) return apiError(error.message, 500, { code: "DB" });
  if (!bundle) return apiError("Bundle not found", 404);
  return NextResponse.json(bundle);
}

/** PATCH /api/bundles/:id — set status (and/or Actual Listing Price +
 * Shipping Fee via `listingPriceCents`/`shippingCents`). Cancelling releases stock. */
export async function PATCH(request: Request, { params }: Params) {
  const auth = await authUser();
  if (!auth) return apiError("Unauthorized", 401);
  const { supabase, user } = auth;
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;

  const status = String(body?.status ?? "");
  if (!ALLOWED_STATUS.has(status)) return apiError("Invalid status");
  // "sold" is only reachable by recording a sale (POST /api/sales), which
  // writes the ledger row and flips status + allocations together.
  if (status === "sold") {
    return apiError("Record a sale to mark a bundle sold", 409, { code: "SALE_REQUIRED" });
  }

  const { data: bundle, error } = await supabase
    .from("bundles")
    .select("*")
    .eq("id", id)
    .eq("owner_id", user.id)
    .single();
  if (error || !bundle) return apiError("Bundle not found", 404);

  const update: Record<string, unknown> = { status };
  if (body && "ebayListingId" in body) {
    // string links, null/"" unlinks.
    const raw = body.ebayListingId;
    update.ebay_listing_id = raw == null || raw === "" ? null : String(raw);
  }
  if (typeof update.ebay_listing_id === "string" && update.ebay_listing_id) {
    const conflict = await listingLinkConflict(supabase, user.id, update.ebay_listing_id, id);
    if (conflict) {
      return apiError(`That listing is already linked to bundle "${conflict.name}"`, 409, {
        code: "LISTING_ALREADY_LINKED",
      });
    }
  }

  // Actual Listing Price / Shipping Fee (captured when marking listed, editable after).
  const centsFields: Array<[key: string, column: string]> = [
    ["listingPriceCents", "listing_price_cents"],
    ["shippingCents", "shipping_cents"],
  ];
  for (const [wire, column] of centsFields) {
    const raw = body?.[wire];
    if (raw === undefined) continue; // field not sent
    if (raw == null) {
      update[column] = null;
      continue;
    }
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
      return apiError(`${wire} must be null or a non-negative integer (cents)`);
    }
    update[column] = raw;
  }

  let releasedCount: number | null = null;
  if (status === "cancelled" && bundle.status !== "cancelled" && bundle.status !== "sold") {
    const releases = parseReleases(body?.releases);
    releasedCount = await releaseAllocations(supabase, user.id, id, "Bundle cancelled", releases);
  }

  const { data: updated, error: updateError } = await supabase
    .from("bundles")
    .update(update)
    .eq("id", id)
    .eq("owner_id", user.id)
    .select()
    .single();
  if (updateError) return apiError(updateError.message, 500, { code: "DB" });
  return NextResponse.json({ ...updated, _released: releasedCount });
}

/** DELETE /api/bundles/:id — release stock and remove the bundle (unless sold). */
export async function DELETE(request: Request, { params }: Params) {
  const auth = await authUser();
  if (!auth) return apiError("Unauthorized", 401);
  const { supabase, user } = auth;
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;

  const { data: bundle } = await supabase
    .from("bundles")
    .select("status")
    .eq("id", id)
    .eq("owner_id", user.id)
    .single();
  if (!bundle) return apiError("Bundle not found", 404);
  if (bundle.status === "sold") {
    return apiError("A sold bundle cannot be deleted. Add a sale adjustment instead.", 409);
  }

  const releases = parseReleases(body?.releases);
  await releaseAllocations(supabase, user.id, id, "Bundle deleted", releases);
  const { error } = await supabase.from("bundles").delete().eq("id", id).eq("owner_id", user.id);
  if (error) return apiError(error.message, 500, { code: "DB" });
  return NextResponse.json({ ok: true });
}