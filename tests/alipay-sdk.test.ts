import { createPrivateKey, createPublicKey, createSign } from "node:crypto";
import { describe, expect, it } from "bun:test";
import { AlipaySdk } from "alipay-sdk";
import { OfficialAlipayProvider, prepareAlipaySdkPem } from "../src/server/alipay";
import { setSetting } from "../src/server/db";
import { generateRsaKeyPair } from "../src/server/security";
import { configuredDatabase } from "./helpers";

describe("Alipay SDK key compatibility", () => {
  it("removes trailing PEM whitespace before the SDK formats generated keys", () => {
    const pair = generateRsaKeyPair();
    expect(pair.privateKey.endsWith("\n")).toBe(true);

    const sdk = new AlipaySdk({
      appId: "2026000000000000",
      privateKey: prepareAlipaySdkPem(pair.privateKey),
      alipayPublicKey: prepareAlipaySdkPem(pair.publicKey),
      keyType: "PKCS8",
      signType: "RSA2",
    });

    expect(() => createPrivateKey(sdk.config.privateKey)).not.toThrow();
    expect(() => createPublicKey(sdk.config.alipayPublicKey!)).not.toThrow();
    expect(() => createSign("RSA-SHA256").update("probe").sign(sdk.config.privateKey)).not.toThrow();
  });

  it("requests identity encoding and rejects tampered account logs", async () => {
    const { database, alipay } = configuredDatabase();
    const body = JSON.stringify({ detail_list: [{ account_log_id: "signed" }] });
    const signature = createSign("RSA-SHA256").update(`123\nnonce\n${body}\n`).sign(alipay.privateKey, "base64");
    let tamper = false;
    const encodings: Array<string | null> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(request) {
        encodings.push(request.headers.get("accept-encoding"));
        return new Response(tamper ? "{}" : body, { headers: {
          "alipay-timestamp": "123", "alipay-nonce": "nonce", "alipay-signature": signature,
        } });
      },
    });
    try {
      setSetting(database, "alipay_endpoint", server.url.origin);
      const provider = new OfficialAlipayProvider(database);
      const input = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 00:01:00", pageNo: 1, pageSize: 1000 };
      expect((await provider.query(input)).details).toEqual([{ account_log_id: "signed" }]);
      expect(encodings).toEqual(["identity"]);
      tamper = true;
      await expect(provider.query(input)).rejects.toMatchObject({ code: "response-signature-verify-error" });
    } finally {
      await server.stop(true);
      database.close();
    }
  });
});
