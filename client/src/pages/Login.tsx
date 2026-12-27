import { useEffect, useRef, useState } from "react";
import { Clock, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { api, errorMessage, session } from "@/lib/api";
import { BrandPanel } from "@/components/BrandPanel";
import { TwoFactorStep } from "@/components/TwoFactorLogin";
import { PHONE_SIGNIN_HELP, SSO_NEEDS_TAILSCALE, SSO_NOT_ANSWERING_PASSKEY_ONLY, SSO_OWNERS_ONLY, SSO_PASSKEY_ONLY, SSO_TRY_AGAIN, giveUpIfStuck, ssoMessage } from "@shared/sso";

/** The passkey mark every Shijiri sign-in page uses (a person with a key): the same drawing as Mission Control's. */
function PasskeyIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className} data-testid="icon-passkey">
      <circle cx="9" cy="7.5" r="3.5" /><path d="M3 19.5c.5-3.6 2.9-5.5 6-5.5 1.4 0 2.6.3 3.6 1" /><circle cx="17.5" cy="12.5" r="2.5" /><path d="M17.5 15v5l1.5-1.2M17.5 17.5l1.5-1" />
    </svg>
  );
}

type SecondStep = { kind: "verify" | "setup"; ticket: string; method?: "app" | "email"; sentTo?: string; emailError?: string };

/** The outcome the server left in the address after single sign-on ("/?sso=unknown"), read once and removed. */
function takeSsoOutcome(): string {
  try {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("sso") ?? "";
    if (!code) return "";
    url.searchParams.delete("sso");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    return code;
  } catch { return ""; }
}

