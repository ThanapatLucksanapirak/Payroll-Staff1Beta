// Employees → Sync: bring people in from Square (and later Toast) and keep the
// link between an app employee and the same person there.
//
// Safety rules (see shared/employeeSync.ts for the comparison):
//  - Nothing is written by a preview. Apply re-reads the provider and refuses
//    any row that changed since the preview ("changed since you looked").
//  - Sync never deletes an employee and never re-creates one (a new id would
//    lose their PIN, face data and portal sign-in).
//  - Sync never renames an app employee: pay history (rates, advances, YTD,
//    statements) follows the name.
//  - Network calls never hold the employee directory lock; the change itself is
//    one locked step from a fresh read (mutateDirectory).
import { randomUUID } from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import type { Site } from "@shared/schema";
import { employeeKey } from "@shared/engine";
import {
  type LocalPerson, type Plan, type PlanItem, type RemotePerson, type SyncField, type SyncFields, type SyncLink, type SyncProvider,
  type Preview, type PreviewItem, FIELD_LABEL, PROVIDER_LABEL, SYNC_PROVIDERS, buildPlan, joinName, normFields,
} from "@shared/employeeSync";
import * as settings from "./settings";
import { type StoredEmployee, listEmployees, mutateDirectory, nameSuggestions } from "./employees";
import { type SquareTeamMember, SquareError, getTeamMember, listTeamMembers } from "./square";
import { actorOf, audit } from "./audit";
import { db } from "./db";

// ── Providers ─────────────────────────────────────────────────────────────────
export interface ProviderStatus { provider: SyncProvider; label: string; connected: boolean; ready: boolean; message: string | null; scopeName: string }

export interface EmployeeProvider {
  id: SyncProvider;
  status(site: Site): Promise<ProviderStatus>;
  /** Where links are made: the Square location / Toast restaurant this app location is tied to. */
  scope(site: Site): string;
  /**
   * Everyone at that scope (`people`), and linked people no longer listed there but
   * still known to the provider (`elsewhere`, looked up one by one). `skipped` says
   * who couldn't be read and why.
   */
  list(site: Site, linkedIds: string[]): Promise<{ people: RemotePerson[]; elsewhere: RemotePerson[]; skipped: string[] }>;
}

const squareProvider: EmployeeProvider = {
  id: "square",
  async status(site) {
    const connected = !!(await settings.getSquareToken(site.id));
    const base = { provider: "square" as const, label: "Square", connected, scopeName: site.squareLocationName || site.squareLocationId };
    if (!connected) return { ...base, ready: false, message: "Connect Square for this location in Settings → Locations." };
    if (!site.squareLocationId) return { ...base, ready: false, message: "Pick this location's Square location in Settings → Locations." };
    return { ...base, ready: true, message: null };
  },
  scope: (site) => site.squareLocationId,
  async list(site, linkedIds) {
    const token = await settings.getSquareToken(site.id);
    if (!token) throw Object.assign(new Error("Connect Square for this location in Settings → Locations."), { status: 400 });
    const members = await listTeamMembers(token, site.squareLocationId);
    const seen = new Set(members.map((m) => m.id));
    // Linked people Square no longer lists here: look them up, so they show as
    // "no longer at this location" with their real status instead of vanishing.
    const missing = linkedIds.filter((id) => !seen.has(id));
    if (missing.length > 50) throw Object.assign(new Error(`${missing.length} linked people are no longer at this Square location. Check the Square location picked in Settings → Locations.`), { status: 400 });
    const elsewhere: RemotePerson[] = [];
    for (const id of missing) {
      const m = await getTeamMember(token, id);
      if (m) elsewhere.push(toRemote(m));
    }
    const skipped: string[] = [];
    const people: RemotePerson[] = [];
    for (const m of members) {
      const r = toRemote(m);
      if (!r.fields.name) { skipped.push(`A Square team member with no name (${m.id})`); continue; }
      if (r.fields.name.length > 80) { skipped.push(`${r.fields.name.slice(0, 40)}…: the name is longer than 80 characters`); continue; }
      people.push(r);
    }
    return { people, elsewhere, skipped };
    function toRemote(m: SquareTeamMember): RemotePerson {
      return {
        externalId: m.id,
        fields: normFields({ name: joinName(m.givenName, m.familyName), email: m.email, phone: m.phone, active: m.active }),
        updatedAt: m.updatedAt,
        readOnly: m.isOwner ? "This is the Square account owner. They can be added here, but their details can only be changed in Square." : null,
      };
    }
  },
};

