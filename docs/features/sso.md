# Sign in with passkey (single sign-on) and dashboard access keys

Two optional things for owners who run a sign-in service (for example Pocket ID)
and a dashboard on their private network. Both are **off until you set them up**,
and neither changes how anyone signs in today.

## Sign in with passkey

The admin sign-in page gets a second button, **Sign in with passkey**, under
the usual username and password. Pressing it sends you to your sign-in service;
when you come back you are signed in here.

- **Who can use it:** only people who already have an account in Settings →
  Users. They are matched by email: the account's *notification email*, or a
  *username that is an email*. Exactly one active account must match.
- **Everyone else** is sent back with "Ask the owner to add you." Signing in
  never creates an account, unless the owner turns on "Adding people
  automatically" (below).
- **Two-factor sign-in still applies.** If your account uses a code, you are
  asked for it after the passkey. If two-factor is required for owners and
  administrators and you haven't set it up, you set it up then.
  The owner can switch this off on the server with `OIDC_TRUSTED_MFA=true`,
  for a sign-in service that only signs people in with a passkey (the passkey
  is the second step). A password sign-in still asks for the code.
- **Passwords keep working**, unless the owner switches them off (see
  "Passkey only" below). If the sign-in service is down, the page says so
  and you use your password.
- **If the sign-in service doesn't answer,** the page waits about 6 seconds,
  then says "Passkey sign-in isn't answering right now. Try again, or use your
  password instead." and stays on the sign-in page. Tap the button to try
  again: the second tap is never cut short.
- **Not on the time clock or the employee page.** The kiosk hostname has no
  single sign-on at all, and My shifts & pay (`/me`) still uses name and PIN.

### Turning it on

Register this app at the sign-in service as an OpenID Connect client with the
redirect address `https://<your address>/api/auth/oidc/callback`, then add to
`/etc/payroll/payroll.env` and run `sudo payroll restart`:

```
OIDC_ISSUER=https://id.example.com
OIDC_CLIENT_ID=...
OIDC_CLIENT_SECRET=...
# Optional. Default: https://<APP_HOST>/api/auth/oidc/callback
OIDC_REDIRECT_URI=https://payroll.example.com/api/auth/oidc/callback
# optional; only for a passkey-only sign-in service: don't ask for Payroll's code after it
OIDC_TRUSTED_MFA=true
```

Remove the three lines (and restart) to turn it off; the button goes away.

### One account, one person

The first time someone signs in with their passkey, their account here
remembers who they are at the sign-in service (the token's `sub`, never shown
in the app). From then on the account is found by that person, not by the
email: it still works if their email changes there, and someone else who is
later given the same email at the sign-in service is refused ("Ask the owner
to add you"; Settings → Activity says "account is linked to another sign-in").
This holds with or without `OIDC_AUTO_CREATE`. Linking writes nothing else:
the role, the locations and open sessions stay as they are. When Payroll's own
two-factor code is still asked for, the account is linked by the first sign-in
that needs no code (a remembered device, or `OIDC_TRUSTED_MFA=true`).

If a person's identity at the sign-in service is ever deleted and made again,
their old account here no longer accepts them: add a new account for them (or
let `OIDC_AUTO_CREATE` do it after switching the old one off and changing its
email).

### Adding people automatically

By default a passkey only signs in people who already have an account here.
To let the sign-in service decide who gets in, add one line to
`/etc/payroll/payroll.env` and run `sudo payroll restart`:

```
OIDC_AUTO_CREATE=true
# optional; the sign-in service group whose members are added as Administrator. Default: owners
OIDC_ADMIN_GROUP=owners
```

- **Who gets in is decided at the sign-in service**: there you choose which
  groups may use the Payroll client. Anyone it lets through who has no account
  here gets one on their first passkey sign-in.
- **New accounts are Viewers**: the lowest role. A Viewer can look and can
  change nothing. With the default settings a Viewer sees pay rates, totals and
  reports for every location; untick that under Settings → Users → Roles if
  new people should not see pay.
- **Members of the owners group** at the sign-in service are added as
  Administrator. Nobody is ever added as Owner; an owner makes someone an
  owner under Settings → Users.
- **Accounts that exist are never changed.** Signing in does not raise or lower
  anyone's role, whatever groups they are in.
- **Afterwards** set the person's role and locations under Settings → Users.
- The sign-in name comes from the sign-in service's username (a number is
  added if it is taken), the display name from their name, and the
  notification email from their verified email.
- The account remembers the person at the sign-in service, so a later change
  of email there does not make a second account.
- **An account you switched off stays off**, and no new account is made for
  that person or that email. Two accounts with the same email still match
  nobody. An email the sign-in service has not verified is refused.
- The new account has a random password nobody knows. With password sign-in
  on, an owner sets one under Settings → Users if the person needs it. The few
  actions that ask for the Payroll password again need one too.
