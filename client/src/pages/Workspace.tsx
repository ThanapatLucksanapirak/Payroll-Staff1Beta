import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Banknote, Mail, BookOpen, Check, ChevronDown, ChevronLeft, Circle, CloudOff, Download, FileDown, FileSpreadsheet, FileText, Files, ListChecks, Loader2, Lock, Redo2, RefreshCw, Save, Table2, Undo2 } from "lucide-react";
import { computePayroll } from "@shared/engine";
import type { EmployeeConfig, TimesheetSummary } from "@shared/schema";
import type { ClockShift } from "@shared/payrollChecklist";
import { computeTimesheet, journalCsv, ytdStatementMap } from "@shared/payExtras";
import { useApp } from "@/context/AppData";
import { useTimesheet, type SaveState } from "@/hooks/useTimesheet";
import { downloadBlob, safeFilename, timeAgo } from "@/lib/doc";
import { confirmFinal, takeCheck, withClockShifts } from "@/lib/closing";
import { shiftsToCsv } from "@shared/importers/csv";
import { api, errorMessage } from "@/lib/api";
import { can, canEdit, isAccountant, isAdmin } from "@/lib/roles";
import { useToast } from "@/hooks/use-toast";
import { useConfirm } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PayrollTab } from "@/components/workspace/PayrollTab";
import { RatesTab } from "@/components/workspace/RatesTab";
import { ShiftsTab } from "@/components/workspace/ShiftsTab";
import { DetailsTab } from "@/components/workspace/DetailsTab";
import { SiteDot } from "@/components/AppShell";
import { PayrollChecklistDialog } from "@/components/timeclock/PayrollChecklist";
import { usePaySync } from "@/hooks/usePaySync";
import { invalidatePay, usePaySettings, useYtd } from "@/lib/pay";
import { ExtrasTab } from "@/components/pay/ExtrasTab";
import { ReopenDialog } from "@/components/pay/ReopenDialog";
import { hasHiddenPay } from "@/components/pay/hiddenPay";
import { VarianceCard } from "@/components/pay/VarianceCard";
import { PublishPanel } from "@/components/pay/PublishPanel";
import { ShareDialog, type ReportKind } from "@/components/pay/ShareDialog";

