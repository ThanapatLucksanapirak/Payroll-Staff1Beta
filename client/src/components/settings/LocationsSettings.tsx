import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Check, Link2, Loader2, Plus, Trash2, Unlink } from "lucide-react";
import type { Site } from "@shared/schema";
import { DEFAULT_RULES } from "@shared/schema";
import { useApp } from "@/context/AppData";
import { api, errorMessage } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { useConfirm } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, Section } from "@/components/workspace/fields";
import { SiteDot } from "@/components/AppShell";
import { RulesEditor } from "./RulesEditor";
import { TimeClockSection } from "./TimeClockSettings";
import { cn } from "@/lib/utils";
import { PendingChangesProvider, usePendingRegistry } from "./pendingChanges";

// Location colours. Orange is left out: it is the Payroll brand accent, so a location dot in it would read as a selection.
const COLORS = ["#0f766e", "#2563eb", "#7c3aed", "#db2777", "#0891b2", "#ca8a04", "#16a34a", "#475569"];

export function LocationsSettings() {
  const app = useApp();
  const [selected, setSelected] = useState(app.site.id);
  const [creating, setCreating] = useState(false);
  const site = app.sites.find((s) => s.id === selected) ?? app.sites[0];
  const confirm = useConfirm();
  const [editorDirty, setEditorDirty] = useState(false);
  // Switching location drops the open editor's drafts: ask first.
  const choose = async (id: string) => {
    if (id === site.id) return;
    if (editorDirty && !(await confirm({ title: "Discard unsaved changes?", description: `Your changes to ${site.name} haven't been saved. Press Cancel, then Save changes, to keep them.`, confirmLabel: "Discard changes", destructive: true }))) return;
    setEditorDirty(false);
    setSelected(id);
  };

  return (
    <div className="grid gap-5 xl:grid-cols-[13rem_1fr]">
      <div className="h-fit rounded-xl border border-card-border bg-card p-1.5 shadow-card" role="list" aria-label="Locations">
        {app.sites.map((s) => (
          <button key={s.id} role="listitem" aria-current={s.id === site.id ? "true" : undefined} onClick={() => void choose(s.id)} className={cn("flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/35", s.id === site.id && "bg-primary/10 font-semibold text-primary hover:bg-primary/10")} data-testid={`button-location-${s.id}`}>
            <SiteDot color={s.color} /><span className="truncate flex-1">{s.name}</span>
            {s.archived && <Archive className="h-3.5 w-3.5 text-muted-foreground" />}
          </button>
        ))}
        <Button variant="ghost" size="sm" className="mt-1 w-full justify-start text-primary" onClick={() => setCreating(true)} data-testid="button-new-location"><Plus /> Add location</Button>
      </div>
      <SiteEditor key={site.id} site={site} onDirtyChange={setEditorDirty} onDeleted={() => setSelected(app.sites.find((s) => s.id !== site.id)?.id ?? "")} />
      <NewSiteDialog open={creating} onOpenChange={setCreating} onCreated={(s) => void choose(s.id)} />
    </div>
  );
}

