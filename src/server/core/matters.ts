import type { DatabaseSync } from "node:sqlite";
import type { MatterBackup } from "../../shared/backup.js";
import type { AiCommandRecord, MeegoProposalRecord, MemoryRecord } from "../../shared/schemas.js";
import type { Matter, MatterEvent, MatterInput, MatterPatch, MatterSignal } from "../../shared/matters.js";
import { getCommitmentTiming, normalizeCommitmentDueText } from "../../shared/commitments.js";
import { redactSecrets } from "./security.js";

type Stored = Omit<Matter, "commitments" | "attention" | "nextStep"> & {
  commitmentIds: number[];
  // Never collect history from before creation, or from a pause.
  since: string;
};
interface Observation {
  messageId: string; chatId: string; chatName: string; senderName: string; text: string; at: string;
}
export class MatterError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

function parseTitle(input: string) {
  const [title, goal = ""] = input.trim().replace(/^(?:请)?(?:帮我|替我)?(?:盯(?:一下|着)?|跟进(?:一下)?|关注(?:一下)?|追踪|托管)[：:\s]*/, "")
    .replace(/[。！!]+$/, "").split(/[,，\s]*(?:一直)?直到/, 2);
  const subject = title.trim().replace(/^(?:这次|本次)(?=.{2})/, "");
  if (subject.length < 2) throw new MatterError("请写明需要跟进的事项，至少两个字。");
  return { title: subject, goal: goal.trim() };
}

function keywordsFor(title: string, input?: string[]) {
  const words = input?.length ? input : [title.slice(0, 60)];
  return [...new Set(words.map(w => w.trim()).filter(Boolean))];
}

function signalFor(text: string, goal: string): MatterSignal {
  const clean = text.replace(/(?:无|没有|解除|已解决|不存在)(?:任何)?(?:阻塞|阻碍|风险|问题)|(?:阻塞|问题)(?:已)?(?:解除|解决)/g, "");
  if (/延期|延迟|推迟|阻塞|卡住|卡在|失败|未通过|回滚|有风险|赶不上|无法|来不及|报错|被阻断|超时|延后/.test(clean)) return "blocked";
  if (/[?？]|尚未|还没|未完成|未上线|未交付|待上线|预计|计划|准备|争取|将于|明天|稍后|可能|待确认|能否|不能|取消/.test(text)) return "progress";
  if (/已(?:经)?(?:正式)?(?:上线|交付|发出|发送|完成|通过|发布|解决|验收|恢复)|阻塞已?解除|验收通过|构建成功|发布成功|上线了|发你了|请(?:查收|验收)/.test(text) ||
      (goal.length >= 2 && text.includes(goal) && /已|完毕|成功|了[！!。]?$/.test(text))) return "review";
  return "progress";
}

function followUp(item: Stored, linked: MemoryRecord[], now: Date): Pick<Matter, "attention" | "nextStep"> {
  if (item.status !== "active") return { attention: "", nextStep: item.status === "done" ? "已结束跟进" : "已暂停收集进展" };
  const due = getCommitmentTiming(item, now);
  const open = linked.filter(c => c.status === "open");
  const late = open.find(c => !c.delivery && getCommitmentTiming(c, now).bucket === "overdue");
  const review = open.find(c => c.delivery);
  if (item.signal === "blocked") return { attention: "有阻塞", nextStep: "核对阻塞原因，向相关人确认解决时间。" };
  if (review) return { attention: "有交付待验收", nextStep: "核对交付内容 · " + review.title };
  if (late) return { attention: "关联承诺逾期", nextStep: (late.direction === "theirs" ? "向对方跟进" : "请处理") + " · " + late.title };
  if (item.signal === "review" || (linked.length && linked.every(c => c.status === "done"))) {
    return { attention: "待确认结果", nextStep: item.goal ? "对照完成条件验收 · " + item.goal : "核对进展，确认是否可以结束托管。" };
  }
  if (due.bucket === "overdue" || due.bucket === "today") return {
    attention: due.bucket === "today" ? "今天到期" : due.label, nextStep: "确认交付进度，必要时调整截止日期。",
  };
  if (now.getTime() - Date.parse(item.updatedAt) >= 3 * 86_400_000) return {
    attention: "三天没有新进展", nextStep: "核对关键词或向相关人询问最新进度。",
  };
  return { attention: "", nextStep: open.length ? "继续跟进 " + open.length + " 项未完成承诺" : "等待与关键词匹配的新进展" };
}

