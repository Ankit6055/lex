// Bring-your-own-key storage. Env vars win; otherwise ~/.lex/auth.json (mode 0600).
// Keys never leave this module except as the explicit `apiKey` handed to a provider.
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { IO, ProviderId } from "./types.ts";
import { allProviders, type CustomProviderConfig, type ProviderDef } from "./providers.ts";

type AuthFile = Record<ProviderId, { type: "api_key"; key: string }>;

export interface LexConfig {
  defaultModel?: string;
  /** Extra OpenAI-compatible endpoints, e.g. { "vllm": { "baseURL": "http://box:8000/v1", "models": ["qwen3"] } } */
  providers?: Record<string, CustomProviderConfig>;
}

export class LoginCancelledError extends Error {
  override name = "LoginCancelledError";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** ~/.lex, overridable with LEX_HOME (used by tests). */
export function configDir(): string {
  return process.env.LEX_HOME || path.join(homedir(), ".lex");
}
const authPath = () => path.join(configDir(), "auth.json");

async function readJsonObject(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Reads ~/.lex/config.json (e.g. `{ "defaultModel": "gateway:openai/gpt-6.2-sol" }`). */
export async function readConfig(): Promise<LexConfig> {
  const raw = await readJsonObject(path.join(configDir(), "config.json"));
  if (!raw) return {};
  const cfg: LexConfig = {};
  if (typeof raw.defaultModel === "string") cfg.defaultModel = raw.defaultModel;
  if (isPlainObject(raw.providers)) cfg.providers = raw.providers as Record<string, CustomProviderConfig>;
  return cfg;
}

/** Merge `patch` into ~/.lex/config.json (e.g. the model you last picked, so it's the default next time). */
export async function saveConfig(patch: Partial<LexConfig>): Promise<void> {
  const file = path.join(configDir(), "config.json");
  const current = (await readJsonObject(file)) ?? {};
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify({ ...current, ...patch }, null, 2) + "\n");
}

/** Every provider: built-ins plus custom ones from config.json. */
export async function getProviders(): Promise<ProviderDef[]> {
  return allProviders((await readConfig()).providers);
}

export async function getKey(p: ProviderId): Promise<string | undefined> {
  const def = (await getProviders()).find((d) => d.id === p);
  const env = def?.env ? process.env[def.env]?.trim() : undefined;
  if (env) return env;
  const file = await readJsonObject(authPath());
  const entry = file?.[p];
  if (!isPlainObject(entry) || typeof entry.key !== "string") return undefined;
  return entry.key.trim() || undefined;
}

export async function saveKey(p: ProviderId, key: string): Promise<void> {
  const clean = key.trim();
  if (/[\r\n]/.test(clean)) throw new Error("API key cannot contain newline characters.");
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = ((await readJsonObject(authPath())) ?? {}) as AuthFile;
  file[p] = { type: "api_key", key: clean };
  await writeFile(authPath(), JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  await chmod(authPath(), 0o600); // writeFile's mode only applies on create
}

/**
 * Save a provider key. With `providerId` the provider menu is skipped; with `key` nothing is asked
 * (e.g. a key piped on stdin), so login works in scripts and non-interactive shells too.
 */
export async function login(io: IO, opts: { providerId?: string; key?: string } = {}): Promise<ProviderId> {
  const all = await getProviders();
  const keyed = all.filter((p) => p.env);
  let provider: ProviderDef | undefined;
  if (opts.providerId) {
    const wanted = opts.providerId.trim().toLowerCase();
    const matched = all.find((p) => p.id.toLowerCase() === wanted);
    if (matched && !matched.env) {
      throw new Error(`Provider "${matched.id}" is local and does not require an API key.`);
    }
    provider = matched;
    if (!provider) throw new Error(`Unknown provider "${opts.providerId}". Choose one of: ${keyed.map((p) => p.id).join(", ")}`);
  } else {
    const label = (p: ProviderDef) => `${p.label} (${p.id})`;
    const choice = await io.choose("Which provider?", keyed.map(label));
    const c = choice.trim().toLowerCase();
    if (!c) throw new LoginCancelledError("Login cancelled; nothing saved.");
    provider =
      keyed.find((p) => label(p) === choice) ??
      keyed.find((p) => p.id.toLowerCase() === c) ??
      keyed.find((p) => p.label.toLowerCase() === c) ??
      keyed.find((p) => new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(p.id.toLowerCase())}(?:[^a-z0-9]|$)`).test(c));
    if (!provider) throw new Error(`Unknown provider: ${choice.trim()}`);
  }
  const key = (opts.key ?? (await io.secret(`Paste your ${provider.env}: `))).trim();
  if (!key) throw new LoginCancelledError("No key entered; nothing saved.");
  if (/[\r\n]/.test(key)) throw new Error("API key contains newline characters; paste a single-line key.");
  await saveKey(provider.id, key);
  io.info(`Saved your ${provider.id} key to ${authPath()} (only you can read it).`);
  return provider.id;
}

/** Strip anything key-shaped from text we might print (provider errors can echo headers). */
export function redact(s: string): string {
  return s
    .replace(/\b(vck_|sk-ant-|sk-proj-|sk-svcacct-|sk-or-v1-|sk-|xai-|gsk_|hf_|nvapi-|fw_|csk-|tgp_v1_|pplx-)[A-Za-z0-9_-]{8,}/g, "$1***")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "AIza***")
    .replace(/(authorization|x-api-key|x-goog-api-key)(["']?\s*[:=]\s*["']?)(bearer\s+)?[^\s"',}]+/gi, "$1$2$3***");
}