function SiteEditor({ site, onDeleted, onDirtyChange }: { site: Site; onDeleted: () => void; onDirtyChange?: (dirty: boolean) => void }) {
  const app = useApp();
  const { toast } = useToast();
  const confirm = useConfirm();
  const [draft, setDraft] = useState<Site>(site);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(site), [site]);
  const pending = usePendingRegistry();
  const siteDirty = JSON.stringify(draft) !== JSON.stringify(site);
  const dirty = siteDirty || pending.count > 0;
  const unsavedLabels = [...(siteDirty ? ["Location"] : []), ...pending.labels];

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // Warn before leaving the page with unsaved changes: closing or reloading the
  // tab, and following a link elsewhere in the app (sidebar, tabs, buttons).
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const leave = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const to = new URL(a.href, window.location.href);
      if (to.origin !== window.location.origin) return;
      const samePage = to.pathname === window.location.pathname && (to.hash === window.location.hash || !to.hash.startsWith("#/")); // e.g. "Skip to content"
      if (samePage) return;
      if (!window.confirm("You have unsaved changes on this location. Leave without saving?")) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", leave, true);
    return () => { window.removeEventListener("beforeunload", warn); document.removeEventListener("click", leave, true); };
  }, [dirty]);

  const save = async () => {
    if (!draft.name.trim()) { toast({ title: "Give the location a name", variant: "destructive" }); return; }
    setSaving(true);
    try {
      if (siteDirty) {
        const { id, createdAt, ...patch } = draft;
        await api("PUT", `/api/sites/${site.id}`, { ...patch, name: patch.name.trim() });
      }
      await pending.saveAll();
      await app.refresh();
      toast({ title: "Changes saved", description: siteDirty ? "New timesheets use these rules. Existing ones keep theirs until you reapply." : undefined });
    } catch (e) {
      toast({ title: "Couldn't save", description: errorMessage(e), variant: "destructive" });
    } finally { setSaving(false); }
  };
  const discard = () => { setDraft(site); pending.discardAll(); };

  const remove = async () => {
    if (!(await confirm({ title: `Delete ${site.name}?`, description: "Its saved rates, Square and Toast connections and location-only categories are removed. Timesheets must be moved or deleted first.", confirmLabel: "Delete location", destructive: true, typeToConfirm: "DELETE" }))) return;
    try {
      await api("DELETE", `/api/sites/${site.id}`);
      onDeleted();
      await app.refresh();
      toast({ title: "Location deleted" });
    } catch (e) {
      toast({ title: "Couldn't delete", description: errorMessage(e), variant: "destructive" });
    }
  };

  return (
    <PendingChangesProvider registry={pending.registry}>
    <div className="min-w-0 space-y-5">
      <Section
        title="Location"
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => setDraft({ ...draft, archived: !draft.archived })} data-testid="button-archive-location"><Archive /> {draft.archived ? "Unarchive" : "Archive"}</Button>
            <Button variant="outline" size="sm" className="text-danger hover:text-danger" onClick={remove} disabled={app.sites.length <= 1} data-testid="button-delete-location"><Trash2 /> Delete</Button>
          </>
        }
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name"><Input value={draft.name} maxLength={80} onChange={(e) => setDraft({ ...draft, name: e.target.value })} data-testid="input-location-name" /></Field>
          <Field label="Address (optional)"><Input value={draft.address} onChange={(e) => setDraft({ ...draft, address: e.target.value })} /></Field>
          <Field label="Color">
            <div className="flex flex-nowrap gap-1.5">
              {COLORS.map((c) => (
                <button key={c} onClick={() => setDraft({ ...draft, color: c })} className={cn("h-7 w-7 shrink-0 rounded-full ring-offset-2 ring-offset-card transition-transform duration-150 hover:scale-110 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50", draft.color === c && "scale-110 ring-2 ring-foreground/30")} style={{ background: c }} aria-label={`Color ${c}`} aria-pressed={draft.color === c}>
                  {draft.color === c && <Check className="mx-auto h-3.5 w-3.5 text-white" />}
                </button>
              ))}
            </div>
          </Field>
          <Field label="Notes"><Textarea rows={2} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} /></Field>
        </div>
        {draft.archived && <p className="mt-3 text-xs text-muted-foreground">Archived locations are hidden from the switcher but their timesheets are kept.</p>}
      </Section>

      <Section title="Pay rules" description="How shifts at this location become full days, half days and pay.">
        <RulesEditor rules={draft.rules} siteLevel onChange={(rules) => setDraft({ ...draft, rules })} />
      </Section>

      <SquareSection site={site} draft={draft} onChange={setDraft} />

      <ToastSection site={site} />

      <TimeClockSection site={site} draft={draft} onChange={setDraft} />

      <div className={cn("z-10 -mx-1 flex items-center justify-end gap-2 rounded-xl border px-3 py-2.5 transition-shadow duration-200", dirty ? "glass sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] border-border/70 shadow-float md:bottom-4" : "border-transparent")} data-testid="bar-save">
        <span className="mr-auto min-w-0 text-xs text-muted-foreground" data-testid="text-save-status">
          {dirty ? <><b className="font-semibold text-foreground">Unsaved changes</b><span className="hidden sm:inline">: {unsavedLabels.join(", ")}</span></> : "All changes saved"}
        </span>
        <Button variant="outline" disabled={!dirty || saving} onClick={discard} data-testid="button-discard-location">Discard</Button>
        <Button disabled={!dirty || saving} onClick={save} data-testid="button-save-location">{saving && <Loader2 className="animate-spin" />}Save changes</Button>
      </div>
      <p className="-mt-3 px-1 text-xs text-muted-foreground">Settings on this page are saved together with Save changes. Adding or removing a kiosk device, connecting Square or Toast and the manager PIN happen right away.</p>
    </div>
    </PendingChangesProvider>
  );
}

