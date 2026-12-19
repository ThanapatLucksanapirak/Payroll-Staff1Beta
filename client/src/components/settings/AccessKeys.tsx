import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Copy, KeyRound, Loader2, LockOpen, MoreHorizontal, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api, errorMessage, queryClient } from "@/lib/api";
import { timeAgo } from "@/lib/doc";
import { useToast } from "@/hooks/use-toast";
import { useConfirm } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, Section } from "@/components/workspace/fields";

/** Matches PublicKey in server/adminApi.ts. The key itself is only ever in the answer to "make" or "replace". */
interface AccessKey {
  id: string;
  name: string;
  scopes: string[];
  status: "active" | "locked" | "removed";
  createdAt: string;
  lastUsedAt: string | null;
  lockedAt: string | null;
}

const KEY = ["/api/integration-keys"];

/**
 * Settings → Users → Access keys (owners only). A key lets the owner's dashboard
 * list, add, change and switch off the people who can sign in here.
 */
export function AccessKeysPanel() {
  const { toast } = useToast();
  const confirm = useConfirm();
  const list = useQuery<{ keys: AccessKey[] }>({ queryKey: KEY });
  const [creating, setCreating] = useState(false);
  const [replacing, setReplacing] = useState<AccessKey | null>(null);
  /** A key that was just made or replaced: shown once, then gone. */
  const [shown, setShown] = useState<{ name: string; secret: string } | null>(null);
  const keys = (list.data?.keys ?? []).filter((k) => k.status !== "removed");
  const refresh = () => queryClient.invalidateQueries({ queryKey: KEY });

  const run = async (title: string, fn: () => Promise<unknown>) => {
    try { await fn(); await refresh(); toast({ title }); } catch (e) { toast({ title: "Something went wrong", description: errorMessage(e), variant: "destructive" }); }
  };
  const remove = async (k: AccessKey) => {
    const ok = await confirm({ title: `Remove the key "${k.name}"?`, description: "Whatever uses this key stops working straight away. This can't be undone, but you can make a new key.", confirmLabel: "Remove key", destructive: true });
    if (ok) await run("Key removed", () => api("POST", `/api/integration-keys/${k.id}/revoke`));
  };
  const unlock = (k: AccessKey) => run("Key unlocked", () => api("POST", `/api/integration-keys/${k.id}/unlock`));

  return (
    <>
      <Section
        title="Access keys"
        description="A key lets your dashboard add, change and switch off the users above. It only works on your private network (Tailscale), never through the public address, and it can't change an owner."
        actions={<Button size="sm" variant="outline" onClick={() => setCreating(true)} data-testid="button-add-key"><Plus /> New key</Button>}
      >
        {list.isLoading ? <Skeleton className="h-16" /> : list.error ? (
          <p className="text-sm text-destructive">{errorMessage(list.error)}</p>
        ) : !keys.length ? (
          <p className="text-[13px] leading-snug text-muted-foreground" data-testid="text-no-keys">No keys yet. Make one when you connect the dashboard; until then nothing outside this app can manage users.</p>
        ) : (
          <ul className="-mx-5 divide-y border-t">
            {keys.map((k) => (
              <li key={k.id} className="flex items-center gap-3 px-5 py-2.5" data-testid={`row-key-${k.id}`}>
                <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    <span className="truncate">{k.name}</span>
                    {k.status === "locked" && <Badge variant="outline" className="border-destructive/40 text-destructive">Locked</Badge>}
                    {!k.scopes.includes("users:write") && <Badge variant="secondary">Read only</Badge>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {k.status === "locked" ? "Locked after too many wrong tries. Unlock it, or replace it if you didn't expect this." : k.lastUsedAt ? `Last used ${timeAgo(k.lastUsedAt)}` : "Not used yet"}
                    {k.status !== "locked" && ` · Made ${timeAgo(k.createdAt)}`}
                  </p>
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8" aria-label={`Actions for the key ${k.name}`} data-testid={`button-key-menu-${k.id}`}><MoreHorizontal className="h-4 w-4" /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {k.status === "locked" && <DropdownMenuItem onClick={() => void unlock(k)}><LockOpen className="mr-2 h-4 w-4" />Unlock</DropdownMenuItem>}
                    <DropdownMenuItem onClick={() => setReplacing(k)}><RefreshCw className="mr-2 h-4 w-4" />Replace with a new key</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => void remove(k)}><Trash2 className="mr-2 h-4 w-4" />Remove</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <KeyDialog open={creating} replacing={null} onClose={() => setCreating(false)} onMade={(v) => { setShown(v); void refresh(); }} />
      <KeyDialog open={!!replacing} replacing={replacing} onClose={() => setReplacing(null)} onMade={(v) => { setShown(v); void refresh(); }} />
      <ShowKeyDialog shown={shown} onClose={() => setShown(null)} />
    </>
  );
}

/** Make a key, or replace one. Both ask for the owner's password again. */
function KeyDialog({ open, replacing, onClose, onMade }: { open: boolean; replacing: AccessKey | null; onClose: () => void; onMade: (v: { name: string; secret: string }) => void }) {
  const [name, setName] = useState("Mission Control");
  const [readOnly, setReadOnly] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { if (open) { setName("Mission Control"); setReadOnly(false); setPassword(""); setError(""); } }, [open]);

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const r = replacing
        ? await api<{ key: AccessKey; secret: string }>("POST", `/api/integration-keys/${replacing.id}/rotate`, { password })
        : await api<{ key: AccessKey; secret: string }>("POST", "/api/integration-keys", { name: name.trim(), readOnly, password });
      onClose();
      onMade({ name: r.key.name, secret: r.secret });
    } catch (e) {
      setError(errorMessage(e));
    } finally { setBusy(false); }
  };
  const valid = !!password && (!!replacing || name.trim().length > 0);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{replacing ? `Replace the key "${replacing.name}"` : "New access key"}</DialogTitle>
          <DialogDescription>{replacing ? "You get a new key and the old one stops working straight away. Put the new one where the old one was." : "You'll see the key once, on the next screen. Copy it to the dashboard then."}</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (valid && !busy) void save(); }}>
          {!replacing && (
            <>
              <Field label="Name" hint="What uses this key, so you can tell keys apart."><Input value={name} maxLength={60} autoComplete="off" onChange={(e) => setName(e.target.value)} data-testid="input-key-name" /></Field>
              <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
                <Checkbox checked={readOnly} onCheckedChange={(v) => setReadOnly(v === true)} data-testid="checkbox-key-readonly" />
                <span>Read only <span className="block text-xs text-muted-foreground">Can list users, but can't add or change them.</span></span>
              </label>
            </>
          )}
          <Field label="Your password" error={error || undefined} hint="Asked again so nobody else at your screen can make a key.">
            <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} data-testid="input-key-password" />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy || !valid} data-testid="button-key-save">{busy && <Loader2 className="animate-spin" />}{replacing ? "Replace key" : "Make key"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ShowKeyDialog({ shown, onClose }: { shown: { name: string; secret: string } | null; onClose: () => void }) {
  const { toast } = useToast();
  const copy = async () => {
    if (!shown) return;
    try { await navigator.clipboard.writeText(shown.secret); toast({ title: "Key copied" }); } catch { toast({ title: "Couldn't copy", description: "Select the key and copy it instead.", variant: "destructive" }); }
  };
  return (
    <Dialog open={!!shown} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Copy your key now</DialogTitle>
          <DialogDescription>This is the only time the key "{shown?.name}" is shown. If you lose it, replace it with a new one.</DialogDescription>
        </DialogHeader>
        <div className="flex gap-2">
          <Input readOnly value={shown?.secret ?? ""} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} aria-label="Access key" data-testid="input-key-secret" />
          <Button type="button" variant="outline" onClick={() => void copy()} data-testid="button-key-copy"><Copy /> Copy</Button>
        </div>
        <p className="text-xs leading-snug text-muted-foreground">Keep it like a password: don't put it in an email or a chat. It works only on your private network.</p>
        <DialogFooter>
          <Button type="button" onClick={onClose} data-testid="button-key-done">I've copied it</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
