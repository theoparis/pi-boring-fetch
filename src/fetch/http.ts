// One-shot HTTP fetch over a BoringSSL-secured (or plain) TCP connection.
//
// Redirects, decompression, and extraction live in smart.ts; this module
// only turns (url, headers) into one RawResponse. HTTP/1.1 is hand-written
// over the plaintext duplex (Connection: close + parse-after-collect);
// HTTP/2 uses node:http2 with createConnection returning the same duplex,
// and signals H2FallbackError so the caller can retry with http/1.1-only
// ALPN when the runtime's http2 client rejects the custom stream.

import http2 from "node:http2";
import net from "node:net";
import { createSession, loadEngine } from "../tls/engine.js";
import { PlainDuplex, TlsDuplex, TlsError } from "../tls/transport.js";
import type { Duplex } from "node:stream";

export type HeaderMap = Record<string, string | string[]>;

export interface RawResponse {
  status: number;
  headers: HeaderMap;
  body: Buffer;
  alpn: string;
  tlsVersion: string;
}

export class H2FallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "H2FallbackError";
  }
}

export interface FetchRawOptions {
  headers?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  verify?: boolean;
  proxy?: URL | null;
  alpns?: readonly string[];
  maxBodyBytes?: number;
}

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_MAX_BODY = 64 * 1024 * 1024;

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => void,
  label: string,
): Promise<T> {
  // Promise.withResolvers: a late timeout must not reject an already
  // settled operation.
  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => {
    onTimeout();
    reject(new Error(`${label} timed out after ${ms}ms`));
  }, ms);
  promise.then(
    (v) => {
      clearTimeout(timer);
      resolve(v);
    },
    (err) => {
      clearTimeout(timer);
      reject(err);
    },
  );
  return raced;
}

function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`TCP connect to ${host}:${port} timed out`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** HTTP CONNECT tunnel for HTTPS-over-proxy. Returns leftover bytes after
 *  the CONNECT response headers (normally none). */
