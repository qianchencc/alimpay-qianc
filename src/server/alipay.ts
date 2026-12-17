import { channel } from "node:diagnostics_channel";
import { AlipaySdk } from "alipay-sdk";
import type { OrderRecord } from "../shared/contracts";
import { getPaymentPollIntervalSeconds, getSecret } from "./config";
import { audit, getSetting, type AppDatabase } from "./db";
import { AppError } from "./errors";
import { getActiveOrders, recordAndMatchPayment, type AccountLogEvent } from "./orders";
import { parseMoneyToCents } from "./security";

export interface AccountLogPage {
  pageNo: number;
  pageSize: number;
  totalSize: number;
  traceId: string;
  details: Array<Record<string, unknown>>;
}

export interface AccountLogProvider {
  query(input: { startTime: string; endTime: string; pageNo: number; pageSize: number }): Promise<AccountLogPage>;
}

const ACCOUNT_LOG_WINDOW_MS = 3 * 60_000;
const ACCOUNT_LOG_PAGE_SIZE = 1_000;
const ACCOUNT_LOG_RETRY_DELAYS_MS = [0, 250, 750] as const;
const GAP_RETRY_MS = 60_000;
const GAP_RETENTION_MS = 24 * 60 * 60_000;

interface ScanGap {
  start_ms: number;
  end_ms: number;
  attempts: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function prepareAlipaySdkPem(value: string) {
  return value.trim();
}

export class OfficialAlipayProvider implements AccountLogProvider {
  constructor(private readonly database: AppDatabase) {}

  async query(input: { startTime: string; endTime: string; pageNo: number; pageSize: number }): Promise<AccountLogPage> {
    const appId = getSetting(this.database, "alipay_app_id", "");
    const privateKey = getSecret(this.database, "alipay_private_key");
    const alipayPublicKey = getSetting(this.database, "alipay_public_key", "");
    if (!appId || !privateKey || !alipayPublicKey) {
      throw new AppError(503, "ALIPAY_NOT_CONFIGURED", "支付宝应用 ID、应用私钥或支付宝公钥尚未配置");
    }

    const sdk = new AlipaySdk({
      appId,
      privateKey: prepareAlipaySdkPem(privateKey),
      alipayPublicKey: prepareAlipaySdkPem(alipayPublicKey),
      signType: "RSA2",
      keyType: "PKCS8",
      endpoint: getSetting(this.database, "alipay_endpoint", "https://openapi.alipay.com"),
      timeout: 8_000,
      camelcase: false,
    });
    // SDK 4.14 curl exposes no headers. Set only this request's encoding before
    // urllib dispatches: Bun can decode gzip before urllib tries to decode it again.
    const requestId = crypto.randomUUID().replaceAll("-", "");
    const requests = channel("urllib:request");
    const requestIdentity = (message: unknown) => {
      const { request } = message as { request: { args: { headers: Record<string, string> } } };
      const headers = request.args.headers;
      if (headers["alipay-request-id"] === requestId) headers["accept-encoding"] = "identity";
    };
    requests.subscribe(requestIdentity);
    let result;
    try {
      result = await sdk.curl<Record<string, unknown>>(
        "GET",
        "/v3/alipay/data/bill/accountlog/query",
        {
          requestId,
          query: {
            start_time: input.startTime,
            end_time: input.endTime,
            page_no: input.pageNo,
            page_size: input.pageSize,
          },
        },
      );
    } finally {
      requests.unsubscribe(requestIdentity);
    }
    const data = asRecord(result.data);
    return {
      pageNo: Number(data.page_no ?? data.pageNo ?? input.pageNo),
      pageSize: Number(data.page_size ?? data.pageSize ?? input.pageSize),
      totalSize: Number(data.total_size ?? data.totalSize ?? 0),
      details: Array.isArray(data.detail_list) ? data.detail_list.map(asRecord) :
        Array.isArray(data.detailList) ? data.detailList.map(asRecord) : [],
      traceId: result.traceId,
    };
  }
}

export function parseAlipayTime(value: unknown) {
  const raw = String(value ?? "").trim();
  if (!raw) return new Date(0).toISOString();
  if (/Z$|[+-]\d\d:\d\d$/.test(raw)) return new Date(raw).toISOString();
  return new Date(`${raw.replace(" ", "T")}+08:00`).toISOString();
}

function formatShanghai(value: Date) {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
}

function normalizeEvent(detail: Record<string, unknown>): AccountLogEvent | null {
  const accountLogId = String(detail.account_log_id ?? detail.accountLogId ?? "").trim();
  const transDt = detail.trans_dt ?? detail.transDt;
  if (!accountLogId || !transDt) return null;
  let amountCents: number;
  let occurredAt: string;
  try {
    occurredAt = parseAlipayTime(transDt);
    amountCents = parseMoneyToCents(String(detail.trans_amount ?? detail.transAmount ?? "0").replace(/^-/, ""));
  } catch {
    return null;
  }
  return {
    accountLogId,
    occurredAt,
    direction: String(detail.direction ?? ""),
    amountCents,
    alipayOrderNo: String(detail.alipay_order_no ?? detail.alipayOrderNo ?? ""),
    transMemo: String(detail.trans_memo ?? detail.transMemo ?? ""),
    otherAccount: String(detail.other_account ?? detail.otherAccount ?? ""),
    raw: detail,
  };
}

export interface ScanResult {
  status: "success" | "partial" | "skipped";
  activeOrders: number;
  pages: number;
  records: number;
  matched: number;
  traceId: string;
}

export class PaymentScanner {
  private inFlight: Promise<ScanResult> | null = null;
  private lastCompletedAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly database: AppDatabase,
    private readonly provider: AccountLogProvider = new OfficialAlipayProvider(database),
  ) {}

