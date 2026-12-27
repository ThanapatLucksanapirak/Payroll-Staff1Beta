// Live updates for the admin app over Server-Sent Events.
//
// EventSource cannot send an Authorization header, so the admin app first asks
// for a short-lived signed ticket (POST /api/live/ticket, admin session) and
// passes it as ?ticket=… when opening GET /api/live. The ticket only says who is
// connecting: what they may see comes from their account at that moment, and the
// stream ends when it changes (the browser reconnects with the new access).
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import { getAuthSecret } from "./config";
import { currentUser, requestToken, verifyToken } from "./auth";
import { type UserRecord, accessKey, getUser, isAccountant, isAdmin, onAccessChange } from "./users";

export const HEARTBEAT_MS = 25_000;
/**
 * A client whose unsent data grows past this is stalled (asleep laptop, dead
 * tunnel): it is disconnected instead of buffering events in memory forever.
 * EventSource reconnects by itself and reloads the current state.
 */
export const MAX_BUFFERED_BYTES = Math.max(16 * 1024, Number.parseInt(process.env.LIVE_MAX_BUFFER_BYTES || "", 10) || 512 * 1024);
const TICKET_MS = 60_000;

export interface LiveEvent { type: string; siteId?: string; [k: string]: unknown }

/** sites: location ids this client may see (null = all). access: the account's access when it connected. */
interface Client { res: Response; timer: NodeJS.Timeout; userId: string; sites: string[] | null; access: string }
const clients = new Set<Client>();
const listeners = new Set<(e: LiveEvent) => void>();

function drop(c: Client) {
  clearInterval(c.timer);
  clients.delete(c);
  try { c.res.destroy(); } catch { /* already gone */ }
}

/** Write to one client, dropping it when its backlog is too large (backpressure). */
function send(c: Client, msg: string) {
  if (c.res.destroyed || c.res.writableLength > MAX_BUFFERED_BYTES) return drop(c);
  try { c.res.write(msg); } catch { return drop(c); }
  if (c.res.writableLength > MAX_BUFFERED_BYTES) drop(c);
}

/** End a stream cleanly. The browser asks for a new ticket and reconnects, if it still may. */
function end(c: Client) {
  clearInterval(c.timer);
  clients.delete(c);
  try { c.res.end(); } catch { /* already gone */ }
}

onAccessChange((userId) => { for (const c of [...clients]) if (c.userId === userId) end(c); });

/** End a stream whose account no longer has the access it connected with. */
async function checkClient(c: Client) {
  let user: UserRecord | null;
  try { user = await getUser(c.userId); } catch { return; } // database unreachable: look again at the next check
  if (clients.has(c) && (!user || accessKey(user) !== c.access)) end(c);
}

/**
 * Check every stream against its account now. Each stream also does this at every
 * heartbeat, for changes made outside this process (command line, a restore).
 */
export async function checkLiveAccess() { await Promise.all([...clients].map(checkClient)); }

/**
 * Send an event to every connected admin app (and in-process listeners). People
 * limited to some locations only get events that name one of theirs: one without
 * a location could tell them about the others.
 */
export function broadcast(event: LiveEvent) {
  const msg = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const c of [...clients]) {
    if (c.sites && !(event.siteId && c.sites.includes(event.siteId))) continue;
    send(c, msg);
  }
  for (const l of listeners) {
    try { l(event); } catch { /* ignore */ }
  }
}

export function onLiveEvent(fn: (e: LiveEvent) => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function liveClientCount() { return clients.size; }

/** Close every stream (server shutdown), so the HTTP server can stop promptly. */
export function endLiveStreams() {
  for (const c of [...clients]) end(c);
}

const sign = (payload: string) => createHmac("sha256", getAuthSecret()).update(`live:${payload}`).digest("base64url");

export function issueLiveTicket(user: Pick<UserRecord, "id" | "sessionVersion">): { ticket: string; expiresAt: number } {
  const expiresAt = Date.now() + TICKET_MS;
  const payload = Buffer.from(JSON.stringify({ p: "live", exp: expiresAt, u: user.id, v: user.sessionVersion })).toString("base64url");
  return { ticket: `${payload}.${sign(payload)}`, expiresAt };
}

/** The account a ticket is for, as it is now, or null when the ticket isn't valid (or they've been signed out since). */
export async function liveTicketUser(ticket: string | undefined): Promise<UserRecord | null> {
  const [payload, sig] = (ticket ?? "").split(".");
  if (!payload || !sig) return null;
  const a = Buffer.from(sig), b = Buffer.from(sign(payload));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let data: any;
  try { data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return null; }
  if (data.p !== "live" || typeof data.exp !== "number" || data.exp <= Date.now()) return null;
  const user = await getUser(String(data.u));
  return user && user.active && user.sessionVersion === data.v ? user : null;
}

const userSites = (u: UserRecord) => (isAdmin(u) || !u.siteIds.length ? null : u.siteIds);

type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

/**
 * Registers POST /api/live/ticket (admin session) and GET /api/live.
 * GET /api/live must be listed as public in the global auth middleware: it
 * checks the ticket (or an admin bearer token) itself.
 */
export function registerLiveRoutes(app: Express) {
  app.post("/api/live/ticket", h(async (_req, res) => {
    res.json(issueLiveTicket(currentUser(res)!)); // signed in: the auth middleware runs first
  }));

  app.get("/api/live", h(async (req, res) => {
    const ticket = typeof req.query.ticket === "string" ? req.query.ticket : undefined;
    // A ticket, or the signed-in session (cookie or bearer token).
    const user = (await liveTicketUser(ticket)) ?? (await verifyToken(requestToken(req)))?.user;
    if (!user) return res.status(401).json({ error: "This live connection has expired. Reconnecting…" });
    // Accountants only see published payroll: never the live time clock.
    if (isAccountant(user)) return res.status(403).json({ error: "Accountant accounts can only see published payroll." });

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no"); // nginx / some proxies: do not buffer
    res.flushHeaders?.();
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true);

    res.write(`retry: 3000\n\n`);
    res.write(`event: hello\ndata: ${JSON.stringify({ type: "hello", at: new Date().toISOString() })}\n\n`);
    const client: Client = {
      res, userId: user.id, sites: userSites(user), access: accessKey(user),
      timer: setInterval(() => { send(client, `: ping ${Date.now()}\n\n`); void checkClient(client); }, HEARTBEAT_MS),
    };
    client.timer.unref?.();
    clients.add(client);
    void checkClient(client); // in case it changed while connecting
    const done = () => { clearInterval(client.timer); clients.delete(client); };
    req.on("close", done);
    res.on("error", done);
  }));
}
