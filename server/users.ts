// User accounts and roles.
//
// Accounts are stored as one JSON array in the app_settings key/value table
// (key "users"), so they work the same on SQLite and Supabase and travel with
// "copy data" database switches. Every change is a read-modify-write that runs
// under an in-process lock, so concurrent requests never lose an update.
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "./db";
import type { DataStore } from "./db/types";
import { loadConfig, saveConfig } from "./config";
import { MIN_PASSWORD, burnHash, hashPassword, isLegacyPlain, verifyHash } from "./passwords";

export const ROLES = ["owner", "admin", "manager", "viewer", "accountant"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = { owner: "Owner", admin: "Administrator", manager: "Manager", viewer: "Viewer", accountant: "Accountant" };

export interface UserRecord {
  id: string;
  username: string;
  displayName: string;
  passwordHash: string;
  role: Role;
  /** Locations this user may see. Empty = all locations. Only applies to managers and viewers. */
  siteIds: string[];
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  /** Bumped by "sign out everywhere" and password changes; older sessions stop working. */
  sessionVersion: number;
  /** Two-factor sign-in (server/twofactor.ts). Missing on accounts that never set it up. */
  twoFactor?: TwoFactorState | null;
  /** Where email notifications go (e.g. "payroll published" for accountants). Empty = no emails. */
  notificationEmail?: string;
  /**
   * The person at the sign-in service this account belongs to (the OpenID Connect "sub").
   * Set on accounts that a passkey sign-in created (OIDC_AUTO_CREATE); later sign-ins find
   * the account by it, so a changed email there does not make a second account.
   */
  oidcSub?: string;
}

/** Stored two-factor state. The secret never leaves the server after enrollment. */
export interface TwoFactorState {
  enabled: boolean;
  /** Base32 TOTP secret (set once enabled). */
  secret: string | null;
  /** Secret shown during enrollment, until the first code confirms it. */
  pendingSecret: string | null;
  pendingAt: string | null;
  /** Last accepted 30-second step: a code can't be used twice. */
  lastStep: number;
  /** SHA-256 hashes of unused recovery codes. */
  recovery: string[];
  enabledAt: string | null;
  /** Bumped to forget every "remembered" device. */
  deviceVersion: number;
  /** How the second step works: a code from an authenticator app, or a code emailed to notificationEmail. */
  method?: "app" | "email";
  /** The last emailed code (hashed), for sign-in or for turning email codes on. */
  emailCode?: EmailCodeState | null;
}

export interface EmailCodeState { hash: string; purpose: "login" | "setup"; sentAt: string; exp: number; tries: number }

export type PublicUser = Omit<UserRecord, "passwordHash" | "sessionVersion" | "twoFactor" | "oidcSub"> & { twoFactorEnabled: boolean };

export const USERS_KEY = "users";
/** The account created from a v1/Phase 1 single admin password. */
export const LEGACY_OWNER_ID = "u_legacy_admin";

const recordSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
  displayName: z.string().default(""),
  passwordHash: z.string().min(1),
  role: z.enum(ROLES),
  siteIds: z.array(z.string()).default([]),
  active: z.boolean().default(true),
  createdAt: z.string().default(() => new Date().toISOString()),
  lastLoginAt: z.string().nullable().default(null),
  sessionVersion: z.number().int().default(0),
  notificationEmail: z.string().max(200).default("").catch(""),
  oidcSub: z.string().min(1).max(300).optional().catch(undefined),
  twoFactor: z.object({
    enabled: z.boolean().default(false),
    secret: z.string().nullable().default(null),
    pendingSecret: z.string().nullable().default(null),
    pendingAt: z.string().nullable().default(null),
    lastStep: z.number().default(0),
    recovery: z.array(z.string()).default([]),
    enabledAt: z.string().nullable().default(null),
    deviceVersion: z.number().int().default(0),
    method: z.enum(["app", "email"]).default("app").catch("app"),
    emailCode: z.object({
      hash: z.string(), purpose: z.enum(["login", "setup"]), sentAt: z.string(), exp: z.number(), tries: z.number().int().default(0),
    }).nullable().default(null).catch(null),
  }).nullable().optional().catch(null),
});

export const usernameSchema = z.string().trim()
  .min(2, "Use at least 2 characters.").max(64)
  .regex(/^[A-Za-z0-9._@-]+$/, "Use letters, numbers, dots, dashes, underscores or @.");