export const providers: Partial<Record<SyncProvider, EmployeeProvider>> = { square: squareProvider };
export function getProvider(id: string): EmployeeProvider {
  const p = Object.hasOwn(providers, id) ? (providers as Record<string, EmployeeProvider | undefined>)[id] : undefined;
  if (!p) throw Object.assign(new Error(`${PROVIDER_LABEL[id as SyncProvider] ?? "That service"} isn't available yet.`), { status: 404 });
  return p;
}

// ── Snapshot: both sides, compared ────────────────────────────────────────────
const fieldsOf = (e: StoredEmployee): SyncFields => normFields({ name: e.name, email: e.email, phone: e.phone, active: e.active });

/** Links made under another Square location / Toast restaurant don't count here. */
const linkFor = (e: StoredEmployee, p: EmployeeProvider, scope: string): SyncLink | null => {
  const l = e.links?.[p.id];
  return l && l.scope === scope ? l : null;
};

async function snapshot(site: Site, p: EmployeeProvider): Promise<Preview> {
  const status = await p.status(site);
  if (!status.ready) throw Object.assign(new Error(status.message ?? `${status.label} isn't ready.`), { status: 400 });
  const scope = p.scope(site);
  const employees = await listEmployees(site.id);
  // A link made under another Square location / Toast restaurant isn't a link here, but
  // it still says who this person was: matched first, so they aren't added twice.
  const locals: LocalPerson[] = employees.map((e) => ({
    id: e.id, fields: fieldsOf(e), link: linkFor(e, p, scope), updatedAt: e.updatedAt,
    previous: !linkFor(e, p, scope) && e.links?.[p.id] ? e.links[p.id]!.externalId : undefined,
  }));
  const linkedIds = locals.filter((l) => l.link).map((l) => l.link!.externalId);
  const listed = await p.list(site, linkedIds);
  const elsewhere = new Set(listed.elsewhere.map((r) => r.externalId));
  const plan = buildPlan(locals, [...listed.people, ...listed.elsewhere]);
  const history = await payHistory(site.id);
  const takenNames = new Map(employees.map((e) => [employeeKey(e.name), e]));
  const items: PreviewItem[] = plan.items
    // Someone linked but no longer at this location who was never linked: not ours to bring in.
    .filter((i) => !(elsewhere.has(i.externalId ?? "") && i.kind !== "linked"))
    .map((i) => {
      let blocked: string | null = null;
      let hist: string | null = null;
      let nameWarning: string | null = null;
      if (i.kind === "new" && i.remote) {
        const taken = takenNames.get(employeeKey(i.remote.name));
        if (taken) blocked = `${taken.name} is already in the list and linked to someone else, so this person can't be added with the same name. Rename one of them first.`;
        const from = history.get(employeeKey(i.remote.name));
        if (from && !taken) hist = `${i.remote.name} already has pay history here (${from}). Only bring them in if it's the same person.`;
      }
      // Linked people's Square hours come in under the app's name. If pay so far was
      // under Square's name, say so: their saved rate and advances are under that name.
      if (i.remote && i.app && i.app.name !== i.remote.name && employeeKey(i.app.name) !== employeeKey(i.remote.name)) {
        const from = history.get(employeeKey(i.remote.name));
        if (from) nameWarning = `Pay history here is under "${i.remote.name}" (${from}). Once linked, ${PROVIDER_LABEL[p.id]} hours come in as "${i.app.name}". If "${i.remote.name}" is the name you pay under, rename ${i.app.name} to it on the Employees page first.`;
      }
      return { ...i, blocked, history: hist, nameWarning, elsewhere: elsewhere.has(i.externalId ?? "") };
    });
  const counts = { new: 0, match: 0, linked: 0, ambiguous: 0, gone: 0, local: 0 } as Plan["counts"];
  for (const i of items) counts[i.kind === "linked" && i.elsewhere ? "gone" : i.kind]++;
  return { provider: p.id, label: status.label, scopeName: status.scopeName, items, counts, skipped: listed.skipped };
}

