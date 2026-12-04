import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState, useEffect, useMemo, useRef } from "react";
import * as React from "react";
import { format, formatDistanceToNowStrict, formatDistanceToNow } from "date-fns";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { MessageSquare, Loader2, Star, AlertTriangle, Repeat, Phone as PhoneIcon, Package, Search, X, Lock, CalendarClock } from "lucide-react";
import { toast } from "sonner";
import { zodValidator, fallback } from "@tanstack/zod-adapter";
import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";
import { fetchCourierHistoryFn } from "@/lib/erp/courier-history.functions";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { useBrand } from "@/contexts/brand-context";
import { OrderDrawer } from "@/components/erp/orders/order-drawer";
import { cn } from "@/lib/utils";
import { computeAutoTags, topTag, type AutoTagKey } from "@/lib/erp/order-tags";
import { AutoTagChips } from "@/components/erp/orders/auto-tag-chips";
import { CopyIconBtn, PhoneActions } from "@/components/erp/orders/contact-actions";
import { AdvanceBadge } from "@/components/erp/orders/advance-badge";
import { CallStatusChip } from "@/components/erp/orders/call-status-chip";
import { useLogCallAttempt, useAssignOrders } from "@/hooks/erp/use-order-ops";
import { useStaffList } from "@/hooks/erp/use-orders-query";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { TagFilterBar, buildFilterOptions } from "@/components/erp/orders/tag-filter-bar";
import { fireOrderSmsMany } from "@/lib/erp/sms/notify";
import { IncompleteOrdersTable } from "@/components/erp/orders/incomplete-orders-table";
import { useAbandonedCartCount } from "@/hooks/erp/use-abandoned-carts-query";
import { applyBrandScope } from "@/lib/erp/apply-brand-scope";
import { statusBadge } from "@/lib/erp/orders";
import { WebOrdersFilterBar, computeDateRange, type SortKey, type DatePreset } from "@/components/erp/orders/web-orders-filter-bar";
import { WebBulkActionBar, type WebStatusKey } from "@/components/erp/orders/web-bulk-action-bar";
import { PreorderConvertDialog } from "@/components/erp/orders/preorder-convert-dialog";
import { BulkPrintDialog } from "@/components/erp/orders/bulk-print-dialog";
import { PathaoBulkUploadDialog } from "@/components/erp/orders/pathao-bulk-upload-dialog";
import { useOrderLocks } from "@/hooks/erp/use-order-locks";

const PAGE_SIZE_OPTIONS = [20, 50, 100, 200, 500, 0] as const; // 0 = All
const DEFAULT_PAGE_SIZE = 25;
const COURIER_HISTORY_BATCH_SIZE = 100;
const STATUS_KEYS = ["processing", "good_but_no_response", "no_response", "advance_payment", "on_hold", "complete", "cancelled"] as const;
// All order sources that represent orders placed through the website
// (direct checkout, pixel-tracked, UTM-tagged). All appear in Web Orders.
const WEB_SOURCES: Array<"website" | "pixel" | "utm"> = ["website", "pixel", "utm"];
// Unconfirmed orders (status = "new") always belong in this queue, whatever the
// source — manual / phone / facebook / shopify entries would otherwise be
// invisible (the Orders list hides status = "new").
const WEB_QUEUE_FILTER = `source.in.(${WEB_SOURCES.join(",")}),status.eq.new`;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** A Meta campaign ID (long digit string) typed into search → campaign mode. */
const isCampaignId = (v: string) => /^\d{12,}$/.test(v.trim());
const dhakaDay = (d: string | Date) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

