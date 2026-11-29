import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { AlertTriangle, Loader2 } from "lucide-react";
import { api, errorMessage, queryClient } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useConfirm } from "@/components/ConfirmDialog";
import { cn } from "@/lib/utils";
import { FIELD_LABEL, type FieldDiff, type Preview, type PreviewItem } from "@shared/employeeSync";
import type { SyncStatus } from "./SyncDialog";
import { Section, plural, show } from "./syncParts";

type Field = FieldDiff["field"];
interface PublishItem { key: string; fingerprint: string; action: "create" | "update"; fields?: Field[]; clear?: Field[] }
interface PublishResult { key: string; ok: boolean; employeeId: string | null; name: string; message: string }

const isEmpty = (v: string | boolean) => v === "";
const sendable = (d: FieldDiff) => d.state === "outgoing" || d.state === "conflict" || d.state === "differs";
const tk = (i: PreviewItem, f: Field) => `${i.key}:${f}`;
/** Clearing a value in Square is never the default. */
const clears = (d: FieldDiff) => isEmpty(d.app) && !isEmpty(d.remote);

/** Send changes made in the app to a connected provider (Square): preview, choose, send. */
export function PublishDialog({ siteId, status, onClose }: { siteId: string; status: SyncStatus; onClose: () => void }) {
  const confirm = useConfirm();
  const base = `/api/sites/${siteId}/employee-sync/${status.provider}`;
  const label = status.label;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(status.ready);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<{ ok: PublishResult[]; failed: PublishResult[]; added: number; updated: number; stopped: string | null } | null>(null);
  // Overrides only; defaults come from the rows themselves.
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [reqId, setReqId] = useState(0);

  const load = useCallback(async () => {
    setLoading(true); setError(null); setResults(null); setTicks({});
    try { setPreview(await api<Preview>("POST", `${base}/preview`)); }
    catch (e) { setError(errorMessage(e)); } finally { setLoading(false); }
  }, [base]);
  useEffect(() => { if (status.ready) void load(); }, [status.ready, load, reqId]);

  const groups = useMemo(() => {
    const items = preview?.items ?? [];
    return {
      changed: items.filter((i) => i.kind === "linked" && !i.elsewhere && i.diffs.some(sendable)),
      local: items.filter((i) => i.kind === "local"),
    };
  }, [preview]);

  const blockedReason = (i: PreviewItem) => (!i.app?.active ? "Inactive here" : !i.app.name.trim().includes(" ") ? `${label} needs a first and last name` : null);
  // Fields the provider doesn't let apps change are never ticked (the server would refuse them).
  const canSend = (f: FieldDiff["field"]) => !preview?.writable || preview.writable.includes(f);
  const fieldTick = (i: PreviewItem, d: FieldDiff) => canSend(d.field) && (ticks[tk(i, d.field)] ?? (d.state === "outgoing" && !clears(d)));
  const rowTick = (i: PreviewItem) => !blockedReason(i) && (ticks[i.key] ?? false);

  const outgoing = useMemo(() => {
    const out: PublishItem[] = [];
    for (const i of groups.changed) {
      if (i.readOnly) continue;
      const picked = i.diffs.filter((d) => sendable(d) && fieldTick(i, d));
      const fields = picked.map((d) => d.field);
      // Ticking "Clear in Square" is the explicit ask the server needs before it empties a value there.
      const clear = picked.filter((d) => clears(d) && d.field !== "active").map((d) => d.field);
      if (fields.length) out.push({ key: i.key, fingerprint: i.fingerprint, action: "update", fields, ...(clear.length ? { clear } : {}) });
    }
    for (const i of groups.local) if (rowTick(i)) out.push({ key: i.key, fingerprint: i.fingerprint, action: "create" });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, ticks]);

  const send = async () => {
    const ok = await confirm({ title: `Send to ${label}?`, description: `This changes ${plural(outgoing.length, "person", "people")} in ${label}.`, confirmLabel: "Send" });
    if (!ok) return;
    setBusy(true); setError(null);
    try {
      const r = await api<{ results: PublishResult[]; stopped: string | null }>("POST", `${base}/publish`, { items: outgoing });
      const actionOf = new Map(outgoing.map((o) => [o.key, o.action]));
      const done = r.results.filter((x) => x.ok);
      const count = (a: PublishItem["action"]) => done.filter((x) => actionOf.get(x.key) === a).length;
      setResults({ ok: done, failed: r.results.filter((x) => !x.ok), added: count("create"), updated: count("update"), stopped: r.stopped });
      await queryClient.invalidateQueries({ queryKey: ["/api/sites", siteId, "employees"] });
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };

  const stale = !!results?.failed.some((f) => /since you looked/i.test(f.message));
  const nothing = !!preview && !loading && !groups.changed.length && !groups.local.length;
  const rowCls = "flex flex-col gap-2 px-3 py-2.5";

  const fieldRow = (i: PreviewItem, d: FieldDiff) => {
    const clear = clears(d);
    const locked = !canSend(d.field);
    const note = locked ? `Change it in ${label}` : d.state === "conflict" ? "Changed in both places" : d.state === "differs" ? "Never matched" : null;
    return (
      <label key={d.field} className={cn("flex min-h-10 items-start gap-3", locked ? "opacity-70" : "cursor-pointer")}>
        <Checkbox className="mt-0.5" checked={fieldTick(i, d)} disabled={locked} onCheckedChange={(v) => setTicks((t) => ({ ...t, [tk(i, d.field)]: !!v }))} data-testid={`checkbox-publish-${i.key}-${d.field}`} />
        <span className="min-w-0 flex-1 text-[13px]">
          <span className="font-medium">{FIELD_LABEL[d.field]}</span>
          {clear && !locked && <span className="ml-2 text-xs font-medium text-warning">Clear in {label}</span>}
          {note && <span className="ml-2 text-xs font-medium text-warning">{note}</span>}
          <span className="block truncate text-xs text-muted-foreground tabular">{show(d.remote, d.field)} → {show(d.app, d.field)}</span>
        </span>
      </label>
    );
  };

  const localRow = (i: PreviewItem) => {
    const reason = blockedReason(i);
    return (
      <li key={i.key} className={rowCls}>
        <label className={cn("flex min-h-10 items-start gap-3", reason ? "opacity-70" : "cursor-pointer")}>
          <Checkbox className="mt-0.5" checked={rowTick(i)} disabled={!!reason} onCheckedChange={(v) => setTicks((t) => ({ ...t, [i.key]: !!v }))} data-testid={`checkbox-publish-${i.key}`} />
          <span className="min-w-0 flex-1"><span className="block truncate text-[14px] font-medium">{i.app?.name}</span><span className="block truncate text-xs text-muted-foreground">{reason ?? `Add to ${label}`}</span></span>
        </label>
      </li>
    );
  };

  const body = !status.ready ? (
    <div className="space-y-3 py-2" data-testid="publish-not-ready">
      <p className="text-sm">{status.message ?? `${label} isn't ready yet.`}</p>
      <Button asChild variant="outline"><Link href="/settings/locations">Open location settings</Link></Button>
    </div>
  ) : loading ? (
    <div className="space-y-3" aria-busy="true" aria-label={`Looking at ${label}`}>
      {[0, 1, 2].map((n) => <div key={n} className="flex items-center gap-3 rounded-xl border border-border/80 px-3 py-3"><Skeleton className="h-4 w-4" /><div className="flex-1 space-y-1.5"><Skeleton className="h-3.5 w-40 max-w-[60%]" /><Skeleton className="h-3 w-24" /></div></div>)}
    </div>
  ) : error && !results ? (
    <div className="space-y-3 py-2" role="alert">
      <p className="flex items-start gap-2 text-sm text-danger"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span>{error}</span></p>
      <Button variant="outline" onClick={() => (preview ? setError(null) : void load())} data-testid="button-publish-retry">Try again</Button>
    </div>
  ) : results ? (
    <div className="space-y-3 py-1" data-testid="publish-results">
      {results.stopped && (
        <div className="rounded-xl bg-warning-soft px-3 py-2.5 text-[13px] text-warning" role="alert" data-testid="publish-stopped">
          <p className="flex items-start gap-2"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span>Sending stopped: {results.stopped}</span></p>
        </div>
      )}
      <p className="text-sm">
        {[results.added && `${results.added} added`, results.updated && `${results.updated} updated`].filter(Boolean).join(", ") || `Nothing was sent to ${label}`}.
      </p>
      {results.failed.length > 0 && (
        <div className="space-y-1.5 rounded-xl bg-danger-soft px-3 py-2.5 text-[13px] text-danger" role="alert">
          <p className="font-medium">{plural(results.failed.length, "change didn't", "changes didn't")} go through.</p>
          <ul className="space-y-1">{results.failed.map((f) => <li key={f.key}><span className="font-medium">{f.name || "Someone"}</span>: {f.message}</li>)}</ul>
        </div>
      )}
      {stale && <Button variant="outline" onClick={() => setReqId((n) => n + 1)} data-testid="button-publish-look-again">Look again</Button>}
    </div>
  ) : nothing ? (
    <div className="space-y-2 py-2 text-sm" data-testid="publish-empty">
      <p>Nothing here needs sending to {label} right now.</p>
      {(preview?.skipped ?? []).map((s) => <p key={s} className="text-xs text-muted-foreground">{s}</p>)}
    </div>
  ) : (
    <div className="space-y-5">
      {preview?.scopeName && <p className="text-xs text-muted-foreground">To {preview.scopeName}.</p>}
      {groups.changed.length > 0 && (
        <Section title="Changed here" count={groups.changed.length}>
          {groups.changed.map((i) => (
            <li key={i.key} className={rowCls}>
              <p className="truncate text-[14px] font-medium">{i.app?.name ?? i.remote?.name}</p>
              {i.readOnly
                ? <p className="text-xs text-muted-foreground">{i.readOnly}</p>
                : <div className="space-y-1">{i.diffs.filter(sendable).map((d) => fieldRow(i, d))}</div>}
            </li>
          ))}
        </Section>
      )}
      {groups.local.length > 0 && (
        <Section title="Only in the app" count={groups.local.length}>
          {groups.local.map(localRow)}
        </Section>
      )}
      {(preview?.skipped ?? []).map((s) => <p key={s} className="text-xs text-muted-foreground">{s}</p>)}
    </div>
  );

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[100dvh] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto] max-sm:top-0 max-sm:h-[100dvh] max-sm:w-full max-sm:max-w-none max-sm:translate-y-0 max-sm:rounded-none sm:max-h-[90dvh]" data-testid="dialog-publish">
        <DialogHeader>
          <DialogTitle>{results ? `Sent to ${label}` : `Send changes to ${label}`}</DialogTitle>
          <DialogDescription>{results ? `Here is what happened. Nothing you left unticked was sent.` : `Choose what to send. ${label} is only changed when you confirm.`}</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 min-h-0 overflow-y-auto px-1">{body}</div>
        <DialogFooter>
          {results || !status.ready || error ? (
            <Button variant={results ? "default" : "outline"} onClick={onClose} data-testid="button-publish-close">{results ? "Done" : "Close"}</Button>
          ) : (
            <>
              <Button variant="outline" onClick={onClose} disabled={busy} data-testid="button-publish-cancel">Cancel</Button>
              <Button onClick={() => void send()} disabled={busy || loading || outgoing.length === 0} data-testid="button-publish-send">
                {busy && <Loader2 className="animate-spin" />}Send {plural(outgoing.length, "change", "changes")} to {label}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
