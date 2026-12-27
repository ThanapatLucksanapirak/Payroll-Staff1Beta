# Deploy layout contract (internal, shared by all deploy/ scripts)

Target: Debian 12+ / Ubuntu 22.04+ (amd64, arm64), systemd, run as root.

| Path | Purpose |
|---|---|
| /opt/payroll/node/ | Node.js 22 runtime (official tarball, symlink to /opt/payroll/runtime/node-vX) |
| /opt/payroll/repo/ | git clone of the app repo (fetch source for updates) |
| /opt/payroll/releases/<YYYYmmddHHMMSS>-<sha7>/ | built copy of the app (git worktree export + node_modules + dist) |
| releases/<…>/.release-sha, .release-history | installed commit, and `git log --first-parent` of it (shown in Settings → About) |
| /opt/payroll/current -> releases/... | active release (symlink, swapped atomically) |
| /opt/payroll/previous -> releases/... | last good release (for rollback) |
| /opt/payroll/deploy/ | copy of deploy/ from the active release (CLI + libs live here) |
| /usr/local/bin/payroll -> /opt/payroll/deploy/payroll | admin CLI |
| /etc/payroll/payroll.env | EnvironmentFile (mode 640 root:payroll) |
| /etc/payroll/github-token | optional read-only token for a private repo (mode 600) |
| /etc/payroll/deploy_key, deploy_key.pub | optional read-only SSH deploy key for a private repo (used when REPO_URL is git@github.com:…) |
| /opt/payroll/kiosk-app/time-clock.apk, .sha | Android app copied from the `android-apk` branch on each update check; served at /api/kiosk/app/time-clock.apk |
| /var/lib/payroll/ | DATA_DIR (owned by payroll:payroll, mode 750) |
| /var/lib/payroll/update-request | touching this asks root to run `payroll update` (payroll-update.path) |
| /var/lib/payroll/update-status.json | {"state":"idle|checking|updating|ok|failed|rolled_back","from":"sha","to":"sha","at":"ISO","message":"..."} |
| /var/backups/payroll/ | pre-update snapshots of DATA_DIR (tar.gz, keep 10) |
| /var/log/payroll/ | installer/update logs |

System user: `payroll` (no login shell, home /var/lib/payroll).

Services (deploy/systemd/):
- payroll.service — `node dist/index.cjs` in /opt/payroll/current, EnvironmentFile=/etc/payroll/payroll.env
- payroll-update.service (oneshot, `payroll update --auto`), payroll-update.timer (every 10 min, if AUTO_UPDATE=1), payroll-update.path (watches update-request)
- cloudflared.service — installed by `cloudflared service install <token>` (token mode) or our own unit for config mode

payroll.env keys: NODE_ENV=production, HOST=127.0.0.1 (0.0.0.0 if LAN access chosen), PORT=5000, DATA_DIR=/var/lib/payroll,
TRUST_PROXY=loopback, KIOSK_HOST=, APP_HOST=, REPO_URL=, BRANCH=main, AUTO_UPDATE=1, SETUP_CODE=(only during install),
ANDROID_CERT_SHA256=, ANDROID_APP_PACKAGE= (optional; `payroll android`),
OIDC_ISSUER=, OIDC_CLIENT_ID=, OIDC_CLIENT_SECRET=, OIDC_REDIRECT_URI= (optional; single sign-on, off unless the first three are set), DASHBOARD_URL= (optional; where "Sign in with my phone" goes; without it, `dashboard.` on the domain of a sign-in service at `id.`), OIDC_TRUSTED_MFA= (optional; `true` = the sign-in service is passkey-only, so Payroll's own two-factor code is not asked after it), OIDC_AUTO_CREATE= (optional; `true` = a first passkey sign-in by someone without an account adds one as Viewer, or as Administrator for members of the sign-in service group named by OIDC_ADMIN_GROUP=, default `owners`),
PAYROLL_PASSWORD_LOGIN= (optional; `off` = with single sign-on set up, the admin app refuses username + password and the sign-in page shows only the passkey button; kiosk and /me are not affected; to get back in without the sign-in service, root removes the line and restarts),
ADMIN_API_ALLOW= (optional; who may call /api/admin/v1, default the Tailscale ranges). See docs/features/sso.md.

App interfaces:
- GET http://127.0.0.1:$PORT/api/health -> 200 {"ok":true,...}
  503 {"ok":false,...} when the database can't be used: it could not be opened, reached or upgraded, a table is missing, or nothing
  can be saved (read-only file or folder, less than 1 MB of disk left; not seen on Supabase). An app that was working gets 60 s first.
  Always answers within 2 s or so. While not connected, each check (at most every 5 s) also tries to connect again.
- The build writes dist/SHA256SUMS (every dist file and its sha256). An update is only switched to when
  dist/index.cjs, dist/public/index.html (and dist/faceWorker.cjs where the version has one) are there and every
  listed file matches; then it must answer /api/health for UPDATE_STABLE_SECONDS (15) in a row, or it's rolled back.
- First admin: preferred `node dist/index.cjs admin create --username X --password-stdin` (DATA_DIR env); fallback
  POST /api/auth/setup {password(min 8), setupCode} with code from $DATA_DIR/setup-code.txt or SETUP_CODE env.
- Kiosk: /kiosk on the same port; host KIOSK_HOST redirects / -> /kiosk.

All scripts: `set -Eeuo pipefail`, source deploy/lib/common.sh, shellcheck-clean, idempotent (safe to re-run).

Update bookkeeping: /opt/payroll/.update-skip lists commit shas that failed to update; `payroll update --auto`
skips them (a manual update retries). `payroll rollback` adds the version it left. `auto-update on` clears it.
