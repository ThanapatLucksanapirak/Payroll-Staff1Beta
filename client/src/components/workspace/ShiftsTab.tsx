import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Clock, FilePlus2, Pencil, Plus, Trash2 } from "lucide-react";
import type { EmployeeConfig, Shift, TimesheetDoc } from "@shared/schema";
import { employeeKey, normalizeName, round2, shiftEmployeeNames } from "@shared/engine";
import { daysBetween, todayISO } from "@shared/dates";
import { useApp } from "@/context/AppData";
import { api } from "@/lib/api";
import { applyProfile, deleteShifts, newManualShift, renameEmployee, syncEmployees, upsertShift } from "@/lib/doc";
import { useToast } from "@/hooks/use-toast";
import { useConfirm } from "@/components/ConfirmDialog";
import { ImportDialog, type ImportResult } from "@/components/import/ImportDialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, NumberInput, Section, TimeInput } from "./fields";
import { hasHiddenPay } from "@/components/pay/hiddenPay";
import { EmptyState } from "@/components/ui/empty-state";
import type { WsProps } from "./types";

const ALL = "__all__";
const SOURCE_LABELS: Record<string, string> = { csv: "CSV", square: "Square", toast: "Toast", manual: "Manual", legacy: "Imported", kiosk: "Kiosk" };
/** Table cell on md+, labelled block on phones. */
const cell = "py-1.5 pr-2 max-md:block max-md:p-0 max-md:before:mb-1 max-md:before:block max-md:before:text-xs max-md:before:font-medium max-md:before:text-muted-foreground max-md:before:content-[attr(data-label)]";
const PAGE = 150;

/**
 * Give someone on this timesheet another name: their shifts, their rate and what was typed
 * in for them by hand. With a name that is already here the two become one person, and a
 * shift both of them have counts once. Someone without a rate gets the new name's saved one.
 */
export function renameOnSheet(doc: TimesheetDoc, from: string, to: string, savedRates: EmployeeConfig[] = []): TimesheetDoc {
  const [was, now, name] = [employeeKey(from), employeeKey(to), normalizeName(to)];
  if (!name) return doc;
  const at = (s: Shift) => `${s.date}|${s.start}|${s.end}`;
  const have = new Set(was === now ? [] : doc.shifts.filter((s) => employeeKey(s.employee) === now).map(at));
  const next = renameEmployee({
    ...doc,
    shifts: doc.shifts.filter((s) => employeeKey(s.employee) !== was || !have.has(at(s))),
    manualEmployees: doc.manualEmployees.map((m) => (employeeKey(m.name) === was ? { ...m, name } : m)),
  }, from, name);
  const blank = (e: EmployeeConfig) => e.categoryId === "custom" && !e.fullDayRate && !e.halfDayRate && !e.hourlyRate;
  return { ...next, employees: next.employees.map((e) => (employeeKey(e.name) === now && blank(e) ? applyProfile([e], savedRates).employees[0]! : e)) };
}

/** The shifts of `from` that overlap one of `to` without being the same: after a merge both would be paid. */
export function overlapsInMerge(shifts: Shift[], from: string, to: string): Shift[] {
  const of = (name: string) => shifts.filter((s) => employeeKey(s.employee) === employeeKey(name));
  const theirs = of(to);
  return of(from).filter((a) => {
    const near = theirs.map((b) => { const d = daysBetween(a.date, b.date) * 1440; return { start: b.start + d, end: b.end + d }; });
    return !near.some((b) => b.start === a.start && b.end === a.end) && near.some((b) => Math.min(a.end, b.end) > Math.max(a.start, b.start));
  });
}

/**
 * Which imported shifts to add to a timesheet. Shifts from Square and from the time clock keep
 * their id, so one that is already here isn't added again, even if it now comes in under another
 * name or its times were changed here or there since: that would pay it twice. `changed` are
 * those with other times, for a person to check.
 */
export function shiftsToAdd(here: Shift[], incoming: Shift[]): { fresh: Shift[]; changed: Shift[] } {
  const at = (s: Shift) => `${employeeKey(s.employee)}|${s.date}|${s.start}|${s.end}`;
  const seen = new Set(here.map(at));
  const byId = new Map(here.filter((s) => /^(sq|ki)_/.test(s.id ?? "")).map((s) => [s.id, s]));
  const changed: Shift[] = [];
  const fresh = incoming.filter((s) => {
    const had = s.id ? byId.get(s.id) : undefined;
    if (!had) return !seen.has(at(s));
    if (had.date !== s.date || had.start !== s.start || had.end !== s.end || (had.breakMinutes ?? 0) !== (s.breakMinutes ?? 0)) changed.push(s);
    return false;
  });
  return { fresh, changed };
}

