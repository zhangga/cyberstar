import {
  DEFAULT_AI_GENERATED_TAG,
  FeishuCopilotConfigSchema,
  type FeishuCopilotConfig,
} from "../../shared/schemas.js";

export const preferenceSections = {
  strategy: "巡检策略",
  capabilities: "AI 能力",
  channels: "通道与诊断",
};
export type PreferenceSection = keyof typeof preferenceSections;
export type Patch = Partial<FeishuCopilotConfig>;
export type PreferenceIssue = {
  section: PreferenceSection;
  key: keyof Patch;
  message: string;
  index?: number;
};

export const numbers = {
  pollIntervalSeconds: ["自定义间隔（秒）", 5, 300],
  lookbackMinutes: ["回溯时长（分钟）", 5, 1440],
  maxChatsPerScan: ["单次会话上限", 1, 50],
  maxNewDraftsPerScan: ["单次新草稿上限", 1, 20],
  digestIntervalMinutes: ["汇总间隔（分钟）", 5, 720],
  draftRetentionHours: ["已发送、已处理和已忽略（小时）", 0, 720],
  pendingDraftRetentionHours: ["待确认和发送失败（小时）", 1, 720],
} as const;

const schema = FeishuCopilotConfigSchema.partial();
const time = /^([01]\d|2[0-3]):[0-5]\d$/;
function isAddress(value: string, protocols: string[]) {
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && protocols.includes(url.protocol);
  } catch {
    return false;
  }
}

// Validate the whole batch before calling the config endpoint. Never send a snapshot
// of untouched fields, which might have changed elsewhere while the user was editing.
export function preparePreferences(edits: ReadonlyMap<PreferenceSection, Patch>) {
  const payload: Patch = {};
  const issues: PreferenceIssue[] = [];
  for (const [section, patch] of edits) {
    const changes = { ...patch };
    function issue(key: keyof Patch, message: string, index?: number) {
      issues.push({ section, key, message, index });
    }
    for (const key of Object.keys(numbers) as (keyof typeof numbers)[]) {
      const value = changes[key];
      const [label, min, max] = numbers[key];
      if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
        issue(key, label + "请填写 " + min + " 到 " + max + " 之间的整数。");
      }
    }
    for (const key of ["quietWorkStart", "quietWorkEnd"] as const) {
      if (changes[key] !== undefined && !time.test(changes[key])) {
        issue(key, key === "quietWorkStart" ? "请填写工作开始时间。" : "请填写工作结束时间。");
      }
    }
    if (changes.digestTimes) {
      const times = changes.digestTimes;
      const invalid = times.findIndex((t) => !time.test(t));
      const duplicate = times.findIndex((t, i) => times.indexOf(t) !== i);
      if (!times.length || times.length > 8) issue("digestTimes", "请设置 1 至 8 个汇总时间。");
      else if (invalid !== -1) issue("digestTimes", "请补全第 " + (invalid + 1) + " 个汇总时间。", invalid);
      else if (duplicate !== -1)
        issue("digestTimes", "第 " + (duplicate + 1) + " 个汇总时间重复，请修改或删除。", duplicate);
      else changes.digestTimes = [...times].sort();
    }
    if (changes.webMessengerUrl !== undefined) {
      changes.webMessengerUrl = changes.webMessengerUrl.trim();
      if (changes.webMessengerUrl && !isAddress(changes.webMessengerUrl, ["http:", "https:"])) {
        issue("webMessengerUrl", "飞书网页版入口需填写完整的 HTTP 或 HTTPS 地址，留空使用默认地址。");
      }
    }
    if (changes.webCdpUrl !== undefined) {
      changes.webCdpUrl = changes.webCdpUrl.trim();
      if (changes.webCdpUrl && !isAddress(changes.webCdpUrl, ["http:", "https:", "ws:", "wss:"])) {
        issue("webCdpUrl", "Chrome CDP 地址需使用 HTTP、HTTPS、WS 或 WSS，留空使用独立配置。");
      }
    }
    if (changes.linkResolverDomains) {
      const domains = changes.linkResolverDomains.flatMap((s) => s.split(/[,，\s]+/)).filter(Boolean);
      changes.linkResolverDomains = [...new Set(domains)];
      if (
        domains.some((rule) => {
          const domain = rule
            .replace(/^https?:\/\//i, "")
            .split("/")[0]
            .replace(/^\*\./, "");
          return (
            !domain ||
            /[*@?#]/.test(domain) ||
            domain.startsWith(".") ||
            domain.includes("..") ||
            !isAddress("https://" + domain, ["https:"])
          );
        })
      )
        issue("linkResolverDomains", "请检查自动解析域名，例如 docs.example.com。多个域名用英文逗号分隔。");
    }
    if (changes.aiGeneratedTagText !== undefined)
      changes.aiGeneratedTagText = changes.aiGeneratedTagText.trim() || DEFAULT_AI_GENERATED_TAG;
    if (changes.systemPrompt !== undefined) changes.systemPrompt = changes.systemPrompt.trim();
    const checked = schema.safeParse(changes);
    if (!checked.success) {
      for (const error of checked.error.issues) {
        const key = error.path[0] as keyof Patch;
        if (!issues.some((i) => i.key === key)) issue(key, "请检查此项设置的格式。");
      }
    }
    Object.assign(payload, changes);
  }
  return { payload, issues };
}
