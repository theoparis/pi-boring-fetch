import { describe, expect, test } from "bun:test";
import { smartFetch } from "../src/fetch/smart.ts";

// Live-network tests: run with BF_LIVE=1.
const live = process.env.BF_LIVE === "1";

describe.skipIf(!live)("live sites", () => {
  test("example.com over verified TLS", async () => {
    const out = await smartFetch("https://example.com/", { timeoutMs: 15000 });
    expect(out.status).toBe(200);
    expect(out.content.length).toBeGreaterThan(50);
    expect(out.tlsVersion).toStartWith("TLS");
  }, 30000);

  test("cloudflare.com (h2-preferring site)", async () => {
    const out = await smartFetch("https://www.cloudflare.com/", {
      timeoutMs: 20000,
      maxChars: 4000,
    });
    expect(out.status).toBe(200);
    expect(out.alpn === "h2" || out.alpn === "http/1.1").toBe(true);
  }, 40000);
});
