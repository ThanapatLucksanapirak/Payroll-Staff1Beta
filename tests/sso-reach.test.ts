// "Sign in with passkey" off Tailscale: the sign-in service can't be reached,
// so the page stops waiting after a few seconds and says what to do, instead
// of leaving the browser to show its own "can't open the page" error.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SSO_NEEDS_TAILSCALE, SSO_REACH_WAIT_MS, SSO_TRY_AGAIN, giveUpIfStuck } from "../shared/sso";

/** A stand-in browser window: timers run by hand, and it records stop(). */
function fakeWindow() {
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const listeners = new Map<string, Set<() => void>>();
  let now = 0;
  const win = {
    stops: 0,
    setTimeout(fn: () => void, ms: number) { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
    stop() { win.stops++; },
    addEventListener(type: string, fn: () => void) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(fn); },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
    },
    fire(type: string) { for (const fn of [...(listeners.get(type) ?? [])]) fn(); },
    pending: () => timers.size,
    listening: (type: string) => listeners.get(type)?.size ?? 0,
  };
  return win;
}

test("the words name Tailscale and the other way in", () => {
  assert.equal(SSO_NEEDS_TAILSCALE, "Connect this device to Tailscale to use passkey sign-in, or use your password instead.");
  assert.equal(SSO_TRY_AGAIN, "Tailscale is on? Tap the button again.");
});

test("the wait is long enough for Tailscale to wake up and short enough that nobody sits on a blank page", () => {
  assert.ok(SSO_REACH_WAIT_MS >= 4000 && SSO_REACH_WAIT_MS <= 10000);
});

test("still on the page after the wait: stop the page that never came, then say so, once", () => {
  const win = fakeWindow();
  let stuck = 0;
  giveUpIfStuck(win, () => { assert.equal(win.stops, 1, "stopped before the note is shown"); stuck++; });
  win.advance(SSO_REACH_WAIT_MS - 1);
  assert.equal(win.stops, 0);
  assert.equal(stuck, 0);
  win.advance(1);
  assert.equal(win.stops, 1);
  assert.equal(stuck, 1);
  win.advance(SSO_REACH_WAIT_MS * 5);
  assert.equal(stuck, 1);
  assert.equal(win.pending(), 0);
  assert.equal(win.listening("pagehide"), 0);
});

test("the page is left in time (the sign-in service answered): nothing is stopped, nothing is said", () => {
  const win = fakeWindow();
  let stuck = 0;
  giveUpIfStuck(win, () => stuck++);
  win.advance(300);
  win.fire("pagehide");
  win.advance(SSO_REACH_WAIT_MS * 2);
  assert.equal(win.stops, 0);
  assert.equal(stuck, 0);
  assert.equal(win.pending(), 0);
});

test("the returned function calls the wait off", () => {
  const win = fakeWindow();
  let stuck = 0;
  const cancel = giveUpIfStuck(win, () => stuck++, 50);
  cancel();
  cancel();
  win.advance(1000);
  assert.equal(win.stops, 0);
  assert.equal(stuck, 0);
  assert.equal(win.listening("pagehide"), 0);
});

test("the sign-in page uses it: the note replaces the helper line, and only the first tap is cut short", () => {
  const page = fs.readFileSync(path.join(import.meta.dirname, "..", "client", "src", "pages", "Login.tsx"), "utf8");
  assert.match(page, /giveUpIfStuck\(window,/);
  assert.match(page, /SSO_NEEDS_TAILSCALE/);
  assert.match(page, /SSO_TRY_AGAIN/);
  assert.match(page, /data-testid="text-sso-unreachable"/);
  assert.match(page, /role="alert"[^>]*data-testid="text-sso-unreachable"/);
  // The helper line stays word for word (the same words in every Shijiri app).
  assert.ok(page.includes("Your Shijiri sign-in. Uses Face ID, Touch ID or your phone. Works only on the Shijiri network."));
});