export function WorkspacePage({ id }: { id: string }) {
  const app = useApp();
  const { toast } = useToast();
  const confirm = useConfirm();
  const readOnly = !canEdit(app.user);
  const accountant = isAccountant(app.user);
  const seesPay = can(app.user, "pay.view");
  const ts = useTimesheet(id, { autosave: app.prefs.autosave && !readOnly, seesPay });
  const [tab, setTab] = useState("payroll");
  const [focusFlagged, setFocusFlagged] = useState(0);
  const [checklist, setChecklist] = useState(() => takeCheck(id)); // asked for from "Mark as final" in the list
  const [sharing, setSharing] = useState(false);
  const doc = ts.doc;
  const createdAt = useQuery<TimesheetSummary[]>({ queryKey: ["/api/timesheets"] }).data?.find((t) => t.id === id)?.createdAt ?? null;
  const site = (doc && app.sites.find((s) => s.id === doc.siteId)) || app.site;

  // Follow the timesheet's location in the header switcher
  useEffect(() => { if (doc && doc.siteId !== app.site.id && app.sites.some((s) => s.id === doc.siteId)) app.setSiteId(doc.siteId); }, [doc?.siteId]); // eslint-disable-line react-hooks/exhaustive-deps

  const result = useMemo(() => (doc ? computeTimesheet(doc, app.categories) : null), [doc, app.categories]);
  // Pay extras: keep a draft in step with the location (holidays, standing items, advances, rate history).
  const paySync = usePaySync({ id, doc, edit: ts.edit, enabled: !readOnly && !ts.payHidden, categories: app.categories });
  const pay = usePaySettings(doc?.siteId ?? app.site.id);
  const ytdYear = Number((result?.periodEnd || new Date().toISOString()).slice(0, 4));
  const ytd = useYtd(doc?.siteId ?? app.site.id, ytdYear, id, !!doc);
  // Hidden amounts for someone who may see pay: this page's idea of their access may be out of date.
  useEffect(() => { if (ts.payHidden && seesPay) void app.refresh(); }, [doc]); // eslint-disable-line react-hooks/exhaustive-deps
  const [reopening, setReopening] = useState(false);
  // After finalizing here, load the server's copy (it snapshots the extras and records advance repayments).
  const finalizing = useRef(false);
  const prevStatus = useRef<string | null>(null);
  useEffect(() => {
    if (!doc) return;
    if (prevStatus.current === "draft" && doc.status === "final") finalizing.current = true;
    prevStatus.current = doc.status;
  }, [doc?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (finalizing.current && ts.saveState === "saved" && !ts.dirty) { finalizing.current = false; invalidatePay(doc?.siteId ?? app.site.id); void ts.reload(); }
  }, [ts.saveState, ts.dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  // "Mark as final" saves straight away (autosave on or off), once the edit has rendered.
  const [finalRequested, setFinalRequested] = useState(false);
  useEffect(() => {
    if (finalRequested && doc?.status === "final") {
      setFinalRequested(false);
      void ts.save().then((ok) => { if (ok) toast({ title: "Marked as final", description: "It's locked. Use Export to download the PDFs or email them." }); });
    }
  }, [finalRequested, doc?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (ts.loadError) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center space-y-3">
        <AlertTriangle className="mx-auto h-8 w-8 text-muted-foreground" />
        <p className="text-sm">{ts.loadError}</p>
        <div className="flex justify-center gap-2">
          <Button variant="outline" onClick={ts.reload}><RefreshCw /> Retry</Button>
          <Button asChild variant="ghost"><Link href="/timesheets">Back to timesheets</Link></Button>
        </div>
      </div>
    );
  }
  // The amounts are still the hidden ones from before access came back: wait for the real ones.
  if (!doc || !result || (ts.payHidden && seesPay)) {
    return <div className="mx-auto max-w-7xl space-y-5 px-4 py-8 sm:px-8"><Skeleton className="h-4 w-24" /><Skeleton className="h-9 w-80" /><Skeleton className="h-9 w-72 rounded-[10px]" /><div className="grid gap-4 sm:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24 rounded-xl" />)}</div><Skeleton className="h-64 rounded-xl" /></div>;
  }

  const locked = doc.status === "final" || readOnly || ts.payHidden;
  const title = doc.label || doc.filename || "Untitled timesheet";
  const periodTitle = result.periodStart ? `${app.date(result.periodStart)} – ${app.date(result.periodEnd)}` : "No dates yet";
  const props = { doc, result, site, locked, edit: ts.edit };

  /** The same PDF as Export, as bytes (for emailing). */
  const makePdf = async (kind: ReportKind): Promise<ArrayBuffer> => {
    const pdf = await import("@/lib/pdf");
    const o = { result, prefs: app.prefs, site, title: doc.label || `Payroll ${periodTitle}`, notes: doc.notes, ytd: ytd.data ? ytdStatementMap(ytd.data.rows, result) : undefined, ytdYear, cash: pay.settings.cash, draft: doc.status !== "final" };
    const build = kind === "summary" ? pdf.buildSummaryPdf : kind === "statements" ? pdf.buildPayStatementsPdf : kind === "payout" ? pdf.buildPayoutSheetPdf : pdf.buildPayrollPdf;
    return build(o).output("arraybuffer");
  };
  const admin = isAdmin(app.user);
  const canShare = admin && doc.status === "final" && !ts.dirty;
  /** Why "Email PDFs…" is greyed out, if it is. */
  const shareBlocked = doc.status !== "final" ? "Mark as final first" : ts.dirty ? "Save changes first" : null;
  const canFinalize = !readOnly && doc.status === "draft";
  /** Add hours the time clock has and this timesheet lacks (from "Mark as final" or the checklist). */
  const addHours = async (shifts: ClockShift[]) => {
    const profile = app.prefs.autoApplySavedRates ? await api<EmployeeConfig[]>("GET", `/api/sites/${site.id}/wages`).catch(() => []) : [];
    ts.edit((d) => withClockShifts(d, shifts, site, hasHiddenPay(profile) ? [] : profile));
    setTab("shifts");
    toast({ title: `${shifts.length} shift${shifts.length === 1 ? "" : "s"} added`, description: "Check the hours and pay, then mark it as final." });
  };
  const askFinal = (question: string) => confirmFinal(confirm, { title: question, isOwner: app.user.role === "owner", siteId: doc.siteId, start: result.periodStart, end: result.periodEnd, id, doc, createdAt, onAdd: locked ? undefined : (s) => void addHours(s) });
  const markFinal = async () => {
    if (!(await askFinal(`Mark “${title}” as final?`))) return;
    ts.edit((d) => ({ ...d, status: "final" }));
    setFinalRequested(true);
  };

  const exportPdf = async (kind: "report" | "summary" | "statements" | "payout" = "report", quiet = false) => {
    try {
      const pdf = await import("@/lib/pdf");
      // YTD on statements: finalized timesheets of the year (other than this one) plus this one.
      const o = { result, prefs: app.prefs, site, title: doc.label || `Payroll ${periodTitle}`, notes: doc.notes, ytd: ytd.data ? ytdStatementMap(ytd.data.rows, result) : undefined, ytdYear, cash: pay.settings.cash, draft: doc.status !== "final" };
      if (kind === "summary") pdf.downloadSummaryPdf({ ...o, fileBase: `${base}_manager_summary` });
      else if (kind === "statements") pdf.downloadPayStatementsPdf({ ...o, fileBase: `${base}_pay_statements` });
      else if (kind === "payout") pdf.downloadPayoutSheetPdf({ ...o, fileBase: `${base}_payout` });
      else pdf.downloadPayrollPdf({ ...o, fileBase: `${base}_payroll` });
      if (!quiet) downloaded(({ report: "Full report", summary: "Manager summary", statements: "Pay statements", payout: "Pay-out sheet" } as const)[kind] + " (PDF)");
    } catch (e) { toast({ title: "PDF export failed", description: errorMessage(e), variant: "destructive" }); }
  };
  // The file arrives silently in most browsers: say it did.
  const downloaded = (what: string) => toast({ title: `${what} downloaded`, description: doc.status === "final" ? undefined : "This is a draft: numbers can still change." });
  const base = safeFilename(`${site.name} ${doc.label || result.periodStart || "payroll"}${doc.status === "final" ? "" : " DRAFT"}`);

  return (
    <div className="mx-auto max-w-[94rem] px-4 pb-16 sm:px-8">
      {/* Sticky toolbar: keeps save state, undo/redo and export in reach */}
      <div className="glass sticky top-0 z-30 -mx-4 border-b border-border/60 px-4 pb-3 pt-4 sm:-mx-8 sm:px-8 md:pt-6" data-testid="workspace-toolbar">
        <Link href="/timesheets" className="mb-1 inline-flex items-center gap-0.5 text-[13px] font-medium text-primary hover:underline" data-testid="link-back" aria-label="Back to timesheets">
          <ChevronLeft className="h-4 w-4" />Timesheets
        </Link>
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1 max-sm:basis-full sm:min-w-[20rem]">
            <h1 className="flex items-center gap-x-2.5 text-[20px] font-bold leading-7 tracking-tight sm:text-[26px] sm:leading-8">
              <span className="line-clamp-1 break-all sm:break-words" data-testid="text-timesheet-title">{title}</span>
              {doc.status === "final" ? <Badge variant="success"><Lock />Final</Badge> : <Badge variant="secondary">Draft</Badge>}
            </h1>
            <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground"><span className="inline-flex items-center gap-1.5 whitespace-nowrap"><SiteDot color={site.color} />{site.name}</span><span aria-hidden className="hidden sm:inline">·</span><span className="basis-full whitespace-nowrap tabular sm:basis-auto">{periodTitle}</span></p>
          </div>
          <div className="ml-auto flex w-full flex-wrap items-center gap-1 sm:w-auto">
            <SaveIndicator state={ts.saveState} error={ts.saveError} savedAt={ts.lastSavedAt} legacy={ts.legacy} />
            <div className="mx-1 hidden h-5 w-px bg-border sm:block" aria-hidden />
            <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="max-sm:h-10 max-sm:w-10" onClick={ts.undo} disabled={!ts.canUndo} aria-label="Undo" data-testid="button-undo"><Undo2 /></Button></TooltipTrigger><TooltipContent>Undo (Ctrl+Z)</TooltipContent></Tooltip>
            <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="max-sm:h-10 max-sm:w-10" onClick={ts.redo} disabled={!ts.canRedo} aria-label="Redo" data-testid="button-redo"><Redo2 /></Button></TooltipTrigger><TooltipContent>Redo (Ctrl+Shift+Z)</TooltipContent></Tooltip>
            {!readOnly && (!app.prefs.autosave || ts.saveState === "error" || ts.legacy) && (
              <Button variant="outline" size="sm" className="max-sm:h-10" onClick={() => ts.save()} disabled={ts.saveState === "saving" || (!ts.dirty && !ts.legacy)} data-testid="button-save"><Save /> Save</Button>
            )}
            {/* The two main actions, always visible with their labels: Mark as final, then Export. */}
            <div className="ml-auto flex items-center gap-1.5 sm:ml-1">
              {canFinalize && (
                <Button size="sm" className="max-sm:h-10" onClick={() => void markFinal()} disabled={ts.saveState === "saving" || ts.saveState === "conflict"} data-testid="button-mark-final"><Lock />Mark as final</Button>
              )}
              {can(app.user, "export") && <DropdownMenu>
                <DropdownMenuTrigger asChild><Button size="sm" variant={doc.status === "draft" ? "outline" : "default"} className="max-sm:h-10" data-testid="button-export"><Download />Export<ChevronDown className="-mr-0.5 opacity-70" /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-64">
                  {doc.status === "draft" && <>
                    {/* Order of things: downloads work on a draft (to check it); emailing needs it final. */}
                    <p className="px-2 py-1.5 text-xs leading-snug text-muted-foreground" data-testid="text-export-draft-note">
                      <span className="font-medium text-foreground">This is a draft.</span> You can download it to check, but the numbers can still change. Mark it as final to lock it, email the PDFs and publish it.
                    </p>
                    {canFinalize && <DropdownMenuItem onClick={() => void markFinal()} data-testid="button-mark-final-menu"><Lock />Mark as final…</DropdownMenuItem>}
                    <DropdownMenuSeparator />
                  </>}
                  {!accountant && <>
                    <DropdownMenuItem onClick={() => setChecklist(true)} data-testid="button-payroll-checklist"><ListChecks /><Item title="Check before export…" sub={result.totals.flaggedDays ? `Includes ${result.totals.flaggedDays} flagged day${result.totals.flaggedDays === 1 ? "" : "s"} to review` : "Anything that needs a look first"} /></DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>}
                  <DropdownMenuLabel>{doc.status === "draft" ? "Download draft" : "Download"}</DropdownMenuLabel>
                  <DropdownMenuItem onClick={() => exportPdf("report")} data-testid="button-export-pdf"><FileDown /><Item title="Full report (PDF)" sub="Every employee's days and pay, for your records" /></DropdownMenuItem>
                  <DropdownMenuItem onClick={() => exportPdf("summary")} data-testid="button-export-summary-pdf"><FileText /><Item title="Manager summary (PDF)" sub="One page of totals" /></DropdownMenuItem>
                  <DropdownMenuItem onClick={() => exportPdf("statements")} data-testid="button-export-statements-pdf"><Files /><Item title="Pay statements (PDF)" sub="One page per employee, to hand out" /></DropdownMenuItem>
                  <DropdownMenuItem onClick={() => exportPdf("payout")} data-testid="button-export-payout-pdf"><Banknote /><Item title="Pay-out sheet (PDF)" sub="Who to pay, how much, and how" /></DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={async () => { downloadBlob((await import("@/lib/pdf")).payrollSummaryCsv(result), `${base}_summary.csv`, "text/csv"); downloaded("Summary CSV"); }} data-testid="button-export-csv"><FileSpreadsheet /><Item title="Summary CSV" sub="Totals per employee, for a spreadsheet" /></DropdownMenuItem>
                  <DropdownMenuItem onClick={() => { downloadBlob(shiftsToCsv(doc.shifts), `${base}_shifts.csv`, "text/csv"); downloaded("Shifts CSV"); }} data-testid="button-export-shifts"><Table2 /><Item title="Shifts CSV" sub="Every shift; can be imported again" /></DropdownMenuItem>
                  <DropdownMenuItem onClick={() => { downloadBlob(journalCsv(result, pay.settings.accounts, { date: result.periodEnd || doc.periodEnd, memo: `Payroll ${site.name} ${periodTitle}` }), `${base}_journal.csv`, "text/csv"); downloaded("Accounting journal (CSV)"); }} data-testid="button-export-journal"><BookOpen /><Item title="Accounting journal (CSV)" sub="For your accountant or bookkeeping software" /></DropdownMenuItem>
                  {admin && <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>Send</DropdownMenuLabel>
                    <DropdownMenuItem onClick={() => setSharing(true)} disabled={!canShare} data-testid="button-share-open">
                      <Mail /><span className="flex min-w-0 flex-col">Email PDFs…{shareBlocked && <span className="text-xs font-normal text-muted-foreground">{shareBlocked}</span>}</span>
                    </DropdownMenuItem>
                  </>}
                </DropdownMenuContent>
              </DropdownMenu>}
            </div>
          </div>
        </div>
      </div>

      <div className="space-y-3 pt-2">
        {ts.saveState === "conflict" && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl bg-warning-soft px-4 py-3 text-[13px]" role="alert" data-testid="banner-conflict">
            <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />
            <span className="flex-1">This timesheet was changed in another tab or device. Your edits here haven't been saved.</span>
            <Button size="sm" variant="outline" onClick={ts.reload}>Load their version</Button>
            <Button size="sm" onClick={() => ts.save(true)} data-testid="button-overwrite">Keep mine</Button>
          </div>
        )}
        {readOnly && !accountant && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border/80 bg-card px-4 py-2.5 text-[13px] shadow-card" data-testid="banner-view-only">
            <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="flex-1">Your account is view-only. You can look through and export this timesheet, but not change it.</span>
          </div>
        )}
        {doc.status === "final" && !accountant && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border/80 bg-card px-4 py-2.5 text-[13px] shadow-card" data-testid="banner-locked">
            <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="flex-1">This pay period is closed and the timesheet is locked.{app.user.role === "owner" ? "" : " Only an owner can reopen it."}</span>
            {app.user.role === "owner" && <Button size="sm" variant="tinted" onClick={() => setReopening(true)} data-testid="button-reopen">Reopen…</Button>}
          </div>
        )}
        {doc.status === "final" && !ts.dirty && <PublishPanel id={id} title={title} />}
        {canShare && <ShareDialog id={id} open={sharing} onOpenChange={setSharing} makePdf={makePdf} onDownload={(k) => exportPdf(k, true)} />}
        {ts.saveState === "error" && ts.saveError && /finalized|locked/i.test(ts.saveError) && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl bg-warning-soft px-4 py-3 text-[13px]" role="alert">
            <Lock className="h-4 w-4 shrink-0 text-warning" />
            <span className="flex-1">{ts.saveError}</span>
            <Button size="sm" variant="outline" onClick={ts.reload}>Reload</Button>
          </div>
        )}
        <VarianceCard timesheetId={id} result={result} />
      </div>

      <Tabs value={tab} onValueChange={setTab} className="mt-4">
        <div className="overflow-x-auto">
          <TabsList className="w-full sm:w-auto">
            <TabsTrigger value="payroll" className={tabCls} data-testid="tab-payroll">Payroll</TabsTrigger>
            <TabsTrigger value="rates" className={tabCls} data-testid="tab-rates">Rates</TabsTrigger>
            <TabsTrigger value="shifts" className={tabCls} data-testid="tab-shifts">Shifts</TabsTrigger>
            <TabsTrigger value="extras" className={tabCls} data-testid="tab-extras">Tips & extras</TabsTrigger>
            <TabsTrigger value="details" className={tabCls} data-testid="tab-details">Details</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="payroll" className="mt-5"><PayrollTab {...props} onRates={() => setTab("rates")} focusFlagged={focusFlagged} /></TabsContent>
        <TabsContent value="rates" className="mt-5"><RatesTab {...props} /></TabsContent>
        <TabsContent value="shifts" className="mt-5"><ShiftsTab {...props} /></TabsContent>
        <TabsContent value="extras" className="mt-5"><ExtrasTab {...props} pay={pay.settings} editable={!readOnly} resync={paySync.resync} /></TabsContent>
        <TabsContent value="details" className="mt-5"><DetailsTab {...props} askFinal={askFinal} /></TabsContent>
      </Tabs>
      {checklist && <PayrollChecklistDialog site={site} period={result.periodStart ? { start: result.periodStart, end: result.periodEnd } : null} result={result} draft={canFinalize ? { id, doc, createdAt } : undefined} onAddHours={locked ? undefined : (s) => void addHours(s)} onTab={(t, i) => { setTab(t); if (i?.id === "flagged") setFocusFlagged(Date.now()); }} onClose={() => setChecklist(false)} />}
      <ReopenDialog timesheet={reopening ? { id, siteId: doc.siteId, title } : null} onClose={() => setReopening(false)} onReopened={() => void ts.reload()} />
    </div>
  );
}