export const passwordSchema = z.string().min(MIN_PASSWORD, `Use at least ${MIN_PASSWORD} characters.`).max(200);
export const displayNameSchema = z.string().trim().max(100);
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
/** An email address, or "" for none. */
export const notificationEmailSchema = z.string().trim().max(200).refine((v) => v === "" || EMAIL_RE.test(v), "Enter a valid email address, like name@example.com.");

export class UserError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const toPublic = ({ passwordHash: _p, sessionVersion: _s, oidcSub: _o, twoFactor, ...u }: UserRecord): PublicUser => ({ ...u, twoFactorEnabled: !!twoFactor?.enabled });
/**
 * For Settings → Users only: the account, plus whether it is linked to a person at the sign-in
 * service. Only yes or no leaves the server, never who.
 */
export type ManagedUser = PublicUser & { passkeyLinked: boolean };
export const toManaged = (u: UserRecord): ManagedUser => ({ ...toPublic(u), passkeyLinked: !!u.oidcSub });
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const activeOwners = (users: UserRecord[]) => users.filter((u) => u.role === "owner" && u.active);

// ── Permissions ─────────────────────────────────────────────────────────────
export const isAdmin = (u: Pick<UserRecord, "role">) => u.role === "owner" || u.role === "admin";
/** Accountants only ever read published payroll (see ACCOUNTANT_RULES in access.ts). */
export const isAccountant = (u: Pick<UserRecord, "role">) => u.role === "accountant";
export const canEdit = (u: Pick<UserRecord, "role">) => u.role !== "viewer" && u.role !== "accountant";
export function canAccessSite(u: Pick<UserRecord, "role" | "siteIds">, siteId: string | null | undefined) {
  if (isAdmin(u) || !u.siteIds.length) return true;
  return !!siteId && u.siteIds.includes(siteId);
}

// ── Storage ─────────────────────────────────────────────────────────────────
function parseUsers(raw: unknown): UserRecord[] {
  let list: unknown = raw;
  if (typeof raw === "string") { try { list = JSON.parse(raw); } catch { list = []; } }
  if (!Array.isArray(list)) return [];
  return list.map((u) => recordSchema.safeParse(u)).filter((r) => r.success).map((r) => r.data as UserRecord);
}

let chain: Promise<unknown> = Promise.resolve();
/** Run fn after every earlier user write has finished (in this process). */
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}

const CACHE_MS = 5_000;
let cache: { store: DataStore; users: UserRecord[]; at: number } | null = null;

export function invalidateUsersCache() { cache = null; }

/** The v1 / Phase 1 single admin password, if one exists. */
async function legacyPasswordHash(store: DataStore): Promise<string | null> {
  const v = await store.getSetting("password_hash");
  return v || loadConfig().passwordHashCache || process.env.APP_PASSWORD || null;
}

async function legacyOwner(hash: string): Promise<UserRecord> {
  return {
    id: LEGACY_OWNER_ID, username: "admin", displayName: "Administrator",
    passwordHash: isLegacyPlain(hash) ? await hashPassword(hash) : hash,
    role: "owner", siteIds: [], active: true, createdAt: new Date().toISOString(), lastLoginAt: null, sessionVersion: 0,
  };
}

function remember(store: DataStore, users: UserRecord[]) {
  cache = { store, users, at: Date.now() };
  if (JSON.stringify(loadConfig().usersCache ?? []) !== JSON.stringify(users)) saveConfig({ usersCache: users });
}

/** Read the accounts. Must run inside `locked`. Creates the owner from a legacy password on first use. */
async function loadUnlocked(store: DataStore): Promise<UserRecord[]> {
  const users = parseUsers(await store.getSetting(USERS_KEY));
  if (users.length) return users;
  const hash = await legacyPasswordHash(store);
  if (!hash) return users;
  const owner = await legacyOwner(hash);
  await store.setSetting(USERS_KEY, JSON.stringify([owner]));
  console.log(`[users] created owner account "admin" from the existing administrator password`);
  return [owner];
}

/** All accounts (cached for a few seconds; `fresh` re-reads the database). */
export async function listUsers(opts: { fresh?: boolean } = {}): Promise<UserRecord[]> {
  let store: DataStore;
  try {
    store = await db();
  } catch (err) {
    // Database unreachable: sign-in keeps working from the last known accounts.
    const cached = parseUsers(loadConfig().usersCache ?? []);
    if (cached.length) return cached;
    const hash = loadConfig().passwordHashCache || process.env.APP_PASSWORD;
    if (hash) return [await legacyOwner(hash)];
    throw err;
  }
  if (!opts.fresh && cache && cache.store === store && Date.now() - cache.at < CACHE_MS) return cache.users;
  return locked(async () => {
    const users = await loadUnlocked(store);
    remember(store, users);
    return users;
  });
}

