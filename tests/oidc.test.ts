// Single sign-on (OpenID Connect): the extra "Sign in with passkey" button on
// the admin sign-in page. A stand-in sign-in service runs on this machine.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-oidc-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
delete process.env.SETUP_CODE;
delete process.env.SUPABASE_URL;
delete process.env.APP_PASSWORD;
delete process.env.KIOSK_HOST;
delete process.env.OIDC_ISSUER;
delete process.env.OIDC_CLIENT_ID;
delete process.env.OIDC_CLIENT_SECRET;
delete process.env.OIDC_REDIRECT_URI;
delete process.env.PAYROLL_PASSWORD_LOGIN;
delete process.env.OIDC_TRUSTED_MFA;
delete process.env.OIDC_AUTO_CREATE;
delete process.env.OIDC_ADMIN_GROUP;

const CLIENT_ID = "payroll-client";
const CLIENT_SECRET = "s3cr3t-value-never-shown";

let base = "";
let port = 0;
let server: Server;
let idp: Server;
let issuer = "";
let users: typeof import("../server/users");
let twofactor: typeof import("../server/twofactor");
let oidc: typeof import("../server/oidc");
let auditMod: typeof import("../server/audit");

// ── Stand-in sign-in service ─────────────────────────────────────────────────
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "test-key-1";
const b64 = (v: object | Buffer) => (Buffer.isBuffer(v) ? v : Buffer.from(JSON.stringify(v))).toString("base64url");
function signJwt(claims: object, key = privateKey, header: object = { alg: "RS256", kid: KID, typ: "JWT" }) {
  const head = `${b64(header)}.${b64(claims)}`;
  return `${head}.${createSign("RSA-SHA256").update(head).sign(key).toString("base64url")}`;
}

interface Grant { claims: Record<string, unknown>; challenge: string; redirectUri: string; idToken?: string }
const grants = new Map<string, Grant>();
const idpLog = { discovery: 0, token: 0, lastAuth: "", lastBody: "" };
let idpDown = false;
/** What the userinfo address answers for a subject; null = the address answers 404 (as before these tests). */
let userinfo: ((sub: string) => Record<string, unknown>) | null = null;
const tokenSubs = new Map<string, string>();

function startIdp(): Promise<void> {
  idp = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (idpDown) { res.writeHead(503, { "Content-Type": "text/html" }); return res.end("<html>down</html>"); }
    if (url.pathname === "/.well-known/openid-configuration") {
      idpLog.discovery++;
      return json(200, {
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/api/oidc/token`, jwks_uri: `${issuer}/jwks`,
        userinfo_endpoint: `${issuer}/userinfo`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    }
    if (url.pathname === "/jwks") return json(200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: KID, use: "sig", alg: "RS256" }] });
    if (url.pathname === "/userinfo" && userinfo) {
      const sub = tokenSubs.get(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
      return sub ? json(200, userinfo(sub)) : json(401, { error: "invalid_token" });
    }
    if (url.pathname === "/api/oidc/token" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        idpLog.token++;
        idpLog.lastAuth = String(req.headers.authorization ?? "");
        idpLog.lastBody = body;
        const p = new URLSearchParams(body);
        const [id, secret] = Buffer.from(idpLog.lastAuth.replace(/^Basic /, ""), "base64").toString("utf8").split(":").map(decodeURIComponent);
        if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return json(401, { error: "invalid_client" });
        const g = grants.get(p.get("code") ?? "");
        grants.delete(p.get("code") ?? ""); // a code works once
        if (!g || p.get("grant_type") !== "authorization_code" || p.get("redirect_uri") !== g.redirectUri) return json(400, { error: "invalid_grant" });
        const verifier = p.get("code_verifier") ?? "";
        if (createHash("sha256").update(verifier).digest("base64url") !== g.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE" });
        const at = "at-" + randomBytes(6).toString("hex");
        tokenSubs.set(at, String(g.claims.sub ?? ""));
        json(200, { access_token: at, token_type: "Bearer", expires_in: 3600, id_token: g.idToken ?? signJwt(g.claims) });
      });
      return;
    }
    json(404, { error: "not_found" });
  });
  return new Promise((r) => idp.listen(0, "127.0.0.1", () => { issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`; r(); }));
}

// ── Browser stand-in ─────────────────────────────────────────────────────────
type Jar = Map<string, string>;
function keep(jar: Jar, res: Response) {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    const name = pair.slice(0, i).trim(), value = pair.slice(i + 1);
    if (!value || /expires=Thu, 01 Jan 1970/i.test(c) || /max-age=0/i.test(c)) jar.delete(name);
    else jar.set(name, value);
  }
}
const cookieHeader = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

async function go(jar: Jar, method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = { "X-Requested-With": "payroll" };
  if (jar.size) headers.Cookie = cookieHeader(jar);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  keep(jar, res);
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, text, location: res.headers.get("location") ?? "", setCookie: res.headers.getSetCookie() };
}

/** Press the button: returns what the sign-in service was asked. */
async function start(jar: Jar) {
  const r = await go(jar, "GET", "/api/auth/oidc/start");
  assert.equal(r.status, 302, r.text);
  const u = new URL(r.location);
  return { r, u, state: u.searchParams.get("state") ?? "", nonce: u.searchParams.get("nonce") ?? "", challenge: u.searchParams.get("code_challenge") ?? "", redirectUri: u.searchParams.get("redirect_uri") ?? "" };
}

const baseClaims = (nonce: string, extra: Record<string, unknown> = {}) => ({
  iss: issuer, aud: CLIENT_ID, sub: "sub-" + randomBytes(4).toString("hex"), iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, nonce, ...extra,
});

/** The whole round trip for one person; `tweak` changes what the sign-in service says. */
async function sso(jar: Jar, email: string, tweak: { claims?: Record<string, unknown>; idToken?: (claims: Record<string, unknown>) => string } = {}) {
  const s = await start(jar);
  const code = "code-" + randomBytes(6).toString("hex");
  // One person at the sign-in service per email unless the test says otherwise: an account is linked to its person on the first sign-in.
  const claims = baseClaims(s.nonce, { sub: "sub-of-" + email.trim().toLowerCase(), email, email_verified: true, ...(tweak.claims ?? {}) });
  grants.set(code, { claims, challenge: s.challenge, redirectUri: s.redirectUri, idToken: tweak.idToken?.(claims) });
  const r = await go(jar, "GET", `/api/auth/oidc/callback?code=${code}&state=${encodeURIComponent(s.state)}`);
  return { ...r, start: s };
}

const signedIn = async (jar: Jar) => (await go(jar, "GET", "/api/auth/me"));
const auditRows = async (action: string) => { await auditMod.flushAudit(); return (await auditMod.queryAudit({ action, limit: 500 })).entries; };

