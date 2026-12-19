// Single sign-on outcomes. After a round trip to the sign-in service the server
// sends the browser back to "/?sso=<code>"; the sign-in page shows the matching
// line. Shared so the server's tests and the page can't drift apart.
export const SSO_MESSAGES = {
  unknown: "Ask the owner to add you.",
  unverified: "Your email address hasn't been confirmed by the sign-in service yet. Ask the owner.",
  unavailable: "Sign-in with a passkey is unavailable right now. Try again in a minute, or use your password.",
  failed: "That sign-in didn't work. Try again, or use your password.",
  cancelled: "Sign-in was cancelled.",
  busy: "Too many attempts. Try again in a few minutes.",
} as const;

export type SsoOutcome = keyof typeof SSO_MESSAGES | "2fa";

export const ssoMessage = (code: string | null | undefined): string =>
  code && Object.prototype.hasOwnProperty.call(SSO_MESSAGES, code) ? SSO_MESSAGES[code as keyof typeof SSO_MESSAGES] : "";