const searchSchema = z.object({
  tab: fallback(
    z.enum(["processing", "incomplete", "good_but_no_response", "no_response", "advance_payment", "on_hold", "complete", "cancelled", "all"]),
    "processing",
  ).default("processing"),
  q: fallback(z.string(), "").default(""),
  source: fallback(z.string(), "all").default("all"),
  sort: fallback(z.enum(["newest", "oldest", "highest", "lowest", "recent_note"]), "newest").default("newest"),
  payment: fallback(z.string(), "all").default("all"),
  preset: fallback(z.enum(["all", "today", "yesterday", "7d", "30d", "custom"]), "all").default("all"),
  from: fallback(z.string().nullable(), null).default(null),
  to: fallback(z.string().nullable(), null).default(null),
  page: fallback(z.number().int().min(1), 1).default(1),
  pageSize: fallback(z.number().int().min(0).max(500), DEFAULT_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
});
type WebOrdersSearch = z.infer<typeof searchSchema>;

export const Route = createFileRoute("/_authenticated/erp/orders/web")({
  head: () => ({ meta: [{ title: "Web Orders — ERP" }] }),
  validateSearch: zodValidator(searchSchema),
  component: WebOrdersPage,
});

type WebStatus =
  | "processing"
  | "incomplete"
  | "good_but_no_response"
  | "no_response"
  | "advance_payment"
  | "on_hold"
  | "complete"
  | "cancelled";

const STATUS_TABS: { key: WebStatus | "all"; label: string; color: string }[] = [
  { key: "processing", label: "Processing", color: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300" },
  { key: "incomplete", label: "Incomplete", color: "bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300" },
  { key: "good_but_no_response", label: "Good But No Response", color: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300" },
  { key: "no_response", label: "No Response", color: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300" },
  { key: "advance_payment", label: "Advance Payment", color: "bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300" },
  { key: "on_hold", label: "On Hold", color: "bg-yellow-100 text-yellow-800 dark:bg-yellow-950 dark:text-yellow-300" },
  { key: "complete", label: "Confirmed", color: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300" },
  { key: "cancelled", label: "Cancel", color: "bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300" },
  { key: "all", label: "All", color: "bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200" },
];

/** Where a campaign's orders are after confirmation, grouped by order status. */
const CAMPAIGN_STAGES: { key: string; label: string; statuses: string[]; tone: string }[] = [
  { key: "pending", label: "কনফার্মের অপেক্ষায়", statuses: ["new", "pre_order"], tone: "#64748b" },
  { key: "packing", label: "প্যাকিং / পাঠানো বাকি", statuses: ["confirmed", "ready_to_pack", "packaging", "packed", "ready_to_ship"], tone: "#3b82f6" },
  { key: "transit", label: "পথে আছে", statuses: ["shipped", "in_transit"], tone: "#f59e0b" },
  { key: "delivered", label: "Delivered", statuses: ["delivered", "partial_delivered", "paid", "completed", "exchanged"], tone: "#10b981" },
  { key: "return_transit", label: "Return পথে (pending)", statuses: ["pending_return", "return_in_transit", "exchange"], tone: "#f97316" },
  { key: "returned", label: "Returned", statuses: ["returned", "partial_return", "paid_return", "unpaid_return"], tone: "#ef4444" },
  { key: "hold", label: "On Hold", statuses: ["on_hold"], tone: "#eab308" },
  { key: "cancelled", label: "Cancelled / Fake", statuses: ["cancelled", "fake"], tone: "#71717a" },
];

type CampaignStatsData = {
  today: number;
  todayValue: number;
  yesterday: number;
  total: number;
  totalValue: number;
  byWeb: Record<string, { n: number; value: number }>;
  byStatus: Record<string, { n: number; value: number }>;
  byStage: Record<string, { n: number; value: number }>;
};

function CampaignBreakdown({
  data,
  activeTab,
  onTab,
}: {
  data: CampaignStatsData;
  activeTab: string;
  onTab: (k: string) => void;
}) {
  const tk = (n: number) => `৳${Math.round(n).toLocaleString("en-IN")}`;
  const st = (k: string) => data.byStage[k] ?? { n: 0, value: 0 };
  const delivered = st("delivered");
  const returned = st("returned");
  const returnTransit = st("return_transit");
  const settled = delivered.n + returned.n;
  const deliveryRate = settled > 0 ? Math.round((100 * delivered.n) / settled) : null;
  const kpis = [
    { label: "আজ", value: data.today, sub: tk(data.todayValue), strong: true },
    { label: "গতকাল", value: data.yesterday },
    { label: "মোট অর্ডার", value: data.total, sub: tk(data.totalValue) },
    { label: "Delivered", value: delivered.n, sub: tk(delivered.value), tone: "text-emerald-700 dark:text-emerald-400" },
    {
      label: "Return (হয়েছে + পথে)",
      value: returned.n + returnTransit.n,
      sub: `${returned.n} returned · ${returnTransit.n} পথে`,
      tone: "text-rose-700 dark:text-rose-400",
    },
    {
      label: "Delivery rate",
      value: deliveryRate == null ? "—" : `${deliveryRate}%`,
      sub: settled ? `${settled}টা শেষ হওয়া অর্ডারে` : "এখনো কোনো অর্ডার শেষ হয়নি",
    },
  ];
  const otherStatuses = Object.entries(data.byStatus).filter(
    ([k]) => !CAMPAIGN_STAGES.some((g) => g.statuses.includes(k)),
  );
  return (
    <div className="mt-3 space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {kpis.map((k) => (
          <div
            key={k.label}
            className={cn("rounded-xl border bg-card px-3 py-2", k.strong && "border-violet-500/40")}
          >
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {k.label}
            </div>
            <div
              className={cn(
                "font-bold tabular-nums",
                k.strong ? "text-2xl text-violet-700" : "text-lg",
                k.tone,
              )}
            >
              {k.value}
            </div>
            {k.sub && <div className="text-[10px] tabular-nums text-muted-foreground">{k.sub}</div>}
          </div>
        ))}
      </div>

      {/* call / confirmation stage — same buckets as the tabs below, click to filter */}
      <div>
        <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">
          কল / কনফার্মেশন (ক্লিক করলে নিচের লিস্ট ফিল্টার হবে)
        </div>
        <div className="flex flex-wrap gap-1.5">
          {STATUS_TABS.filter((t) => t.key !== "all" && t.key !== "incomplete").map((t) => {
            const v = data.byWeb[t.key] ?? { n: 0, value: 0 };
            const on = activeTab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => onTab(t.key)}
                title={tk(v.value)}
                className={cn(
                  "flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium transition",
                  on ? "border-violet-500 ring-2 ring-violet-500/20" : "border-transparent",
                  v.n === 0 && !on && "opacity-50",
                  t.color,
                )}
              >
                {t.label}
                <span className="font-bold tabular-nums">{v.n}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* delivery stage — where confirmed orders are now */}
      <div>
        <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">ডেলিভারি অবস্থা</div>
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-8">
          {CAMPAIGN_STAGES.map((g) => {
            const v = st(g.key);
            const parts = g.statuses
              .map((s) => [s, data.byStatus[s]?.n ?? 0] as const)
              .filter(([, n]) => n > 0);
            return (
              <div
                key={g.key}
                className={cn("rounded-lg border bg-card px-2.5 py-1.5", v.n === 0 && "opacity-50")}
                style={{ borderLeft: `3px solid ${g.tone}` }}
                title={parts.map(([s, n]) => `${statusBadge(s).label}: ${n}`).join("\n") || undefined}
              >
                <div className="truncate text-[10.5px] text-muted-foreground">{g.label}</div>
                <div className="flex items-baseline gap-1.5">
                  <span className="text-[16px] font-bold tabular-nums">{v.n}</span>
                  {v.n > 0 && (
                    <span className="truncate text-[10px] tabular-nums text-muted-foreground">
                      {tk(v.value)}
                    </span>
                  )}
                </div>
                {parts.length > 1 && (
                  <div className="truncate text-[9.5px] text-muted-foreground">
                    {parts.map(([s, n]) => `${statusBadge(s).label} ${n}`).join(" · ")}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {otherStatuses.length > 0 && (
          <div className="mt-1.5 text-[10.5px] text-muted-foreground">
            অন্যান্য: {otherStatuses.map(([k, v]) => `${statusBadge(k).label} ${v.n}`).join(" · ")}
          </div>
        )}
      </div>
    </div>
  );
}

type WebOrderRow = {
  id: string;
  created_at: string;
  shipping_name: string | null;
  shipping_phone: string | null;
  shipping_address: string | null;
  shipping_city: string | null;
  shipping_district: string | null;
  guest_name: string | null;
  guest_phone: string | null;
  latest_note: string | null;
  customer_note: string | null;
  notes: string | null;
  tags: string[] | null;
  source_website: string | null;
  source_platform: string | null;
  source: string | null;
  confirmation_status: string | null;
  status: string | null;
  web_status: WebStatus | null;
  total: number;
  advance_amount: number | null;
  advance_txn_id: string | null;
  verified_at: string | null;
  payment_method: string | null;
  call_attempt_count: number | null;
  call_status: string | null;
  last_call_at: string | null;
  assigned_to: string | null;
  brand_id: string | null;
  is_preorder: boolean | null;
  preorder_expected_date: string | null;
  items_summary?: { name: string; quantity: number; image: string | null; unit_price: number | null }[];
  latest_order_note?: string | null;
  attribution?: OrderAttribution | null;
};

function CallLogPopover({
  orderId, currentCount, onSaved,
}: {
  orderId: string;
  currentCount: number;
  onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<string>("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!result) { toast.error("Pick a result"); return; }
    setSaving(true);
    try {
      const body = `📞 ${result}${note.trim() ? ` — ${note.trim()}` : ""}`;
      const { error: noteErr } = await supabase.from("order_notes").insert({ order_id: orderId, body, is_internal: true });
      if (noteErr) throw noteErr;
      const { error: updErr } = await supabase
        .from("orders")
        .update({ call_attempt_count: currentCount + 1, call_status: result } as never)
        .eq("id", orderId);
      if (updErr) throw updErr;
      toast.success("Call logged");
      setResult(""); setNote(""); setOpen(false);
      onSaved();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const RESULTS = ["Answered", "No Answer", "Busy", "Wrong Number"];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          onClick={(e) => e.stopPropagation()}
          title="Log call"
          className="inline-flex items-center gap-1 h-5 px-1.5 rounded-md border border-border/60 bg-background hover:bg-muted text-[10px] font-semibold text-foreground/80"
        >
          <PhoneIcon className="h-3 w-3" />
          {currentCount > 0 && <span className="tabular-nums">{currentCount}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-64 p-3" onClick={(e) => e.stopPropagation()}>
        <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground mb-2">Log call result</div>
        <div className="grid grid-cols-2 gap-1.5 mb-2">
          {RESULTS.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setResult(r)}
              className={cn(
                "h-7 rounded-md text-[11px] font-medium border transition-colors",
                result === r ? "bg-primary text-primary-foreground border-primary" : "bg-background hover:bg-muted border-border/60",
              )}
            >
              {r}
            </button>
          ))}
        </div>
        <Textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Note (optional)"
          className="text-xs min-h-[60px]"
        />
        <div className="flex justify-end gap-1.5 mt-2">
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setOpen(false)}>Cancel</Button>
          <Button size="sm" className="h-7 text-xs" onClick={save} disabled={saving || !result}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

type Breakdown = { total: number; confirmed: number; cancelled: number; returned: number; delivered: number };

type ProviderStat = { total: number; success: number; cancelled: number };
type NamedProviderStat = ProviderStat & { name: string; label: string };
type CourierBreakdown = {
  pathao: ProviderStat;
  steadfast: ProviderStat;
  all: ProviderStat;
  providers: NamedProviderStat[];
  found: boolean;
};

const COURIER_LABELS: Record<string, string> = {
  pathao: "Pathao",
  steadfast: "Steadfast",
  redx: "RedX",
  paperfly: "Paperfly",
  parceldex: "ParcelDex",
  courrierfast: "CourierFast",
  sundarban: "Sundarban",
  ecourier: "eCourier",
  parcelll: "Parcelll",
};

function courierLabel(name: string, fallback?: string | null) {
  return COURIER_LABELS[name] ?? fallback ?? name.charAt(0).toUpperCase() + name.slice(1);
}

function buildCourierBreakdown(
  providers: Array<{ name: string; label?: string | null; total?: number; success?: number; cancelled?: number; ok?: boolean }> | null | undefined,
): CourierBreakdown {
  const empty = { total: 0, success: 0, cancelled: 0 };
  const result: CourierBreakdown = {
    pathao: { ...empty },
    steadfast: { ...empty },
    all: { ...empty },
    providers: [],
    found: false,
  };
  (providers ?? []).forEach((p) => {
    if (p.ok === false) return;
    const stat = { total: p.total ?? 0, success: p.success ?? 0, cancelled: p.cancelled ?? 0 };
    if (p.name === "pathao") result.pathao = stat;
    if (p.name === "steadfast") result.steadfast = stat;
    result.all.total += stat.total;
    result.all.success += stat.success;
    result.all.cancelled += stat.cancelled;
    if (stat.total > 0) result.providers.push({ ...stat, name: p.name, label: courierLabel(p.name, p.label) });
  });
  result.providers.sort((a, b) => b.total - a.total);
  result.found = result.all.total > 0;
  return result;
}

function normalizePhone(raw: string) {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("880")) return "0" + digits.slice(3);
  if (digits.length === 10 && digits.startsWith("1")) return "0" + digits;
  return digits;
}

const STATUS_ACCENT: Record<string, string> = {
  processing: "bg-blue-500",
  incomplete: "bg-orange-500",
  good_but_no_response: "bg-amber-500",
  no_response: "bg-red-500",
  advance_payment: "bg-purple-500",
  on_hold: "bg-yellow-500",
  complete: "bg-emerald-500",
  cancelled: "bg-zinc-400",
};

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?";
}

/** Bangla verdict for a success percentage. */
function callLogHighlight(lastCallAt?: string | null) {
  if (!lastCallAt) return { text: "এখনো কল লগ হয়নি", tone: "muted" as const };
  const then = new Date(lastCallAt).getTime();
  const now = Date.now();
  const mins = Math.max(0, Math.floor((now - then) / 60000));
  const hours = Math.floor(mins / 60);
  const text =
    mins < 1 ? "এইমাত্র কল হয়েছে" :
    mins < 60 ? `${mins} মিনিট আগে` :
    hours < 24 ? `${hours} ঘণ্টা আগে` :
    formatDistanceToNow(new Date(lastCallAt), { addSuffix: true });
  const tone = mins < 5 ? "fresh" : mins < 60 ? "warm" : "cold";
  return { text, tone };
}

function banglaVerdict(pct: number, empty: boolean) {
  if (empty) return { label: "তথ্য নেই", chip: "bg-muted/50 text-muted-foreground ring-border" };
  if (pct >= 80) return { label: "ভালো", chip: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30" };
  if (pct >= 50) return { label: "মিডিয়াম", chip: "bg-amber-500/10 text-amber-700 dark:text-amber-300 ring-amber-500/30" };
  return { label: "খারাপ", chip: "bg-rose-500/10 text-rose-700 dark:text-rose-300 ring-rose-500/30" };
}

function SuccessBlock({
  total,
  success,
  providers = [],
}: {
  total: number;
  success: number;
  providers?: NamedProviderStat[];
}) {
  const pct = total > 0 ? Math.round((success / total) * 100) : 0;
  const tone = total === 0
    ? { text: "text-muted-foreground/60", ring: "stroke-muted-foreground/30", chip: "bg-muted/40 text-muted-foreground ring-border", glow: "" }
    : pct >= 80
      ? { text: "text-emerald-600 dark:text-emerald-400", ring: "stroke-emerald-500", chip: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30", glow: "shadow-[0_0_12px_-2px_rgba(16,185,129,0.35)]" }
      : pct >= 50
        ? { text: "text-amber-600 dark:text-amber-400", ring: "stroke-amber-500", chip: "bg-amber-500/10 text-amber-700 dark:text-amber-300 ring-amber-500/30", glow: "shadow-[0_0_12px_-2px_rgba(245,158,11,0.35)]" }
        : { text: "text-rose-600 dark:text-rose-400", ring: "stroke-rose-500", chip: "bg-rose-500/10 text-rose-700 dark:text-rose-300 ring-rose-500/30", glow: "shadow-[0_0_12px_-2px_rgba(244,63,94,0.35)]" };
  if (total === 0) return <span className="text-xs text-muted-foreground/50">—</span>;
  const R = 15;
  const C = 2 * Math.PI * R;
  const offset = C * (1 - pct / 100);
  const ring = (
    <div className="flex items-center gap-2">
      <div className="relative shrink-0">
        <svg viewBox="0 0 36 36" className="h-9 w-9 -rotate-90">
          <circle cx="18" cy="18" r={R} className="fill-none stroke-muted/50" strokeWidth="2.5" />
          <circle
            cx="18" cy="18" r={R}
            className={cn("fill-none transition-all duration-700 ease-out", tone.ring)}
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={C}
            strokeDashoffset={offset}
          />
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <span className={cn("text-[10px] font-bold tabular-nums tracking-tight", tone.text)}>{pct}</span>
        </div>
      </div>
      <div className="text-[11px] tabular-nums leading-tight">
        <div className="font-semibold text-foreground">
          {success}<span className="text-muted-foreground/50">/{total}</span>
        </div>
        <span className={cn(
          "mt-0.5 inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-bold ring-1 ring-inset",
          banglaVerdict(pct, total === 0).chip,
        )}>
          {banglaVerdict(pct, total === 0).label}
        </span>
        {providers.length > 0 && (
          <div className="text-[10px] text-muted-foreground/70">
            {providers.length === 1 ? providers[0]!.label : `${providers.length} couriers`}
          </div>
        )}
      </div>
    </div>
  );
  if (providers.length === 0) return ring;
  return (
    <TooltipProvider delayDuration={100}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button type="button" className="cursor-default text-left" onClick={(e) => e.stopPropagation()}>
            {ring}
          </button>
        </TooltipTrigger>
        <TooltipContent side="left" className="space-y-1 p-2">
          {providers.map((p) => {
            const ppct = p.total > 0 ? Math.round((p.success / p.total) * 100) : 0;
            return (
              <div key={p.name} className="flex items-center gap-2 text-[11px] tabular-nums">
                <span className="w-16 shrink-0 truncate">{p.label}</span>
                <span className="font-semibold">{ppct}%</span>
                <span className="opacity-70">{p.success}/{p.total}</span>
              </div>
            );
          })}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function AllItemsPopover({
  items,
  total,
}: {
  items: { name: string; quantity: number; image: string | null; unit_price: number | null }[];
  total: number;
}) {
  return _AllItemsPopover({ items, total });
}

function ProductThumb({ src, alt, className }: { src: string | null; alt: string; className?: string }) {
  const [failed, setFailed] = React.useState(false);
  const url = src && src.trim() ? src : null;
  if (!url || failed) {
    return (
      <div className={cn("h-full w-full flex items-center justify-center bg-muted text-muted-foreground", className)}>
        <Package className="h-1/2 w-1/2 opacity-50" />
      </div>
    );
  }
  return (
    <img
      src={url}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={cn("h-full w-full object-cover", className)}
    />
  );
}

function _AllItemsPopover({
  items,
  total,
}: {
  items: { name: string; quantity: number; image: string | null; unit_price: number | null }[];
  total: number;
}) {
  const totalQty = items.reduce((s, i) => s + (i.quantity ?? 0), 0);
  return (
    <PopoverContent
      align="start"
      side="top"
      className="w-80 p-0 overflow-hidden"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="px-3 py-2 border-b bg-muted/30 flex items-center justify-between">
        <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-bold">
          {items.length} item{items.length === 1 ? "" : "s"} · {totalQty} qty
        </div>
        <div className="text-sm font-bold tabular-nums text-primary">৳{Number(total).toLocaleString()}</div>
      </div>
      <div className="max-h-80 overflow-y-auto divide-y">
        {items.map((it, idx) => (
          <div key={idx} className="flex items-center gap-2.5 p-2.5 hover:bg-muted/40">
            <div className="h-11 w-11 rounded-md border bg-muted overflow-hidden shrink-0">
              <ProductThumb src={it.image} alt={it.name} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium leading-tight line-clamp-2">{it.name}</div>
              {it.unit_price != null && (
                <div className="text-[10px] text-muted-foreground tabular-nums mt-0.5">
                  ৳{Number(it.unit_price).toLocaleString()} × {it.quantity}
                </div>
              )}
            </div>
            <div className="text-right shrink-0">
              <div className="text-[11px] font-bold tabular-nums">×{it.quantity}</div>
              <div className="text-[10px] font-semibold tabular-nums text-primary">
                ৳{(Number(it.unit_price ?? 0) * (it.quantity ?? 0)).toLocaleString()}
              </div>
            </div>
          </div>
        ))}
      </div>
    </PopoverContent>
  );
}

function WebOrdersPage() {
  // placeholder; real component declared below
  return _WebOrdersPageBody();
}

function CustomerBadges({ total, confirmRate, delivered }: { total: number; confirmRate: number; delivered: number }) {
  if (total <= 1) return null;
  const tooltip = `${total} orders | ${confirmRate}% confirm rate | ${delivered} delivered`;
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex items-center gap-1 flex-wrap">
            {total >= 5 ? (
              <span className="inline-flex items-center gap-1 h-[17px] px-1.5 rounded-full text-[9.5px] font-medium tracking-wide bg-foreground/[0.04] text-foreground/80 ring-1 ring-inset ring-border/60">
                <span className="h-1 w-1 rounded-full bg-amber-500" />VIP
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 h-[17px] px-1.5 rounded-full text-[9.5px] font-medium tracking-wide bg-foreground/[0.04] text-foreground/80 ring-1 ring-inset ring-border/60 tabular-nums">
                <span className="h-1 w-1 rounded-full bg-indigo-500" />{total}×
              </span>
            )}
            {confirmRate < 30 && total >= 3 && (
              <span className="inline-flex items-center gap-1 h-[17px] px-1.5 rounded-full text-[9.5px] font-medium tracking-wide bg-foreground/[0.04] text-foreground/80 ring-1 ring-inset ring-border/60">
                <span className="h-1 w-1 rounded-full bg-rose-500" />Low
              </span>
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">{tooltip}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

type OrderAttribution = {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  fbclid: string | null;
};

type ChannelMeta = { icon: string; label: string; tone: string };

const TONES = {
  fb: "bg-blue-50 text-blue-700 ring-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:ring-blue-900/60",
  ig: "bg-pink-50 text-pink-700 ring-pink-200 dark:bg-pink-950/40 dark:text-pink-300 dark:ring-pink-900/60",
  google: "bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-900/60",
  tiktok: "bg-slate-900 text-slate-100 ring-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:ring-slate-600",
  wa: "bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-900/60",
  messenger: "bg-indigo-50 text-indigo-700 ring-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:ring-indigo-900/60",
  youtube: "bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:ring-rose-900/60",
  web: "bg-teal-50 text-teal-700 ring-teal-200 dark:bg-teal-950/40 dark:text-teal-300 dark:ring-teal-900/60",
  neutral: "bg-slate-50 text-slate-600 ring-slate-200 dark:bg-slate-900/50 dark:text-slate-300 dark:ring-slate-800",
  violet: "bg-violet-50 text-violet-700 ring-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:ring-violet-900/60",
};

const PAID_MEDIUMS = new Set(["paid", "cpc", "ppc", "ads", "ad", "paidsocial", "paid_social", "paid-social", "sponsored", "display"]);

function resolveChannel(attribution: OrderAttribution | null | undefined): ChannelMeta | null {
  if (!attribution) return null;
  const rawSrc = (attribution.utm_source ?? "").trim().toLowerCase();
  const medium = (attribution.utm_medium ?? "").trim().toLowerCase();
  // fbclid = click from a Meta paid ad, even when UTM tags are missing.
  const paid = PAID_MEDIUMS.has(medium) || !!attribution.fbclid;

  if (["fb", "facebook", "meta", "facebook.com", "l.facebook.com", "m.facebook.com"].some((k) => rawSrc === k || rawSrc.startsWith("fb-"))) {
    return paid
      ? { icon: "📘", label: "Facebook Ads", tone: TONES.fb }
      : { icon: "📘", label: "Facebook Organic", tone: TONES.fb };
  }
  if (rawSrc === "ig" || rawSrc.includes("instagram") || rawSrc.startsWith("ig-")) {
    return paid
      ? { icon: "📷", label: "Instagram Ads", tone: TONES.ig }
      : { icon: "📷", label: "Instagram Organic", tone: TONES.ig };
  }
  if (rawSrc.includes("whatsapp") || rawSrc === "wa") return { icon: "💬", label: "WhatsApp", tone: TONES.wa };
  if (rawSrc.includes("messenger")) return { icon: "✉️", label: "Messenger", tone: TONES.messenger };
  if (rawSrc.includes("google")) {
    return paid
      ? { icon: "🔍", label: "Google Ads", tone: TONES.google }
      : { icon: "🔍", label: "Google Organic", tone: TONES.google };
  }
  if (rawSrc.includes("tiktok") || rawSrc === "tt") {
    return paid
      ? { icon: "🎵", label: "TikTok Ads", tone: TONES.tiktok }
      : { icon: "🎵", label: "TikTok", tone: TONES.tiktok };
  }
  if (rawSrc.includes("youtube")) return { icon: "▶️", label: "YouTube", tone: TONES.youtube };
  if (rawSrc === "direct" || rawSrc === "organic") return null;
  if (rawSrc) {
    // Any other tagged source — show it as-is (e.g. chatgpt.com, blog, partner).
    const label = attribution.utm_source!.trim().slice(0, 18);
    return { icon: "🏷️", label, tone: TONES.violet };
  }
  // Attribution row exists (fbclid) but no utm tags at all → Meta paid click.
  if (attribution.fbclid) return { icon: "📘", label: "Facebook Ads", tone: TONES.fb };
  return null;
}

const SOURCE_FALLBACK_META: Record<string, ChannelMeta> = {
  website: { icon: "🌐", label: "Website", tone: TONES.web },
  pixel: { icon: "📘", label: "Facebook Ads", tone: TONES.fb },
  utm: { icon: "🏷️", label: "UTM Campaign", tone: TONES.violet },
  direct: { icon: "🔗", label: "Direct", tone: TONES.neutral },
  organic: { icon: "🔍", label: "Organic", tone: TONES.google },
  phone: { icon: "📞", label: "Phone Call", tone: "bg-sky-50 text-sky-700 ring-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:ring-sky-900/60" },
  shopify: { icon: "🛒", label: "Shopify", tone: TONES.web },
  whatsapp: { icon: "💬", label: "WhatsApp", tone: TONES.wa },
};

function SourceRowBlock({
  source,
  sourcePlatform,
  attribution,
  siteLabel,
  awaitingConfirm,
}: {
  source: string | null;
  sourcePlatform: string | null;
  attribution: OrderAttribution | null | undefined;
  siteLabel: string;
  awaitingConfirm: boolean;
}) {
  const src = (sourcePlatform ?? source ?? "").toLowerCase();

  if (src === "manual" || source?.toLowerCase() === "manual") {
    return (
      <span className="inline-flex flex-col items-start gap-0.5">
        <span
          className={cn(
            "inline-flex items-center gap-1 px-1.5 h-[18px] rounded-full text-[9.5px] font-semibold ring-1 ring-inset",
            awaitingConfirm
              ? "bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-900/60"
              : "bg-slate-50 text-slate-600 ring-slate-200 dark:bg-slate-900/50 dark:text-slate-300 dark:ring-slate-800",
          )}
          title={awaitingConfirm ? "Manual entry — waiting for confirm call" : "Manual entry"}
        >
          <span>✋</span>
          <span>Manual</span>
        </span>
        {awaitingConfirm && (
          <span className="text-[9px] font-medium text-amber-600/90 dark:text-amber-400/80 pl-0.5 leading-tight">Waiting for confirm</span>
        )}
      </span>
    );
  }

  // 1) Real traffic channel from attribution (UTM + fbclid) — this is the truth.
  // 2) Fall back to order source / source_platform.
  // 3) Last resort: site label or Direct.
  const channel = resolveChannel(attribution) ?? SOURCE_FALLBACK_META[src] ?? null;
  const campaign = attribution?.utm_campaign?.trim();
  const subtext = campaign || (channel ? siteLabel || undefined : undefined);
  const meta: ChannelMeta = channel ?? { icon: "🔗", label: siteLabel || "Direct", tone: TONES.neutral };

  const copyCampaign = () => {
    if (!campaign) return;
    navigator.clipboard
      .writeText(campaign)
      .then(() => toast.success("Campaign ID copied"))
      .catch(() => toast.error("Copy failed"));
  };

  const chip = (
    <span className={cn("inline-flex items-center gap-1 px-2 h-5 rounded-full text-[10px] font-semibold ring-1 ring-inset max-w-full", meta.tone)}>
      <span>{meta.icon}</span>
      <span className="truncate">{meta.label}</span>
    </span>
  );

  // Campaign ID (e.g. Meta campaign id from utm_campaign): click to open
  // details, one-tap copy of the full ID.
  if (campaign) {
    return (
      <Popover>
        <span className="inline-flex flex-col items-start gap-0.5 max-w-[150px]">
          {chip}
          <PopoverTrigger asChild>
            <button
              type="button"
              className="text-[9.5px] text-muted-foreground hover:text-foreground truncate pl-0.5 max-w-full underline decoration-dotted underline-offset-2 cursor-pointer"
              title="Click for campaign details"
              onClick={(e) => e.stopPropagation()}
            >
              {campaign}
            </button>
          </PopoverTrigger>
        </span>
        <PopoverContent align="start" className="w-72 p-3 space-y-2">
          <div className="text-xs font-semibold">Campaign details</div>
          <div className="flex items-center justify-between gap-2 rounded-md bg-muted/60 px-2 py-1.5">
            <span className="font-mono text-[11px] break-all">{campaign}</span>
            <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[10px] shrink-0" onClick={copyCampaign}>
              Copy
            </Button>
          </div>
          <dl className="space-y-1 text-[11px]">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Channel</dt>
              <dd className="font-medium">{meta.label}</dd>
            </div>
            {attribution?.utm_source && (
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Source</dt>
                <dd className="font-medium truncate">{attribution.utm_source}</dd>
              </div>
            )}
            {attribution?.utm_medium && (
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Medium</dt>
                <dd className="font-medium truncate">{attribution.utm_medium}</dd>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Site</dt>
              <dd className="font-medium">{siteLabel || "—"}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">FB click ID</dt>
              <dd className="font-medium">{attribution?.fbclid ? "Yes" : "No"}</dd>
            </div>
          </dl>
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <TooltipProvider delayDuration={100}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex flex-col items-start gap-0.5 max-w-[150px]">
            {chip}
            {subtext && <span className="text-[9.5px] text-muted-foreground truncate pl-0.5 max-w-full" title={subtext}>{subtext}</span>}
          </span>
        </TooltipTrigger>
        {subtext && <TooltipContent side="top" className="text-xs max-w-xs">{subtext}</TooltipContent>}
      </Tooltip>
    </TooltipProvider>
  );
}

type SiteIdentity = {
  key: "toyora" | "hobbyshop" | "main" | "other";
  label: string;
  initial: string;
  dotClass: string;
  pillClass: string;
};

function resolveSite(raw: string | null | undefined): SiteIdentity | null {
  if (!raw) return null;
  const s = raw.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "");
  if (!s) return null;
  if (s.includes("toyora")) {
    return {
      key: "toyora", label: "Toyora", initial: "T",
      dotClass: "bg-rose-500",
      pillClass: "bg-background text-foreground/85 ring-border/70",
    };
  }
  if (s.includes("hobby")) {
    return {
      key: "hobbyshop", label: "HobbyShop", initial: "H",
      dotClass: "bg-indigo-500",
      pillClass: "bg-background text-foreground/85 ring-border/70",
    };
  }
  if (s === "main" || s.includes("swus")) {
    return {
      key: "main", label: "Main", initial: "M",
      dotClass: "bg-foreground/70",
      pillClass: "bg-background text-foreground/85 ring-border/70",
    };
  }
  return {
    key: "other", label: s.length > 18 ? s.slice(0, 18) + "…" : s, initial: s[0]?.toUpperCase() ?? "·",
    dotClass: "bg-violet-500",
    pillClass: "bg-background text-foreground/85 ring-border/70",
  };
}

function BrandChip({ name }: { name: string }) {
  const n = name.toLowerCase();
  let dot = "bg-foreground/70";
  if (n.includes("toyora")) dot = "bg-rose-500";
  else if (n.includes("hobby")) dot = "bg-indigo-500";
  return (
    <span className="inline-flex items-center gap-1.5 px-2 h-[20px] rounded-full text-[10.5px] font-medium tracking-tight bg-background text-foreground/85 ring-1 ring-inset ring-border/70">
      <span className={cn("h-1.5 w-1.5 rounded-full", dot)} />
      <span>{name}</span>
    </span>
  );
}

function _WebOrdersPageBody() {
  const { activeBrand, brandIds, isAllBrands, brands } = useBrand();
  const brandNameById = new Map(brands.map((b) => [b.id, b.name] as const));
  const brandsKey = brandIds.join(",");
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const activeTab = search.tab;
  const sort = search.sort;
  const sourceFilter = search.source;
  const paymentFilter = search.payment;
  const datePreset = search.preset;
  const [openId, setOpenId] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<Set<AutoTagKey>>(new Set());
  const [incompletePage, setIncompletePage] = useState(0);
  const [searchInput, setSearchInput] = useState(search.q);
  const [debouncedSearch, setDebouncedSearch] = useState(search.q);
  const [flashIds, setFlashIds] = useState<Set<string>>(new Set());
  const flashTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => () => {
    flashTimersRef.current.forEach((t) => clearTimeout(t));
    flashTimersRef.current.clear();
  }, []);
  const queryClient = useQueryClient();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const logCall = useLogCallAttempt();
  const assignOrders = useAssignOrders();
  const { data: staff = [] } = useStaffList();
  const [preorderOpen, setPreorderOpen] = useState(false);
  const [preorderIds, setPreorderIds] = useState<string[]>([]);
  const [printOpen, setPrintOpen] = useState(false);
  const [pathaoBulkOpen, setPathaoBulkOpen] = useState(false);
  // inline status buttons removed; selection-based bulk actions only

  // Debounce search input (300ms) → URL + query key
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchInput);
      navigate({ search: (prev: WebOrdersSearch) => ({ ...prev, q: searchInput || "" }), replace: true });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput]);

  // Sync external URL changes back into input
  useEffect(() => { if (search.q !== searchInput) setSearchInput(search.q); /* eslint-disable-next-line */ }, [search.q]);

  const { data: incompleteCount } = useAbandonedCartCount(activeBrand?.id ?? null, brandIds);

  // Date range from preset
  const dateRange = useMemo(
    () => computeDateRange(datePreset, search.from, search.to),
    [datePreset, search.from, search.to],
  );

  // Pre-fetch order IDs matching source filter (for fb/insta/google/other)
  const { data: sourceOrderIds } = useQuery({
    queryKey: ["web-orders-source-ids", brandsKey, sourceFilter],
    enabled: brandIds.length > 0 && ["facebook", "instagram", "google", "other"].includes(sourceFilter),
    staleTime: 60_000,
    queryFn: async () => {
      const map: Record<string, string> = {
        facebook: "%facebook%",
        instagram: "%instagram%",
        google: "%google%",
      };
      let q = applyBrandScope(
        supabase.from("mkt_order_attributions").select("order_id, utm_source"),
        brandIds,
      ).limit(10000);
      if (sourceFilter === "other") {
        q = q.not("utm_source", "ilike", "%facebook%")
          .not("utm_source", "ilike", "%instagram%")
          .not("utm_source", "ilike", "%google%")
          .not("utm_source", "is", null);
      } else {
        q = q.ilike("utm_source", map[sourceFilter]);
      }
      const { data, error } = await q;
      if (error) throw error;
      return Array.from(new Set((data ?? []).map((r) => r.order_id)));
    },
  });

  // Campaign ID search → how many orders this campaign brought (all statuses).
  const campaignId = isCampaignId(debouncedSearch) ? debouncedSearch.trim() : null;
  const campaignStats = useQuery({
    queryKey: ["web-orders-campaign", brandsKey, campaignId],
    enabled: !!campaignId && brandIds.length > 0,
    staleTime: 30_000,
    refetchInterval: 30_000,
    queryFn: async () => {
      const [ordersRes, campRes] = await Promise.all([
        applyBrandScope(
          supabase
            .from("orders")
            .select("id,created_at,status,web_status,total,mkt_order_attributions!inner(utm_campaign)")
            .eq("mkt_order_attributions.utm_campaign" as never, campaignId as never),
          brandIds,
        ).range(0, 9999),
        supabase.from("mkt_campaigns").select("name,status").eq("external_id" as never, campaignId as never).maybeSingle(),
      ]);
      if (ordersRes.error) throw ordersRes.error;
      const list = (ordersRes.data ?? []) as Array<{
        created_at: string;
        status: string | null;
        web_status: string | null;
        total: number | null;
      }>;
      const tally = (pick: (o: (typeof list)[number]) => string | null) => {
        const m = new Map<string, { n: number; value: number }>();
        for (const o of list) {
          const k = pick(o) ?? "unknown";
          const cur = m.get(k) ?? { n: 0, value: 0 };
          cur.n += 1;
          cur.value += Number(o.total ?? 0);
          m.set(k, cur);
        }
        return m;
      };
      const byWeb = tally((o) => o.web_status);
      const byStatus = tally((o) => o.status);
      const groupOf = (st: string) =>
        CAMPAIGN_STAGES.find((g) => g.statuses.includes(st))?.key ?? "other";
      const byStage = new Map<string, { n: number; value: number }>();
      for (const [st, v] of byStatus) {
        const g = groupOf(st);
        const cur = byStage.get(g) ?? { n: 0, value: 0 };
        cur.n += v.n;
        cur.value += v.value;
        byStage.set(g, cur);
      }
      const today = dhakaDay(new Date());
      const yesterday = dhakaDay(new Date(Date.now() - 86_400_000));
      const todays = list.filter((o) => dhakaDay(o.created_at) === today);
      return {
        name: (campRes.data as { name?: string; status?: string } | null)?.name ?? null,
        status: (campRes.data as { name?: string; status?: string } | null)?.status ?? null,
        today: todays.length,
        todayValue: todays.reduce((a, o) => a + Number(o.total ?? 0), 0),
        yesterday: list.filter((o) => dhakaDay(o.created_at) === yesterday).length,
        total: list.length,
        totalValue: list.reduce((a, o) => a + Number(o.total ?? 0), 0),
        confirmed: list.filter((o) => o.web_status === "complete").length,
        cancelled: list.filter((o) => o.web_status === "cancelled").length,
        byWeb: Object.fromEntries(byWeb),
        byStatus: Object.fromEntries(byStatus),
        byStage: Object.fromEntries(byStage),
      };
    },
  });

  // Infinite-scrolled orders — pages accumulate as the user scrolls
  const pageSize = search.pageSize ?? DEFAULT_PAGE_SIZE; // 0 = All
  const ordersQueryKey = ["web-orders-page", brandsKey, activeTab, debouncedSearch, sort, sourceFilter, paymentFilter, dateRange.from, dateRange.to, sourceOrderIds?.join(",") ?? "", pageSize] as const;

  const ordersQuery = useInfiniteQuery({
    queryKey: ordersQueryKey,
    enabled: brandIds.length > 0 && activeTab !== "incomplete"
      && (sourceFilter === "all" || sourceFilter === "direct" || !!sourceOrderIds),
    placeholderData: keepPreviousData,
    // Safety net if a realtime event is missed: quiet background refresh.
    refetchInterval: 20_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    initialPageParam: 1,
    queryFn: async ({ pageParam }) => {
      const pageIdx = pageParam - 1;
      let q = applyBrandScope(
        supabase
          .from("orders")
          .select(
            "id,created_at,shipping_name,shipping_phone,shipping_address,shipping_city,shipping_district,guest_name,guest_phone,latest_note,customer_note,notes,tags,source_website,source_platform,source,confirmation_status,status,web_status,total,advance_amount,advance_txn_id,verified_at,payment_method,call_attempt_count,call_status,last_call_at,assigned_to,brand_id,is_preorder,preorder_expected_date,updated_at" +
              (isCampaignId(debouncedSearch) ? ",mkt_order_attributions!inner(utm_campaign)" : ""),
            { count: "exact" },
          ),
        brandIds,
      ).or(WEB_QUEUE_FILTER);

      // Pre-orders also show in the Web Orders queue so they go to processing.
      // sort
      if (sort === "newest") q = q.order("created_at", { ascending: false });
      else if (sort === "oldest") q = q.order("created_at", { ascending: true });
      else if (sort === "highest") q = q.order("total", { ascending: false });
      else if (sort === "lowest") q = q.order("total", { ascending: true });
      else if (sort === "recent_note") q = q.order("updated_at", { ascending: false });

      if (activeTab !== "all") q = q.eq("web_status", activeTab);
      if (activeTab === "processing") q = q.eq("status", "new" as never);
      if (paymentFilter && paymentFilter !== "all") {
        q = q.eq("payment_method", paymentFilter as never);
      }
      if (isCampaignId(debouncedSearch)) {
        q = q.eq("mkt_order_attributions.utm_campaign" as never, debouncedSearch.trim() as never);
      } else if (debouncedSearch.trim()) {
        const s = debouncedSearch.trim();
        const esc = s.replace(/[,()]/g, " ");
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
        const parts = [
          `shipping_name.ilike.%${esc}%`,
          `shipping_phone.ilike.%${esc}%`,
          `shipping_address.ilike.%${esc}%`,
          `shipping_city.ilike.%${esc}%`,
          `shipping_thana.ilike.%${esc}%`,
          `shipping_district.ilike.%${esc}%`,
          `guest_name.ilike.%${esc}%`,
          `guest_phone.ilike.%${esc}%`,
          `guest_email.ilike.%${esc}%`,
          `invoice_no.ilike.%${esc}%`,
          `tracking_number.ilike.%${esc}%`,
        ];
        if (isUuid) parts.push(`id.eq.${s}`);
        q = q.or(parts.join(","));
      }
      if (dateRange.from) q = q.gte("created_at", dateRange.from);
      if (dateRange.to) q = q.lte("created_at", dateRange.to);

      if (["facebook", "instagram", "google", "other"].includes(sourceFilter)) {
        const ids = sourceOrderIds ?? [];
        if (ids.length === 0) return { rows: [] as WebOrderRow[], total: 0 };
        q = q.in("id", ids);
      }

      if (pageSize > 0) {
        const from = pageIdx * pageSize;
        const to = from + pageSize - 1;
        q = q.range(from, to);
      } else {
        // "All" — cap at supabase max
        q = q.range(0, 9999);
      }

      const { data, error, count } = await q;
      if (error) throw error;
      let rows = (data ?? []) as unknown as WebOrderRow[];

      // fetch items + notes + attribution for this page
      const ids = rows.map((r) => r.id);
      if (ids.length) {
        const [{ data: items }, { data: orderNotes }, { data: attrs }] = await Promise.all([
          supabase.from("order_items").select("order_id,name,quantity,image,unit_price").in("order_id", ids),
          supabase.from("order_notes").select("order_id,body,created_at").in("order_id", ids).order("created_at", { ascending: false }),
          supabase.from("mkt_order_attributions").select("order_id,utm_source,utm_medium,utm_campaign,fbclid").in("order_id", ids),
        ]);
        const byOrder = new Map<string, { name: string; quantity: number; image: string | null; unit_price: number | null }[]>();
        (items ?? []).forEach((it) => {
          const arr = byOrder.get(it.order_id) ?? [];
          arr.push({ name: it.name ?? "—", quantity: it.quantity ?? 0, image: it.image ?? null, unit_price: it.unit_price ?? null });
          byOrder.set(it.order_id, arr);
        });
        const latestNoteByOrder = new Map<string, string>();
        (orderNotes ?? []).forEach((n) => {
          if (!latestNoteByOrder.has(n.order_id) && n.body) latestNoteByOrder.set(n.order_id, n.body);
        });
        const attrByOrder = new Map<string, OrderAttribution>();
        (attrs ?? []).forEach((a) => {
          if (!attrByOrder.has(a.order_id)) attrByOrder.set(a.order_id, { utm_source: a.utm_source, utm_medium: a.utm_medium, utm_campaign: a.utm_campaign, fbclid: a.fbclid });
        });
        rows.forEach((r) => {
          r.items_summary = byOrder.get(r.id) ?? [];
          r.latest_order_note = latestNoteByOrder.get(r.id) ?? null;
          r.attribution = attrByOrder.get(r.id) ?? null;
        });
      }

      // client-side filter for "direct" source (no attribution row)
      if (sourceFilter === "direct") {
        rows = rows.filter((r) => !r.attribution || !r.attribution.utm_source);
      }

      const total = count ?? 0;
      return { rows, total };
    },
    getNextPageParam: (last, pages) =>
      pageSize > 0 && pages.length * pageSize < last.total ? pages.length + 1 : undefined,
  });

  const rows = useMemo<WebOrderRow[]>(
    () => ordersQuery.data?.pages.flatMap((p) => p.rows) ?? [],
    [ordersQuery.data],
  );
  const totalRows = ordersQuery.data?.pages[0]?.total ?? 0;
  const isLoading = ordersQuery.isLoading;

  // Infinite scroll — sentinel near the bottom loads the next page
  const loadMoreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = loadMoreRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && ordersQuery.hasNextPage && !ordersQuery.isFetchingNextPage) {
          void ordersQuery.fetchNextPage();
        }
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ordersQuery.hasNextPage, ordersQuery.isFetchingNextPage, ordersQuery.fetchNextPage]);

  // counts per status — parallel head count queries
  const { data: counts } = useQuery({
    queryKey: ["web-orders-counts", brandsKey],
    enabled: brandIds.length > 0,
    staleTime: 5_000,
    refetchInterval: 20_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      const queries = STATUS_KEYS.map(async (st) => {
        let q = applyBrandScope(
          supabase.from("orders").select("id", { count: "exact", head: true }),
          brandIds,
        ).or(WEB_QUEUE_FILTER).eq("web_status", st);
        if (st === "processing") q = q.eq("status", "new" as never);
        const { count } = await q;
        return [st, count ?? 0] as const;
      });
      const allQ = applyBrandScope(
        supabase.from("orders").select("id", { count: "exact", head: true }),
        brandIds,
      ).or(WEB_QUEUE_FILTER);
      const [allRes, ...stRes] = await Promise.all([allQ, ...queries]);
      const result: Record<string, number> = { all: allRes.count ?? 0 };
      stRes.forEach(([k, v]) => { result[k] = v; });
      return result;
    },
  });

  // Realtime: new orders + live status changes for active brand(s)
  useEffect(() => {
    if (brandIds.length === 0) return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let followUpTimer: ReturnType<typeof setTimeout> | null = null;
    const refreshNow = () => {
      queryClient.invalidateQueries({ queryKey: ["web-orders-page"] });
      queryClient.invalidateQueries({ queryKey: ["web-orders-counts"] });
    };
    const refreshSoon = (withFollowUp = false) => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refreshNow, 120);
      // Items / pre-order flags land a moment after the order row — refetch once more.
      if (withFollowUp) {
        if (followUpTimer) clearTimeout(followUpTimer);
        followUpTimer = setTimeout(refreshNow, 2500);
      }
    };
    const channel = supabase
      .channel(`web-orders-realtime-${brandsKey}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "orders" },
        (payload) => {
          const row = payload.new as { id: string; brand_id: string | null };
          if (!row.brand_id || !brandIds.includes(row.brand_id)) return;
          setFlashIds((prev) => { const n = new Set(prev); n.add(row.id); return n; });
          const timer = setTimeout(() => {
            flashTimersRef.current.delete(timer);
            setFlashIds((prev) => { const n = new Set(prev); n.delete(row.id); return n; });
          }, 3000);
          flashTimersRef.current.add(timer);
          refreshSoon(true);
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "orders" },
        (payload) => {
          const row = payload.new as { brand_id: string | null };
          if (!row.brand_id || !brandIds.includes(row.brand_id)) return;
          refreshSoon();
        },
      )
      .subscribe();
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      if (followUpTimer) clearTimeout(followUpTimer);
      supabase.removeChannel(channel);
    };
    // brandIds intentionally omitted — brandsKey is the stable identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brandsKey, queryClient]);

  // customer breakdown by phone — historical totals across all orders in this brand
  const phones = Array.from(new Set(rows.map((r) => r.shipping_phone ?? r.guest_phone).filter(Boolean) as string[]));
  const courierPhones = Array.from(new Set(phones.map(normalizePhone).filter(Boolean)));
  const { data: breakdowns } = useQuery({
    queryKey: ["customer-breakdown", brandsKey, phones.sort().join(",")],
    enabled: brandIds.length > 0 && phones.length > 0,
    queryFn: async () => {
      const { data, error } = await applyBrandScope(
        supabase.from("orders").select("shipping_phone,guest_phone,web_status,status"),
        brandIds,
      )
        .or(phones.map((p) => `shipping_phone.eq.${p},guest_phone.eq.${p}`).join(","))
        .limit(5000);
      if (error) throw error;
      const map = new Map<string, Breakdown>();
      (data ?? []).forEach((o) => {
        const ph = (o as { shipping_phone: string | null; guest_phone: string | null }).shipping_phone
          ?? (o as { guest_phone: string | null }).guest_phone;
        if (!ph) return;
        const b = map.get(ph) ?? { total: 0, confirmed: 0, cancelled: 0, returned: 0, delivered: 0 };
        b.total++;
        const ws = (o as { web_status: string | null }).web_status;
        const st = (o as { status: string | null }).status;
        if (ws === "complete") b.confirmed++;
        else if (ws === "cancelled") b.cancelled++;
        if (st === "delivered") b.delivered++;
        else if (st === "returned") b.returned++;
        map.set(ph, b);
      });
      return map;
    },
  });

  // Courier history (Pathao + Steadfast) by phone — from cache
  const fetchCourierHistory = useServerFn(fetchCourierHistoryFn);
  // FAST PATH: read DB-cached rows directly so cards appear instantly on reload
  const { data: cachedCourierHistory } = useQuery({
    queryKey: ["courier-history-cache", brandsKey, courierPhones.sort().join(",")],
    enabled: courierPhones.length > 0,
    staleTime: 60 * 60_000,
    queryFn: async () => {
      const cacheRows = await Promise.all(
        chunkArray(courierPhones, COURIER_HISTORY_BATCH_SIZE).map(async (phoneChunk) => {
          const { data } = await supabase
            .from("courier_history_cache")
            .select("phone, data")
            .in("phone", phoneChunk);
          return data ?? [];
        }),
      );
      const map = new Map<string, CourierBreakdown>();
      cacheRows.flat().forEach((row) => {
        const hist = row.data as { providers?: Array<{ name: string; label?: string; total: number; success: number; cancelled: number; ok: boolean }> } | null;
        if (!hist) return;
        map.set(row.phone, buildCourierBreakdown(hist.providers));
      });
      return map;
    },
  });
  // SLOW PATH: only fetch phones MISSING from cache, runs in background
  const missingPhones = courierPhones.filter((p) => !cachedCourierHistory?.has(p));
  const { data: freshCourierHistory } = useQuery({
    queryKey: ["courier-history", brandsKey, missingPhones.sort().join(",")],
    enabled: missingPhones.length > 0,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      // Fire every chunk in parallel — was sequential, which made new phones slow to appear.
      const historyResponses = await Promise.all(
        chunkArray(missingPhones, COURIER_HISTORY_BATCH_SIZE).map((phoneChunk) =>
          fetchCourierHistory({ data: { phones: phoneChunk, brandId: activeBrand?.id } }),
        ),
      );
      const results = historyResponses.reduce<Record<string, Awaited<ReturnType<typeof fetchCourierHistory>>["results"][string]>>(
        (acc, response) => ({ ...acc, ...response.results }),
        {},
      );
      const map = new Map<string, CourierBreakdown>();
      Object.entries(results).forEach(([phone, d]) => {
        const result = buildCourierBreakdown(d.providers);
        map.set(phone, result);
        map.set(normalizePhone(phone), result);
      });
      return map;
    },
  });
  // Merge cached + fresh so previously-cached rows render instantly while new phones backfill
  const courierHistory = useMemo(() => {
    const merged = new Map<string, CourierBreakdown>();
    cachedCourierHistory?.forEach((v, k) => merged.set(k, v));
    freshCourierHistory?.forEach((v, k) => merged.set(k, v));
    return merged;
  }, [cachedCourierHistory, freshCourierHistory]);

  const getBreakdown = (r: WebOrderRow): Breakdown => {
    const phone = r.shipping_phone ?? r.guest_phone;
    if (!phone) return { total: 0, confirmed: 0, cancelled: 0, returned: 0, delivered: 0 };
    return breakdowns?.get(phone) ?? { total: 1, confirmed: 0, cancelled: 0, returned: 0, delivered: 0 };
  };

  const emptyProvider: ProviderStat = { total: 0, success: 0, cancelled: 0 };
  const emptyCourier: CourierBreakdown = {
    pathao: emptyProvider,
    steadfast: emptyProvider,
    all: emptyProvider,
    providers: [],
    found: false,
  };
  const getCourier = (r: WebOrderRow): CourierBreakdown => {
    const phone = normalizePhone(r.shipping_phone ?? r.guest_phone ?? "");
    if (!phone) return emptyCourier;
    return courierHistory?.get(phone) ?? emptyCourier;
  };

  // Compute auto-tags for every loaded row (cheap, sync)
  const taggedRows = rows.map((r) => {
    const items = r.items_summary ?? [];
    const totalQty = items.reduce((s, it) => s + (it.quantity ?? 0), 0);
    const tags = computeAutoTags(
      {
        total: r.total,
        customer_note: r.customer_note,
        notes: r.notes,
        shipping_city: r.shipping_city,
        call_attempt_count: r.call_attempt_count,
        created_at: r.created_at,
        status: r.web_status,
        itemCount: items.length,
        totalQty,
      },
      getBreakdown(r),
      getCourier(r),
    );
    return { row: r, tags };
  });

  const filterOptions = buildFilterOptions(taggedRows.map((t) => t.tags));
  const filteredRows = tagFilter.size === 0
    ? taggedRows
    : taggedRows.filter(({ tags }) => tags.some((t) => tagFilter.has(t.key)));

  // Duplicate = same normalized phone appears more than once on this page.
  const duplicatePhones = useMemo(() => {
    const seen = new Map<string, number>();
    for (const { row } of filteredRows) {
      const ph = normalizePhone(row.shipping_phone ?? row.guest_phone ?? "");
      if (!ph) continue;
      seen.set(ph, (seen.get(ph) ?? 0) + 1);
    }
    return new Set([...seen.entries()].filter(([, n]) => n > 1).map(([ph]) => ph));
  }, [filteredRows]);

  const isDuplicate = (r: WebOrderRow) => {
    const ph = normalizePhone(r.shipping_phone ?? r.guest_phone ?? "");
    return !!ph && duplicatePhones.has(ph);
  };

  // Render in the order returned by the server (newest first by default).
  const displayRows = filteredRows;

  const dupCount = filteredRows.filter(({ row }) => isDuplicate(row)).length;

  const toggleTagFilter = (k: AutoTagKey) => {
    setTagFilter((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  };

  // Infinite scroll — no page state to reset; filter changes swap the query key.

  const setActiveTab = (key: WebStatus | "all") => navigate({ search: (prev: WebOrdersSearch) => ({ ...prev, tab: key, page: 1 }), replace: true });

  const updateFilters = (patch: Partial<{ source: string; sort: SortKey; payment: string; datePreset: DatePreset; dateFrom: string | null; dateTo: string | null }>) => {
    navigate({
      search: (prev: WebOrdersSearch) => ({
        ...prev,
        ...(patch.source !== undefined ? { source: patch.source } : {}),
        ...(patch.sort !== undefined ? { sort: patch.sort } : {}),
        ...(patch.payment !== undefined ? { payment: patch.payment } : {}),
        ...(patch.datePreset !== undefined ? { preset: patch.datePreset } : {}),
        ...(patch.dateFrom !== undefined ? { from: patch.dateFrom } : {}),
        ...(patch.dateTo !== undefined ? { to: patch.dateTo } : {}),
      }),
      replace: true,
    });
  };
  const clearAllFilters = () => navigate({
    search: (prev: WebOrdersSearch) => ({ ...prev, source: "all", payment: "all", sort: "newest" as const, preset: "all" as const, from: null, to: null }),
    replace: true,
  });

  // ============ FEATURE 1 + 2: status mutations ============
  const invalidateWebOrders = () => {
    queryClient.invalidateQueries({ queryKey: ["web-orders-page"] });
    queryClient.invalidateQueries({ queryKey: ["web-orders-counts"] });
  };

  /**
   * Instant UI: patch the cached pages (drop rows that no longer belong to the
   * active tab) and shift the tab counters before the server round-trip lands.
   */
  const applyLocalStatus = (ids: string[], status: WebStatusKey) => {
    const idSet = new Set(ids);
    const movedFrom: Record<string, number> = {};

    queryClient.setQueriesData<{ pages: { rows: WebOrderRow[]; total: number }[]; pageParams: unknown[] }>(
      { queryKey: ["web-orders-page"] },
      (old) => {
        if (!old) return old;
        let dropped = 0;
        const pages = old.pages.map((p) => {
          const rows: WebOrderRow[] = [];
          for (const r of p.rows) {
            if (!idSet.has(r.id)) { rows.push(r); continue; }
            movedFrom[r.web_status ?? "all"] = (movedFrom[r.web_status ?? "all"] ?? 0) + 1;
            if (activeTab !== "all" && activeTab !== status) { dropped++; continue; }
            rows.push({
              ...r,
              web_status: status as WebStatus,
              status: status === "complete" ? "confirmed" : status === "cancelled" ? "cancelled" : r.status,
            });
          }
          return { ...p, rows, total: Math.max(0, p.total - dropped) };
        });
        return { ...old, pages };
      },
    );

    queryClient.setQueriesData<Record<string, number>>({ queryKey: ["web-orders-counts"] }, (old) => {
      if (!old) return old;
      const next = { ...old };
      let moved = 0;
      for (const [from, n] of Object.entries(movedFrom)) {
        if (from === status) continue;
        if (next[from] != null) next[from] = Math.max(0, next[from] - n);
        moved += n;
      }
      if (moved > 0) next[status] = (next[status] ?? 0) + moved;
      return next;
    });
  };

  const bulkStatus = useMutation({
    mutationFn: async (status: WebStatusKey) => {
      const ids = Array.from(selectedIds);
      const now = new Date().toISOString();
      // Local session read — avoids an extra network round-trip before the update.
      const { data: sess } = await supabase.auth.getSession();
      const auth = { user: sess.session?.user ?? null };
      if (status === "complete" || status === "cancelled") {
        // Promote against the DB's live status so nothing stays stuck at `new`.
        const promo = status === "complete"
          ? { status: "confirmed" as never, confirmation_status: "pending" as never, confirmed_at: now, confirmed_by: auth.user?.id ?? null }
          : { status: "cancelled" as never, cancelled_at: now };
        const { error: promoError } = await supabase
          .from("orders")
          .update({ web_status: status as never, ...promo })
          .in("id", ids)
          .in("status", ["new", "incomplete"]);
        if (promoError) throw promoError;
        const { error } = await supabase.from("orders").update({ web_status: status as never }).in("id", ids);
        if (error) throw error;
      } else {
        const { error } = await supabase.from("orders").update({ web_status: status as never }).in("id", ids);
        if (error) throw error;
      }
      return ids.length;
    },
    onMutate: (status) => {
      const ids = Array.from(selectedIds);
      applyLocalStatus(ids, status);
      return { ids };
    },
    onSuccess: (n, status, ctx) => {
      toast.success(`Updated ${n} order${n === 1 ? "" : "s"}`);
      if (status === "complete") fireOrderSmsMany(ctx?.ids ?? [], "order_confirm");
      setSelectedIds(new Set());
      invalidateWebOrders();
    },
    onError: (e: Error) => {
      toast.error(e.message);
      invalidateWebOrders();
    },
  });

  const bulkAddTag = useMutation({
    mutationFn: async (tag: string) => {
      const ids = Array.from(selectedIds);
      const idRows = rows.filter((r) => ids.includes(r.id));
      await Promise.all(idRows.map(async (r) => {
        const next = Array.from(new Set([...(r.tags ?? []), tag]));
        await supabase.from("orders").update({ tags: next as never }).eq("id", r.id);
      }));
      return ids.length;
    },
    onSuccess: (n) => {
      toast.success(`Tagged ${n} order${n === 1 ? "" : "s"}`);
      setSelectedIds(new Set());
      invalidateWebOrders();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // selection helpers — operate on currently visible filteredRows
  const visibleIds = useMemo(() => filteredRows.map(({ row }) => row.id), [filteredRows]);
  const orderLocks = useOrderLocks(visibleIds);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
  const someVisibleSelected = visibleIds.some((id) => selectedIds.has(id));
  const toggleSelect = (id: string) => setSelectedIds((prev) => {
    const n = new Set(prev);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });
  const toggleAllVisible = (checked: boolean) => setSelectedIds((prev) => {
    const n = new Set(prev);
    if (checked) visibleIds.forEach((id) => n.add(id));
    else visibleIds.forEach((id) => n.delete(id));
    return n;
  });
  const selectedOrderRows = rows.filter((r) => selectedIds.has(r.id));

  return (
    <div className="px-5 md:px-8 py-6 md:py-8 max-w-[1400px] mx-auto">
      {/* Header — clean, focused */}
      <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary/80">
            Orders
          </div>
          <h1 className="mt-1 font-display text-[28px] font-bold tracking-tight leading-tight text-foreground">
            Web Orders
          </h1>
          <p className="mt-1 text-[13px] text-muted-foreground truncate">
            {isAllBrands ? `All Brands · ${brands.length}` : activeBrand?.name ?? "—"}
            {activeTab !== "incomplete" && totalRows > 0 && (
              <span className="ml-2 tabular-nums text-muted-foreground/70">{rows.length} of {totalRows}</span>
            )}
          </p>
        </div>
        <div className="relative w-full sm:w-[380px]">
          <Search className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground/80 pointer-events-none transition-colors" />
          <Input
            placeholder="Invoice, নাম, ফোন বা Campaign ID…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="h-10 pl-11 pr-9 rounded-full border-transparent bg-muted/50 hover:bg-muted/70 focus:bg-background text-[14px] font-semibold tracking-tight placeholder:font-medium placeholder:text-muted-foreground/60 shadow-none transition-all duration-200 ease-out focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:border-border/60"
          />
          {searchInput && (
            <button
              onClick={() => setSearchInput("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 h-6 w-6 inline-flex items-center justify-center rounded-full text-muted-foreground/70 hover:text-foreground hover:bg-muted transition-colors"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </header>

      {campaignId && (
        <div className="mt-4 rounded-2xl border border-violet-500/30 bg-violet-500/5 p-4">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[11px] font-bold uppercase tracking-wider text-violet-700">Campaign</span>
            <span className="font-mono text-xs text-muted-foreground">{campaignId}</span>
            {campaignStats.data?.name && (
              <span className="truncate text-sm font-semibold">{campaignStats.data.name}</span>
            )}
            {campaignStats.data?.status && (
              <span className="rounded bg-muted px-1.5 py-px text-[10px] font-semibold uppercase text-muted-foreground">
                {campaignStats.data.status}
              </span>
            )}
          </div>
          {campaignStats.isLoading ? (
            <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> গুনছি…
            </div>
          ) : campaignStats.error ? (
            <div className="mt-2 text-xs text-rose-600">{(campaignStats.error as Error).message}</div>
          ) : campaignStats.data ? (
            <CampaignBreakdown
              data={campaignStats.data}
              activeTab={activeTab}
              onTab={(k) => setActiveTab(k as typeof activeTab)}
            />
          ) : null}
          {activeTab !== "all" && (
            <button
              type="button"
              onClick={() => setActiveTab("all")}
              className="mt-2 text-[11px] font-medium text-violet-700 underline-offset-2 hover:underline"
            >
              নিচের লিস্টে এখন শুধু এই tab-এর অর্ডার — এই campaign-এর সব অর্ডার দেখুন →
            </button>
          )}
        </div>
      )}

      {/* Tabs — segmented pills */}
      <div className="mt-6 overflow-x-auto [scrollbar-width:thin]">
        <div className="inline-flex items-center gap-1 rounded-xl border border-border/60 bg-muted/40 p-1">
          {STATUS_TABS.map((t) => {
            const active = activeTab === t.key;
            const count =
              t.key === "incomplete"
                ? incompleteCount ?? 0
                : counts?.[t.key] ?? 0;
            return (
              <button
                key={t.key}
                onClick={() => setActiveTab(t.key)}
                className={cn(
                  "shrink-0 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-all duration-150",
                  active
                    ? "bg-card text-foreground shadow-sm ring-1 ring-border/60"
                    : "text-muted-foreground hover:text-foreground hover:bg-card/60",
                )}
              >
                <span>{t.label}</span>
                <span
                  className={cn(
                    "tabular-nums inline-flex items-center justify-center rounded-full text-[10.5px] font-semibold min-w-[20px] h-[18px] px-1.5",
                    active
                      ? "bg-primary/10 text-primary"
                      : "bg-muted text-muted-foreground/80",
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Filter row — tags inline + dropdowns right-aligned */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 py-1">
        <div className="min-w-0 flex-1">
          <TagFilterBar
            options={filterOptions}
            selected={tagFilter}
            onToggle={toggleTagFilter}
            onClear={() => setTagFilter(new Set())}
            compact
          />
        </div>
        <div className="shrink-0">
          <WebOrdersFilterBar
            state={{
              datePreset,
              dateFrom: search.from,
              dateTo: search.to,
              source: sourceFilter,
              payment: paymentFilter,
              sort,
            }}
            onChange={(patch) => updateFilters(patch)}
            onClearAll={clearAllFilters}
          />
        </div>
      </div>

      <div className="mt-4 space-y-4">

      {activeTab === "incomplete" ? (
        <div className="rounded-2xl border border-border/60 bg-card overflow-hidden shadow-sm">
          <IncompleteOrdersTable
            brandId={activeBrand?.id ?? null}
            brandIds={isAllBrands ? brandIds : activeBrand ? [activeBrand.id] : undefined}
            search={debouncedSearch}
            page={incompletePage}
            pageSize={50}
            onPageChange={setIncompletePage}
            onOpenOrder={setOpenId}
          />
        </div>
      ) : (
      <>
      {dupCount > 0 && (
        <div
          role="status"
          className="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-card)] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--danger-text)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            <span className="num font-semibold">{dupCount}</span> possible duplicate detected.
          </span>
        </div>
      )}
      <div className="rounded-2xl border border-border/60 bg-card overflow-x-auto shadow-sm">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40 border-border/60">
              <TableHead className="w-[36px] pl-3">
                <Checkbox
                  checked={allVisibleSelected ? true : someVisibleSelected ? "indeterminate" : false}
                  onCheckedChange={(v) => toggleAllVisible(!!v)}
                  aria-label="Select all visible"
                />
              </TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground w-[120px]">Created</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground min-w-[220px]">Customer</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground w-[190px]">Call</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground min-w-[240px]">Order Items</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground w-[160px]">Success Rate</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground w-[140px]">Assigned</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground w-[180px]">Tags</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground w-[120px]">Site</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground w-[130px]">Source</TableHead>
              <TableHead className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground text-right w-[110px]">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i}>
                  {Array.from({ length: 11 }).map((_, j) => (
                    <TableCell key={j} className="py-2"><Skeleton className="h-10 w-full" /></TableCell>
                  ))}
                </TableRow>
              ))
            ) : displayRows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={11} className="h-32 text-center text-muted-foreground">
                  {tagFilter.size > 0 ? "No orders match the selected tags" : "No web orders in this status"}
                </TableCell>
              </TableRow>
            ) : (
              displayRows.map(({ row: r, tags: autoTags }) => {
                const name = r.shipping_name ?? r.guest_name ?? "—";
                const phone = r.shipping_phone ?? r.guest_phone ?? "";
                // Only real customer/staff notes — skip r.notes (auto-populated with items summary)
                const rawNote = r.latest_order_note ?? r.customer_note ?? r.latest_note ?? "";
                const note = /^\s*items?\s*:/i.test(rawNote) ? "" : rawNote;
                const address = [r.shipping_address, r.shipping_city, r.shipping_district].filter(Boolean).join(", ");
                const items = r.items_summary ?? [];
                const totalQty = items.reduce((s, it) => s + (it.quantity ?? 0), 0);
                const b = getBreakdown(r);
                const courier = getCourier(r);
                const top = topTag(autoTags);
                const accent = top?.accent ?? STATUS_ACCENT[r.web_status ?? ""] ?? "bg-muted-foreground";
                const siteLabel = (r.source_website ?? "").replace(/^https?:\/\//, "").replace(/\/$/, "");
                const flash = flashIds.has(r.id);
                const confirmRate = b.total > 0 ? Math.round((b.confirmed / b.total) * 100) : 0;
                const isSelected = selectedIds.has(r.id);
                const lock = orderLocks.get(r.id);
                return (
                  <TableRow
                    key={r.id}
                    className={cn(
                      "group/row cursor-pointer hover:bg-muted/40 border-b border-border/40 last:border-0 align-top transition-colors",
                      isSelected && "bg-primary/[0.04] hover:bg-primary/[0.06] dark:bg-primary/10",
                      flash && "animate-in slide-in-from-top-2 bg-emerald-50/70 dark:bg-emerald-950/30",
                      lock && "ring-1 ring-inset ring-amber-500/30 bg-amber-50/40 dark:bg-amber-950/15",
                      isDuplicate(r) && "bg-[var(--danger-soft)]/60",
                    )}
                    onClick={() => setOpenId(r.id)}
                  >
                    {/* Select */}
                    <TableCell className="py-3 pl-3 w-[36px]" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={isSelected}
                        onCheckedChange={() => toggleSelect(r.id)}
                        aria-label="Select row"
                      />
                    </TableCell>
                    {/* Created */}
                    <TableCell className="py-3">
                      <div className="flex gap-2.5">
                        <div className={cn("w-[3px] rounded-full self-stretch opacity-80", accent)} />
                        <div className="text-xs leading-tight">
                          <div className="font-semibold text-foreground tracking-tight">{format(new Date(r.created_at), "dd MMM")}</div>
                          <div className="text-[11px] text-muted-foreground tabular-nums">{format(new Date(r.created_at), "hh:mm a")}</div>
                          <div className="text-[10px] text-muted-foreground/70 mt-1">
                            {formatDistanceToNowStrict(new Date(r.created_at), { addSuffix: true })}
                          </div>
                        </div>
                      </div>
                    </TableCell>

                    {/* Customer */}
                    <TableCell className="py-3">
                      <div className="max-w-[220px]">
                        <div className="min-w-0 text-xs space-y-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-[13px] font-semibold text-foreground truncate tracking-tight" title={name}>{name}</span>
                            {name !== "—" && <CopyIconBtn value={name} label="Name" className="shrink-0 opacity-0 group-hover/row:opacity-100 transition-opacity" />}
                            {r.is_preorder && (
                              <Badge variant="outline" className="shrink-0 border-indigo-500/30 bg-indigo-500/10 text-[10px] font-bold text-indigo-700 dark:text-indigo-300">
                                Pre-order
                              </Badge>
                            )}
                            <CustomerBadges total={b.total} confirmRate={confirmRate} delivered={b.delivered} />
                          </div>
                          {lock && (
                            <TooltipProvider delayDuration={150}>
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300 ring-1 ring-inset ring-amber-500/40 max-w-[200px]">
                                    <Lock className="h-2.5 w-2.5 shrink-0" />
                                    <span className="truncate">Opened by {lock.user_name ?? "Staff"}</span>
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent side="top" className="text-xs">
                                  Currently being edited — click to view / takeover
                                </TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          )}
                          {phone && (
                            <div className="flex items-center gap-1 min-w-0">
                              <span className="text-[11.5px] text-muted-foreground truncate font-mono tabular-nums">{phone}</span>
                              <PhoneActions
                                phone={phone}
                                className="shrink-0"
                                onCall={() =>
                                  logCall.mutate({
                                    orderId: r.id,
                                    attempts: r.call_attempt_count ?? 0,
                                    currentStatus: r.call_status ?? null,
                                  })
                                }
                              />
                              <CallLogPopover
                                orderId={r.id}
                                currentCount={r.call_attempt_count ?? 0}
                                onSaved={invalidateWebOrders}
                              />
                            </div>
                          )}
                          {address && (
                            <div className="flex items-center gap-1 min-w-0">
                              <span
                                className="text-[11px] text-muted-foreground/80 truncate leading-tight flex-1 max-w-[180px]"
                                title={address}
                              >
                                {address}
                              </span>
                              <CopyIconBtn value={address} label="Address" className="shrink-0 opacity-0 group-hover/row:opacity-100 transition-opacity" />
                            </div>
                          )}
                        </div>
                      </div>
                    </TableCell>

                    {/* Call */}
                    <TableCell className="py-3" onClick={(e) => e.stopPropagation()}>
                      <div className="flex w-[190px] flex-col items-start gap-1.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <CallStatusChip status={r.call_status} attempts={r.call_attempt_count} />
                          {(() => {
                            const h = callLogHighlight(r.last_call_at);
                            const cls =
                              h.tone === "fresh"
                                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30 animate-pulse"
                                : h.tone === "warm"
                                ? "bg-amber-500/10 text-amber-700 dark:text-amber-300 ring-amber-500/30"
                                : h.tone === "cold"
                                ? "bg-muted/50 text-muted-foreground ring-border"
                                : "bg-slate-100 dark:bg-slate-900 text-slate-500 dark:text-slate-400 ring-slate-200 dark:ring-slate-700";
                            const dot =
                              h.tone === "fresh" ? "bg-emerald-500" :
                              h.tone === "warm" ? "bg-amber-500" :
                              h.tone === "cold" ? "bg-muted-foreground/60" :
                              "bg-slate-400";
                            return (
                              <TooltipProvider delayDuration={100}>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span className={cn("inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ring-1", cls)}>
                                      <span className={cn("h-1.5 w-1.5 rounded-full", dot)} />
                                      {h.text}
                                    </span>
                                  </TooltipTrigger>
                                  {r.last_call_at && (
                                    <TooltipContent side="top" className="text-xs">
                                      Last call: {format(new Date(r.last_call_at), "dd MMM yyyy, h:mm a")}
                                    </TooltipContent>
                                  )}
                                </Tooltip>
                              </TooltipProvider>
                            );
                          })()}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            logCall.mutate({
                              orderId: r.id,
                              attempts: r.call_attempt_count ?? 0,
                              currentStatus: r.call_status ?? null,
                            });
                            if (phone) window.location.href = `tel:${phone}`;
                          }}
                          disabled={logCall.isPending}
                          className="focus-ring inline-flex items-center gap-1 rounded-[var(--radius-chip)] border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                        >
                          <PhoneIcon className="h-3 w-3" /> Call now
                          {(r.call_attempt_count ?? 0) > 0 && (
                            <span className="tabular-nums text-[10px] text-muted-foreground">×{r.call_attempt_count}</span>
                          )}
                        </button>
                        {note && (
                          <p className="line-clamp-2 border-l-2 border-amber-400/60 pl-2 text-[11px] leading-snug text-foreground/80" title={note}>
                            {note}
                          </p>
                        )}
                      </div>
                    </TableCell>

                    {/* Order Items */}
                    <TableCell className="py-3">
                      <div className="flex items-start gap-2">
                        <div className="flex -space-x-1.5">
                          {items.slice(0, 3).map((it, i) => (
                            <Popover key={i}>
                              <PopoverTrigger asChild>
                                <button
                                  type="button"
                                  onClick={(e) => e.stopPropagation()}
                                  className="h-10 w-10 rounded-lg ring-2 ring-card bg-muted overflow-hidden shrink-0 hover:z-10 hover:scale-110 hover:shadow-md transition-all focus:outline-none focus:ring-2 focus:ring-primary/50"
                                  title={it.name}
                                >
                                  <ProductThumb src={it.image} alt={it.name} />
                                </button>
                              </PopoverTrigger>
                              <PopoverContent
                                align="start"
                                side="top"
                                className="w-72 p-0 overflow-hidden"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="flex gap-3 p-3">
                                  <div className="h-[72px] w-[72px] rounded-lg border bg-muted overflow-hidden shrink-0">
                                    <ProductThumb src={it.image} alt={it.name} />
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <div className="text-sm font-semibold leading-tight line-clamp-3">{it.name}</div>
                                  </div>
                                </div>
                                <div className="grid grid-cols-3 border-t bg-muted/30 text-center">
                                  <div className="px-2 py-2 border-r">
                                    <div className="text-[9px] uppercase tracking-wider text-muted-foreground font-bold">Qty</div>
                                    <div className="text-sm font-bold tabular-nums">{it.quantity}</div>
                                  </div>
                                  <div className="px-2 py-2 border-r">
                                    <div className="text-[9px] uppercase tracking-wider text-muted-foreground font-bold">Price</div>
                                    <div className="text-sm font-bold tabular-nums">৳{Number(it.unit_price ?? 0).toLocaleString()}</div>
                                  </div>
                                  <div className="px-2 py-2">
                                    <div className="text-[9px] uppercase tracking-wider text-muted-foreground font-bold">Total</div>
                                    <div className="text-sm font-bold tabular-nums text-primary">৳{(Number(it.unit_price ?? 0) * (it.quantity ?? 0)).toLocaleString()}</div>
                                  </div>
                                </div>
                              </PopoverContent>
                            </Popover>
                          ))}
                          {items.length > 3 && (
                            <Popover>
                              <PopoverTrigger asChild>
                                <button
                                  type="button"
                                  onClick={(e) => e.stopPropagation()}
                                  className="h-10 w-10 rounded-lg ring-2 ring-card bg-muted hover:bg-muted/70 flex items-center justify-center text-[10px] font-semibold text-muted-foreground hover:z-10 hover:scale-110 transition-all focus:outline-none focus:ring-2 focus:ring-primary/50"
                                >
                                  +{items.length - 3}
                                </button>
                              </PopoverTrigger>
                              <AllItemsPopover items={items} total={r.total} />
                            </Popover>
                          )}
                        </div>
                        <Popover>
                          <PopoverTrigger asChild>
                            <button
                              type="button"
                              onClick={(e) => e.stopPropagation()}
                              className="text-xs space-y-0.5 min-w-0 text-left rounded-md px-2 py-1 hover:bg-muted/60 focus:outline-none focus:ring-2 focus:ring-primary/40 transition-colors"
                            >
                              <div className="text-[13px] font-semibold text-foreground tabular-nums tracking-tight">৳{Number(r.total).toLocaleString()}</div>
                              <div className="text-[11px] text-muted-foreground">
                                {items.length} {items.length === 1 ? "item" : "items"} · {totalQty} qty
                              </div>
                              <AdvanceBadge advance={r.advance_amount} total={r.total} txnId={r.advance_txn_id ?? r.verified_at} variant="full" className="mt-1 items-start" />
                              {r.payment_method && r.payment_method.toLowerCase() !== "cod" && (
                                <span className="mt-1 inline-flex items-center gap-1 h-[18px] px-1.5 rounded-md text-[10px] font-bold uppercase tracking-wide bg-pink-500/10 text-pink-700 dark:text-pink-300 ring-1 ring-inset ring-pink-500/40">
                                  📱 {r.payment_method}
                                </span>
                              )}
                            </button>
                          </PopoverTrigger>
                          <AllItemsPopover items={items} total={r.total} />
                        </Popover>
                      </div>
                    </TableCell>

                    {/* Success Rate */}
                    <TableCell className="py-3">
                      <SuccessBlock
                        total={courier.all.total || b.total}
                        success={courier.all.success || b.confirmed}
                        providers={courier.providers}
                      />
                    </TableCell>

                    {/* Assigned */}
                    <TableCell className="py-3" onClick={(e) => e.stopPropagation()}>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            className="focus-ring inline-flex max-w-[130px] items-center gap-1.5 rounded-[var(--radius-chip)] px-1 py-0.5 text-left hover:bg-muted"
                          >
                            {(() => {
                              const agent = staff.find((x) => x.id === r.assigned_to);
                              if (!agent) return <span className="text-[11.5px] italic text-muted-foreground/70">Unassigned</span>;
                              return (
                                <>
                                  <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-primary/10 text-[9px] font-bold uppercase text-primary">
                                    {initials(agent.display_name ?? "?")}
                                  </span>
                                  <span className="truncate text-[11.5px] font-medium text-foreground">{agent.display_name ?? "Staff"}</span>
                                </>
                              );
                            })()}
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
                          <DropdownMenuItem onClick={() => assignOrders.mutate({ orderIds: [r.id], userId: null })}>
                            Unassign
                          </DropdownMenuItem>
                          {staff.map((sm) => (
                            <DropdownMenuItem key={sm.id} onClick={() => assignOrders.mutate({ orderIds: [r.id], userId: sm.id })}>
                              {sm.display_name ?? "Staff"}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>

                    {/* Tags */}
                    <TableCell className="py-3 w-[90px]">
                      <AutoTagChips autoTags={autoTags} manualTags={r.tags} max={3} compact />
                    </TableCell>

                    {/* Site */}
                    <TableCell className="py-3">
                      <div className="flex flex-col gap-1 items-start">
                        {(() => {
                          const brandName = isAllBrands
                            ? (r.brand_id ? brandNameById.get(r.brand_id) : null)
                            : activeBrand?.name;
                          return brandName ? <BrandChip name={brandName} /> : null;
                        })()}
                        {(() => {
                          const site = resolveSite(r.source_website);
                          if (!site) return <span className="text-xs text-muted-foreground/60">—</span>;
                          return (
                            <span
                              className={cn(
                                "inline-flex items-center gap-1.5 px-2 h-[20px] rounded-full text-[10.5px] font-medium tracking-tight ring-1 ring-inset max-w-[150px]",
                                site.pillClass,
                              )}
                              title={r.source_website ?? site.label}
                            >
                              <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", site.dotClass)} />
                              <span className="truncate">{site.label}</span>
                            </span>
                          );
                        })()}
                      </div>
                    </TableCell>

                    {/* Source */}
                    <TableCell className="py-3">
                      <SourceRowBlock
                        source={r.source}
                        sourcePlatform={r.source_platform}
                        attribution={r.attribution}
                        siteLabel={siteLabel}
                        awaitingConfirm={r.status === "new" && r.confirmation_status === "pending"}
                      />
                    </TableCell>

                    {/* Actions */}
                    <TableCell className="py-3 text-right">
                      <div onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 justify-end">
                        <Button
                          size="icon"
                          variant="ghost"
                          title="Move to Pre-order"
                          className="h-8 w-8 text-indigo-600 hover:bg-indigo-50 dark:hover:bg-indigo-950"
                          onClick={() => { setPreorderIds([r.id]); setPreorderOpen(true); }}
                        >
                          <CalendarClock className="h-4 w-4" />
                        </Button>
                        <Button asChild size="sm" variant="ghost" className="h-8 px-3 text-xs font-semibold opacity-60 group-hover/row:opacity-100 group-hover/row:bg-foreground group-hover/row:text-background transition-all">
                          <Link
                            to="/erp/orders/$orderId"
                            params={{ orderId: r.id }}
                            onClick={() => {
                              try {
                                sessionStorage.setItem(
                                  "order-nav-list",
                                  JSON.stringify(filteredRows.map((f) => f.row.id)),
                                );
                              } catch { /* ignore */ }
                            }}
                          >
                            Open
                          </Link>
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
        {totalRows > 0 && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 border-t px-4 py-3 text-sm">
            <div className="flex items-center gap-3">
              <div className="text-xs text-muted-foreground">
                Showing <span className="font-medium text-foreground">{rows.length}</span>
                {" of "}<span className="font-medium text-foreground">{totalRows}</span>
                {ordersQuery.isFetching && <Loader2 className="ml-2 inline h-3 w-3 animate-spin" />}
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Rows</span>
                <Select
                  value={String(pageSize)}
                  onValueChange={(v) => navigate({
                    search: (prev: WebOrdersSearch) => ({ ...prev, pageSize: Number(v), page: 1 }),
                    replace: true,
                  })}
                >
                  <SelectTrigger className="h-8 w-[84px]"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {PAGE_SIZE_OPTIONS.map((n) => (
                      <SelectItem key={n} value={String(n)}>{n === 0 ? "All" : n}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            {ordersQuery.hasNextPage ? (
              <Button
                variant="outline"
                size="sm"
                disabled={ordersQuery.isFetchingNextPage}
                onClick={() => void ordersQuery.fetchNextPage()}
              >
                {ordersQuery.isFetchingNextPage ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : null}
                Load more ({totalRows - rows.length} left)
              </Button>
            ) : (
              <span className="text-xs text-muted-foreground/70">সবগুলো order লোড হয়েছে ✓</span>
            )}
          </div>
        )}
        {/* Infinite-scroll sentinel */}
        <div ref={loadMoreRef} className="h-1" />
        {ordersQuery.isFetchingNextPage && (
          <div className="flex justify-center py-3">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>
      </>
      )}
      </div>

      <OrderDrawer orderId={openId} onClose={() => setOpenId(null)} mode="web" />

      <WebBulkActionBar
        count={selectedIds.size}
        onClear={() => setSelectedIds(new Set())}
        onStatus={(s) => bulkStatus.mutate(s)}
        onPrintInvoices={() => { if (selectedIds.size > 0) setPrintOpen(true); }}
        onBookCourier={() => { if (selectedIds.size > 0) setPathaoBulkOpen(true); }}
        onAddTag={(tag) => bulkAddTag.mutate(tag)}
        onPreorder={() => { if (selectedIds.size > 0) { setPreorderIds(Array.from(selectedIds)); setPreorderOpen(true); } }}
        agents={staff.map((sm) => ({ id: sm.id, name: sm.display_name ?? "Staff" }))}
        onAssign={(userId) => {
          if (selectedIds.size === 0) return;
          assignOrders.mutate({ orderIds: Array.from(selectedIds), userId });
        }}
        isPending={bulkStatus.isPending || bulkAddTag.isPending}
      />

      <PreorderConvertDialog
        open={preorderOpen}
        onOpenChange={setPreorderOpen}
        orderIds={preorderIds}
        brandId={activeBrand?.id ?? null}
        onDone={() => { setPreorderIds([]); setSelectedIds(new Set()); }}
      />

      <BulkPrintDialog
        open={printOpen}
        onOpenChange={(o) => setPrintOpen(o)}
        mode="invoice"
        orderIds={Array.from(selectedIds)}
      />

      <PathaoBulkUploadDialog
        open={pathaoBulkOpen}
        onOpenChange={(o) => { setPathaoBulkOpen(o); if (!o) setSelectedIds(new Set()); }}
        orders={selectedOrderRows.map((r) => ({ id: r.id, invoice_no: null }))}
      />
    </div>
  );
}