before(async () => {
  await startIdp();
  const express = (await import("express")).default;
  const { createServer } = await import("node:http");
  const routes = await import("../server/routes");
  const { initDatabase } = await import("../server/db");
  users = await import("../server/users");
  twofactor = await import("../server/twofactor");
  oidc = await import("../server/oidc");
  auditMod = await import("../server/audit");
  await initDatabase();
  await users.createUser(null, { username: "boss", displayName: "The Boss", password: "owner password", role: "owner", notificationEmail: "Owner@Example.com" });
  await users.createUser(null, { username: "ana@example.com", password: "admin password", role: "admin" });
  await users.createUser(null, { username: "mgr", password: "manager password", role: "manager", notificationEmail: "mgr@example.com" });
  await users.createUser(null, { username: "gone", password: "gone password 1", role: "admin", notificationEmail: "gone@example.com", active: false });
  await users.createUser(null, { username: "twin1", password: "twin password 1", role: "viewer", notificationEmail: "twin@example.com" });
  await users.createUser(null, { username: "twin2", password: "twin password 2", role: "viewer", notificationEmail: "twin@example.com" });
  await users.createUser(null, { username: "coder", password: "coder password", role: "admin", notificationEmail: "coder@example.com" });
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  routes.registerRoutes(app);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => idp.close(() => r()));
  const { closeDatabase } = await import("../server/db");
  closeDatabase();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the database file open a moment longer */ }
});

function configure() {
  process.env.OIDC_ISSUER = issuer;
  process.env.OIDC_CLIENT_ID = CLIENT_ID;
  process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET;
  process.env.OIDC_REDIRECT_URI = `${base}/api/auth/oidc/callback`;
  oidc.resetOidcForTests();
}

test("off unless all three settings are there: no button, and the routes don't exist", async () => {
  const jar: Jar = new Map();
  assert.equal((await go(jar, "GET", "/api/auth/status")).body.sso, false);
  assert.equal((await go(jar, "GET", "/api/auth/oidc/start")).status, 404);
  assert.equal((await go(jar, "GET", "/api/auth/oidc/callback?code=x&state=y")).status, 404);
  process.env.OIDC_ISSUER = issuer;
  process.env.OIDC_CLIENT_ID = CLIENT_ID; // still no secret
  assert.equal((await go(jar, "GET", "/api/auth/status")).body.sso, false);
  assert.equal((await go(jar, "GET", "/api/auth/oidc/start")).status, 404);
  assert.equal(idpLog.discovery, 0, "nothing is fetched while it is off");
});

