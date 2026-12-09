// BoringSSL engine abstraction.
//
// One C++ core (src/ssl_core.cpp) is exposed through an emscripten build (wasm/bfcore.mjs), no native code, works on
// every platform/arch Pi runs on.
// The core owns only TLS: JS owns the TCP socket and pumps ciphertext
// between the socket and the core (memory BIOs) via feed/takeCipher, and
// plaintext via writePlain/readPlain. See src/tls/transport.ts.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tls from "node:tls";

export const STATUS = {
  WANT_READ: 1 << 0,
  WANT_WRITE: 1 << 1,
  HANDSHAKE_DONE: 1 << 2,
  EOF: 1 << 3,
  ERROR: 1 << 4,
  CLOSED: 1 << 5,
} as const;

export interface TlsSession {
  feed(data: Uint8Array): number;
  writePlain(data: Uint8Array): number;
  readPlain(cap: number): Uint8Array;
  pendingCipher(): number;
  takeCipher(cap: number): Uint8Array;
  shutdown(): number;
  destroy(): void;
  status(): number;
  error(): string;
  alpn(): string;
  tlsVersion(): string;
  verifyResult(): number;
}

export interface TlsEngine {
  version(): string;
  setCaBundle(pem: string): number;
  create(host: string, alpnCsv: string, verify: boolean): number;
  destroy(handle: number): void;
  status(handle: number): number;
  feed(handle: number, data: Uint8Array): number;
  writePlain(handle: number, data: Uint8Array): number;
  readPlain(handle: number, cap: number): Uint8Array;
  pendingCipher(handle: number): number;
  takeCipher(handle: number, cap: number): Uint8Array;
  shutdown(handle: number): number;
  error(handle: number): string;
  alpn(handle: number): string;
  tlsVersion(handle: number): string;
  verifyResult(handle: number): number;
}

/**
 * Wrap a raw engine handle as a per-connection session.
 * `destroy` releases the handle exactly once.
 */
