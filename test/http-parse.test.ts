import { describe, expect, test } from "bun:test";
import { decodeChunked, parseHttpResponse } from "../src/fetch/http.ts";
import { decompressBody } from "../src/fetch/smart.ts";
import { gzipSync, brotliCompressSync } from "node:zlib";

describe("parseHttpResponse", () => {
  test("parses chunked body + headers", () => {
    const raw = Buffer.from(
      "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n" +
        "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
    );
    const res = parseHttpResponse(raw);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain");
    expect(res.body.toString()).toBe("hello world");
  });

  test("trims body to content-length", () => {
    const raw = Buffer.from("HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\n\r\nnopeEXTRA");
    const res = parseHttpResponse(raw);
    expect(res.status).toBe(404);
    expect(res.body.toString()).toBe("nope");
  });

  test("collects set-cookie as array", () => {
    const raw = Buffer.from(
      "HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nContent-Length: 0\r\n\r\n",
    );
    expect(parseHttpResponse(raw).headers["set-cookie"]).toEqual(["a=1", "b=2"]);
  });

  test("decodeChunked handles extensions + trailers", () => {
    const buf = Buffer.from("3;ext=1\r\nabc\r\n0\r\nX-Trailer: y\r\n\r\n");
    expect(decodeChunked(buf).toString()).toBe("abc");
  });
});

describe("decompressBody", () => {
  test("gzip and br round-trip, identity passthrough", () => {
    const plain = Buffer.from("hello hello hello");
    expect(decompressBody(gzipSync(plain), "gzip").equals(plain)).toBe(true);
    expect(decompressBody(brotliCompressSync(plain), "br").equals(plain)).toBe(true);
    expect(decompressBody(plain, "identity").equals(plain)).toBe(true);
    expect(decompressBody(plain, "").equals(plain)).toBe(true);
  });
});
