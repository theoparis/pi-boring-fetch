#!/usr/bin/env node
// Build the WebAssembly backend (build-wasm/bfcore.{mjs,wasm}) with
// Emscripten and copy it to wasm/. Requires emsdk: either `emcc` on PATH or
// EMSDK pointing at an emsdk checkout (scripts source emsdk_env itself via
// the toolchain file path; PATH is augmented when EMSDK is set).
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const buildDir = join(root, "build-wasm");
const outDir = join(root, "wasm");

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", cwd: root, ...opts });
  if (r.status !== 0) {
    console.error(`build-wasm: ${cmd} ${args.join(" ")} failed (exit ${r.status})`);
    process.exit(r.status ?? 1);
  }
}

let toolchain = process.env.EMSCRIPTEN_TOOLCHAIN_FILE;
let env = { ...process.env };
if (!toolchain) {
  const emsdk = process.env.EMSDK;
  if (emsdk) {
    toolchain = join(
      emsdk,
      "upstream",
      "emscripten",
      "cmake",
      "Modules",
      "Platform",
      "Emscripten.cmake",
    );
    env.PATH = `${join(emsdk, "upstream", "emscripten")}:${join(emsdk, "upstream", "bin")}:${env.PATH ?? ""}`;
    env.EMSCRIPTEN = join(emsdk, "upstream", "emscripten");
  } else {
    const probe = spawnSync("emcc", ["--version"], { encoding: "utf8" });
    if (probe.status !== 0) {
      console.error(
        "build-wasm: emcc not found. Install emsdk (https://emscripten.org/docs/getting_started/downloads.html) " +
          "and either put emcc on PATH or set EMSDK=/path/to/emsdk.",
      );
      process.exit(1);
    }
    // emcc is typically <emsdk>/upstream/emscripten/emcc
    const emccPath = spawnSync("which", ["emcc"], { encoding: "utf8" }).stdout?.trim();
    if (emccPath) {
      const emscriptenDir = dirname(emccPath);
      toolchain = join(emscriptenDir, "cmake", "Modules", "Platform", "Emscripten.cmake");
    }
  }
}
if (!toolchain || !existsSync(toolchain)) {
  console.error(`build-wasm: Emscripten toolchain file not found: ${toolchain}`);
  process.exit(1);
}

run(
  "cmake",
  [
    "-S",
    root,
    "-B",
    buildDir,
    "-G",
    process.env.CMAKE_GENERATOR ?? "Ninja",
    "-DCMAKE_BUILD_TYPE=Release",
    `-DCMAKE_TOOLCHAIN_FILE=${toolchain}`,
  ],
  { env },
);
run("cmake", ["--build", buildDir, "-j", process.env.CMAKE_BUILD_PARALLEL ?? "4"], { env });

for (const name of ["bfcore.mjs", "bfcore.wasm"]) {
  const src = join(buildDir, name);
  if (!existsSync(src)) {
    console.error(`build-wasm: expected ${src} after build`);
    process.exit(1);
  }
  mkdirSync(outDir, { recursive: true });
  copyFileSync(src, join(outDir, name));
  console.log(`build-wasm: -> ${join(outDir, name)}`);
}