export function ShiftsTab(p: WsProps) {
  const app = useApp();
  const { toast } = useToast();
  const confirm = useConfirm();
  const { doc, site, edit, locked } = p;
  const names = useMemo(() => shiftEmployeeNames(doc.shifts).sort((a, b) => a.localeCompare(b)), [doc.shifts]);
  const [who, setWho] = useState(ALL);
  const [limit, setLimit] = useState(PAGE);
  // Everyone who is paid on this timesheet, with or without shifts: Rename / merge has to reach them all.
  const everyone = useMemo(() => {
    const m = new Map([...names, ...p.result.employees.map((e) => e.name)].map((n) => [employeeKey(n), n]));
    return [...m.values()].sort((a, b) => a.localeCompare(b));
  }, [names, p.result.employees]);
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);

  const rows = useMemo(() => {
    const r = who === ALL ? doc.shifts : doc.shifts.filter((s) => employeeKey(s.employee) === employeeKey(who));
    return [...r].sort((a, b) => a.date.localeCompare(b.date) || a.employee.localeCompare(b.employee) || a.start - b.start);
  }, [doc.shifts, who]);

  const setShift = (s: Shift, key?: string) => edit((d) => upsertShift(d, s), key);

  const append = async (r: ImportResult) => {
    let profile: EmployeeConfig[] = [];
    if (app.prefs.autoApplySavedRates) profile = await api<EmployeeConfig[]>("GET", `/api/sites/${site.id}/wages`).catch(() => []);
    if (hasHiddenPay(profile)) profile = []; // zeros, not saved rates
    const { fresh, changed } = shiftsToAdd(doc.shifts, r.shifts);
    const added = fresh.length;
    edit((d) => {
      const shifts = [...d.shifts, ...fresh];
      return { ...d, shifts, employees: syncEmployees(shifts, d.employees, site, profile) };
    });
    const dupes = r.shifts.length - added - changed.length;
    const notes = [
      dupes ? `${dupes} already here ${dupes === 1 ? "was" : "were"} skipped.` : "",
      changed.length
        ? `${changed.length} shift${changed.length === 1 ? " has" : "s have"} other times here than ${r.source === "kiosk" ? "on the time clock" : "in Square"} and ${changed.length === 1 ? "was" : "were"} left as ${changed.length === 1 ? "it is" : "they are"}: ${changed.slice(0, 3).map((s) => `${s.employee} on ${s.date}`).join(", ")}${changed.length > 3 ? ", …" : ""}. Check ${changed.length === 1 ? "it" : "them"} on this tab.`
        : "",
    ].filter(Boolean).join(" ");
    toast({ title: `${added} shift${added === 1 ? "" : "s"} added`, description: notes || undefined, ...(changed.length ? { variant: "destructive" as const } : {}) });
  };

  return (
    <div className="space-y-4">
      <Section
        title={`Shifts (${doc.shifts.length})`}
        description="Every punch used to calculate pay. Times after midnight roll into the next day automatically."
        actions={!locked && (
          <>
            {everyone.length > 0 && <Button variant="outline" size="sm" onClick={() => setRenaming(true)} data-testid="button-rename-employee"><Pencil /> Rename / merge</Button>}
            <Button variant="outline" size="sm" onClick={() => setImporting(true)} data-testid="button-add-data"><FilePlus2 /> Import more</Button>
            <Button size="sm" onClick={() => setAdding(true)} data-testid="button-add-shift"><Plus /> Add shift</Button>
          </>
        )}
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Select value={who} onValueChange={(v) => { setWho(v); setLimit(PAGE); }}>
            <SelectTrigger className="w-56" data-testid="select-shift-employee"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All employees ({names.length})</SelectItem>
              {names.map((n) => <SelectItem key={n} value={n}>{n}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>

        {rows.length === 0 ? <EmptyState compact icon={Clock} title="No shifts yet" description={locked ? "This timesheet has no shifts." : "Add a shift by hand or import more from Square, a CSV or a PDF."} /> : (
          <div className="md:-mx-5 md:overflow-x-auto md:px-5">
            {/* Phone: each shift is a small stacked card (labels from data-label). md+: a regular table. */}
            <table className="w-full text-sm max-md:block md:min-w-[48rem]">
              <thead className="max-md:hidden">
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-2 font-medium">Employee</th><th className="pb-2 pr-2 font-medium">Date</th><th className="pb-2 pr-2 font-medium">In</th>
                  <th className="pb-2 pr-2 font-medium">Out</th><th className="pb-2 pr-2 font-medium">Break (min)</th><th className="pb-2 pr-4 font-medium text-right">Hours</th>
                  <th className="pb-2 pr-2 font-medium">Role</th><th className="pb-2 pr-2 font-medium">Source</th><th className="pb-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="max-md:block">
                {rows.slice(0, limit).map((s) => {
                  const hrs = round2((s.end - s.start - s.breakMinutes) / 60);
                  return (
                    <tr key={s.id} className="border-t border-border/60 max-md:grid max-md:grid-cols-6 max-md:gap-x-2 max-md:gap-y-2.5 max-md:py-3" data-testid={`row-shift-${s.id}`}>
                      <td className="max-w-[12rem] truncate whitespace-nowrap py-1.5 pr-2 font-medium max-md:col-span-5 max-md:max-w-none max-md:self-center max-md:p-0 max-md:text-[15px]">{s.employee}</td>
                      <td data-label="Date" className={cn(cell, "w-40 max-md:order-2 max-md:col-span-4 max-md:w-auto")}><Input type="date" className="h-8 max-md:h-10" aria-label={`Date, ${s.employee}`} value={s.date} disabled={locked} onChange={(e) => /^\d{4}-\d{2}-\d{2}$/.test(e.target.value) && setShift({ ...s, date: e.target.value })} /></td>
                      <td data-label="In" className={cn(cell, "w-32 max-md:order-4 max-md:col-span-3 max-md:w-auto")}><TimeInput className="h-8 max-md:h-10" aria-label={`Clock in, ${s.employee}`} value={s.start} disabled={locked} onChange={(m) => setShift({ ...s, start: m, end: rollEnd(m, s.end) })} /></td>
                      <td data-label="Out" className={cn(cell, "w-32 max-md:order-5 max-md:col-span-3 max-md:w-auto")}>
                        <div className="flex items-center gap-1">
                          <TimeInput className="h-8 max-md:h-10" aria-label={`Clock out, ${s.employee}`} value={s.end} disabled={locked} onChange={(m) => setShift({ ...s, end: rollEnd(s.start, m) })} />
                          {s.end > 1440 && <span className="shrink-0 text-[11px] font-medium text-muted-foreground" title="Ends the next day">+1 day</span>}
                        </div>
                      </td>
                      <td data-label="Break (min)" className={cn(cell, "w-20 max-md:order-3 max-md:col-span-2 max-md:w-auto")}><NumberInput className="[&_input]:h-8 max-md:[&_input]:h-10" aria-label={`Break minutes, ${s.employee}`} step="1" value={s.breakMinutes} disabled={locked} onChange={(n) => setShift({ ...s, breakMinutes: Math.round(n) }, `brk:${s.id}`)} /></td>
                      <td data-label="Hours" className={cn(cell, "pr-4 text-right tabular max-md:order-7 max-md:col-span-1 max-md:pr-0 max-md:text-[15px] max-md:font-semibold", hrs <= 0 && "text-destructive")}>{hrs}</td>
                      <td data-label="Role" className={cn(cell, "w-32 max-md:order-6 max-md:col-span-3 max-md:w-auto")}><Input className="h-8 max-md:h-10" aria-label={`Role, ${s.employee}`} value={s.role} disabled={locked} onChange={(e) => setShift({ ...s, role: e.target.value }, `role:${s.id}`)} /></td>
                      <td data-label="Source" className={cn(cell, "max-md:order-8 max-md:col-span-2")}><Badge variant="secondary" className="font-medium">{SOURCE_LABELS[s.source] ?? s.source}</Badge></td>
                      <td className="py-1.5 text-right max-md:order-1 max-md:col-span-1 max-md:-my-1.5 max-md:p-0">
                        {!locked && <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive max-md:h-10 max-md:w-10" aria-label={`Delete shift, ${s.employee} ${s.date}`} onClick={() => edit((d) => deleteShifts(d, [s.id]))} data-testid={`button-delete-shift-${s.id}`}><Trash2 /></Button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {rows.length > limit && <div className="pt-3 text-center"><Button variant="outline" size="sm" onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, rows.length - limit)} more of {rows.length - limit}</Button></div>}
          </div>
        )}
      </Section>

      {renaming && <RenameDialog
        siteId={doc.siteId}
        first={who === ALL ? (everyone.length === 1 ? everyone[0]! : "") : who}
        names={everyone}
        onClose={() => setRenaming(false)}
        onSave={async (from, to) => {
          const merging = everyone.some((n) => employeeKey(n) === employeeKey(to)) && employeeKey(to) !== employeeKey(from);
          const double = merging ? overlapsInMerge(doc.shifts, from, to) : [];
          const check = double.length ? ` ${double.length === 1 ? "One shift overlaps" : `${double.length} shifts overlap`} with other times (${double.slice(0, 3).map((s) => app.date(s.date)).join(", ")}${double.length > 3 ? ", …" : ""}) and both would be paid. After merging, delete the wrong ${double.length === 1 ? "one" : "ones"} on this tab.` : "";
          if (merging && !(await confirm({ title: `Merge ${from} into ${to}?`, description: `All of ${from}'s shifts and pay move to ${to}. A shift both have counts once. ${to}'s pay rates are kept.${check}`, confirmLabel: "Merge" }))) return;
          let rates: EmployeeConfig[] = [];
          if (app.prefs.autoApplySavedRates) rates = await api<EmployeeConfig[]>("GET", `/api/sites/${site.id}/wages`).catch(() => []);
          if (hasHiddenPay(rates)) rates = []; // zeros, not saved rates
          edit((d) => renameOnSheet(d, from, to, rates));
          setWho(ALL);
          setRenaming(false);
        }}
      />}
      <AddShiftDialog open={adding} onOpenChange={setAdding} names={names} defaultDate={doc.periodEnd || todayISO(site.rules.timezone)}
        onAdd={(s) => edit((d) => { const shifts = [...d.shifts, s]; return { ...d, shifts, employees: syncEmployees(shifts, d.employees, site) }; })} />
      <ImportDialog open={importing} onOpenChange={setImporting} site={site} mode="append" onComplete={append} />
    </div>
  );
}

function rollEnd(start: number, end: number) {
  const e = end % 1440;
  return e <= start % 1440 ? e + 1440 : e;
}

function RenameDialog({ siteId, first, names, onClose, onSave }: { siteId: string; first: string; names: string[]; onClose: () => void; onSave: (from: string, to: string) => void }) {
  const [from, setFrom] = useState(first);
  const [to, setTo] = useState(first);
  // Suggest the staff list too: the right name is often one that isn't on this timesheet yet.
  const staff = useQuery<{ name: string }[]>({ queryKey: ["/api/sites", siteId, "employees"] });
  const options = [...new Map([...names, ...(staff.data ?? []).map((e) => e.name)].map((n) => [employeeKey(n), n])).values()].filter((n) => employeeKey(n) !== employeeKey(from)).sort((a, b) => a.localeCompare(b));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Rename / merge</DialogTitle>
          <DialogDescription>Changes a name on this timesheet only. Use a name that is already here to merge two people.</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (from && to.trim() && to.trim() !== from) onSave(from, to); }}>
          <Field label="Person">
            <Select value={from} onValueChange={(v) => { setFrom(v); setTo(v); }}>
              <SelectTrigger data-testid="select-rename-person"><SelectValue placeholder="Choose who to rename" /></SelectTrigger>
              <SelectContent>{names.map((n) => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
          <Field label="New name"><Input list="ws-names" autoFocus={!!first} value={to} maxLength={120} disabled={!from} onChange={(e) => setTo(e.target.value)} data-testid="input-rename-employee" /></Field>
          <datalist id="ws-names">{options.map((n) => <option key={n} value={n} />)}</datalist>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!from || !to.trim() || to.trim() === from} data-testid="button-rename-employee-save">Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AddShiftDialog({ open, onOpenChange, names, defaultDate, onAdd }: { open: boolean; onOpenChange: (o: boolean) => void; names: string[]; defaultDate: string; onAdd: (s: Shift) => void }) {
  const [name, setName] = useState("");
  const [date, setDate] = useState(defaultDate);
  const [start, setStart] = useState(600);
  const [end, setEnd] = useState(1260);
  const [brk, setBrk] = useState(0);
  const valid = name.trim() && /^\d{4}-\d{2}-\d{2}$/.test(date);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm" onOpenAutoFocus={() => { setDate(defaultDate); }}>
        <DialogHeader><DialogTitle>Add shift</DialogTitle><DialogDescription className="sr-only">Pick the person, date and times for the new shift.</DialogDescription></DialogHeader>
        <div className="space-y-3">
          <Field label="Employee"><Input list="ws-add-names" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" data-testid="input-add-shift-name" /></Field>
          <datalist id="ws-add-names">{names.map((n) => <option key={n} value={n} />)}</datalist>
          <Field label="Date"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} data-testid="input-add-shift-date" /></Field>
          <div className="grid grid-cols-3 gap-2">
            <Field label="In"><TimeInput value={start} onChange={setStart} /></Field>
            <Field label="Out"><TimeInput value={end} onChange={setEnd} /></Field>
            <Field label="Break (min)"><NumberInput step="1" value={brk} onChange={(n) => setBrk(Math.round(n))} /></Field>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!valid} onClick={() => { onAdd(newManualShift(name.trim().replace(/\s+/g, " "), date, start, end, brk)); onOpenChange(false); setName(""); }} data-testid="button-add-shift-save">Add</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
