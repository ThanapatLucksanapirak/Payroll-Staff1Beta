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
  type Preview, type PreviewItem, FIELD_LABEL, PROVIDER_LABEL, SYNC_PROVIDERS, buildPlan, joinName, normFields, splitName,
} from "@shared/employeeSync";
import * as settings from "./settings";
import { type StoredEmployee, listEmployees, mutateDirectory, nameSuggestions } from "./employees";
import { type SquareTeamMember, type TeamMemberChanges, SquareError, createTeamMember, getTeamMember, listTeamMembers, updateTeamMember } from "./square";
import { maintenanceActive } from "./maintenance";
import { type ToastEmployee, ToastError, createToastEmployee, getToastCreds, getToastEmployee, listToastEmployees, renameToastEmployee, setToastEmployeeActive, toastNameProblem, toastPhone } from "./toast";
import { actorOf, audit } from "./audit";
import { db } from "./db";

// ── Providers ─────────────────────────────────────────────────────────────────
export interface ProviderStatus { provider: SyncProvider; label: string; connected: boolean; ready: boolean; message: string | null; scopeName: string }

export interface EmployeeProvider {
  id: SyncProvider;
  status(site: Site): Promise<ProviderStatus>;
  /** Where links are made: the Square location / Toast restaurant this app location is tied to. */
  scope(site: Site): Promise<string>;
  /**
   * Everyone at that scope (`people`), and linked people no longer listed there but
   * still known to the provider (`elsewhere`, looked up one by one). `skipped` says
   * who couldn't be read and why.
   */
  list(site: Site, linkedIds: string[]): Promise<{ people: RemotePerson[]; elsewhere: RemotePerson[]; skipped: string[] }>;
  /** Sending changes back. Absent when the provider can only be read. */
  write?: EmployeeWriter;
}

export interface EmployeeWriter {
  /** One person as the provider has them now, or null if it has no such person. */
  get(site: Site, externalId: string): Promise<{ person: RemotePerson; sharedElsewhere: boolean; firstName?: string } | null>;
  /** People anywhere in the account (every location, every status). */
  everyone(site: Site): Promise<RemotePerson[]>;
  create(site: Site, fields: SyncFields, key: string): Promise<RemotePerson>;
  /** `firstName`: the provider's current first name, to keep its first/last split when the name changes. */
  update(site: Site, externalId: string, changes: Partial<SyncFields>, firstName?: string): Promise<RemotePerson>;
  /** Why the provider can't take this phone number, or null. */
  phoneProblem?(phone: string): string | null;
  /** Fields an update can change (others: "change it in <provider>"). */
  writable: SyncField[];
  /** Creates carry an idempotency key, so a lost answer can be retried safely with it. */
  idempotentCreate: boolean;
  /** True when the provider definitely refused (nothing was written); false when the outcome is unknown. */
  refused(err: unknown): boolean;
  /** A problem with the connection itself (token, permission): stop the whole run. */
  fatal(err: unknown): string | null;
}

