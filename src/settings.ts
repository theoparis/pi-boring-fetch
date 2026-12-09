// Settings from ~/.pi/agent/settings.json and <cwd>/.pi/settings.json
// (project overrides global). Keys: boringFetch* primary, smartFetch* and
// webFetch* accepted as aliases for pi-smart-fetch compatibility.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FetchFormat } from "./fetch/smart.js";

export interface BoringFetchSettings {
  defaultFormat?: FetchFormat;
  defaultMaxChars?: number;
  defaultTimeoutMs?: number;
  defaultRemoveImages?: boolean;
  defaultBatchConcurrency?: number;
  tempDir?: string;
  verify?: boolean;
  defaultJs?: boolean;
}

type RawSettings = Record<string, unknown>;

function readJson(path: string): RawSettings {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed !== null && typeof parsed === "object") return parsed as RawSettings;
  } catch {
    /* absent or malformed: defaults apply */
  }
  return {};
}

function pick<T>(
  merged: RawSettings,
  names: string[],
  check: (v: unknown) => v is T,
): T | undefined {
  for (const name of names) {
    const v = merged[name];
    if (check(v)) return v;
  }
  return undefined;
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isString = (v: unknown): v is string => typeof v === "string";
const FORMATS: FetchFormat[] = ["markdown", "html", "text", "json", "raw"];
const isFormat = (v: unknown): v is FetchFormat =>
  typeof v === "string" && (FORMATS as string[]).includes(v);

export function readSettings(cwd: string): BoringFetchSettings {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const global = readJson(join(agentDir, "settings.json"));
  const project = readJson(join(cwd, ".pi", "settings.json"));
  const from = (suffix: string): string[] => [
    `boringFetch${suffix}`,
    `smartFetch${suffix}`,
    `webFetch${suffix}`,
  ];
  // Project wins per-key, but an alias in project should beat a primary in
  // global: check project first, then global, per alias group.
  const lookup = <T>(suffix: string, check: (v: unknown) => v is T): T | undefined => {
    for (const source of [project, global]) {
      const hit = pick(source, from(suffix), check);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
  return {
    defaultFormat: lookup("DefaultFormat", isFormat),
    defaultMaxChars: lookup("DefaultMaxChars", isNumber),
    defaultTimeoutMs: lookup("DefaultTimeoutMs", isNumber),
    defaultRemoveImages: lookup("DefaultRemoveImages", isBool),
    defaultBatchConcurrency: lookup("DefaultBatchConcurrency", isNumber),
    tempDir: lookup("TempDir", isString),
    verify: lookup("Verify", isBool),
    defaultJs: lookup("Js", isBool),
  };
}
