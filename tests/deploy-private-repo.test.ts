// Updates keep working when the GitHub repository is private: the updater tells a
// refused login apart from a network problem, `payroll github token` only saves a
// token GitHub accepts, and the kiosk's Android app is fetched from the
// android-apk branch with the same access (no public download link needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const deploy = path.join(import.meta.dirname, "..", "deploy");
const common = path.join(deploy, "lib", "common.sh");

function bash(script: string, env: Record<string, string> = {}) {
  return spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env } });
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });

test("repo_access_problem: refused logins are 'auth', connection trouble is 'network'", () => {
  const cases: Array<[string, string]> = [
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", "auth"],
    ["remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/a/b.git/'", "auth"],
    ["remote: Repository not found.\nfatal: repository 'https://github.com/a/b.git/' not found", "auth"],
    ["git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", "auth"],
    ["ERROR: Repository not found.\nfatal: Could not read from remote repository.", "auth"],
    ["fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com", "network"],
    ["fatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com port 443", "network"],
    ["fatal: something else entirely", ""],
  ];
  for (const [err, want] of cases) {
    const r = bash(`source "${common}"; repo_access_problem "$ERR"`, { ERR: err });
    assert.equal(r.stdout.trim(), want, err);
  }
});

test("ssh_to_https and github_slug understand every GitHub URL form", () => {
  const r = bash(`source "${common}"
    ssh_to_https git@github.com:Acme/Pay-Roll.git
    ssh_to_https ssh://git@github.com/Acme/Pay-Roll
    ssh_to_https https://github.com/Acme/Pay-Roll.git
    github_slug https://github.com/Acme/Pay-Roll.git
    github_slug https://tok@github.com/Acme/Pay-Roll
    github_slug git@github.com:Acme/Pay-Roll.git
    github_slug https://gitlab.com/Acme/Pay-Roll.git; echo "[end]"`);
  assert.deepEqual(r.stdout.trim().split("\n"), [
    "https://github.com/Acme/Pay-Roll.git",
    "https://github.com/Acme/Pay-Roll.git",
    "https://github.com/Acme/Pay-Roll.git",
    "Acme/Pay-Roll", "Acme/Pay-Roll", "Acme/Pay-Roll",
    "[end]",
  ]);
});

