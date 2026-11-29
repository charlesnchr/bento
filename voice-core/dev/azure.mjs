// Azure OpenAI GPT-Live credential lookup for the dev server: reads the resource endpoint and key
// from existing local config without copying secrets. Never logs or returns secrets to browsers.

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { envFile } from "./google.mjs";

const HERMES_KEY_FIELDS = new Set(["key_env", "api_key_env", "keyEnv", "apiKeyEnv"]);

/** Scans `~/.hermes/config.yaml` for key-env field names beside a matching endpoint host (same logic as helper/azure_live.py). */
export function hermesKeyNames(endpoint, yamlText) {
  let host = "";
  try { host = new URL(endpoint).hostname.toLowerCase(); } catch { return []; }
  if (!host || !yamlText) return [];
  const lines = yamlText.split("\n").map((raw) => {
    if (raw.trimStart().startsWith("#")) return null;
    const m = raw.match(/^(\s*)(-\s+)?([A-Za-z_]+):\s*["']?([^"'\s#]*)/);
    if (!m) return null;
    return { indent: m[1].length + (m[2]?.length ?? 0), listStart: Boolean(m[2]), key: m[3], val: m[4] };
  });
  const names = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !["base_url", "endpoint", "url"].includes(line.key)) continue;
    let lineHost = "";
    try { lineHost = new URL(line.val).hostname.toLowerCase(); } catch { continue; }
    if (lineHost !== host) continue;
    const level = line.indent;
    const siblings = [line];
    for (let j = i - 1; !line.listStart && j >= 0; j--) {
      const prev = lines[j];
      if (!prev) continue;
      if (prev.indent < level) break;
      if (prev.indent === level) {
        siblings.push(prev);
        if (prev.listStart) break;
      }
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next) continue;
      if (next.indent < level || (next.indent === level && next.listStart)) break;
      if (next.indent === level) siblings.push(next);
    }
    for (const s of siblings) {
      if (HERMES_KEY_FIELDS.has(s.key) && s.val && !names.includes(s.val)) names.push(s.val);
    }
  }
  return names;
}

/** Validates an Azure OpenAI resource origin (`https://<name>.openai.azure.com`). */
export function normalizeAzureEndpoint(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed;
  try { parsed = new URL(raw.trim().replace(/\/+$/, "")); } catch { return null; }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname.endsWith(".openai.azure.com") ||
    parsed.username || parsed.password || parsed.port ||
    (parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash
  ) {
    return null;
  }
  return `https://${parsed.hostname}`;
}

export function discoverAzureLive({
  env = process.env,
  hermesEnv = {},
  home = os.homedir(),
  runtimePath = env.BENTO_VOICE_RUNTIME || join(home, ".config/bento/voice-runtime.json"),
  probePath = join(home, ".config/bento/voice-probe.env"),
  hermesConfigPath = join(env.HERMES_HOME || join(home, ".hermes"), "config.yaml"),
} = {}) {
  const allEnv = { ...hermesEnv, ...env };

  let runtimeAzure = {};
  try {
    if (existsSync(runtimePath)) {
      const parsed = JSON.parse(readFileSync(runtimePath, "utf8"));
      if (parsed?.azure && typeof parsed.azure === "object") runtimeAzure = parsed.azure;
    }
  } catch {}

  const probeEnv = existsSync(probePath) ? envFile(probePath) : {};

  let yamlText = "";
  try { if (existsSync(hermesConfigPath)) yamlText = readFileSync(hermesConfigPath, "utf8"); } catch {}

  const explicitEndpoint = normalizeAzureEndpoint(
    env.VOICE_CORE_AZURE_ENDPOINT || env.BENTO_AZURE_ENDPOINT || env.AZURE_LIVE_ENDPOINT || "",
  );
  const runtimeEndpoint = normalizeAzureEndpoint(runtimeAzure.endpoint || "");
  const probeEndpoint = normalizeAzureEndpoint(probeEnv.VOICE_PROBE_AZURE_ENDPOINT || "");
  const resourceEndpoint = normalizeAzureEndpoint(
    allEnv.AZURE_RESOURCE_NAME ? `https://${allEnv.AZURE_RESOURCE_NAME}.openai.azure.com` : "",
  );
  const openaiEndpoint = normalizeAzureEndpoint(allEnv.AZURE_OPENAI_ENDPOINT || "");

  const endpoint = explicitEndpoint || runtimeEndpoint || probeEndpoint || resourceEndpoint || openaiEndpoint;
  if (!endpoint) return null;

  // Pair keys strictly with the chosen endpoint so an override for resource B never inherits resource A's key.
  const keyCandidates = [
    env.VOICE_CORE_AZURE_API_KEY,
    env.BENTO_AZURE_API_KEY,
    env.AZURE_LIVE_API_KEY,
    runtimeEndpoint === endpoint && runtimeAzure.api_key_env ? allEnv[runtimeAzure.api_key_env] : null,
    probeEndpoint === endpoint && probeEnv.VOICE_PROBE_AZURE_KEY_NAME ? allEnv[probeEnv.VOICE_PROBE_AZURE_KEY_NAME] : null,
    ...hermesKeyNames(endpoint, yamlText).map((n) => allEnv[n]),
    openaiEndpoint === endpoint ? allEnv.AZURE_OPENAI_API_KEY : null,
  ];
  const key = keyCandidates.find((v) => typeof v === "string" && v.length > 0 && !v.startsWith("$"));
  if (!key) return null;
  return { endpoint, key };
}
