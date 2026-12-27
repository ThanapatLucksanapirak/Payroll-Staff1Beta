// Single sign-on outcomes. After a round trip to the sign-in service the server
// sends the browser back to "/?sso=<code>"; the sign-in page shows the matching
// line. Shared so the server's tests and the page can't drift apart.
export const SSO_MESSAGES = {
  unknown: "Ask the owner to add you.",
  unverified: "Your email address hasn't been confirmed by the sign-in service yet. Ask the owner.",
  unavailable: "Passkey sign-in is unavailable right now. Try again in a minute, or use your password.",
  failed: "That sign-in didn't work. Try again, or use your password.",
  cancelled: "Sign-in was cancelled.",
  busy: "Too many attempts. Try again in a few minutes.",
} as const;

export type SsoOutcome = keyof typeof SSO_MESSAGES | "2fa";

/**
 * The same lines when password sign-in is switched off on the server (PAYROLL_PASSWORD_LOGIN=off):
 * the passkey is the only way in, so nothing here may point at a password.
 */
export const SSO_MESSAGES_PASSKEY_ONLY: Record<keyof typeof SSO_MESSAGES, string> = {
  ...SSO_MESSAGES,
  unavailable: "Passkey sign-in is unavailable right now. Try again in a minute.",
  failed: "That sign-in didn't work. Try again.",
};

/**
 * The line for an outcome. A code this page doesn't know (an older or newer server, a hand-typed
 * address) still gets the general line: coming back from sign-in and seeing nothing is a dead end.
 */
export const ssoMessage = (code: string | null | undefined, opts: { passwordLogin?: boolean } = {}): string => {
  const lines = opts.passwordLogin === false ? SSO_MESSAGES_PASSKEY_ONLY : SSO_MESSAGES;
  return !code || code === "2fa" ? ""
    : Object.prototype.hasOwnProperty.call(lines, code) ? lines[code as keyof typeof SSO_MESSAGES]
    : lines.failed;
};

/**
 * Under the passkey button. The sign-in service lets only the owners group into Payroll, and it
 * stops everyone else on its own page, with no way back here. So say it before the tap.
 */
export const SSO_OWNERS_ONLY = "Owners only for now. Managers: use your username and password.";
/** Under the passkey button when password sign-in is switched off: the passkey is the only way in. */
export const SSO_PASSKEY_ONLY = "Sign in with your Shijiri passkey. Ask the owner if you need access.";

/** Under "Sign in with my phone": the owner's dashboard shows a QR code, an owner approves it on their phone, and the
 *  device comes back to Payroll's own passkey start. The server says where the dashboard is. */
export const PHONE_SIGNIN_HELP = "An owner scans a code with their phone.";

// ── Sign-in service not answering ────────────────────────────────────────────
// The sign-in service is public now (it used to be Tailscale only). If it does not answer, the browser would wait
// on the sign-in page for a minute and then show its own "can't open the page"
// error. So the page waits a few seconds, stops the page that never came, and
// says what to do. A sign-in service that answers does so in under a second.
export const SSO_REACH_WAIT_MS = 6000;
export const SSO_NEEDS_TAILSCALE = "Passkey sign-in isn't answering right now. Try again, or use your password instead.";
/** The same note when password sign-in is switched off. */
export const SSO_NOT_ANSWERING_PASSKEY_ONLY = "Passkey sign-in isn't answering right now. Try again in a minute.";
/** Under that note: the wait can be wrong on a slow connection, so the next tap is never cut short. */
export const SSO_TRY_AGAIN = "Tap the button to try again.";

/** The few things of the browser window this needs (so it can be tested without a browser). */
export type ReachWindow = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: never): void;
  stop(): void;
  addEventListener(type: "pagehide", fn: () => void): void;
  removeEventListener(type: "pagehide", fn: () => void): void;
};

/**
 * Call right after the browser was sent to the sign-in service. If this page is
 * still here after `waitMs`, the pending page is stopped and `onStuck` runs.
 * Leaving the page in time calls the wait off. Returns a function that calls it off too.
 */
export function giveUpIfStuck(win: ReachWindow, onStuck: () => void, waitMs: number = SSO_REACH_WAIT_MS): () => void {
  let done = false;
  const cancel = () => {
    if (done) return;
    done = true;
    win.clearTimeout(timer as never);
    win.removeEventListener("pagehide", cancel);
  };
  const timer = win.setTimeout(() => {
    if (done) return;
    cancel();
    win.stop();
    onStuck();
  }, waitMs);
  win.addEventListener("pagehide", cancel);
  return cancel;
}