export function createSession(engine: TlsEngine, handle: number): TlsSession {
  let released = false;
  return {
    feed: (data) => engine.feed(handle, data),
    writePlain: (data) => engine.writePlain(handle, data),
    readPlain: (cap) => engine.readPlain(handle, cap),
    pendingCipher: () => engine.pendingCipher(handle),
    takeCipher: (cap) => engine.takeCipher(handle, cap),
    shutdown: () => engine.shutdown(handle),
    destroy: () => {
      if (released) return;
      released = true;
      engine.destroy(handle);
    },
    status: () => engine.status(handle),
    error: () => engine.error(handle),
    alpn: () => engine.alpn(handle),
    tlsVersion: () => engine.tlsVersion(handle),
    verifyResult: () => engine.verifyResult(handle),
  };
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function createWasmRawModule(inst: WasmInstance): TlsEngine {
  const num = (name: string, argTypes: string[], args: unknown[]): number =>
    inst.ccall(name, "number", argTypes, args) as number;

  function mallocString(s: string): number {
    const len = inst.lengthBytesUTF8(s) + 1;
    const ptr = inst._malloc(len);
    inst.stringToUTF8(s, ptr, len);
    return ptr;
  }

  function withBytes<T>(data: Uint8Array, fn: (ptr: number) => T): T {
    if (data.length === 0) return fn(0);
    const ptr = inst._malloc(data.length);
    try {
      inst.HEAPU8.set(data, ptr);
      return fn(ptr);
    } finally {
      inst._free(ptr);
    }
  }

  function withOutBuffer(cap: number, fn: (ptr: number) => number): Uint8Array {
    if (cap <= 0) return new Uint8Array(0);
    const ptr = inst._malloc(cap);
    try {
      const n = fn(ptr);
      if (n <= 0) return new Uint8Array(0);
      return inst.HEAPU8.slice(ptr, ptr + n);
    } finally {
      inst._free(ptr);
    }
  }

  function readCString(fn: (outPtr: number, cap: number) => number): string {
    const cap = 128;
    const ptr = inst._malloc(cap);
    try {
      const n = fn(ptr, cap);
      if (n < 0) return "";
      return decoder.decode(inst.HEAPU8.slice(ptr, ptr + n));
    } finally {
      inst._free(ptr);
    }
  }

  return {
    setCaBundle(pem: string): number {
      const bytes = encoder.encode(pem);
      return withBytes(bytes, (ptr) =>
        num("bf_set_ca_bundle", ["number", "number"], [ptr, bytes.length]),
      );
    },
    create(host: string, alpnCsv: string, verify: boolean): number {
      const hostPtr = mallocString(host);
      const alpnPtr = mallocString(alpnCsv);
      try {
        return num("bf_create", ["number", "number", "number"], [hostPtr, alpnPtr, verify ? 1 : 0]);
      } finally {
        inst._free(hostPtr);
        inst._free(alpnPtr);
      }
    },
    destroy(handle: number): void {
      num("bf_destroy", ["number"], [handle]);
    },
    status: (handle) => num("bf_status", ["number"], [handle]),
    feed: (handle, data) =>
      withBytes(data, (ptr) =>
        num("bf_feed", ["number", "number", "number"], [handle, ptr, data.length]),
      ),
    writePlain: (handle, data) =>
      withBytes(data, (ptr) =>
        num("bf_write_plain", ["number", "number", "number"], [handle, ptr, data.length]),
      ),
    readPlain: (handle, cap) =>
      withOutBuffer(cap, (ptr) =>
        num("bf_read_plain", ["number", "number", "number"], [handle, ptr, cap]),
      ),
    pendingCipher: (handle) => num("bf_pending_cipher", ["number"], [handle]),
    takeCipher: (handle, cap) =>
      withOutBuffer(cap, (ptr) =>
        num("bf_take_cipher", ["number", "number", "number"], [handle, ptr, cap]),
      ),
    shutdown: (handle) => num("bf_shutdown", ["number"], [handle]),
    error(handle: number): string {
      const ptr = num("bf_error", ["number"], [handle]);
      return ptr ? inst.UTF8ToString(ptr) : "";
    },
    alpn: (handle) =>
      readCString((ptr, cap) => num("bf_alpn", ["number", "number", "number"], [handle, ptr, cap])),
    tlsVersion: (handle) =>
      readCString((ptr, cap) =>
        num("bf_tls_version", ["number", "number", "number"], [handle, ptr, cap]),
      ),
    verifyResult: (handle) => num("bf_verify_result", ["number"], [handle]),
    version: () => {
      const ptr = num("bf_version", ["number"], []);
      return ptr ? inst.UTF8ToString(ptr) : "boringssl";
    },
  };
}

/** Package root: walk up from this file (src/tls/ in dev, dist/ when bundled). */
export function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (
          pkg !== null &&
          typeof pkg === "object" &&
          "name" in pkg &&
          pkg.name === "pi-boring-fetch"
        ) {
          return dir;
        }
      } catch {
        /* keep walking */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function caBundlePem(): string {
  const roots: readonly string[] = tls.rootCertificates ?? [];
  if (roots.length > 0) return roots.join("\n");
  // Fallback: OS bundle (Linux distros; macOS/Windows usually have roots).
  for (const path of [
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      /* try next */
    }
  }
  throw new Error(
    "pi-boring-fetch: no CA certificates available (tls.rootCertificates empty and no OS bundle found)",
  );
}

let enginePromise: Promise<TlsEngine> | null = null;

/**
 * Load the TLS engine.
 * The CA bundle is installed once per backend module instance.
 */
export function loadEngine(): Promise<TlsEngine> {
  enginePromise ??= loadEngineInner().catch((err) => {
    enginePromise = null;
    throw err;
  });
  return enginePromise;
}

async function loadEngineInner(): Promise<TlsEngine> {
  const root = packageRoot();
  const gluePath = process.env.BF_WASM_PATH ?? join(root, "wasm", "bfcore.mjs");
  if (!existsSync(gluePath)) {
    throw new Error(`WASM backend not found at ${gluePath}`);
  }
  // Runtime-selected specifier: glue file is a build artifact whose absolute
  // path depends on install layout, so a static import cannot express it.
  const glueUrl = new URL(`file://${gluePath}`).href;
  const glue: unknown = await import(/* @vite-ignore */ glueUrl);
  const factory = (
    glue as {
      default: (opts?: Record<string, unknown>) => Promise<WasmInstance>;
    }
  ).default;
  const instance = await factory();
  const module = createWasmRawModule(instance);
  if (module.setCaBundle(caBundlePem()) !== 1) {
    throw new Error("failed to install CA bundle into BoringSSL");
  }

  return module;
}

export interface WasmInstance {
  ccall: (name: string, returnType: string, argTypes: string[], args: unknown[]) => unknown;
  _malloc: (size: number) => number;
  _free: (ptr: number) => void;
  HEAPU8: Uint8Array;
  UTF8ToString: (ptr: number) => string;
  stringToUTF8: (str: string, outPtr: number, maxBytesToWrite: number) => void;
  lengthBytesUTF8: (str: string) => number;
}
