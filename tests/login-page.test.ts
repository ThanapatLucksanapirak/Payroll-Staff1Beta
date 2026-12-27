// The sign-in page: a "Show" button big enough to hit, an honest line about who
// the passkey button is for, and a message for every way single sign-on can come back.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SSO_MESSAGES, SSO_NOT_ANSWERING_PASSKEY_ONLY, SSO_OWNERS_ONLY, SSO_PASSKEY_ONLY, ssoMessage } from "../shared/sso";

const page = fs.readFileSync(path.join(import.meta.dirname, "..", "client", "src", "pages", "Login.tsx"), "utf8");

test("the password Show button is at least 44 by 44 (it sits inside the field, where a miss lands in the field)", () => {
  const button = page.split("\n").find((line) => line.includes('data-testid="button-show-password"')) ?? "";
  assert.ok(button, "the Show button is there");
  const cls = button.match(/className="([^"]*)"/)?.[1].split(/\s+/) ?? [];
  // Tailwind: h-11 and min-w-11 are 44px. The field is h-12 (48px), so 2px (0.5) from its top and right edge.
  assert.ok(cls.includes("h-11"), "44px tall");
  assert.ok(cls.includes("min-w-11"), "at least 44px wide");
  assert.ok(cls.includes("top-0.5") && cls.includes("right-0.5"), "inside the 48px field");
  assert.ok(!cls.includes("h-9"), "no longer 36px tall");
  assert.ok(cls.includes("text-[13px]"), "the text keeps its size");
  // The typed password must not run under the button.
  assert.match(page, /id="pw"[^>]*pr-\[68px\]/);
});

test("the passkey button says who it is for, so a manager doesn't walk into a dead end", () => {
  assert.equal(SSO_OWNERS_ONLY, "Owners only for now. Managers: use your username and password.");
  assert.ok(page.includes('data-testid="text-sso-owners-only">{SSO_OWNERS_ONLY}<'));
  // The shared helper line stays word for word, and comes first.
  const helper = page.indexOf("Your Shijiri sign-in. Uses Face ID, Touch ID or your phone.");
  assert.ok(helper > 0);
  assert.ok(page.indexOf("text-sso-owners-only") > helper);
});

test("every way back from single sign-on gets a message, also a code this page doesn't know", () => {
  for (const code of Object.keys(SSO_MESSAGES)) assert.ok(ssoMessage(code).length > 10, code);
  assert.equal(ssoMessage("denied"), SSO_MESSAGES.failed);
  assert.equal(ssoMessage("something-new"), SSO_MESSAGES.failed);
  assert.equal(ssoMessage("__proto__"), SSO_MESSAGES.failed);
  // Nothing came back: nothing is said. "2fa" is not an error either (the page goes on to the code step).
  assert.equal(ssoMessage(""), "");
  assert.equal(ssoMessage(null), "");
  assert.equal(ssoMessage(undefined), "");
  assert.equal(ssoMessage("2fa"), "");
});

test("the sign-in page's viewport tag does not forbid zooming", () => {
  const html = fs.readFileSync(path.join(import.meta.dirname, "..", "client", "index.html"), "utf8");
  const viewport = html.match(/<meta name="viewport" content="([^"]*)"/)?.[1] ?? "";
  assert.match(viewport, /width=device-width/);
  assert.match(viewport, /initial-scale=1/);
  assert.doesNotMatch(viewport, /maximum-scale|user-scalable/);
});

test("the passkey button wears the shared Shijiri passkey mark (a person with a key), not a plain key", () => {
  assert.doesNotMatch(page, /KeyRound/);
  const start = page.indexOf('href="/api/auth/oidc/start"');
  const link = page.slice(start, page.indexOf("</a>", start));
  assert.ok(link.includes("Sign in with passkey"));
  assert.ok(link.includes("<PasskeyIcon "), "the mark sits in the passkey link");
  // The same drawing as Mission Control's #passkey symbol.
  assert.ok(page.includes('<circle cx="9" cy="7.5" r="3.5" /><path d="M3 19.5c.5-3.6 2.9-5.5 6-5.5 1.4 0 2.6.3 3.6 1" /><circle cx="17.5" cy="12.5" r="2.5" /><path d="M17.5 15v5l1.5-1.2M17.5 17.5l1.5-1" />'));
});

