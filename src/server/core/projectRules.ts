import fs from "node:fs";
import path from "node:path";
import type { LocalProjectRecord, MemoryRecord } from "../../shared/schemas.js";
import { isSensitivePath, redactSecrets, resolveSafePathInsideRoot } from "./security.js";

// Rules are ordinary, archivable memories. The title contains alternative keywords
// separated by 、 and the content is a project name followed by an optional relative path.
export function parseProjectRule(text: string) {
  if (text.length > 512) return null;
  const line = text.replace(/\s+/g, " ").replace(/(?:→|->) *(?=(?:优先|默认|先)?(?:查|看|定位|搜索|检索))/, "");
  // Both "配置表问题优先在 Client/DataSrc 里查" and "配置表问题优先查 Client/DataSrc".
  const match = line.match(/^(.+)(?:在|到|去|从) *(.+?) *(?:里|下|中|内)? *(?:排查|定位|查看|查找|查|搜索|检索|找|看)$/u)
    ?? line.match(/^(.+?)(?:定位到?|→|->) *(.+)$/u)
    ?? line.match(/^(.+?)(?:查找|查看|查阅|查询|查|看|搜索|检索|排查|去) *(.+)$/u);
  if (!match) return null;
  const trigger = match[1].replace(/[,，]? *(?:请)?(?:优先|默认|先)? *$/, "").trim();
  if (/[是=：:]|(?:不|不要|不用|别|禁止)$/.test(trigger)) return null;
  const subject = trigger.replace(/^(?:我希望)?(?:以后|今后)?(?:遇到|关于|涉及|针对|当)?/, "")
    .replace(/(?:的)?(?:相关)?(?:的)?(?:问题|需求|报错|异常)?(?:时|的时候)?$/u, "").trim();
  const rawTarget = match[2].trim();
  if (!/(?:工程|项目|仓库|目录|文件夹)$|[/\\]|下的/.test(rawTarget) &&
      !/(?:优先|默认|定位|→|->|问题先)/.test(text)) return null;
  const title = [...new Set(subject.split(/\s*(?:、|，|,|以及|及|和|或|与|\/|&)\s*/).map(s => s.trim()))].join("、");
  const content = rawTarget.replace(/\\/g, "/")
    .replace(/^([^/]+?)\s*(?:工程|项目|仓库)?\s*(?:下的?|中的|内的)\s*\/?/, "$1/")
    .replace(/\s*(?:工程|项目|仓库|目录|文件夹)$/, "")
    .replace(/\s*(?:工程|项目|仓库)\s*(?=\/)/, "").trim();
  return { category: "project_rule" as const, title, content };
}

export function validateProjectRule(item: Pick<MemoryRecord, "title" | "content" | "chatId" | "chatName" | "contactName" | "sourceType">) {
  if (item.sourceType !== "manual" || item.chatId || item.chatName || item.contactName) {
    throw new Error("工程定位规则只能由本人手动设置，不能关联联系人或群。");
  }
  if (item.title.length > 160 || item.title.split("、").some(k =>
    !/^[\p{Script=Han}a-zA-Z0-9][\p{Script=Han}a-zA-Z0-9 ._+#-]{1,63}$/u.test(k) || k.trim() !== k)) {
    throw new Error("请用 2–64 个字符的关键词描述问题，多个关键词用「、」分隔。");
  }
  if (item.content.length > 240 || item.content.split("/").some(part =>
    !/^[\p{Script=Han}a-zA-Z0-9_-][\p{Script=Han}a-zA-Z0-9 ._+#-]*$/u.test(part) || /[. ]$/.test(part)) ||
    isSensitivePath(item.content) || redactSecrets(item.content) !== item.content || redactSecrets(item.title) !== item.title) {
    throw new Error("请使用工程名或工程内的相对目录，例如 Client 或 Client/DataSrc。不能使用绝对路径、上级目录或敏感路径。");
  }
}

export function resolveRuleTarget(projects: LocalProjectRecord[], target: string) {
  const [name, ...segments] = target.split("/");
  const exact = projects.filter(p => p.name.toLowerCase() === name.toLowerCase());
  const candidates = exact.length ? exact : projects.filter(p => path.basename(p.rootPath).toLowerCase() === name.toLowerCase());
  if (candidates.length !== 1 || !candidates[0].enabled) return undefined;
  const project = candidates[0];
  const directory = segments.join("/");
  const dir = path.resolve(project.rootPath, directory);
  try {
    if (!resolveSafePathInsideRoot(project.rootPath, dir).ok || !fs.statSync(dir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return { project, directory };
}

function mentions(text: string, keyword: string) {
  const word = keyword.toLowerCase();
  let i = text.indexOf(word);
  while (i >= 0) {
    const left = /^[a-z0-9_]/.test(word) && /[a-z0-9_]/.test(text[i - 1] ?? "");
    // An engine version such as UE5 is a match for UE. "queue" and "Vue" are not.
    const suffix = text.slice(i + word.length);
    const right = /[a-z0-9_]$/.test(word) && /^[a-z0-9_]/.test(suffix) && !(/^[a-z]+$/.test(word) && /^\d+(?![a-z0-9_])/.test(suffix));
    if (!left && !right) return true;
    i = text.indexOf(word, i + 1);
  }
  return false;
}

export function matchProjectRules(projects: LocalProjectRecord[], rules: MemoryRecord[], message: string) {
  const text = message.toLowerCase();
  const matches = new Map<number, NonNullable<LocalProjectRecord["lookupRule"]>>();
  for (const rule of rules) {
    const keyword = rule.title.split("、").filter(k => mentions(text, k)).sort((a, b) => b.length - a.length)[0];
    if (!keyword) continue;
    const target = resolveRuleTarget(projects, rule.content);
    if (!target) continue;
    const { project, directory } = target;
    const previous = matches.get(project.id);
    if (!previous || (directory && !previous.directory) ||
        (Boolean(directory) === Boolean(previous.directory) && keyword.length > previous.keyword.length)) {
      matches.set(project.id, { keyword, directory });
    }
  }
  return matches;
}

export function lookupHint(project: LocalProjectRecord) {
  const rule = project.lookupRule;
  if (!rule) return "";
  return "工程定位规则命中「" + rule.keyword + "」，优先查找 " + project.name + (rule.directory ? "/" + rule.directory : "");
}