/**
 * Names with pay history at this location, and where it is: saved rates, rate
 * history, advances, standing items, finalized timesheets and recent drafts.
 */
async function payHistory(siteId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const add = (name: unknown, from: string) => {
    const k = employeeKey(String(name ?? ""));
    if (k && !out.has(k)) out.set(k, from);
  };
  const pay = await import("./pay");
  for (const w of await settings.getWageProfile(siteId)) add(w.name, "saved rates");
  for (const r of Object.values(await pay.getRateHistory(siteId))) add(r.name, "rate history");
  for (const a of await pay.getAdvances(siteId)) add(a.employee, "advances");
  for (const r of (await pay.getPaySettings(siteId)).recurring ?? []) add((r as any).employee, "standing bonuses or deductions");
  for (const t of await pay.finalizedFor(siteId)) for (const e of t.result.employees) add(e.name, "finalized timesheets");
  for (const s of await nameSuggestions(siteId)) add(s.name, s.from.toLowerCase());
  return out;
}

// ── Apply ─────────────────────────────────────────────────────────────────────
export const applyItemSchema = z.object({
  key: z.string().min(1).max(200),
  fingerprint: z.string().min(1).max(40),
  action: z.enum(["create", "link", "update", "unlink"]),
  /** For an ambiguous row: which app employee this is. */
  employeeId: z.string().max(64).optional(),
  /** Per field: take the provider's value, or keep the app's (then publish can send it). Fields not named are left alone. */
  fields: z.partialRecord(z.enum(["name", "email", "phone", "active"]), z.enum(["take", "keep"])).default({}),
  /** Confirms a name with earlier pay history is the same person. */
  sameAsHistory: z.boolean().optional(),
});
export type ApplyItem = z.infer<typeof applyItemSchema>;
export interface ApplyResult { key: string; ok: boolean; employeeId: string | null; name: string; message: string }

/** One run per location and provider at a time. */
const running = new Set<string>();

