import type { KnowledgeReply, MemoryRecord } from "../../shared/schemas.js";
import type { Storage } from "../storage.js";
import { redactSecrets } from "./security.js";

type Command =
  | { kind: "remember" | "update" | "address"; name: string; value: string }
  | { kind: "query"; name: string }
  | { kind: "forget"; name: string }
  | { kind: "invalid"; message: string };

const usage = "请写成「记住：术语 是 含义」「查询：术语」「更新：术语 改为 新含义」或「忘记：术语」。";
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
  const value = item.title + "\n" + item.content;
  if (redactSecrets(value) !== value || /https?:\/\/[^\s/<>]+@/i.test(value)) {
    throw new Error("检测到可能的密钥或登录凭据。请移除后再保存。");
  }
}

// Only explicit instructions can mutate the glossary. Never parse quoted chat history or model output.
export function parseKnowledgeCommand(text: string, allowDefinition = false): Command | null {
  const input = text.trim();
  const match = input.match(/^(?:请)?(?:帮我)?(记住|查询|更新|忘记)\s*[:：]\s*([\s\S]*)$/)
    ?? input.match(/^(?:请)?(?:帮我)?(记住)(?:一条(?:长期)?(?:知识|记忆)[。。，,：:\s]*)?\s*([\s\S]+)$/);
  // A pasted definition counts as a save only in the dedicated glossary.
  if (!match && allowDefinition && /^.{1,64}?指的是\s*[:：]?\s*\S/.test(input) && !/(?:[?？]|什么)$/.test(input)) {
    return parseKnowledgeCommand("记住：" + input);
  }
  if (!match) return null;
  const [, verb, raw] = match;
  const body = raw.trim().replace(/[。！]+$/u, "").trim();
  const invalid: Command = { kind: "invalid", message: usage };
  if (verb === "查询" || verb === "忘记") {
    const name = verb === "查询" ? termQuestion(body) ?? body.replace(/[?？]$/, "").trim() : body;
    return validName(name) ? { kind: verb === "查询" ? "query" : "forget", name } : invalid;
  }
  const address = verb === "更新" && body.match(/^(.{1,64}?)\s*的(?:访问)?(?:入口|地址|网址|链接)\s*(?:改为|改成|更新为|换成|是|[:：])\s*(.+)$/);
  const definition = address || body.match(/^(.{1,64}?)\s*(?:指的是|指代|指向|改为|改成|更新为|是|=|:(?!\/\/)|：)\s*[:：]?\s*([\s\S]+)$/);
  if (!definition) return invalid;
  const name = definition[1].trim();
  const value = definition[2].trim()
    .replace(/(https?)\\:\/\//gi, "$1://")
    .replace(/([\p{Script=Han}])(?=https?:\/\/)/giu, "$1 ");
  if (!validName(name) || !value) return invalid;
  return { kind: address ? "address" : verb === "记住" ? "remember" : "update", name, value };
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

export function applyKnowledgeCommand(storage: Storage, command: Command, dryRun = false): KnowledgeReply {
  if (command.kind === "invalid") return { status: "error", message: command.message };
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
  if (!old && command.kind !== "remember") return missing;
  const content = command.kind === "address" && old ? replaceAddress(old.content, command.value) : command.value;
  if (old && old.content === content) return { status: "unchanged", message: "「" + old.title + "」已是这条解释。", item: old };
  if (old && command.kind === "remember") {
    return { status: "error", message: "「" + old.title + "」已有其他解释。请先查询，确认后用「更新：" + old.title + " 改为 …」。" };
  }
  const fields = { title: name, content, contactName: "", chatId: "", chatName: "" };
  validateTerm(fields);
  if (dryRun) return { status: "preview", message: "演练，未写入「" + name + "」。" };
  const item = old ? storage.updateMemory(old.id, { content }) : storage.insertMemory({
    ...fields, category: "term", sourceType: "manual", sourceRef: "", dueText: "", status: "open",
    importance: "normal", tags: [],
  });
  if (!item) return { status: "error", message: "该术语已变化，请刷新后重试。" };
  return {
    status: old ? "updated" : "created",
    message: (old ? "已更新「" : "已记住「") + item.title + "」\n" + item.content,
    item,
  };
}
