import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { rpc } from "@/lib/rpc";
import { useT } from "@/lib/i18n";
import { money } from "@/lib/imei";

export type RetailerCreditScore = {
  retailer_id: string;
  name: string;
  score: number;
  grade: string;
  due: number;
  overdue_days: number;
  total_purchases: number;
  total_paid: number;
  payment_ratio: number | null;
  reason: string | null;
};

/**
 * Rule-based retailer credit scores (migration 0031). Pre-0031 the RPC does
 * not exist: report `unavailable` instead of erroring so the retailers page
 * keeps working and simply shows no badges.
 */
export function useRetailerCreditScores() {
  return useQuery({
    queryKey: ["retailer-credit-scores"],
    staleTime: 60_000,
    queryFn: async (): Promise<{ scores: Map<string, RetailerCreditScore>; unavailable: boolean }> => {
      const { data, error } = await rpc<RetailerCreditScore[]>("retailer_credit_scores");
      if (error) return { scores: new Map(), unavailable: true };
      const scores = new Map<string, RetailerCreditScore>();
      for (const row of data ?? []) {
        scores.set(row.retailer_id, {
          ...row,
          score: Number(row.score),
          due: Number(row.due),
          overdue_days: Number(row.overdue_days),
          total_purchases: Number(row.total_purchases),
          total_paid: Number(row.total_paid),
          payment_ratio: row.payment_ratio == null ? null : Number(row.payment_ratio),
        });
      }
      return { scores, unavailable: false };
    },
  });
}

function gradeClasses(grade: string): string {
  const g = grade.trim().toUpperCase();
  if (g === "A" || g === "B") return "bg-success/15 text-success";
  if (g === "C") return "bg-warning/25 text-foreground";
  if (g === "D" || g === "E" || g === "F") return "bg-destructive/15 text-destructive";
  return "bg-muted text-muted-foreground";
}

/** Compact badge for list rows (non-interactive, safe inside a button). */
export function CreditScoreBadge({ score }: { score: RetailerCreditScore }) {
  const { t } = useT();
  return (
    <span
      title={`${t("creditScore")}: ${Math.round(score.score)} (${score.grade})${score.reason ? ` — ${score.reason}` : ""}`}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold ${gradeClasses(score.grade)}`}
    >
      {score.grade} · {Math.round(score.score)}
    </span>
  );
}

/** Expandable detail for the opened retailer card: reason + score inputs. */
export function CreditScoreDetail({ score }: { score: RetailerCreditScore }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const ratio = score.payment_ratio == null ? null : score.payment_ratio <= 1 ? score.payment_ratio * 100 : score.payment_ratio;
  return (
    <div className="rounded-lg border border-dashed p-3 text-sm">
      <button type="button" className="flex w-full flex-wrap items-center gap-2 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="font-semibold">{t("creditScore")}</span>
        <CreditScoreBadge score={score} />
        <span className="text-xs text-muted-foreground">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-1 text-muted-foreground">
          {score.reason && <p className="text-foreground">{score.reason}</p>}
          <p>{t("totalPurchases")}: {money(score.total_purchases)} · {t("totalPaid")}: {money(score.total_paid)}{ratio != null && <> · {t("paymentRatio")}: {Math.round(ratio)}%</>}</p>
          <p>{t("due")}: {money(score.due)} · {t("overdueDays")}: {score.overdue_days} {t("days")}</p>
        </div>
      )}
    </div>
  );
}
