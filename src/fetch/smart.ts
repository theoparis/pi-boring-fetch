// Orchestration: redirects, decompression, meta-refresh/alternate
// fallbacks, format conversion, truncation, binary downloads.
// Mirrors the pi-smart-fetch tool surface (web_fetch / batch_web_fetch).

import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fetchRaw, H2FallbackError, type HeaderMap } from "./http.js";
import { parseAnubisChallenge, solveAnubis } from "./anubis.js";
import { renderDocument } from "./render.js";
import { extractHtml, findAlternateLinks, findMetaRefresh, type ExtractedPage } from "./extract.js";

export type FetchFormat = "markdown" | "html" | "text" | "json" | "raw";

export interface SmartFetchOptions {
  format?: FetchFormat;
  maxChars?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  removeImages?: boolean;
  proxy?: string | URL | null;
  verify?: boolean;
  signal?: AbortSignal;
  tempDir?: string;
  maxRedirects?: number;
  /** true: always execute page JS; false: never; unset: only thin pages. */
  js?: boolean;
}

export interface SmartFetchResult {
  url: string;
  status: number;
  format: FetchFormat;
  content: string;
  contentType: string;
  truncated: boolean;
  originalChars: number;
  alpn: string;
  tlsVersion: string;
  downloadedFile?: string;
  downloadBytes?: number;
  title?: string;
  author?: string;
  description?: string;
  site?: string;
  language?: string;
  published?: string;
  wordCount?: number;
  alternateUsed?: string;
  rendered?: boolean;
  redirectChain: string[];
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_CHARS = 50_000;
const DEFAULT_TIMEOUT_MS = 15_000;

function headerValue(headers: HeaderMap, name: string): string {
  const v = headers[name];
  return Array.isArray(v) ? v.join(", ") : (v ?? "");
}

function isTextLike(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  if (!ct) return true;
  return (
    ct.startsWith("text/") ||
    ct.includes("json") ||
    ct.includes("xml") ||
    ct.includes("javascript") ||
    ct.includes("ecmascript") ||
    ct.includes("x-www-form-urlencoded") ||
    ct.includes("markdown") ||
    ct.includes("svg")
  );
}

export function decompressBody(body: Buffer, contentEncoding: string): Buffer {
  const enc = contentEncoding.toLowerCase().trim();
  if (!enc || enc === "identity") return body;
  try {
    if (enc === "gzip" || enc === "x-gzip") return gunzipSync(body);
    if (enc === "br") return brotliDecompressSync(body);
    if (enc === "deflate") return inflateSync(body);
  } catch {
    return body; // servers lie about encodings; raw bytes beat an exception
  }
  return body;
}

function resolveProxy(proxy: SmartFetchOptions["proxy"]): URL | null {
  const raw = proxy ?? process.env.HTTPS_PROXY ?? process.env.https_proxy ?? null;
  if (!raw) return null;
  if (raw instanceof URL) return raw;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function markdownToText(md: string): string {
  return md
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_]{2}([^*_]+)[*_]{2}/g, "$1")
    .replace(/[*_]([^*_]+)[*_]/g, "$1")
    .replace(/^>\s?/gm, "")
    .replace(/\|/g, " ");
}

interface Fetched {
  finalUrl: URL;
  status: number;
  headers: HeaderMap;
  body: Buffer; // decompressed
  alpn: string;
  tlsVersion: string;
  redirectChain: string[];
}

async function fetchWithRedirects(startUrl: URL, opts: SmartFetchOptions): Promise<Fetched> {
  const maxRedirects = opts.maxRedirects ?? 5;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const proxy = resolveProxy(opts.proxy);
  let current = startUrl;
  const chain: string[] = [current.href];
  let useHttp1Only = false;

  for (let hop = 0; ; hop++) {
    let raw;
    try {
      raw = await fetchRaw(current, {
        headers: opts.headers,
        timeoutMs,
        signal: opts.signal,
        verify: opts.verify ?? true,
        proxy,
        alpns: useHttp1Only ? ["http/1.1"] : undefined,
      });
    } catch (err) {
      if (err instanceof H2FallbackError && !useHttp1Only) {
        useHttp1Only = true;
        hop--;
        continue;
      }
      throw err;
    }
    const location = headerValue(raw.headers, "location");
    if (REDIRECT_STATUSES.has(raw.status) && location) {
      if (hop >= maxRedirects) {
        throw new Error(`too many redirects (>${maxRedirects}) at ${current.href}`);
      }
      const next = new URL(location, current);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error(`refusing redirect to non-http(s) URL: ${next.href}`);
      }
      if (chain.includes(next.href)) {
        throw new Error(`redirect loop detected at ${next.href}`);
      }
      chain.push(next.href);
      current = next;
      continue;
    }
    return {
      finalUrl: current,
      status: raw.status,
      headers: raw.headers,
      body: decompressBody(raw.body, headerValue(raw.headers, "content-encoding")),
      alpn: raw.alpn,
      tlsVersion: raw.tlsVersion,
      redirectChain: chain,
    };
  }
}

