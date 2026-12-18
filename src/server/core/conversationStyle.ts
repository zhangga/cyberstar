// Only fixed phrases and descriptions can appear in the prompt. Never quote a
// frequent substring: it might be a name, project detail or pasted instruction.
const openings = [
  "收到", "明白", "了解", "好的", "好哒", "好滴", "好嘞", "好", "行", "嗯", "嗯嗯",
  "OK", "辛苦", "辛苦了", "谢谢", "多谢",
];
const endings = ["哈", "呀", "啦", "哦", "呢", "吧", "呗"];

// Describe how a reply is structured, without inferring a position on the issue.
const structures: Array<[RegExp, string]> = [
  [/^(?:我想确认|我先确认|先确认|想确认|请问|你说的是|具体是|是指|是.{1,32}还是).{1,80}(?:\?|吗|么|呢)/,
    "开头用问句澄清细节"],
  [/^(?:如果|要是|只要|假如).{1,60}(?:就|那么|才|再).{1,60}/, "先列条件，再说结果"],
  [/^(?:因为|考虑到|根据|基于).{1,60}(?:所以|,建议|,我建议|,可以)/, "先给依据，再说结论"],
  [/^.{1,60}[,。!\s](?:因为|主要是|原因是|考虑到).+/, "先表态，再解释原因"],
  [/^(?:我们|咱们|我|建议|可以)?先.{1,40}再.+/, "用「先…再…」说明步骤"],
  [/^我(?:这边)?(?:先|来|去|会|再)?(?:跟进|看看|看一?下|查|核实|确认|处理|整理|同步|反馈)/,
    "用第一人称说明下一步"],
];

/** Recent human replies from one conversation, newest first. No stored profile to invalidate on deletion. */
export function describeConversationStyle(replies: readonly string[]): string[] {
  const seen = new Set<string>();
  const rows: Array<{ opening?: string; structure?: string; ending?: string }> = [];
  for (const raw of replies.slice(0, 30)) {
    if (raw.length > 500) continue;
    const text = raw.normalize("NFKC").trim();
    if (/^(?:\/|https?:\/\/)/i.test(text)) continue;
    const key = text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const first = text.split(/[\s,。.!~、]+/, 1)[0].toLowerCase();
    const opening = openings.find(word => word.toLowerCase() === first);
    const body = opening ? text.slice(first.length).replace(/^[\s,。.!~、]+/, "") : text;
    const end = body.replace(/[\s\p{P}\p{S}]+$/gu, "");
    const structure = structures.find(([pattern]) => pattern.test(body))?.[1];
    rows.push({ opening, structure, ending: endings.find(word => end.endsWith(word)) });
  }

  const total = rows.length;
  if (total < 5) return [];
  const lines: string[] = [];
  // Keep at most one strong signal per category. Count each distinct reply once.
  function strongest(candidates: Array<[string, number]>) {
    const [[description, count], runnerUp] = candidates.sort((a, b) => b[1] - a[1]);
    if (count * 2 < total || count === runnerUp?.[1]) return;
    lines.push(`${total} 条不同回复中有 ${count} 条${description}。`);
  }
  strongest(openings.map(word => [`以「${word}」开头`, rows.filter(r => r.opening === word).length]));
  strongest(structures.map(([, hint]) => [hint, rows.filter(r => r.structure === hint).length]));
  strongest(endings.map(word => [`以「${word}」收尾`, rows.filter(r => r.ending === word).length]));
  return lines;
}