  get lastScanAt() {
    return this.lastCompletedAt;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const pollIntervalMs = getPaymentPollIntervalSeconds(this.database) * 1_000;
      const now = Date.now();
      if (this.inFlight || now - this.lastCompletedAt < pollIntervalMs) return;
      if (getActiveOrders(this.database).length || this.dueGap(now, now)) {
        void this.scanNow("scheduler").catch((error) => {
          console.error(JSON.stringify({ level: "error", event: "scan_failed", message: error instanceof Error ? error.message : String(error) }));
        });
      }
    }, 1_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async ensureFresh(order: OrderRecord) {
    if (!["pending", "expired"].includes(order.status) || Date.parse(order.monitor_until) <= Date.now()) return;
    if (Date.now() - this.lastCompletedAt < getPaymentPollIntervalSeconds(this.database) * 1_000) return;
    await Promise.race([
      this.scanNow("order_query"),
      new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ]);
  }

  scanNow(reason = "manual") {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.performScan(reason).finally(() => {
      this.lastCompletedAt = Date.now();
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async queryAccountLog(input: { startTime: string; endTime: string; pageNo: number; pageSize: number }) {
    let lastError: unknown;
    for (const delayMs of ACCOUNT_LOG_RETRY_DELAYS_MS) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        return await this.provider.query(input);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  private dueGap(now: number, before: number) {
    return this.database.query(`
      SELECT start_ms, end_ms, attempts FROM scan_gaps
      WHERE next_attempt_ms <= ? AND start_ms < ? ORDER BY next_attempt_ms LIMIT 1
    `).get(now, before) as ScanGap | null;
  }

  // Newest first: by the time we replace an overlapping gap, its newer tail
  // has already been scanned or queued. Keep a row only for uncovered time.
  private saveWindow(start: number, end: number, failed: boolean) {
    if (failed) {
      this.database.query("INSERT OR REPLACE INTO scan_gaps(start_ms, end_ms, next_attempt_ms) VALUES (?, ?, ?)")
        .run(start, end, Date.now() + GAP_RETRY_MS);
    }
    this.database.query("DELETE FROM scan_gaps WHERE start_ms >= ? AND start_ms < ?").run(failed ? start + 1 : start, end);
    this.database.query("UPDATE scan_gaps SET end_ms = ? WHERE start_ms < ? AND end_ms > ?").run(start, start, start);
  }

  private async performScan(reason: string): Promise<ScanResult> {
    const scanEnd = Date.now();
    const startedAt = new Date(scanEnd).toISOString();
    let candidates = getActiveOrders(this.database, startedAt);
    const scanStart = candidates.length ? Date.parse(candidates[0]!.created_at) - 60_000 : scanEnd;
    const expired = this.database.query("DELETE FROM scan_gaps WHERE end_ms <= ?").run(scanEnd - GAP_RETENTION_MS).changes;
    if (expired) audit(this.database, "payment.scan.gaps_expired", { details: { expired } });
    const gap = this.dueGap(scanEnd, scanStart);
    const run = this.database.query(`
      INSERT INTO scan_runs(started_at, status, active_orders) VALUES (?, 'running', ?) RETURNING id
    `).get(startedAt, candidates.length) as { id: number };

    if (candidates.length === 0 && !gap) {
      const finishedAt = new Date().toISOString();
      this.database.query("UPDATE scan_runs SET status = 'skipped', finished_at = ? WHERE id = ?").run(finishedAt, run.id);
      return { status: "skipped", activeOrders: 0, pages: 0, records: 0, matched: 0, traceId: "" };
    }

    let pages = 0;
    let records = 0;
    let matched = 0;
    let traceId = "";
    const failures: string[] = [];
    try {
      const scanWindow = async (windowStart: number, windowEnd: number, recovery: boolean) => {
        const startTime = formatShanghai(new Date(windowStart));
        const endTime = formatShanghai(new Date(windowEnd));
        let pageNo = 1;
        let totalSize = Number.POSITIVE_INFINITY;
        let complete = true;

        while ((pageNo - 1) * ACCOUNT_LOG_PAGE_SIZE < totalSize) {
          let page: AccountLogPage;
          try {
            page = await this.queryAccountLog({ startTime, endTime, pageNo, pageSize: ACCOUNT_LOG_PAGE_SIZE });
          } catch (error) {
            const message = error instanceof Error && error.message.includes("incorrect header check")
              ? "incorrect header check" : "account log query failed";
            failures.push(`${startTime} - ${endTime} #${pageNo}: ${message}`);
            return false;
          }
          pages += 1;
          totalSize = page.totalSize || page.details.length;
          traceId ||= page.traceId;
          records += page.details.length;

          const events: AccountLogEvent[] = [];
          for (const detail of page.details) {
            const event = normalizeEvent(detail);
            if (event) events.push(event);
          }
          const invalid = page.details.length - events.length;
          if (invalid) {
            complete = false;
            failures.push(`${startTime} - ${endTime} #${pageNo}: ${invalid} invalid records`);
          }
          events.sort((a, b) => a.occurredAt < b.occurredAt ? -1 : a.occurredAt > b.occurredAt ? 1 : 0);
          if (!recovery && events.length) candidates = getActiveOrders(this.database);
          const eligible = recovery ? [] : candidates;
          for (const event of events) {
            const result = recordAndMatchPayment(this.database, event, eligible);
            if (!result.matched) continue;
            matched += 1;
            const index = eligible.findIndex((order) => order.id === result.orderId);
            eligible.splice(index, 1);
          }
          if (page.details.length < ACCOUNT_LOG_PAGE_SIZE) break;
          pageNo += 1;
        }
        return complete;
      };

      for (let end = scanEnd; end > scanStart; end -= ACCOUNT_LOG_WINDOW_MS) {
        const start = Math.max(scanStart, end - ACCOUNT_LOG_WINDOW_MS);
        const complete = await scanWindow(start, end, false);
        this.saveWindow(start, end, !complete);
      }
      // Only one historical window per round, after live traffic. Never give
      // receipts outside active coverage to a new order with the same amount.
      if (gap) {
        const complete = await scanWindow(gap.start_ms, Math.min(gap.end_ms, scanStart), true);
        if (complete) {
          this.database.query("DELETE FROM scan_gaps WHERE start_ms = ?").run(gap.start_ms);
        } else {
          const delay = GAP_RETRY_MS * Math.min(60, 2 ** (gap.attempts + 1));
          this.database.query("UPDATE scan_gaps SET attempts = attempts + 1, next_attempt_ms = ? WHERE start_ms = ?")
            .run(Date.now() + delay, gap.start_ms);
        }
      }

      const error = failures.join("; ").slice(0, 2_000);
      if (error && !pages) throw new Error(error);
      const status = error ? "partial" : "success";
      if (error) console.warn(JSON.stringify({ event: "payment_scan_partial", pages, matched, error }));
      this.database.query(`
        UPDATE scan_runs SET status = ?, finished_at = ?, pages = ?, records = ?, matched = ?, error = ?, trace_id = ? WHERE id = ?
      `).run(error ? "error" : "success", new Date().toISOString(), pages, records, matched, error || null, traceId || null, run.id);
      audit(this.database, "payment.scan", { details: { reason, status, pages, records, matched, traceId, error } });
      return { status, activeOrders: candidates.length, pages, records, matched, traceId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.database.query(`
        UPDATE scan_runs SET status = 'error', finished_at = ?, pages = ?, records = ?, matched = ?, error = ?, trace_id = ? WHERE id = ?
      `).run(new Date().toISOString(), pages, records, matched, message.slice(0, 2_000), traceId || null, run.id);
      throw error;
    }
  }
}
