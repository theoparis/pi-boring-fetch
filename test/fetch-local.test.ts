import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { smartFetch } from "../src/fetch/smart.ts";

const HTML = `<!doctype html><html><head><title>Local Page</title></head>
<body><article><h1>Local Heading</h1><p>${"Body text. ".repeat(30)}</p></article></body></html>`;

let httpServer: http.Server;
let httpsServer: https.Server;
let httpPort: number;
let httpsPort: number;

function handler(req: http.IncomingMessage, res: http.ServerResponse) {
  if (req.url === "/redirect") {
    res.writeHead(302, { location: "/page" });
    res.end();
    return;
  }
  if (req.url === "/plain") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("plain hello");
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(HTML);
}

beforeAll(async () => {
  httpServer = http.createServer(handler);
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  httpPort = (httpServer.address() as AddressInfo).port;

  const dir = mkdtempSync(join(tmpdir(), "bf-test-cert-"));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  // Keep for the server; smartFetch uses verify:false in tests.
  void readFileSync;
  void writeFileSync;
  httpsServer = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, handler);
  await new Promise<void>((r) => httpsServer.listen(0, "127.0.0.1", r));
  httpsPort = (httpsServer.address() as AddressInfo).port;
});

afterAll(async () => {
  await Promise.all([
    new Promise<void>((r) => httpServer.close(() => r())),
    new Promise<void>((r) => httpsServer.close(() => r())),
  ]);
});

describe("smartFetch over plain HTTP", () => {
  test("fetches + extracts", async () => {
    const out = await smartFetch(`http://127.0.0.1:${httpPort}/page`, { timeoutMs: 5000 });
    expect(out.status).toBe(200);
    expect(out.content).toContain("Local Heading");
    expect(out.title).toBe("Local Page");
  });

  test("follows redirects", async () => {
    const out = await smartFetch(`http://127.0.0.1:${httpPort}/redirect`, { timeoutMs: 5000 });
    expect(out.url).toContain("/page");
    expect(out.redirectChain.length).toBe(2);
  });
});

describe("smartFetch over BoringSSL HTTPS", () => {
  test("handshake + http fetch with verify:false", async () => {
    const out = await smartFetch(`https://127.0.0.1:${httpsPort}/page`, {
      timeoutMs: 8000,
      verify: false,
    });
    expect(out.status).toBe(200);
    expect(out.content).toContain("Local Heading");
    expect(out.tlsVersion).toStartWith("TLS");
  }, 15000);

  test("rejects self-signed cert when verify:true", async () => {
    await expect(
      smartFetch(`https://127.0.0.1:${httpsPort}/page`, { timeoutMs: 8000, verify: true }),
    ).rejects.toThrow();
  }, 15000);
});
