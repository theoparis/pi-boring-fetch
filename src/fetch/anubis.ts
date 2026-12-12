// Anubis (TecharoHQ) proof-of-work challenge solver.
//
// Anubis interposes "bot check" pages (like lore.kernel.org) that run a
// proof-of-work in the browser: the challenge JSON is embedded in
// <script id="anubis_challenge">, a WASM module computes
// hash(randomData || nonce) until it has `difficulty` leading zero bits,
// then the browser is redirected to the pass-challenge API which sets the
// access cookie. Instead of executing that JS pipeline, we perform it
// directly: fetch the same wasm module the challenge page ships, solve the
// PoW natively, redeem it, and hand back the cookies so the original URL
// can be re-fetched.
//
// Protocol (Anubis >= 1.18, verified against v1.28.2):
//   1. Challenge page embeds anubis_version / anubis_base_prefix /
//      anubis_challenge ({"rules":{"algorithm","difficulty"},
//      "challenge":{"id","randomData",...}}) and a verification cookie.
//   2. Worker fetches /.within.website/x/cmd/anubis/static/wasm/
//      {simd128|baseline}/{algorithm}.wasm, seeds memory at data_ptr with
//      hex-decoded randomData, calls set_data_length then
//      anubis_work(difficulty, nonce, threads); result hash is read from
//      result_hash_ptr..result_hash_size.
//   3. GET /.within.website/x/cmd/anubis/api/pass-challenge
//      ?id&response=<hex hash>&nonce&redir&elapsedTime -> 302 + access
//      cookie.

import { fetchRaw, type HeaderMap } from "./http.js";

export interface AnubisChallenge {
  basePrefix: string;
  version: string;
  algorithm: string;
  difficulty: number;
  challengeId: string;
  randomData: string;
  /** Cookie header captured from the challenge-page response. */
  challengeCookies: string;
}

export interface AnubisSolution {
  /** Cookie header (name=value pairs) to send with re-fetches. */
  cookieHeader: string;
  /** Where pass-challenge redirected us (usually the original URL). */
  redirUrl?: string;
}

const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15,
  253, 98, 11,
]);

function scriptJson(html: string, id: string): unknown {
  // linkedom-free: match the specific script block by id.
  const re = new RegExp(
    `<script[^>]*\\bid=["']${id}["'][^>]*>[\\s\\S]*?</script>`,
    "i",
  );
  const m = re.exec(html);
  if (!m) return null;
  const inner = m[0].slice(m[0].indexOf(">") + 1, -9);
  try {
    return JSON.parse(inner) as unknown;
  } catch {
    return null;
  }
}

export function parseAnubisChallenge(html: string, challengeHeaders: HeaderMap): AnubisChallenge | null {
  const challenge = scriptJson(html, "anubis_challenge") as
    | {
        rules?: { algorithm?: string; difficulty?: number };
        challenge?: { id?: string; randomData?: string };
      }
    | null
    | undefined;
  if (!challenge?.rules?.algorithm || !challenge.challenge?.id) return null;

  const version = (scriptJson(html, "anubis_version") as string | null) ?? "";
  let basePrefix = (scriptJson(html, "anubis_base_prefix") as string | null) ?? "";
  if (!basePrefix) {
    const prefix = /anubis_base_prefix["']?\s*[:=]\s*["']([^"']*)["']/.exec(html);
    basePrefix = prefix?.[1] ?? "";
  }

  return {
    basePrefix,
    version,
    algorithm: challenge.rules.algorithm,
    difficulty: challenge.rules.difficulty ?? 5,
    challengeId: challenge.challenge.id,
    randomData: challenge.challenge.randomData ?? "",
    challengeCookies: collectCookies(challengeHeaders),
  };
}

