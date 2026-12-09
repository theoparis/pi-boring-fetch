// pi-boring-fetch — smart web_fetch tools for Pi, backed by BoringSSL
// Registers the same tool names as pi-smart-fetch (web_fetch,
// batch_web_fetch) so it is a drop-in replacement: Chrome-shaped TLS
// ClientHello + HTTP/2 or HTTP/1.1, defuddle extraction, binary downloads.

import { Type } from "typebox";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { smartFetch, type FetchFormat, type SmartFetchResult } from "./fetch/smart.js";
import { readSettings } from "./settings.js";

const formatEnum = Type.Union(
  [
    Type.Literal("markdown"),
    Type.Literal("html"),
    Type.Literal("text"),
    Type.Literal("json"),
    Type.Literal("raw"),
  ],
  { description: "Output format (default markdown)" },
);

const fetchRequestShape = {
  url: Type.String({ description: "URL to fetch (http/https)" }),
  format: Type.Optional(formatEnum),
  maxChars: Type.Optional(
    Type.Integer({ description: "Maximum response characters returned to the agent", minimum: 0 }),
  ),
  timeoutMs: Type.Optional(Type.Integer({ description: "Request timeout in ms", minimum: 1 })),
  headers: Type.Optional(
    Type.Record(Type.String(), Type.String(), { description: "Extra request headers" }),
  ),
  removeImages: Type.Optional(Type.Boolean({ description: "Strip images during extraction" })),
  proxy: Type.Optional(
    Type.String({ description: "HTTP proxy URL for CONNECT tunnelling, e.g. http://host:8080" }),
  ),
  js: Type.Optional(
    Type.Boolean({ description: "Execute page JavaScript in-process before extraction" }),
  ),
  // Accepted for pi-smart-fetch parameter compatibility; the TLS profile is
  // fixed (desktop Chrome) by the BoringSSL core.
  browser: Type.Optional(
    Type.String({ description: "Ignored (compatibility): TLS profile is fixed Chrome" }),
  ),
  os: Type.Optional(Type.String({ description: "Ignored (compatibility)" })),
  includeReplies: Type.Optional(
    Type.Union([Type.Literal("extractors"), Type.Literal("all"), Type.Literal("none")]),
  ),
  verbose: Type.Optional(Type.Boolean({ description: "Ignored (compatibility)" })),
};

export interface WebFetchDetails {
  url: string;
  status: number;
  format: FetchFormat;
  contentType: string;
  truncated: boolean;
  originalChars: number;
  alpn: string;
  tlsVersion: string;
  title?: string;
  author?: string;
  description?: string;
  site?: string;
  language?: string;
  published?: string;
  wordCount?: number;
  downloadedFile?: string;
  downloadBytes?: number;
  alternateUsed?: string;
  rendered?: boolean;
  redirectChain: string[];
}

function formatResultText(result: SmartFetchResult): string {
  if (result.downloadedFile) return result.content;
  if (result.format === "json") return result.content;
  const head: string[] = [];
  if (result.title) head.push(result.title);
  const meta = [
    `URL: ${result.url}`,
    `Status: ${result.status}`,
    result.contentType ? `Type: ${result.contentType}` : "",
    result.tlsVersion ? `TLS: ${result.tlsVersion}` : "",
    result.alpn ? `ALPN: ${result.alpn}` : "",
    result.alternateUsed ? `Alternate: ${result.alternateUsed}` : "",
    result.truncated
      ? `Truncated: showing ${result.content.length} of ${result.originalChars} chars`
      : "",
  ].filter(Boolean);
  return [...head, ...meta, "", result.content].join("\n");
}

function toDetails(result: SmartFetchResult): WebFetchDetails {
  return {
    url: result.url,
    status: result.status,
    format: result.format,
    contentType: result.contentType,
    truncated: result.truncated,
    originalChars: result.originalChars,
    alpn: result.alpn,
    tlsVersion: result.tlsVersion,
    title: result.title,
    author: result.author,
    description: result.description,
    site: result.site,
    language: result.language,
    published: result.published,
    wordCount: result.wordCount,
    downloadedFile: result.downloadedFile,
    downloadBytes: result.downloadBytes,
    alternateUsed: result.alternateUsed,
    rendered: result.rendered,
    redirectChain: result.redirectChain,
  };
}

type WebFetchParams = {
  url: string;
  format?: FetchFormat;
  maxChars?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  removeImages?: boolean;
  proxy?: string;
  js?: boolean;
};

async function runFetch(
  params: WebFetchParams,
  cwd: string,
  signal?: AbortSignal,
): Promise<SmartFetchResult> {
  const settings = readSettings(cwd);
  return smartFetch(params.url, {
    format: params.format ?? settings.defaultFormat,
    maxChars: params.maxChars ?? settings.defaultMaxChars,
    timeoutMs: params.timeoutMs ?? settings.defaultTimeoutMs,
    headers: params.headers,
    removeImages: params.removeImages ?? settings.defaultRemoveImages,
    proxy: params.proxy ?? null,
    js: params.js ?? settings.defaultJs,
    verify: settings.verify ?? true,
    tempDir: settings.tempDir,
    signal,
  });
}

export default function (pi: ExtensionAPI) {
  pi.registerTool(
    defineTool({
      name: "web_fetch",
      label: "web_fetch",
      description:
        "Fetch a URL through a BoringSSL (Chrome-flavored TLS) connection and return readable content. " +
        "Use for web pages and documents; returns markdown by default, deduplicated against page chrome via " +
        "defuddle extraction. Binary/attachment responses are saved to a temp file and its path is returned.",
      promptSnippet: "Fetch readable web content from a URL (BoringSSL TLS, markdown extraction)",
      parameters: Type.Object(fetchRequestShape),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = await runFetch(params, ctx.cwd, signal);
        return {
          content: [{ type: "text" as const, text: formatResultText(result) }],
          details: toDetails(result),
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "batch_web_fetch",
      label: "batch_web_fetch",
      description:
        "Fetch multiple URLs with the same semantics as web_fetch, with bounded concurrency. " +
        "Individual failures are reported inline and do not fail the batch.",
      promptSnippet: "Fetch multiple URLs in one batch (BoringSSL TLS, bounded concurrency)",
      parameters: Type.Object({
        requests: Type.Array(Type.Object(fetchRequestShape), {
          description: "Per-URL fetch requests (same shape as web_fetch, without verbose)",
          maxItems: 25,
        }),
        verbose: Type.Optional(Type.Boolean({ description: "Ignored (compatibility)" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const settings = readSettings(ctx.cwd);
        const concurrency = Math.max(1, Math.min(16, settings.defaultBatchConcurrency ?? 8));
        const results: string[] = [];
        const details: Array<{ url: string; ok: boolean; status?: number; error?: string }> = [];
        let next = 0;
        const worker = async () => {
          while (next < params.requests.length) {
            if (signal?.aborted) return;
            const i = next++;
            const req = params.requests[i]!;
            try {
              const result = await runFetch(req, ctx.cwd, signal);
              details[i] = { url: req.url, ok: true, status: result.status };
              results[i] =
                `## [${i + 1}] ${result.url} (${result.status})\n\n${formatResultText(result)}`;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              details[i] = { url: req.url, ok: false, error: message };
              results[i] = `## [${i + 1}] ${req.url}\n\nError: ${message}`;
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(concurrency, params.requests.length) }, worker),
        );
        return {
          content: [
            {
              type: "text" as const,
              text: results.filter(Boolean).join("\n\n---\n\n"),
            },
          ],
          details: { results: details },
        };
      },
    }),
  );
}