test("the button sends the browser to the sign-in service with PKCE, and never the client secret", async () => {
  configure();
  const jar: Jar = new Map();
  const st = await go(jar, "GET", "/api/auth/status");
  assert.equal(st.body.sso, true);
  assert.doesNotMatch(JSON.stringify(st.body), new RegExp(CLIENT_SECRET));
  const s = await start(jar);
  assert.equal(s.u.origin + s.u.pathname, `${issuer}/authorize`);
  assert.equal(s.u.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(s.u.searchParams.get("response_type"), "code");
  assert.equal(s.u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(s.redirectUri, `${base}/api/auth/oidc/callback`);
  assert.deepEqual((s.u.searchParams.get("scope") ?? "").split(" ").sort(), ["email", "openid", "profile"]);
  assert.ok(s.state.length >= 32 && s.nonce.length >= 32 && s.challenge.length >= 43);
  assert.doesNotMatch(s.r.location, new RegExp(CLIENT_SECRET));
  const cookie = s.r.setCookie.find((c) => c.startsWith("payroll_oidc="));
  assert.ok(cookie, "the browser is tied to this sign-in");
  assert.match(cookie!, /HttpOnly/i);
  assert.match(cookie!, /SameSite=Lax/i);
  assert.doesNotMatch(cookie!, new RegExp(CLIENT_SECRET));
});

test("a verified email that matches an existing owner gets the normal payroll_session", async () => {
  configure();
  const before = (await users.listUsers({ fresh: true })).length;
  const jar: Jar = new Map();
  const r = await sso(jar, "owner@example.com");
  assert.equal(r.status, 303, r.text);
  assert.equal(r.location, "/");
  const session = r.setCookie.find((c) => c.startsWith("payroll_session="));
  assert.ok(session, "session cookie set");
  assert.match(session!, /HttpOnly/i);
  assert.ok(!jar.has("payroll_oidc"), "the one-time cookie is cleared");
  const me = await signedIn(jar);
  assert.equal(me.status, 200);
  assert.equal(me.body.username, "boss");
  assert.equal(me.body.role, "owner");
  assert.ok(me.body.lastLoginAt, "last sign-in is recorded");
  // The client authenticated with its secret in the Authorization header, and sent the PKCE verifier.
  assert.match(idpLog.lastAuth, /^Basic /);
  assert.match(idpLog.lastBody, /code_verifier=/);
  assert.doesNotMatch(idpLog.lastBody, /client_secret/);
  assert.equal((await users.listUsers({ fresh: true })).length, before, "no account is ever created");
  const rows = await auditRows("auth.login");
  assert.ok(rows.some((e) => e.target.startsWith("user:") && /single sign-on/.test(e.detail) && /boss/.test(e.userName)), JSON.stringify(rows.slice(0, 3)));
});

test("an administrator whose username is their email is matched too; a manager as well", async () => {
  configure();
  const a: Jar = new Map();
  assert.equal((await sso(a, "Ana@Example.COM")).location, "/");
  assert.equal((await signedIn(a)).body.username, "ana@example.com");
  const m: Jar = new Map();
  assert.equal((await sso(m, "mgr@example.com")).location, "/");
  assert.equal((await signedIn(m)).body.role, "manager");
});

test("unknown, deactivated or ambiguous people are told to ask the owner; nobody is created", async () => {
  configure();
  const before = (await users.listUsers({ fresh: true })).map((u) => u.id).sort();
  for (const email of ["stranger@example.com", "gone@example.com", "twin@example.com", ""]) {
    const jar: Jar = new Map();
    const r = await sso(jar, email);
    assert.equal(r.status, 303, email);
    assert.equal(r.location, "/?sso=unknown", email);
    assert.ok(!r.setCookie.some((c) => c.startsWith("payroll_session=")), email);
    assert.equal((await signedIn(jar)).status, 401, email);
  }
  assert.deepEqual((await users.listUsers({ fresh: true })).map((u) => u.id).sort(), before);
  assert.equal(oidc.SSO_MESSAGES.unknown, "Ask the owner to add you.");
  const rows = await auditRows("auth.login-failed");
  assert.ok(rows.some((e) => /single sign-on/.test(e.detail) && /stranger@example\.com/.test(e.userName)), JSON.stringify(rows.slice(0, 3)));
});

test("an email the sign-in service hasn't verified is refused", async () => {
  configure();
  for (const claims of [{ email_verified: false }, { email_verified: undefined }, { email_verified: "true" }]) {
    const jar: Jar = new Map();
    const r = await sso(jar, "owner@example.com", { claims });
    assert.equal(r.location, "/?sso=unverified", JSON.stringify(claims));
    assert.equal((await signedIn(jar)).status, 401);
  }
});

test("a forged, replayed or mismatched answer never signs anyone in", async () => {
  configure();
  const now = Math.floor(Date.now() / 1000);
  const bad: [string, Parameters<typeof sso>[2]][] = [
    ["signed by someone else", { idToken: (c) => signJwt(c, other.privateKey) }],
    ["no signature (alg none)", { idToken: (c) => `${b64({ alg: "none", typ: "JWT" })}.${b64(c)}.` }],
    ["HMAC with the public key", { idToken: (c) => `${b64({ alg: "HS256", kid: KID })}.${b64(c)}.${randomBytes(32).toString("base64url")}` }],
    ["for another app", { claims: { aud: "someone-else" } }],
    ["from another issuer", { claims: { iss: "https://evil.example.com" } }],
    ["expired", { claims: { exp: now - 600, iat: now - 900 } }],
    ["wrong nonce", { claims: { nonce: "not-the-one-we-sent" } }],
  ];
  for (const [what, tweak] of bad) {
    const jar: Jar = new Map();
    const r = await sso(jar, "owner@example.com", tweak);
    assert.equal(r.status, 303, what);
    assert.equal(r.location, "/?sso=failed", what);
    assert.equal((await signedIn(jar)).status, 401, what);
  }

  // The state must be the one this browser was given, and works once.
  const jar: Jar = new Map();
  const s = await start(jar);
  const tokenCalls = idpLog.token;
  const stranger: Jar = new Map(); // another browser holding the same link (login CSRF)
  assert.equal((await go(stranger, "GET", `/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(s.state)}`)).location, "/?sso=failed");
  assert.equal((await go(jar, "GET", "/api/auth/oidc/callback?code=abc&state=made-up")).location, "/?sso=failed");
  assert.equal(idpLog.token, tokenCalls, "the code is never redeemed for a bad state");
  const again: Jar = new Map();
  const ok = await sso(again, "owner@example.com");
  assert.equal(ok.location, "/");
  const replay = await go(again, "GET", `/api/auth/oidc/callback?code=whatever&state=${encodeURIComponent(ok.start.state)}`);
  assert.equal(replay.location, "/?sso=failed", "a used state is gone");

  // The person pressed Cancel at the sign-in service.
  const c: Jar = new Map();
  const cs = await start(c);
  assert.equal((await go(c, "GET", `/api/auth/oidc/callback?error=access_denied&state=${encodeURIComponent(cs.state)}`)).location, "/?sso=cancelled");
});

test("when the sign-in service is down the person is told so (no error page), and passwords still work", async () => {
  configure();
  idpDown = true;
  try {
    const jar: Jar = new Map();
    const r = await go(jar, "GET", "/api/auth/oidc/start");
    assert.equal(r.status, 303);
    assert.equal(r.location, "/?sso=unavailable");
    assert.match(oidc.SSO_MESSAGES.unavailable, /unavailable right now/i);
    const pw = await go(jar, "POST", "/api/auth/login", { username: "boss", password: "owner password" });
    assert.equal(pw.status, 200, pw.text);
    assert.equal((await signedIn(jar)).body.username, "boss");
  } finally {
    idpDown = false;
  }
  // …and it works again by itself once the service is back.
  const jar: Jar = new Map();
  assert.equal((await sso(jar, "owner@example.com")).location, "/");
});

test("two-factor sign-in is still asked for after single sign-on", async () => {
  configure();
  const coder = (await users.findUserByName("coder"))!;
  const { secret } = await twofactor.beginEnrollment(coder.id);
  await twofactor.confirmEnrollment(coder.id, twofactor.totp(secret));

  const jar: Jar = new Map();
  const r = await sso(jar, "coder@example.com");
  assert.equal(r.status, 303);
  assert.equal(r.location, "/?sso=2fa");
  assert.ok(!r.setCookie.some((c) => c.startsWith("payroll_session=")), "no session before the code");
  assert.equal((await signedIn(jar)).status, 401);

  const pending = await go(jar, "POST", "/api/auth/oidc/pending");
  assert.equal(pending.status, 200, pending.text);
  assert.equal(pending.body.twoFactor, "verify");
  assert.equal(pending.body.method, "app");
  assert.ok(pending.body.ticket);
  assert.equal((await go(jar, "POST", "/api/auth/oidc/pending")).status, 404, "handed over once");

  assert.equal((await go(jar, "POST", "/api/auth/2fa/login/verify", { ticket: pending.body.ticket, code: "000000" })).status, 401);
  assert.equal((await signedIn(jar)).status, 401);
  // A code can't be used twice, so take the next step's code.
  const code = twofactor.totp(secret, Date.now() + 30_000);
  const v = await go(jar, "POST", "/api/auth/2fa/login/verify", { ticket: pending.body.ticket, code });
  assert.equal(v.status, 200, v.text);
  assert.equal((await signedIn(jar)).body.username, "coder");

  // "Required for owners and administrators" also holds: an admin without it must set it up first.
  await twofactor.savePolicy({ requireForAdmins: true });
  try {
    const a: Jar = new Map();
    assert.equal((await sso(a, "ana@example.com")).location, "/?sso=2fa");
    assert.equal((await signedIn(a)).status, 401);
    assert.equal((await go(a, "POST", "/api/auth/oidc/pending")).body.twoFactor, "setup");
  } finally {
    await twofactor.savePolicy({ requireForAdmins: false });
  }
});

test("OIDC_TRUSTED_MFA=true: a passkey sign-in is not asked for Payroll's code again", async () => {
  configure();
  await twofactor.savePolicy({ requireForAdmins: true });
  process.env.OIDC_TRUSTED_MFA = "true";
  try {
    // coder has an authenticator app set up (previous test); ana is an admin who has none under "required".
    for (const email of ["coder@example.com", "ana@example.com"]) {
      const jar: Jar = new Map();
      const r = await sso(jar, email);
      assert.equal(r.status, 303);
      assert.equal(r.location, "/", email);
      assert.equal((await signedIn(jar)).status, 200, email);
    }
    // Any other value keeps the second step.
    process.env.OIDC_TRUSTED_MFA = "yes";
    assert.equal((await sso(new Map(), "coder@example.com")).location, "/?sso=2fa");
  } finally {
    delete process.env.OIDC_TRUSTED_MFA;
    await twofactor.savePolicy({ requireForAdmins: false });
  }
});

test("the kiosk hostname has no single sign-on routes", async () => {
  configure();
  const raw = (p: string, method = "GET") => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const q = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: "clock.example.com", "X-Requested-With": "payroll" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    q.on("error", reject);
    q.end();
  });
  process.env.KIOSK_HOST = "clock.example.com";
  try {
    const discovery = idpLog.discovery;
    for (const [p, m] of [["/api/auth/oidc/start", "GET"], ["/api/auth/oidc/callback?code=x&state=y", "GET"], ["/api/auth/oidc/pending", "POST"]] as const) {
      const r = await raw(p, m);
      assert.equal(r.status, 404, p);
      assert.doesNotMatch(r.body, /sso|authorize/i, p);
    }
    assert.equal(idpLog.discovery, discovery);
    assert.equal((await raw("/api/health")).status, 200, "the kiosk itself still answers there");
  } finally {
    delete process.env.KIOSK_HOST;
  }
});

test("the employee portal is unchanged: its own sign-in, no single sign-on, and an admin session means nothing there", async () => {
  configure();
  const jar: Jar = new Map();
  assert.equal((await sso(jar, "owner@example.com")).location, "/");
  const me = await go(jar, "GET", "/api/portal/me");
  assert.equal(me.status, 401, "the admin session is not a portal session");
  const sites = await go(new Map(), "GET", "/api/portal/sites");
  assert.equal(sites.status, 200);
  assert.doesNotMatch(JSON.stringify(sites.body), /sso|oidc/i);
  const none = await go(new Map(), "GET", "/api/portal/oidc/start");
  assert.equal(none.status, 401, "nothing there but the portal's own sign-in check");
  assert.equal(none.location, "");
  const login = await go(new Map(), "POST", "/api/portal/login", { siteId: "main", name: "Nobody", pin: "0000" });
  assert.ok([400, 401, 403, 404, 429].includes(login.status), `portal sign-in still answers by itself (${login.status})`);
});