test("sync_kiosk_apk copies the APK from the android-apk branch, only when it changed, and never fails the update", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-apk-"));
  try {
    const origin = path.join(tmp, "origin");
    fs.mkdirSync(origin);
    git(origin, "init", "-q");
    fs.writeFileSync(path.join(origin, "README.md"), "app\n");
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "app");
    const root = path.join(tmp, "opt");
    fs.mkdirSync(root);
    git(tmp, "clone", "-q", "--bare", origin, path.join(root, "repo"));
    const sync = () => bash(`source "${common}"; sync_kiosk_apk; echo "rc=$?"`, { PAYROLL_ROOT: root, PAYROLL_ETC: path.join(tmp, "etc") });
    const apk = path.join(root, "kiosk-app", "time-clock.apk");

    // No branch yet: nothing happens, no error.
    let r = sync();
    assert.match(r.stdout, /rc=0/);
    assert.equal(fs.existsSync(apk), false);

    // Published (what the workflow does): one commit holding time-clock.apk.
    git(origin, "checkout", "-q", "--orphan", "android-apk");
    git(origin, "rm", "-rq", "--cached", ".");
    fs.rmSync(path.join(origin, "README.md"));
    fs.writeFileSync(path.join(origin, "time-clock.apk"), "PK\x03\x04version-1");
    git(origin, "add", "time-clock.apk");
    git(origin, "commit", "-qm", "apk 1");
    r = sync();
    assert.match(r.stdout, /Android app for the kiosk download button: updated/);
    assert.equal(fs.readFileSync(apk, "latin1"), "PK\x03\x04version-1");
    assert.equal((fs.statSync(apk).mode & 0o777).toString(8), "644", "readable by the app's user");

    // Unchanged: quiet.
    r = sync();
    assert.doesNotMatch(r.stdout, /updated/);

    // Not a zip (a broken push): the good copy stays.
    fs.writeFileSync(path.join(origin, "time-clock.apk"), "<html>oops</html>");
    git(origin, "commit", "-qam", "broken");
    r = sync();
    assert.match(r.stdout, /rc=0/);
    assert.equal(fs.readFileSync(apk, "latin1"), "PK\x03\x04version-1");
    assert.deepEqual(fs.readdirSync(path.join(root, "kiosk-app")).filter((f) => f.startsWith(".apk.")), [], "no temp files left");

    // A new version replaces it.
    fs.writeFileSync(path.join(origin, "time-clock.apk"), "PK\x03\x04version-2");
    git(origin, "commit", "-qam", "apk 2");
    sync();
    assert.equal(fs.readFileSync(apk, "latin1"), "PK\x03\x04version-2");

    // Origin unreachable: still rc=0 and the file is kept.
    fs.rmSync(origin, { recursive: true, force: true });
    r = sync();
    assert.match(r.stdout, /rc=0/);
    assert.equal(fs.readFileSync(apk, "latin1"), "PK\x03\x04version-2");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/**
 * Run payroll's github functions in a sandbox with stand-in git and curl.
 * git: "anonymous" accepts any token (a public repository), "strict" only good-token.
 * api: how api.github.com answers for good-token; every other token gets 401.
 * visibility: what an anonymous look at the repository says.
 */
function githubCli(opts: { env: string; token?: string; script: string; git: "anonymous" | "strict"; api?: "signed-in" | "anonymous" | "no-repo"; visibility?: "public" | "private" }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-tok-"));
  const etc = path.join(tmp, "etc");
  fs.mkdirSync(etc);
  fs.writeFileSync(path.join(etc, "payroll.env"), opts.env);
  if (opts.token !== undefined) fs.writeFileSync(path.join(etc, "github-token"), opts.token, { mode: 0o600 });
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/bash
for a in "$@"; do [[ "$a" == *good-token* || "$a" == *bogus* ]] && { echo "token in argv" >&2; exit 99; }; done
want="Authorization: Basic $(printf 'x-access-token:good-token' | base64 -w0)"
if [[ "${opts.git}" == anonymous || "$GIT_CONFIG_VALUE_0" == "$want" ]]; then echo "abc refs/heads/main"; exit 0; fi
echo "remote: Invalid username or token." >&2; echo "fatal: Authentication failed" >&2; exit 128
`, { mode: 0o755 });
  const api = opts.api ?? "signed-in";
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/bash
for a in "$@"; do [[ "$a" == *good-token* || "$a" == *bogus* ]] && { echo "token in argv" >&2; exit 99; }; done
if [[ " $* " == *" -K - "* ]]; then
  cfg="$(cat)"
  if [[ "$cfg" == *"Bearer good-token"* ]]; then
    case "${api}" in
      signed-in) printf 'HTTP/2 200\\r\\nx-ratelimit-limit: 5000\\r\\n\\r\\n' ;;
      no-repo)   printf 'HTTP/2 404\\r\\nx-ratelimit-limit: 5000\\r\\n\\r\\n' ;;
      anonymous) printf 'HTTP/2 200\\r\\nx-ratelimit-limit: 60\\r\\n\\r\\n' ;;
    esac
  else printf 'HTTP/2 401\\r\\nx-ratelimit-limit: 60\\r\\n\\r\\n'; fi
  exit 0
fi
printf '${(opts.visibility ?? "public") === "public" ? 200 : 404}'
`, { mode: 0o755 });
  const r = bash(`source "${common}"
    eval "$(sed -n '/^repo_auth_kind()/,/^main()/p' "${path.join(deploy, "payroll")}" | sed '$d')"
    row() { echo "$1: $2"; }; bad() { echo "! $*"; }; fix() { echo "  $*"; }
    ${opts.script}`, { PAYROLL_ETC: etc, PAYROLL_ROOT: path.join(tmp, "opt"), PATH: `${bin}:${process.env.PATH}` });
  const read = (f: string) => fs.readFileSync(path.join(etc, f), "utf8");
  const leftovers = fs.readdirSync(etc).filter((f) => f.startsWith(".github-token."));
  const mode = fs.existsSync(path.join(etc, "github-token")) ? (fs.statSync(path.join(etc, "github-token")).mode & 0o777).toString(8) : "";
  const tokenFile = (() => { try { return read("github-token"); } catch { return null; } })();
  const env = read("payroll.env");
  fs.rmSync(tmp, { recursive: true, force: true });
  return { ...r, env, leftovers, mode, tokenFile };
}
const PUBLIC_ENV = "REPO_URL=https://github.com/acme/payroll.git\nBRANCH=main\n";

