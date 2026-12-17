import { describe, expect, it } from "vitest";
import { DEFAULT_AI_GENERATED_TAG } from "../src/shared/schemas.js";
import {
  preparePreferences,
  type Patch,
  type PreferenceSection,
} from "../src/web/components/copilotPreferenceValidation.js";

describe("copilot preference batches", () => {
  it("saves just the edited fields from all sections and preserves false and zero", () => {
    const times = ["17:00", "09:00"];
    const edits = new Map<PreferenceSection, Patch>([
      ["strategy", { draftRetentionHours: 0, digestTimes: times }],
      ["capabilities", { enableImageRecognition: false, systemPrompt: "  custom  " }],
      ["channels", { webAutoFillOnly: true }],
    ]);
    const { payload, issues } = preparePreferences(edits);
    expect(issues).toEqual([]);
    expect(payload).toEqual({
      draftRetentionHours: 0,
      digestTimes: ["09:00", "17:00"],
      enableImageRecognition: false,
      systemPrompt: "custom",
      webAutoFillOnly: true,
    });
    expect(times).toEqual(["17:00", "09:00"]);
  });

  it("identifies errors across sections and the exact duplicate time", () => {
    const { issues } = preparePreferences(new Map<PreferenceSection, Patch>([
      ["strategy", { digestTimes: ["09:00", "09:00"], pendingDraftRetentionHours: 0 }],
      ["capabilities", { linkResolverDomains: ["*"] }],
      ["channels", { webMessengerUrl: "not a URL" }],
    ]));
    expect(issues).toContainEqual(expect.objectContaining({ section: "strategy", key: "digestTimes", index: 1 }));
    expect(issues.map(issue => issue.key)).toEqual(expect.arrayContaining([
      "pendingDraftRetentionHours", "linkResolverDomains", "webMessengerUrl",
    ]));
  });

  it("normalizes explicitly edited defaults without adding untouched keys", () => {
    const { payload, issues } = preparePreferences(new Map<PreferenceSection, Patch>([
      ["capabilities", { aiGeneratedTagText: " ", linkResolverDomains: ["test.example, test.example"] }],
      ["channels", { webMessengerUrl: " " }],
    ]));
    expect(issues).toEqual([]);
    expect(payload).toEqual({
      aiGeneratedTagText: DEFAULT_AI_GENERATED_TAG,
      linkResolverDomains: ["test.example"],
      webMessengerUrl: "",
    });
    expect(preparePreferences(new Map())).toEqual({ payload: {}, issues: [] });
  });
});
