import { describe, expect, test } from "bun:test";
import {
  extractHtml,
  findAlternateLinks,
  findMetaRefresh,
  htmlToMarkdownFallback,
} from "../src/fetch/extract.ts";

const SAMPLE = `<!doctype html><html lang="en"><head>
<title>Sample Title</title>
<meta property="og:title" content="OG Title">
<meta name="author" content="Jane Doe">
<meta http-equiv="refresh" content="0; url=/next">
<link rel="alternate" type="text/markdown" href="/article.md">
</head><body>
<nav>menu junk</nav>
<article>
<h1>Heading</h1>
<p>Hello <strong>world</strong> &amp; friends.</p>
<ul><li>one</li><li>two</li></ul>
<p><a href="/x">link</a></p>
</article>
<script>evil()</script>
</body></html>`;

describe("fallback extraction", () => {
  test("converts to markdown-ish text, drops script", () => {
    const md = htmlToMarkdownFallback(SAMPLE, "https://example.com/a/b");
    expect(md).toContain("# Heading");
    expect(md).toContain("**world**");
    expect(md).toContain("- one");
    expect(md).toContain("[link](https://example.com/x)");
    expect(md).not.toContain("evil()");
  });

  test("meta refresh + alternate links", () => {
    const base = new URL("https://example.com/a/b");
    expect(findMetaRefresh(SAMPLE, base)).toBe("https://example.com/next");
    expect(findAlternateLinks(SAMPLE, base)).toEqual([
      { href: "https://example.com/article.md", type: "text/markdown" },
    ]);
  });
});

describe("extractHtml (defuddle)", () => {
  test("extracts title/author/markdown", async () => {
    const out = await extractHtml(SAMPLE, new URL("https://example.com/a/b"));
    expect(out.markdown).toContain("Heading");
    expect(out.markdown).toContain("Hello");
    expect(out.title.length).toBeGreaterThan(0);
    expect(out.wordCount).toBeGreaterThan(0);
  });
});
