// HTML -> readable content + metadata.
//
// Primary path: defuddle (via defuddle/node + linkedom), same extractor
// pi-smart-fetch uses. Fallback: a small dependency-free stripper so the
// tool still returns useful text when defuddle fails on odd markup.

import { parseHTML } from "linkedom";
import { Defuddle } from "defuddle/node";

export interface ExtractedPage {
  markdown: string;
  html: string;
  title: string;
  author: string;
  description: string;
  site: string;
  language: string;
  published: string;
  wordCount: number;
  extractor: string;
}

export interface ExtractOptions {
  removeImages?: boolean;
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&hellip;/g, "…");
}

function metaContent(html: string, ...keys: string[]): string {
  for (const key of keys) {
    const patterns = [
      new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]+content=["']([^"']*)["']`, "i"),
      new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${key}["']`, "i"),
    ];
    for (const re of patterns) {
      const m = re.exec(html);
      if (m) return decodeEntities(m[1] ?? "");
    }
  }
  return "";
}

/** Dependency-free fallback: block removal + tag-to-markdown conversion. */
export function htmlToMarkdownFallback(html: string, baseUrl: string): string {
  let s = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(s);
  if (bodyMatch) s = bodyMatch[1] ?? s;
  s = s
    .replace(
      /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
      (_, level, inner) => `\n${"#".repeat(Number(level))} ${inner}\n`,
    )
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1")
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => `\n\`\`\`\n${inner}\n\`\`\`\n`)
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`")
    .replace(
      /<strong[^>]*>([\s\S]*?)<\/strong>|<b[^>]*>([\s\S]*?)<\/b>/gi,
      (_, a, b) => `**${a ?? b}**`,
    )
    .replace(/<em[^>]*>([\s\S]*?)<\/em>|<i[^>]*>([\s\S]*?)<\/i>/gi, (_, a, b) => `*${a ?? b}*`)
    .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
      const label = decodeEntities(String(text).replace(/<[^>]+>/g, "")).trim();
      try {
        const abs = new URL(String(href), baseUrl).href;
        return label ? `[${label}](${abs})` : abs;
      } catch {
        return label;
      }
    })
    .replace(/<img[^>]+alt=["']([^"']*)["'][^>]*>/gi, (_, alt) => (alt ? `[image: ${alt}]` : ""))
    .replace(/<img[^>]*>/gi, "")
    .replace(/<\/(p|div|section|article|header|footer|main|blockquote|tr)>/gi, "\n\n")
    .replace(/<br[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(s)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractMetadata(html: string, url: URL): Omit<ExtractedPage, "markdown" | "html"> {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const langMatch = /<html[^>]+lang=["']([^"']*)["']/i.exec(html);
  return {
    title:
      metaContent(html, "og:title", "twitter:title") ||
      decodeEntities((titleMatch?.[1] ?? "").replace(/\s+/g, " ").trim()),
    author: metaContent(html, "author", "article:author", "twitter:creator"),
    description: metaContent(html, "og:description", "twitter:description", "description"),
    site: metaContent(html, "og:site_name") || url.hostname,
    language: langMatch?.[1] ?? "",
    published: metaContent(
      html,
      "article:published_time",
      "og:published_time",
      "date",
      "publishdate",
      "pubdate",
      "datePublished",
    ),
    wordCount: 0,
    extractor: "fallback",
  };
}

export async function extractHtml(
  html: string,
  url: URL,
  opts: ExtractOptions = {},
): Promise<ExtractedPage> {
  try {
    const { document } = parseHTML(html);
    const result = await Defuddle(document, url.href, {
      markdown: false,
      separateMarkdown: true,
      removeImages: opts.removeImages ?? false,
    });
    const markdown = (result.contentMarkdown ?? result.content ?? "").trim();
    if (markdown) {
      return {
        markdown,
        html: result.content ?? "",
        title: result.title ?? "",
        author: result.author ?? "",
        description: result.description ?? "",
        site: result.site ?? url.hostname,
        language: result.language ?? "",
        published: result.published ?? "",
        wordCount: result.wordCount ?? markdown.split(/\s+/).filter(Boolean).length,
        extractor: result.extractorType ?? "defuddle",
      };
    }
  } catch {
    // fall through to regex metadata + fallback conversion
  }
  const meta = extractMetadata(html, url);
  const markdown = htmlToMarkdownFallback(html, url.href);
  return {
    markdown,
    html,
    ...meta,
    wordCount: markdown.split(/\s+/).filter(Boolean).length,
  };
}

/** `<meta http-equiv="refresh" content="0; url=...">` target, if sane. */
export function findMetaRefresh(html: string, base: URL): string | null {
  const tagRe = /<meta[^>]+http-equiv=["']?refresh["']?[^>]*>/i;
  const tag = tagRe.exec(html)?.[0] ?? "";
  const content = /content=["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
  const m = /url\s*=\s*(.+)$/i.exec(content);
  if (!m) return null;
  const delay = parseFloat(content);
  if (!Number.isNaN(delay) && delay > 5) return null;
  try {
    return new URL(m[1]!.trim().replace(/^["']|["']$/g, ""), base).href;
  } catch {
    return null;
  }
}

export interface AlternateLink {
  href: string;
  type: string;
}

/** `<link rel="alternate" type="...">` entries with absolute hrefs. */
export function findAlternateLinks(html: string, base: URL): AlternateLink[] {
  const out: AlternateLink[] = [];
  const headEnd = html.search(/<\/head>/i);
  const head = headEnd > 0 ? html.slice(0, headEnd) : html.slice(0, 20000);
  const linkRe = /<link\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(head)) !== null) {
    const tag = match[0];
    if (!/rel=["']?alternate["']?/i.test(tag)) continue;
    const href = /href=["']([^"']+)["']/i.exec(tag)?.[1];
    const type = /type=["']([^"']+)["']/i.exec(tag)?.[1] ?? "";
    if (!href) continue;
    try {
      out.push({ href: new URL(href, base).href, type: type.toLowerCase() });
    } catch {
      /* skip unresolvable */
    }
  }
  return out;
}
