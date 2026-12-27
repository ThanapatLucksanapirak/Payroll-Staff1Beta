import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { TimesheetDoc, TimesheetSummary } from "@shared/schema";
import { api, ApiError, errorMessage, queryClient } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { safeStorage } from "@/lib/storage";
import { hasHiddenPay, looksZeroed } from "@/components/pay/hiddenPay";

const unsavedKey = (id: string) => `payroll.unsaved.${id}`;

interface State {
  doc: TimesheetDoc | null;
  past: TimesheetDoc[];
  future: TimesheetDoc[];
  version: number;
  lastKey: string | null;
  lastAt: number;
}

type Action =
  | { type: "load"; doc: TimesheetDoc }
  | { type: "edit"; fn: (d: TimesheetDoc) => TimesheetDoc; key?: string }
  | { type: "undo" }
  | { type: "redo" };

const LIMIT = 80;

function reducer(s: State, a: Action): State {
  switch (a.type) {
    case "load":
      return { doc: a.doc, past: [], future: [], version: 0, lastKey: null, lastAt: 0 };
    case "edit": {
      if (!s.doc) return s;
      const next = a.fn(s.doc);
      if (next === s.doc) return s;
      const now = Date.now();
      const coalesce = a.key && a.key === s.lastKey && now - s.lastAt < 1500;
      return {
        doc: next,
        past: coalesce ? s.past : [...s.past.slice(-LIMIT), s.doc],
        future: [],
        version: s.version + 1,
        lastKey: a.key ?? null,
        lastAt: now,
      };
    }
    case "undo": {
      if (!s.doc || !s.past.length) return s;
      const prev = s.past[s.past.length - 1];
      return { ...s, doc: prev, past: s.past.slice(0, -1), future: [s.doc, ...s.future], version: s.version + 1, lastKey: null };
    }
    case "redo": {
      if (!s.doc || !s.future.length) return s;
      const [next, ...rest] = s.future;
      return { ...s, doc: next, past: [...s.past, s.doc], future: rest, version: s.version + 1, lastKey: null };
    }
  }
}

/** Edits kept on this device when a save failed. `sawPay`: they were made on the real amounts (missing on copies from older versions). */
interface KeptCopy { at: number; base: string | null; sawPay?: boolean; doc: TimesheetDoc }

/** What a kept copy is worth now that the timesheet is loaded: its edits, "zeros" (made while pay was hidden), or nothing. */
function keptEdits(raw: string, real: TimesheetDoc): TimesheetDoc | "zeros" | null {
  let kept: KeptCopy;
  try { kept = JSON.parse(raw); } catch { return null; } // a damaged copy
  if (!kept?.doc || !(Date.now() - kept.at < 7 * 86_400_000)) return null;
  return hasHiddenPay(kept.doc) || (!kept.sawPay && looksZeroed(kept.doc, real)) ? "zeros" : kept.doc;
}

export type SaveState = "saved" | "dirty" | "saving" | "error" | "conflict";

