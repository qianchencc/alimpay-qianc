import { SQL } from "bun";
import type { OrderRecord } from "../shared/contracts";

export type LedgerState = "pending" | "cancelled" | "expired" | "credited" | "hold" | "unavailable";
export type Ledger = (order: Pick<OrderRecord, "out_trade_no" | "requested_amount_cents">) => Promise<LedgerState>;

// The view exposes no customer data and excludes orders before cutover.
export function paymentLedger(url: string): Ledger {
  const sql = new SQL(url, { max: 2, connectionTimeout: 3, connection: { statement_timeout: "3000" } });
  return async (order) => {
    try {
      const rows = await sql`SELECT CASE WHEN state = 'pending' AND expires_at <= now() THEN 'expired' ELSE state END AS state,
        requested_cents FROM public.alimpay_ledger
        WHERE out_trade_no = ${order.out_trade_no} LIMIT 2`;
      if (rows.length !== 1 || Number(rows[0].requested_cents) !== order.requested_amount_cents) return "hold";
      switch (rows[0].state) {
        case "fulfilled": return "credited";
        case "pending": case "cancelled": case "expired": case "credited": return rows[0].state;
        default: return "hold";
      }
    } catch {
      console.error(JSON.stringify({ event: "payment_ledger_unavailable" }));
      return "unavailable";
    }
  };
}
