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

test("payroll github token keeps nothing when GitHub refuses the token", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-tok-"));
  try {
    const etc = path.join(tmp, "etc");
    fs.mkdirSync(etc);
    fs.writeFileSync(path.join(etc, "payroll.env"), "REPO_URL=https://github.com/acme/payroll.git\nBRANCH=main\n");
    fs.writeFileSync(path.join(etc, "github-token"), "old-token\n");
    // Stand-in for git: refuses every token, like GitHub does for a bad one.
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho \"remote: Invalid username or token.\" >&2\necho \"fatal: Authentication failed for 'https://github.com/acme/payroll.git/'\" >&2\nexit 128\n", { mode: 0o755 });
    const r = bash(`source "${common}"
      eval "$(sed -n '/^repo_auth_kind()/,/^main()/p' "${path.join(deploy, "payroll")}" | sed '$d')"
      row() { echo "$1: $2"; }; bad() { echo "! $*"; }
      echo bad-token | cmd_github_token --stdin`, { PAYROLL_ETC: etc, PAYROLL_ROOT: path.join(tmp, "opt"), PATH: `${bin}:${process.env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /did not accept that token for acme\/payroll\. Nothing was changed/);
    assert.equal(fs.readFileSync(path.join(etc, "github-token"), "utf8"), "old-token\n", "the old token is untouched");
    assert.deepEqual(fs.readdirSync(etc).filter((f) => f.startsWith(".github-token.")), [], "the rejected token isn't left on disk");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("payroll github token saves an accepted token (root-only) and switches an SSH address to HTTPS", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-tok-"));
  try {
    const etc = path.join(tmp, "etc");
    fs.mkdirSync(etc);
    fs.writeFileSync(path.join(etc, "payroll.env"), "REPO_URL=git@github.com:acme/payroll.git\nBRANCH=main\n");
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    // git accepts only the right token (sent as a header in the environment, never in argv).
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/bash
for a in "$@"; do [[ "$a" == *good-token* ]] && { echo "token in argv" >&2; exit 99; }; done
want="Authorization: Basic $(printf 'x-access-token:good-token' | base64 -w0)"
[[ "$GIT_CONFIG_VALUE_0" == "$want" ]] && { echo "abc refs/heads/main"; exit 0; }
echo "fatal: Authentication failed" >&2; exit 128
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "curl"), "#!/bin/sh\nprintf 404\n", { mode: 0o755 });
    const r = bash(`source "${common}"
      eval "$(sed -n '/^repo_auth_kind()/,/^main()/p' "${path.join(deploy, "payroll")}" | sed '$d')"
      printf ' good-token \\n' | cmd_github_token --stdin`, { PAYROLL_ETC: etc, PAYROLL_ROOT: path.join(tmp, "opt"), PATH: `${bin}:${process.env.PATH}` });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Token saved/);
    assert.equal(fs.readFileSync(path.join(etc, "github-token"), "utf8"), "good-token\n");
    assert.equal((fs.statSync(path.join(etc, "github-token")).mode & 0o777).toString(8), "600");
    assert.match(fs.readFileSync(path.join(etc, "payroll.env"), "utf8"), /^REPO_URL=https:\/\/github\.com\/acme\/payroll\.git$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