- Every new account is written to Settings → Activity as "added on first
  passkey sign-in".
- Default is off: without the line, or with any other value, nothing changes.
- To remove someone, switch their account off here (or delete it **and** take
  them out of the group at the sign-in service; a deleted account is made
  again on their next sign-in while they are still allowed in).

### Passkey only: switching username and password off

Once everyone who needs the admin app can sign in with a passkey, add one more
line to `/etc/payroll/payroll.env` and run `sudo payroll restart`:

```
PAYROLL_PASSWORD_LOGIN=off
```

- The sign-in page then shows only **Sign in with passkey**, with the line
  "Sign in with your Shijiri passkey. Ask the owner if you need access."
  There is no username or password field.
- The server refuses a username and password with "Password sign-in is turned
  off." (403), before checking anything, so no account can be guessed or
  locked from the sign-in page. A two-factor step that started from a password
  is refused the same way.
- People who are already signed in stay signed in.
- **The time clock and the employee page are not affected**: the kiosk still
  uses its PIN, and My shifts & pay (`/me`) still uses name and PIN.
- The switch does nothing unless single sign-on is set up (the three `OIDC_`
  lines), so a half-finished setup can't lock everyone out. First-run setup,
  on a server with no accounts yet, keeps its form.
- Inside the app, a few sensitive actions still ask a signed-in owner for
  their Payroll password again (seeing employee PINs, making an access key,
  changing a notification email or two-factor settings). That is unchanged.
- Default is on: without the line, or with any other value, nothing changes.

**If the sign-in service is down and you must get in:** there is deliberately
no way around this over the network. On the server, as root, remove the
`PAYROLL_PASSWORD_LOGIN=off` line from `/etc/payroll/payroll.env`, run
`sudo payroll restart`, and sign in with your username and password
(`sudo payroll admin reset-password` if you have forgotten it). Put the line
back and restart when the sign-in service works again.

Good to know:

- The server itself must be able to reach the sign-in service (it fetches the
  service's description and keys, and swaps the sign-in code for a token).
- The issuer must be `https://`. The client secret is only ever sent from the
  server to the sign-in service, never to a browser, and is never logged.
- The service must say the email is verified (`email_verified: true`).
- Because the match is by email, don't let people change their own email at the
  sign-in service unless you trust everyone who has an account there.
- Each sign-in, and each refusal, is in Settings → Activity ("single sign-on").

## Access keys for your dashboard (Admin API v1)

Settings → Users → **Access keys** (owners only) makes a key your dashboard can
use to list, add, change and switch off the users of this app.

- The key is shown **once**. The app keeps only a salted hash of it.
- **Private network only.** A key is accepted from Tailscale addresses
  (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) and refused for anything that came
  through the Cloudflare tunnel or asked for the public hostname. Set
  `ADMIN_API_ALLOW` (comma-separated addresses or ranges) to change the list.
- **Limits:** 60 calls a minute per key. 10 wrong tries in 15 minutes lock the
  key until an owner unlocks or replaces it; owners with a notification email
  are emailed (when Settings → Email is set up) and it is in Activity.
- **It can't touch owners:** the owner role can't be given, changed or switched
  off with a key.
- **No delete.** Someone who leaves is switched off: they are signed out
  everywhere and can't sign in, and their history stays.
- Everything a key changes is in Settings → Activity as "Mission Control on
  behalf of <email>".
- Keys are never in backups, and restoring a backup leaves today's keys as they
  are.
- Employees (time clock, PINs) are not part of this API.

### The API

Base path `/api/admin/v1`. Send `Authorization: Bearer <key>` and
`X-Acting-User: <email of the person using the dashboard>` on every call.

| Method | Path | Body | Answer |
|---|---|---|---|
| GET | `/roles` | | `{"roles":[{"id","name","grantable"}]}` |
| GET | `/users` | | `{"users":[User]}` |
| GET | `/users/{id}` | | `User` |
| POST | `/users` | `{"email","name","role"}` | `201 User`, `409` if the email is taken |
| PATCH | `/users/{id}` | `{"name"?,"role"?,"active"?}` | `User` |

`User = {"id","email","name","role","active","createdAt","lastSeenAt"}`.
Errors are `{"error":{"code","message"}}` with 400, 401, 403, 404, 409 or 429.

A person added this way gets a long random password nobody knows: they sign in
with a passkey (their email is the match), or an owner sets a password for them
in Settings → Users. Managers and viewers added this way see **all locations**
until an owner limits them in the app.

### Reaching it

By default the app listens on `127.0.0.1` only, so the dashboard can't reach it
until you publish the port on the private network, for example on the server:

```
sudo tailscale serve --bg --https=8443 http://127.0.0.1:5050
```

(The dashboard then uses `https://<server>.<tailnet>.ts.net:8443`.) Don't add
the admin API to the Cloudflare tunnel; it would be refused there anyway.
