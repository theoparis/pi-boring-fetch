// In-process JavaScript rendering.
//
// Parses HTML with linkedom, executes its scripts in a `node:vm` context
// backed by that DOM (inline and external scripts, in document order), lets
// timers and fetch/XHR work settle, then returns the mutated DOM. This is
// the Obscura-shaped feature — pages that build their DOM with JavaScript
// come back readable — without an external browser process.
//
// Caveat: page scripts run in this process (like jsdom/happy-dom), not an
// isolated V8 browser. Treat `js: true` / thin-page auto-render accordingly.

import { createContext, runInContext } from "node:vm";
import { parseHTML } from "linkedom";

export interface RenderOptions {
  timeoutMs?: number;
}

export interface RenderedPage {
  html: string;
  finalUrl: string;
}

type DynRecord = Record<string, unknown>;
type FetchBody = NonNullable<Parameters<typeof fetch>[1]>["body"];

interface ScriptElementLike {
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  textContent: string | null;
}

interface ElementLike {
  outerHTML?: string;
  insertAdjacentHTML?: (position: string, html: string) => void;
}

interface DocumentLike {
  querySelectorAll(selector: string): Iterable<ScriptElementLike>;
  documentElement: ElementLike | null;
  body: ElementLike | null;
  dispatchEvent(event: unknown): boolean;
  toString(): string;
  readyState?: string;
  write?: (markup: string) => void;
  writeln?: (markup: string) => void;
}

interface WindowLike {
  document: DocumentLike;
  [key: string]: unknown;
}

