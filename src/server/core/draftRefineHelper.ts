import path from "node:path";
import type { ExtensionConfig, LocalProjectRecord } from "../../shared/schemas.js";
import { extractLinksFromText } from "./feishuUser.js";
import { selectManualResolvableLinks } from "./linkResolver.js";
import { detectNetworkProbeSuggestion } from "./netProbe.js";

export type DraftRefineMode = "auto" | "investigate" | "resolve_links" | "net_probe" | "rewrite";
export type ResolvedRefineAction = Exclude<DraftRefineMode, "auto">;

export interface ProjectInstructionMatch {
  explicitIds: number[];
  excludedIds: number[];
  matchedNames: string[];
  excludedNames: string[];
}

export interface DraftRefinePlan {
  action: ResolvedRefineAction;
  projectIds: number[];
  excludeProjectIds: number[];
  matchedProjectNames: string[];
  excludedProjectNames: string[];
  reasonTag: string;
}

function normalizeMatchToken(raw: string): string {
  return raw.toLowerCase().replace(/[\s_-]+/g, "");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildProjectMatchTokens(project: LocalProjectRecord): string[] {
  const rawSet = new Set<string>();
  const add = (val: string) => {
    const t = val.trim();
    if (t.length >= 2) rawSet.add(t);
  };
  add(project.name);
  const base = path.basename(project.rootPath.replace(/[\\/]+$/, ""));
  if (base) add(base);
  for (const alias of project.aliases ?? []) {
    add(alias);
  }
  return Array.from(rawSet).sort((a, b) => b.length - a.length);
}

function findTokenIndexInText(textLower: string, textNorm: string, token: string): number {
  const tokLower = token.toLowerCase();
  const isAscii = /^[a-z0-9._-]+$/i.test(tokLower);
  if (isAscii) {
    const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(tokLower)}(?![a-z0-9_])`, "i");
    const m = re.exec(textLower);
    if (m) return m.index;
  } else {
    const idx = textLower.indexOf(tokLower);
    if (idx >= 0) return idx;
  }

  // Fallback: normalized match (e.g. "client demo" -> "Client_Demo", "demo server" -> "demo-server")
  const tokNorm = normalizeMatchToken(tokLower);
  if (tokNorm.length >= 4 && /^[a-z0-9]+$/i.test(tokNorm)) {
    const normRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(tokNorm)}(?![a-z0-9])`, "i");
    const m = normRe.exec(textNorm);
    if (m) return m.index;
  }
  return -1;
}

function isNegatedBeforePosition(textLower: string, index: number): boolean {
  if (index <= 0) return false;
  const prefix = textLower.slice(Math.max(0, index - 16), index);
  return /(?:不是|别查|别看|不要查|不要看|不用查|排除|除了|去掉|非|wrong\s+project|not)\s*[：:，,、]?\s*$/i.test(
    prefix,
  );
}

/**
 * Extract previously inspected project names recorded in `draft.aiReason`
 * (e.g. `🔍 已自动查本地工程 demo-worker、demo-server` or `💬 已按指示重查工程 Client_Demo`).
 */
