import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { renderHtml } from "../src/fetch/render.ts";
import { smartFetch } from "../src/fetch/smart.ts";

// In-process renderer fixtures: a shell page whose DOM is built by scripts,
// plus the external script and JSON endpoint those scripts use.

let pageServer: http.Server;
let pagePort: number;

const BODY = "Rendered body text. ".repeat(30);

const SHELL_INLINE = `<!doctype html><html><head><title>Shell</title></head>
<body><div id="app"></div>
<script>
  var app = document.getElementById("app");
  var h = document.createElement("h1");
  h.textContent = "Inline Heading";
  app.appendChild(h);
  app.insertAdjacentHTML("beforeend", "<p>${BODY}</p>");
</script></body></html>`;

const SHELL_EXTERNAL = `<!doctype html><html><head><title>Shell</title></head>
<body><div id="app"></div><script src="/app.js"></script></body></html>`;

const SHELL_DELAYED = `<!doctype html><html><head><title>Shell</title></head>
<body><div id="app"></div>
<script>
  setTimeout(function () {
    document.getElementById("app").innerHTML = "<h1>Delayed Heading</h1><p>${BODY}</p>";
  }, 50);
</script></body></html>`;

const SHELL_FETCH = `<!doctype html><html><head><title>Shell</title></head>
<body><div id="app"></div>
<script>
  fetch("/api")
    .then(function (r) { return r.json(); })
    .then(function (data) {
      document.getElementById("app").innerHTML =
        "<h1>" + data.message + "</h1><p>${BODY}</p>";
    });
</script></body></html>`;

const APP_JS = `
  var app = document.getElementById("app");
  app.innerHTML = "<h1>External Heading</h1><p>${BODY}</p>";
`;

beforeAll(async () => {
  pageServer = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/app.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(APP_JS);
      return;
    }
    if (path === "/api") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ message: "Fetched API Heading" }));
      return;
    }
    const pages: Record<string, string> = {
      "/shell": SHELL_INLINE,
      "/external": SHELL_EXTERNAL,
      "/delayed": SHELL_DELAYED,
      "/fetchpage": SHELL_FETCH,
    };
    const html = pages[path];
    if (html) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((r) => pageServer.listen(0, "127.0.0.1", r));
  pagePort = (pageServer.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => pageServer.close(() => r()));
});

describe("in-process JS renderer", () => {
  test("executes inline scripts", async () => {
    const page = await renderHtml(`http://127.0.0.1:${pagePort}/shell`, { timeoutMs: 8000 });
    expect(page.html).toContain("Inline Heading");
  }, 15000);

  test("loads and executes external scripts", async () => {
    const page = await renderHtml(`http://127.0.0.1:${pagePort}/external`, { timeoutMs: 8000 });
    expect(page.html).toContain("External Heading");
  }, 15000);

  test("waits for delayed rendering", async () => {
    const page = await renderHtml(`http://127.0.0.1:${pagePort}/delayed`, { timeoutMs: 8000 });
    expect(page.html).toContain("Delayed Heading");
  }, 15000);

  test("supports fetch() in page scripts", async () => {
    const page = await renderHtml(`http://127.0.0.1:${pagePort}/fetchpage`, { timeoutMs: 8000 });
    expect(page.html).toContain("Fetched API Heading");
  }, 15000);
});

describe("smartFetch JS rendering", () => {
  test("auto-renders a thin shell", async () => {
    const out = await smartFetch(`http://127.0.0.1:${pagePort}/shell`, { timeoutMs: 8000 });
    expect(out.status).toBe(200);
    expect(out.rendered).toBe(true);
    expect(out.content).toContain("Inline Heading");
  }, 15000);

  test("js:false keeps the static DOM", async () => {
    const out = await smartFetch(`http://127.0.0.1:${pagePort}/shell`, {
      timeoutMs: 8000,
      js: false,
    });
    expect(out.rendered).toBeUndefined();
    expect(out.content).not.toContain("Inline Heading");
  }, 15000);
});
