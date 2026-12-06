"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { NumberDollars } from "@/components/ui/Modal";
import { ArtworkThumb } from "@/components/ArtworkThumb";
import { centsToUsd, ITEM_KINDS, kindLabel, truncated } from "@/lib/utils";
import { clearPrebuiltDraft, readPrebuiltDraft, writePrebuiltDraft } from "@/lib/prebuilt-draft";
import {
  BUNDLE_DISCOUNT_PCT,
  BUNDLE_TOLERANCE_CENTS,
  bundlePriceCents,
  gameOf,
  isExcludedByReleaseDate,
  releaseCutoffISO,
} from "@/lib/bundle";
import type { Item, ItemKind, Location } from "@/lib/types";

interface PreviewLine {
  item: Item;
  quantity: number;
  valueCents: number;
  lineTotalCents: number;
}

interface Preview {
  targetCents: number;
  priceCents: number;
  totalCents: number;
  lines: PreviewLine[];
  suggestedName: string;
  game: string;
  skippedRecent?: number;
}

const PRESETS = [5000, 10000, 15000, 20000];

type BuildMode = "random" | "prebuilt";

const MODE_OPTIONS: { id: BuildMode; label: string; blurb: string }[] = [
  { id: "random", label: "Random", blurb: "The app picks items to hit your target price." },
  { id: "prebuilt", label: "Pre-built", blurb: "You pick every item yourself — one or more." },
];

