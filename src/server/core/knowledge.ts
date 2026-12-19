import type { KnowledgeReply, MemoryRecord } from "../../shared/schemas.js";
import type { Storage } from "../storage.js";
import { parseProjectRule, resolveRuleTarget, validateProjectRule } from "./projectRules.js";
import { redactSecrets } from "./security.js";

const labels = { term: "术语", project_rule: "工程定位规则", fact: "项目事实", preference: "个人偏好" };
type Entry = { category: keyof typeof labels; title: string; content: string };
type Command =
  | { kind: "remember"; entries: Entry[] }
  | { kind: "update" | "address"; name: string; value: string }
  | { kind: "query"; name: string }
  | { kind: "forget"; name: string }
  | { kind: "invalid"; message: string };

const usage = "试试「记住：星桥 是发布平台」「记住：项目使用 UE5」「记住：我喜欢简短回复」或「记住：配置表问题优先查 Client/DataSrc」。术语还可用「查询：术语」「更新：术语 改为 新含义」「忘记：术语」。";
const validName = (name: string) => /^[\p{Script=Han}a-zA-Z0-9][\p{Script=Han}a-zA-Z0-9 ._+#/-]{0,63}$/u.test(name);
const question = /^(.{1,64}?)\s*(?:是什么|是什么意思|指的?是?什么|的?含义|的?(?:地址|网址|入口|链接)(?:是什么|在哪[里儿]?|发我(?:一下)?)?)[?？。]*$/;

export function termQuestion(text: string): string | undefined {
  const name = text.trim().match(question)?.[1].trim();
  return name && validName(name) ? name : undefined;
}

export function validateTerm(item: Pick<MemoryRecord, "title" | "content" | "chatId" | "chatName" | "contactName">): void {
  if (!validName(item.title.trim())) throw new Error("术语名限 1–64 个字符，支持中英文、数字、空格和 . _ + # / -");
  if (!item.content.trim() || item.content.trim().length > 1000) throw new Error("请填写 1–1000 个字符的术语解释。");
  if (item.chatId || item.chatName || item.contactName) throw new Error("术语跨会话使用，请清空关联联系人和群。");
  if (hasSecrets(item.title + "\n" + item.content)) throw new Error(secretWarning);
}

const secretWarning = "检测到可能的密钥或登录凭据。请移除后再保存。";
const hasSecrets = (text: string) => redactSecrets(text) !== text || /https?:\/\/[^\s/<>]+@/i.test(text);

const definitionPattern = /^(.{1,64}?)\s*(?:指的是|指代|指向|改为|改成|更新为|是|=|:(?!\/\/)|：)\s*[:：]?\s*([\s\S]+)$/;
const cleanDefinition = (value: string) => value.trim()
  .replace(/(https?)\\:\/\//gi, "$1://")
  .replace(/([\p{Script=Han}])(?=https?:\/\/)/giu, "$1 ");

function isPreference(text: string) {
  return /^我(?:的偏好是|更?喜欢|更?偏好|习惯|希望|倾向于?|不喜欢|不希望|要求)/.test(text) ||
    /^(?:以后|今后|下次|平时|默认|请)?(?:回复|回答|答复|回消息|写代码|沟通|称呼)(?:我|问题|消息)?(?:时|请|尽量|要|先|用|默认|保持|简短|不要|别|只|[，,])/.test(text) ||
    /^(?:(?:以后|今后|下次|默认)(?:请|都|不要|别|优先|用|叫我)|请叫我)/.test(text);
}

function isProjectFact(text: string) {
  // "星桥 是团队使用的平台" defines 星桥. "星桥的发布分支是 main" describes an attribute.
  const definition = text.match(definitionPattern);
  if (definition) {
    return /(?:项目|工程|仓库|分支|版本|负责人|路径|目录|时间|日期|技术栈|环境|端口|配置表|发布日|截止日)(?:目前|默认|现在)?$/.test(definition[1].trim())
      && /^是/.test(text.slice(definition[1].length).trim());
  }
  return /(?:采用|使用|部署在|存放在|位于|保存在|放在|运行在|负责|依赖|基于|定于|(?:项目|工程|客户端|服务端|仓库|分支|版本|负责人|路径|目录|时间|日期|技术栈|环境|端口|配置表)(?:目前|默认|现在)?(?:为|在|用))\s*\S/.test(text) ||
    /(?:由.+负责|.+(?:上线|发布|发版|交付|开发|维护))$/.test(text);
}

function classify(text: string): Entry | null {
  const label = text.match(/^(项目事实|事实|个人偏好|偏好|工程定位规则|术语)\s*[:：]\s*/);
  const body = text.slice(label?.[0].length ?? 0).trim();
  if (!body) return null;
  const note = (category: "preference" | "fact"): Entry => ({ category, title: body.slice(0, 48), content: body });
  if (label?.[1].endsWith("偏好")) return note("preference");
  if (label?.[1].endsWith("事实")) return note("fact");
  if (label?.[1] !== "术语") {
    const preference = !label && isPreference(body);
    if (preference && !/问题.*(?:工程|仓库|目录|[/\\])/.test(body)) return note("preference");
    const rule = parseProjectRule(body);
    if (rule || label) return rule;
    if (preference) return note("preference");
    if (isProjectFact(body)) return note("fact");
  }
  const def = body.match(definitionPattern);
  if (!def || !validName(def[1].trim())) return null;
  return { category: "term", title: def[1].trim(), content: cleanDefinition(def[2]) };
}

function parseRemember(body: string): Command {
  if (body.length > 5000) return { kind: "invalid", message: "请分批发送，每次最多 5000 个字符。" };
  if (hasSecrets(body)) return { kind: "invalid", message: secretWarning };
  const parts = body.split(/[。；\r\n]+/).map(s => s.trim()).filter(Boolean);
  if (parts.length > 20) return { kind: "invalid", message: "请分批发送，每次最多 20 条。" };
  const entries = parts.map(classify);
  // Preserve a multi-sentence definition, including its explanation and links.
  if (entries[0]?.category === "term" && entries.slice(1).every(e => !e || e.category === "term")) {
    const entry = classify(body);
    if (entry) return { kind: "remember", entries: [entry] };
  }
  if (!entries.length || !entries.every((e): e is Entry => e !== null)) return { kind: "invalid", message: usage };
  return { kind: "remember", entries };
}

// Only explicit instructions can mutate memory. Never parse quoted chat history or model output.
export function parseKnowledgeCommand(text: string, allowDefinition = false): Command | null {
  const input = text.trim();
  const match = input.match(/^(?:请)?(?:帮我)?(记住|查询|更新|忘记)\s*[:：]\s*([\s\S]*)$/)
    ?? input.match(/^(?:请)?(?:帮我)?(记住)(?:一条(?:长期)?(?:知识|记忆)[。。，,：:\s]*)?\s*([\s\S]+)$/);
  // A pasted definition counts as a save only in the dedicated glossary.
  if (!match && allowDefinition && /^.{1,64}?指的是\s*[:：]?\s*\S/.test(input) && !/(?:[?？]|什么)$/.test(input)) {
    const entry = classify("术语：" + input);
    return entry ? { kind: "remember", entries: [entry] } : { kind: "invalid", message: usage };
  }
  if (!match) return null;
  const [, verb, raw] = match;
  const body = raw.trim().replace(/[。！]+$/u, "").trim();
  const invalid: Command = { kind: "invalid", message: usage };
  if (verb === "记住") return parseRemember(body);
  if (verb === "查询" || verb === "忘记") {
    const name = verb === "查询" ? termQuestion(body) ?? body.replace(/[?？]$/, "").trim() : body;
    return validName(name) ? { kind: verb === "查询" ? "query" : "forget", name } : invalid;
  }
  const address = verb === "更新" && body.match(/^(.{1,64}?)\s*的(?:访问)?(?:入口|地址|网址|链接)\s*(?:改为|改成|更新为|换成|是|[:：])\s*(.+)$/);
  const definition = address || body.match(definitionPattern);
  if (!definition) return invalid;
  const name = definition[1].trim();
  const value = cleanDefinition(definition[2]);
  if (!validName(name) || !value) return invalid;
  return { kind: address ? "address" : "update", name, value };
}

function replaceAddress(previous: string, value: string): string {
  const url = /^https?:\/\/[^\s<>，。；！？]+$/i.test(value) && URL.canParse(value) ? new URL(value) : null;
  if (!url || url.username || url.password) throw new Error("请提供完整的 http 或 https 地址，不要包含登录凭据。");
  const links = [...previous.matchAll(/https?:\/\/[^\s<>，。；！？、（）「」)\]]+/gi)];
  if (links.length > 1) throw new Error("原解释有多个链接，请用「更新：术语 改为 完整解释」指定要保留的内容。");
  if (!links.length) return previous + "\n访问入口 " + value;
  const start = links[0].index;
  return previous.slice(0, start) + value + previous.slice(start + links[0][0].length);
}

