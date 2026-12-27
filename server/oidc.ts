// Single sign-on (OpenID Connect): an extra way to sign in on the admin sign-in
// page, next to username and password. Nothing else changes: passwords,
// two-factor sign-in, the kiosk and the employee portal work as before.
//
// Off unless OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are all set.
//
//   1. GET /api/auth/oidc/start sends the browser to the sign-in service with a
//      one-time state, nonce and PKCE challenge. The state is also put in a
//      short-lived cookie, so the answer only works in the browser that asked.
//   2. The service sends the browser back to GET /api/auth/oidc/callback with a
//      code. We swap it for an ID token (server to service, with the client
//      secret; the secret never reaches the browser) and check the token's
//      signature, issuer, audience, expiry and nonce.
//   3. The verified email must belong to exactly one active account here (its
//      notification email, or a username that is an email). That account then
//      gets the same payroll_session cookie as a password sign-in, or is asked
//      for its two-factor code first. Anyone else is told "Ask the owner to
//      add you."
//   4. Only with OIDC_AUTO_CREATE=true: someone the sign-in service let in who
//      has no account here gets one on that first sign-in, with the lowest role
//      (Viewer). Members of the sign-in service's owners group (OIDC_ADMIN_GROUP,
//      default "owners") get Administrator. The account remembers the person
//      (the token's "sub"), so later sign-ins find it even if their email
//      changes. A sign-in never changes the role of an account that exists.
//   5. An account made by hand is linked the same way the first time its person
//      signs in by email. Once an account is linked, only that person gets in:
//      another identity that holds the same email is refused.
//
// Uses only Node's fetch and crypto. The client secret, codes and tokens are
// never logged.
import { createHash, createPublicKey, randomBytes, verify as verifySignature, type JsonWebKey } from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import { SSO_MESSAGES, type SsoOutcome } from "@shared/sso";
import { actorOf, audit } from "./audit";
import { loginThrottle, recordLogin, setSessionCookie } from "./auth";
import { fetchWithTimeout } from "./http";
import { safeEqual } from "./passwords";
import * as settings from "./settings";
import { loginStep } from "./twofactor";
import { type UserRecord, ROLE_LABELS, createUserFromSignIn, findActiveUserByEmail, findUsersByOidcSub, linkUserToSignIn, markSignedIn } from "./users";

export { SSO_MESSAGES };

export const OIDC_START_PATH = "/api/auth/oidc/start";
export const OIDC_CALLBACK_PATH = "/api/auth/oidc/callback";
export const OIDC_PENDING_PATH = "/api/auth/oidc/pending";
/** Paths (under /api) that work without a session. */
export const OIDC_PUBLIC = ["/auth/oidc/start", "/auth/oidc/callback", "/auth/oidc/pending"];

const STATE_COOKIE = "payroll_oidc";
const LINKED_ELSEWHERE = "account is linked to another sign-in";
const STEP_COOKIE = "payroll_oidc_step";
const COOKIE_PATH = "/api/auth/oidc";
const STATE_MS = 10 * 60_000;
const CACHE_MS = 60 * 60_000;
const FETCH_MS = 8_000;
const MAX_PENDING = 5_000;
const CLOCK_SKEW_S = 120;

// ── Settings (environment) ───────────────────────────────────────────────────
interface OidcConfig { issuer: string; clientId: string; clientSecret: string }

const isLoopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";
/** https only; plain http is accepted for this machine alone (tests, a local sign-in service). */
function safeUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password) return null;
    return u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u.hostname)) ? u : null;
  } catch { return null; }
}

let warned = "";
function oidcConfig(): OidcConfig | null {
  const issuer = (process.env.OIDC_ISSUER ?? "").trim().replace(/\/+$/, "");
  const clientId = (process.env.OIDC_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.OIDC_CLIENT_SECRET ?? "").trim();
  if (!issuer || !clientId || !clientSecret) return null;
  if (!safeUrl(issuer)) {
    if (warned !== issuer) { warned = issuer; console.error("[sso] OIDC_ISSUER must be an https:// address. Single sign-on stays off."); }
    return null;
  }
  return { issuer, clientId, clientSecret };
}