export function LoginPage({ appName, setupRequired, sso = false, passwordLogin = true, phoneSignIn, dbError, onDone }: { appName: string; setupRequired: boolean; /** Show "Sign in with passkey" (single sign-on is set up on the server). */ sso?: boolean; /** False when the server has username + password switched off: only the passkey button shows. */ passwordLogin?: boolean; /** Where "Sign in with my phone" goes; none: no button. */ phoneSignIn?: string | null; dbError?: string | null; onDone: () => void }) {
  // Passkey only: no username or password field at all. First-run setup (no accounts yet) keeps its form.
  const passkeyOnly = sso && !passwordLogin && !setupRequired;
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [setupCode, setSetupCode] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showPw, setShowPw] = useState(false);
  /** Second sign-in step (two-factor), after a correct password. */
  const [second, setSecond] = useState<SecondStep | null>(null);
  const [ssoBusy, setSsoBusy] = useState(false);
  /** What came back from single sign-on (kept apart from password errors, which add a username hint). */
  const [ssoError, setSsoError] = useState("");
  /** The sign-in service didn't answer (this device isn't on Tailscale): say so under the button. */
  const [ssoStuck, setSsoStuck] = useState(false);
  const stopWaiting = useRef<(() => void) | null>(null);

  // Back from the sign-in service with the Back button (the browser kept this page): the button is ready again.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) { stopWaiting.current?.(); setSsoBusy(false); } };
    window.addEventListener("pageshow", onShow);
    return () => { window.removeEventListener("pageshow", onShow); stopWaiting.current?.(); };
  }, []);

  /** The passkey link was tapped: the browser is on its way to the sign-in service. Give up if it never gets there. */
  const startSso = () => {
    setSsoBusy(true);
    setSsoError("");
    // Once only: after the note, the next tap is never cut short.
    if (ssoStuck) return;
    stopWaiting.current?.();
    stopWaiting.current = giveUpIfStuck(window, () => { setSsoBusy(false); setSsoStuck(true); });
  };

  // Back from single sign-on: show what happened, or carry on to the two-factor step.
  useEffect(() => {
    const outcome = takeSsoOutcome();
    if (!outcome) return;
    if (outcome !== "2fa") { setSsoError(ssoMessage(outcome, { passwordLogin: !passkeyOnly })); return; }
    let gone = false;
    api<{ twoFactor: "verify" | "setup"; ticket: string; method?: "app" | "email"; sentTo?: string; emailError?: string }>("POST", "/api/auth/oidc/pending")
      .then((r) => { if (!gone) setSecond({ kind: r.twoFactor, ticket: r.ticket, method: r.method, sentTo: r.sentTo, emailError: r.emailError }); })
      .catch(() => { if (!gone) setSsoError(ssoMessage("failed", { passwordLogin: !passkeyOnly })); });
    return () => { gone = true; };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setSsoError("");
    if (setupRequired && password !== confirm) { setError("The passwords don't match."); return; }
    if (setupRequired && password.length < 8) { setError("Use at least 8 characters."); return; }
    if (setupRequired && !username.trim()) { setError("Choose a username."); return; }
    setBusy(true);
    try {
      const r = await api<{ twoFactor?: "verify" | "setup"; ticket?: string; method?: "app" | "email"; sentTo?: string; emailError?: string }>("POST", setupRequired ? "/api/auth/setup" : "/api/auth/login", setupRequired
        ? { username: username.trim(), displayName: displayName.trim() || undefined, password, setupCode, timezone: deviceTimeZone() }
        : { username: username.trim(), password, remember });
      if (r?.twoFactor && r.ticket) { setPassword(""); setSecond({ kind: r.twoFactor, ticket: r.ticket, method: r.method, sentTo: r.sentTo, emailError: r.emailError }); return; }
      session.set();
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const lede = setupRequired ? "Create the owner account to get started."
    : second?.kind === "setup" ? "Set up two-factor sign-in to continue."
    : second ? (second.method === "email" ? (second.sentTo ? `Enter the code we emailed to ${second.sentTo}.` : "Enter the code we emailed you.") : "Enter the code from your authenticator app.")
    : "Sign in to Payroll by Shijiri Group.";
  const heading = setupRequired ? "Welcome" : second ? "One more step" : "Welcome back";
  // The field edge is the sign-in page's own colour, at least 3:1 against the field and the page (WCAG 1.4.11).
  const fieldCls = "h-12 rounded-[10px] border-control px-[14px] text-[15px] hover:border-control md:text-[15px]";
  // Outline buttons grow with their words (text at 200%), never clip them.
  const outlineCls = "flex items-center justify-center gap-2 rounded-[10px] border border-control bg-card px-3 py-2 text-center font-semibold text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/35";
  const labelCls = "mb-[7px] block text-[13px] font-semibold text-foreground";

  return (
    <div className="grid min-h-dvh grid-cols-1 grid-rows-[auto_1fr] bg-card dark:bg-background min-[861px]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] min-[861px]:grid-rows-1">
      {/* Brand panel (header band on phones) */}
      <BrandPanel />

      {/* Form side */}
      <main className="flex flex-col px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-7 min-[861px]:px-12 min-[861px]:py-8">
        <div className="mx-auto w-full max-w-[380px] min-[861px]:my-auto">
          <h1 className="font-display text-[30px] font-semibold leading-[1.1] tracking-[-0.02em] min-[861px]:text-[36px]">{heading}</h1>
          <p className="mb-6 mt-2.5 text-[15px] leading-[22px] text-muted-foreground min-[861px]:mb-8">{lede}</p>
          {ssoError && !second && <p className="mb-[18px] rounded-[10px] bg-danger-soft px-3.5 py-2.5 text-[13px] font-medium leading-[18px] text-danger" role="alert" data-testid="text-sso-error">{ssoError}</p>}
          {second ? (
            <TwoFactorStep {...second} appName={appName} onBack={(msg) => { setSecond(null); if (passkeyOnly) setSsoError(msg ? ssoMessage("failed", { passwordLogin: false }) : ""); else setError(msg ?? ""); }} onDone={() => { session.set(); onDone(); }} />
          ) : passkeyOnly ? (
            dbError ? <p className="mb-[18px] rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning" role="alert">Database issue: {dbError}</p> : null
          ) : (
          <form onSubmit={submit} className="space-y-[18px]" data-testid="form-login">
            {dbError && <p className="rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning" role="alert">Database issue: {dbError}</p>}
            {setupRequired && (
              <div>
                <Label htmlFor="setup-code" className={labelCls}>Setup code</Label>
                <Input id="setup-code" autoFocus autoComplete="off" spellCheck={false} placeholder="XXXXX-XXXXX" className={`${fieldCls} font-mono uppercase tracking-wider`} value={setupCode} onChange={(e) => setSetupCode(e.target.value)} data-testid="input-setup-code" />
                <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground">The code your installer gave you. It's also on the server, in the data folder, in setup-code.txt.</p>
              </div>
            )}
            {setupRequired && (
              <div>
                <Label htmlFor="display-name" className={labelCls}>Your name</Label>
                <Input id="display-name" className={fieldCls} autoComplete="name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="e.g. Alex Morgan" data-testid="input-display-name" />
              </div>
            )}
            <div>
              <Label htmlFor="username" className={labelCls}>Username</Label>
              <Input id="username" className={fieldCls} autoFocus={!setupRequired} autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} placeholder={setupRequired ? "e.g. alex" : undefined} data-testid="input-username" />
              {setupRequired && <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground">You'll use this to sign in. Your name above is what others see.</p>}
              {/* Shown only after a failed sign-in, and the same on every install, so it says nothing about which accounts exist. */}
              {!setupRequired && error && <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground" data-testid="text-username-hint">Check your username. Older installs that used one shared password sign in as <span className="font-mono text-[12px]">admin</span>.</p>}
            </div>
            <div>
              <Label htmlFor="pw" className={labelCls}>{setupRequired ? "New password" : "Password"}</Label>
              <div className="relative">
                <Input id="pw" type={showPw ? "text" : "password"} className={`${fieldCls} pr-[68px]`} autoComplete={setupRequired ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? "login-error" : undefined} data-testid="input-password" />
                <button type="button" onClick={() => setShowPw((v) => !v)} aria-pressed={showPw} className="absolute right-0.5 top-0.5 h-11 min-w-11 rounded-lg px-2.5 text-[13px] font-semibold text-primary hover:underline hover:underline-offset-4 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/35" data-testid="button-show-password">{showPw ? "Hide" : "Show"}</button>
              </div>
              {setupRequired
                ? <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground">At least 8 characters.</p>
                : <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground" data-testid="text-forgot-password">Forgot it? Ask an owner to reset your password.</p>}
            </div>
            {setupRequired && (
              <div>
                <Label htmlFor="pw2" className={labelCls}>Confirm password</Label>
                <Input id="pw2" type={showPw ? "text" : "password"} className={fieldCls} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} data-testid="input-password-confirm" />
              </div>
            )}
            <label className="flex min-h-11 cursor-pointer select-none items-center gap-[9px] text-[13.5px] text-foreground" data-testid="label-remember">
              <Checkbox className="h-[18px] w-[18px] border-control" checked={remember} onCheckedChange={(v) => setRemember(v === true)} data-testid="checkbox-remember" />
              Keep me signed in
            </label>
            {error && <p id="login-error" className="rounded-[10px] bg-danger-soft px-3.5 py-2.5 text-[13px] font-medium leading-[18px] text-danger" role="alert" data-testid="text-login-error">{error}</p>}
            {setupRequired && deviceTimeZone() && (
              <p className="text-[12.5px] leading-[18px] text-muted-foreground" data-testid="text-setup-timezone">Time zone: {deviceTimeZone()!.replace(/_/g, " ")}, from this device. You can change it later in Settings → Locations &amp; rules.</p>
            )}
            <Button type="submit" size="lg" className="mt-1.5 h-auto min-h-12 w-full whitespace-normal rounded-[10px] py-2 text-[15px] font-semibold" disabled={busy || !password || (setupRequired && (!setupCode.trim() || !username.trim()))} data-testid="button-login">
              {setupRequired ? (busy ? "Creating account…" : "Create owner account") : busy ? "Signing in…" : "Sign in"}
            </Button>
          </form>
          )}
          {!second && !setupRequired && sso && (
            <>
              {!passkeyOnly && <div className="mb-4 mt-6 flex items-center gap-3 text-[12.5px] text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">or</div>}
              {/* A plain link: the server sends the browser on to the sign-in service. */}
              <a
                href="/api/auth/oidc/start"
                onClick={startSso}
                aria-busy={ssoBusy || undefined}
                className={`${outlineCls} min-h-12 w-full text-[15px]`}
                data-testid="link-sso"
              >
                <PasskeyIcon className="h-[18px] w-[18px] shrink-0 text-muted-foreground" />{ssoBusy ? "Opening sign-in…" : "Sign in with passkey"}
              </a>
              {ssoStuck ? (
                <>
                  <p className="mt-[9px] rounded-[10px] bg-danger-soft px-3.5 py-2.5 text-[13px] font-medium leading-[18px] text-danger" role="alert" data-testid="text-sso-unreachable">{passkeyOnly ? SSO_NOT_ANSWERING_PASSKEY_ONLY : SSO_NEEDS_TAILSCALE}</p>
                  <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground">{SSO_TRY_AGAIN}</p>
                </>
              ) : passkeyOnly ? (
                <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground" data-testid="text-sso-passkey-only">{SSO_PASSKEY_ONLY}</p>
              ) : (
                <>
                  <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground">Your Shijiri sign-in. Uses Face ID, Touch ID or your phone.</p>
                  <p className="mt-[3px] text-[12.5px] leading-[18px] text-muted-foreground" data-testid="text-sso-owners-only">{SSO_OWNERS_ONLY}</p>
                </>
              )}
              {/* On a tablet or a shared device: a plain link (a full page load) to the dashboard's QR sign-in. */}
              {phoneSignIn && (
                <>
                  <a href={phoneSignIn} className={`${outlineCls} mt-3 min-h-12 w-full text-[15px]`} data-testid="link-phone-signin">
                    <Smartphone className="h-[18px] w-[18px] shrink-0 text-muted-foreground" aria-hidden="true" />Sign in with my phone
                  </a>
                  <p className="mt-[7px] text-[12.5px] leading-[18px] text-muted-foreground" data-testid="text-phone-signin">{PHONE_SIGNIN_HELP}</p>
                </>
              )}
            </>
          )}
          {!second && !setupRequired && (
            <>
              <div className="mb-4 mt-7 flex items-center gap-3 text-[12.5px] text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">Not a manager?</div>
              {/* Side by side when there is room; one under the other on a narrow screen or with large text. */}
              <div className="grid grid-cols-1 gap-2.5 [@media(min-width:20em)]:grid-cols-2">
                <a href="/kiosk" className={`${outlineCls} min-h-11 text-[13.5px]`} data-testid="link-kiosk"><Clock className="h-4 w-4 shrink-0 text-muted-foreground" />Time clock</a>
                <a href="/me" className={`${outlineCls} min-h-11 text-[13.5px]`} data-testid="link-portal"><Smartphone className="h-4 w-4 shrink-0 text-muted-foreground" />My shifts &amp; pay</a>
              </div>
            </>
          )}
        </div>
        {/* Under the form, in its column, while the page is stacked; along the bottom of the form side on a wide screen. */}
        <div className="mx-auto mt-8 flex w-full max-w-[380px] flex-col gap-1 text-xs text-muted-foreground min-[861px]:mt-0 min-[861px]:max-w-none min-[861px]:flex-row min-[861px]:justify-between" data-testid="login-footer">
          <span>Shijiri Group</span>
          <span>Your data stays on your own server.</span>
        </div>
      </main>
    </div>
  );
}

/** This device's time zone, used for the first location at setup. */
function deviceTimeZone(): string | undefined {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; } catch { return undefined; }
}
