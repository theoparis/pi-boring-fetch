import { rm } from "node:fs/promises";
import { $ } from "bun";

await rm("dist", { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: ["src/index.ts"],
  outdir: "dist",
  target: "node",
  format: "esm",
  sourcemap: "none",
  dts: true,
  external: ["defuddle", "defuddle/node", "linkedom", "node:http2"],
});

if (!result.success) {
  console.error("Build failed:", result.logs);
  process.exit(1);
}

await $`bunx tsc --declaration --emitDeclarationOnly --outDir dist`;
