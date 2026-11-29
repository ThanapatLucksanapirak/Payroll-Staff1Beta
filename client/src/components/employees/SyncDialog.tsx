import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { AlertTriangle, ChevronRight, Loader2 } from "lucide-react";
import { api, errorMessage, queryClient } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { FIELD_LABEL, type FieldDiff, type Preview, type PreviewItem, type SyncProvider } from "@shared/employeeSync";

type Choice = "later" | "keep" | "take";
type Field = FieldDiff["field"];

export interface SyncStatus { provider: SyncProvider; label: string; connected: boolean; ready: boolean; message: string | null; scopeName: string }
interface ApplyItem { key: string; fingerprint: string; action: "create" | "link" | "update" | "unlink"; employeeId?: string; fields?: Partial<Record<Field, "take" | "keep">>; sameAsHistory?: boolean }
interface ApplyResult { key: string; ok: boolean; employeeId: string | null; name: string; message: string }

const show = (v: string | boolean, field: Field) => (field === "active" ? (v ? "Active" : "Inactive") : v === "" ? "none" : String(v));
const contact = (r: { email: string; phone: string } | null) => [r?.email, r?.phone].filter(Boolean).join(" · ");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const Section = ({ title, count, children, hint }: { title: string; count: number; children: ReactNode; hint?: string }) => (
  <section className="space-y-2">
    <div>
      <h3 className="text-[13px] font-semibold">{title} <span className="tabular font-normal text-muted-foreground">({count})</span></h3>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
    <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/80">{children}</ul>
  </section>
);

