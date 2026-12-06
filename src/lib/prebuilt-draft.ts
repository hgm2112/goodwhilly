const KEY = "gw_prebuilt_bundle_draft";

export type PrebuiltDraft = Record<string, number>;

export function readPrebuiltDraft(): PrebuiltDraft {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: PrebuiltDraft = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof k === "string" && typeof v === "number" && Number.isInteger(v) && v > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function writePrebuiltDraft(draft: PrebuiltDraft): void {
  if (typeof window === "undefined") return;
  const clean: PrebuiltDraft = {};
  for (const [k, v] of Object.entries(draft)) {
    if (v > 0) clean[k] = v;
  }
  if (Object.keys(clean).length === 0) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, JSON.stringify(clean));
}

export function clearPrebuiltDraft(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(KEY);
}

/** Add +1 of itemId up to maxQty. Returns the new qty and whether it changed. */
export function addToPrebuiltDraft(itemId: string, maxQty: number): { qty: number; added: boolean } {
  const draft = readPrebuiltDraft();
  const current = draft[itemId] ?? 0;
  const next = Math.min(maxQty, current + 1);
  if (next === current) return { qty: current, added: false };
  draft[itemId] = next;
  writePrebuiltDraft(draft);
  return { qty: next, added: true };
}