function remember(storage: Storage, entries: Entry[], dryRun: boolean): KnowledgeReply {
  const defaults = {
    contactName: "", chatId: "", chatName: "", sourceType: "manual", sourceRef: "",
    dueText: "", status: "open", importance: "normal",
  } as const;
  const projects = entries.some(e => e.category === "project_rule") ? storage.listLocalProjects() : [];
  const pending: Entry[] = [];
  const existing: MemoryRecord[] = [];
  const lines: string[] = [];
  const mixed = entries.some(e => e.category !== entries[0].category);
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const { category, title, content } = entry;
    const named = category === "term" || category === "project_rule";
    if (category === "term") validateTerm({ ...defaults, title, content });
    else if (category === "project_rule") validateProjectRule({ ...defaults, title, content });
    else if (content.length > 1000) throw new Error("每条记忆最多 1000 个字符。");
    const key = category + ":" + (named ? title.toLowerCase() : content);
    if (seen.has(key)) {
      if (seen.get(key) !== content) throw new Error("「" + title + "」有多个不同的目标或解释，请确认后重试。");
      continue;
    }
    seen.set(key, content);
    const old = storage.getActiveKnowledge(category, title, named ? undefined : content);
    if (old && old.content !== content) {
      throw new Error(category === "term"
        ? "「" + old.title + "」已有其他解释。请先查询，确认后用「更新：" + old.title + " 改为 …」。"
        : "「" + old.title + "」已有定位规则，请到「数字记忆 → 工程定位规则」编辑或归档原规则。");
    }
    if (old) existing.push(old);
    else pending.push(entry);
    const target = category === "project_rule" && !resolveRuleTarget(projects, content)
      ? "（待生效，请检查工程是否已登记、已启用且名称唯一，目录是否可用）" : "";
    lines.push((mixed ? "【" + labels[category] + "】" : "") + (named ? title + " → " : "") + content + target + (old ? "（已存在）" : ""));
  }
  const label = mixed ? "记忆" : labels[entries[0].category];
  const status = !pending.length ? "unchanged" : dryRun ? "preview" : "created";
  const items = [...existing];
  if (status === "created") items.unshift(...storage.insertMemories(pending.map(e => ({ ...defaults, ...e, tags: [] }))));
  if (entries.length === 1 && entries[0].category === "term") {
    const { title, content } = entries[0];
    const message = status === "created" ? "已记住「" + title + "」\n" + content
      : status === "unchanged" ? "「" + title + "」已是这条解释。" : "演练，未写入「" + title + "」。";
    return { status, message, item: items[0] };
  }
  const header = status === "unchanged" ? "已存在，未重复写入" :
    (dryRun ? "演练，未写入 " : "已记住 ") + pending.length + " 条" + label;
  return { status, message: [header, ...lines].join("\n"), item: items[0], items };
}

