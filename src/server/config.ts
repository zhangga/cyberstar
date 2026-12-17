import fs from "node:fs";
import path from "node:path";
import {
  AppConfigSchema,
  DEFAULT_PENDING_DRAFT_RETENTION_HOURS,
  type AppConfig,
  type SafeAppConfig,
} from "../shared/schemas.js";
import type { Storage } from "./storage.js";
import {
  NOOP_SECRET_CIPHER,
  protectSecret,
  unprotectSecret,
  type SecretCipher,
} from "./core/secretStore.js";

const CONFIG_KV_KEY = "app_config";
const SECRET_KEEP_SENTINEL = "__KEEP_EXISTING__";

// Only migrate stored documents and backups. Editing the processed TTL alone
// must leave the user's independent pending TTL untouched.
function migrateDraftRetention(config: Record<string, unknown>): Record<string, unknown> {
  const copilot = config.feishuCopilot as Record<string, unknown> | undefined;
  if (typeof copilot?.draftRetentionHours !== "number" || copilot.pendingDraftRetentionHours !== undefined) {
    return config;
  }
  return {
    ...config,
    feishuCopilot: {
      ...copilot,
      pendingDraftRetentionHours: Math.max(DEFAULT_PENDING_DRAFT_RETENTION_HOURS, copilot.draftRetentionHours),
    },
  };
}

