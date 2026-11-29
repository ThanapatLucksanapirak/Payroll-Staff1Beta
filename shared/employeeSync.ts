// Employee sync with Square / Toast: the matching and three-way comparison.
// Pure and deterministic so it can be tested without a network or database.
//
// Three-way: every linked employee keeps `base`, the values both sides agreed on
// at the last sync. Comparing the app and the remote side against `base` tells
// us who changed what, so a change on one side is never mistaken for a change
// to undo on the other, and a change on both sides is a conflict for a person
// to settle (never last-write-wins).
import { employeeKey, normalizeName } from "./engine";

export const SYNC_PROVIDERS = ["square", "toast"] as const;
export type SyncProvider = (typeof SYNC_PROVIDERS)[number];
export const PROVIDER_LABEL: Record<SyncProvider, string> = { square: "Square", toast: "Toast" };

export const SYNC_FIELDS = ["name", "email", "phone", "active"] as const;
export type SyncField = (typeof SYNC_FIELDS)[number];
export interface SyncFields { name: string; email: string; phone: string; active: boolean }
export const FIELD_LABEL: Record<SyncField, string> = { name: "Name", email: "Email", phone: "Phone", active: "Status" };

/** What an employee remembers about one provider. */
export interface SyncLink {
  externalId: string;
  /** Square location id / Toast restaurant guid this link was made under. */
  scope: string;
  /**
   * Per field, the value both sides agreed on at the last sync. A field is only
   * here once both sides held the same value, or a person settled it. A field
   * without a base is "differs" and nothing moves for it until someone chooses.
   */
  base: Partial<SyncFields>;
  syncedAt: string;
}

export interface RemotePerson {
  externalId: string;
  fields: SyncFields;
  updatedAt: string | null;
  /** Set when this person can't be changed through the API (e.g. the Square account owner). */
  readOnly: string | null;
  /** Other names this person goes by there (e.g. Toast's legal first name next to a chosen one), for matching only. */
  otherNames?: string[];
}

export interface LocalPerson {
  id: string;
  fields: SyncFields;
  link: SyncLink | null;
  /** The provider id from a link made under another location: who this person was. */
  previous?: string;
  updatedAt: string;
}

// ── Normalising ───────────────────────────────────────────────────────────────
export const normEmail = (v: unknown) => String(v ?? "").trim().toLowerCase();
/** Digits with an optional leading +; "" for anything that isn't a plausible number. */
export function normPhone(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s) return "";
  const plus = s.startsWith("+");
  const digits = s.replace(/\D/g, "");
  if (digits.length < 4 || digits.length > 18) return "";
  return (plus ? "+" : "") + digits;
}
export function normFields(f: Partial<SyncFields>): SyncFields {
  return { name: normalizeName(f.name ?? ""), email: normEmail(f.email), phone: normPhone(f.phone), active: f.active !== false };
}

/** Square and Toast both store a first and a last name. Split at the last space. */
export function splitName(name: string): { given: string; family: string } {
  const n = normalizeName(name);
  const i = n.lastIndexOf(" ");
  return i < 0 ? { given: n, family: "" } : { given: n.slice(0, i), family: n.slice(i + 1) };
}
export const joinName = (given: unknown, family: unknown) => normalizeName(`${given ?? ""} ${family ?? ""}`);

// ── Fingerprints ──────────────────────────────────────────────────────────────
/** FNV-1a, hex. Only used to notice "this changed since you looked". */
export function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}
const fp = (parts: unknown[]) => hash(JSON.stringify(parts));

// ── Comparison ────────────────────────────────────────────────────────────────
export type FieldState =
  | "same"      // nothing to do
  | "incoming"  // changed on the provider since the last sync: import can take it
  | "outgoing"  // changed in the app since the last sync: publish can send it
  | "conflict"  // changed on both sides, differently: a person decides
  | "differs";  // first time these two are linked and they disagree: a person decides (default: keep the app's)

