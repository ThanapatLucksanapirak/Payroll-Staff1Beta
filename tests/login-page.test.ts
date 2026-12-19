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