export function loadDotenv(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf-8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line
      .slice(eqIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function resolveDataDir(explicit?: string): string {
  if (explicit && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  const envDir = process.env.CYBERSTAR_DATA_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.resolve(process.cwd(), "data");
}

export function maskSecret(secret: string): string {
  if (!secret) return "";
  if (secret.length <= 8) return "••••";
  return `${secret.slice(0, 3)}••••${secret.slice(-3)}`;
}

function configFromEnv(): AppConfig {
  const base = AppConfigSchema.parse({});
  const env = process.env;

  if (env.CYBERSTAR_HOST) base.server.host = env.CYBERSTAR_HOST.trim();
  if (env.CYBERSTAR_PORT) {
    const parsed = Number.parseInt(env.CYBERSTAR_PORT, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 65536) {
      base.server.port = parsed;
    }
  }

  if (env.CYBERSTAR_FEISHU_DOMAIN === "feishu" || env.CYBERSTAR_FEISHU_DOMAIN === "lark") {
    base.feishu.domain = env.CYBERSTAR_FEISHU_DOMAIN;
  }
  if (env.CYBERSTAR_FEISHU_APP_ID) base.feishu.appId = env.CYBERSTAR_FEISHU_APP_ID.trim();
  if (env.CYBERSTAR_FEISHU_APP_SECRET) {
    base.feishu.appSecret = env.CYBERSTAR_FEISHU_APP_SECRET.trim();
  }
  if (env.CYBERSTAR_FEISHU_RECEIVE_ID) {
    base.feishu.receiveId = env.CYBERSTAR_FEISHU_RECEIVE_ID.trim();
  }
  if (
    env.CYBERSTAR_FEISHU_RECEIVE_ID_TYPE === "open_id" ||
    env.CYBERSTAR_FEISHU_RECEIVE_ID_TYPE === "chat_id" ||
    env.CYBERSTAR_FEISHU_RECEIVE_ID_TYPE === "user_id" ||
    env.CYBERSTAR_FEISHU_RECEIVE_ID_TYPE === "email"
  ) {
    base.feishu.receiveIdType = env.CYBERSTAR_FEISHU_RECEIVE_ID_TYPE;
  }

  if (env.CYBERSTAR_AI_ENABLED) {
    base.ai.enabled = ["1", "true", "yes", "on"].includes(
      env.CYBERSTAR_AI_ENABLED.trim().toLowerCase(),
    );
  }
  if (env.CYBERSTAR_AI_BASE_URL) {
    base.ai.baseUrl = env.CYBERSTAR_AI_BASE_URL.trim().replace(/\/+$/, "");
  }
  if (env.CYBERSTAR_AI_API_KEY) base.ai.apiKey = env.CYBERSTAR_AI_API_KEY.trim();
  if (env.CYBERSTAR_AI_MODEL) base.ai.model = env.CYBERSTAR_AI_MODEL.trim();

  return base;
}

export class ConfigManager {
  private storage: Storage;
  private secretCipher: SecretCipher;
  private current: AppConfig;

  constructor(storage: Storage, secretCipher: SecretCipher = NOOP_SECRET_CIPHER) {
    this.storage = storage;
    this.secretCipher = secretCipher;
    this.current = this.loadInitial();
  }

  private serializeForStorage(cfg: AppConfig): AppConfig {
    const copy = structuredClone(cfg);
    copy.feishu.appSecret = protectSecret(copy.feishu.appSecret, this.secretCipher);
    copy.ai.apiKey = protectSecret(copy.ai.apiKey, this.secretCipher);
    return copy;
  }

  private loadInitial(): AppConfig {
    const envCfg = configFromEnv();
    const saved = this.storage.getKv<Record<string, unknown>>(CONFIG_KV_KEY);
    if (!saved || typeof saved !== "object") {
      this.storage.setKv(CONFIG_KV_KEY, this.serializeForStorage(envCfg));
      return envCfg;
    }

    const parsed = AppConfigSchema.safeParse(migrateDraftRetention(saved));
    const merged = parsed.success ? parsed.data : envCfg;
    if (!parsed.success) {
      console.warn(
        "[CyberStar] 已保存配置校验失败，已回退为默认/环境配置：",
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      );
    }

    // Transparently decrypt OS-protected secrets (or safely clear undecryptable enc:v1: blobs)
    const rawAppSecret = merged.feishu.appSecret;
    const rawApiKey = merged.ai.apiKey;
    const decAppSecret = unprotectSecret(rawAppSecret, this.secretCipher);
    const decApiKey = unprotectSecret(rawApiKey, this.secretCipher);
    merged.feishu.appSecret = decAppSecret.value;
    merged.ai.apiKey = decApiKey.value;

    if (!merged.feishu.appId && envCfg.feishu.appId) merged.feishu.appId = envCfg.feishu.appId;
    if (!merged.feishu.appSecret && envCfg.feishu.appSecret) {
      merged.feishu.appSecret = envCfg.feishu.appSecret;
    }
    if (!merged.feishu.receiveId && envCfg.feishu.receiveId) {
      merged.feishu.receiveId = envCfg.feishu.receiveId;
    }
    if (!merged.ai.apiKey && envCfg.ai.apiKey) merged.ai.apiKey = envCfg.ai.apiKey;

    // Auto-upgrade legacy plaintext secrets on disk when OS encryption becomes available
    if (
      this.secretCipher.available &&
      ((merged.feishu.appSecret && !decAppSecret.wasEncrypted) ||
        (merged.ai.apiKey && !decApiKey.wasEncrypted))
    ) {
      this.storage.setKv(CONFIG_KV_KEY, this.serializeForStorage(merged));
    }

    return merged;
  }

  get config(): AppConfig {
    return this.current;
  }

  save(next: AppConfig): AppConfig {
    const validated = AppConfigSchema.parse(next);
    this.current = validated;
    this.storage.setKv(CONFIG_KV_KEY, this.serializeForStorage(validated));
    return validated;
  }

  exportSanitizedConfig(): Omit<AppConfig, "feishu" | "ai"> & {
    feishu: Omit<AppConfig["feishu"], "appSecret"> & { appSecret: "" };
    ai: Omit<AppConfig["ai"], "apiKey"> & { apiKey: "" };
  } {
    const clone = structuredClone(this.current);
    return {
      ...clone,
      feishu: { ...clone.feishu, appSecret: "" },
      ai: { ...clone.ai, apiKey: "" },
    };
  }

  restoreFromBackup(config: Record<string, unknown>): AppConfig {
    return this.updateFromPatch(migrateDraftRetention(config));
  }

  updateFromPatch(patch: Record<string, unknown>): AppConfig {
    const draft = structuredClone(this.current) as Record<string, Record<string, unknown>>;
    const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

    for (const [section, values] of Object.entries(patch)) {
      if (
        FORBIDDEN_KEYS.has(section) ||
        !Object.hasOwn(draft, section) ||
        !values ||
        typeof values !== "object" ||
        Array.isArray(values)
      ) {
        continue;
      }
      for (const [key, val] of Object.entries(values as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(key) || !Object.hasOwn(draft[section], key)) {
          continue;
        }
        if (section === "feishu" && key === "appSecret") {
          if (val === "" || val === null || val === undefined || val === SECRET_KEEP_SENTINEL) {
            continue;
          }
        }
        if (section === "ai" && key === "apiKey") {
          if (val === "" || val === null || val === undefined || val === SECRET_KEEP_SENTINEL) {
            continue;
          }
        }
        draft[section][key] = val;
      }
    }

    return this.save(AppConfigSchema.parse(draft));
  }

  toSafeConfig(): SafeAppConfig {
    const clone = structuredClone(this.current);
    const appSecret = clone.feishu.appSecret;
    const apiKey = clone.ai.apiKey;

    return {
      ...clone,
      feishu: {
        ...clone.feishu,
        appSecret: "",
        hasAppSecret: Boolean(appSecret),
        appSecretPreview: maskSecret(appSecret),
      },
      ai: {
        ...clone.ai,
        apiKey: "",
        hasApiKey: Boolean(apiKey),
        apiKeyPreview: maskSecret(apiKey),
      },
    };
  }
}
