import type { Hono } from "hono";
import { z } from "zod";
import type { CyberStarRuntime } from "../runtime.js";
import { MatterError } from "../core/matters.js";

const input = z.object({
  title: z.string().trim().min(2).max(120),
  projectId: z.number().int().nonnegative().safe().optional(),
  goal: z.string().trim().max(300).optional(),
  dueText: z.string().trim().max(120).optional(),
  keywords: z.array(z.string().trim().min(2).max(60)).max(8).optional(),
  commitmentIds: z.array(z.number().int().positive().safe()).max(20).optional(),
}).strict();
const revision = z.object({ expectedUpdatedAt: z.string().datetime() }).strict();
const patch = input.partial().extend({
  ...revision.shape,
  note: z.string().trim().max(500).optional(),
  status: z.enum(["active", "paused", "done"]).optional(),
  signal: z.enum(["progress", "blocked", "review"]).optional(),
}).refine(body => Object.keys(body).some(k => k !== "expectedUpdatedAt" && (k !== "note" || body.note)));

export function registerMatterRoutes(app: Hono, rt: CyberStarRuntime) {
  app.get("/api/matters", c => c.json({ items: rt.storage.matters.list() }));
  app.on(["POST", "PATCH", "DELETE"], ["/api/matters", "/api/matters/:id"], async c => {
    const method = c.req.method;
    const raw = c.req.param("id");
    const id = Number(raw);
    if (method === "POST" ? !!raw : !raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(id)) {
      return c.json({ error: "无效的事项地址。" }, 400);
    }
    try {
      const store = rt.storage.matters;
      const body = await c.req.json();
      if (body?.projectId && body.projectId !== store.projectFor(id)) {
        const project = Number.isSafeInteger(body.projectId) && rt.storage.getLocalProject(body.projectId);
        if (rt.configManager.config.ui.mode !== "developer" || !project || !project.enabled || project.gitBranch === "svn") {
          return c.json({ error: "请选择已启用的本地 Git 工程。" }, 400);
        }
      }
      let item;
      if (method === "POST") item = store.create(input.parse(body));
      else if (method === "PATCH") item = store.patch(id, patch.parse(body));
      else store.remove(id, revision.parse(body).expectedUpdatedAt);
      rt.bus.emit({ type: "memory", data: { event: "matter_changed", id: item?.id ?? id } });
      return c.json({ ok: true, item });
    } catch (err) {
      if (err instanceof MatterError) return c.json({ error: err.message }, err.status);
      if (err instanceof z.ZodError || err instanceof SyntaxError) {
        return c.json({ error: "请检查事项内容、关键词及关联承诺，刷新后重试。" }, 400);
      }
      throw err;
    }
  });
}