test("password sign-in is untouched while single sign-on is on", async () => {
  configure();
  const jar: Jar = new Map();
  assert.equal((await go(jar, "POST", "/api/auth/login", { username: "mgr", password: "wrong" })).status, 401);
  assert.equal((await go(jar, "POST", "/api/auth/login", { username: "mgr", password: "manager password" })).status, 200);
  assert.equal((await signedIn(jar)).body.username, "mgr");
});

test("an issuer that isn't https (or this machine) is refused, so the secret never goes over plain http", async () => {
  process.env.OIDC_ISSUER = "http://id.example.com";
  process.env.OIDC_CLIENT_ID = CLIENT_ID;
  process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET;
  oidc.resetOidcForTests();
  try {
    assert.equal((await go(new Map(), "GET", "/api/auth/status")).body.sso, false);
    assert.equal((await go(new Map(), "GET", "/api/auth/oidc/start")).status, 404);
  } finally {
    configure();
  }
});

// ── PAYROLL_PASSWORD_LOGIN=off: the passkey is the only way into the admin app ──
const OFF_LINE = /Password sign-in is turned off/;

test("PAYROLL_PASSWORD_LOGIN is on unless set: the status says so and passwords work", async () => {
  configure();
  for (const v of [undefined, "", "on", "true", "anything-else"]) {
    if (v === undefined) delete process.env.PAYROLL_PASSWORD_LOGIN; else process.env.PAYROLL_PASSWORD_LOGIN = v;
    try {
      const jar: Jar = new Map();
      const st = await go(jar, "GET", "/api/auth/status");
      assert.equal(st.body.passwordLogin, true, String(v));
      assert.equal(st.body.sso, true);
      assert.equal((await go(jar, "POST", "/api/auth/login", { username: "mgr", password: "manager password" })).status, 200, String(v));
      assert.equal((await signedIn(jar)).body.username, "mgr");
    } finally {
      delete process.env.PAYROLL_PASSWORD_LOGIN;
    }
  }
});

test("PAYROLL_PASSWORD_LOGIN=off: a correct username and password is refused with 403, nothing is counted, the passkey still works", async () => {
  configure();
  process.env.PAYROLL_PASSWORD_LOGIN = "off";
  try {
    const st = await go(new Map(), "GET", "/api/auth/status");
    assert.equal(st.body.passwordLogin, false);
    assert.equal(st.body.sso, true);

    const failedBefore = (await auditRows("auth.login-failed")).length;
    const jar: Jar = new Map();
    const right = await go(jar, "POST", "/api/auth/login", { username: "mgr", password: "manager password" });
    assert.equal(right.status, 403, right.text);
    assert.match(right.body.error, OFF_LINE);
    assert.match(right.body.error, /Sign in with passkey/);
    assert.equal(right.body.passwordLogin, false);
    assert.ok(!right.setCookie.some((c) => c.startsWith("payroll_session=")), "no session");
    assert.equal(right.body.ticket, undefined, "no two-factor ticket either");
    assert.equal((await signedIn(jar)).status, 401);
    // The same answer whatever is sent (a wrong password, a name nobody has, nothing at all): it says nothing about accounts.
    for (const body of [{ username: "mgr", password: "wrong" }, { username: "nobody-here", password: "x" }, {}, { username: "boss" }]) {
      const r = await go(new Map(), "POST", "/api/auth/login", body);
      assert.equal(r.status, 403, JSON.stringify(body));
      assert.equal(r.body.error, right.body.error);
    }
    // Many tries lock nobody out: nothing was checked, so nothing was counted.
    for (let i = 0; i < 30; i++) assert.equal((await go(new Map(), "POST", "/api/auth/login", { username: "mgr", password: "wrong " + i })).status, 403);
    assert.equal((await auditRows("auth.login-failed")).length, failedBefore, "refusals are not recorded as wrong passwords");

    // The passkey signs the same person in.
    const ok: Jar = new Map();
    assert.equal((await sso(ok, "mgr@example.com")).location, "/");
    assert.equal((await signedIn(ok)).body.username, "mgr");
  } finally {
    delete process.env.PAYROLL_PASSWORD_LOGIN;
  }
  // Switched back on (root removed the line and restarted): the password works again and was never locked.
  const again: Jar = new Map();
  assert.equal((await go(again, "POST", "/api/auth/login", { username: "mgr", password: "manager password" })).status, 200);
});

test("PAYROLL_PASSWORD_LOGIN=off: other spellings of off work, and a session from before keeps working", async () => {
  configure();
  const jar: Jar = new Map();
  assert.equal((await go(jar, "POST", "/api/auth/login", { username: "mgr", password: "manager password" })).status, 200);
  try {
    for (const v of ["off", "OFF", " Off ", "false", "0", "no"]) {
      process.env.PAYROLL_PASSWORD_LOGIN = v;
      assert.equal((await go(new Map(), "GET", "/api/auth/status")).body.passwordLogin, false, v);
      assert.equal((await go(new Map(), "POST", "/api/auth/login", { username: "mgr", password: "manager password" })).status, 403, v);
    }
    const me = await signedIn(jar);
    assert.equal(me.status, 200, "signed in before the switch: still signed in");
    assert.equal(me.body.username, "mgr");
    const st = await go(jar, "GET", "/api/auth/status");
    assert.equal(st.body.authenticated, true);
    assert.equal((await go(jar, "POST", "/api/auth/logout")).status, 200, "signing out still works");
    assert.equal((await signedIn(jar)).status, 401);
  } finally {
    delete process.env.PAYROLL_PASSWORD_LOGIN;
  }
});

test("PAYROLL_PASSWORD_LOGIN=off does nothing without single sign-on, so nobody is locked out by half a setup", async () => {
  delete process.env.OIDC_CLIENT_SECRET;
  oidc.resetOidcForTests();
  process.env.PAYROLL_PASSWORD_LOGIN = "off";
  try {
    const jar: Jar = new Map();
    const st = await go(jar, "GET", "/api/auth/status");
    assert.equal(st.body.sso, false);
    assert.equal(st.body.passwordLogin, true);
    assert.equal((await go(jar, "POST", "/api/auth/login", { username: "mgr", password: "manager password" })).status, 200);
  } finally {
    delete process.env.PAYROLL_PASSWORD_LOGIN;
    configure();
  }
});