function collectCookies(headers: HeaderMap): string {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const jar = new Map<string, string>();
  for (const line of list) {
    const pair = line.split(";", 1)[0]!.trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

interface AnubisWasmExports {
  anubis_work(difficulty: number, nonce: number, threads: number): number;
  data_ptr(): number;
  result_hash_ptr(): number;
  result_hash_size(): number;
  set_data_length(len: number): void;
  memory: WebAssembly.Memory;
}

/** Runs the Anubis wasm PoW for the given challenge and returns (hash, nonce). */
async function solveWasm(
  challenge: AnubisChallenge,
  siteUrl: string,
  timeoutMs: number,
): Promise<{ hash: string; nonce: number }> {
  const variant = WebAssembly.validate(SIMD_PROBE) ? "simd128" : "baseline";
  const base = challenge.basePrefix || "";
  const cacheBuster = challenge.version ? `?cacheBuster=${encodeURIComponent(challenge.version)}` : "";
  const wasmUrl =
    `${base}/.within.website/x/cmd/anubis/static/wasm/${variant}/${challenge.algorithm}.wasm${cacheBuster}`;

  const deadline = Date.now() + Math.max(1000, timeoutMs);
  const wasmRes = await fetchRaw(new URL(wasmUrl, siteUrl), {
    timeoutMs: Math.max(1000, deadline - Date.now()),
  });
  if (wasmRes.status !== 200) {
    throw new Error(`anubis: wasm ${variant}/${challenge.algorithm}.wasm returned HTTP ${wasmRes.status}`);
  }

  const module = await WebAssembly.compile(wasmRes.body);
  const instance = await WebAssembly.instantiate(module, {
    anubis: { anubis_update_nonce: () => {} },
  });
  const exp = instance.exports as unknown as AnubisWasmExports;
  const { anubis_work, data_ptr, result_hash_ptr, result_hash_size, set_data_length, memory } = exp;

  const data = Buffer.from(challenge.randomData, "hex");
  if (data.length === 0) throw new Error("anubis: challenge has no randomData");
  const ptr = data_ptr();
  new Uint8Array(memory.buffer, ptr, data.length).set(data);
  set_data_length(data.length);
  const nonce = anubis_work(challenge.difficulty, 0, 1);
  const hashBytes = new Uint8Array(memory.buffer, result_hash_ptr(), result_hash_size());
  const hash = Buffer.from(hashBytes).toString("hex");
  return { hash, nonce };
}

export async function solveAnubis(
  challenge: AnubisChallenge,
  targetUrl: string,
  opts: { timeoutMs?: number; headers?: Record<string, string>; proxy?: URL | null } = {},
): Promise<AnubisSolution> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const started = Date.now();
  const { hash, nonce } = await solveWasm(challenge, targetUrl, timeoutMs);

  // basePrefix may be empty (challenge served from the site root), so the
  // API path must be resolved against the target URL.
  const api = new URL(
    `${challenge.basePrefix || ""}/.within.website/x/cmd/anubis/api/pass-challenge?id=${encodeURIComponent(
      challenge.challengeId,
    )}&response=${hash}&nonce=${nonce}&redir=${encodeURIComponent(targetUrl)}&elapsedTime=${
      Date.now() - started
    }`,
    targetUrl,
  );
  const res = await fetchRaw(api, {
    timeoutMs,
    headers: {
      ...opts.headers,
      ...(challenge.challengeCookies ? { cookie: challenge.challengeCookies } : {}),
      referer: targetUrl,
    },
    proxy: opts.proxy ?? null,
  });

  const cookies = collectCookies(res.headers);
  const merged = mergeCookieStrings(challenge.challengeCookies, cookies);
  const location = res.headers["location"];
  const redirUrl = typeof location === "string" ? new URL(location, api).href : undefined;
  if (!merged) {
    throw new Error(
      `anubis: pass-challenge returned HTTP ${res.status} without a cookie (challenge likely expired)`,
    );
  }
  return { cookieHeader: merged, redirUrl: redirUrl || targetUrl };
}

/** Merges two "k=v; k=v" cookie strings; later values win. */
function mergeCookieStrings(a: string, b: string): string {
  const jar = new Map<string, string>();
  for (const str of [a, b]) {
    if (!str) continue;
    for (const pair of str.split(";")) {
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}
