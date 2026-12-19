// The sign-in page: a "Show" button big enough to hit, an honest line about who
// the passkey button is for, and a message for every way single sign-on can come back.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SSO_MESSAGES, SSO_OWNERS_ONLY, ssoMessage } from "../shared/sso";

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
  const helper = page.indexOf("Your Shijiri sign-in. Uses Face ID, Touch ID or your phone. Works only on the Shijiri network.");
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