test("PAYROLL_PASSWORD_LOGIN=off: a two-factor ticket that came from a password is refused at every step; one from the passkey works", async () => {
  configure();
  const coder = (await users.findUserByName("coder"))!; // has an authenticator app from the test above
  assert.ok(coder.twoFactor?.enabled);
  // While passwords are still on: the first step gives a ticket.
  const jar: Jar = new Map();
  const first = await go(jar, "POST", "/api/auth/login", { username: "coder", password: "coder password" });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.twoFactor, "verify");
  const setupTicket = twofactor.issueTicket((await users.findUserByName("ana@example.com"))!, "setup", true);
  process.env.PAYROLL_PASSWORD_LOGIN = "off";
  try {
    for (const [p, body] of [
      ["/api/auth/2fa/login/verify", { ticket: first.body.ticket, code: "000000" }],
      ["/api/auth/2fa/login/resend", { ticket: first.body.ticket }],
      ["/api/auth/2fa/login/setup", { ticket: setupTicket }],
      ["/api/auth/2fa/login/enable", { ticket: setupTicket, code: "000000" }],
    ] as const) {
      const r = await go(jar, "POST", p, body);
      assert.equal(r.status, 403, `${p}: ${r.text}`);
      assert.match(r.body.error, OFF_LINE, p);
    }
    assert.equal((await signedIn(jar)).status, 401);
    // A made-up ticket is still just "expired", as before.
    assert.equal((await go(jar, "POST", "/api/auth/2fa/login/verify", { ticket: "nonsense", code: "000000" })).status, 401);

    // After the passkey, the code step still works (OIDC_TRUSTED_MFA is not set here).
    const s: Jar = new Map();
    assert.equal((await sso(s, "coder@example.com")).location, "/?sso=2fa");
    const pending = await go(s, "POST", "/api/auth/oidc/pending");
    assert.equal(pending.status, 200, pending.text);
    assert.equal((await go(s, "POST", "/api/auth/2fa/login/verify", { ticket: pending.body.ticket, code: "000000" })).status, 401, "a wrong code is a wrong code, not a refusal");
  } finally {
    delete process.env.PAYROLL_PASSWORD_LOGIN;
  }
});

test("PAYROLL_PASSWORD_LOGIN=off: the time clock and the employee page answer exactly as before", async () => {
  configure();
  const raw = (p: string, method = "GET", host = "clock.example.com", body?: unknown) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const q = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: host, "X-Requested-With": "payroll", ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    q.on("error", reject);
    q.end(data);
  });
  // The same requests with the switch unset and set: every answer must be the same.
  const ask = async () => {
    const out: Record<string, string> = {};
    process.env.KIOSK_HOST = "clock.example.com";
    try {
      for (const [p, m, body] of [
        ["/api/health", "GET", undefined],
        ["/api/kiosk/state", "GET", undefined],
        ["/api/kiosk/identify", "POST", { pin: "0000" }],
        ["/api/kiosk/punch", "POST", { ticket: "x", action: "in" }],
        ["/api/kiosk/pair", "POST", { code: "000000" }],
        ["/api/auth/login", "POST", { username: "mgr", password: "manager password" }],
      ] as const) {
        const r = await raw(p, m, "clock.example.com", body);
        out[`kiosk ${m} ${p}`] = `${r.status} ${r.body.replace(/"(time|now|at|ts)":\s*("[^"]*"|\d+)/g, "")}`;
      }
    } finally {
      delete process.env.KIOSK_HOST;
    }
    const sites = await go(new Map(), "GET", "/api/portal/sites");
    out["portal sites"] = `${sites.status} ${sites.text}`;
    const me = await go(new Map(), "GET", "/api/portal/me");
    out["portal me"] = `${me.status} ${me.text}`;
    return out;
  };
  const before = await ask();
  process.env.PAYROLL_PASSWORD_LOGIN = "off";
  let after: Record<string, string>;
  let portalLogin: Awaited<ReturnType<typeof go>>;
  try {
    after = await ask();
    portalLogin = await go(new Map(), "POST", "/api/portal/login", { siteId: "main", name: "Nobody", pin: "0000" });
  } finally {
    delete process.env.PAYROLL_PASSWORD_LOGIN;
  }
  assert.deepEqual(after, before);
  assert.match(before["kiosk GET /api/health"], /^200 /);
  assert.doesNotMatch(JSON.stringify(after), OFF_LINE, "the time clock and the employee page never see the refusal");
  assert.ok([400, 401, 403, 404, 429].includes(portalLogin.status), `the employee sign-in still answers by itself (${portalLogin.status})`);
  assert.doesNotMatch(portalLogin.text, OFF_LINE);
});

// ── OIDC_AUTO_CREATE: the first passkey sign-in adds the account ─────────────
const snapshot = async () => JSON.stringify((await users.listUsers({ fresh: true })).map((u) => [u.id, u.username, u.role, u.active, u.oidcSub ?? ""]).sort());
/** Single sign-on set up, failed sign-in counts from earlier tests forgotten, and OIDC_AUTO_CREATE as given. */
async function withAutoCreate<T>(fn: () => Promise<T>, value: string | null = "true"): Promise<T> {
  configure();
  (await import("../server/auth")).resetLoginThrottleForTests();
  if (value === null) delete process.env.OIDC_AUTO_CREATE; else process.env.OIDC_AUTO_CREATE = value;
  try { return await fn(); } finally { delete process.env.OIDC_AUTO_CREATE; }
}
const scopes = (r: { start: { u: URL } }) => (r.start.u.searchParams.get("scope") ?? "").split(" ").sort();

test("OIDC_AUTO_CREATE is off unless set to true: an unknown person is refused, nobody is added, and groups are not asked for", async () => {
  for (const value of [null, "", "false", "yes", "1"]) {
    await withAutoCreate(async () => {
      const before = await snapshot();
      const jar: Jar = new Map();
      const r = await sso(jar, "newcomer-off@example.com", { claims: { preferred_username: "newcomer", name: "New Comer", groups: ["owners"] } });
      assert.equal(r.location, "/?sso=unknown", String(value));
      assert.equal((await signedIn(jar)).status, 401, String(value));
      assert.equal(await snapshot(), before, String(value));
      assert.deepEqual(scopes(r), ["email", "openid", "profile"]);
    }, value);
  }
});

test("OIDC_AUTO_CREATE=true: a new person gets a Viewer account, is signed in, and it is written to the activity log", async () => {
  await withAutoCreate(async () => {
    const count = (await users.listUsers({ fresh: true })).length;
    const jar: Jar = new Map();
    const r = await sso(jar, "Heiji@Example.com", { claims: { sub: "sub-heiji", preferred_username: "Heiji_L", name: "Heiji L", groups: ["staff"] } });
    assert.equal(r.location, "/", r.text);
    assert.deepEqual(scopes(r), ["email", "groups", "openid", "profile"]);
    const me = await signedIn(jar);
    assert.equal(me.status, 200);
    assert.equal(me.body.username, "Heiji_L");
    assert.equal(me.body.displayName, "Heiji L");
    assert.equal(me.body.role, "viewer");
    assert.equal(me.body.notificationEmail, "Heiji@Example.com");
    assert.equal(me.body.oidcSub, undefined, "the link is not sent to the browser");
    assert.ok(Array.isArray(me.body.permissions) && !me.body.permissions.includes("timesheets.edit") && !me.body.permissions.includes("employees.manage"));
    const all = await users.listUsers({ fresh: true });
    assert.equal(all.length, count + 1);
    const made = all.find((u) => u.username === "Heiji_L")!;
    assert.equal(made.oidcSub, "sub-heiji");
    assert.deepEqual(made.siteIds, []);
    // A viewer can't reach the user list, and can't add anyone.
    assert.equal((await go(jar, "GET", "/api/users")).status, 403);
    assert.equal((await go(jar, "POST", "/api/users", { username: "sneak", password: "sneak password 1", role: "owner" })).status, 403);
    assert.ok(!(await users.listUsers({ fresh: true })).some((u) => u.username === "sneak"));
    // The random password is nobody's: these guesses don't work.
    for (const pw of ["", "Heiji_L", "password"]) assert.equal((await users.authenticate("Heiji_L", pw)).ok, false);
    const rows = await auditRows("user.create");
    assert.ok(rows.some((e) => e.target === `user:${made.id}` && /Viewer/.test(e.detail) && /first passkey sign-in/.test(e.detail) && /Heiji@Example\.com/.test(e.detail)), JSON.stringify(rows.slice(0, 3)));
  });
});