function SquareSection({ site, draft, onChange }: { site: Site; draft: Site; onChange: (s: Site) => void }) {
  const app = useApp();
  const { toast } = useToast();
  const confirm = useConfirm();
  const connected = !!app.squareConnected[site.id];
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [locations, setLocations] = useState<{ id: string; name: string; timezone: string | null }[] | null>(null);

  useEffect(() => {
    if (!connected) { setLocations(null); return; }
    api<typeof locations>("GET", `/api/sites/${site.id}/square/locations`).then(setLocations).catch(() => setLocations([]));
  }, [connected, site.id]);

  const connect = async () => {
    setBusy(true);
    try {
      const r = await api<{ locations: NonNullable<typeof locations> }>("PUT", `/api/sites/${site.id}/square`, { token: token.trim() });
      setToken("");
      setLocations(r.locations);
      await app.refresh();
      toast({ title: "Square connected", description: `${r.locations.length} Square location${r.locations.length === 1 ? "" : "s"} found.` });
    } catch (e) {
      toast({ title: "Couldn't connect Square", description: errorMessage(e), variant: "destructive" });
    } finally { setBusy(false); }
  };
  const disconnect = async () => {
    if (!(await confirm({ title: "Disconnect Square?", description: `The access token for ${site.name} is removed from the database.`, confirmLabel: "Disconnect", destructive: true }))) return;
    await api("DELETE", `/api/sites/${site.id}/square`).catch(() => undefined);
    await app.refresh();
  };
  // Part of the location draft: saved with the page's Save changes button.
  const pick = (id: string) => {
    const l = locations?.find((x) => x.id === id);
    onChange({ ...draft, squareLocationId: id, squareLocationName: l?.name ?? "" });
  };

  return (
    <Section title="Square" description="Pull closed timecards straight from Square for this location." actions={connected ? <Badge variant="success"><Link2 />Connected</Badge> : <Badge variant="secondary">Not connected</Badge>}>
      {connected ? (
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Square location" className="min-w-0 flex-1 basis-64">
            {locations === null ? <div className="flex h-9 items-center text-sm text-muted-foreground"><Loader2 className="mr-2 h-4 w-4 animate-spin" />Loading…</div> : (
              <Select value={draft.squareLocationId || undefined} onValueChange={pick}>
                <SelectTrigger data-testid="select-square-location"><SelectValue placeholder={locations.length ? "Choose a location" : "No locations found"} /></SelectTrigger>
                <SelectContent>{locations.map((l) => <SelectItem key={l.id} value={l.id}>{l.name}{l.timezone ? ` · ${l.timezone}` : ""}</SelectItem>)}</SelectContent>
              </Select>
            )}
          </Field>
          <Button variant="outline" onClick={disconnect} data-testid="button-square-disconnect"><Unlink /> Disconnect</Button>
        </div>
      ) : (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void connect(); }}>
          <Field label="Access token" hint="From developer.squareup.com → your app → Credentials → Production access token. Needs Timecards and Merchant profile read access." className="min-w-0 flex-1 basis-64">
            <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="EAAA…" data-testid="input-square-token" />
          </Field>
          <Button type="submit" disabled={token.trim().length < 10 || busy} className="mb-5" data-testid="button-square-connect">{busy && <Loader2 className="animate-spin" />}Connect</Button>
        </form>
      )}
    </Section>
  );
}

type ToastStatus = { connected: false } | { connected: true; restaurantGuid: string; host: string; clientId: string };