/** Bring people in from a connected provider (Square): preview, choose, apply. */
export function SyncDialog({ siteId, status, employees, onClose }: {
  siteId: string; status: SyncStatus; employees: { id: string; name: string }[]; onClose: () => void;
}) {
  const base = `/api/sites/${siteId}/employee-sync/${status.provider}`;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(status.ready);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<{ ok: ApplyResult[]; failed: ApplyResult[]; created: number; linked: number; updated: number; unlinked: number } | null>(null);
  // Overrides only; defaults come from the rows themselves.
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [same, setSame] = useState<Record<string, boolean>>({});
  const [picks, setPicks] = useState<Record<string, Partial<Record<Field, Choice>>>>({});
  const [who, setWho] = useState<Record<string, string>>({});
  const [reqId, setReqId] = useState(0);

  const load = useCallback(async () => {
    setLoading(true); setError(null); setResults(null);
    setTicks({}); setSame({}); setPicks({}); setWho({});
    try { setPreview(await api<Preview>("POST", `${base}/preview`)); }
    catch (e) { setError(errorMessage(e)); } finally { setLoading(false); }
  }, [base]);
  useEffect(() => { if (status.ready) void load(); }, [status.ready, load, reqId]);

  const nameOf = useMemo(() => new Map(employees.map((e) => [e.id, e.name])), [employees]);

  const groups = useMemo(() => {
    const items = preview?.items ?? [];
    const fresh = items.filter((i) => i.kind === "new");
    const actionable = (i: PreviewItem) => i.kind === "linked" && !i.elsewhere && i.diffs.some((d) => d.state === "incoming" || d.state === "conflict" || d.state === "differs");
    return {
      fresh: fresh.filter((i) => i.remote?.active !== false),
      inactive: fresh.filter((i) => i.remote?.active === false),
      match: items.filter((i) => i.kind === "match"),
      ambiguous: items.filter((i) => i.kind === "ambiguous"),
      changed: items.filter(actionable),
      gone: items.filter((i) => i.kind === "gone" || (i.kind === "linked" && i.elsewhere)),
      inStep: items.filter((i) => i.kind === "linked" && !i.elsewhere && !actionable(i)).length,
    };
  }, [preview]);

  const defaultTick = (i: PreviewItem) => {
    // The Square account owner is only added when someone ticks them on purpose.
    if (i.kind === "new") return !!i.remote?.active && !i.blocked && !i.history && !i.readOnly;
    if (i.kind === "match") return true;
    return false;
  };
  const ticked = (i: PreviewItem) => ticks[i.key] ?? defaultTick(i);
  const choiceOf = (i: PreviewItem, d: FieldDiff): Choice => {
    const c = picks[i.key]?.[d.field];
    if (c) return c;
    if (i.kind === "linked" && d.state === "incoming" && d.field !== "name") return "take";
    return "later";
  };
  const fieldMap = (i: PreviewItem, diffs: FieldDiff[]) => {
    const m: Partial<Record<Field, "take" | "keep">> = {};
    for (const d of diffs) { const c = choiceOf(i, d); if (c !== "later") m[d.field] = c; }
    return m;
  };

  const outgoing = useMemo(() => {
    const out: ApplyItem[] = [];
    for (const i of preview?.items ?? []) {
      const head = { key: i.key, fingerprint: i.fingerprint };
      if (i.kind === "new") {
        if (!ticked(i) || i.blocked || (i.history && !same[i.key])) continue;
        out.push({ ...head, action: "create", ...(i.history ? { sameAsHistory: true } : {}) });
      } else if (i.kind === "match") {
        if (!ticked(i)) continue;
        out.push({ ...head, action: "link", employeeId: i.employeeId ?? undefined, fields: fieldMap(i, i.diffs.filter((d) => d.state === "differs")) });
      } else if (i.kind === "ambiguous") {
        if (who[i.key]) out.push({ ...head, action: "link", employeeId: who[i.key] });
      } else if (i.kind === "gone" || (i.kind === "linked" && i.elsewhere)) {
        if (ticked(i)) out.push({ ...head, action: "unlink", employeeId: i.employeeId ?? undefined });
      } else if (i.kind === "linked") {
        const diffs = i.diffs.filter((d) => d.state === "incoming" || d.state === "conflict" || d.state === "differs");
        const fields = fieldMap(i, diffs);
        if (Object.keys(fields).length) out.push({ ...head, action: "update", employeeId: i.employeeId ?? undefined, fields });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, ticks, same, picks, who]);

  // Say exactly what will be written: "Add 2, link 1".
  const applyLabel = useMemo(() => {
    const n = (a: ApplyItem["action"]) => outgoing.filter((o) => o.action === a).length;
    const parts = [
      n("create") && `add ${n("create")}`,
      n("link") && `link ${n("link")}`,
      n("update") && `update ${n("update")}`,
      n("unlink") && `unlink ${n("unlink")}`,
    ].filter(Boolean) as string[];
    if (!parts.length) return "Nothing to bring in";
    const text = parts.join(", ");
    return text.charAt(0).toUpperCase() + text.slice(1);
  }, [outgoing]);

  const apply = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api<{ results: ApplyResult[] }>("POST", `${base}/apply`, { items: outgoing });
      const actionOf = new Map(outgoing.map((o) => [o.key, o.action]));
      const ok = r.results.filter((x) => x.ok);
      const count = (a: ApplyItem["action"]) => ok.filter((x) => actionOf.get(x.key) === a).length;
      setResults({ ok, failed: r.results.filter((x) => !x.ok), created: count("create"), linked: count("link"), updated: count("update"), unlinked: count("unlink") });
      await queryClient.invalidateQueries({ queryKey: ["/api/sites", siteId, "employees"] });
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };

  const setPick = (key: string, field: Field, c: Choice) => setPicks((p) => ({ ...p, [key]: { ...p[key], [field]: c } }));
  const stale = !!results?.failed.some((f) => /changed since you looked/i.test(f.message));
  const label = status.label;
  const nothing = !!preview && !preview.items.some((i) => i.kind !== "local") && !loading;
  const nothingToDo = !!preview && !loading && outgoing.length === 0 && !groups.fresh.length && !groups.inactive.length && !groups.match.length && !groups.ambiguous.length && !groups.changed.length && !groups.gone.length;

  const diffRow = (i: PreviewItem, d: FieldDiff) => {
    const nameOnly = d.field === "name";
    const conflict = d.state === "conflict";
    return (
      <div key={d.field} className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
        <div className="min-w-0 flex-1 text-[13px]">
          <span className="font-medium">{FIELD_LABEL[d.field]}</span>
          {conflict && <span className="ml-2 text-xs font-medium text-warning">Changed in both places</span>}
          <span className="block truncate text-xs text-muted-foreground tabular">{show(d.app, d.field)} → {show(d.remote, d.field)}</span>
          {nameOnly && <span className="block text-xs text-muted-foreground">Names aren't changed by a sync, because pay history follows the name.</span>}
        </div>
        <Select value={choiceOf(i, d)} onValueChange={(v) => setPick(i.key, d.field, v as Choice)}>
          <SelectTrigger className="h-10 w-full sm:h-9 sm:w-44" aria-label={`${FIELD_LABEL[d.field]} for ${i.remote?.name ?? i.app?.name ?? ""}`} data-testid={`select-sync-${i.key}-${d.field}`}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="later">Decide later</SelectItem>
            <SelectItem value="keep">Keep the app's</SelectItem>
            {!nameOnly && <SelectItem value="take">Use {label}'s</SelectItem>}
          </SelectContent>
        </Select>
      </div>
    );
  };

  const rowCls = "flex flex-col gap-2 px-3 py-2.5";
  const tickRow = (i: PreviewItem, text: string, sub: ReactNode, extra?: ReactNode, disabled?: boolean) => (
    <li key={i.key} className={rowCls}>
      <label className={cn("flex min-h-10 items-start gap-3", disabled ? "opacity-70" : "cursor-pointer")}>
        <Checkbox className="mt-0.5" checked={!disabled && ticked(i)} disabled={disabled} onCheckedChange={(v) => setTicks((t) => ({ ...t, [i.key]: !!v }))} data-testid={`checkbox-sync-${i.key}`} />
        <span className="min-w-0 flex-1"><span className="block truncate text-[14px] font-medium">{text}</span><span className="block truncate text-xs text-muted-foreground">{sub}</span></span>
      </label>
      {extra}
    </li>
  );

  const body = !status.ready ? (
    <div className="space-y-3 py-2" data-testid="sync-not-ready">
      <p className="text-sm">{status.message ?? `${label} isn't ready yet.`}</p>
      <Button asChild variant="outline"><Link href="/settings/locations">Open location settings</Link></Button>
    </div>
  ) : loading ? (
    <div className="space-y-3" aria-busy="true" aria-label={`Looking at ${label}`}>
      {[0, 1, 2, 3].map((n) => <div key={n} className="flex items-center gap-3 rounded-xl border border-border/80 px-3 py-3"><Skeleton className="h-4 w-4" /><div className="flex-1 space-y-1.5"><Skeleton className="h-3.5 w-40 max-w-[60%]" /><Skeleton className="h-3 w-24" /></div></div>)}
    </div>
  ) : error && !results ? (
    <div className="space-y-3 py-2" role="alert">
      <p className="flex items-start gap-2 text-sm text-danger"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span>{error}</span></p>
      <Button variant="outline" onClick={() => (preview ? setError(null) : void load())} data-testid="button-sync-retry">Try again</Button>
    </div>
  ) : results ? (
    <div className="space-y-3 py-1" data-testid="sync-results">
      <p className="text-sm">
        {[results.created && `${results.created} added`, results.linked && `${results.linked} linked`, results.updated && `${results.updated} updated`, results.unlinked && `${results.unlinked} unlinked`].filter(Boolean).join(", ") || "Nothing was changed"}.
      </p>
      {results.failed.length > 0 && (
        <div className="space-y-1.5 rounded-xl bg-danger-soft px-3 py-2.5 text-[13px] text-danger" role="alert">
          <p className="font-medium">{plural(results.failed.length, "change didn't", "changes didn't")} go through.</p>
          <ul className="space-y-1">{results.failed.map((f) => <li key={f.key}><span className="font-medium">{f.name || "Someone"}</span>: {f.message}</li>)}</ul>
        </div>
      )}
      {stale && <Button variant="outline" onClick={() => setReqId((n) => n + 1)} data-testid="button-sync-look-again">Look again</Button>}
    </div>
  ) : nothing || nothingToDo ? (
    <div className="space-y-2 py-2 text-sm" data-testid="sync-empty">
      <p>{groups.inStep ? `${plural(groups.inStep, "person is", "people are")} already in step with ${label}.` : `No one to bring in from ${label} right now.`}</p>
      {(preview?.skipped ?? []).map((s) => <p key={s} className="text-xs text-muted-foreground">{s}</p>)}
    </div>
  ) : (
    <div className="space-y-5">
      {preview?.scopeName && <p className="text-xs text-muted-foreground">From {preview.scopeName}.</p>}
      {groups.fresh.length > 0 && (
        <Section title={`New in ${label}`} count={groups.fresh.length}>
          {groups.fresh.map((i) => tickRow(i, i.remote!.name, contact(i.remote) || "No email or phone", (i.blocked || i.history || i.readOnly) && (
            <div className="space-y-2 pl-7 text-xs">
              {i.blocked && <p className="text-danger">{i.blocked}</p>}
              {i.readOnly && <p className="text-muted-foreground">{i.readOnly}</p>}
              {i.history && !i.blocked && (
                <>
                  <p className="text-warning">{i.history}</p>
                  <label className="flex min-h-10 cursor-pointer items-center gap-2 text-[13px]"><Checkbox checked={!!same[i.key]} onCheckedChange={(v) => setSame((s) => ({ ...s, [i.key]: !!v }))} data-testid={`checkbox-sync-same-${i.key}`} />Same person</label>
                </>
              )}
            </div>
          ), !!i.blocked))}
        </Section>
      )}
      {groups.inactive.length > 0 && (
        <details className="group space-y-2" data-testid="sync-inactive">
          <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1.5 text-[13px] font-semibold [&::-webkit-details-marker]:hidden"><ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" />Inactive in {label} <span className="tabular font-normal text-muted-foreground">({groups.inactive.length})</span></summary>
          <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/80">
            {groups.inactive.map((i) => tickRow(i, i.remote!.name, contact(i.remote) || "No email or phone", (i.blocked || i.history) && (
              <div className="space-y-2 pl-7 text-xs">
                {i.blocked && <p className="text-danger">{i.blocked}</p>}
                {i.history && !i.blocked && (
                  <>
                    <p className="text-warning">{i.history}</p>
                    <label className="flex min-h-10 cursor-pointer items-center gap-2 text-[13px]"><Checkbox checked={!!same[i.key]} onCheckedChange={(v) => setSame((s) => ({ ...s, [i.key]: !!v }))} data-testid={`checkbox-sync-same-${i.key}`} />Same person</label>
                  </>
                )}
              </div>
            ), !!i.blocked))}
          </ul>
        </details>
      )}
      {groups.match.length > 0 && (
        <Section title="Already in the app" count={groups.match.length} hint="These look like people you already have. Linking keeps them together from now on.">
          {groups.match.map((i) => {
            const diffs = i.diffs.filter((d) => d.state === "differs");
            return (
              <li key={i.key} className={rowCls}>
                <label className="flex min-h-10 cursor-pointer items-start gap-3">
                  <Checkbox className="mt-0.5" checked={ticked(i)} onCheckedChange={(v) => setTicks((t) => ({ ...t, [i.key]: !!v }))} data-testid={`checkbox-sync-${i.key}`} />
                  <span className="min-w-0 flex-1"><span className="block truncate text-[14px] font-medium">Link {i.app?.name ?? i.remote?.name}</span><span className="block text-xs text-muted-foreground">Matched by {i.matchedBy === "email" ? "same email" : i.matchedBy === "previous" ? `an earlier link to ${label}` : "same name"}</span></span>
                </label>
                {i.nameWarning && <p className="pl-7 text-xs text-warning" data-testid={`text-sync-name-warning-${i.key}`}>{i.nameWarning}</p>}
                {ticked(i) && diffs.length > 0 && <div className="space-y-2 pl-7">{diffs.map((d) => diffRow(i, d))}</div>}
                {i.readOnly && <p className="pl-7 text-xs text-muted-foreground">{i.readOnly}</p>}
              </li>
            );
          })}
        </Section>
      )}
      {groups.ambiguous.length > 0 && (
        <Section title="Needs a choice" count={groups.ambiguous.length} hint={`More than one person in the app could be this ${label} person.`}>
          {groups.ambiguous.map((i) => (
            <li key={i.key} className={cn(rowCls, "sm:flex-row sm:items-center sm:gap-3")}>
              <div className="min-w-0 flex-1"><p className="truncate text-[14px] font-medium">{i.remote?.name}</p><p className="truncate text-xs text-muted-foreground">{contact(i.remote) || "No email or phone"}</p></div>
              <Select value={who[i.key] || "skip"} onValueChange={(v) => setWho((w) => ({ ...w, [i.key]: v === "skip" ? "" : v }))}>
                <SelectTrigger className="h-10 w-full sm:h-9 sm:w-52" aria-label={`Who is ${i.remote?.name}`} data-testid={`select-sync-${i.key}`}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="skip">Skip</SelectItem>
                  {/* Someone already picked for another row can't be this person too. */}
                  {i.candidates.filter((c) => c === who[i.key] || !Object.entries(who).some(([k, v]) => k !== i.key && v === c)).map((c) => <SelectItem key={c} value={c}>{nameOf.get(c) ?? "Someone in the app"}</SelectItem>)}
                </SelectContent>
              </Select>
            </li>
          ))}
        </Section>
      )}
      {groups.changed.length > 0 && (
        <Section title={`Changes from ${label}`} count={groups.changed.length}>
          {groups.changed.map((i) => (
            <li key={i.key} className={rowCls}>
              <p className="truncate text-[14px] font-medium">{i.app?.name ?? i.remote?.name}</p>
              {i.nameWarning && <p className="text-xs text-warning">{i.nameWarning}</p>}
              <div className="space-y-2">{i.diffs.filter((d) => d.state === "incoming" || d.state === "conflict" || d.state === "differs").map((d) => diffRow(i, d))}</div>
              {i.readOnly && <p className="text-xs text-muted-foreground">{i.readOnly}</p>}
            </li>
          ))}
        </Section>
      )}
      {groups.gone.length > 0 && (
        <Section title={`No longer at this ${label} location`} count={groups.gone.length} hint="They stay in the app. Unlinking just stops syncing them.">
          {groups.gone.map((i) => tickRow(i, i.app?.name ?? i.remote?.name ?? "Someone", "Unlink", undefined))}
        </Section>
      )}
      {groups.inStep > 0 && <p className="text-xs text-muted-foreground" data-testid="text-sync-in-step">{plural(groups.inStep, "person is", "people are")} already in step.</p>}
      {(preview?.skipped ?? []).map((s) => <p key={s} className="text-xs text-muted-foreground">{s}</p>)}
    </div>
  );

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[100dvh] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto] max-sm:top-0 max-sm:h-[100dvh] max-sm:w-full max-sm:max-w-none max-sm:translate-y-0 max-sm:rounded-none sm:max-h-[90dvh]" data-testid="dialog-sync">
        <DialogHeader>
          <DialogTitle>Bring in from {label}</DialogTitle>
          <DialogDescription>Choose what to add, link or update. Nothing changes until you confirm.</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 min-h-0 overflow-y-auto px-1">{body}</div>
        <DialogFooter>
          {results || !status.ready || error ? (
            <Button variant={results ? "default" : "outline"} onClick={onClose} data-testid="button-sync-close">{results ? "Done" : "Close"}</Button>
          ) : (
            <>
              <Button variant="outline" onClick={onClose} disabled={busy} data-testid="button-sync-cancel">Cancel</Button>
              <Button onClick={() => void apply()} disabled={busy || loading || outgoing.length === 0} data-testid="button-sync-apply">
                {busy && <Loader2 className="animate-spin" />}{applyLabel}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