test("OIDC_AUTO_CREATE=true: the second sign-in uses the same account, even after the email changed at the sign-in service or with auto-create off again", async () => {
  let before = "";
  await withAutoCreate(async () => {
    before = await snapshot();
    const a: Jar = new Map();
    assert.equal((await sso(a, "heiji@example.com", { claims: { sub: "sub-heiji", preferred_username: "Heiji_L", groups: ["staff"] } })).location, "/");
    assert.equal((await signedIn(a)).body.username, "Heiji_L");
    const b: Jar = new Map();
    assert.equal((await sso(b, "heiji.new@example.com", { claims: { sub: "sub-heiji", preferred_username: "renamed", groups: ["owners"] } })).location, "/");
    const me = await signedIn(b);
    assert.equal(me.body.username, "Heiji_L");
    assert.equal(me.body.role, "viewer", "joining the owners group later does not raise an account that exists");
  });
  const c: Jar = new Map();
  assert.equal((await sso(c, "heiji.new@example.com", { claims: { sub: "sub-heiji" } })).location, "/");
  assert.equal((await signedIn(c)).body.username, "Heiji_L");
  // An unverified email is still refused for a linked account.
  const d: Jar = new Map();
  assert.equal((await sso(d, "heiji@example.com", { claims: { sub: "sub-heiji", email_verified: false } })).location, "/?sso=unverified");
  assert.equal(await snapshot(), before);
});

test("OIDC_AUTO_CREATE=true: only the owners group is added as Administrator, never Owner; the group name must match exactly", async () => {
  await withAutoCreate(async () => {
    const jar: Jar = new Map();
    assert.equal((await sso(jar, "partner@example.com", { claims: { sub: "sub-partner", preferred_username: "partner", name: "Part Ner", groups: ["staff", "owners"] } })).location, "/");
    const me = await signedIn(jar);
    assert.equal(me.body.role, "admin");
    assert.equal((await go(jar, "GET", "/api/users")).status, 200);
    const rows = await auditRows("user.create");
    assert.ok(rows.some((e) => /^partner: Administrator/.test(e.detail) && /"owners" group/.test(e.detail)), JSON.stringify(rows.slice(0, 3)));
    for (const [i, groups] of ([["Owners"], ["owners2"], "owners", { owners: true }, undefined, [["owners"]]] as unknown[]).entries()) {
      const j: Jar = new Map();
      assert.equal((await sso(j, `almost${i}@example.com`, { claims: { sub: `sub-almost-${i}`, preferred_username: `almost${i}`, groups } })).location, "/");
      assert.equal((await signedIn(j)).body.role, "viewer", JSON.stringify(groups));
    }
    assert.deepEqual((await users.listUsers({ fresh: true })).filter((u) => u.role === "owner").map((u) => u.username), ["boss"], "a sign-in never makes an owner");
  });
});

test("OIDC_AUTO_CREATE=true: accounts that exist keep their role whatever the groups say", async () => {
  await withAutoCreate(async () => {
    const before = await snapshot();
    const m: Jar = new Map();
    assert.equal((await sso(m, "mgr@example.com", { claims: { groups: ["owners"] } })).location, "/");
    assert.equal((await signedIn(m)).body.role, "manager", "not raised");
    const o: Jar = new Map();
    assert.equal((await sso(o, "owner@example.com", { claims: { groups: [] } })).location, "/");
    assert.equal((await signedIn(o)).body.role, "owner", "not lowered");
    const a: Jar = new Map();
    assert.equal((await sso(a, "ana@example.com", { claims: { groups: ["staff"] } })).location, "/");
    assert.equal((await signedIn(a)).body.role, "admin", "not lowered");
    assert.equal(await snapshot(), before, "nothing about existing accounts changed, and nobody was added");
  });
});

test("OIDC_AUTO_CREATE=true: an ambiguous email, a switched-off account, no email or an unverified one add nobody", async () => {
  await withAutoCreate(async () => {
    const before = await snapshot();
    for (const [email, claims, want] of [
      ["twin@example.com", { groups: ["owners"] }, "/?sso=unknown"],
      ["gone@example.com", { groups: ["owners"] }, "/?sso=unknown"],
      ["", { groups: ["owners"] }, "/?sso=unknown"],
      ["fresh@example.com", { email_verified: false, groups: ["owners"] }, "/?sso=unverified"],
      ["not an email", { groups: ["owners"] }, "/?sso=unknown"],
    ] as [string, Record<string, unknown>, string][]) {
      const jar: Jar = new Map();
      const r = await sso(jar, email, { claims });
      assert.equal(r.location, want, email);
      assert.equal((await signedIn(jar)).status, 401, email);
    }
    assert.equal(await snapshot(), before);
    // Someone added by a sign-in and then switched off by the owner stays out, and is not added again.
    const j: Jar = new Map();
    assert.equal((await sso(j, "temp@example.com", { claims: { sub: "sub-temp", preferred_username: "temp" } })).location, "/");
    const temp = (await users.listUsers({ fresh: true })).find((u) => u.oidcSub === "sub-temp")!;
    await users.updateUser(null, temp.id, { active: false });
    assert.equal((await signedIn(j)).status, 401, "switching the account off signs them out");
    const count = (await users.listUsers({ fresh: true })).length;
    for (const email of ["temp@example.com", "temp.other@example.com"]) {
      const k: Jar = new Map();
      assert.equal((await sso(k, email, { claims: { sub: "sub-temp", preferred_username: "temp" } })).location, "/?sso=unknown", email);
    }
    // The same email from a new identity at the sign-in service: still the switched-off account's email.
    const n: Jar = new Map();
    assert.equal((await sso(n, "temp@example.com", { claims: { sub: "sub-temp-again", preferred_username: "temp" } })).location, "/?sso=unknown");
    assert.equal((await users.listUsers({ fresh: true })).length, count);
  });
});

test("OIDC_AUTO_CREATE=true: sign-in names never clash, never hold an @, and never take over someone's email", async () => {
  await withAutoCreate(async () => {
    const names: string[] = [];
    for (const [i, preferred] of (["boss", "BOSS", "owner@example.com", "", "@", "Zoë Müller!"] as string[]).entries()) {
      const jar: Jar = new Map();
      assert.equal((await sso(jar, `name${i}@example.com`, { claims: { sub: `sub-name-${i}`, preferred_username: preferred || undefined, name: "\u0007" } })).location, "/", preferred);
      const me = (await signedIn(jar)).body;
      names.push(me.username);
      assert.equal(me.role, "viewer");
      assert.equal(me.displayName, me.username, "an empty name falls back to the sign-in name");
    }
    assert.deepEqual(names, ["boss-2", "BOSS-3", "ownerexample.com", "name3", "name4", "ZoeMuller"]);
    // The real owner is still found by email, alone.
    const o: Jar = new Map();
    assert.equal((await sso(o, "owner@example.com")).location, "/");
    assert.equal((await signedIn(o)).body.username, "boss");
  });
});

