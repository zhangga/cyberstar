import { describe, expect, it } from "vitest";
import { isEditedReplySample } from "../src/shared/replyTag.js";

describe("reply sample attribution", () => {
  const sample = { aiDraft: "好，我看下 API。", wasEdited: true };
  it.each([
    "好，我看下 API。",
    "好 我看下\napi",
    "好，我看下 ＡＰＩ！\n[AI 生成]",
    "好，我看下 API。\n（助理代发）",
    "……",
  ])("does not label a cosmetic change or empty text as a rewrite: %s", finalReply => {
    expect(isEditedReplySample({ ...sample, finalReply }, "（助理代发）")).toBe(false);
  });

  it("requires both an edit and new wording", () => {
    const rewritten = { ...sample, finalReply: "先把复现步骤发我下" };
    expect(isEditedReplySample(rewritten)).toBe(true);
    expect(isEditedReplySample({ ...rewritten, wasEdited: false })).toBe(false);
  });
});