function squareRemote(m: SquareTeamMember): RemotePerson {
  return {
    externalId: m.id,
    fields: normFields({ name: joinName(m.givenName, m.familyName), email: m.email, phone: m.phone, active: m.active }),
    updatedAt: m.updatedAt,
    readOnly: m.isOwner ? "This is the Square account owner. They can be added here, but their details can only be changed in Square." : null,
  };
}
async function squareToken(site: Site) {
  const token = await settings.getSquareToken(site.id);
  if (!token) throw Object.assign(new Error("Connect Square for this location in Settings → Locations."), { status: 400 });
  return token;
}
const squareWriter: EmployeeWriter = {
  async get(site, id) {
    const m = await getTeamMember(await squareToken(site), id);
    if (!m) return null;
    const locs = m.locations;
    return { person: squareRemote(m), sharedElsewhere: locs === "all" || locs.some((l) => l !== site.squareLocationId), firstName: m.givenName };
  },
  async everyone(site) {
    return (await listTeamMembers(await squareToken(site), null)).map(squareRemote);
  },
  async create(site, f, key) {
    const { given, family } = splitName(f.name);
    return squareRemote(await createTeamMember(await squareToken(site), { givenName: given, familyName: family, email: f.email || undefined, phone: f.phone || undefined }, site.squareLocationId, key));
  },
  async update(site, id, c, firstName) {
    const changes: TeamMemberChanges = {};
    if (c.name !== undefined) {
      // Keep Square's first/last boundary when the first name is unchanged ("Mary" + "Ann Smyth").
      const first = (firstName ?? "").trim().replace(/\s+/g, " ");
      const { given, family } = first && c.name.startsWith(`${first} `) && c.name.length > first.length + 1
        ? { given: first, family: c.name.slice(first.length + 1) }
        : splitName(c.name);
      changes.givenName = given; changes.familyName = family;
    }
    if (c.email !== undefined) changes.email = c.email;
    if (c.phone !== undefined) changes.phone = c.phone;
    if (c.active !== undefined) changes.active = c.active;
    return squareRemote(await updateTeamMember(await squareToken(site), id, changes));
  },
  writable: ["name", "email", "phone", "active"],
  idempotentCreate: true,
  // Square wants E.164 (+ and the country code).
  phoneProblem: (phone) => (phone && !phone.startsWith("+") ? `Square needs the phone with its country code, like +1 555 010 2000. Change the phone here first.` : null),
  refused: (err) => err instanceof SquareError && typeof err.httpStatus === "number" && err.httpStatus < 500,
  fatal(err) {
    if (!(err instanceof SquareError)) return null;
    if (err.code === "UNAUTHORIZED") return err.message;
    // Only a permission problem with the token stops the run; another 403 is about that one person.
    if (err.code === "INSUFFICIENT_SCOPES") {
      return "Your Square token can't change team members. Make a token with the Employees (write) permission in the Square Developer Dashboard and connect it again in Settings → Locations.";
    }
    return null;
  },
};

const squareProvider: EmployeeProvider = {
  id: "square",
  async status(site) {
    const connected = !!(await settings.getSquareToken(site.id));
    const base = { provider: "square" as const, label: "Square", connected, scopeName: site.squareLocationName || site.squareLocationId };
    if (!connected) return { ...base, ready: false, message: "Connect Square for this location in Settings → Locations." };
    if (!site.squareLocationId) return { ...base, ready: false, message: "Pick this location's Square location in Settings → Locations." };
    return { ...base, ready: true, message: null };
  },
  scope: async (site) => site.squareLocationId,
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
  },
  write: squareWriter,
};
const toRemote = squareRemote;

// ── Toast ─────────────────────────────────────────────────────────────────────
async function toastCreds(site: Site) {
  const c = await getToastCreds(site.id);
  if (!c) throw Object.assign(new Error("Connect Toast for this location in Settings → Locations."), { status: 400 });
  return c;
}
/** Shown by the name they go by (Toast's chosen name), and matched by the legal one too. */
function toastRemote(e: ToastEmployee): RemotePerson {
  const shown = joinName(e.chosenName || e.firstName, e.lastName);
  const legal = joinName(e.firstName, e.lastName);
  return {
    externalId: e.guid,
    fields: normFields({ name: shown, email: e.email, phone: e.phone, active: !e.deleted }),
    updatedAt: e.modifiedDate,
    readOnly: null,
    ...(legal && legal !== shown ? { otherNames: [legal] } : {}),
  };
}
/** Thrown when part of an update went through: `partial` is the person as the provider now has them. */
export class PartlySent extends Error { constructor(message: string, public partial: RemotePerson, public cause: unknown) { super(message); } }
const toastWriter: EmployeeWriter = {
  async get(site, guid) {
    const e = await getToastEmployee(site.id, await toastCreds(site), guid);
    return e ? { person: toastRemote(e), sharedElsewhere: false, firstName: e.chosenName || e.firstName } : null;
  },
  async everyone(site) {
    return (await listToastEmployees(site.id, await toastCreds(site))).map(toastRemote);
  },
  async create(site, f) {
    const bad = toastNameProblem(f.name);
    if (bad) throw Object.assign(new ToastError(bad), { httpStatus: 400 });
    const { given, family } = splitName(f.name);
    return toastRemote(await createToastEmployee(site.id, await toastCreds(site), { firstName: given, lastName: family, email: f.email, phone: f.phone }));
  },
  async update(site, guid, c, firstName) {
    const creds = await toastCreds(site);
    if (c.name !== undefined) { const bad = toastNameProblem(c.name); if (bad) throw Object.assign(new ToastError(bad), { httpStatus: 400 }); }
    let e: ToastEmployee | null = null;
    // Status first: it's the step Toast may refuse (an open time entry), and then nothing was changed.
    if (c.active !== undefined) e = await setToastEmployeeActive(site.id, creds, guid, c.active);
    if (c.name !== undefined) {
      const now = e ?? await getToastEmployee(site.id, creds, guid);
      if (!now) throw new ToastError("Toast no longer has this employee.");
      const first = (firstName ?? "").trim().replace(/\s+/g, " ");
      const { given, family } = first && c.name.startsWith(`${first} `) && c.name.length > first.length + 1
        ? { given: first, family: c.name.slice(first.length + 1) }
        : splitName(c.name);
      try { e = await renameToastEmployee(site.id, creds, guid, { first: given, lastName: family }, now); } catch (err: any) {
        if (c.active === undefined) throw err;
        throw new PartlySent(`the name wasn't: ${err?.message ?? err}`, toastRemote(now), err);
      }
    }
    if (!e) { e = await getToastEmployee(site.id, creds, guid); if (!e) throw new ToastError("Toast no longer has this employee."); }
    return toastRemote(e);
  },
  phoneProblem: (phone) => (!phone || toastPhone(phone) ? null : "Toast needs the phone number with a +1, +44 or +353 country code. Fix it here first."),
  // Toast's API changes names and archives; email and phone are changed in Toast.
  writable: ["name", "active"],
  idempotentCreate: false,
  refused: (err) => err instanceof ToastError && typeof err.httpStatus === "number" && err.httpStatus < 500,
  fatal(err) {
    if (!(err instanceof ToastError)) return null;
    if (err.code === "UNAUTHORIZED") return err.message;
    if (err.code === "FORBIDDEN") return "Toast refused access. Either your Toast API access can only read (sending changes needs a Toast integration with employee write access, labor.employees:write), or this restaurant isn't allowed for these credentials. Ask Toast about it, or make the change in Toast.";
    return null;
  },
};