test("buttons grow with their words instead of clipping them, and the two staff links stack when narrow", () => {
  const outline = page.match(/const outlineCls = "([^"]*)"/)?.[1].split(/\s+/) ?? [];
  assert.ok(outline.includes("py-2") && outline.includes("text-center"));
  assert.ok(!outline.some((c) => /^h-\d/.test(c)), "no fixed height on the shared outline look");
  for (const id of ["link-sso", "link-kiosk", "link-portal"]) {
    const line = page.split("\n").filter((l) => l.includes(`data-testid="${id}"`) || l.includes("outlineCls} min-h-")).join("\n");
    assert.match(line, /min-h-1[12]/, id);
  }
  assert.doesNotMatch(page, /"flex h-1[12] /, "no outline link keeps a fixed height");
  const submit = page.split("\n").find((l) => l.includes('data-testid="button-login"')) ?? "";
  assert.match(submit, /h-auto min-h-12 /);
  assert.match(submit, /whitespace-normal/);
  assert.ok(page.includes('className="grid grid-cols-1 gap-2.5 [@media(min-width:20em)]:grid-cols-2"'));
});

test("the footer sits in the form's column while the page is stacked", () => {
  const footer = page.split("\n").find((l) => l.includes('data-testid="login-footer"')) ?? "";
  assert.match(footer, /mx-auto /);
  assert.match(footer, / max-w-\[380px\] /);
  assert.match(footer, /min-\[861px\]:max-w-none/);
});

test("fields, outline buttons and the checkbox have an edge you can see (3:1 or better)", () => {
  assert.match(page, /const fieldCls = "[^"]*\bborder-control\b[^"]*hover:border-control/);
  assert.match(page, /const outlineCls = "[^"]*\bborder border-control\b/);
  assert.match(page, /<Checkbox className="[^"]*\bborder-control\b/);
  assert.doesNotMatch(page, /border-input/);
  const css = fs.readFileSync(path.join(import.meta.dirname, "..", "client", "src", "index.css"), "utf8");
  const tokens = [...css.matchAll(/--control-border:\s*(\d+) (\d+)% (\d+)%/g)].map((m) => m.slice(1).map(Number));
  assert.equal(tokens.length, 2, "one for light, one for dark");
  const lum = ([h, s, l]: number[]) => {
    const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
    const f = (n: number) => { const k = (n + h / 30) % 12; const c = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(0) + 0.7152 * f(8) + 0.0722 * f(4);
  };
  const ratio = (x: number[], y: number[]) => { const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05); };
  // Light: on the white field. Dark: on the card (#1e1b19) and on the page behind it (#131110).
  assert.ok(ratio(tokens[0], [0, 0, 100]) >= 3, `light ${ratio(tokens[0], [0, 0, 100]).toFixed(2)}`);
  assert.ok(ratio(tokens[1], [25, 6, 11]) >= 3, `dark on card ${ratio(tokens[1], [25, 6, 11]).toFixed(2)}`);
  assert.ok(ratio(tokens[1], [25, 8, 7]) >= 3, `dark on page ${ratio(tokens[1], [25, 8, 7]).toFixed(2)}`);
});

test("'Keep me signed in' is one 44px target: the label wraps the box and is 44px tall", () => {
  const label = page.split("\n").find((l) => l.includes('data-testid="label-remember"')) ?? "";
  assert.match(label, /^\s*<label className="[^"]*\bmin-h-11\b/);
  assert.ok(page.indexOf('data-testid="checkbox-remember"') > page.indexOf('data-testid="label-remember"'));
});

test("the sign-in page does not show a server command to everyone", () => {
  assert.doesNotMatch(page, /sudo |reset-password/);
  assert.ok(page.includes(">Forgot it? Ask an owner to reset your password.</p>"));
  // The command for a sole owner stays in the server guide.
  const guide = fs.readFileSync(path.join(import.meta.dirname, "..", "deploy", "README.md"), "utf8");
  assert.ok(guide.includes("sudo payroll admin reset-password"));
});

// ── Password sign-in switched off on the server (PAYROLL_PASSWORD_LOGIN=off) ──
// The page is drawn for real here (no browser needed), so "no password field" is what a person gets, not what the source says.
async function draw(props: { sso?: boolean; passwordLogin?: boolean; setupRequired?: boolean; phoneSignIn?: string | null }) {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  // The test runner compiles JSX the old way (React.createElement); the app's own build doesn't need this.
  (globalThis as { React?: unknown }).React ??= React;
  const { LoginPage } = await import("../client/src/pages/Login");
  return renderToStaticMarkup(React.createElement(LoginPage, { appName: "Shijiri Payroll", setupRequired: props.setupRequired ?? false, sso: props.sso, passwordLogin: props.passwordLogin, phoneSignIn: props.phoneSignIn, onDone: () => {} }));
}

