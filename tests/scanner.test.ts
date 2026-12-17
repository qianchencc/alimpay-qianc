import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { PaymentScanner, type AccountLogPage, type AccountLogProvider } from "../src/server/alipay";
import { setSetting, type AppDatabase } from "../src/server/db";
import { createOrder, getOrderById } from "../src/server/orders";
import { configuredDatabase, orderInput } from "./helpers";

class FakeProvider implements AccountLogProvider {
  calls = 0;
  inputs: Array<{ startTime: string; endTime: string; pageNo: number; pageSize: number }> = [];
  constructor(public details: Array<Record<string, unknown>> = [], private delay = 0) {}
  async query(input: { startTime: string; endTime: string; pageNo: number; pageSize: number }): Promise<AccountLogPage> {
    this.calls += 1;
    this.inputs.push(input);
    if (this.delay) await new Promise((resolve) => setTimeout(resolve, this.delay));
    return { pageNo: input.pageNo, pageSize: input.pageSize, totalSize: this.details.length, traceId: "trace-test", details: this.details };
  }
}

let database: AppDatabase | undefined;
afterEach(() => database?.close());

describe("shared payment scanner", () => {
  it("makes zero upstream calls with no active order", async () => {
    ({ database } = configuredDatabase());
    const provider = new FakeProvider();
    const result = await new PaymentScanner(database, provider).scanNow();
    expect(result.status).toBe("skipped");
    expect(provider.calls).toBe(0);
  });

  it("coalesces many orders into one query and stops after they are paid", async () => {
    ({ database } = configuredDatabase());
    const first = createOrder(database, orderInput(1)).order;
    const second = createOrder(database, { ...orderInput(2), money: "1.01" }).order;
    const provider = new FakeProvider([
      { account_log_id: "A1", trans_dt: new Date().toISOString(), direction: "收入", trans_amount: "1.00", alipay_order_no: "ALI1" },
      { account_log_id: "A2", trans_dt: new Date().toISOString(), direction: "收入", trans_amount: "1.01", alipay_order_no: "ALI2" },
    ]);
    const scanner = new PaymentScanner(database, provider);
    const result = await scanner.scanNow();
    expect(provider.calls).toBe(1);
    expect(result.matched).toBe(2);
    expect(getOrderById(database, first.id)?.status).toBe("paid");
    expect(getOrderById(database, second.id)?.status).toBe("paid");
    expect((await scanner.scanNow()).status).toBe("skipped");
    expect(provider.calls).toBe(1);
  });

  it("keeps receipts after the final match and isolates a malformed row without replaying that page", async () => {
    ({ database } = configuredDatabase());
    const order = createOrder(database, orderInput()).order;
    const detail = { trans_dt: order.created_at, direction: "收入", trans_amount: "1.00" };
    const provider = new FakeProvider([
      { ...detail, account_log_id: "first" },
      { ...detail, account_log_id: "invalid", trans_dt: "invalid" },
      { ...detail, account_log_id: "later", trans_amount: "3.00" },
    ]);
    const scanner = new PaymentScanner(database, provider);
    expect(await scanner.scanNow()).toMatchObject({ status: "partial", records: 3, matched: 1 });
    expect(database.query("SELECT account_log_id, matched_order_id FROM payment_events ORDER BY id").all()).toEqual([
      { account_log_id: "first", matched_order_id: order.id },
      { account_log_id: "later", matched_order_id: null },
    ]);
    expect((await scanner.scanNow()).status).toBe("skipped");
    database.exec("UPDATE scan_gaps SET next_attempt_ms = 0");
    const repaired = new FakeProvider([{ ...detail, account_log_id: "invalid" }]);
    expect(await new PaymentScanner(database, repaired).scanNow()).toMatchObject({ records: 1, matched: 0 });
    expect(database.query("SELECT matched_order_id FROM payment_events WHERE account_log_id = 'invalid'").get()).toEqual({ matched_order_id: null });
  });

  it("coalesces concurrent refresh requests into one in-flight scan", async () => {
    ({ database } = configuredDatabase());
    createOrder(database, orderInput(1));
    const provider = new FakeProvider([], 20);
    const scanner = new PaymentScanner(database, provider);
    await Promise.all([scanner.scanNow("one"), scanner.scanNow("two"), scanner.scanNow("three")]);
    expect(provider.calls).toBe(1);
  });

  it("splits a long account-log range into small queries", async () => {
    ({ database } = configuredDatabase());
    const order = createOrder(database, orderInput(1)).order;
    database.query("UPDATE orders SET created_at = ?, monitor_until = ? WHERE id = ?").run(
      new Date(Date.now() - 8 * 60_000).toISOString(), new Date(Date.now() + 60_000).toISOString(), order.id,
    );
    const provider = new FakeProvider();
    await new PaymentScanner(database, provider).scanNow();

    expect(provider.calls).toBeGreaterThan(1);
    expect(provider.inputs.every((input) => input.pageSize === 1_000)).toBe(true);
    for (const input of provider.inputs) {
      const start = Date.parse(`${input.startTime.replace(" ", "T")}+08:00`);
      const end = Date.parse(`${input.endTime.replace(" ", "T")}+08:00`);
      expect(end - start).toBeLessThanOrEqual(3 * 60_000);
    }
  });

  it("checks newest first and processes both sides of an unreadable window", async () => {
    ({ database } = configuredDatabase());
    const older = createOrder(database, orderInput(1)).order;
    const now = Date.now();
    database.query("UPDATE orders SET created_at = ?, expires_at = ? WHERE id = ?").run(
      new Date(now - 7 * 60_000).toISOString(), new Date(now - 2 * 60_000).toISOString(), older.id,
    );
    const newer = createOrder(database, { ...orderInput(2), money: "2.00" }).order;
    const attempts: string[] = [];
    const provider: AccountLogProvider = {
      async query(input) {
        const minutesAgo = (now - Date.parse(input.endTime.replace(" ", "T") + "+08:00")) / 60_000;
        const window = minutesAgo < 1 ? "newest" : minutesAgo < 4 ? "middle" : "oldest";
        attempts.push(window);
        if (window === "middle") throw new Error("incorrect header check");
        return {
          ...input, totalSize: 1, traceId: window,
          details: [{ account_log_id: window, direction: "收入", trans_amount: window === "newest" ? "2.00" : "1.00",
            trans_dt: window === "newest" ? newer.created_at : new Date(now - 6 * 60_000).toISOString() }],
        };
      },
    };
    const result = await new PaymentScanner(database, provider).scanNow();
    expect(attempts).toEqual(["newest", "middle", "middle", "middle", "oldest"]);
    expect(result).toMatchObject({ status: "partial", pages: 2, matched: 2 });
    expect(getOrderById(database, older.id)?.alipay_account_log_id).toBe("oldest");
    expect(getOrderById(database, newer.id)?.alipay_account_log_id).toBe("newest");
    const run = database.query("SELECT status, error, matched FROM scan_runs ORDER BY id DESC LIMIT 1").get();
    expect(run).toMatchObject({ status: "error", matched: 2, error: expect.stringContaining("incorrect header check") });
  });

  it("retries a transient account-log query failure", async () => {
    ({ database } = configuredDatabase());
    createOrder(database, orderInput(1));
    const provider = new FakeProvider();
    const originalQuery = provider.query.bind(provider);
    provider.query = async (input) => {
      if (provider.calls < 2) {
        provider.calls += 1;
        provider.inputs.push(input);
        throw new Error("incorrect header check");
      }
      return originalQuery(input);
    };

    const result = await new PaymentScanner(database, provider).scanNow();
    expect(result.status).toBe("success");
    expect(provider.calls).toBe(3);
  });

  it("recovers only the failed interval after restart and cutoff without crediting or duplicating receipts", async () => {
    ({ database } = configuredDatabase());
    const order = createOrder(database, orderInput(1)).order;
    const failed = new FakeProvider();
    const originalQuery = failed.query.bind(failed);
    failed.query = async (input) => {
      await originalQuery(input);
      throw new Error("incorrect header check");
    };
    const scanner = new PaymentScanner(database, failed);
    await expect(scanner.scanNow()).rejects.toThrow("incorrect header check");
    try {
      setSystemTime(new Date(Date.parse(order.created_at) + 10_000));
      await expect(scanner.scanNow()).rejects.toThrow("incorrect header check");
      expect(failed.calls).toBe(6);
      setSystemTime(new Date(Date.parse(order.monitor_until) + 60_000));
      const detail = { account_log_id: "recovered", direction: "收入", trans_amount: "1.00", trans_dt: order.created_at };
      const provider = new FakeProvider([detail, detail]);
      const restarted = new PaymentScanner(database, provider);
      expect(await restarted.scanNow()).toMatchObject({ status: "success", activeOrders: 0, matched: 0 });
      expect((await restarted.scanNow()).status).toBe("skipped");
      expect(provider.inputs).toEqual([failed.inputs.at(-1)!]);
      expect(getOrderById(database, order.id)?.status).toBe("expired");
      expect(database.query("SELECT account_log_id, matched_order_id FROM payment_events").all()).toEqual([
        { account_log_id: "recovered", matched_order_id: null },
      ]);
      expect(database.query("SELECT order_id FROM notification_jobs").all()).toEqual([]);
    } finally {
      setSystemTime();
    }
  });

  it("applies polling interval changes without restarting the scanner", async () => {
    ({ database } = configuredDatabase());
    const order = createOrder(database, orderInput(1)).order;
    const provider = new FakeProvider();
    const scanner = new PaymentScanner(database, provider);
    await scanner.scanNow();
    (scanner as unknown as { lastCompletedAt: number }).lastCompletedAt = Date.now() - 2_000;

    setSetting(database, "payment_poll_interval_seconds", 3);
    await scanner.ensureFresh(order);
    expect(provider.calls).toBe(1);

    setSetting(database, "payment_poll_interval_seconds", 1);
    await scanner.ensureFresh(order);
    expect(provider.calls).toBe(2);
  });

  it("does not query after the 10-minute monitor deadline", async () => {
    ({ database } = configuredDatabase());
    const order = createOrder(database, orderInput(1)).order;
    database.query("UPDATE orders SET expires_at = ?, monitor_until = ?, status = 'expired' WHERE id = ?").run(
      new Date(Date.now() - 6 * 60_000).toISOString(), new Date(Date.now() - 1).toISOString(), order.id,
    );
    const provider = new FakeProvider();
    expect((await new PaymentScanner(database, provider).scanNow()).status).toBe("skipped");
    expect(provider.calls).toBe(0);
  });
});