/**
 * Where "Sign in with my phone" goes, or null for no button: the owner's dashboard, which is at "dashboard." on the
 * same domain as a sign-in service at "id.". DASHBOARD_URL sets it when it's somewhere else.
 */
export function phoneSignInUrl(): string | null {
  const issuer = oidcConfig()?.issuer;
  if (!issuer) return null;
  const set = safeUrl((process.env.DASHBOARD_URL ?? "").trim());
  const host = new URL(issuer).hostname;
  const origin = set?.origin ?? (host.startsWith("id.") ? `https://dashboard.${host.slice(3)}` : null);
  return origin && `${origin}/phone-sign-in?back=payroll`;
}

/** True when the sign-in service only signs people in with a passkey, so Payroll's own code is not asked again. */
export const oidcTrustedMfa = () => (process.env.OIDC_TRUSTED_MFA ?? "").trim().toLowerCase() === "true";

/**
 * True when a first passkey sign-in adds the account (OIDC_AUTO_CREATE=true). Off unless set.
 * Who reaches this app at all is decided at the sign-in service (which groups may use this client).
 */
export const oidcAutoCreate = () => (process.env.OIDC_AUTO_CREATE ?? "").trim().toLowerCase() === "true";
/** The sign-in service group whose members are added as Administrator. Everyone else is added as Viewer. */
const adminGroup = () => (process.env.OIDC_ADMIN_GROUP ?? "").trim() || "owners";
/** The names in a "groups" claim; anything else is no groups. */
const groupNames = (raw: unknown): string[] => (Array.isArray(raw) ? raw.filter((g): g is string => typeof g === "string") : []);
const text = (raw: unknown, max: number) => (typeof raw === "string" ? raw.trim().slice(0, max) : "");

/** True when the "Sign in with passkey" button should show. */
export const oidcEnabled = () => oidcConfig() !== null;

/**
 * False when the owner has switched username + password sign-in off (PAYROLL_PASSWORD_LOGIN=off)
 * AND single sign-on is set up: the passkey is then the only way into the admin app.
 * Without single sign-on the switch does nothing, so a half-finished setup can't lock everyone out.
 * There is no way around it over the network. To get back in without the sign-in service, root
 * removes the line from the environment file and restarts the service.
 * The time clock and the employee page have their own sign-in and are not touched by this.
 */
export const PASSWORD_LOGIN_OFF = "Password sign-in is turned off. Use \"Sign in with passkey\" with your Shijiri sign-in.";
export const passwordLoginEnabled = () =>
  !(["off", "false", "0", "no"].includes((process.env.PAYROLL_PASSWORD_LOGIN ?? "").trim().toLowerCase()) && oidcEnabled());

/** Where the sign-in service sends people back. It must match the address registered there exactly. */
function redirectUri(req: Request): string {
  const fixed = (process.env.OIDC_REDIRECT_URI ?? "").trim();
  if (fixed) return fixed;
  const appHost = (process.env.APP_HOST ?? "").split(",")[0].trim();
  if (appHost) return `https://${appHost}${OIDC_CALLBACK_PATH}`;
  return `${req.protocol}://${req.get("host") ?? "localhost"}${OIDC_CALLBACK_PATH}`;
}

// ── The sign-in service's own description and keys (cached) ──────────────────
interface Discovery { authorization_endpoint: string; token_endpoint: string; jwks_uri: string; userinfo_endpoint?: string }
type Jwk = JsonWebKey & { kid?: string; use?: string; alg?: string };

class Unavailable extends Error {}

async function getJson(url: string, init: RequestInit = {}): Promise<any> {
  let res: globalThis.Response;
  try { res = await fetchWithTimeout(url, { ...init, redirect: "error" }, FETCH_MS); } catch { throw new Unavailable("no answer"); }
  if (!res.ok) throw new Unavailable(`answered ${res.status}`);
  try { return await res.json(); } catch { throw new Unavailable("did not answer with JSON"); }
}

let discovery: { issuer: string; at: number; doc: Discovery } | null = null;
let jwks: { uri: string; at: number; keys: Jwk[] } | null = null;