const toastProvider: EmployeeProvider = {
  id: "toast",
  async status(site) {
    const c = await getToastCreds(site.id);
    const base = { provider: "toast" as const, label: "Toast", connected: !!c, scopeName: c ? `restaurant ${c.restaurantGuid.slice(0, 8)}` : "" };
    if (!c) return { ...base, ready: false, message: "Connect Toast for this location in Settings → Locations." };
    return { ...base, ready: true, message: null };
  },
  scope: async (site) => (await getToastCreds(site.id))?.restaurantGuid.toLowerCase() ?? "",
  async list(site, linkedIds) {
    const creds = await toastCreds(site);
    const all = await listToastEmployees(site.id, creds);
    const seen = new Set(all.map((e) => e.guid));
    const elsewhere: RemotePerson[] = [];
    const missing = linkedIds.filter((x) => !seen.has(x));
    if (missing.length > 50) throw Object.assign(new Error(`${missing.length} linked people are no longer at this Toast restaurant. Check the restaurant GUID in Settings → Locations.`), { status: 502 });
    for (const id of missing) {
      const e = await getToastEmployee(site.id, creds, id);
      if (e) elsewhere.push(toastRemote(e));
    }
    const skipped: string[] = [];
    // Unconfirmed in Toast's docs: whether archived people are listed. If none show up, say so,
    // because the check before adding someone can't see a person it isn't shown.
    if (all.length && !all.some((e) => e.deleted)) skipped.push("Toast didn't list anyone archived. Before adding someone to Toast, check they aren't archived there, so they aren't added twice.");
    skipped.push("Making someone inactive here archives them in Toast. If they also work at another restaurant in your Toast group, check there afterwards.");
    const people: RemotePerson[] = [];
    for (const e of all) {
      const r = toastRemote(e);
      if (!r.fields.name) { skipped.push(`A Toast employee with no name (${e.guid})`); continue; }
      if (r.fields.name.length > 80) { skipped.push(`${r.fields.name.slice(0, 40)}…: the name is longer than 80 characters`); continue; }
      people.push(r);
    }
    return { people, elsewhere, skipped };
  },
  write: toastWriter,
};

