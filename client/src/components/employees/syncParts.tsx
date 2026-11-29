import type { ReactNode } from "react";
import type { FieldDiff } from "@shared/employeeSync";

export const show = (v: string | boolean, field: FieldDiff["field"]) => (field === "active" ? (v ? "Active" : "Inactive") : v === "" ? "none" : String(v));
export const contact = (r: { email: string; phone: string } | null) => [r?.email, r?.phone].filter(Boolean).join(" · ");
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const Section = ({ title, count, children, hint }: { title: string; count: number; children: ReactNode; hint?: string }) => (
  <section className="space-y-2">
    <div>
      <h3 className="text-[13px] font-semibold">{title} <span className="tabular font-normal text-muted-foreground">({count})</span></h3>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
    <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/80">{children}</ul>
  </section>
);