/** Tests only: forget what was learned about the sign-in service. */
export function resetOidcForTests() { discovery = null; jwks = null; pending.clear(); warned = ""; }

async function discover(cfg: OidcConfig): Promise<Discovery> {
  if (discovery && discovery.issuer === cfg.issuer && Date.now() - discovery.at < CACHE_MS) return discovery.doc;
  const raw = await getJson(`${cfg.issuer}/.well-known/openid-configuration`);
  const issuer = String(raw?.issuer ?? "").replace(/\/+$/, "");
  const auth = safeUrl(raw?.authorization_endpoint), token = safeUrl(raw?.token_endpoint), keys = safeUrl(raw?.jwks_uri), info = safeUrl(raw?.userinfo_endpoint);
  if (issuer !== cfg.issuer || !auth || !token || !keys) throw new Unavailable("its description is incomplete or for another address");
  const doc: Discovery = { authorization_endpoint: auth.toString(), token_endpoint: token.toString(), jwks_uri: keys.toString(), userinfo_endpoint: info?.toString() };
  discovery = { issuer: cfg.issuer, at: Date.now(), doc };
  return doc;
}

async function signingKeys(uri: string, opts: { refresh?: boolean } = {}): Promise<Jwk[]> {
  const fresh = jwks && jwks.uri === uri ? Date.now() - jwks.at : Infinity;
  // A key we don't know may be a new one: look again, but not more than once a minute.
  if (jwks && jwks.uri === uri && fresh < CACHE_MS && !(opts.refresh && fresh > 60_000)) return jwks.keys;
  const raw = await getJson(uri);
  const keys = Array.isArray(raw?.keys) ? (raw.keys as Jwk[]).filter((k) => k && typeof k === "object" && (k.use === undefined || k.use === "sig")) : [];
  jwks = { uri, at: Date.now(), keys };
  return keys;
}

// ── ID token ─────────────────────────────────────────────────────────────────
// Public-key signatures only: a token "signed" with a shared secret or with no
// signature at all is refused.
const ALGS: Record<string, { kty: string; hash: string | null; ec?: boolean; crv?: string }> = {
  RS256: { kty: "RSA", hash: "sha256" }, RS384: { kty: "RSA", hash: "sha384" }, RS512: { kty: "RSA", hash: "sha512" },
  ES256: { kty: "EC", hash: "sha256", ec: true, crv: "P-256" }, ES384: { kty: "EC", hash: "sha384", ec: true, crv: "P-384" }, ES512: { kty: "EC", hash: "sha512", ec: true, crv: "P-521" },
  EdDSA: { kty: "OKP", hash: null },
};

class BadToken extends Error {}

function decodePart(part: string): any {
  try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")); } catch { throw new BadToken("unreadable"); }
}

export interface IdClaims { sub: string; email?: unknown; email_verified?: unknown; [k: string]: unknown }