export interface FieldDiff { field: SyncField; state: FieldState; app: string | boolean; remote: string | boolean; base: string | boolean | null }

export function compareFields(app: SyncFields, remote: SyncFields, base: Partial<SyncFields> | null, fields: readonly SyncField[] = SYNC_FIELDS): FieldDiff[] {
  return fields.map((field) => {
    const b = base && base[field] !== undefined ? base[field]! : null;
    const d = { field, app: app[field], remote: remote[field], base: b };
    if (app[field] === remote[field]) return { ...d, state: "same" as const };
    if (b === null) return { ...d, state: "differs" as const };
    const appChanged = app[field] !== b;
    const remoteChanged = remote[field] !== b;
    if (remoteChanged && !appChanged) return { ...d, state: "incoming" as const };
    if (appChanged && !remoteChanged) return { ...d, state: "outgoing" as const };
    return { ...d, state: "conflict" as const };
  });
}

// ── The plan ──────────────────────────────────────────────────────────────────
export type PlanKind =
  | "new"        // on the provider, not in the app: import can add them
  | "match"      // looks like an app employee who isn't linked yet: link them (and settle differences)
  | "linked"     // already linked
  | "ambiguous"  // more than one possible match: a person picks
  | "gone"       // linked, but the provider no longer lists them (removed from this location)
  | "local";     // only in the app: publish can create them

export interface PlanItem {
  /** Stable id for this row: "r:<externalId>" or "l:<employeeId>". */
  key: string;
  kind: PlanKind;
  employeeId: string | null;
  externalId: string | null;
  /** How the match was made, for the screen. */
  matchedBy: "link" | "previous" | "email" | "name" | null;
  app: SyncFields | null;
  remote: SyncFields | null;
  diffs: FieldDiff[];
  /** Possible app employees for an ambiguous row. */
  candidates: string[];
  readOnly: string | null;
  /** Changes when either side of this row changes. Apply refuses a row whose fingerprint moved. */
  fingerprint: string;
}

export interface Plan { items: PlanItem[]; counts: Record<PlanKind, number> }

