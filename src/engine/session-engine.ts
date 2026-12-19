// 会话引擎：需求理解 → 确认 → 逐步驱动流水线 → 介入 / 审核。与框架、ORM 无关，
// 宿主通过 SessionStore + PipelineAdapter 接入，可用任意数据库与步骤实现。
import type {
  DeliveryPlanItem,
  RequirementUnderstanding,
  StructuredRequirement,
  UnderstandingQuestion,
} from "../server/requirement-understanding";
import type {
  MessageRecord,
  PendingReview,
  PipelineAdapter,
  ProjectRecord,
  RunRecord,
  SessionRecord,
  SessionStore,
  StepRecord,
} from "./types";

export class EngineError extends Error {
  code: number;
  constructor(message: string, code = 400) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
}

export type EngineDeps = {
  store: SessionStore;
  pipeline: PipelineAdapter;
  understand: (input: {
    requirement: string;
    projectName?: string;
    modelId?: string;
    customerAnswers?: string[];
  }) => Promise<RequirementUnderstanding>;
  /** 用已保存的 structured 创建项目（Step1 复用理解结果，并完成 Step1 计费） */
  createProject: (input: { session: SessionRecord; budgetCap?: number }) => Promise<{ projectId: string }>;
  /** 判断错误是否属于「计费类可恢复暂停」（预算封顶 / 余额不足） */
  isPauseError?: (err: unknown) => boolean;
  now?: () => Date;
  lockMs?: number;
};

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function shortTitle(text: string, max = 24): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean || "未命名项目";
}

export function renderUnderstanding(u: RequirementUnderstanding): string {
  const lines: string[] = [];
  lines.push("我先把需求理解清楚——这一步只做理解，还没有开始写代码。");
  lines.push("");
  lines.push(`🎯 业务目标：${u.summary}`);
  lines.push(`📦 功能模块：${u.structured.features.map((f) => f.name).join("、") || "—"}`);
  if (u.assumptions.length) lines.push(`🧭 我先做了这些假设：\n${u.assumptions.map((a) => `   - ${a}`).join("\n")}`);
  if (u.questions.length) {
    lines.push(`❓ 想先确认（不回答也能继续，我会按假设推进）：\n${u.questions.map((q, i) => `   ${i + 1}. ${q.question}${q.why ? `（${q.why}）` : ""}`).join("\n")}`);
  }
  lines.push("🗺️ 交付计划：");
  for (const p of u.plan) lines.push(`   ${p.stepNo}. ${p.name} → ${p.deliverable}`);
  lines.push("");
  lines.push("确认无误后点「确认并开始交付」；也可以直接回复补充或修改，我会重新理解后再开始。");
  if (u.fallbackReason) lines.push(`（当前未使用模型，走本地规则理解：${u.fallbackReason}）`);
  return lines.join("\n");
}

function stepSummary(stepNo: number, step: StepRecord | undefined, run: RunRecord | undefined): string {
  const meta = run
    ? `（${run.provider ?? "unknown"} · ${run.model ?? "—"} · ${run.promptTokens ?? 0}/${run.completionTokens ?? 0} tokens · ${(run.creditsCharged ?? 0).toFixed(2)} credits）`
    : "";
  const out = step?.output ? String(step.output).slice(0, 200) : "";
  return `Step${stepNo} 完成${meta}${out ? `：${out}` : ""}`;
}