export async function applySync(site: Site, p: EmployeeProvider, requested: ApplyItem[], actor: { userId: string | null; userName: string; ip: string }): Promise<{ results: ApplyResult[] }> {
  const runKey = `${site.id}:${p.id}`;
  if (running.has(runKey)) throw Object.assign(new Error("A sync for this location is already running. Wait for it to finish."), { status: 409 });
  running.add(runKey);
  try {
    const { maintenanceEpoch } = await import("./maintenance");
    const epoch = maintenanceEpoch();
    const fresh = await snapshot(site, p);
    const byKey = new Map(fresh.items.map((i) => [i.key, i]));
    const scope = p.scope(site);
    const label = PROVIDER_LABEL[p.id];
    const { openShift } = await import("./punches");
    const now = new Date().toISOString();

    const results = await mutateDirectory(site.id, async (employees) => {
      const out: ApplyResult[] = [];
      const seenKeys = new Set<string>();
      let list = employees;
      const fail = (key: string, name: string, message: string, employeeId: string | null = null) => out.push({ key, ok: false, employeeId, name, message });

      for (const req of requested) {
        if (seenKeys.has(req.key)) continue;
        seenKeys.add(req.key);
        const item = byKey.get(req.key);
        const name = item?.remote?.name ?? item?.app?.name ?? req.key;
        if (!item) { fail(req.key, name, `${label} no longer lists this person. Look again.`); continue; }
        if (item.fingerprint !== req.fingerprint) { fail(req.key, name, "This person changed since you looked. Review them again."); continue; }
        if (!item.externalId) { fail(req.key, name, "There's nothing to bring in for this person."); continue; }
        if (list.some((e) => e.links?.[p.id]?.externalId === item.externalId && e.links?.[p.id]?.scope === scope && e.id !== item.employeeId && e.id !== req.employeeId)) {
          fail(req.key, name, `This ${label} person is already linked to another employee.`); continue;
        }
        const remote = item.remote;
        // The app side moved after the preview was built (someone edited them just now).
        if (item.app && item.employeeId) {
          const now0 = list.find((e) => e.id === item.employeeId);
          if (now0 && JSON.stringify(fieldsOf(now0)) !== JSON.stringify(item.app)) { fail(req.key, name, "This person changed since you looked. Review them again."); continue; }
        }

        if (req.action === "create") {
          if (!remote) { fail(req.key, name, `${label} no longer lists this person.`); continue; }
          if (item.kind !== "new") { fail(req.key, name, "This person matches an employee already in the list. Link them instead."); continue; }
          if (item.blocked) { fail(req.key, name, item.blocked); continue; }
          if (item.history && !req.sameAsHistory) { fail(req.key, name, item.history); continue; }
          if (list.some((e) => employeeKey(e.name) === employeeKey(remote.name))) { fail(req.key, name, `${remote.name} is already in the list for this location.`); continue; }
          const id = `emp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
          const e: StoredEmployee = {
            id, name: remote.name, role: "", active: remote.active, pinHash: null, pinEnc: null, createdAt: now, updatedAt: now,
            ...(remote.email ? { email: remote.email } : {}), ...(remote.phone ? { phone: remote.phone } : {}),
            links: { [p.id]: link(item, remote, { ...remote }) },
          };
          list = [...list, e];
          out.push({ key: req.key, ok: true, employeeId: id, name: remote.name, message: `Added from ${label}.` });
          continue;
        }

        const targetId = item.kind === "ambiguous" ? req.employeeId : item.employeeId;
        if (item.kind === "ambiguous" && (!targetId || !item.candidates.includes(targetId))) { fail(req.key, name, "Choose which employee this is."); continue; }
        const cur = list.find((e) => e.id === targetId);
        if (!cur) { fail(req.key, name, "That employee is no longer in the list."); continue; }

        if (req.action === "unlink") {
          if (!cur.links?.[p.id]) { fail(req.key, cur.name, `${cur.name} isn't linked to ${label}.`, cur.id); continue; }
          const { [p.id]: _gone, ...rest } = cur.links;
          list = list.map((e) => (e.id === cur.id ? { ...cur, links: rest, updatedAt: now } : e));
          out.push({ key: req.key, ok: true, employeeId: cur.id, name: cur.name, message: `No longer linked to ${label}.` });
          continue;
        }
        if (!remote) { fail(req.key, cur.name, `${label} no longer lists this person. You can unlink them.`, cur.id); continue; }
        if (req.action === "link" && !["match", "ambiguous"].includes(item.kind)) { fail(req.key, cur.name, "This person is already linked.", cur.id); continue; }
        if (req.action === "link" && cur.links?.[p.id]?.scope === scope) { fail(req.key, cur.name, `${cur.name} is already linked to someone else in ${label}.`, cur.id); continue; }
        if (req.action === "update" && item.kind !== "linked") { fail(req.key, cur.name, "Link this person first.", cur.id); continue; }

        // Settle each field the person chose; base records what both sides now agree on.
        const prevBase = req.action === "update" ? { ...(cur.links?.[p.id]?.base ?? {}) } : {};
        const next: StoredEmployee = { ...cur };
        const notes: string[] = [];
        let refused: string | null = null;
        for (const [f, choice] of Object.entries(req.fields) as [SyncField, "take" | "keep"][]) {
          const diff = item.diffs.find((d) => d.field === f);
          if (!diff || diff.state === "same" || diff.state === "outgoing") continue;
          if (choice === "keep") { (prevBase as any)[f] = remote[f]; notes.push(`kept the app's ${FIELD_LABEL[f].toLowerCase()}`); continue; }
          if (f === "name") { refused = `Names aren't changed by a sync, because pay history follows the name. Rename ${cur.name} on the Employees page if you want ${remote.name}.`; break; }
          if (f === "active" && remote.active === false && cur.active) {
            const open = await openShift(site.id, cur.id);
            if (open) { refused = `${cur.name} is clocked in. Clock them out before marking them inactive.`; break; }
            const old = await oldOpenClockIn(site.id, cur.id);
            if (old) notes.push(`note: they still have a clock-in from ${old.slice(0, 10)} that was never closed, so fix it in Live → Fix punches`);
          }
          if (f === "email") next.email = remote.email;
          if (f === "phone") next.phone = remote.phone;
          if (f === "active") next.active = remote.active;
          (prevBase as any)[f] = remote[f];
          notes.push(f === "active" ? (remote.active ? `active again, as in ${label}` : `marked inactive, as in ${label}`) : `${FIELD_LABEL[f].toLowerCase()} from ${label}`);
        }
        if (refused) { fail(req.key, cur.name, refused, cur.id); continue; }
        const nowFields = fieldsOf(next);
        for (const f of ["name", "email", "phone", "active"] as SyncField[]) if (nowFields[f] === remote[f]) (prevBase as any)[f] = remote[f];
        next.links = { ...(cur.links ?? {}), [p.id]: link(item, remote, prevBase) };
        next.updatedAt = now;
        list = list.map((e) => (e.id === cur.id ? next : e));
        out.push({ key: req.key, ok: true, employeeId: cur.id, name: cur.name, message: [req.action === "link" ? `Linked to ${label} (${remote.name})` : `Updated from ${label}`, ...notes].join(", ") + "." });
      }
      return { employees: out.some((r) => r.ok) ? list : employees, result: out };
    }, { epoch });

    for (const r of results.filter((x) => x.ok).slice(0, 200)) {
      audit({ ...actor, action: "employee.sync", target: r.employeeId ? `employee:${r.employeeId}` : `site:${site.id}`, detail: `${r.name} at ${site.name}: ${r.message}` });
    }
    return { results };

    function link(item: PlanItem, _remote: SyncFields, base: Partial<SyncFields>): SyncLink {
      return { externalId: item.externalId!, scope, base, syncedAt: now };
    }
  } finally {
    running.delete(runKey);
  }
}