export function applyKnowledgeCommand(storage: Storage, command: Command, dryRun = false): KnowledgeReply {
  if (command.kind === "invalid") return { status: "error", message: command.message };
  if (command.kind === "remember") return remember(storage, command.entries, dryRun);
  const { name } = command;
  const old = storage.getActiveTerm(name);
  const missing: KnowledgeReply = { status: "error", message: "术语库中没有「" + name + "」。可以先用「记住：" + name + " 是 …」添加。" };
  if (command.kind === "query") {
    return old ? { status: "found", message: old.title + "｜" + old.content, item: old } : missing;
  }
  if (command.kind === "forget") {
    if (!old) return missing;
    if (dryRun) return { status: "preview", message: "演练，未删除「" + old.title + "」。" };
    if (!storage.deleteMemory(old.id)) return missing;
    return { status: "forgotten", message: "已从术语库删除「" + old.title + "」。" };
  }
  if (!old) return missing;
  const content = command.kind === "address" ? replaceAddress(old.content, command.value) : command.value;
  if (old.content === content) return { status: "unchanged", message: "「" + old.title + "」已是这条解释。", item: old };
  const fields = { title: name, content, contactName: "", chatId: "", chatName: "" };
  validateTerm(fields);
  if (dryRun) return { status: "preview", message: "演练，未写入「" + name + "」。" };
  const item = storage.updateMemory(old.id, { content });
  if (!item) return { status: "error", message: "该术语已变化，请刷新后重试。" };
  return {
    status: "updated",
    message: "已更新「" + item.title + "」\n" + item.content,
    item,
  };
}