export function extractPreviousInspectedProjectIds(
  aiReason: string,
  projects: LocalProjectRecord[],
): number[] {
  if (!aiReason.trim() || projects.length === 0) return [];
  const match = aiReason.match(/(?:已自动查本地工程|已查本地工程|重查工程)\s*([^（(·\r\n]+)/);
  if (!match) return [];
  const segment = match[1].trim();
  const parts = segment
    .split(/[、,，/]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return [];
  const byName = new Map(projects.map((p) => [p.name.trim().toLowerCase(), p.id]));
  return [...new Set(parts.map((name) => byName.get(name)).filter((id): id is number => id !== undefined))];
}

/**
 * Identify local projects explicitly requested or explicitly excluded in a user's follow-up instruction.
 */
export function matchProjectsFromInstruction(
  instruction: string,
  projects: LocalProjectRecord[],
  draftAiReason = "",
): ProjectInstructionMatch {
  const clean = instruction.trim();
  const explicitIds: number[] = [];
  const excludedIds: number[] = [];
  const matchedNames: string[] = [];
  const excludedNames: string[] = [];

  if (clean && projects.length > 0) {
    const textLower = clean.toLowerCase();
    const textNorm = normalizeMatchToken(clean);
    for (const proj of projects) {
      const tokens = buildProjectMatchTokens(proj);
      let hitIdx = -1;
      for (const tok of tokens) {
        const idx = findTokenIndexInText(textLower, textNorm, tok);
        if (idx >= 0) {
          hitIdx = idx;
          break;
        }
      }
      if (hitIdx < 0) continue;

      if (isNegatedBeforePosition(textLower, hitIdx)) {
        if (!excludedIds.includes(proj.id)) {
          excludedIds.push(proj.id);
          excludedNames.push(proj.name);
        }
      } else if (!explicitIds.includes(proj.id)) {
        explicitIds.push(proj.id);
        matchedNames.push(proj.name);
      }
    }
  }

  // When the user says the previous project was wrong ("找错工程了 / 换个工程") without naming exclusions,
  // automatically exclude projects that were already searched in the previous attempt.
  if (
    explicitIds.length === 0 &&
    /(?:找错|查错|不对|不是这[个两]?个?工程|换个工程|换其他工程|换别的工程|别查刚才|重换工程)/i.test(
      clean,
    )
  ) {
    const prevIds = extractPreviousInspectedProjectIds(draftAiReason, projects);
    for (const id of prevIds) {
      if (!excludedIds.includes(id)) {
        excludedIds.push(id);
        const p = projects.find((x) => x.id === id);
        if (p) excludedNames.push(p.name);
      }
    }
  }

  return { explicitIds, excludedIds, matchedNames, excludedNames };
}

/**
 * Decide how a multi-turn draft refinement instruction should be executed:
 * re-investigate local projects, resolve links via local Agent, run safe network probe, or AI rewrite.
 */
export function planDraftRefineAction(input: {
  instruction: string;
  explicitProjectIds?: number[];
  mode?: DraftRefineMode;
  draftOriginalText: string;
  draftAiReason: string;
  projects: LocalProjectRecord[];
  extraLinkDomains?: string[];
  extensions?: ExtensionConfig;
  enableLinkResolution?: boolean;
  enableQuickNetworkProbe?: boolean;
}): DraftRefinePlan {
  const instruction = input.instruction.trim();
  const mode = input.mode ?? "auto";
  const projMatch = matchProjectsFromInstruction(
    instruction,
    input.projects,
    input.draftAiReason,
  );
  const explicitIds =
    input.explicitProjectIds && input.explicitProjectIds.length > 0
      ? Array.from(new Set(input.explicitProjectIds))
      : projMatch.explicitIds;
  const matchedNames = explicitIds
    .map((id) => input.projects.find((p) => p.id === id)?.name)
    .filter((n): n is string => Boolean(n));

  // Explicit mode override from Card / Web UI selector
  if (mode !== "auto") {
    return {
      action: mode,
      projectIds: mode === "investigate" ? explicitIds : [],
      excludeProjectIds: mode === "investigate" ? projMatch.excludedIds : [],
      matchedProjectNames: matchedNames,
      excludedProjectNames: projMatch.excludedNames,
      reasonTag: `指定模式:${mode}`,
    };
  }

  // A named project can be part of the sentence being edited, or the subject of a question.
  const rewriteOnly =
    /(?:不要|不用|无需|别)(?:再|去|再去)?(?:查|看|搜|排查)(?:工程|代码|源码|本地)|只(?:需要|要)?(?:改写|改措辞|改语气|润色)/.test(instruction) ||
    /(?<!不要|不用|无需|别)(?:(?:帮我|直接)(?:问下|问一下|问问|问对方)|直接(?:改写|回复|回他|告诉他|帮我回))/.test(instruction);
  if (explicitIds.length > 0 && (input.explicitProjectIds?.length || !rewriteOnly)) {
    return {
      action: "investigate",
      projectIds: explicitIds,
      excludeProjectIds: projMatch.excludedIds.filter((id) => !explicitIds.includes(id)),
      matchedProjectNames: matchedNames,
      excludedProjectNames: projMatch.excludedNames,
      reasonTag: `指定工程:${matchedNames.join("、")}`,
    };
  }

  // 2. User explicitly says not to search local code repos -> direct AI rewrite
  if (rewriteOnly) {
    return {
      action: "rewrite",
      projectIds: [],
      excludeProjectIds: [],
      matchedProjectNames: [],
      excludedProjectNames: [],
      reasonTag: "按指示直接改写",
    };
  }

  // 3. Explicit link/doc resolution intent when a valid link exists in instruction or original draft
  const combinedLinkBlob = `${instruction}\n${input.draftOriginalText}`;
  const resolvableLinks =
    input.enableLinkResolution !== false
      ? selectManualResolvableLinks(
          extractLinksFromText(combinedLinkBlob),
          input.extraLinkDomains ?? [],
          3,
          input.extensions,
        )
      : [];
  const instructionHasNewLink = extractLinksFromText(instruction).length > 0;
  if (
    resolvableLinks.length > 0 &&
    (instructionHasNewLink ||
      (input.extensions?.bytedance && /查下\s*meego|bytedcli/i.test(instruction)) ||
      /(?:解析链接|看下链接|读一下?文档|看下文档|查下文档|看下需求|查下需求|看下\s*wiki|点开看|lark-cli|打开链接)/i.test(
        instruction,
      ))
  ) {
    return {
      action: "resolve_links",
      projectIds: [],
      excludeProjectIds: [],
      matchedProjectNames: [],
      excludedProjectNames: [],
      reasonTag: "按指示解析链接",
    };
  }

  // 4. Explicit safe network probe request (ping / dns / http)
  if (
    input.enableQuickNetworkProbe !== false &&
    /(?:\b(?:ping|nslookup|dig|dns|curl)\b|测一下通不通|测下通不通|测下丢包|看下丢包|测下延迟|探测一下|跑下\s*ping)/i.test(
      instruction,
    )
  ) {
    const probe = detectNetworkProbeSuggestion(`${instruction}\n${input.draftOriginalText}`);
    if (probe) {
      return {
        action: "net_probe",
        projectIds: [],
        excludeProjectIds: [],
        matchedProjectNames: [],
        excludedProjectNames: [],
        reasonTag: `按指示网络探测:${probe.kind}`,
      };
    }
  }

  // 5. Code / repo / wrong-project / VCS investigation intent when projects exist
  const previousIds = extractPreviousInspectedProjectIds(input.draftAiReason, input.projects);
  const verifyCode =
    /(?:根据|基于|结合|对照|通过|从|按|沿着?)\s*(?:现有|当前|本地|实际)?(?:代码|源码|实现|调用链)/.test(instruction) ||
    /(?:代码|源码|调用链)(?:里|中|上|层面)?\s*(?:确认|核实|核对|验证|查|看一下)|(?:看看?|查|搜)(?:一下|下)?(?:代码|源码)/.test(instruction);
  // A short "继续" only implies a repo lookup when we have a previous investigation to resume.
  const resume = previousIds.length > 0 &&
    /(?:继续|接着|往下|自己|你来|自行)(?:再|往下|深入|去)?(?:查|找|看|确认|核实|验证|排查|推进)|^(?:请)?(?:继续|接着|往下)[吧。！!]*$/.test(instruction);
  const wantsRepoInvestigation =
    input.projects.length > 0 &&
    (verifyCode || resume || projMatch.excludedIds.length > 0 ||
      /(?:找错|查错|换个?工程|换别的?工程|换其他工程|再查|重新查|重查|查一下|查下|查配置|查提交|查\s*(?:git|svn)|blame|谁改的|哪行|哪个文件|定位一下|继续查|往深里查|排查)/i.test(
        instruction,
      ));

  if (wantsRepoInvestigation) {
    const projectIds = verifyCode || resume
      ? previousIds.filter((id) => !projMatch.excludedIds.includes(id))
      : [];
    return {
      action: "investigate",
      projectIds,
      excludeProjectIds: projMatch.excludedIds,
      matchedProjectNames: input.projects.filter((p) => projectIds.includes(p.id)).map((p) => p.name),
      excludedProjectNames: projMatch.excludedNames,
      reasonTag:
        projMatch.excludedNames.length > 0
          ? `排除 ${projMatch.excludedNames.join("、")} 重查工程`
          : "按指示继续排查本地工程",
    };
  }

  // 6. Default: rich contextual AI rewrite incorporating user's follow-up instruction
  return {
    action: "rewrite",
    projectIds: [],
    excludeProjectIds: [],
    matchedProjectNames: [],
    excludedProjectNames: [],
    reasonTag: "按指示改写草稿",
  };
}