function proxyConnect(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<{ socket: net.Socket; leftover: Buffer }> {
  const proxyPort = proxy.port ? Number(proxy.port) : 8080;
  return connectTcp(proxy.hostname, proxyPort, timeoutMs).then(
    (socket) =>
      new Promise<{ socket: net.Socket; leftover: Buffer }>((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error("proxy CONNECT timed out"));
        }, timeoutMs);
        let buf = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          const idx = buf.indexOf("\r\n\r\n");
          if (idx === -1) return;
          clearTimeout(timer);
          socket.off("data", onData);
          socket.pause();
          const head = buf.subarray(0, idx).toString("latin1");
          const status = Number(head.split(" ", 2)[1]);
          if (status !== 200) {
            socket.destroy();
            reject(new Error(`proxy CONNECT failed: ${head.split("\r\n")[0]}`));
            return;
          }
          resolve({ socket, leftover: Buffer.from(buf.subarray(idx + 4)) });
        };
        socket.on("data", onData);
        socket.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        let auth = "";
        if (proxy.username) {
          auth =
            "Proxy-Authorization: Basic " +
            Buffer.from(
              `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
            ).toString("base64") +
            "\r\n";
        }
        socket.write(
          `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}\r\n`,
        );
      }),
  );
}

export function mergeRequestHeaders(
  custom: Record<string, string> | undefined,
  isH2: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": DEFAULT_USER_AGENT,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    "accept-encoding": "gzip, deflate, br",
  };
  if (!isH2) headers["upgrade-insecure-requests"] = "1";
  if (custom) {
    for (const [name, value] of Object.entries(custom)) {
      headers[name.toLowerCase()] = value;
    }
  }
  return headers;
}

async function collectStream(
  stream: Duplex,
  timeoutMs: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const onAbort = () => stream.destroy(new Error("aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      const buf = chunk as Buffer;
      total += buf.length;
      if (total > maxBytes) {
        stream.destroy();
        throw new Error(`response body exceeds ${maxBytes} bytes`);
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (signal?.aborted) throw new Error("aborted", { cause: err });
    // A caller-side timeout destroys the stream; surface it as timeout only
    // if no bytes arrived (mid-body truncation is reported by the parser).
    if (chunks.length === 0) throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  void timeoutMs;
  return Buffer.concat(chunks);
}

export function parseHttpResponse(buf: Buffer): {
  status: number;
  headers: HeaderMap;
  body: Buffer;
} {
  const headEnd = buf.indexOf("\r\n\r\n");
  const sepLen = 4;
  if (headEnd === -1) throw new Error("malformed HTTP response: no header terminator");
  const head = buf.subarray(0, headEnd).toString("latin1");
  const lines = head.split("\r\n");
  const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})/.exec(lines[0] ?? "");
  if (!statusMatch) throw new Error(`malformed HTTP status line: ${lines[0]}`);
  const status = Number(statusMatch[1]);
  const headers: HeaderMap = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "set-cookie") {
      const existing = headers[name];
      if (Array.isArray(existing)) existing.push(value);
      else headers[name] = [value];
    } else if (headers[name] !== undefined) {
      headers[name] = `${headers[name]}, ${value}`;
    } else {
      headers[name] = value;
    }
  }
  let body = buf.subarray(headEnd + sepLen);
  const transferEncoding = String(headers["transfer-encoding"] ?? "").toLowerCase();
  if (transferEncoding.includes("chunked")) {
    body = decodeChunked(body);
  } else if (headers["content-length"] !== undefined) {
    const len = Number(headers["content-length"]);
    if (Number.isFinite(len) && body.length > len) body = body.subarray(0, len);
  }
  return { status, headers, body: Buffer.from(body) };
}

export function decodeChunked(buf: Buffer): Buffer {
  const out: Buffer[] = [];
  let pos = 0;
  for (;;) {
    const lineEnd = buf.indexOf("\r\n", pos);
    if (lineEnd === -1) break;
    const sizeStr = buf.subarray(pos, lineEnd).toString("latin1").split(";")[0]!.trim();
    const size = parseInt(sizeStr, 16);
    if (Number.isNaN(size)) break;
    pos = lineEnd + 2;
    if (size === 0) break;
    out.push(buf.subarray(pos, pos + size));
    pos += size + 2; // data + trailing CRLF
  }
  return Buffer.concat(out);
}

async function http1Request(
  stream: Duplex,
  opts: {
    method: string;
    path: string;
    hostHeader: string;
    headers: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
    maxBodyBytes: number;
  },
): Promise<{ status: number; headers: HeaderMap; body: Buffer }> {
  const headerLines = Object.entries(opts.headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\r\n");
  const request =
    `${opts.method} ${opts.path} HTTP/1.1\r\nhost: ${opts.hostHeader}\r\n` +
    `${headerLines}\r\nconnection: close\r\n\r\n`;
  const rawPromise = (async () => {
    stream.write(request);
    const raw = await collectStream(stream, opts.timeoutMs, opts.maxBodyBytes, opts.signal);
    return parseHttpResponse(raw);
  })();
  return withTimeout(rawPromise, opts.timeoutMs, () => stream.destroy(), "HTTP/1.1 request");
}

async function h2Request(
  stream: Duplex,
  opts: {
    origin: string;
    path: string;
    authority: string;
    headers: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
    maxBodyBytes: number;
  },
): Promise<{ status: number; headers: HeaderMap; body: Buffer }> {
  // node:http2 expects a net.Socket from createConnection. Our Duplex is
  // socket-shaped (the shims in transport.ts cover the methods http2 calls
  // on it); the cast names that structural boundary explicitly.
  const socketLike = stream as unknown as net.Socket;
  const client = http2.connect(opts.origin, {
    createConnection: () => socketLike,
    settings: {
      // Desktop Chrome's HTTP/2 SETTINGS values (order normalized by Node).
      headerTableSize: 65536,
      enablePush: false,
      maxConcurrentStreams: 1000,
      initialWindowSize: 6291456,
      maxHeaderListSize: 262144,
    },
  });
  const onAbort = () => client.destroy(new Error("aborted"));
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const { promise, resolve, reject } = Promise.withResolvers<{
      status: number;
      headers: HeaderMap;
      body: Buffer;
    }>();
    let settled = false;
    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err instanceof H2FallbackError ? err : new H2FallbackError(err.message));
      }
    };
    client.once("error", fail);
    const req = client.request(
      {
        ":method": "GET",
        ":path": opts.path,
        ":scheme": "https",
        ":authority": opts.authority,
        ...opts.headers,
      },
      { endStream: true },
    );
    req.once("error", fail);
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("response", (headers) => {
      const { ":status": statusHeader, ...rest } = headers;
      const mapped: HeaderMap = {};
      for (const [k, v] of Object.entries(rest)) {
        mapped[k] = Array.isArray(v) ? v.join(", ") : String(v);
      }
      // node:http2 surfaces set-cookie as an array-valued field already.
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > opts.maxBodyBytes) {
          fail(new Error(`response body exceeds ${opts.maxBodyBytes} bytes`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (!settled) {
          settled = true;
          resolve({
            status: Number(statusHeader ?? 0),
            headers: mapped,
            body: Buffer.concat(chunks),
          });
        }
      });
    });
    return await withTimeout(
      promise,
      opts.timeoutMs,
      () => {
        fail(new H2FallbackError("HTTP/2 request timed out"));
        client.destroy();
      },
      "HTTP/2 request",
    );
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    client.destroy();
  }
}

export async function fetchRaw(url: URL, opts: FetchRawOptions): Promise<RawResponse> {
  const isHttps = url.protocol === "https:";
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const hostHeader = url.port ? `${url.hostname}:${port}` : url.hostname;
  const path = `${url.pathname}${url.search}` || "/";
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;

  let socket: net.Socket;
  let leftover: Buffer | null = null;
  if (opts.proxy && isHttps) {
    if (opts.proxy.protocol !== "http:") {
      throw new Error(`unsupported proxy protocol: ${opts.proxy.protocol} (only http:// CONNECT)`);
    }
    ({ socket, leftover } = await proxyConnect(opts.proxy, url.hostname, port, opts.timeoutMs));
  } else if (opts.proxy && !isHttps) {
    if (opts.proxy.protocol !== "http:") {
      throw new Error(`unsupported proxy protocol: ${opts.proxy.protocol} (only http:// CONNECT)`);
    }
    socket = await connectTcp(
      opts.proxy.hostname,
      opts.proxy.port ? Number(opts.proxy.port) : 8080,
      opts.timeoutMs,
    );
  } else {
    socket = await connectTcp(url.hostname, port, opts.timeoutMs);
  }

  let stream: Duplex;
  let alpn = "";
  let tlsVersion = "";
  let tlsDuplex: TlsDuplex | null = null;

  const destroyStream = () => {
    try {
      stream?.destroy();
    } catch {
      /* ignore */
    }
    socket.destroy();
  };

  try {
    if (isHttps) {
      const engine = await loadEngine();
      const alpns = opts.alpns ?? ["h2", "http/1.1"];
      const handle = engine.create(url.hostname, alpns.join(","), opts.verify ?? true);
      if (handle < 0) throw new Error(`failed to create TLS session for ${url.hostname}`);
      tlsDuplex = new TlsDuplex(socket, createSession(engine, handle));
      stream = tlsDuplex;
      if (leftover && leftover.length > 0) tlsDuplex.feedCipher(leftover);
      socket.resume();
      await withTimeout(tlsDuplex.ready, opts.timeoutMs, destroyStream, "TLS handshake");
      alpn = tlsDuplex.alpn;
      tlsVersion = tlsDuplex.tlsVersion;
    } else {
      stream = new PlainDuplex(socket);
      socket.resume();
    }
  } catch (err) {
    destroyStream();
    throw err instanceof TlsError
      ? err
      : new Error(
          `TLS handshake with ${url.hostname} failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
  }

  try {
    const useProxyAbsoluteForm = !!opts.proxy && !isHttps;
    const requestPath = useProxyAbsoluteForm ? url.href : path;
    if (tlsDuplex && alpn === "h2") {
      const result = await h2Request(tlsDuplex, {
        origin: `https://${hostHeader}`,
        path,
        authority: hostHeader,
        headers: mergeRequestHeaders(opts.headers, true),
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        maxBodyBytes,
      });
      return { ...result, alpn, tlsVersion };
    }
    const result = await http1Request(stream, {
      method: "GET",
      path: requestPath,
      hostHeader,
      headers: mergeRequestHeaders(opts.headers, false),
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      maxBodyBytes,
    });
    return { ...result, alpn: alpn || "http/1.1", tlsVersion };
  } finally {
    destroyStream();
  }
}