export function createSessionEngine(deps: EngineDeps) {
  const { store, pipeline } = deps;
  const now = deps.now ?? (() => new Date());
  const lockMs = deps.lockMs ?? 150_000;

  async function planMessage(sessionId: string, u: RequirementUnderstanding) {
    await store.appendMessage(sessionId, {
      role: "assistant",
      kind: "plan",
      content: renderUnderstanding(u),
      meta: {
        summary: u.summary,
        assumptions: u.assumptions,
        questions: u.questions,
        plan: u.plan,
        provider: u.provider,
        model: u.model,
        modelId: u.modelId,
        promptTokens: u.promptTokens,
        completionTokens: u.completionTokens,
        estimatedCost: u.estimatedCost,
        fallbackReason: u.fallbackReason,
      },
    });
  }

  async function saveUnderstanding(sessionId: string, u: RequirementUnderstanding, status?: string) {
    await store.updateSession(sessionId, {
      ...(status ? { status } : {}),
      provider: u.provider,
      model: u.model,
      modelId: u.modelId,
      promptTokens: u.promptTokens,
      completionTokens: u.completionTokens,
      estimatedCost: u.estimatedCost,
      structuredJson: JSON.stringify(u.structured),
      planJson: JSON.stringify(u.plan),
      questionsJson: JSON.stringify(u.questions),
    });
  }

  async function createSession(input: {
    requirement: string;
    title?: string;
    customerId: string;
    modelId?: string;
  }): Promise<SessionRecord> {
    const requirement = input.requirement?.trim();
    if (!requirement) throw new EngineError("请先输入需求", 400);
    if (!input.customerId) throw new EngineError("请选择机构", 400);
    const session = await store.createSession({
      title: input.title?.trim() || shortTitle(requirement),
      requirement,
      customerId: input.customerId,
      modelId: input.modelId || "auto",
      status: "UNDERSTANDING",
    });
    await store.appendMessage(session.id, { role: "user", kind: "text", content: requirement });
    const u = await deps.understand({
      requirement,
      projectName: input.title?.trim() || undefined,
      modelId: input.modelId,
    });
    await saveUnderstanding(session.id, u, "WAITING_CONFIRM");
    await planMessage(session.id, u);
    return (await store.getSession(session.id))!;
  }

  async function refineSession(sessionId: string, content: string): Promise<void> {
    const session = await store.getSession(sessionId);
    if (!session) throw new EngineError("会话不存在", 404);
    if (session.status !== "WAITING_CONFIRM") {
      throw new EngineError("当前阶段不能重新理解；流水线已开始，请直接发送介入指导", 409);
    }
    const text = content.trim();
    if (!text) throw new EngineError("请输入补充内容", 400);
    await store.appendMessage(sessionId, { role: "user", kind: "text", content: text });
    const userMessages = await store.listUserMessages(sessionId);
    const answers = userMessages.slice(1).map((m) => m.content);
    const u = await deps.understand({
      requirement: session.requirement,
      projectName: session.title,
      modelId: session.modelId,
      customerAnswers: answers,
    });
    await saveUnderstanding(sessionId, u, "WAITING_CONFIRM");
    await planMessage(sessionId, u);
  }

  async function confirmSession(sessionId: string, opts: { budgetCap?: number } = {}) {
    const session = await store.getSession(sessionId);
    if (!session) throw new EngineError("会话不存在", 404);
    if (session.status !== "WAITING_CONFIRM") throw new EngineError("当前会话不在待确认状态", 409);
    const structured = parseJson<StructuredRequirement | null>(session.structuredJson, null);
    if (!structured) throw new EngineError("缺少需求理解结果，请先重新理解", 400);
    const { projectId } = await deps.createProject({ session, budgetCap: opts.budgetCap });
    await store.updateSession(sessionId, { projectId, status: "RUNNING" });
    await store.appendMessage(sessionId, {
      role: "assistant",
      kind: "system",
      content: "计划已确认。开始执行交付流水线：你可以随时发消息介入，或暂停。",
      meta: { projectId },
    });
    return { session: (await store.getSession(sessionId))!, projectId };
  }

  async function waitForReview(sessionId: string, snapshot: { pendingReview: PendingReview | null; project: ProjectRecord }) {
    await store.updateSession(sessionId, { status: "WAITING_REVIEW" });
    await store.appendMessage(sessionId, {
      role: "assistant",
      kind: "review",
      content: "已到达人工监理卡点：需要确认后再继续。可以在会话里通过或打回。",
      meta: { stepNo: 5, projectId: snapshot.project.id, reviewId: snapshot.pendingReview?.id ?? null },
    });
  }

  async function tickSession(sessionId: string): Promise<void> {
    const claimed = await store.claimTick(sessionId, now(), lockMs);
    if (!claimed) return;
    try {
      const session = await store.getSession(sessionId);
      if (!session) return;
      if (!session.projectId) {
        await store.updateSession(sessionId, { status: "FAILED" });
        await store.appendMessage(sessionId, { role: "assistant", kind: "error", content: "会话还没有关联项目，无法执行流水线" });
        return;
      }
      const snapshot = await pipeline.getSnapshot(session.projectId);
      if (!snapshot) throw new EngineError("项目不存在", 404);
      const { project } = snapshot;

      if (project.status === "REVIEW") return waitForReview(sessionId, snapshot);
      if (project.status === "PAUSED") {
        await store.updateSession(sessionId, { status: "PAUSED" });
        await store.appendMessage(sessionId, {
          role: "assistant",
          kind: "error",
          content: "流水线已暂停（预算封顶 / 审核打回 / 余额不足）。补充后点继续，或重试当前步骤。",
        });
        return;
      }

      const blocked = project.steps.find((s) => s.status === "BLOCKED" || s.status === "REJECTED");
      if (blocked) {
        await store.updateSession(sessionId, { status: "PAUSED" });
        await store.appendMessage(sessionId, {
          role: "assistant",
          kind: "error",
          content: `Step ${blocked.stepNo} 受阻：${blocked.note ?? "需要人工处理"}。可点「重试当前步骤」，或补充指导后再继续。`,
        });
        return;
      }

      const next = project.steps.find((s) => s.stepNo >= 2 && s.status !== "DONE");
      if (!next) {
        await store.updateSession(sessionId, { status: "COMPLETED" });
        await store.appendMessage(sessionId, { role: "assistant", kind: "system", content: "交付流水线已全部完成。" });
        return;
      }
      if (next.stepNo === 5) return waitForReview(sessionId, snapshot);

      await store.appendMessage(sessionId, {
        role: "assistant",
        kind: "step",
        content: `Step ${next.stepNo} · ${next.name} 开始执行`,
        meta: { stepNo: next.stepNo, status: "RUNNING" },
      });
      await pipeline.executeStep(project.id, next);

      const after = await pipeline.getSnapshot(project.id);
      const stepNow = after?.project.steps.find((s) => s.id === next.id);
      const run = after?.runs.filter((r) => r.stepNo === next.stepNo).at(-1);
      if (stepNow?.status === "BLOCKED" || stepNow?.status === "REJECTED") {
        await store.updateSession(sessionId, { status: "PAUSED" });
        await store.appendMessage(sessionId, {
          role: "assistant",
          kind: "error",
          content: `Step ${next.stepNo} 受阻：${stepNow.note ?? "需要人工处理"}`,
          meta: { stepNo: next.stepNo },
        });
        return;
      }
      await store.appendMessage(sessionId, {
        role: "assistant",
        kind: "step",
        content: stepSummary(next.stepNo, stepNow, run),
        meta: {
          stepNo: next.stepNo,
          status: "DONE",
          provider: run?.provider,
          model: run?.model,
          promptTokens: run?.promptTokens,
          completionTokens: run?.completionTokens,
          creditsCharged: run?.creditsCharged,
        },
      });
      if (after?.project.status === "REVIEW") return waitForReview(sessionId, after);
      if (after?.project.status === "PAUSED") await store.updateSession(sessionId, { status: "PAUSED" });
    } catch (err: any) {
      const paused = deps.isPauseError ? deps.isPauseError(err) : false;
      await store.updateSession(sessionId, { status: paused ? "PAUSED" : "FAILED" }).catch(() => {});
      await store
        .appendMessage(sessionId, { role: "assistant", kind: "error", content: err?.message ?? "执行失败" })
        .catch(() => {});
    } finally {
      await store.releaseTick(sessionId).catch(() => {});
    }
  }

  async function interveneSession(sessionId: string, input: { action: string; content?: string }) {
    const session = await store.getSession(sessionId);
    if (!session) throw new EngineError("会话不存在", 404);
    const action = input.action;
    const content = (input.content ?? "").trim();

    if (action === "pause") {
      if (!session.projectId) throw new EngineError("还未开始交付，无法暂停", 409);
      await pipeline.pauseProject(session.projectId);
      await store.updateSession(sessionId, { status: "PAUSED" });
      await store.appendMessage(sessionId, {
        role: "assistant",
        kind: "system",
        content: "已暂停。你可以发消息补充要求，准备好后点继续。",
        meta: { paused: true },
      });
      return { ok: true, status: "PAUSED" };
    }

    if (action === "resume") {
      if (!session.projectId) throw new EngineError("还未开始交付", 409);
      const snap = await pipeline.getSnapshot(session.projectId);
      if (snap?.pendingReview) {
        await store.updateSession(sessionId, { status: "WAITING_REVIEW" });
        return { ok: true, status: "WAITING_REVIEW" };
      }
      await pipeline.resumeProject(session.projectId);
      await store.updateSession(sessionId, { status: "RUNNING" });
      await store.appendMessage(sessionId, { role: "assistant", kind: "system", content: "已继续执行流水线。", meta: { resumed: true } });
      return { ok: true, status: "RUNNING" };
    }

    if (action === "guidance") {
      if (!content) throw new EngineError("请填写介入指导内容", 400);
      if (!session.projectId) throw new EngineError("还未开始交付，请直接补充需求", 409);
      await store.appendMessage(sessionId, { role: "user", kind: "guidance", content });
      await pipeline.setGuidance(session.projectId, content);
      await store.appendMessage(sessionId, {
        role: "assistant",
        kind: "system",
        content: "已记录你的指导，会带进后续步骤的提示词里。",
        meta: { guidance: true },
      });
      return { ok: true };
    }

    if (action === "retry") {
      if (!session.projectId) throw new EngineError("还未开始交付", 409);
      const retried = await pipeline.retryBlockedStep(session.projectId);
      if (!retried) throw new EngineError("当前没有受阻或被打回的步骤", 409);
      const status = retried.status;
      await store.updateSession(sessionId, { status });
      await store.appendMessage(sessionId, {
        role: "assistant",
        kind: "system",
        content: status === "WAITING_REVIEW" ? `已把 Step${retried.stepNo} 重新放回待审核。` : `已重试 Step ${retried.stepNo}，会重新执行该步骤。`,
        meta: { retry: retried.stepNo },
      });
      return { ok: true, status };
    }

    if (action === "approve" || action === "reject") {
      if (!session.projectId) throw new EngineError("还未开始交付", 409);
      const snap = await pipeline.getSnapshot(session.projectId);
      const review = snap?.pendingReview;
      if (!review) throw new EngineError("当前没有待审核的监理卡点", 409);
      const result = await pipeline.decideReview(review.id, action === "approve" ? "APPROVE" : "REJECT", content || undefined);
      if (result.approved) {
        await store.updateSession(sessionId, { status: "RUNNING" });
        await store.appendMessage(sessionId, {
          role: "assistant",
          kind: "review",
          content: "人工监理已通过，继续后续步骤。",
          meta: { approved: true, reviewId: review.id },
        });
      } else {
        await store.updateSession(sessionId, { status: "PAUSED" });
        await store.appendMessage(sessionId, {
          role: "assistant",
          kind: "review",
          content: `人工监理已打回：${content || "重新修改后再提审"}`,
          meta: { approved: false, reviewId: review.id },
        });
      }
      return { ok: true, approved: result.approved };
    }

    throw new EngineError("不支持的介入操作", 400);
  }

  async function getDetail(sessionId: string) {
    const session = await store.getSession(sessionId);
    if (!session) return null;
    const messages = (await store.listMessages(sessionId)).map((m) => ({
      id: m.id,
      role: m.role,
      kind: m.kind,
      content: m.content,
      meta: parseJson<Record<string, unknown> | null>(m.metaJson, null),
      createdAt: m.createdAt,
    }));
    const snap = session.projectId ? await pipeline.getSnapshot(session.projectId) : null;
    return {
      session: {
        id: session.id,
        title: session.title,
        requirement: session.requirement,
        status: session.status,
        customerId: session.customerId,
        projectId: session.projectId,
        modelId: session.modelId,
        provider: session.provider,
        model: session.model,
        promptTokens: session.promptTokens,
        completionTokens: session.completionTokens,
        estimatedCost: session.estimatedCost,
        structured: parseJson<StructuredRequirement | null>(session.structuredJson, null),
        plan: parseJson<DeliveryPlanItem[]>(session.planJson, []),
        questions: parseJson<UnderstandingQuestion[]>(session.questionsJson, []),
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      },
      messages,
      project: snap?.project ?? null,
      runs: snap?.runs ?? [],
      pendingReview: snap?.pendingReview ?? null,
      generatedFiles: [] as { path: string }[],
    };
  }

  return { createSession, refineSession, confirmSession, tickSession, interveneSession, getDetail };
}