function ToastSection({ site }: { site: Site }) {
  const { toast } = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const statusKey = ["/api/sites", site.id, "toast"];
  const q = useQuery<ToastStatus>({ queryKey: statusKey });
  const connected = q.data?.connected === true;
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [guid, setGuid] = useState("");
  const [host, setHost] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshAll = () => Promise.all([
    qc.invalidateQueries({ queryKey: statusKey }),
    qc.invalidateQueries({ queryKey: ["/api/sites", site.id, "employee-sync"] }),
  ]);

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, string> = { clientId: clientId.trim(), clientSecret: clientSecret.trim(), restaurantGuid: guid.trim() };
      if (host.trim()) body.host = host.trim();
      const r = await api<{ connected: true; employees: number }>("PUT", `/api/sites/${site.id}/toast`, body);
      setClientId(""); setClientSecret(""); setGuid(""); setHost("");
      await refreshAll();
      toast({ title: "Toast connected", description: `${r.employees} employee${r.employees === 1 ? "" : "s"} found.` });
    } catch (e) {
      setError(errorMessage(e));
    } finally { setBusy(false); }
  };
  const disconnect = async () => {
    if (!(await confirm({ title: "Disconnect Toast?", description: "Linked employees stay in the app; syncing with Toast stops until you connect again.", confirmLabel: "Disconnect", destructive: true }))) return;
    try {
      await api("DELETE", `/api/sites/${site.id}/toast`);
      await refreshAll();
      toast({ title: "Toast disconnected" });
    } catch (e) {
      toast({ title: "Couldn't disconnect Toast", description: errorMessage(e), variant: "destructive" });
    }
  };

  const ready = clientId.trim() && clientSecret.trim() && guid.trim();
  return (
    <Section title="Toast" description="Bring employees in from Toast for this location." actions={connected ? <Badge variant="success"><Link2 />Connected</Badge> : <Badge variant="secondary">Not connected</Badge>}>
      {q.data?.connected ? (
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Restaurant GUID" className="min-w-0 flex-1 basis-56"><p className="truncate font-mono text-sm" title={q.data.restaurantGuid} data-testid="text-toast-guid">{q.data.restaurantGuid}</p></Field>
          <Field label="Client ID" className="min-w-0 flex-1 basis-56"><p className="truncate text-sm" title={q.data.clientId} data-testid="text-toast-client-id">{q.data.clientId}</p></Field>
          <Button variant="outline" className="mb-0.5 max-sm:h-10" onClick={disconnect} data-testid="button-toast-disconnect"><Unlink /> Disconnect</Button>
        </div>
      ) : q.isLoading ? (
        <div className="flex h-9 items-center text-sm text-muted-foreground"><Loader2 className="mr-2 h-4 w-4 animate-spin" />Loading…</div>
      ) : (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (ready) void connect(); }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Client ID"><Input autoComplete="off" value={clientId} onChange={(e) => setClientId(e.target.value)} data-testid="input-toast-client-id" /></Field>
            <Field label="Client secret"><Input type="password" autoComplete="off" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} data-testid="input-toast-client-secret" /></Field>
            <Field label="Restaurant GUID" className="sm:col-span-2"><Input autoComplete="off" className="font-mono" value={guid} onChange={(e) => setGuid(e.target.value)} data-testid="input-toast-guid" /></Field>
          </div>
          <details className="group text-sm">
            <summary className="cursor-pointer select-none py-1 text-xs font-medium text-muted-foreground">Advanced</summary>
            <Field label="API host (optional)" className="mt-2 max-w-sm"><Input autoComplete="off" value={host} onChange={(e) => setHost(e.target.value)} placeholder="ws-api.toasttab.com" data-testid="input-toast-host" /></Field>
          </details>
          <p className="text-xs leading-snug text-muted-foreground">From Toast Web → Integrations → Toast API access. Standard (read-only) access is enough to bring employees in. Sending changes back to Toast needs write access to employees from Toast.</p>
          {error && <p className="text-xs font-medium text-destructive" role="alert" data-testid="text-toast-error">{error}</p>}
          <Button type="submit" disabled={!ready || busy} className="max-sm:h-10" data-testid="button-toast-connect">{busy && <Loader2 className="animate-spin" />}Connect Toast</Button>
        </form>
      )}
    </Section>
  );
}

function NewSiteDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: (s: Site) => void }) {
  const app = useApp();
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [copyFrom, setCopyFrom] = useState("default");
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const src = app.sites.find((s) => s.id === copyFrom);
      const s = await api<Site>("POST", "/api/sites", { name: name.trim(), color: COLORS[app.sites.length % COLORS.length], rules: src ? src.rules : DEFAULT_RULES });
      await app.refresh();
      onCreated(s);
      onOpenChange(false);
      setName("");
      toast({ title: `${s.name} added` });
    } catch (e) {
      toast({ title: "Couldn't add location", description: errorMessage(e), variant: "destructive" });
    } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle>Add a location</DialogTitle><DialogDescription>Each location has its own rules, saved rates and Square connection.</DialogDescription></DialogHeader>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void create(); }}>
          <Field label="Name"><Input autoFocus value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="e.g. Downtown" data-testid="input-new-location-name" /></Field>
          <Field label="Start with rules from">
            <Select value={copyFrom} onValueChange={setCopyFrom}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="default">Default rules</SelectItem>
                {app.sites.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <DialogFooter><Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button type="submit" disabled={!name.trim() || busy} data-testid="button-create-location">{busy && <Loader2 className="animate-spin" />}Add location</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