/** Check an ID token against the service's keys and what we asked for. Throws BadToken. */
export function verifyIdToken(token: unknown, keys: Jwk[], want: { issuer: string; clientId: string; nonce: string }, now = Date.now()): IdClaims {
  if (typeof token !== "string" || token.length > 16_000) throw new BadToken("missing");
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[2]) throw new BadToken("not a signed token");
  const header = decodePart(parts[0]);
  const alg = ALGS[String(header?.alg)];
  if (!alg) throw new BadToken("signature type not accepted");
  const candidates = keys.filter((k) => k.kty === alg.kty && (!alg.crv || k.crv === alg.crv) && (k.alg === undefined || k.alg === header.alg));
  const jwk = typeof header.kid === "string" ? candidates.find((k) => k.kid === header.kid) : candidates.length === 1 ? candidates[0] : undefined;
  if (!jwk) throw new BadToken("unknown key");
  let ok = false;
  try {
    const key = createPublicKey({ key: jwk, format: "jwk" });
    ok = verifySignature(alg.hash, Buffer.from(`${parts[0]}.${parts[1]}`), alg.ec ? { key, dsaEncoding: "ieee-p1363" } : key, Buffer.from(parts[2], "base64url"));
  } catch { ok = false; }
  if (!ok) throw new BadToken("bad signature");

  const c = decodePart(parts[1]);
  const sec = Math.floor(now / 1000);
  if (typeof c?.iss !== "string" || c.iss.replace(/\/+$/, "") !== want.issuer) throw new BadToken("wrong issuer");
  const aud: unknown[] = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(want.clientId)) throw new BadToken("for another app");
  if (aud.length > 1 && c.azp !== want.clientId) throw new BadToken("for another app");
  if (c.azp !== undefined && c.azp !== want.clientId) throw new BadToken("for another app");
  if (typeof c.exp !== "number" || c.exp + CLOCK_SKEW_S < sec) throw new BadToken("expired");
  if (typeof c.iat === "number" && c.iat - CLOCK_SKEW_S > sec) throw new BadToken("from the future");
  if (typeof c.nbf === "number" && c.nbf - CLOCK_SKEW_S > sec) throw new BadToken("not valid yet");
  if (typeof c.nonce !== "string" || !safeEqual(c.nonce, want.nonce)) throw new BadToken("wrong nonce");
  if (typeof c.sub !== "string" || !c.sub) throw new BadToken("no subject");
  return c as IdClaims;
}

// ── Sign-ins in progress ─────────────────────────────────────────────────────
interface Pending { verifier: string; nonce: string; redirectUri: string; exp: number }
const pending = new Map<string, Pending>();

function remember(state: string, p: Pending) {
  const now = Date.now();
  if (pending.size >= MAX_PENDING) for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
  // Still full: drop the oldest (a Map keeps insertion order).
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string);
  pending.set(state, p);
}
setInterval(() => { const now = Date.now(); for (const [k, v] of pending) if (v.exp < now) pending.delete(k); }, 5 * 60_000).unref();

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}
const cookieOpts = (req: Request) => ({ httpOnly: true, sameSite: "lax" as const, secure: req.secure, path: COOKIE_PATH });

/** Back to the sign-in page with the outcome (the page shows the matching line and tidies the address). */
function back(res: Response, outcome: SsoOutcome | "ok") {
  res.setHeader("Cache-Control", "no-store");
  res.redirect(303, outcome === "ok" ? "/" : `/?sso=${outcome}`);
}

async function sessionDays() {
  try { return (await settings.getPrefs()).sessionDays; } catch { return 30; }
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };
const notFound = (res: Response) => res.status(404).json({ error: "Not found." });

