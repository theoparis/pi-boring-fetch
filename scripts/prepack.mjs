#!/usr/bin/env bun
// npm prepack hook: build the TS bundle and verify publish artifacts exist.
// The WASM backend is required (it is the only backend);
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check-only");

if (!checkOnly) {
  const r = spawnSync(process.execPath, ["build.ts"], {
    stdio: "inherit",
    cwd: root,
    shell: process.platform === "win32",
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const required = [
  join(root, "dist", "index.js"),
  join(root, "wasm", "bfcore.mjs"),
  join(root, "wasm", "bfcore.wasm"),
  join(root, "LICENSE"),
  join(root, "README.md"),
];
const missing = required.filter((p) => !existsSync(p));
if (missing.length > 0) {
  console.error(
    "prepack: missing publish artifacts:\n" +
      missing.map((p) => `  - ${p}`).join("\n") +
      "\nRun `bun run build:wasm` before publishing.",
  );
  process.exit(1);
}
console.log(
  "prepack: artifacts OK (dist/, wasm/).",
);