export const providers: Partial<Record<SyncProvider, EmployeeProvider>> = { square: squareProvider, toast: toastProvider };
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
  const scope = (await p.scope(site));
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
  return { provider: p.id, label: status.label, scopeName: status.scopeName, items, counts, skipped: listed.skipped, ...(p.write ? { writable: p.write.writable } : {}) };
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
    const scope = (await p.scope(site));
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
        if (next.pendingCreate?.[p.id]) { const pc = { ...next.pendingCreate }; delete pc[p.id]; next.pendingCreate = pc; }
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

// ── Publish (app → provider) ──────────────────────────────────────────────────
export const publishItemSchema = z.object({
  key: z.string().min(1).max(200),
  fingerprint: z.string().min(1).max(40),
  action: z.enum(["create", "update"]),
  /** For update: the fields to send (each must be a change made in the app, or one the person chose to send). */
  fields: z.array(z.enum(["name", "email", "phone", "active"])).max(4).default([]),
  /** Fields the person chose to empty in the provider (the app has none). */
  clear: z.array(z.enum(["email", "phone"])).max(2).default([]),
});
export type PublishItem = z.infer<typeof publishItemSchema>;
type PendingCreate = NonNullable<NonNullable<StoredEmployee["pendingCreate"]>[SyncProvider]>;
const SYNC_FIELD_LIST: SyncField[] = ["name", "email", "phone", "active"];
const show = (v: string | boolean) => (typeof v === "boolean" ? (v ? "active" : "inactive") : v || "none");

/** A create whose answer was lost is retried with the same key within this time (Square keeps keys at least this long). */
const PENDING_REUSE_MS = 12 * 3600_000;
/** Without an idempotency key (Toast), a lost create is never sent again this soon: the list may not show them yet. */
const PENDING_HOLD_MS = 10 * 60_000;