export async function getUser(id: string, opts?: { fresh?: boolean }) {
  return (await listUsers(opts)).find((u) => u.id === id) ?? null;
}

/**
 * The account a sign-in with this username would try (a blank username means the
 * only owner, as in authenticate), for rate limiting. Null when there is none.
 */
export async function loginTargetId(username: string): Promise<string | null> {
  const users = await listUsers({ fresh: true }).catch(() => listUsers());
  const name = username.trim();
  if (!name) { const owners = activeOwners(users); return owners.length === 1 ? owners[0].id : null; }
  return users.find((u) => sameName(u.username, name))?.id ?? null;
}

export async function findUserByName(username: string) {
  return (await listUsers({ fresh: true })).find((u) => sameName(u.username, username)) ?? null;
}

/**
 * The one active account an email address belongs to: its notification email, or
 * a sign-in username that is that email. Used by single sign-on, which only ever
 * signs in to accounts that already exist. Two active accounts with the same
 * email match neither (nobody is guessed).
 */
export async function findActiveUserByEmail(email: string): Promise<{ user: UserRecord; reason?: undefined } | { user: null; reason: "none" | "ambiguous" }> {
  const want = email.trim().toLowerCase();
  if (!want || !want.includes("@")) return { user: null, reason: "none" };
  const users = await listUsers({ fresh: true }).catch(() => listUsers());
  const matches = users.filter((u) => u.active && ((u.notificationEmail ?? "").trim().toLowerCase() === want || u.username.trim().toLowerCase() === want));
  if (matches.length === 1) return { user: matches[0] };
  return { user: null, reason: matches.length ? "ambiguous" : "none" };
}

/** Every account (active or not) linked to this person at the sign-in service. Normally none or one. */
export async function findUsersByOidcSub(sub: string): Promise<UserRecord[]> {
  if (!sub) return [];
  const users = await listUsers({ fresh: true }).catch(() => listUsers());
  return users.filter((u) => u.oidcSub === sub);
}

/** A sign-in name from what the sign-in service calls the person. Never holds "@", so it can't pose as someone's email. */
function signInUsername(wanted: string, email: string, taken: (name: string) => boolean): string {
  const clean = (v: string) => v.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "").replace(/^[._-]+/, "").slice(0, 56);
  let base = clean(wanted) || clean(email.split("@")[0] ?? "");
  if (base.length < 2) base = "user";
  if (!taken(base)) return base;
  for (let n = 2; n < 10_000; n++) if (!taken(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${randomUUID().slice(0, 8)}`;
}

/**
 * Add the account for someone the sign-in service let in for the first time (OIDC_AUTO_CREATE).
 * The caller picks the role; it is never "owner". The password is random and never shown, so the
 * account can only be used through the sign-in service until an owner sets a password.
 * Returns null, and adds nothing, when an account (active or not) already has this person or
 * this email: someone the owner switched off is not let back in as a new account.
 */
export async function createUserFromSignIn(input: { sub: string; email: string; username: string; displayName: string; role: "viewer" | "admin" }): Promise<UserRecord | null> {
  const email = notificationEmailSchema.parse(input.email);
  const want = email.toLowerCase();
  if (!input.sub || input.sub.length > 300 || !want) return null;
  const passwordHash = await hashPassword(randomBytes(32).toString("base64url"));
  return mutate((users) => {
    if (users.some((u) => u.oidcSub === input.sub || (u.notificationEmail ?? "").trim().toLowerCase() === want || u.username.trim().toLowerCase() === want)) return null;
    const username = signInUsername(input.username, email, (name) => users.some((u) => sameName(u.username, name)));
    const user: UserRecord = {
      id: `u_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      username,
      displayName: input.displayName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) || username,
      passwordHash,
      role: input.role,
      siteIds: [],
      active: true,
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
      sessionVersion: 0,
      notificationEmail: email,
      oidcSub: input.sub,
    };
    users.push(user);
    return { ...user };
  });
}