const EVENT_LIMIT = 60;
function addEvent(row: Stored, e: MatterEvent) {
  row.events.unshift(e);
  row.events.sort((a, b) => b.at.localeCompare(a.at));
  if (row.events.length > EVENT_LIMIT) row.events.length = EVENT_LIMIT;
}

export class MatterStore {
  constructor(
    private db: DatabaseSync,
    private getMemory: (id: number) => MemoryRecord | null,
    private revision: (previous: string) => string,
  ) {
    // A bounded timeline is stored with its watch definition. One write changes both atomically.
    db.exec("CREATE TABLE IF NOT EXISTS matters (id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL)");
  }

  private decode(record: { [key: string]: unknown }): Stored {
    return { ...JSON.parse(String(record.state)), id: Number(record.id) };
  }

  private rows(activeOnly = false): Stored[] {
    const where = activeOnly ? " WHERE json_extract(state, '$.status') = 'active'" : "";
    return this.db.prepare("SELECT id, state FROM matters" + where).all().map(row => this.decode(row));
  }

  // Backup memories have no database IDs. Translate both active links and history by position.
  exportBackup(indexes: Map<number, number>): MatterBackup[] {
    return this.rows().map(({ id, since, commitmentIds, projectId, events, ...row }) => ({
      ...row,
      commitmentIndexes: commitmentIds.flatMap(key => indexes.get(key) ?? []),
      events: events.map(e => {
        if (e.source === "commitment") return { ...e, ref: String(indexes.get(Number(e.ref)) ?? "") };
        return e.source === "command" || e.source === "proposal" ? { ...e, ref: "" } : e;
      }),
    }));
  }

  restoreBackup(items: MatterBackup[], ids: Map<number, number>, replace: boolean) {
    if (replace) this.db.exec("DELETE FROM matters");
    const existing = new Set(this.rows().map(row => row.createdAt + "|" + row.title));
    let imported = 0;
    for (const { commitmentIndexes, events, ...item } of items) {
      const key = item.createdAt + "|" + item.title;
      if (existing.has(key)) continue;
      const commitmentIds = commitmentIndexes.map(index => ids.get(index) ?? 0);
      this.linked(commitmentIds, true);
      // A backup cannot opt this device into watching new messages or an unrelated local Git project.
      const row: Stored = { ...item, id: 0, projectId: 0, commitmentIds,
        status: item.status === "done" ? "done" : "paused", since: new Date().toISOString(),
        events: events.map(e => e.source === "commitment" && e.ref
          ? { ...e, ref: String(ids.get(Number(e.ref)) ?? "") } : e) };
      this.db.prepare("INSERT INTO matters (state) VALUES (?)").run(JSON.stringify(row));
      existing.add(key);
      imported++;
    }
    return imported;
  }

  private current(id: number, revision: string) {
    const record = this.db.prepare("SELECT id, state FROM matters WHERE id=?").get(id);
    if (!record) throw new MatterError("该事项已删除。", 404);
    const row = this.decode(record);
    if (row.updatedAt !== revision) throw new MatterError("事项有新进展，请刷新后再操作。", 409);
    return row;
  }

  private linked(ids: number[], check = false) {
    const commitments = ids.map(id => this.getMemory(id)).filter((m): m is MemoryRecord => m?.category === "commitment");
    if (check && commitments.length !== ids.length) throw new MatterError("关联承诺不存在，请重新选择。");
    return commitments;
  }

  private view(row: Stored, now = new Date()): Matter {
    const { commitmentIds, since: _since, ...rest } = row;
    const commitments = this.linked(commitmentIds);
    return { ...rest, commitments, ...followUp(row, commitments, now) };
  }