test("password sign-in off: the page shows only 'Sign in with passkey', with no username or password field", async () => {
  const html = await draw({ sso: true, passwordLogin: false });
  assert.equal(SSO_PASSKEY_ONLY, "Sign in with your Shijiri passkey. Ask the owner if you need access.");
  assert.ok(html.includes("Sign in with passkey"));
  assert.ok(html.includes('href="/api/auth/oidc/start"'));
  assert.ok(html.includes(SSO_PASSKEY_ONLY));
  assert.doesNotMatch(html, /<input/i, "no field of any kind");
  assert.doesNotMatch(html, /<form/i);
  assert.doesNotMatch(html, /type="password"|input-password|input-username|button-login|checkbox-remember|button-show-password/);
  assert.doesNotMatch(html, /password/i, "the word is not on the page at all");
  assert.doesNotMatch(html, /Username|Keep me signed in|Forgot it/);
  assert.ok(!html.includes(SSO_OWNERS_ONLY), "the 'Managers: use your username and password' line is gone");
  assert.doesNotMatch(html, /Owners only/);
  assert.doesNotMatch(html, />or</, "no 'or' divider with nothing above it");
  // The staff links stay.
  assert.ok(html.includes('href="/kiosk"') && html.includes('href="/me"'));
});

test("password sign-in on (the default): the page is as before, fields and all", async () => {
  for (const props of [{ sso: true }, { sso: true, passwordLogin: true }]) {
    const html = await draw(props);
    assert.match(html, /data-testid="input-username"/);
    assert.match(html, /type="password"/);
    assert.match(html, /data-testid="button-login"/);
    assert.ok(html.includes("Sign in with passkey"));
    assert.ok(html.includes("Owners only for now. Managers: use your username and password."));
    assert.ok(!html.includes(SSO_PASSKEY_ONLY));
  }
  // No single sign-on: only username and password, whatever the flag says (the server never sends false then).
  const plain = await draw({ sso: false, passwordLogin: false });
  assert.match(plain, /type="password"/);
  assert.ok(!plain.includes("Sign in with passkey"));
});

test("password sign-in off: first-run setup keeps its form (there is no account for a passkey to match yet)", async () => {
  const html = await draw({ sso: true, passwordLogin: false, setupRequired: true });
  assert.match(html, /data-testid="input-setup-code"/);
  assert.match(html, /type="password"/);
});

test("password sign-in off: no message coming back from single sign-on points at a password", () => {
  for (const code of [...Object.keys(SSO_MESSAGES), "denied", "something-new"]) {
    const line = ssoMessage(code, { passwordLogin: false });
    assert.ok(line.length > 10, code);
    assert.doesNotMatch(line, /password/i, code);
  }
  assert.doesNotMatch(SSO_NOT_ANSWERING_PASSKEY_ONLY, /password/i);
  assert.equal(ssoMessage("2fa", { passwordLogin: false }), "");
  // With passwords on the lines are unchanged.
  assert.equal(ssoMessage("failed"), SSO_MESSAGES.failed);
  assert.equal(ssoMessage("failed", { passwordLogin: true }), SSO_MESSAGES.failed);
  assert.equal(ssoMessage("unknown", { passwordLogin: false }), SSO_MESSAGES.unknown);
});

test("'Sign in with my phone' sits under the passkey button and goes where the server says", async () => {
  const phoneSignIn = "https://dashboard.example.com/phone-sign-in?back=payroll";
  for (const props of [{ sso: true, phoneSignIn }, { sso: true, passwordLogin: false, phoneSignIn }]) {
    const html = await draw(props);
    const link = html.match(/<a [^>]*data-testid="link-phone-signin"[^>]*>(.*?)<\/a>/)?.[0] ?? "";
    assert.ok(link.includes(`href="${phoneSignIn}"`) && link.includes("Sign in with my phone"), link);
    assert.doesNotMatch(link, /target=/, "a full page load in the same tab");
    assert.ok(html.includes("An owner scans a code with their phone."));
    assert.ok(html.indexOf('data-testid="link-sso"') < html.indexOf('data-testid="link-phone-signin"'));
    assert.ok(html.indexOf('data-testid="link-phone-signin"') < html.indexOf('data-testid="link-kiosk"'));
  }
  for (const props of [{ sso: true }, { sso: true, phoneSignIn: null }, { sso: false, phoneSignIn }, { sso: true, setupRequired: true, phoneSignIn }])
    assert.ok(!(await draw(props)).includes("phone-sign"), JSON.stringify(props));
});