export function buildPlan(locals: LocalPerson[], remotes: RemotePerson[]): Plan {
  const items: PlanItem[] = [];
  const usedLocal = new Set<string>();
  const byExt = new Map<string, LocalPerson>();
  for (const l of locals) if (l.link) byExt.set(l.link.externalId, l);
  const unlinked = () => locals.filter((l) => !l.link && !usedLocal.has(l.id));
  const remoteSeen = new Set<string>();
  // A remote person that's already linked wins over a looser match for the same app employee.
  const linkedFirst = [...remotes].sort((a, b) => Number(byExt.has(b.externalId)) - Number(byExt.has(a.externalId)));

  for (const r of linkedFirst) {
    if (!r.externalId || remoteSeen.has(r.externalId)) continue;
    remoteSeen.add(r.externalId);
    const key = `r:${r.externalId}`;
    const linked = byExt.get(r.externalId);
    if (linked && !usedLocal.has(linked.id)) {
      usedLocal.add(linked.id);
      items.push(row(key, "linked", linked, r, "link", linked.link!.base));
      continue;
    }
    // Not linked yet: a unique email, then a unique name, among unlinked app employees
    // (inactive ones included). Two possible matches are never guessed between.
    let match: LocalPerson | undefined;
    let by: PlanItem["matchedBy"] = null;
    let candidates: LocalPerson[] = [];
    const prev = unlinked().filter((l) => l.previous === r.externalId);
    if (prev.length === 1) { match = prev[0]; by = "previous"; }
    if (!match && r.fields.email) {
      const hits = unlinked().filter((l) => l.fields.email && l.fields.email === r.fields.email);
      if (hits.length === 1) { match = hits[0]; by = "email"; } else if (hits.length > 1) candidates = hits;
    }
    if (!match && !candidates.length) {
      const keys = new Set([r.fields.name, ...(r.otherNames ?? [])].map(employeeKey).filter(Boolean));
      const hits = keys.size ? unlinked().filter((l) => keys.has(employeeKey(l.fields.name))) : [];
      if (hits.length === 1) {
        // Same name but a different email on both sides is two different people.
        const h = hits[0];
        if (h.fields.email && r.fields.email && h.fields.email !== r.fields.email) candidates = hits;
        else { match = h; by = "name"; }
      } else if (hits.length > 1) candidates = hits;
    }
    if (match) {
      usedLocal.add(match.id);
      items.push(row(key, "match", match, r, by, null));
    } else if (candidates.length) {
      items.push({
        key, kind: "ambiguous", employeeId: null, externalId: r.externalId, matchedBy: null, app: null, remote: r.fields, diffs: [],
        candidates: candidates.map((c) => c.id), readOnly: r.readOnly, fingerprint: fp([r.externalId, r.fields, candidates.map((c) => [c.id, c.fields, c.link])]),
      });
    } else {
      items.push({
        key, kind: "new", employeeId: null, externalId: r.externalId, matchedBy: null, app: null, remote: r.fields, diffs: [],
        candidates: [], readOnly: r.readOnly, fingerprint: fp([r.externalId, r.fields]),
      });
    }
  }
  for (const l of locals) {
    if (usedLocal.has(l.id)) continue;
    if (l.link) {
      items.push({
        key: `l:${l.id}`, kind: "gone", employeeId: l.id, externalId: l.link.externalId, matchedBy: "link", app: l.fields, remote: null, diffs: [],
        candidates: [], readOnly: null, fingerprint: fp([l.id, l.fields, l.link]),
      });
    } else {
      items.push({
        key: `l:${l.id}`, kind: "local", employeeId: l.id, externalId: null, matchedBy: null, app: l.fields, remote: null, diffs: [],
        candidates: [], readOnly: null, fingerprint: fp([l.id, l.fields]),
      });
    }
  }
  const counts = { new: 0, match: 0, linked: 0, ambiguous: 0, gone: 0, local: 0 } as Record<PlanKind, number>;
  for (const i of items) counts[i.kind]++;
  return { items, counts };

  function row(key: string, kind: PlanKind, l: LocalPerson, r: RemotePerson, by: PlanItem["matchedBy"], base: Partial<SyncFields> | null): PlanItem {
    return {
      key, kind, employeeId: l.id, externalId: r.externalId, matchedBy: by, app: l.fields, remote: r.fields,
      diffs: compareFields(l.fields, r.fields, base), candidates: [], readOnly: r.readOnly,
      // Only the synced fields and the link: a PIN change mustn't make a row "changed since you looked".
      fingerprint: fp([r.externalId, r.fields, l.id, l.fields, l.link]),
    };
  }
}

/** Rows with something for import to do. */
export function hasIncoming(i: PlanItem): boolean {
  if (i.kind === "new" || i.kind === "match" || i.kind === "ambiguous") return true;
  return i.kind === "linked" && i.diffs.some((d) => d.state === "incoming" || d.state === "conflict" || d.state === "differs");
}
/** Rows with something for publish to do. */
export function hasOutgoing(i: PlanItem): boolean {
  if (i.kind === "local") return true;
  return (i.kind === "linked" || i.kind === "match") && i.diffs.some((d) => d.state === "outgoing" || d.state === "conflict" || d.state === "differs");
}

/** A plan row as the Sync screen gets it. */
export interface PreviewItem extends PlanItem {
  /** Why this row can't be brought in as it is. */
  blocked: string | null;
  /** This name already has pay history here (an earlier employee?): confirm it's the same person. */
  history: string | null;
  /** Linked, but the provider no longer lists them at this location. */
  elsewhere: boolean;
  /** The names differ and pay so far was under the provider's name. */
  nameWarning: string | null;
}
export interface Preview {
  provider: SyncProvider; label: string; scopeName: string; items: PreviewItem[]; counts: Plan["counts"]; skipped: string[];
  /** Fields the app can send to this provider (absent: it can't send at all). */
  writable?: SyncField[];
}
