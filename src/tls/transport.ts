// Plaintext Duplex over a TCP socket carrying BoringSSL ciphertext.
//
// JS owns the socket; the engine owns TLS. This class pumps both ways:
//   socket 'data'  -> session.feed()      -> session.readPlain()  -> push()
//   _write(plain)  -> session.writePlain()-> session.takeCipher() -> socket
//
// The resulting stream speaks plaintext HTTP, so both the hand-written
// HTTP/1.1 client and node:http2 (via createConnection) can sit on top.

import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { STATUS, type TlsSession } from "./engine.js";

export class TlsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TlsError";
  }
}

export class TlsDuplex extends Duplex {
  /** Resolves once the handshake completes; rejects on TLS/socket error. */
  readonly ready: Promise<void>;
  alpn = "";
  tlsVersion = "";
  verifyResult = -1;

  /** Feed bytes already read from the socket (e.g. proxy CONNECT leftover). */
  feedCipher(data: Buffer): void {
    const status = this.#session.feed(data);
    this.#flushCipher();
    this.#drainPlain();
    if (status & STATUS.HANDSHAKE_DONE) this.#handshakeDone();
    if (status & STATUS.ERROR) {
      throw new TlsError(this.#session.error() || "TLS handshake failed");
    }
  }

  #ready: PromiseWithResolvers<void>;
  #readySettled = false;
  #session: TlsSession;
  #socket: Socket;
  #destroyed = false;

  constructor(socket: Socket, session: TlsSession) {
    super();
    // Errors surface via `ready` and async iterators; this listener keeps
    // destroy(err) from becoming an unhandled 'error' event before a
    // consumer has attached its own handler.
    this.on("error", () => {});
    this.#socket = socket;
    this.#session = session;
    this.#ready = Promise.withResolvers<void>();
    this.ready = this.#ready.promise;
    this.ready.catch(() => {});

    socket.on("data", (chunk: Buffer) => {
      try {
        const status = session.feed(chunk);
        this.#flushCipher();
        this.#drainPlain();
        if (status & STATUS.HANDSHAKE_DONE) this.#handshakeDone();
        if (status & STATUS.ERROR) {
          this.#fail(new TlsError(session.error() || "TLS handshake failed"));
        }
      } catch (err) {
        this.#fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.on("end", () => {
      try {
        this.#drainPlain();
      } catch {
        /* failing below */
      }
      if (!this.#readySettled) {
        this.#fail(new TlsError("connection closed during TLS handshake"));
      } else {
        this.#finishRead();
      }
    });
    socket.on("error", (err) => {
      if (!this.#readySettled) this.#fail(err);
      else this.destroy(err);
    });

    // Initial ClientHello.
    try {
      this.#flushCipher();
    } catch (err) {
      this.#fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  #handshakeDone(): void {
    if (this.#readySettled) return;
    this.#readySettled = true;
    this.alpn = this.#session.alpn();
    this.tlsVersion = this.#session.tlsVersion();
    this.verifyResult = this.#session.verifyResult();
    this.#ready.resolve();
  }

  #fail(err: Error): void {
    if (!this.#readySettled) {
      this.#readySettled = true;
      this.#ready.reject(err);
    }
    this.destroy(err);
  }

  #finishRead(): void {
    if (!this.destroyed) this.push(null);
  }

  #flushCipher(): void {
    for (;;) {
      const pending = this.#session.pendingCipher();
      if (pending <= 0) return;
      const chunk = this.#session.takeCipher(pending);
      if (chunk.length === 0) return;
      if (!this.#socket.write(chunk)) return; // 'drain' resumes via _write path
    }
  }

  #drainPlain(): void {
    if (this.destroyed) return;
    for (;;) {
      const chunk = this.#session.readPlain(16 * 1024);
      if (chunk.length === 0) break;
      if (!this.push(Buffer.from(chunk))) break;
    }
    const status = this.#session.status();
    if (status & STATUS.EOF) this.#finishRead();
    else if (status & STATUS.ERROR) {
      this.#fail(new TlsError(this.#session.error() || "TLS error"));
    }
  }

  override _read(): void {
    try {
      this.#drainPlain();
    } catch (err) {
      this.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (err?: Error | null) => void,
  ): void {
    try {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      this.#session.writePlain(buf);
      this.#flushCipher();
      callback();
    } catch (err) {
      callback(err instanceof Error ? err : new Error(String(err)));
    }
  }

  override _final(callback: (err?: Error | null) => void): void {
    try {
      this.#session.shutdown();
      this.#flushCipher();
    } catch {
      /* best effort */
    }
    this.#socket.end();
    callback();
  }

  override _destroy(err: Error | null, callback: (err?: Error | null) => void): void {
    if (!this.#destroyed) {
      this.#destroyed = true;
      try {
        this.#session.destroy();
      } catch {
        /* ignore */
      }
      this.#socket.destroy();
    }
    callback(err);
  }

  // --- net.Socket-shaped shims used by node:http2 -------------------------
  setTimeout(ms: number, callback?: () => void): this {
    this.#socket.setTimeout(ms, callback);
    return this;
  }
  setNoDelay(): this {
    this.#socket.setNoDelay(true);
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  address() {
    return this.#socket.address();
  }
  get connecting(): boolean {
    return this.#socket.connecting;
  }
  get encrypted(): boolean {
    return true;
  }
}

/** Plaintext passthrough for http:// URLs (tests, local servers). */
export class PlainDuplex extends Duplex {
  #socket: Socket;
  constructor(socket: Socket) {
    super();
    this.on("error", () => {});
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) socket.pause();
    });
    socket.on("end", () => this.push(null));
    socket.on("error", (err) => this.destroy(err));
  }
  override _read(): void {
    this.#socket.resume();
  }
  override _write(
    chunk: Buffer | string,
    _e: BufferEncoding,
    cb: (e?: Error | null) => void,
  ): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    this.#socket.write(buf, () => cb());
  }
  override _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
    this.#socket.destroy();
    cb(err);
  }
  setTimeout(ms: number, callback?: () => void): this {
    this.#socket.setTimeout(ms, callback);
    return this;
  }
  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  address() {
    return this.#socket.address();
  }
}