class StorageShim {
  #map = new Map<string, string>();
  get length(): number {
    return this.#map.size;
  }
  key(index: number): string | null {
    return [...this.#map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.#map.get(String(key)) ?? null;
  }
  setItem(key: string, value: string): void {
    this.#map.set(String(key), String(value));
  }
  removeItem(key: string): void {
    this.#map.delete(String(key));
  }
  clear(): void {
    this.#map.clear();
  }
}

// Minimal MutationObserver: polls serialized subtree snapshots during the
// settle loop and notifies when they change. Good enough for the frameworks
// and lazy-renderers that gate content on DOM mutations.
class MutationObserverShim {
  #callback: (records: unknown[], observer: MutationObserverShim) => void;
  #target: ElementLike | null = null;
  #snapshot = "";
  constructor(callback: (records: unknown[], observer: MutationObserverShim) => void) {
    this.#callback = callback;
  }
  observe(target: ElementLike): void {
    this.#target = target;
    this.#snapshot = String(target.outerHTML ?? "");
  }
  disconnect(): void {
    this.#target = null;
  }
  takeRecords(): unknown[] {
    return [];
  }
  /** Returns true when a change was reported. */
  poll(): boolean {
    if (!this.#target) return false;
    const current = String(this.#target.outerHTML ?? "");
    if (current === this.#snapshot) return false;
    this.#snapshot = current;
    try {
      this.#callback([], this);
    } catch {
      /* observer errors must not break rendering */
    }
    return true;
  }
}

class IntersectionObserverShim {
  #callback: (entries: unknown[], observer: IntersectionObserverShim) => void;
  constructor(callback: (entries: unknown[], observer: IntersectionObserverShim) => void) {
    this.#callback = callback;
  }
  observe(target: unknown): void {
    const callback = this.#callback;
    const observer = this;
    queueMicrotask(() => {
      try {
        callback([{ isIntersecting: true, intersectionRatio: 1, target }], observer);
      } catch {
        /* ignore */
      }
    });
  }
  unobserve(): void {}
  disconnect(): void {}
}

class ResizeObserverShim {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const PRIVATE_HOST = (hostname: string): boolean => {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h.endsWith(".local") ||
    h === "::1" ||
    h.startsWith("127.") ||
    h.startsWith("10.") ||
    h.startsWith("192.168.") ||
    h === "0.0.0.0" ||
    h.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
};

export async function renderDocument(
  html: string,
  baseUrl: string,
  opts: RenderOptions = {},
): Promise<RenderedPage> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  let currentHtml = html;
  let currentUrl = baseUrl;

  for (let hop = 0; hop <= 3; hop++) {
    const rendered = await renderOnce(currentHtml, currentUrl, deadline);
    currentHtml = rendered.html;
    currentUrl = rendered.finalUrl;
    if (!rendered.navigationUrl || rendered.navigationUrl === currentUrl) {
      return { html: currentHtml, finalUrl: currentUrl };
    }
    // Script navigated the page (location.assign/replace/href): load the new
    // document and render it instead.
    const res = await fetch(rendered.navigationUrl, {
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
    if (!res.ok) {
      throw new Error(`navigation to ${rendered.navigationUrl} returned HTTP ${res.status}`);
    }
    currentHtml = await res.text();
    currentUrl = res.url || rendered.navigationUrl;
  }
  return { html: currentHtml, finalUrl: currentUrl };
}

export async function renderHtml(url: string, opts: RenderOptions = {}): Promise<RenderedPage> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`fetching ${url} returned HTTP ${res.status}`);
  return renderDocument(await res.text(), res.url || url, opts);
}

async function renderOnce(
  html: string,
  baseUrl: string,
  deadline: number,
): Promise<RenderedPage & { navigationUrl: string | null }> {
  // linkedom's published types are untyped facades; bind the small surface
  // this module actually uses at the boundary.
  const win = parseHTML(html) as unknown as WindowLike;
  const doc = win.document;
  let current = new URL(baseUrl);
  let navigationUrl: string | null = null;
  let lastActivity = Date.now();
  let inflight = 0;
  const observers = new Set<MutationObserverShim>();

  const swallow = () => {};
  process.on("unhandledRejection", swallow);

  const pending = new Map<number, ReturnType<typeof setTimeout>>();
  const intervals = new Map<number, ReturnType<typeof setInterval>>();
  let nextTimerId = 1;

  const pageFetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    let raw = "";
    if (typeof input === "string") raw = input;
    else if (input instanceof URL) raw = input.href;
    else if (input !== null && typeof input === "object" && "url" in input) {
      raw = String(input.url ?? "");
    }
    const target = new URL(raw, current.href);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new TypeError(`unsupported fetch URL: ${target.href}`);
    }
    if (target.hostname !== current.hostname && PRIVATE_HOST(target.hostname)) {
      throw new TypeError(`blocked fetch to private host ${target.hostname}`);
    }
    const inputMethod =
      input !== null && typeof input === "object" && "method" in input ? input.method : undefined;
    inflight++;
    try {
      return await fetch(target.href, {
        method: init.method ?? (typeof inputMethod === "string" ? inputMethod : "GET"),
        headers: init.headers,
        body: init.body,
        signal: init.signal ?? AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        redirect: "follow",
      });
    } finally {
      inflight--;
      lastActivity = Date.now();
    }
  };

  class XMLHttpRequestShim {
    static readonly UNSENT = 0;
    static readonly OPENED = 1;
    static readonly HEADERS_RECEIVED = 2;
    static readonly LOADING = 3;
    static readonly DONE = 4;
    readonly UNSENT = 0;
    readonly OPENED = 1;
    readonly HEADERS_RECEIVED = 2;
    readonly LOADING = 3;
    readonly DONE = 4;
    onreadystatechange: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    readyState = 0;
    status = 0;
    statusText = "";
    responseText = "";
    response: unknown = null;
    responseType = "";
    timeout = 0;
    #url = "";
    #method = "GET";
    #headers = new Headers();
    #aborted = false;

    open(method: string, url: string): void {
      this.#method = method;
      this.#url = new URL(url, current.href).href;
      this.readyState = 1;
      this.#fireReady();
    }
    setRequestHeader(name: string, value: string): void {
      this.#headers.set(name, value);
    }
    getResponseHeader(): null {
      return null;
    }
    getAllResponseHeaders(): string {
      return "";
    }
    abort(): void {
      this.#aborted = true;
    }
    send(body?: unknown): void {
      const url = this.#url;
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        this.timeout > 0 ? this.timeout : 2_147_483_647,
      );
      inflight++;
      void (async (): Promise<void> => {
        try {
          const res = await fetch(url, {
            method: this.#method,
            headers: this.#headers,
            body: body as FetchBody,
            signal: controller.signal,
          });
          const text = await res.text();
          if (this.#aborted) return;
          this.status = res.status;
          this.statusText = res.statusText;
          this.responseText = text;
          if (this.responseType === "json") {
            try {
              this.response = JSON.parse(text) as unknown;
            } catch {
              this.response = null;
            }
          } else {
            this.response = text;
          }
          this.readyState = 4;
          this.#fireReady();
          this.onload?.();
        } catch {
          if (!this.#aborted) {
            this.onerror?.();
            this.status = 0;
          }
        } finally {
          clearTimeout(timer);
          inflight--;
          lastActivity = Date.now();
        }
      })();
    }
    #fireReady(): void {
      try {
        this.onreadystatechange?.();
      } catch {
        /* listener errors are page errors; rendering continues */
      }
    }
  }