export function registerOidcRoutes(app: Express) {
  app.get(OIDC_START_PATH, h(async (req, res) => {
    const cfg = oidcConfig();
    if (!cfg) return notFound(res);
    let doc: Discovery;
    try { doc = await discover(cfg); } catch (err) {
      console.error(`[sso] the sign-in service is unavailable: ${(err as Error).message}`);
      return back(res, "unavailable");
    }
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const uri = redirectUri(req);
    remember(state, { verifier, nonce, redirectUri: uri, exp: Date.now() + STATE_MS });
    res.cookie(STATE_COOKIE, state, { ...cookieOpts(req), maxAge: STATE_MS });
    res.clearCookie(STEP_COOKIE, cookieOpts(req));
    const url = new URL(doc.authorization_endpoint);
    for (const [k, v] of Object.entries({
      response_type: "code", client_id: cfg.clientId, redirect_uri: uri,
      // The groups are only asked for when they are used: to pick the role of a new account.
      scope: oidcAutoCreate() ? "openid email profile groups" : "openid email profile",
      state, nonce, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    })) url.searchParams.set(k, v);
    res.setHeader("Cache-Control", "no-store");
    res.redirect(302, url.toString());
  }));

  app.get(OIDC_CALLBACK_PATH, h(async (req, res) => {
    const cfg = oidcConfig();
    if (!cfg) return notFound(res);
    const ip = req.ip ?? "unknown";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const cookieState = readCookie(req, STATE_COOKIE) ?? "";
    res.clearCookie(STATE_COOKIE, cookieOpts(req));
    // The answer must come back in the browser that asked, for a sign-in we started, once.
    const p = state && cookieState && safeEqual(state, cookieState) ? pending.get(state) : undefined;
    if (p) pending.delete(state);
    if (!p || p.exp < Date.now()) return back(res, "failed");
    if (typeof req.query.error === "string") return back(res, req.query.error === "access_denied" ? "cancelled" : "failed");
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!code || code.length > 4000) return back(res, "failed");
    if (loginThrottle(ip, res)) return back(res, "busy");

    let claims: IdClaims;
    let accessToken = "";
    let doc: Discovery;
    try {
      doc = await discover(cfg);
      let tokenRes: globalThis.Response;
      try {
        tokenRes = await fetchWithTimeout(doc.token_endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
            Authorization: `Basic ${Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString("base64")}`,
          },
          body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: p.redirectUri, code_verifier: p.verifier }).toString(),
        }, FETCH_MS);
      } catch { throw new Unavailable("no answer"); }
      const tokens: any = await tokenRes.json().catch(() => ({}));
      if (tokenRes.status >= 500) throw new Unavailable(`answered ${tokenRes.status}`);
      if (!tokenRes.ok) {
        // "invalid_client" means the secret in the environment file is wrong: say so in the log (never the secret).
        console.error(`[sso] the sign-in service refused the code: ${String(tokens?.error ?? tokenRes.status).slice(0, 60)}`);
        return back(res, "failed");
      }
      accessToken = typeof tokens?.access_token === "string" ? tokens.access_token : "";
      const want = { issuer: cfg.issuer, clientId: cfg.clientId, nonce: p.nonce };
      try {
        claims = verifyIdToken(tokens?.id_token, await signingKeys(doc.jwks_uri), want);
      } catch (err) {
        if (!(err instanceof BadToken) || err.message !== "unknown key") throw err;
        claims = verifyIdToken(tokens?.id_token, await signingKeys(doc.jwks_uri, { refresh: true }), want);
      }
    } catch (err) {
      if (err instanceof Unavailable) {
        console.error(`[sso] the sign-in service is unavailable: ${err.message}`);
        return back(res, "unavailable");
      }
      if (!(err instanceof BadToken)) throw err;
      console.error(`[sso] sign-in refused: the answer from the sign-in service was not valid (${err.message})`);
      recordLogin(ip, false);
      audit({ userId: null, userName: "", ip, action: "auth.login-failed", detail: `single sign-on: invalid answer (${err.message})` });
      return back(res, "failed");
    }

    // Email and whether the service has verified it; some services only say so at the userinfo address.
    let email = typeof claims.email === "string" ? claims.email.trim() : "";
    let verified = claims.email_verified === true;
    let groups: unknown = claims.groups;
    let profile: Record<string, unknown> = claims;
    const needEmail = !email || claims.email_verified === undefined;
    const needGroups = oidcAutoCreate() && !Array.isArray(groups);
    if ((needEmail || needGroups) && accessToken && doc.userinfo_endpoint) {
      try {
        const info = await getJson(doc.userinfo_endpoint, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
        if (info?.sub === claims.sub) {
          if (!email && typeof info.email === "string") email = info.email.trim();
          if (needEmail && typeof info.email === "string" && info.email.trim().toLowerCase() === email.toLowerCase()) verified = info.email_verified === true;
          if (needGroups) groups = info.groups;
          if (claims.preferred_username === undefined && claims.name === undefined) profile = info;
        }
      } catch { /* keep what the token said */ }
    }

    const refuse = (outcome: "unknown" | "unverified", why: string) => {
      recordLogin(ip, false);
      audit({ userId: null, userName: email, ip, action: "auth.login-failed", detail: `single sign-on: ${why}` });
      return back(res, outcome);
    };
    if (!email) return refuse("unknown", "the sign-in service gave no email");
    if (!verified) return refuse("unverified", "email not verified by the sign-in service");
    // The account this person was given on an earlier sign-in comes first; otherwise the email decides.
    let account: UserRecord | null = null;
    const linked = await findUsersByOidcSub(claims.sub);
    if (linked.length > 1) return refuse("unknown", "more than one account is linked to this person");
    if (linked.length === 1) {
      if (!linked[0].active) return refuse("unknown", "the account linked to this person is switched off");
      account = linked[0];
    } else {
      const found = await findActiveUserByEmail(email);
      if (found.user) {
        // An account that already belongs to someone at the sign-in service is theirs alone: holding its email is not enough.
        if (found.user.oidcSub && found.user.oidcSub !== claims.sub) return refuse("unknown", LINKED_ELSEWHERE);
        account = found.user;
      }
      else if (found.reason === "ambiguous") return refuse("unknown", "more than one account has this email");
      else if (!oidcAutoCreate()) return refuse("unknown", "no active account with this email");
      else {
        const role = groupNames(groups).includes(adminGroup()) ? "admin" : "viewer";
        const created = await createUserFromSignIn({ sub: claims.sub, email, username: text(profile.preferred_username, 200), displayName: text(profile.name, 200), role }).catch((err) => {
          console.error(`[sso] could not add the account for a first sign-in: ${(err as Error).message}`);
          return null;
        });
        // An account that is switched off already has this email (or the email is not one we can keep): nobody is added.
        if (!created) return refuse("unknown", "no active account with this email, and one could not be added (an account that is switched off has it?)");
        audit({
          userId: null, userName: "Passkey sign-in", ip, action: "user.create", target: `user:${created.id}`,
          detail: `${created.username}: ${ROLE_LABELS[created.role]}, added on first passkey sign-in (${email})${role === "admin" ? `, in the "${adminGroup()}" group` : ""}`,
        });
        account = created;
      }
    }

    const user = await markSignedIn(account);
    // Two-factor sign-in still applies (a code, or setting it up when it is required),
    // unless the owner says the sign-in service already is the second factor
    // (OIDC_TRUSTED_MFA=true: a passkey-only service; the passkey is device + face/fingerprint).
    const step = oidcTrustedMfa() ? null : await loginStep(req, user, true, "sso");
    if (step) {
      res.cookie(STEP_COOKIE, Buffer.from(JSON.stringify(step)).toString("base64url"), { ...cookieOpts(req), maxAge: STATE_MS });
      return back(res, "2fa");
    }
    // First sign-in by email for an account made by hand: from now on it goes by this person (the token's
    // "sub"), not by the email. Only once the sign-in is complete, and nothing else about the account changes.
    let linkedNow = false;
    if (!account.oidcSub) {
      const link = await linkUserToSignIn(account.id, claims.sub).catch((err) => {
        console.error(`[sso] could not link the account to this sign-in: ${(err as Error).message}`);
        return "skipped" as const; // database down: still let them in, the link is made next time
      });
      if (link === "other") return refuse("unknown", LINKED_ELSEWHERE);
      linkedNow = link === "linked";
    }
    setSessionCookie(req, res, user, { days: await sessionDays(), remember: true });
    audit({
      ...actorOf(req, res, user), action: "auth.login", target: `user:${user.id}`,
      detail: (user.twoFactor?.enabled ? "single sign-on, two-factor (remembered device)" : "single sign-on") + (linkedNow ? "; the account now belongs to this sign-in" : ""),
    });
    back(res, "ok");
  }));

  /** The second step waiting after single sign-on (handed to the sign-in page once). */
  app.post(OIDC_PENDING_PATH, h(async (req, res) => {
    if (!oidcConfig()) return notFound(res);
    const raw = readCookie(req, STEP_COOKIE);
    res.clearCookie(STEP_COOKIE, cookieOpts(req));
    let step: any = null;
    try { step = raw ? JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) : null; } catch { step = null; }
    if (!step || (step.twoFactor !== "verify" && step.twoFactor !== "setup") || typeof step.ticket !== "string" || step.ticket.length > 2000) return notFound(res);
    res.json({
      twoFactor: step.twoFactor, ticket: step.ticket,
      method: step.method === "email" ? "email" : step.method === "app" ? "app" : undefined,
      sentTo: typeof step.sentTo === "string" ? step.sentTo.slice(0, 200) : undefined,
      emailError: typeof step.emailError === "string" ? step.emailError.slice(0, 300) : undefined,
    });
  }));
}