test("payroll github token: GitHub rejecting the token changes nothing", () => {
  const r = githubCli({ env: PUBLIC_ENV, token: "old-token\n", git: "strict", script: "echo bogus-token | cmd_github_token --stdin" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /GitHub rejected that token .* Nothing was changed/);
  assert.equal(r.tokenFile, "old-token\n", "the old token is untouched");
  assert.deepEqual(r.leftovers, [], "the rejected token isn't left on disk");
});

test("payroll github token: a bogus token is refused on a PUBLIC repository too (git alone would accept it)", () => {
  const r = githubCli({ env: PUBLIC_ENV, token: "old-token\n", git: "anonymous", visibility: "public", script: "echo bogus-token | cmd_github_token --stdin" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /GitHub rejected that token/);
  assert.doesNotMatch(r.stdout, /Token saved/);
  assert.equal(r.tokenFile, "old-token\n");
  assert.deepEqual(r.leftovers, []);
});

test("payroll github token: an answer that isn't a signed-in one (header dropped on the way) doesn't count as proof", () => {
  const r = githubCli({ env: PUBLIC_ENV, git: "anonymous", api: "anonymous", script: "echo good-token | cmd_github_token --stdin" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Could not check the token with GitHub/);
  assert.equal(r.tokenFile, null);
});

test("payroll github token: a valid token that can't see the repository is refused", () => {
  const r = githubCli({ env: PUBLIC_ENV, git: "strict", api: "no-repo", visibility: "private", script: "echo good-token | cmd_github_token --stdin" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /valid but can't see acme\/payroll/);
  assert.equal(r.tokenFile, null);
});

test("payroll github token: a good token is saved root-only, an SSH address becomes HTTPS, and a public repo gets an honest warning", () => {
  const r = githubCli({ env: "REPO_URL=git@github.com:acme/payroll.git\nBRANCH=main\n", git: "strict", visibility: "public", script: "printf ' good-token \\n' | cmd_github_token --stdin" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Token saved/);
  assert.match(r.stderr, /can't show whether the token may read it once private/);
  assert.equal(r.tokenFile, "good-token\n");
  assert.equal(r.mode, "600");
  assert.match(r.env, /^REPO_URL=https:\/\/github\.com\/acme\/payroll\.git$/m);
});

test("payroll github status never says a bad stored token works, even while the repository is public", () => {
  const bad = githubCli({ env: PUBLIC_ENV, token: "bogus-token\n", git: "anonymous", visibility: "public", script: "cmd_github_status" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /GitHub rejects the stored token/);
  assert.doesNotMatch(bad.stdout, /can download updates, and GitHub accepts/);

  const good = githubCli({ env: PUBLIC_ENV, token: "good-token\n", git: "anonymous", visibility: "public", script: "cmd_github_status" });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /GitHub accepts its token/);
  assert.match(good.stderr, /Check the token lists acme\/payroll/);

  const none = githubCli({ env: PUBLIC_ENV, git: "anonymous", visibility: "public", script: "cmd_github_status" });
  assert.equal(none.status, 0);
  assert.match(none.stdout, /while the repository is public/);
  assert.match(none.stderr, /no access of its own/);

  const priv = githubCli({ env: PUBLIC_ENV, token: "bogus-token\n", git: "strict", visibility: "private", script: "cmd_github_status" });
  assert.notEqual(priv.status, 0);
  assert.match(priv.stdout, /GitHub refuses access/);
});