  const location: DynRecord = {
    get href(): string {
      return current.href;
    },
    set href(value: string) {
      navigationUrl = new URL(value, current.href).href;
    },
    get origin(): string {
      return current.origin;
    },
    get protocol(): string {
      return current.protocol;
    },
    get host(): string {
      return current.host;
    },
    get hostname(): string {
      return current.hostname;
    },
    get port(): string {
      return current.port;
    },
    get pathname(): string {
      return current.pathname;
    },
    get search(): string {
      return current.search;
    },
    get hash(): string {
      return current.hash;
    },
    assign(value: string): void {
      navigationUrl = new URL(value, current.href).href;
    },
    replace(value: string): void {
      navigationUrl = new URL(value, current.href).href;
    },
    reload(): void {},
    toString(): string {
      return current.href;
    },
    valueOf(): string {
      return current.href;
    },
  };

  const setTimeoutShim = (callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextTimerId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      lastActivity = Date.now();
      try {
        callback(...args);
      } catch {
        /* page timer errors must not break rendering */
      }
      lastActivity = Date.now();
    }, ms);
    pending.set(id, timer);
    return id;
  };
  const setIntervalShim = (callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextTimerId++;
    const timer = setInterval(
      () => {
        lastActivity = Date.now();
        try {
          callback(...args);
        } catch {
          /* page timer errors must not break rendering */
        }
        lastActivity = Date.now();
      },
      Math.max(1, ms),
    );
    intervals.set(id, timer);
    return id;
  };
  const clearTimeoutShim = (id: number) => {
    const timer = pending.get(id);
    if (timer) {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
  const clearIntervalShim = (id: number) => {
    const timer = intervals.get(id);
    if (timer) {
      clearInterval(timer);
      intervals.delete(id);
    }
  };

  const sandbox: DynRecord = {
    document: doc,
    location,
    navigator: {
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      language: "en-US",
      languages: ["en-US", "en"],
      platform: "Win32",
      onLine: true,
      hardwareConcurrency: 8,
    },
    history: {
      length: 1,
      state: null,
      pushState(_state: unknown, _unused: unknown, url?: string): void {
        if (url) current = new URL(url, current.href);
      },
      replaceState(_state: unknown, _unused: unknown, url?: string): void {
        if (url) current = new URL(url, current.href);
      },
      back(): void {},
      forward(): void {},
      go(): void {},
    },
    localStorage: new StorageShim(),
    sessionStorage: new StorageShim(),
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24 },
    fetch: pageFetch,
    XMLHttpRequest: XMLHttpRequestShim,
    setTimeout: setTimeoutShim,
    setInterval: setIntervalShim,
    clearTimeout: clearTimeoutShim,
    clearInterval: clearIntervalShim,
    requestAnimationFrame: (callback: (time: number) => void) =>
      setTimeoutShim(() => callback(performance.now()), 16),
    cancelAnimationFrame: clearTimeoutShim,
    queueMicrotask: (callback: () => void) => queueMicrotask(callback),
    MutationObserver: class extends MutationObserverShim {
      constructor(cb: (records: unknown[], observer: MutationObserverShim) => void) {
        super(cb);
        observers.add(this);
      }
      override disconnect(): void {
        super.disconnect();
        observers.delete(this);
      }
    },
    IntersectionObserver: IntersectionObserverShim,
    ResizeObserver: ResizeObserverShim,
    getComputedStyle: () => ({
      getPropertyValue: () => "",
      cssText: "",
      length: 0,
      item: () => "",
    }),
    matchMedia: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener(): void {},
      removeEventListener(): void {},
      addListener(): void {},
      removeListener(): void {},
      dispatchEvent: () => false,
    }),
    alert(): void {},
    prompt(): null {
      return null;
    },
    confirm(): boolean {
      return false;
    },
    open(): null {
      return null;
    },
    print(): void {},
    scrollTo(): void {},
    scroll(): void {},
    scrollBy(): void {},
    getSelection: () => null,
    requestIdleCallback: (callback: () => void) => setTimeoutShim(callback, 0),
    cancelIdleCallback: clearTimeoutShim,
    performance: { now: () => performance.now(), timeOrigin: Date.now() },
    crypto: globalThis.crypto,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    Headers: globalThis.Headers,
    Request: globalThis.Request,
    Response: globalThis.Response,
    FormData: globalThis.FormData,
    Blob: globalThis.Blob,
    File: globalThis.File,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    structuredClone: globalThis.structuredClone,
    console,
  };

  // DOM constructors from linkedom (HTMLElement, Event, CustomEvent, ...).
  const globalRecord = globalThis as unknown as DynRecord;
  for (const name of [
    "Node",
    "Element",
    "HTMLElement",
    "SVGElement",
    "DocumentFragment",
    "Text",
    "Comment",
    "Attr",
    "CharacterData",
    "Event",
    "CustomEvent",
    "InputEvent",
    "MouseEvent",
    "KeyboardEvent",
    "FocusEvent",
    "UIEvent",
    "EventTarget",
    "NodeList",
    "DOMParser",
    "DOMException",
    "HTMLAnchorElement",
    "HTMLButtonElement",
    "HTMLDivElement",
    "HTMLFormElement",
    "HTMLImageElement",
    "HTMLInputElement",
    "HTMLLabelElement",
    "HTMLLIElement",
    "HTMLLinkElement",
    "HTMLOListElement",
    "HTMLParagraphElement",
    "HTMLScriptElement",
    "HTMLSelectElement",
    "HTMLSpanElement",
    "HTMLTableElement",
    "HTMLTextAreaElement",
    "HTMLTitleElement",
    "HTMLUListElement",
    "ShadowRoot",
  ]) {
    if (name in win) sandbox[name] = win[name];
    else if (name in globalRecord) sandbox[name] = globalRecord[name];
  }

  // Legacy document.write: append parsed nodes to the body (scripts run after
  // parsing here, so insertion-point semantics are approximate).
  const writeMarkup = (markup: string) => {
    const bodyEl = doc.body ?? doc.documentElement;
    bodyEl?.insertAdjacentHTML?.("beforeend", markup);
  };
  try {
    doc.write = writeMarkup;
    doc.writeln = (markup: string) => {
      writeMarkup(`${markup}\n`);
    };
  } catch {
    /* read-only document shim */
  }

  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  try {
    const context = createContext(sandbox);

    const runScript = (code: string, filename: string) => {
      try {
        runInContext(code, context, { timeout: Math.max(1, deadline - Date.now()), filename });
      } catch {
        /* a broken script must not break rendering of the rest */
      }
    };

    const scripts: ScriptElementLike[] = [...doc.querySelectorAll("script")];
    const deferred: Array<{ code: string; filename: string }> = [];

    for (const el of scripts) {
      const type = String(el.getAttribute("type") ?? "")
        .trim()
        .toLowerCase();
      if (type && type !== "module" && !/javascript|ecmascript/.test(type)) continue;
      const src = el.getAttribute("src");
      let code: string;
      let filename: string;
      if (src) {
        const scriptUrl = new URL(src, current.href).href;
        try {
          inflight++;
          const res = await pageFetch(scriptUrl);
          if (!res.ok) throw new Error(`script ${scriptUrl} returned HTTP ${res.status}`);
          code = await res.text();
        } catch {
          continue;
        } finally {
          inflight--;
          lastActivity = Date.now();
        }
        filename = scriptUrl;
      } else {
        code = String(el.textContent ?? "");
        filename = `${current.href}#inline-script`;
      }
      if (!code.trim()) continue;
      // Module scripts are skipped: executing them needs ESM loading, which
      // the vm context does not provide.
      if (type === "module") continue;
      if (el.hasAttribute("defer")) deferred.push({ code, filename });
      else {
        runScript(code, filename);
        lastActivity = Date.now();
        // Flush microtasks scheduled by the script before moving on.
        await Promise.resolve();
      }
    }
    for (const item of deferred) {
      runScript(item.code, item.filename);
      lastActivity = Date.now();
      await Promise.resolve();
    }

    const fireDocEvent = (name: string) => {
      try {
        const EventCtor = sandbox.Event as (new (type: string) => unknown) | undefined;
        const event = EventCtor ? new EventCtor(name) : { type: name };
        doc.dispatchEvent(event);
        const dispatch = sandbox.dispatchEvent as ((event: unknown) => unknown) | undefined;
        dispatch?.(event);
      } catch {
        /* best effort */
      }
    };

    try {
      Object.defineProperty(doc, "readyState", { value: "interactive", configurable: true });
    } catch {
      /* ignore */
    }
    fireDocEvent("DOMContentLoaded");

    const settle = async (quietMs: number, capMs: number) => {
      const settleDeadline = Math.min(deadline, Date.now() + capMs);
      while (Date.now() < settleDeadline) {
        let changed = false;
        for (const observer of observers) {
          if (observer.poll()) changed = true;
        }
        if (changed) lastActivity = Date.now();
        if (inflight === 0 && pending.size === 0 && Date.now() - lastActivity >= quietMs) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };

    await settle(300, 5000);

    try {
      Object.defineProperty(doc, "readyState", { value: "complete", configurable: true });
    } catch {
      /* ignore */
    }
    fireDocEvent("load");

    // One short pass after `load` handlers run (they may schedule final work).
    await settle(200, 1000);
  } finally {
    process.off("unhandledRejection", swallow);
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
    for (const timer of intervals.values()) clearInterval(timer);
    intervals.clear();
  }

  const finalHtml = String(doc.documentElement?.outerHTML ?? doc.toString());
  return {
    html:
      /^<!doctype/i.test(finalHtml) || /^<html[\s>]/i.test(finalHtml.trim())
        ? finalHtml
        : `<!doctype html><html><head><title></title></head><body>${finalHtml}</body></html>`,
    finalUrl: current.href,
    navigationUrl,
  };
}