test("OIDC_AUTO_CREATE=true: groups and the name are read from the userinfo address when the token leaves them out", async () => {
  await withAutoCreate(async () => {
    userinfo = (sub) => ({ sub, email: "late@example.com", email_verified: true, preferred_username: "late", name: "Late Comer", groups: ["owners"] });
    try {
      const jar: Jar = new Map();
      assert.equal((await sso(jar, "late@example.com", { claims: { sub: "sub-late" } })).location, "/");
      const me = (await signedIn(jar)).body;
      assert.deepEqual([me.username, me.displayName, me.role], ["late", "Late Comer", "admin"]);
      // Userinfo that is about somebody else is ignored.
      userinfo = () => ({ sub: "sub-somebody-else", groups: ["owners"], preferred_username: "evil" });
      const j: Jar = new Map();
      assert.equal((await sso(j, "late2@example.com", { claims: { sub: "sub-late2" } })).location, "/");
      const me2 = (await signedIn(j)).body;
      assert.deepEqual([me2.username, me2.role], ["late2", "viewer"]);
    } finally { userinfo = null; }
  });
});

// ── An account belongs to one person at the sign-in service ─────────────────
test("an account made by hand is linked to its person on the first sign-in by email; nothing else about it changes and nobody is signed out", async () => {
  await withAutoCreate(async () => {
    const made = await users.createUser(null, { username: "linkme", displayName: "Link Me", password: "linkme password 1", role: "manager", notificationEmail: "linkme@example.com" });
    assert.equal(made.oidcSub, undefined);
    const rest = (u: Record<string, unknown>) => { const { oidcSub: _o, lastLoginAt: _l, ...r } = u; return JSON.stringify(r); };
    const before = (await users.listUsers({ fresh: true })).find((u) => u.id === made.id)!;
    const a: Jar = new Map();
    assert.equal((await sso(a, "LinkMe@Example.com", { claims: { sub: "sub-linkme", groups: ["owners"] } })).location, "/");
    const after = (await users.listUsers({ fresh: true })).find((u) => u.id === made.id)!;
    assert.equal(after.oidcSub, "sub-linkme", "the person is remembered");
    assert.equal(after.role, "manager", "the role is never changed");
    assert.equal(after.sessionVersion, before.sessionVersion, "nobody is signed out");
    assert.equal(rest(after as never), rest(before as never), "only the link was written");
    const me = await signedIn(a);
    assert.equal(me.body.username, "linkme");
    assert.equal(me.body.oidcSub, undefined, "the link is not sent to the browser");
    const rows = await auditRows("auth.login");
    assert.equal(rows.filter((e) => e.target === `user:${made.id}` && /now belongs to this sign-in/.test(e.detail)).length, 1, "written to the activity log once");
    // Later sign-ins go by the person: a new email at the sign-in service still finds the account, and the first session still works.
    const b: Jar = new Map();
    assert.equal((await sso(b, "linkme.moved@example.com", { claims: { sub: "sub-linkme" } })).location, "/");
    assert.equal((await signedIn(b)).body.username, "linkme");
    assert.equal((await signedIn(a)).status, 200);
    const again = (await users.listUsers({ fresh: true })).find((u) => u.id === made.id)!;
    assert.equal(again.oidcSub, "sub-linkme");
    assert.equal((await auditRows("auth.login")).filter((e) => e.target === `user:${made.id}` && /now belongs to this sign-in/.test(e.detail)).length, 1);
  });
});

test("an account linked to one person refuses a different person who holds its email, with auto-create on or off; nobody is added or changed", async () => {
  for (const value of ["true", null]) {
    await withAutoCreate(async () => {
      // "boss" was linked by an earlier sign-in; "Heiji_L" was added by one. Both emails are still on the accounts.
      const owner = (await users.listUsers({ fresh: true })).find((u) => u.username === "boss")!;
      assert.ok(owner.oidcSub, "the owner is linked");
      const before = await snapshot();
      const failed = (await auditRows("auth.login-failed")).filter((e) => /linked to another sign-in/.test(e.detail)).length;
      for (const [email, claims] of [
        ["owner@example.com", { sub: "sub-impostor", groups: ["owners"] }],
        ["Owner@Example.com", { sub: owner.oidcSub + "x" }],
        ["heiji@example.com", { sub: "sub-impostor-2", preferred_username: "Heiji_L", groups: ["owners"] }],
      ] as [string, Record<string, unknown>][]) {
        const jar: Jar = new Map();
        const r = await sso(jar, email, { claims });
        assert.equal(r.location, "/?sso=unknown", `${email} ${String(value)}`);
        assert.ok(!r.setCookie.some((c) => c.startsWith("payroll_session=")), "no session");
        assert.equal((await signedIn(jar)).status, 401, email);
      }
      assert.equal(await snapshot(), before, "no account was added, re-linked or changed");
      const rows = (await auditRows("auth.login-failed")).filter((e) => /single sign-on: account is linked to another sign-in/.test(e.detail));
      assert.equal(rows.length, failed + 3, "each refusal is in the activity log");
      // The real person still gets in.
      const o: Jar = new Map();
      assert.equal((await sso(o, "owner@example.com", { claims: { sub: owner.oidcSub } })).location, "/");
      assert.equal((await signedIn(o)).body.username, "boss");
    }, value);
  }
});

test("a sign-in that still needs Payroll's two-factor code does not link the account; the first sign-in that completes does", async () => {
  await withAutoCreate(async () => {
    const made = await users.createUser(null, { username: "pending2fa", password: "pending password 1", role: "viewer", notificationEmail: "pending2fa@example.com" });
    const { secret } = await twofactor.beginEnrollment(made.id);
    await twofactor.confirmEnrollment(made.id, twofactor.totp(secret));
    const link = async () => (await users.listUsers({ fresh: true })).find((u) => u.id === made.id)!.oidcSub;
    // Someone else who holds the email at the sign-in service gets as far as the code, and no further: the account is not theirs.
    const x: Jar = new Map();
    assert.equal((await sso(x, "pending2fa@example.com", { claims: { sub: "sub-not-pending" } })).location, "/?sso=2fa");
    assert.equal((await signedIn(x)).status, 401);
    assert.equal(await link(), undefined, "not linked before the code");
    process.env.OIDC_TRUSTED_MFA = "true";
    try {
      const jar: Jar = new Map();
      assert.equal((await sso(jar, "pending2fa@example.com", { claims: { sub: "sub-pending" } })).location, "/");
      assert.equal(await link(), "sub-pending");
      const y: Jar = new Map();
      assert.equal((await sso(y, "pending2fa@example.com", { claims: { sub: "sub-not-pending" } })).location, "/?sso=unknown");
    } finally { delete process.env.OIDC_TRUSTED_MFA; }
    const z: Jar = new Map();
    assert.equal((await sso(z, "pending2fa@example.com", { claims: { sub: "sub-not-pending" } })).location, "/?sso=unknown", "refused before the code is even asked for");
  });
});