export async function publishSync(site: Site, p: EmployeeProvider, requested: PublishItem[], actor: { userId: string | null; userName: string; ip: string }): Promise<{ results: ApplyResult[]; stopped: string | null }> {
  const w = p.write;
  const label = PROVIDER_LABEL[p.id];
  if (!w) throw Object.assign(new Error(`Changes can't be sent to ${label} yet.`), { status: 400 });
  const runKey = `${site.id}:${p.id}`;
  if (running.has(runKey)) throw Object.assign(new Error("A sync for this location is already running. Wait for it to finish."), { status: 409 });
  running.add(runKey);
  const results: ApplyResult[] = [];
  let stopped: string | null = null;
  try {
    const fresh = await snapshot(site, p);
    const byKey = new Map(fresh.items.map((i) => [i.key, i]));
    const scope = (await p.scope(site));
    let everyone: RemotePerson[] | null = null;
    const seen = new Set<string>();

    for (const req of requested) {
      if (seen.has(req.key)) continue;
      seen.add(req.key);
      const item = byKey.get(req.key);
      const name = item?.app?.name ?? item?.remote?.name ?? req.key;
      const fail = (message: string) => results.push({ key: req.key, ok: false, employeeId: item?.employeeId ?? null, name, message });
      if (stopped) { fail(`Not sent: ${stopped}`); continue; }
      const busy = maintenanceActive();
      if (busy) { stopped = "a restore or database change started, so the rest wasn't sent."; fail(`Not sent: ${stopped}`); continue; }
      if (!item || !item.employeeId) { fail("This person is no longer in the list. Look again."); continue; }
      if (item.fingerprint !== req.fingerprint) { fail("This person changed since you looked. Review them again."); continue; }
      const cur = (await listEmployees(site.id)).find((e) => e.id === item.employeeId);
      if (!cur) { fail("This person is no longer in the list."); continue; }
      if (JSON.stringify(fieldsOf(cur)) !== JSON.stringify(item.app)) { fail("This person changed since you looked. Review them again."); continue; }
      const app = item.app!;

      try {
        if (req.action === "create") {
          if (item.kind !== "local") { fail(`${name} is already linked or matched in ${label}. Use Sync to link them.`); continue; }
          if (!app.active) { fail(`${name} is inactive here. Only active employees are added to ${label}.`); continue; }
          if (!splitName(app.name).family) { fail(`${label} needs a first and last name. Add a last name to ${name} first.`); continue; }
          const phoneProblem = w.phoneProblem?.(app.phone);
          if (phoneProblem) { fail(phoneProblem); continue; }
          // Linked before under another location? Then they already exist there.
          const old = cur.links?.[p.id];
          if (old) {
            const there = await w.get(site, old.externalId);
            if (there) { fail(`${name} is already in ${label} as ${there.person.fields.name}. Add them to this location in ${label}, then use Sync to link them.`); continue; }
          }
          // Anyone with this email or name anywhere in the account (also under the details
          // of an earlier send whose answer was lost)? Then this is a link, not a new person.
          const pend = cur.pendingCreate?.[p.id];
          everyone ??= await w.everyone(site);
          const looks = [app, ...(pend?.fields ? [pend.fields] : [])];
          const twin = everyone.find((r) => looks.some((f) => (f.email && r.fields.email === f.email)
            || [r.fields.name, ...(r.otherNames ?? [])].some((n) => employeeKey(n) === employeeKey(f.name))));
          if (twin) {
            fail(pend
              ? `It looks like ${name} was added to ${label} earlier, as ${twin.fields.name}. Use Sync to link them instead of adding them again.`
              : `${label} already has ${twin.fields.name}${twin.fields.active ? "" : " (inactive)"}${app.email && twin.fields.email === app.email ? " with the same email" : ""}. If that's ${name}, add them to this location in ${label}, then use Sync to link them.`);
            continue;
          }
          if (!w.idempotentCreate && pend && Date.now() - Date.parse(pend.at) < PENDING_HOLD_MS) {
            fail(`${label} didn't answer when ${name} was sent a few minutes ago, and may still add them. Wait a few minutes, then use Sync to check before sending again.`);
            continue;
          }
          // Same details as a recent send whose answer was lost: same key, so it can't add them twice.
          const reuse = w.idempotentCreate && !!pend && Date.now() - Date.parse(pend.at) < PENDING_REUSE_MS && JSON.stringify(pend.fields ?? null) === JSON.stringify(app);
          const key = reuse ? pend!.key : randomUUID();
          if (!reuse && !(await setPending(cur.id, { key, at: new Date().toISOString(), fields: app }))) { fail("This person is no longer in the list."); continue; }
          let created: RemotePerson;
          try { created = await w.create(site, app, key); } catch (err: any) {
            if (w.refused(err)) await setPending(cur.id, null);
            const fat = w.fatal(err);
            if (fat) { stopped = fat; fail(fat); continue; }
            fail(w.refused(err)
              ? `${label} didn't add ${name}: ${err?.message ?? err}`
              : w.idempotentCreate
                ? `${label} didn't answer, so it isn't known whether ${name} was added. Send again to finish: they won't be added twice.`
                : `${label} didn't answer, so it isn't known whether ${name} was added. In a few minutes, use Sync to check and link them before sending again.`);
            continue;
          }
          const saved = await saveLink(cur.id, created, SYNC_FIELD_LIST, true);
          if (saved) { fail(`Added to ${label}${saved}`); continue; }
          const kept = SYNC_FIELD_LIST.filter((f) => created.fields[f] !== app[f]);
          if (kept.length) { fail(`Added to ${label}, but ${label} has a different ${kept.map((f) => FIELD_LABEL[f].toLowerCase()).join(" and ")}. Use Sync to review it.`); continue; }
          results.push({ key: req.key, ok: true, employeeId: cur.id, name, message: `Added to ${label}.` });
          continue;
        }

        // update
        if (item.kind !== "linked" || item.elsewhere) { fail(item.elsewhere ? `${name} is no longer at this ${label} location.` : `Link ${name} first.`); continue; }
        if (item.readOnly) { fail(item.readOnly); continue; }
        const fields = [...new Set(req.fields)];
        if (!fields.length) { fail("Choose what to send."); continue; }
        const diffs = new Map(item.diffs.map((d) => [d.field, d]));
        const bad = fields.find((f) => !["outgoing", "conflict", "differs"].includes(diffs.get(f)?.state ?? ""));
        if (bad) { fail(`The ${FIELD_LABEL[bad].toLowerCase()} has nothing to send.`); continue; }
        const unwritable = fields.find((f) => !w.writable.includes(f));
        if (unwritable) { fail(`${label} doesn't let apps change the ${FIELD_LABEL[unwritable].toLowerCase()}. Change it in ${label}.`); continue; }
        // Emptying a value in the provider only when the person asked for exactly that.
        const blank = fields.find((f) => f !== "active" && app[f] === "" && item.remote![f] !== "" && !(req.clear as string[]).includes(f));
        if (blank) { fail(`The ${FIELD_LABEL[blank].toLowerCase()} is empty here. Tick "Clear in ${label}" to remove it there, or use Sync to take ${label}'s.`); continue; }
        if (fields.includes("name") && !splitName(app.name).family) { fail(`${label} needs a first and last name. Add a last name to ${name} first.`); continue; }
        if (fields.includes("phone") && app.phone) { const pp = w.phoneProblem?.(app.phone); if (pp) { fail(pp); continue; } }
        const now = await w.get(site, item.externalId!);
        if (!now) { fail(`${label} no longer has this person.`); continue; }
        // Each field must still be what was on screen, so nothing changed in the provider meanwhile is overwritten.
        const moved = fields.find((f) => now.person.fields[f] !== item.remote![f]);
        if (moved) { fail(`The ${FIELD_LABEL[moved].toLowerCase()} was changed in ${label} since you looked. Use Sync to review it.`); continue; }
        if (fields.includes("active") && now.sharedElsewhere) { fail(`${name} also works at other ${label} locations, so their status can only be changed in ${label}.`); continue; }
        const changes: Partial<SyncFields> = {};
        for (const f of fields) (changes as any)[f] = app[f];
        let updated: RemotePerson;
        try { updated = await w.update(site, item.externalId!, changes, now.firstName); } catch (err: any) {
          if (err instanceof PartlySent) {
            // Part went through: keep what the provider took, and say plainly what didn't.
            const took = fields.filter((f) => err.partial.fields[f] === app[f]);
            await saveLink(cur.id, err.partial, took, false);
            fail(`${label} took the ${took.map((f) => FIELD_LABEL[f].toLowerCase()).join(", ") || "nothing"}; ${err.message}`);
            continue;
          }
          const fat = w.fatal(err);
          if (fat) { stopped = fat; fail(fat); continue; }
          fail(w.refused(err) ? `${label} didn't accept the change: ${err?.message ?? err}` : `${label} didn't answer. Use Sync to check what it has, then send again.`);
          continue;
        }
        // Only fields the provider really took count as agreed.
        const took = fields.filter((f) => updated.fields[f] === app[f]);
        const kept = fields.filter((f) => !took.includes(f));
        const saved = await saveLink(cur.id, updated, took, false);
        if (saved) { fail(`Sent to ${label}${saved}`); continue; }
        if (kept.length) {
          fail(`${label} kept its own ${kept.map((f) => `${FIELD_LABEL[f].toLowerCase()} (${show(updated.fields[f])})`).join(" and ")}${took.length ? `; it took the ${took.map((f) => FIELD_LABEL[f].toLowerCase()).join(", ")}` : ""}. Change it in ${label} if it should match.`);
          continue;
        }
        results.push({ key: req.key, ok: true, employeeId: cur.id, name, message: `Sent ${fields.map((f) => FIELD_LABEL[f].toLowerCase()).join(", ")} to ${label}.` });
      } catch (err: any) {
        const fat = w.fatal(err);
        if (fat) { stopped = fat; fail(fat); continue; }
        fail(err?.message ?? String(err));
      }
    }
    for (const r of results.filter((x) => x.ok).slice(0, 200)) {
      audit({ ...actor, action: "employee.publish", target: r.employeeId ? `employee:${r.employeeId}` : `site:${site.id}`, detail: `${r.name} at ${site.name}: ${r.message}` });
    }
    return { results, stopped };

    /** Record (or clear) a create about to be sent. False when the employee is gone. */
    async function setPending(id: string, v: PendingCreate | null): Promise<boolean> {
      return mutateDirectory(site.id, (list) => {
        const e = list.find((x) => x.id === id);
        if (!e) return { employees: list, result: false };
        const pc = { ...(e.pendingCreate ?? {}) };
        if (v) pc[p.id] = v; else delete pc[p.id];
        const next = list.map((x) => (x.id === id ? { ...x, pendingCreate: pc } : x));
        return { employees: next, result: true };
      });
    }
    /**
     * Save the link with what the provider now holds as agreed: fields both sides
     * hold the same, and `took` (sent and accepted). Returns "" or why it couldn't.
     */
    async function saveLink(id: string, remote: RemotePerson, took: SyncField[], created: boolean): Promise<string> {
      return mutateDirectory(site.id, (list) => {
        const e = list.find((x) => x.id === id);
        if (!e) return { employees: list, result: ", but they had been removed here meanwhile. Use Sync to bring them back or leave them." };
        const prev = e.links?.[p.id];
        if (!created && (!prev || prev.externalId !== remote.externalId)) return { employees: list, result: ", but the link here changed meanwhile. Use Sync to check." };
        const mine = fieldsOf(e);
        const base: Partial<SyncFields> = created ? {} : { ...prev!.base };
        for (const f of SYNC_FIELD_LIST) {
          if (mine[f] === remote.fields[f]) (base as any)[f] = remote.fields[f];
          else if (took.includes(f)) (base as any)[f] = remote.fields[f]; // the app changed again meanwhile: that's the next outgoing change
        }
        const pc = { ...(e.pendingCreate ?? {}) };
        delete pc[p.id];
        const next: StoredEmployee = { ...e, links: { ...(e.links ?? {}), [p.id]: { externalId: remote.externalId, scope, base, syncedAt: new Date().toISOString() } }, pendingCreate: pc, updatedAt: new Date().toISOString() };
        return { employees: list.map((x) => (x.id === id ? next : x)), result: "" };
      });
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

/**
 * Toast hours come in by file under the names Toast uses. For each person linked to
 * Toast here, the names Toast has for them (chosen and legal) → the name used here.
 * Names that would point at two different people are left out, never guessed.
 */
export async function toastNames(site: Site): Promise<{ names: Record<string, string>; unsure: Record<string, string[]> }> {
  const scope = await toastProvider.scope(site);
  if (!scope) return { names: {}, unsure: {} };
  const linked = new Map<string, string>();
  const everyone = await listEmployees(site.id);
  // A Toast name that is someone else's name here stays as it is (two people, never guessed).
  const names = new Set(everyone.map((e) => employeeKey(e.name)));
  for (const e of everyone) {
    const l = e.links?.toast;
    if (l && l.scope === scope) linked.set(l.externalId, e.name);
  }
  if (!linked.size) return { names: {}, unsure: {} };
  const out = new Map<string, string>();
  // Names in a Toast file that could be more than one person: the importer flags them.
  const unsure = new Map<string, Set<string>>();
  const flag = (k: string, who: string[]) => unsure.set(k, new Set([...(unsure.get(k) ?? []), ...who]));
  const byKey = new Map(everyone.map((e) => [employeeKey(e.name), e.name]));
  // Every Toast person's names (linked or not, archived too, chosen and legal): a name
  // two Toast people answer to is never moved onto one of them.
  const toastPeople = await toastWriter.everyone(site);
  const owners = new Map<string, Set<string>>();
  const who = (r: RemotePerson) => linked.get(r.externalId) ?? `${r.fields.name} (in Toast, not linked)`;
  for (const r of toastPeople) {
    for (const n of [r.fields.name, ...(r.otherNames ?? [])]) {
      const k = employeeKey(n);
      if (k) owners.set(k, new Set([...(owners.get(k) ?? []), r.externalId]));
    }
  }
  const byExt = new Map(toastPeople.map((r) => [r.externalId, r]));
  for (const r of toastPeople) {
    const app = linked.get(r.externalId);
    if (!app) continue;
    for (const n of [r.fields.name, ...(r.otherNames ?? [])]) {
      const k = employeeKey(n);
      if (!k) continue;
      const others = [...(owners.get(k) ?? [])].filter((x) => x !== r.externalId);
      if (others.length) { flag(k, [app, ...others.map((x) => who(byExt.get(x)!))]); continue; }
      if (names.has(k)) { if (byKey.get(k) !== app) flag(k, [byKey.get(k)!, app]); continue; }
      out.set(k, app);
    }
  }
  return { names: Object.fromEntries(out), unsure: Object.fromEntries([...unsure].map(([k, v]) => [k, [...v]])) };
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
  app.get("/api/sites/:siteId/employee-sync/toast/names", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    try { res.setHeader("Cache-Control", "no-store"); res.json(await toastNames(site)); } catch (err) { providerError(res, err); }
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
  app.post("/api/sites/:siteId/employee-sync/:provider/publish", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const p = getProvider(String(req.params.provider));
    const { items } = z.object({ items: z.array(publishItemSchema).min(1).max(500) }).parse(req.body);
    try { res.json(await publishSync(site, p, items, actorOf(req, res))); } catch (err) { providerError(res, err); }
  }));
}
