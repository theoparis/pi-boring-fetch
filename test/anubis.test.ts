// Anubis challenge-page parser fixtures (no network).
import { describe, expect, test } from "bun:test";
import { parseAnubisChallenge } from "../src/fetch/anubis.ts";
import type { HeaderMap } from "../src/fetch/http.ts";

const CHALLENGE_PAGE = `<!doctype html><html><head>
<script id="anubis_version" type="application/json">"v1.28.2"
</script><script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"hashx","difficulty":20},"challenge":{"issuedAt":"2026-12-12T01:05:00.61628837Z","id":"01a267c8-28c8-7461-a6b3-5a7400b08c17","randomData":"87554f7c","difficulty":20}}
</script><script id="anubis_base_prefix" type="application/json">""
</script></head><body id="top"><main><h1 id="title">Making sure you're not a bot!</h1></main></body></html>`;

describe("anubis challenge parser", () => {
  test("extracts challenge fields", () => {
    const challenge = parseAnubisChallenge(CHALLENGE_PAGE, {
      "set-cookie": ["techaro.lol-anubis-cookie-verification=abc123; Path=/; Secure"],
    } satisfies HeaderMap);
    expect(challenge).not.toBeNull();
    expect(challenge!.algorithm).toBe("hashx");
    expect(challenge!.difficulty).toBe(20);
    expect(challenge!.challengeId).toBe("01a267c8-28c8-7461-a6b3-5a7400b08c17");
    expect(challenge!.randomData).toBe("87554f7c");
    expect(challenge!.version).toBe("v1.28.2");
    expect(challenge!.basePrefix).toBe("");
    expect(challenge!.challengeCookies).toContain("techaro.lol-anubis-cookie-verification=abc123");
  });

  test("returns null for ordinary pages", () => {
    expect(parseAnubisChallenge("<html><body>hi</body></html>", {})).toBeNull();
  });
});