export function BundleBuilder() {
  const router = useRouter();
  const [mode, setMode] = useState<BuildMode>("random");
  const [targetCents, setTargetCents] = useState(10000);
  const [kinds, setKinds] = useState<ItemKind[]>(["sealed", "open"]);
  const [games, setGames] = useState<string[]>([]);
  const [game, setGame] = useState("__any");
  const [dominant, setDominant] = useState(true);
  const [skipRecent, setSkipRecent] = useState(true);
  const [recentMonths, setRecentMonths] = useState("6"); // raw input; parsed on use
  const [allItems, setAllItems] = useState<Item[]>([]);
  const [anchorId, setAnchorId] = useState("");
  const [anchorMode, setAnchorMode] = useState<"anchor" | "include">("anchor");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [locations, setLocations] = useState<Location[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [createdRecently, setCreatedRecently] = useState<number>(0);
  // Pre-built mode: hand-picked lines + the price typed above (null = auto).
  const [selected, setSelected] = useState<Record<string, number>>({});
  const [invQuery, setInvQuery] = useState("");
  const [prePrice, setPrePrice] = useState<number | null>(null);
  const [prePriceEdited, setPrePriceEdited] = useState(false);
  const draftHydrated = useRef(false);
  // Load the in-progress pre-built draft (saved by Inventory "Add to bundle").
  useEffect(() => {
    const draft = readPrebuiltDraft();
    if (Object.keys(draft).length > 0) {
      setSelected(draft);
      setMode("prebuilt");
    }
    const id = window.setTimeout(() => {
      draftHydrated.current = true;
    }, 0);
    return () => window.clearTimeout(id);
  }, []);
  // Persist pre-built selection so it survives navigation (Inventory <-> Bundles).
  useEffect(() => {
    if (!draftHydrated.current) return;
    writePrebuiltDraft(selected);
  }, [selected]);

  function flash(m: string) {
    setToast(m);
    setTimeout(() => setToast(null), 2500);
  }

  function toggleKind(k: ItemKind) {
    setKinds((ks) => (ks.includes(k) ? ks.filter((x) => x !== k) : [...ks, k]));
  }

  function boxName(locationId: string | null): string {
    if (!locationId) return "Unassigned";
    return locations.find((l) => l.id === locationId)?.name ?? "Unassigned";
  }

  useEffect(() => {
    fetch("/api/locations")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (Array.isArray(data?.locations)) setLocations(data.locations);
      })
      .catch(() => {});
    fetch("/api/inventory")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!Array.isArray(data)) return;
        const items = data as Item[];
        setAllItems(items);
        const seen = new Map<string, string>();
        for (const item of items) {
          // GET /api/inventory now includes paused + out-of-stock rows; the
          // server eligibility query still requires active + quantity > 0.
          if (!item.active || item.quantity <= 0) continue;
          const label = gameOf(item.category);
          if (!label) continue;
          const key = label.toLowerCase();
          if (!seen.has(key)) seen.set(key, label);
        }
        setGames([...seen.values()]);
      })
      .catch(() => {});
  }, []);

  // "Skip recent releases": whole months back from today (0/blank = off).
  const recentMonthsNum = parseInt(recentMonths, 10) || 0;
  const releaseCutoff = useMemo(
    () => (skipRecent && recentMonthsNum > 0 ? releaseCutoffISO(recentMonthsNum) : null),
    [skipRecent, recentMonthsNum],
  );

  // ── Pre-built mode ────────────────────────────────────────────────────────
  // Selected lines (add order preserved via name sort for stable display).
  const selectedItems = useMemo(() => {
    const rows: { item: Item; qty: number }[] = [];
    for (const [id, qty] of Object.entries(selected)) {
      const item = allItems.find((it) => it.id === id);
      if (item && qty > 0) rows.push({ item, qty });
    }
    rows.sort((a, b) => a.item.name.localeCompare(b.item.name));
    return rows;
  }, [selected, allItems]);

  const contentsCents = selectedItems.reduce(
    (n, x) => n + (x.item.value_cents ?? 0) * x.qty,
    0,
  );
  const unitCount = selectedItems.reduce((n, x) => n + x.qty, 0);
  const derivedPriceCents = selectedItems.length ? bundlePriceCents(contentsCents) : 0;
  const prebuiltSuggestedName = useMemo(() => {
    const gamesSeen = new Set<string>();
    for (const x of selectedItems) {
      const g = gameOf(x.item.category);
      if (g) gamesSeen.add(g);
    }
    return [...gamesSeen].join(" + ");
  }, [selectedItems]);

  /** Max copies of one product in this pre-built bundle: stock only.
   *  Pre-built bundles are hand-picked, so the $20/5 copy-cap rule does not
   *  apply (that rule stays for random bundles). 0 = can't go in at all
   *  (paused / out of stock / unpriced). */
  function pickCap(item: Item): number {
    if (!item.active || item.quantity <= 0 || (item.value_cents ?? 0) <= 0) return 0;
    return item.quantity;
  }

  // Drop draft entries that no longer exist or can't be bundled.
  useEffect(() => {
    if (!allItems.length) return;
    setSelected((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next: Record<string, number> = {};
      for (const [id, qty] of Object.entries(prev)) {
        const item = allItems.find((it) => it.id === id);
        if (!item) {
          changed = true;
          continue;
        }
        const cap = pickCap(item);
        if (cap <= 0) {
          changed = true;
          continue;
        }
        const fixed = Math.min(cap, qty);
        if (fixed !== qty) changed = true;
        if (fixed > 0) next[id] = fixed;
      }
      if (changed) {
        writePrebuiltDraft(next);
        return next;
      }
      return prev;
    });
  }, [allItems]);

  function switchMode(next: BuildMode) {
    if (next === mode) return;
    setMode(next);
    setError(null);
    setPreview(null);
  }

  function addSelected(item: Item) {
    setSelected((s) => {
      const next = Math.min(pickCap(item), (s[item.id] ?? 0) + 1);
      if (next <= 0) return s;
      return { ...s, [item.id]: next };
    });
  }

  function setQty(id: string, qty: number) {
    const item = allItems.find((it) => it.id === id);
    if (!item) return;
    const cap = pickCap(item);
    setSelected((s) => ({ ...s, [id]: Math.max(1, Math.min(cap, qty)) }));
  }

  function removeSelected(id: string) {
    setSelected((s) => {
      const next = { ...s };
      delete next[id];
      return next;
    });
  }

  const search = invQuery.trim().toLowerCase();
  const pickerItems = allItems
    .filter((it) => it.active) // paused rows never show — "everything but paused"
    .filter(
      (it) =>
        !search ||
        it.name.toLowerCase().includes(search) ||
        (it.upc ?? "").includes(search) ||
        (it.set_code ?? "").toLowerCase().includes(search),
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 80);

  // Items the generator would accept as an anchor: in stock, valued, and
  // matching the current Include types + game choice (value desc for picking).
  const anchorItems = allItems
    .filter((it) => {
      if (!it.active || it.quantity <= 0 || (it.value_cents ?? 0) <= 0) return false;
      if (!kinds.includes(it.kind)) return false;
      if (releaseCutoff && isExcludedByReleaseDate(it, releaseCutoff)) return false;
      if (game !== "__any" && gameOf(it.category).toLowerCase() !== game.toLowerCase()) return false;
      return true;
    })
    .sort((a, b) => (b.value_cents ?? 0) - (a.value_cents ?? 0));

  const anchorValid = anchorId === "" || anchorItems.some((it) => it.id === anchorId);
  useEffect(() => {
    if (!anchorValid) setAnchorId(""); // filter change excluded the picked item
  }, [anchorValid]);

  async function generate() {
    setBusy(true);
    setError(null);
    if (!kinds.length) {
      setError("Pick at least one item type.");
      setBusy(false);
      return;
    }
    try {
      const res = await fetch("/api/bundles/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetCents,
          kinds,
          ...(anchorId
            ? { anchorItemId: anchorId, dominant: anchorMode === "anchor" }
            : { dominant }),
          ...(releaseCutoff ? { excludeReleasedWithinMonths: recentMonthsNum } : {}),
          ...(game !== "__any" ? { game } : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error ?? `Generation failed (${res.status})`);
        setPreview(null);
        return;
      }
      if (!data || !Array.isArray(data.lines)) {
        setError("Generation failed — the server returned an unexpected response.");
        setPreview(null);
        return;
      }
      setPreview(data);
      if (!nameEdited || !name.trim()) {
        setName(data.suggestedName);
        setNameEdited(false);
      }
    } catch {
      setError("Generation failed — check your connection and try again.");
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    if (!preview) return;
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/bundles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || preview.suggestedName,
          targetCents: preview.priceCents,
          targetValueCents: preview.targetCents,
          lines: preview.lines.map((l) => ({ itemId: l.item.id, quantity: l.quantity })),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error ?? `Create failed (${res.status})`);
        return;
      }
      flash(`Bundle created — stock reserved`);
      setCreatedRecently((n) => n + 1);
      setPreview(null);
      setName("");
      setNameEdited(false);
      router.refresh();
    } catch {
      setError("Create failed — check your connection and try again.");
    } finally {
      setCreating(false);
    }
  }

  /** Pre-built mode: persist the hand-picked lines exactly as shown. */
  async function createPrebuilt() {
    if (!selectedItems.length) return;
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/bundles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || prebuiltSuggestedName,
          lines: selectedItems.map((x) => ({ itemId: x.item.id, quantity: x.qty })),
          // Untouched field → the auto 10%-off price; cleared → null → the
          // bundle falls back to the derived price everywhere it's shown.
          listingPriceCents: prePriceEdited ? prePrice : derivedPriceCents,
          // Hand-picked bundle: skip the $20/5 copy-cap rule (random bundles keep it).
          prebuilt: true,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error ?? `Create failed (${res.status})`);
        return;
      }
      flash(`Bundle created — stock reserved`);
      setCreatedRecently((n) => n + 1);
      clearPrebuiltDraft();
      setSelected({});
      setPrePrice(null);
      setPrePriceEdited(false);
      setName("");
      setNameEdited(false);
      router.refresh();
    } catch {
      setError("Create failed — check your connection and try again.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="card">
        <label className="label">How to build</label>
        <div className="flex flex-col gap-2 sm:flex-row">
          {MODE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => switchMode(opt.id)}
              className={`flex-1 rounded-lg border px-3 py-2 text-left transition ${
                mode === opt.id
                  ? "border-blue-600 dark:border-blue-500 bg-blue-50 dark:bg-blue-950"
                  : "border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800"
              }`}
            >
              <span
                className={`block text-sm font-semibold ${
                  mode === opt.id ? "text-blue-700 dark:text-blue-300" : "text-slate-700 dark:text-slate-300"
                }`}
              >
                {opt.label}
              </span>
              <span className="block hint">{opt.blurb}</span>
            </button>
          ))}
        </div>

        {mode === "random" && (
          <>
            <label className="label mt-4">Bundle price</label>
            <div className="flex flex-wrap items-center gap-2">
              {PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`rounded-lg border px-3 py-1.5 text-sm font-semibold transition ${
                    targetCents === p
                      ? "border-blue-600 dark:border-blue-500 bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300"
                      : "border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                  }`}
                  onClick={() => setTargetCents(p)}
                >
                  ${p / 100}
                </button>
              ))}
              <div className="ml-auto w-28">
                <NumberDollars valueCents={targetCents} onChange={(v) => setTargetCents(v ?? 0)} />
              </div>
            </div>
            <p className="mt-1 hint">
              What the bundle sells for. Contents are filled to ~{BUNDLE_DISCOUNT_PCT}% above this
              price — that discount stays between you and the app.
            </p>
          </>
        )}

        {mode === "random" && (
          <>
            <label className="label mt-4">Bundle from</label>
            <select className="input" value={game} onChange={(e) => setGame(e.target.value)}>
              <option value="__any">Any — one game per bundle</option>
              {games.map((g) => (
                <option key={g} value={g}>
                  {g} only
                </option>
              ))}
            </select>
            <p className="mt-1 hint">
              Bundles never mix games — MTG stays with MTG, Pokemon with Pokemon. Choices come from
              your items&apos; categories.
            </p>

            <label className="label mt-4">Include</label>
            <div className="flex flex-wrap gap-2">
              {([...ITEM_KINDS] as ItemKind[]).map((k) => (
                <label key={k} className="flex items-center gap-1.5 text-sm text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={kinds.includes(k)}
                    onChange={() => toggleKind(k)}
                  />
                  {kindLabel(k)}
                </label>
              ))}
            </div>

            <label className="label mt-4">Skip recent releases</label>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-sm text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={skipRecent}
                  onChange={(e) => setSkipRecent(e.target.checked)}
                />
                Nothing released in the last
              </label>
              <div className="w-20">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={120}
                  value={recentMonths}
                  disabled={!skipRecent}
                  onChange={(e) => setRecentMonths(e.target.value)}
                />
              </div>
              <span className="text-sm text-slate-600 dark:text-slate-300">months</span>
            </div>
            <p className="mt-1 hint">
              Keeps fresh product out of mystery bundles (and out of the Build-around list below).
              Items with no release date stay included. Uncheck to bundle anything.
            </p>

            <label className="label mt-4">Build around item</label>
            <select
              className="input"
              value={anchorId}
              onChange={(e) => setAnchorId(e.target.value)}
            >
              <option value="">— No preference —</option>
              {anchorItems.map((it) => (
                <option key={it.id} value={it.id}>
                  {truncated(it.name, 55)} · {centsToUsd(it.value_cents ?? 0)} · {it.quantity} in
                  stock
                </option>
              ))}
            </select>
            <p className="mt-1 hint">
              Optional — force one specific item into the bundle. Only shows items matching your
              Include types, release window, and game choice.
            </p>

            {anchorId ? (
              <div className="mt-3 space-y-1.5">
                <label className="flex items-start gap-1.5 text-sm text-slate-600 dark:text-slate-300">
                  <input
                    type="radio"
                    name="anchorMode"
                    checked={anchorMode === "anchor"}
                    onChange={() => setAnchorMode("anchor")}
                    className="mt-0.5"
                  />
                  <span>
                    Anchor it
                    <span className="block hint">
                      The bundle starts from this item and fills only with stuff worth ≤ half its
                      value.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-1.5 text-sm text-slate-600 dark:text-slate-300">
                  <input
                    type="radio"
                    name="anchorMode"
                    checked={anchorMode === "include"}
                    onChange={() => setAnchorMode("include")}
                    className="mt-0.5"
                  />
                  <span>
                    Just include it
                    <span className="block hint">
                      Guaranteed to be in the bundle; the rest is a normal random mix.
                    </span>
                  </span>
                </label>
              </div>
            ) : (
              <label className="mt-3 flex items-start gap-1.5 text-sm text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={dominant}
                  onChange={(e) => setDominant(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  One dominant item
                  <span className="block hint">
                    Starts with your priciest eligible item and fills with smaller stuff. Uncheck
                    for a random mix.
                  </span>
                </span>
              </label>
            )}

            <div className="mt-4 flex gap-2">
              <button
                className="btn btn-primary flex-1"
                onClick={generate}
                disabled={busy || creating}
              >
                {preview && !busy ? "Regenerate" : "Generate bundle"}
              </button>
            </div>
            {error && (
              <p className="mt-2 rounded-lg bg-red-50 dark:bg-red-950 px-3 py-2 text-sm text-red-700 dark:text-red-300">{error}</p>
            )}
          </>
        )}
        {createdRecently > 0 && (
          <p className="mt-2 hint">View it on the Bundles tab after creation.</p>
        )}
      </div>

      {mode === "prebuilt" && (
        <div className="card space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-bold">Your bundle</p>
            {selectedItems.length > 0 && (
              <button
                type="button"
                className="btn btn-ghost text-xs"
                onClick={() => {
                  clearPrebuiltDraft();
                  setSelected({});
                }}
                disabled={creating}
              >
                Clear all
              </button>
            )}
          </div>

          {selectedItems.length === 0 ? (
            <p className="hint">
              No items yet — search below and add one or more.
            </p>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {selectedItems.map(({ item, qty }) => {
                const cap = pickCap(item);
                const issue = !item.active
                  ? "paused"
                  : item.quantity <= 0
                    ? "out of stock"
                    : (item.value_cents ?? 0) <= 0
                      ? "no price"
                      : qty > cap
                        ? `only ${cap} can go in`
                        : null;
                return (
                  <li key={item.id} className="flex items-center gap-3 py-2">
                    {item.image_url ? (
                      <ArtworkThumb
                        src={item.image_url}
                        alt={item.name}
                        className="h-12 w-9 shrink-0 rounded-sm border border-slate-200 dark:border-slate-800"
                      />
                    ) : (
                      <span className="flex h-12 w-9 shrink-0 items-center justify-center rounded-sm border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 text-xs text-slate-400">
                        ?
                      </span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {truncated(item.name, 55)}
                      </span>
                      <span className="block text-xs text-slate-400">
                        {kindLabel(item.kind)} · {boxName(item.location_id)} ·{" "}
                        {centsToUsd(item.value_cents ?? 0)} each
                        {item.quantity > 0 ? ` · stock ${item.quantity}` : ""}
                      </span>
                      {issue && (
                        <span className="block text-xs font-medium text-red-600 dark:text-red-400">
                          {issue} — adjust or remove before creating.
                        </span>
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        className="btn btn-secondary px-2.5 py-1.5"
                        onClick={() => setQty(item.id, qty - 1)}
                        disabled={creating || qty <= 1}
                        aria-label={`Decrease quantity of ${item.name}`}
                      >
                        −
                      </button>
                      <span className="min-w-8 text-center text-sm font-semibold">{qty}</span>
                      <button
                        type="button"
                        className="btn btn-secondary px-2.5 py-1.5"
                        onClick={() => setQty(item.id, qty + 1)}
                        disabled={creating || qty >= Math.max(1, cap)}
                        aria-label={`Increase quantity of ${item.name}`}
                      >
                        +
                      </button>
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost shrink-0 px-2 py-1.5 text-xs text-red-600 dark:text-red-400"
                      onClick={() => removeSelected(item.id)}
                      disabled={creating}
                    >
                      Remove
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <div>
            <label className="label">Add items</label>
            <input
              className="input"
              placeholder="Search inventory by name, UPC or set…"
              value={invQuery}
              onChange={(e) => setInvQuery(e.target.value)}
              disabled={creating}
            />
          </div>
          <ul className="max-h-64 divide-y divide-slate-100 dark:divide-slate-800 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800">
            {pickerItems.map((it) => {
              const cap = pickCap(it);
              const inBundle = selected[it.id] ?? 0;
              const blocked = cap <= 0;
              const atCap = !blocked && inBundle >= cap;
              return (
                <li key={it.id}>
                  <div className={`flex w-full items-center gap-3 px-3 py-2 ${blocked ? "opacity-60" : ""}`}>
                    {it.image_url ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={it.image_url}
                        alt=""
                        className="h-10 w-8 shrink-0 rounded-sm border border-slate-200 dark:border-slate-800 object-cover"
                      />
                    ) : (
                      <span className="flex h-10 w-8 shrink-0 items-center justify-center rounded-sm border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 text-xs text-slate-400">
                        ?
                      </span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {truncated(it.name, 50)}
                      </span>
                      <span className="block text-xs text-slate-400">
                        {kindLabel(it.kind)} · {boxName(it.location_id)} · stock {it.quantity} ·{" "}
                        {centsToUsd(it.value_cents ?? 0)}
                        {inBundle > 0 ? ` · ×${inBundle} in bundle` : ""}
                        {it.quantity <= 0 ? " · out of stock" : ""}
                        {(it.value_cents ?? 0) <= 0 ? " · no price" : ""}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary shrink-0 px-3 py-1.5 text-xs"
                      disabled={creating || blocked || atCap}
                      title={
                        blocked
                          ? it.quantity <= 0
                            ? "Out of stock"
                            : "No price — can't be bundled"
                          : atCap
                            ? "Already using all available stock"
                            : undefined
                      }
                      onClick={() => addSelected(it)}
                    >
                      {inBundle > 0 ? "Add another" : "Add"}
                    </button>
                  </div>
                </li>
              );
            })}
            {pickerItems.length === 0 && (
              <li className="px-3 py-3 hint">No matching items.</li>
            )}
          </ul>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-100 dark:border-slate-800 pt-3">
            <span className="text-sm font-semibold text-slate-700 dark:text-slate-300">
              {selectedItems.length} item{selectedItems.length === 1 ? "" : "s"} · {unitCount}{" "}
              unit{unitCount === 1 ? "" : "s"}
            </span>
            <span className="text-sm text-slate-500 dark:text-slate-400">
              contents{" "}
              <span className="font-semibold text-slate-700 dark:text-slate-300">{centsToUsd(contentsCents)}</span>
            </span>
            <span className="ml-auto flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">Bundle price</span>
              <span className="w-28">
                <NumberDollars
                  valueCents={prePriceEdited ? prePrice : derivedPriceCents || null}
                  onChange={(v) => {
                    setPrePrice(v);
                    setPrePriceEdited(true);
                  }}
                />
              </span>
            </span>
          </div>
          <p className="hint">
            {prePrice
              ? "Custom price — clear this field to go back to the auto price."
              : `Auto price = ${BUNDLE_DISCOUNT_PCT}% off contents, the same rule random bundles use. Type a price to set your own.`}{" "}
            Saved as the bundle&apos;s Actual Listing Price — the eBay fill can update it later.
          </p>

          <div className="space-y-2 border-t border-slate-100 dark:border-slate-800 pt-3">
            <label className="label">Bundle name (for the eBay listing)</label>
            <input
              className="input"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameEdited(true);
              }}
              placeholder={prebuiltSuggestedName || "MTG"}
            />
            <button
              className="btn btn-accent w-full"
              onClick={createPrebuilt}
              disabled={creating || selectedItems.length === 0}
            >
              {creating ? "Reserving stock…" : "Create bundle & reserve stock"}
            </button>
            {error && (
              <p className="rounded-lg bg-red-50 dark:bg-red-950 px-3 py-2 text-sm text-red-700 dark:text-red-300">{error}</p>
            )}
            <p className="hint">
              Stock for these items is immediately reserved and item quantity drops. You can cancel
              to release it, or generate the eBay listing draft next.
            </p>
          </div>
        </div>
      )}

      {mode === "random" && preview && (
        <div className="card space-y-3">
          <div>
            <p className="text-sm font-semibold">
              Preview{preview.game ? ` · ${preview.game}` : ""}
              {preview.skippedRecent ? (
                <span className="ml-2 text-xs font-normal text-slate-400">
                  · {preview.skippedRecent} recent item
                  {preview.skippedRecent === 1 ? "" : "s"} skipped
                </span>
              ) : null}
            </p>
            <p className="mt-1 flex flex-wrap items-baseline gap-2">
              <span className="text-lg font-bold text-emerald-700 dark:text-emerald-300">
                Bundle price {centsToUsd(preview.priceCents)}
              </span>
              <span className="text-xs text-slate-400">
                {BUNDLE_DISCOUNT_PCT}% off {centsToUsd(preview.totalCents)} value
              </span>
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
              <span className={badgeColor(preview.totalCents, preview.targetCents)}>
                Contents {centsToUsd(preview.totalCents)} / fill target {centsToUsd(preview.targetCents)}
              </span>
              <span className="text-xs text-slate-400">
                {preview.totalCents === preview.targetCents
                  ? "right on target"
                  : preview.totalCents > preview.targetCents
                    ? `${centsToUsd(preview.totalCents - preview.targetCents)} over target`
                    : `${centsToUsd(preview.targetCents - preview.totalCents)} under target`}{" "}
                — regenerating picks a fresh random selection
              </span>
            </p>
          </div>

          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {preview.lines.map((l, i) => (
              <li key={`${l.item.id}-${i}`} className="flex items-center gap-3 py-2">
                <span className="w-5 shrink-0 text-center text-xs font-bold text-slate-300">{i + 1}</span>
                {l.item.image_url ? (
                  <ArtworkThumb
                    src={l.item.image_url}
                    alt={l.item.name}
                    className="h-12 w-9 shrink-0 rounded-sm border border-slate-200 dark:border-slate-800"
                  />
                ) : (
                  <span className="flex h-12 w-9 shrink-0 items-center justify-center rounded-sm border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 text-xs text-slate-400">
                    ?
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{truncated(l.item.name, 55)}</span>
                  <span className="block text-xs text-slate-400">
                    {kindLabel(l.item.kind)}
                    {` · ${boxName(l.item.location_id)}`}
                    {l.item.set_code ? ` · ${l.item.set_code}` : ""}
                    {l.quantity > 1 ? ` · ×${l.quantity}` : ""}
                  </span>
                </span>
                <span className="text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                  {centsToUsd(l.lineTotalCents)}
                </span>
              </li>
            ))}
          </ul>

          <div className="space-y-2 border-t border-slate-100 dark:border-slate-800 pt-3">
            <label className="label">Bundle name (for the eBay listing)</label>
            <input
              className="input"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameEdited(true);
              }}
              placeholder={preview.suggestedName}
            />
            <button className="btn btn-accent w-full" onClick={create} disabled={creating}>
              {creating ? "Reserving stock…" : "Create bundle & reserve stock"}
            </button>
            <p className="hint">
              Stock for these items is immediately reserved and item quantity drops. You can cancel
              to release it, or generate the eBay listing draft next.
            </p>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed inset-x-4 bottom-16 z-50 rounded-lg bg-slate-900 px-4 py-2.5 text-center text-sm font-medium text-white shadow-xl sm:bottom-6">
          {toast}
        </div>
      )}
    </div>
  );
}

function badgeColor(total: number, target: number) {
  const within = Math.abs(total - target) <= BUNDLE_TOLERANCE_CENTS;
  return within
    ? "rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-semibold text-green-700"
    : "rounded-full bg-amber-100 dark:bg-amber-950 px-2.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300";
}