/**
 * Remember which person at the sign-in service this account belongs to, the first time they sign
 * in by email, so later sign-ins go by that person and not by whoever holds the email then.
 * Only the link is written: the role, the sites and open sessions stay as they are.
 * "other" means the account already belongs to someone else, or this person already has another account.
 */
export async function linkUserToSignIn(id: string, sub: string): Promise<"linked" | "already" | "other" | "skipped"> {
  if (!sub || sub.length > 300) return "skipped";
  return mutate((all) => {
    const u = all.find((x) => x.id === id);
    if (!u) return "other" as const;
    if (u.oidcSub) return u.oidcSub === sub ? ("already" as const) : ("other" as const);
    if (all.some((x) => x.oidcSub === sub)) return "other" as const;
    u.oidcSub = sub;
    return "linked" as const;
  });
}

/**
 * Forget which person at the sign-in service this account belongs to, for when that person was
 * deleted and made again there (they come back as someone new). The next passkey sign-in with the
 * account's email links it again. Only the link is removed: the role, the sites, the password and
 * open sessions stay as they are. `wasLinked` is false when there was nothing to remove.
 */
export async function unlinkUserFromSignIn(actor: Actor, id: string): Promise<{ user: UserRecord; wasLinked: boolean }> {
  return mutate((all) => {
    const u = all.find((x) => x.id === id);
    if (!u) throw new UserError("That user no longer exists.", 404);
    assertCanManage(actor, u);
    const wasLinked = !!u.oidcSub;
    delete u.oidcSub;
    return { user: { ...u }, wasLinked };
  });
}

/** Record a sign-in that didn't go through authenticate (single sign-on). */
export async function markSignedIn(user: UserRecord): Promise<UserRecord> {
  const now = new Date().toISOString();
  await mutate((all) => {
    const u = all.find((x) => x.id === user.id);
    if (u) u.lastLoginAt = now;
  }).catch(() => undefined); // database down: still let them in
  return { ...user, lastLoginAt: now };
}

/** True until the first account exists (or a legacy password can be migrated). */
/** Always re-reads the database: an owner may have just been created by the CLI in another process. */
export async function setupRequired(): Promise<boolean> {
  const users = await listUsers({ fresh: true }).catch(() => listUsers());
  return users.length === 0;
}

/** What an account may reach, and whether its sign-ins are still good: when this changes, open live streams end. */
export const accessKey = (u: Pick<UserRecord, "role" | "siteIds" | "active" | "sessionVersion">) => JSON.stringify([u.role, u.siteIds, u.active, u.sessionVersion]);

const accessListeners = new Set<(userId: string) => void>();
/** Call `fn` with the id of each account whose access changed, was deleted or was signed out everywhere (in this process). */
export function onAccessChange(fn: (userId: string) => void) { accessListeners.add(fn); }

/** Change the accounts under the lock. `fn` may mutate the array it is given and returns a result. */
async function mutate<T>(fn: (users: UserRecord[]) => T | Promise<T>): Promise<T> {
  return locked(async () => {
    const store = await db();
    const old = await loadUnlocked(store);
    const users = old.map((u) => ({
      ...u, siteIds: [...u.siteIds], twoFactor: u.twoFactor ? { ...u.twoFactor, recovery: [...u.twoFactor.recovery] } : u.twoFactor,
    }));
    const result = await fn(users);
    await store.setSetting(USERS_KEY, JSON.stringify(users));
    remember(store, users);
    for (const was of old) {
      const is = users.find((u) => u.id === was.id);
      if (!is || accessKey(is) !== accessKey(was)) for (const l of accessListeners) l(was.id);
    }
    return result;
  });
}

// ── Sign-in ─────────────────────────────────────────────────────────────────
export type AuthResult = { ok: true; user: UserRecord } | { ok: false; reason: "username-required" | "invalid"; username: string };

/**
 * Check a username and password. With a blank username, a single owner can
 * sign in with the password alone (how the app worked before user accounts).
 */
