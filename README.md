# pi-boring-fetch

Smart `web_fetch` for Pi with a **BoringSSL** TLS stack — a `pi-smart-fetch`-style extension where the browser TLS fingerprint comes from BoringSSL itself (the library Chrome ships), compiled to **WebAssembly**.

```bash
pi install npm:pi-boring-fetch
```

## How it works

```
pi tool call ──► JS HTTP layer ──► plaintext Duplex ──► TCP socket
                                     ▲                      │
                                     └── BoringSSL core ────┘   (ciphertext pump)
                                         ssl_core.cpp (memory BIOs)
                                         └─ wasm/bfcore.mjs   (Emscripten)
```

- One C++ core (`src/ssl_core.cpp`) owns TLS only. JS owns the socket and pumps ciphertext between the socket and the core's memory BIOs. The core builds to WASM with no sockets or N-API headers.
- **WASM only**: a single ~1 MB module works on every platform/arch Pi runs on, so the npm package needs no per-platform prebuilds.
- Chrome-shaped ClientHello: GREASE, extension permutation, X25519 + X25519MLKEM768 key shares, Chrome cipher order, OCSP stapling + SCT requests, ALPN `h2, http/1.1`.
- HTTP/2 via `node:http2` over the plaintext stream when negotiated (with Chrome's SETTINGS values), falling back to HTTP/1.1-only ALPN retry if the runtime's h2 client rejects the stream. HTTP/1.1 is hand-written.
- Certificate verification against the host runtime's root store (`tls.rootCertificates`), installed into BoringSSL once per module instance. Hostname verification via SNI + `SSL_set1_host`.
- Optional in-process JavaScript execution for pages that build their DOM with scripts; see below.

## Tools

Registers the same tools as pi-smart-fetch (drop-in replacement):

- `web_fetch(url, format?, maxChars?, timeoutMs?, headers?, removeImages?, proxy?, js?, browser?, os?, includeReplies?, verbose?)`
- `batch_web_fetch(requests, verbose?)` — bounded concurrency (default 8), per-URL failures reported inline.

`browser`/`os`/`includeReplies`/`verbose` are accepted for parameter compatibility; the TLS profile is fixed desktop Chrome.

### Output formats

| Format     | Content                                                              |
| ---------- | -------------------------------------------------------------------- |
| `markdown` | Defuddle-extracted readable markdown (default)                       |
| `html`     | Defuddle-cleaned HTML                                                |
| `text`     | Plain text                                                           |
| `json`     | `{url, status, title, author, ..., markdown}`                        |
| `raw`      | Body as-served (decompressed), no extraction/truncation by extractor |

Extraction is [defuddle](https://github.com/kepano/defuddle) (via `defuddle/node` + linkedom) with a dependency-free fallback stripper. Features: redirects (loop/limit-checked), `<meta refresh>` on thin HTML shells, `<link rel="alternate">` fallback for markdown/text/html/json, gzip/deflate/br decompression, and binary/attachment responses saved to a temp file (path returned instead of inline bytes).

### JavaScript rendering

Pages that only build their DOM in the browser are rendered in-process before extraction: the HTML is parsed, its scripts (inline and external, in document order) run against the DOM in a `node:vm` context, timers/`fetch`/XHR settle, and the mutated DOM is what gets extracted. No external browser (Obscura, Chrome, ...) is involved. Subresource and `fetch()`/XHR requests go through the runtime's `fetch`, with private-host targets blocked cross-origin.

- `js: true` always renders HTML pages.
- `js` unset renders only when static extraction is thin (SPA shells).
- `js: false` never renders.

In auto mode rendering is best-effort: failures fall back to the static DOM. The document fetch itself still goes through the BoringSSL stack.

### Anubis proof-of-work bypass

Pages protected by [Anubis](https://github.com/TecharoHQ/anubis) bot checks (e.g. lore.kernel.org) are solved natively instead of stalling on the interstitial: the challenge JSON embedded in the page is parsed, the same WASM proof-of-work module the site ships is executed locally (`hashx`, `sha256`, …), and the result is redeemed against `pass-challenge`. The access cookie returned by the challenge is carried on a re-fetch of the original URL, so content comes back transparently. If solving fails, the challenge page itself is returned as before.

## Settings

In `~/.pi/agent/settings.json` or `.pi/settings.json` (project wins). `boringFetch*` keys; `smartFetch*`/`webFetch*` aliases accepted.

| Setting                              | Default    | Description                          |
| ------------------------------------ | ---------- | ------------------------------------ |
| `boringFetchDefaultFormat`           | `markdown` | Default output format                |
| `boringFetchDefaultMaxChars`         | `50000`    | Default response character cap       |
| `boringFetchDefaultTimeoutMs`        | `15000`    | Default request timeout              |
| `boringFetchDefaultRemoveImages`     | `false`    | Strip images during extraction       |
| `boringFetchDefaultBatchConcurrency` | `8`        | `batch_web_fetch` concurrency (1–16) |
| `boringFetchTempDir`                 | OS tmp     | Directory for downloaded files       |
| `boringFetchVerify`                  | `true`     | Verify certificates (keep `true`)    |
| `boringFetchJs`                      | unset      | Execute page JS in-process (`true`/`false`; unset = thin pages only) |

Environment: `BF_WASM_PATH`, `HTTPS_PROXY`/`https_proxy` (HTTP proxy via CONNECT; explicit `proxy` tool param wins).

## Development

Requires Bun or Node ≥22, CMake + Ninja, a C++ compiler, Go (BoringSSL codegen), and Emscripten for the WASM build.

```bash
bun install
bun run build:wasm    # -> wasm/bfcore.{mjs,wasm}   (needs emsdk on PATH or EMSDK=...)
bun run build         # bun bundle -> dist/index.js
bun run check         # bun check + bun test
BF_LIVE=1 bun test test/live.test.ts   # live-network tests
```

The local HTTPS tests use a self-signed cert (`verify:false` path plus a verify-rejection case): `bun test test/fetch-local.test.ts`.

Loading locally in Pi: `pi -e ./dist/index.js` or `pi install <path-to-checkout>`.

## Publishing

`npm publish` runs `prepack`: it rebuilds `dist/` and fails if `wasm/` artifacts are missing.

CI (`.github/workflows/ci.yml`) builds WASM and runs the tests on every push. Tagging `vX.Y.Z` runs `.github/workflows/publish.yml`, which rebuilds the artifacts and publishes with npm provenance (Trusted Publishing).

Manual release from a checkout:

```bash
bun run build:wasm
bun run pack:dry-run  # inspect tarball contents
npm publish
```

## Limitations

- Page JS runs in-process (jsdom-style, not an isolated browser): `<script type="module">` is skipped, and heavily browser-dependent pages (canvas, WebGL, real layout) may not render faithfully.
- HTTP proxy via CONNECT only (no SOCKS support).
- HTTP/2 depends on the runtime's `node:http2` client accepting a custom stream; on runtimes where it does not, fetches transparently retry as HTTP/1.1.
- `raw` format still decompresses `content-encoding` and is capped by the 64 MB in-memory body limit.

## License

MIT (see `LICENSE`). The WebAssembly binary statically links BoringSSL (Apache-2.0, see `LICENSE-BORINGSSL`); BoringSSL source is vendored under `vendor/boringssl/` for reproducibility but is **not** shipped in the npm tarball.