  list(now = new Date(), activeOnly = false) {
    return this.rows(activeOnly).map(row => this.view(row, now)).sort((a, b) =>
      Number(!!b.attention) - Number(!!a.attention) || Number(b.status === "active") - Number(a.status === "active") ||
      b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
  }

  summary(now = new Date()) {
    const rows = this.list(now, true);
    const flagged = rows.filter(row => row.attention);
    return { active: rows.length, attention: flagged.length,
      highlights: flagged.slice(0, 3).map(({ id, title, attention }) => ({ id, title, attention })) };
  }

  create(input: MatterInput) {
    const now = new Date().toISOString();
    const { title, goal } = parseTitle(input.title);
    const commitmentIds = [...new Set(input.commitmentIds)];
    this.linked(commitmentIds, true);
    const row: Stored = {
      id: 0, title, goal: input.goal?.trim() || goal, keywords: keywordsFor(title, input.keywords),
      projectId: input.projectId ?? 0,
      dueText: normalizeCommitmentDueText(input.dueText ?? ""), commitmentIds,
      status: "active", signal: "progress", createdAt: now, updatedAt: now, since: now, events: [],
    };
    addEvent(row, { source: "system", ref: "", text: "已开始跟进", label: "事项托管", signal: "progress", at: now });
    row.id = Number(this.db.prepare("INSERT INTO matters (state) VALUES (?)").run(JSON.stringify(row)).lastInsertRowid);
    return this.view(row);
  }

  private save(row: Stored) {
    this.db.prepare("UPDATE matters SET state=? WHERE id=?").run(JSON.stringify(row), row.id);
  }

  projectFor(id: number) {
    if (!Number.isSafeInteger(id)) return 0;
    return Number(this.db.prepare("SELECT json_extract(state, '$.projectId') AS pid FROM matters WHERE id=?").get(id)?.pid ?? 0);
  }

  watchedProjects() {
    return new Set(this.rows(true).flatMap(row => row.projectId ? [row.projectId] : []));
  }

  patch(id: number, input: MatterPatch) {
    const row = this.current(id, input.expectedUpdatedAt);
    const at = this.revision(row.updatedAt);
    let text = "更新托管设置";
    if (input.title !== undefined) row.title = input.title.trim();
    if (input.projectId !== undefined && input.projectId !== row.projectId) {
      row.projectId = input.projectId;
      row.since = at;
    }
    if (input.keywords !== undefined) {
      const keywords = keywordsFor(row.title, input.keywords);
      if (keywords.join("\n") !== row.keywords.join("\n")) row.since = at;
      row.keywords = keywords;
    }
    if (input.goal !== undefined) row.goal = input.goal.trim();
    if (input.dueText !== undefined) row.dueText = normalizeCommitmentDueText(input.dueText);
    if (input.commitmentIds !== undefined) {
      row.commitmentIds = [...new Set(input.commitmentIds)];
      this.linked(row.commitmentIds, true);
    }
    if ((input.signal || input.note) && row.status !== "active") throw new MatterError("请先恢复托管，再更新进展。");
    if (input.signal) {
      row.signal = input.signal;
      text = { blocked: "标记为阻塞", review: "标记为待确认", progress: "继续跟进" }[input.signal];
    }
    if (input.status && row.status !== input.status) {
      text = { active: "恢复跟进", paused: "暂停跟进", done: "已确认完成" }[input.status];
      if (input.status === "active") {
        row.since = at;
        if (row.status === "done") row.signal = "progress";
      }
      row.status = input.status;
    }
    const note = input.note?.trim();
    addEvent(row, { source: note ? "manual" : "system", ref: "", text: note || text, at,
      label: note ? "我的进展" : "事项托管", signal: row.signal });
    row.updatedAt = at;
    this.save(row);
    return this.view(row);
  }

  remove(id: number, revision: string) {
    this.current(id, revision);
    this.db.prepare("DELETE FROM matters WHERE id=?").run(id);
  }

  private observe(evidence: Array<{ event: MatterEvent; match: string }>, projectId?: number) {
    if (!evidence.length) return false;
    let changed = false;
    for (const row of this.rows(true)) {
      if (projectId && row.projectId !== projectId) continue;
      let dirty = false;
      for (const { event, match } of evidence) {
        if (event.at < row.since || (row.events.length >= EVENT_LIMIT && event.at <= row.events.at(-1)!.at)) continue;
        if (!row.keywords.some(word => match.toLowerCase().includes(word.toLowerCase()))) continue;
        const previous = row.events.find(e => e.source === event.source && e.ref === event.ref);
        if (previous && (event.source === "message" || event.source === "git" || previous.text === event.text || previous.at > event.at)) continue;
        const signal = event.source === "message" ? signalFor(event.text, row.goal) : event.signal;
        // Old scans and casual updates must not dismiss a risk or an explicit manual decision.
        const resolution = /阻塞已?解除|问题已?解决|已恢复|构建成功|已正式上线|验收通过/.test(event.text);
        if (event.at >= row.events[0].at && (signal === "blocked" || (signal === "review" && (row.signal !== "blocked" || resolution)))) {
          row.signal = signal;
        }
        addEvent(row, { ...event, signal });
        dirty = true;
      }
      if (dirty) {
        row.updatedAt = this.revision(row.updatedAt);
        this.save(row);
        changed = true;
      }
    }
    return changed;
  }

  observeMessages(messages: Observation[]) {
    if (!messages.length || !this.db.prepare("SELECT 1 FROM matters LIMIT 1").get()) return false;
    return this.observe(messages.filter(m => m.messageId && !m.messageId.startsWith("sim_") && m.text.trim() &&
      Number.isFinite(Date.parse(m.at))).sort((a, b) => a.at.localeCompare(b.at)).map(m => ({
      match: m.text,
      event: { source: "message", ref: m.messageId, at: m.at, chatId: m.chatId,
        label: [m.chatName, m.senderName].filter(Boolean).join(" · ").slice(0, 120) || "飞书",
        text: redactSecrets(m.text.trim()).slice(0, 500), signal: "progress" },
    })));
  }

  observeGit(project: { id: number; name: string }, commits: Array<{ hash: string; subject: string; at: string }>) {
    return this.observe(commits.map(c => ({
      match: c.subject,
      event: { source: "git", ref: c.hash, label: "Git · " + project.name.slice(0, 80),
        text: c.hash.slice(0, 10) + " · " + redactSecrets(c.subject).slice(0, 400), at: c.at, signal: "progress" },
    })), project.id);
  }

  observeCommand(cmd: AiCommandRecord) {
    const state = { failed: "执行失败", committed: "已提交", completed: "已完成", awaiting_confirm: "待确认", reverted: "已回退" };
    if (!Object.hasOwn(state, cmd.status) || cmd.feishuMessageId.startsWith("sim_")) return false;
    // Only the status and short commit reference are copied. Keep instructions and logs out of the timeline.
    const text = [cmd.projectName, state[cmd.status as keyof typeof state], cmd.commitHash?.slice(0, 10)].filter(Boolean).join(" · ");
    return this.observe([{ match: [cmd.instruction, cmd.summary, cmd.commitMessage, cmd.projectName].join(" "),
      event: { source: "command", ref: String(cmd.id), label: "AI 任务 #" + cmd.id, text, at: cmd.updatedAt,
        signal: cmd.status === "failed" || cmd.status === "reverted" ? "blocked" : cmd.status === "awaiting_confirm" ? "review" : "progress" } }]);
  }

  observeProposal(proposal: MeegoProposalRecord) {
    const text = [proposal.workItemName, proposal.workItemStatus].filter(Boolean).join(" · ").slice(0, 500);
    return this.observe([{ match: text + " " + proposal.summary,
      event: { source: "proposal", ref: String(proposal.id), label: "工单提案 #" + proposal.id,
        text, at: proposal.updatedAt, signal: signalFor(proposal.workItemStatus, "") } }]);
  }

  onCommitment(item: MemoryRecord, old: MemoryRecord) {
    if (item.category !== "commitment") return;
    const change = item.status !== old.status ? { open: "重新打开", done: "已完成", archived: "已归档" }[item.status] :
      item.delivery?.messageId !== old.delivery?.messageId ? (item.delivery ? "有交付待验收" : "已忽略交付线索") :
      item.dueText !== old.dueText ? "期限改为 " + (item.dueText || "未定") :
      item.direction !== old.direction ? (item.direction === "theirs" ? "改为等待对方" : "改为我来处理") : "";
    if (!change) return;
    for (const row of this.rows(true)) {
      if (!row.commitmentIds.includes(item.id)) continue;
      row.updatedAt = this.revision(row.updatedAt);
      addEvent(row, { source: "commitment", ref: String(item.id), label: "关联承诺",
        at: row.updatedAt, text: change + " · " + item.title.slice(0, 120), signal: item.delivery && item.status === "open" ? "review" : "progress" });
      this.save(row);
    }
  }
}
