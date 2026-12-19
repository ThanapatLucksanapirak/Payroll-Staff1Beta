// Digital Asset Links for the Android "Time Clock" app (a Trusted Web Activity
// that opens the kiosk page; see android/README.md). Android only hides the
// browser bar when this file lists the app's package name and the SHA-256
// fingerprint of the key that signed it, so both come from the environment:
//
//   ANDROID_APP_PACKAGE=com.shijirigroup.timeclock        (this is the default)
//   ANDROID_CERT_SHA256=AB:CD:...,12:34:...                (comma-separate several)
//
// With Play App Signing, list Google's app-signing key fingerprint (Play
// Console → Test and release → App integrity), and optionally the upload key's
// too so builds you install directly also open full screen.
import fs from "node:fs";
import path from "node:path";
import type { Express } from "express";
import { repoWebUrl } from "./about";

export const DEFAULT_ANDROID_PACKAGE = "com.shijirigroup.timeclock";

const FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** Normalises "ab cd…", "abcd…" or "AB:CD:…" to "AB:CD:…"; null if it isn't a SHA-256. */
export function normaliseFingerprint(raw: string): string | null {
  const hex = raw.replace(/[^0-9a-f]/gi, "").toUpperCase();
  if (hex.length !== 64) return null;
  const out = hex.match(/../g)!.join(":");
  return FINGERPRINT.test(out) ? out : null;
}

export function assetLinks(env: NodeJS.ProcessEnv = process.env) {
  const pkg = (env.ANDROID_APP_PACKAGE ?? "").trim() || DEFAULT_ANDROID_PACKAGE;
  if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(pkg)) return null;
  const prints = [...new Set((env.ANDROID_CERT_SHA256 ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(normaliseFingerprint).filter((f): f is string => !!f))];
  if (!prints.length) return null;
  return [{
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: pkg, sha256_cert_fingerprints: prints },
  }];
}

// ── Direct APK download (no Play Store) ──────────────────────────────────────
// The "Android app (Time Clock)" workflow, run by hand with the signing key,
// publishes the signed APK to the GitHub release tagged APK_TAG and commits it to
// the android-apk branch. The Linux installer's updater fetches that branch
// with the server's own GitHub access (so it works when the repository is
// private) into PAYROLL_ROOT/kiosk-app/, and this server hands it out itself.
// Order: KIOSK_APK_URL (https) if set, else that local copy, else the public
// release link. The kiosk shows a download button when the file exists.
export const APK_TAG = "time-clock-apk";
export const APK_FILE = "time-clock.apk";
export const LOCAL_APK_PATH = `/api/kiosk/app/${APK_FILE}`;

export function localApkFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.PAYROLL_ROOT || "/opt/payroll", "kiosk-app", APK_FILE);
}

/** A regular, non-empty file that starts like a zip ("PK"), as every APK does. */
function localApkReady(file: string): boolean {
  let fd: number | undefined;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < 4) return false;
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(2);
    return fs.readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") === "PK";
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function apkUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const own = (env.KIOSK_APK_URL ?? "").trim();
  if (own) {
    try { const u = new URL(own); return u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)) ? u.href : null; } catch { return null; }
  }
  if (localApkReady(localApkFile(env))) return LOCAL_APK_PATH;
  const repo = repoWebUrl(env.REPO_URL ?? "");
  return repo ? `${repo}/releases/download/${APK_TAG}/${APK_FILE}` : null;
}

const apkChecks = new Map<string, { at: number; ok: boolean }>();
/** Whether the APK is there (a 2xx or a redirect to the file). Cached: 30 min if found, 5 min if not. */
async function apkExists(url: string): Promise<boolean> {
  const hit = apkChecks.get(url);
  if (hit && Date.now() - hit.at < (hit.ok ? 30 : 5) * 60_000) return hit.ok;
  let ok = false;
  try {
    const r = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) });
    ok = (r.status >= 200 && r.status < 300) || (r.status >= 301 && r.status <= 308 && !!r.headers.get("location"));
  } catch { ok = false; }
  apkChecks.set(url, { at: Date.now(), ok });
  return ok;
}

export function registerAndroidRoutes(app: Express) {
  // Public (no device token) so an unpaired tablet can get the app too; it only
  // reveals a public download link.
  app.get("/api/kiosk/app", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const url = apkUrl();
    res.json({ url: url && (url === LOCAL_APK_PATH || (await apkExists(url))) ? url : null });
  });

  // The copy fetched by the updater (see above). Public, like the link to it.
  app.get(LOCAL_APK_PATH, (_req, res) => {
    const file = localApkFile();
    if (!localApkReady(file)) return res.status(404).json({ error: "The Android app has not been published yet." });
    res.setHeader("Cache-Control", "no-cache");
    res.type("application/vnd.android.package-archive");
    res.sendFile(file, { headers: { "Content-Disposition": `attachment; filename="${APK_FILE}"`, "X-Content-Type-Options": "nosniff" } }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "The Android app has not been published yet." });
    });
  });

  // Read on every request so the fingerprint can be added without a rebuild.
  app.get("/.well-known/assetlinks.json", (_req, res) => {
    const body = assetLinks();
    res.setHeader("Cache-Control", "public, max-age=300");
    if (!body) return res.status(404).json({ error: "Android app not configured (set ANDROID_CERT_SHA256)." });
    res.type("application/json").send(JSON.stringify(body, null, 2));
  });
}