/** The start of a clock-in left open so long it no longer counts as clocked in (last 60 days), or null. */
async function oldOpenClockIn(siteId: string, employeeId: string): Promise<string | null> {
  const { clockState } = await import("@shared/punches");
  const now = Date.now();
  const list = await (await db()).listPunches({ siteId, employeeId, from: new Date(now - 60 * 86400_000).toISOString(), to: new Date(now + 1).toISOString() });
  const st = clockState(list, now);
  return st.stale && st.last?.type !== "out" ? st.last?.at ?? null : null;
}

/** Square team member id → app name, for this location's links (used by the timecard pull). */
export async function squareNames(site: Site): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  if (!site.squareLocationId) return m;
  for (const e of await listEmployees(site.id)) {
    const l = e.links?.square;
    if (l && l.scope === site.squareLocationId) m.set(l.externalId, e.name);
  }
  return m;
}

// ── Routes ────────────────────────────────────────────────────────────────────
type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

async function siteOr404(req: Request, res: Response) {
  const site = await settings.getSite(String(req.params.siteId));
  if (!site) { res.status(404).json({ error: "Location not found." }); return null; }
  return site;
}

function providerError(res: Response, err: any) {
  if (err instanceof SquareError) {
    const scope = err.code === "INSUFFICIENT_SCOPES" || err.code === "FORBIDDEN";
    return res.status(scope ? 400 : err.status).json({
      error: scope ? "Your Square token can't read the team. Give it the Employees (read) permission in the Square Developer Dashboard, then connect it again." : err.message,
    });
  }
  throw err;
}

export function registerEmployeeSyncRoutes(app: Express) {
  app.get("/api/sites/:siteId/employee-sync", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    res.json({ providers: await Promise.all(SYNC_PROVIDERS.filter((id) => providers[id]).map((id) => providers[id]!.status(site))) });
  }));
  app.post("/api/sites/:siteId/employee-sync/:provider/preview", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const p = getProvider(String(req.params.provider));
    try { res.setHeader("Cache-Control", "no-store"); res.json(await snapshot(site, p)); } catch (err) { providerError(res, err); }
  }));
  app.post("/api/sites/:siteId/employee-sync/:provider/apply", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const p = getProvider(String(req.params.provider));
    const { items } = z.object({ items: z.array(applyItemSchema).min(1).max(1000) }).parse(req.body);
    try { res.json(await applySync(site, p, items, actorOf(req, res))); } catch (err) { providerError(res, err); }
  }));
}