// ── Unlink: the person was deleted and made again at the sign-in service ────
test("Unlink passkey sign-in: owners and administrators only, written to the activity log, nobody signed out, and the next passkey sign-in links again", async () => {
  await withAutoCreate(async () => {
    const all = async () => users.listUsers({ fresh: true });
    const byName = async (name: string) => (await all()).find((u) => u.username === name)!;
    /** A signed-in browser for an account that already exists (by its link when it has one). */
    const jarFor = async (name: string, email: string) => {
      const u = await byName(name);
      const jar: Jar = new Map();
      assert.equal((await sso(jar, email, u.oidcSub ? { claims: { sub: u.oidcSub } } : {})).location, "/", name);
      assert.equal((await signedIn(jar)).body.username, name);
      return jar;
    };
    const made = await users.createUser(null, { username: "relink", displayName: "Re Link", password: "relink password 1", role: "manager", notificationEmail: "relink@example.com" });
    const a: Jar = new Map();
    assert.equal((await sso(a, "relink@example.com", { claims: { sub: "sub-relink-old" } })).location, "/");
    const owner = await jarFor("boss", "owner@example.com");
    const admin = await jarFor("ana@example.com", "ana@example.com");
    const manager = await jarFor("mgr", "mgr@example.com");
    const url = `/api/users/${made.id}/unlink-sso`;

    // Settings → Users says linked or not, and never who.
    const listed = await go(owner, "GET", "/api/users");
    assert.equal(listed.status, 200, listed.text);
    const row = (name: string, list = listed) => (list.body as Record<string, unknown>[]).find((u) => u.username === name)!;
    assert.equal(row("relink").passkeyLinked, true);
    assert.equal(row("twin1").passkeyLinked, false);
    for (const u of listed.body as Record<string, unknown>[]) {
      assert.equal(typeof u.passkeyLinked, "boolean");
      assert.equal(u.oidcSub, undefined);
    }
    for (const u of await all()) if (u.oidcSub) assert.ok(!listed.text.includes(u.oidcSub), "no link value in the list");
    const meBefore = await signedIn(a);
    assert.equal(meBefore.body.passkeyLinked, undefined, "the person's own page is as before");

    // The person was deleted and made again at the sign-in service: they come back as someone new and are refused.
    const stuck: Jar = new Map();
    assert.equal((await sso(stuck, "relink@example.com", { claims: { sub: "sub-relink-new" } })).location, "/?sso=unknown");

    // Who may not unlink.
    const before = await byName("relink");
    assert.equal((await go(manager, "POST", url, {})).status, 403, "a manager");
    assert.equal((await go(a, "POST", url, {})).status, 403, "the person themselves, as a manager");
    assert.equal((await go(new Map(), "POST", url, {})).status, 401, "nobody signed in");
    const noHeader = await fetch(base + url, { method: "POST", headers: { Cookie: cookieHeader(owner), "Content-Type": "application/json" }, body: "{}" });
    assert.equal(noHeader.status, 403, "a cross-site post riding on the owner's cookie");
    const bossId = (await byName("boss")).id;
    const onOwner = await go(admin, "POST", `/api/users/${bossId}/unlink-sso`, {});
    assert.equal(onOwner.status, 403, "an administrator on an owner");
    assert.ok((await byName("boss")).oidcSub, "the owner is still linked");
    assert.equal((await byName("relink")).oidcSub, "sub-relink-old", "still linked after every refusal");
    assert.equal((await auditRows("user.unlink-sso")).length, 0);
    assert.equal((await go(owner, "POST", "/api/users/u_nope/unlink-sso", {})).status, 404);

    // An administrator unlinks: no password asked, only the link goes.
    const done = await go(admin, "POST", url, {});
    assert.equal(done.status, 200, done.text);
    assert.deepEqual(done.body, { ok: true, passkeyLinked: false });
    const after = await byName("relink");
    assert.equal(after.oidcSub, undefined);
    assert.equal(after.role, "manager");
    assert.equal(after.active, true);
    assert.equal(after.sessionVersion, before.sessionVersion, "nobody is signed out");
    assert.equal(after.passwordHash, before.passwordHash);
    const rest = (u: Record<string, unknown>) => { const { oidcSub: _o, ...r } = u; return JSON.stringify(r); };
    assert.equal(rest(after as never), rest(before as never), "only the link was removed");
    const meAfter = await signedIn(a);
    assert.equal(meAfter.status, 200, "their open session still works");
    assert.equal(meAfter.text, meBefore.text);
    const rows = await auditRows("user.unlink-sso");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target, `user:${made.id}`);
    assert.match(rows[0].detail, /^relink: passkey sign-in unlinked/);
    assert.doesNotMatch(JSON.stringify(rows[0]), /sub-relink/, "the activity log does not hold the link value");
    assert.equal(row("relink", await go(owner, "GET", "/api/users")).passkeyLinked, false);
    // Again changes nothing and writes nothing.
    assert.equal((await go(owner, "POST", url, {})).status, 200);
    assert.equal((await auditRows("user.unlink-sso")).length, 1);

    // The next passkey sign-in links the account to the person as they are now.
    const b: Jar = new Map();
    assert.equal((await sso(b, "relink@example.com", { claims: { sub: "sub-relink-new" } })).location, "/");
    assert.equal((await signedIn(b)).body.username, "relink");
    const linked = await byName("relink");
    assert.equal(linked.oidcSub, "sub-relink-new");
    assert.equal(linked.role, "manager");
    assert.equal(row("relink", await go(owner, "GET", "/api/users")).passkeyLinked, true);
    // Who they were before no longer gets in.
    assert.equal((await sso(new Map(), "relink@example.com", { claims: { sub: "sub-relink-old" } })).location, "/?sso=unknown");
    assert.equal((await signedIn(a)).status, 200);
  });
});

test("'Sign in with my phone': the dashboard next to the sign-in service, or DASHBOARD_URL, or no button", async () => {
  const { phoneSignInUrl } = await import("../server/oidc");
  const keys = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "DASHBOARD_URL"] as const;
  const was = keys.map((k) => process.env[k]);
  try {
    Object.assign(process.env, { OIDC_ISSUER: "https://id.example.com/", OIDC_CLIENT_ID: "payroll", OIDC_CLIENT_SECRET: "x" });
    delete process.env.DASHBOARD_URL;
    assert.equal(phoneSignInUrl(), "https://dashboard.example.com/phone-sign-in?back=payroll");
    assert.equal((await go(new Map(), "GET", "/api/auth/status")).body.phoneSignIn, phoneSignInUrl());
    process.env.DASHBOARD_URL = "https://home.example.org/";
    assert.equal(phoneSignInUrl(), "https://home.example.org/phone-sign-in?back=payroll");
    process.env.DASHBOARD_URL = "javascript:alert(1)";
    assert.equal(phoneSignInUrl(), "https://dashboard.example.com/phone-sign-in?back=payroll");
    delete process.env.DASHBOARD_URL;
    process.env.OIDC_ISSUER = "https://login.example.com";
    assert.equal(phoneSignInUrl(), null);
    delete process.env.OIDC_ISSUER;
    assert.equal(phoneSignInUrl(), null);
  } finally { keys.forEach((k, i) => { if (was[i] === undefined) delete process.env[k]; else process.env[k] = was[i]; }); }
});
