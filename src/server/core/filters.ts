import type {
  FilterConfig,
  FilterDecision,
  NotificationEvent,
} from "../../shared/schemas.js";

function findMatch(text: string, terms: string[]): string | null {
  const lower = text.toLowerCase();
  for (const raw of terms) {
    const term = raw.trim();
    if (term && lower.includes(term.toLowerCase())) {
      return term;
    }
  }
  return null;
}

function parseMinutes(hhmm: string, fallbackMinutes: number): number {
  const parts = hhmm.trim().split(":");
  if (parts.length !== 2) return fallbackMinutes;
  const h = Number.parseInt(parts[0], 10);
  const m = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return fallbackMinutes;
  }
  return h * 60 + m;
}

export function isInQuietHours(cfg: FilterConfig, now: Date = new Date()): boolean {
  if (!cfg.quietHoursEnabled) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  const start = parseMinutes(cfg.quietStart, 23 * 60);
  const end = parseMinutes(cfg.quietEnd, 8 * 60);

  if (start === end) return false;
  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight span, e.g. 23:00 -> 08:00
  return current >= start || current < end;
}

export function evaluateRules(
  event: NotificationEvent,
  cfg: FilterConfig,
  now: Date = new Date(),
): FilterDecision {
  const senderText = `${event.sender} ${event.subtitle}`.trim();
  const bodyText = event.body.trim();

  // 1. Blacklist always blocks
  const blackHit = findMatch(senderText, cfg.blacklistSenders);
  if (blackHit) {
    return {
      shouldForward: false,
      urgency: "low",
      reason: `命中黑名单联系人/群：${blackHit}`,
      bypassAi: false,
    };
  }

  const urgentHit = findMatch(bodyText, cfg.urgentKeywords);
  const whiteHit = findMatch(senderText, cfg.whitelistSenders);

  // 2. Whitelist passes and bypasses quiet hours / AI skip
  if (whiteHit) {
    return {
      shouldForward: true,
      urgency: urgentHit ? "high" : "normal",
      reason: urgentHit
        ? `白名单（${whiteHit}）+ 紧急词（${urgentHit}）`
        : `命中白名单：${whiteHit}`,
      bypassAi: true,
    };
  }

  // 3. Whitelist-only mode blocks everyone else
  if (cfg.whitelistOnly) {
    return {
      shouldForward: false,
      urgency: "low",
      reason: "已开启仅转发白名单模式，未命中白名单",
      bypassAi: false,
    };
  }

  // 4. Urgent keywords override muted keywords & quiet hours
  if (urgentHit) {
    return {
      shouldForward: true,
      urgency: "high",
      reason: `命中紧急关键词：${urgentHit}`,
      bypassAi: true,
    };
  }

  // 5. Muted keywords filter noise
  const mutedHit = findMatch(bodyText, cfg.mutedKeywords);
  if (mutedHit) {
    return {
      shouldForward: false,
      urgency: "low",
      reason: `命中屏蔽词：${mutedHit}`,
      bypassAi: false,
    };
  }

  // 6. Quiet hours suppress non-urgent normal messages
  if (isInQuietHours(cfg, now)) {
    return {
      shouldForward: false,
      urgency: "low",
      reason: `当前处于免打扰时段（${cfg.quietStart}–${cfg.quietEnd}）`,
      bypassAi: false,
    };
  }

  return {
    shouldForward: true,
    urgency: "normal",
    reason: "规则放行",
    bypassAi: false,
  };
}

export function buildDisplayBody(
  event: NotificationEvent,
  cfg: FilterConfig,
  aiSummary = "",
): string {
  if (!cfg.privacyMask) return event.body;
  if (aiSummary) {
    return `（隐私脱敏已开启，仅展示摘要）${aiSummary}`;
  }
  return "（隐私脱敏已开启：收到 1 条新消息，请回微信查看原文）";
}