function SaveIndicator({ state, error, savedAt, legacy }: { state: SaveState; error: string | null; savedAt: string | null; legacy: boolean }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 30000); return () => clearInterval(t); }, []);
  const map: Record<SaveState, { icon: any; text: string; cls: string }> = {
    saved: { icon: Check, text: savedAt ? `Saved ${timeAgo(savedAt)}` : "Saved", cls: "text-muted-foreground" },
    dirty: { icon: Circle, text: "Unsaved changes", cls: "text-muted-foreground" },
    saving: { icon: Loader2, text: "Saving…", cls: "text-muted-foreground" },
    error: { icon: CloudOff, text: "Not saved — retrying", cls: "text-destructive" },
    conflict: { icon: AlertTriangle, text: "Conflict", cls: "text-warning" },
  };
  const m = map[state];
  const Icon = m.icon;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium ${m.cls}`} title={error ?? (legacy && state === "saved" ? "Opened from an older version — saving will upgrade it" : m.text)} role="status" aria-live="polite" data-testid="text-save-status">
      {Icon && <Icon className={`h-3.5 w-3.5 shrink-0 ${state === "saving" ? "animate-spin" : ""} ${state === "dirty" ? "h-2 w-2 fill-current" : ""}`} />}<span className="sr-only sm:not-sr-only">{m.text}</span>
    </span>
  );
}

/** Phones: let the five segments fit 358px without scrolling. */
const tabCls = "max-sm:min-w-0 max-sm:px-2";

/** An Export menu entry: what it is, and who or what it's for. */
function Item({ title, sub }: { title: string; sub: string }) {
  return <span className="flex min-w-0 flex-col">{title}<span className="text-xs font-normal leading-snug text-muted-foreground">{sub}</span></span>;
}
