import dns from "node:dns";
import type { LookupFunction } from "node:net";
import { Parser } from "htmlparser2";
import ipaddr from "ipaddr.js";
import { Agent } from "undici";
import type { ResolvedLinkSummary } from "../../shared/schemas.js";
import type { ClassifiedLink } from "./linkResolver.js";
import { redactSecrets } from "./security.js";

export function xPost(url: URL) {
  if (url.port || !/^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/i.test(url.hostname)) return;
  const match = /^\/(i\/web|[a-z0-9_]{1,15})\/status\/(\d{1,20})(?:\/(?:photo|video)\/\d+)?\/?$/i.exec(url.pathname);
  if (match) return { id: match[2], url: `https://twitter.com/${match[1]}/status/${match[2]}` };
}

// Literal IPs bypass the connector's DNS hook. Only accept qualified DNS names
// and normal web ports. Enterprise resources require their own explicit routing.
export function isPublicPage(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
      !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(host) ||
      /(?:^|\.)(?:localhost|local|lan|internal|home|corp|bytedance\.net|byted\.org|bytedance\.com|feishu\.cn|feishu\.net|larkoffice\.com|larksuite\.com)$/.test(host)) return false;
  // Avoid following common account actions or signed login links from a chat.
  return !/\b(?:logout|logoff|signout|unsubscribe|reset-password|oauth2?|authorize|magic-link)\b/i.test(url.pathname) &&
    !Array.from(url.searchParams.keys()).some(k => /^(?:access_token|refresh_token|auth|password|secret|api_key|token)$/i.test(k));
}

// Check the actual addresses used for the connection, without a second DNS lookup.
const publicLookup: LookupFunction = (host, options, done) => {
  dns.lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return done(error, "");
    if (!addresses.length || addresses.some(({ address }) => ipaddr.parse(address).range() !== "unicast")) {
      return done(new Error("非公网地址"), "");
    }
    if (options.all) done(null, addresses);
    else done(null, addresses[0].address, addresses[0].family);
  });
};

const publicAgent = new Agent({ connect: { lookup: publicLookup }, connections: 2 });
const MAX_BYTES = 512 * 1024;

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const bytes: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.push(value.subarray(0, MAX_BYTES - size));
      size += value.byteLength;
    }
  } finally {
    await reader.cancel();
  }
  const charset = response.headers.get("content-type")?.match(/charset=["']?([\w-]+)/i)?.[1];
  return new TextDecoder(charset || "utf-8").decode(Buffer.concat(bytes));
}

// Parse inert text only. Never run page scripts, load subresources or follow body links.
function extractPage(html: string, post = false) {
  const skip = new Set(["script", "style", "svg", "noscript", "iframe", "template", "nav", "footer", "form"]);
  let hidden = 0, inTitle = false, main = 0, paragraph = 0, password = false;
  let title = "", metaTitle = "", description = "", body = "", article = "", paragraphs = "";
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === "input" && attrs.type?.toLowerCase() === "password") password = true;
      if (hidden || skip.has(name) || "hidden" in attrs || attrs["aria-hidden"] === "true") {
        hidden++;
        return;
      }
      if (name === "title") inTitle = true;
      if (name === "article" || name === "main") main++;
      if (name === "p") paragraph++;
      if (name === "meta" && attrs.content) {
        if (attrs.property === "og:title") metaTitle = attrs.content;
        if (attrs.property === "og:description" || attrs.name === "description") description ||= attrs.content;
      }
    },
    ontext(text) {
      if (hidden) return;
      if (inTitle) { title += text; return; }
      body += text;
      if (main) article += text;
      if (paragraph) paragraphs += text;
    },
    onclosetag(name) {
      if (hidden) { hidden--; return; }
      if (name === "title") inTitle = false;
      if (name === "article" || name === "main") main--;
      if (name === "p") paragraph--;
      if (/^(?:br|p|div|li|h[1-6]|section|article|main|tr)$/.test(name)) {
        body += " ";
        article += " ";
        paragraphs += " ";
      }
    },
  });
  parser.end(html);
  if (post) return { title, summary: paragraphs };
  const summary = article.trim() || paragraphs.trim() || description || body;
  // A successful HTTP status can still be a login wall or a JS challenge.
  if (summary.length < 600 && (password ||
    /^(?:请先登录|登录后(?:查看|继续)|sign in to continue|log in to (?:continue|view)|please enable javascript|just a moment\b|access denied|verify you are human)/i
      .test(summary.trim()))) return { title: "", summary: "" };
  return { title: title.trim() || metaTitle, summary };
}

async function readPage(url: URL) {
  const options = {
    dispatcher: publicAgent, credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(6000),
    headers: { Accept: "text/html,application/xhtml+xml,text/plain,text/markdown" },
  } as const;
  for (let hop = 0; hop <= 3 && isPublicPage(url); hop++) {
    const response = await fetch(url, options);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const next = response.headers.get("location");
      if (!next) return;
      url = new URL(next, url);
      continue;
    }
    const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!response.ok || !mime || !["text/html", "application/xhtml+xml", "text/plain", "text/markdown"].includes(mime)) {
      await response.body?.cancel();
      return;
    }
    const text = await boundedText(response);
    return mime.endsWith("html") || mime === "application/xhtml+xml"
      ? extractPage(text) : { title: url.hostname, summary: text };
  }
}

async function readPost(post: NonNullable<ReturnType<typeof xPost>>) {
  const endpoint = new URL("https://publish.x.com/oembed");
  endpoint.search = new URLSearchParams({ url: post.url, omit_script: "1", hide_thread: "1" }).toString();
  const options = {
    dispatcher: publicAgent, credentials: "omit", redirect: "error", signal: AbortSignal.timeout(6000),
  } as const;
  const response = await fetch(endpoint, options);
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const data = JSON.parse(await boundedText(response));
  if (typeof data?.html !== "string" || (data.url && xPost(new URL(data.url))?.id !== post.id)) return;
  return { title: `${data.author_name || "X"} 的帖子`, summary: extractPage(data.html, true).summary };
}

export async function readPublicLink(link: ClassifiedLink): Promise<ResolvedLinkSummary> {
  const result: ResolvedLinkSummary = {
    url: link.url, normalizedUrl: link.normalizedUrl, sourceType: link.categoryLabel,
    title: "", summary: "", keyPoints: [], actionItems: [], toolUsed: "HTTP",
    ok: false, engine: "web", cached: false, resolvedAt: new Date().toISOString(),
  };
  try {
    const url = new URL(link.url);
    const post = xPost(url);
    if (post) result.toolUsed = "X oEmbed";
    const content = post ? await readPost(post) : await readPage(url);
    if (content?.summary.trim()) {
      result.title = redactSecrets(content.title).replace(/\s+/g, " ").trim().slice(0, 100);
      result.summary = redactSecrets(content.summary).replace(/\s+/g, " ").trim().slice(0, 2400);
      return { ...result, ok: true };
    }
    return { ...result, error: "未读取到公开正文" };
  } catch {
    return { ...result, error: "公开链接访问失败或超时" };
  }
}