export async function authenticate(username: string, password: string): Promise<AuthResult> {
  const users = await listUsers({ fresh: true }).catch(() => listUsers());
  let user: UserRecord | undefined;
  const name = username.trim();
  if (!name) {
    const owners = activeOwners(users);
    if (owners.length !== 1) { await burnHash(password); return { ok: false, reason: "username-required", username: "" }; }
    user = owners[0];
  } else {
    user = users.find((u) => sameName(u.username, name));
  }
  if (!user || !user.active) { await burnHash(password); return { ok: false, reason: "invalid", username: name }; }
  if (!(await verifyHash(password, user.passwordHash))) return { ok: false, reason: "invalid", username: user.username };
  const id = user.id;
  const now = new Date().toISOString();
  const rehash = isLegacyPlain(user.passwordHash) ? await hashPassword(password) : null;
  await mutate((all) => {
    const u = all.find((x) => x.id === id);
    if (u) { u.lastLoginAt = now; if (rehash) u.passwordHash = rehash; }
  }).catch(() => undefined); // database down: still let them in
  return { ok: true, user: { ...user, lastLoginAt: now } };
}

// ── Management ──────────────────────────────────────────────────────────────
/** Who is making a change. `null` = the server operator (setup, CLI). */
export type Actor = Pick<UserRecord, "id" | "role"> | null;

export const createUserSchema = z.object({
  username: usernameSchema,
  displayName: displayNameSchema.optional(),
  password: passwordSchema,
  role: z.enum(ROLES).default("viewer"),
  siteIds: z.array(z.string().max(100)).max(500).default([]),
  active: z.boolean().default(true),
  notificationEmail: notificationEmailSchema.optional(),
});
export type CreateUserInput = z.input<typeof createUserSchema>;

export const updateUserSchema = z.object({
  username: usernameSchema.optional(),
  displayName: displayNameSchema.optional(),
  role: z.enum(ROLES).optional(),
  siteIds: z.array(z.string().max(100)).max(500).optional(),
  active: z.boolean().optional(),
  notificationEmail: notificationEmailSchema.optional(),
});
export type UpdateUserInput = z.infer<typeof updateUserSchema>;

function assertCanManage(actor: Actor, target: Pick<UserRecord, "role" | "id">) {
  if (!actor) return;
  if (!isAdmin(actor)) throw new UserError("Only an owner or administrator can manage users.", 403);
  if (actor.role !== "owner" && target.role === "owner" && actor.id !== target.id) throw new UserError("Only an owner can change an owner's account.", 403);
}