const ALTERNATE_TYPES: Record<Exclude<FetchFormat, "raw">, string[]> = {
  markdown: ["text/markdown", "text/x-markdown", "text/plain"],
  text: ["text/plain", "text/markdown"],
  html: ["text/html"],
  json: ["application/json", "application/ld+json"],
};

export async function smartFetch(
  inputUrl: string,
  opts: SmartFetchOptions = {},
): Promise<SmartFetchResult> {
  let url: URL;
  try {
    url = new URL(inputUrl);
  } catch {
    throw new Error(`invalid URL: ${inputUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsupported URL protocol: ${url.protocol} (only http/https)`);
  }
  const format: FetchFormat = opts.format ?? "markdown";
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;

  let fetched = await fetchWithRedirects(url, opts);
  const contentType = headerValue(fetched.headers, "content-type");
  const htmlText = fetched.body.toString("utf8");
  const isHtml = /html/i.test(contentType) || /^\s*(<!doctype|<html)/i.test(htmlText);

  // Anubis proof-of-work interstitial (e.g. lore.kernel.org): solve the
  // challenge natively and re-fetch with the access cookie.
  if (isHtml && htmlText.includes(".within.website/")) {
    const challenge = parseAnubisChallenge(htmlText, fetched.headers);
    if (challenge) {
      try {
        const solution = await solveAnubis(challenge, url.href, {
          timeoutMs: opts.timeoutMs,
          headers: opts.headers,
          proxy: resolveProxy(opts.proxy),
        });
        fetched = await fetchWithRedirects(url, {
          ...opts,
          headers: { ...opts.headers, cookie: solution.cookieHeader },
        });
        // Fall through with the now-unlocked content.
      } catch {
        /* solver failure: return the challenge page as before */
      }
    }
  }
  let extracted: ExtractedPage | null = null;
  let alternateUsed: string | undefined;

  let rendered = false;
  // Meta-refresh on HTML shells (only when extraction would be thin).
  if (isHtml && format !== "raw" && format !== "json") {
    const metaUrl = findMetaRefresh(htmlText, fetched.finalUrl);
    if (metaUrl && metaUrl !== fetched.finalUrl.href) {
      const thin = htmlText.length < 4000;
      if (thin) {
        fetched = await fetchWithRedirects(new URL(metaUrl), opts);
      }
    }
  }

  // Binary / attachment download.
  const disposition = headerValue(fetched.headers, "content-disposition");
  const isAttachment = /attachment/i.test(disposition);
  if (!isTextLike(contentType) || isAttachment) {
    const dir = opts.tempDir ?? join(tmpdir(), "pi-boring-fetch");
    await mkdir(dir, { recursive: true });
    let name = "";
    const filenameMatch = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(disposition);
    if (filenameMatch) name = decodeURIComponent(filenameMatch[1]!.replace(/"$/g, ""));
    if (!name) {
      const pathName = basename(fetched.finalUrl.pathname);
      name = pathName && pathName !== "/" ? pathName : "download";
    }
    const safe = name.replace(/[^\w.\-]+/g, "_").slice(0, 128) || "download";
    const filePath = join(dir, `${Date.now().toString(36)}-${safe}`);
    await writeFile(filePath, fetched.body);
    return {
      url: fetched.finalUrl.href,
      status: fetched.status,
      format,
      content:
        `Downloaded ${contentType || "binary content"} (${fetched.body.length} bytes) ` +
        `from ${fetched.finalUrl.href} to ${filePath}`,
      contentType,
      truncated: false,
      originalChars: fetched.body.length,
      alpn: fetched.alpn,
      tlsVersion: fetched.tlsVersion,
      downloadedFile: filePath,
      downloadBytes: fetched.body.length,
      redirectChain: fetched.redirectChain,
    };
  }

  let content: string;
  if (format === "raw" && isHtml && opts.js === true) {
    const page = await renderDocument(fetched.body.toString("utf8"), fetched.finalUrl.href, {
      timeoutMs: opts.timeoutMs,
    });
    fetched = { ...fetched, finalUrl: new URL(page.finalUrl), body: Buffer.from(page.html) };
    content = page.html;
    rendered = true;
  } else if (format === "raw") {
    content = htmlText;
  } else if (isHtml) {
    extracted = await extractHtml(fetched.body.toString("utf8"), fetched.finalUrl, {
      removeImages: opts.removeImages,
    });
    // In-process JS rendering: always when requested, otherwise only when
    // the static DOM extracted to almost nothing (SPA shells). Auto mode
    // falls back to the static DOM if rendering fails.
    if (opts.js !== false && (opts.js === true || extracted.markdown.length < 200)) {
      try {
        const page = await renderDocument(fetched.body.toString("utf8"), fetched.finalUrl.href, {
          timeoutMs: opts.timeoutMs,
        });
        fetched = { ...fetched, finalUrl: new URL(page.finalUrl), body: Buffer.from(page.html) };
        extracted = await extractHtml(page.html, fetched.finalUrl, {
          removeImages: opts.removeImages,
        });
        rendered = true;
      } catch (err) {
        if (opts.js === true) throw err;
      }
    }
    // Alternate-content fallback when extraction is thin.
    if (extracted.markdown.length < 200 && format !== "json") {
      const wanted = ALTERNATE_TYPES[format];
      const alternate = findAlternateLinks(fetched.body.toString("utf8"), fetched.finalUrl).find(
        (a) => wanted.some((t) => a.type.startsWith(t)) && a.href !== fetched.finalUrl.href,
      );
      if (alternate) {
        try {
          const altFetched = await fetchWithRedirects(new URL(alternate.href), opts);
          const altText = altFetched.body.toString("utf8");
          const altIsHtml = /html/i.test(headerValue(altFetched.headers, "content-type"));
          content =
            format === "html"
              ? altText
              : altIsHtml
                ? (
                    await extractHtml(altText, altFetched.finalUrl, {
                      removeImages: opts.removeImages,
                    })
                  ).markdown
                : altText;
          alternateUsed = alternate.href;
          fetched = altFetched;
        } catch {
          content = pickedContent(format, extracted);
        }
      } else {
        content = pickedContent(format, extracted);
      }
    } else {
      content = pickedContent(format, extracted);
    }
  } else {
    // Non-HTML text (JSON APIs, plain text, markdown endpoints...).
    content = htmlText;
    extracted = null;
  }

  if (format === "json") {
    content = JSON.stringify(
      {
        url: fetched.finalUrl.href,
        status: fetched.status,
        contentType: headerValue(fetched.headers, "content-type") || undefined,
        title: extracted?.title || undefined,
        author: extracted?.author || undefined,
        description: extracted?.description || undefined,
        site: extracted?.site || undefined,
        language: extracted?.language || undefined,
        published: extracted?.published || undefined,
        rendered: rendered || undefined,
        markdown: extracted?.markdown ?? content,
      },
      null,
      2,
    );
  } else if (format === "text" && extracted) {
    content = markdownToText(extracted.markdown);
  }

  const originalChars = content.length;
  const truncated = content.length > maxChars;
  if (truncated) content = content.slice(0, maxChars);

  return {
    url: fetched.finalUrl.href,
    status: fetched.status,
    format,
    content,
    contentType,
    truncated,
    originalChars,
    alpn: fetched.alpn,
    tlsVersion: fetched.tlsVersion,
    alternateUsed,
    title: extracted?.title || undefined,
    author: extracted?.author || undefined,
    description: extracted?.description || undefined,
    site: extracted?.site || undefined,
    language: extracted?.language || undefined,
    published: extracted?.published || undefined,
    wordCount: extracted?.wordCount,
    rendered: rendered || undefined,
    redirectChain: fetched.redirectChain,
  };
}

function pickedContent(format: FetchFormat, extracted: ExtractedPage): string {
  switch (format) {
    case "html":
      return extracted.html;
    case "text":
      return markdownToText(extracted.markdown);
    default:
      return extracted.markdown;
  }
}