export function useTimesheet(id: string, opts: { autosave: boolean; /** The person may see pay now. */ seesPay: boolean; /** Edits, undo and redo do nothing (also while the timesheet is final). */ frozen?: boolean }) {
  const [state, dispatch] = useReducer(reducer, { doc: null, past: [], future: [], version: 0, lastKey: null, lastAt: 0 });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [legacy, setLegacy] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const savedVersion = useRef(0);
  const updatedAt = useRef<string | null>(null);
  const inflight = useRef<Promise<boolean> | null>(null);
  const retryTimer = useRef<number | null>(null);
  const retryDelay = useRef(3000);
  /** The server said this timesheet is finalized and locked: stop autosaving until it is reloaded. */
  const lockedOut = useRef(false);
  const mounted = useRef(true);
  const stateRef = useRef(state);
  stateRef.current = state;

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const r = await api<{ doc: TimesheetDoc; updatedAt: string | null; legacy: boolean }>("GET", `/api/timesheets/${id}`);
      updatedAt.current = r.updatedAt;
      savedVersion.current = 0;
      lockedOut.current = false;
      setLegacy(r.legacy);
      setLastSavedAt(r.updatedAt);
      setSaveState("saved");
      dispatch({ type: "load", doc: r.doc });
      // Offer back edits that could not be saved when the timesheet was last closed
      // (not while amounts are hidden: they wait for the real ones).
      const raw = hasHiddenPay(r.doc) ? null : safeStorage.get(unsavedKey(id));
      if (raw) {
        safeStorage.remove(unsavedKey(id));
        const kept = keptEdits(raw, r.doc);
        if (kept === "zeros") toast({ title: "Some unsaved changes weren't restored", description: "They were made while pay was hidden from you, so their amounts were blank." });
        else if (kept) {
          dispatch({ type: "edit", fn: () => kept });
          toast({ title: "Restored unsaved changes", description: "Edits that couldn't be saved last time are back. Use Undo to discard them." });
        }
      }
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  const save = useCallback(async (force = false): Promise<boolean> => {
    if (inflight.current) { await inflight.current; }
    const { doc, version } = stateRef.current;
    // Loaded with hidden amounts: its zeros are never saved, whatever the person may do now.
    if (!doc || hasHiddenPay(doc)) return false;
    if (version === savedVersion.current && !force) return true;
    setSaveState("saving");
    const p = (async () => {
      try {
        const r = await api<TimesheetSummary>("PUT", `/api/timesheets/${id}`, { doc, baseUpdatedAt: updatedAt.current, force, sawPay: true });
        updatedAt.current = r.updatedAt;
        savedVersion.current = version;
        setLastSavedAt(r.updatedAt);
        setLegacy(false);
        setSaveError(null);
        retryDelay.current = 3000;
        setSaveState(stateRef.current.version === version ? "saved" : "dirty");
        queryClient.setQueryData<TimesheetSummary[]>(["/api/timesheets"], (old) => old?.map((t) => (t.id === id ? { ...t, ...r } : t)));
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && e.body?.code === "former_name") {
          // Not finalized: the server kept the changes as a draft, so show that draft and why.
          // It stays until it's dismissed: it says what to do next.
          toast({ title: "Not final yet, saved as a draft", description: e.message.replace(/^Not finalized[^.]*\. /, ""), variant: "destructive", duration: Infinity });
          await load();
          return false;
        }
        if (e instanceof ApiError && e.status === 409 && e.body?.locked) { lockedOut.current = true; setSaveState("error"); setSaveError(e.message); return false; }
        if (e instanceof ApiError && e.status === 409) { setSaveState("conflict"); setSaveError(e.message); return false; }
        setSaveState("error");
        setSaveError(errorMessage(e));
        // Retry only problems that can clear up by themselves (network, timeouts, server errors).
        const permanent = e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
        if (!permanent && mounted.current) {
          if (retryTimer.current) window.clearTimeout(retryTimer.current);
          retryTimer.current = window.setTimeout(() => { void save(); }, retryDelay.current);
          retryDelay.current = Math.min(retryDelay.current * 2, 60000);
        }
        return false;
      } finally {
        inflight.current = null;
      }
    })();
    inflight.current = p;
    return p;
  }, [id, load]);

  // Hidden amounts: look, don't touch. Once the person may see pay, get the real ones
  // (and again every 10 seconds if the server still hides them).
  const payHidden = useMemo(() => hasHiddenPay(state.doc), [state.doc]);
  const reloads = useRef(0);
  useEffect(() => {
    if (!payHidden || !opts.seesPay) { reloads.current = 0; return; }
    const t = window.setTimeout(() => { void load(); }, reloads.current++ ? 10_000 : 0);
    return () => window.clearTimeout(t);
  }, [state.doc, payHidden, opts.seesPay, load]);

  // Debounced autosave
  useEffect(() => {
    if (!state.doc || payHidden || state.version === savedVersion.current) return;
    if (saveState === "saved") setSaveState("dirty");
    if (!opts.autosave || saveState === "conflict" || lockedOut.current) return;
    const t = window.setTimeout(() => { void save(); }, 1200);
    return () => window.clearTimeout(t);
  }, [state.version, state.doc, payHidden, opts.autosave, save, saveState]);

  // Warn before closing with unsaved changes; flush on unmount
  useEffect(() => {
    const unsaved = () => stateRef.current.version !== savedVersion.current && !hasHiddenPay(stateRef.current.doc);
    const fn = (e: BeforeUnloadEvent) => {
      if (unsaved()) { e.preventDefault(); e.returnValue = ""; }
    };
    window.addEventListener("beforeunload", fn);
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.removeEventListener("beforeunload", fn);
      if (retryTimer.current) window.clearTimeout(retryTimer.current);
      // Leaving the timesheet with unsaved edits: save them, and say so if that fails,
      // because the editor (and its error banner) is no longer on screen.
      if (unsaved() && opts.autosave) {
        const doc = stateRef.current.doc;
        void save().then((ok) => {
          if (ok || !doc) return;
          const kept: KeptCopy = { at: Date.now(), base: updatedAt.current, sawPay: true, doc };
          safeStorage.set(unsavedKey(id), JSON.stringify(kept));
          toast({ title: "Your last changes weren't saved", description: "They are kept on this device. Open the timesheet again to restore them.", variant: "destructive" });
        });
      }
    };
  }, [save, opts.autosave]);

  // A finalized timesheet is locked (the server refuses changes too); reopening reloads it.
  const isFrozen = !!opts.frozen || payHidden || state.doc?.status === "final";
  const frozen = useRef(isFrozen);
  frozen.current = isFrozen;
  const edit = useCallback((fn: (d: TimesheetDoc) => TimesheetDoc, key?: string) => { if (!frozen.current) dispatch({ type: "edit", fn, key }); }, []);
  const undo = useCallback(() => { if (!frozen.current) dispatch({ type: "undo" }); }, []);
  const redo = useCallback(() => { if (!frozen.current) dispatch({ type: "redo" }); }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const tag = (e.target as HTMLElement)?.tagName;
      const typing = tag === "INPUT" || tag === "TEXTAREA";
      if (e.key.toLowerCase() === "s") { e.preventDefault(); void save(); return; }
      if (typing) return;
      if (e.key.toLowerCase() === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((e.key.toLowerCase() === "z" && e.shiftKey) || e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [save, undo, redo]);

  return {
    doc: state.doc, edit, undo, redo, canUndo: !isFrozen && state.past.length > 0, canRedo: !isFrozen && state.future.length > 0,
    save, reload: load, loadError, legacy, saveState: payHidden ? "saved" as const : saveState, saveError, lastSavedAt,
    dirty: !payHidden && state.version !== savedVersion.current,
    /** Loaded with its amounts hidden: read-only until the real ones are loaded. */
    payHidden,
  };
}