export async function createUser(actor: Actor, raw: CreateUserInput, opts: { onlyIfNoUsers?: boolean } = {}): Promise<UserRecord> {
  const input = createUserSchema.parse(raw);
  if (actor && input.role === "owner" && actor.role !== "owner") throw new UserError("Only an owner can add another owner.", 403);
  assertCanManage(actor, { role: input.role, id: "" });
  const passwordHash = await hashPassword(input.password);
  return mutate((users) => {
    if (opts.onlyIfNoUsers && users.length) throw new UserError("This app is already set up. Sign in instead.", 409);
    if (users.some((u) => sameName(u.username, input.username))) throw new UserError(`The username "${input.username}" is already taken.`, 409);
    const user: UserRecord = {
      id: `u_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      username: input.username,
      displayName: input.displayName || input.username,
      passwordHash,
      role: input.role,
      siteIds: input.role === "owner" || input.role === "admin" ? [] : input.siteIds,
      active: input.active,
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
      sessionVersion: 0,
      notificationEmail: input.notificationEmail ?? "",
    };
    users.push(user);
    return user;
  });
}

export async function updateUser(actor: Actor, id: string, raw: UpdateUserInput, opts: { /** Runs on the account as it is right now, before anything changes; throw to refuse. */ check?: (current: UserRecord) => void } = {}): Promise<{ before: UserRecord; after: UserRecord }> {
  const patch = updateUserSchema.parse(raw);
  return mutate((users) => {
    const u = users.find((x) => x.id === id);
    if (!u) throw new UserError("That user no longer exists.", 404);
    opts.check?.(u);
    const before = { ...u, siteIds: [...u.siteIds] };
    assertCanManage(actor, u);
    if (actor && patch.role === "owner" && u.role !== "owner" && actor.role !== "owner") throw new UserError("Only an owner can make someone an owner.", 403);
    if (actor && actor.id === id && ((patch.role && patch.role !== u.role) || patch.active === false)) {
      throw new UserError("You can't change your own role or deactivate your own account.", 400);
    }
    if (patch.username && !sameName(patch.username, u.username) && users.some((x) => x.id !== id && sameName(x.username, patch.username!))) {
      throw new UserError(`The username "${patch.username}" is already taken.`, 409);
    }
    if (patch.username) u.username = patch.username;
    if (patch.displayName !== undefined) u.displayName = patch.displayName || u.username;
    if (patch.role) u.role = patch.role;
    if (patch.siteIds) u.siteIds = patch.siteIds;
    if (patch.active !== undefined) u.active = patch.active;
    if (patch.notificationEmail !== undefined && patch.notificationEmail !== (u.notificationEmail ?? "")) {
      // Their sign-in codes go to this address: only they or an owner may change it.
      if (actor && actor.id !== id && actor.role !== "owner" && u.twoFactor?.enabled && u.twoFactor.method === "email") {
        throw new UserError("This person signs in with codes sent to this email. Only they or an owner can change it.", 403);
      }
      if (!patch.notificationEmail && u.twoFactor?.enabled && u.twoFactor.method === "email") {
        throw new UserError("This person signs in with codes sent to this email, so it can't be empty. Turn off two-factor sign-in first.", 409);
      }
      u.notificationEmail = patch.notificationEmail;
    }
    if (isAdmin(u)) u.siteIds = [];
    if (before.role === "owner" && before.active && !activeOwners(users).length) {
      throw new UserError("This is the last owner. Make someone else an owner first.", 409);
    }
    if (before.active && !u.active) u.sessionVersion++; // sign a deactivated user out everywhere
    return { before, after: { ...u } };
  });
}

export async function deleteUser(actor: Actor, id: string): Promise<UserRecord> {
  return mutate((users) => {
    const i = users.findIndex((x) => x.id === id);
    if (i < 0) throw new UserError("That user no longer exists.", 404);
    const u = users[i];
    if (actor && actor.id === id) throw new UserError("You can't delete your own account.", 400);
    assertCanManage(actor, u);
    users.splice(i, 1);
    if (u.role === "owner" && u.active && !activeOwners(users).length) throw new UserError("This is the last owner and can't be deleted.", 409);
    return u;
  });
}

/** Set a password (signs the user out everywhere). Anyone may set their own; admins may set others'. */
export async function setUserPassword(actor: Actor, id: string, password: string, opts: { reactivate?: boolean } = {}): Promise<UserRecord> {
  passwordSchema.parse(password);
  const passwordHash = await hashPassword(password);
  return mutate((users) => {
    const u = users.find((x) => x.id === id);
    if (!u) throw new UserError("That user no longer exists.", 404);
    if (!actor || actor.id !== id) assertCanManage(actor, u);
    u.passwordHash = passwordHash;
    u.sessionVersion++;
    if (opts.reactivate) u.active = true;
    return { ...u };
  });
}

/** Change one account under the lock (used by two-factor sign-in). Throws 404 when it no longer exists. */
export async function mutateUser<T>(id: string, fn: (u: UserRecord) => T | Promise<T>): Promise<T> {
  return mutate(async (users) => {
    const u = users.find((x) => x.id === id);
    if (!u) throw new UserError("That user no longer exists.", 404);
    return fn(u);
  });
}

/** Sign a user out on every device. */
export async function bumpSessionVersion(id: string): Promise<UserRecord | null> {
  return mutate((users) => {
    const u = users.find((x) => x.id === id);
    if (!u) return null;
    u.sessionVersion++;
    return { ...u };
  });
}

export async function updateProfile(id: string, patch: { displayName?: string; username?: string; notificationEmail?: string }): Promise<UserRecord> {
  const displayName = patch.displayName === undefined ? undefined : displayNameSchema.parse(patch.displayName);
  const username = patch.username === undefined ? undefined : usernameSchema.parse(patch.username);
  const email = patch.notificationEmail === undefined ? undefined : notificationEmailSchema.parse(patch.notificationEmail);
  return mutate((users) => {
    const u = users.find((x) => x.id === id);
    if (!u) throw new UserError("That user no longer exists.", 404);
    if (username && !sameName(username, u.username) && users.some((x) => x.id !== id && sameName(x.username, username))) {
      throw new UserError(`The username "${username}" is already taken.`, 409);
    }
    if (username) u.username = username;
    if (displayName !== undefined) u.displayName = displayName || u.username;
    if (email !== undefined) {
      if (!email && u.twoFactor?.enabled && u.twoFactor.method === "email") {
        throw new UserError("Your sign-in codes go to this email, so it can't be empty. Turn off two-factor sign-in first.", 409);
      }
      u.notificationEmail = email;
    }
    return { ...u };
  });
}

/** Run migration of a legacy password at start-up (logs when it happens). */
export async function ensureUsers(): Promise<number> {
  return (await listUsers({ fresh: true })).length;
}
