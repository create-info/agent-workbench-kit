// 智能体会话：先理解需求 → 用户确认 → 驱动 7 步流水线（每轮 tick 只执行一步）→
// 全程写消息时间线；支持暂停 / 继续 / 介入指导 / 重试 / 审核。
import { prisma } from "@/lib/prisma";
import { STEP_STATUS } from "@/lib/constants";
import { executeStepAgent } from "@/lib/agent/execute";
import { runProjectTests, deployProject } from "@/lib/workflow/actions";
import { inspectProject } from "@/lib/ops/inspect";
import { createProjectFromAgentOutcome } from "@/lib/projects/create";
import { processReview } from "@/lib/workflow/review";
import { ChargeError } from "@/lib/billing/charge";
import {
  understandRequirement,
  type DeliveryPlanItem,
  type RequirementUnderstanding,
  type UnderstandingQuestion,
} from "@/lib/agent/skills/requirement-understanding";
import type { StructuredRequirement } from "@/lib/agent/agents/requirement";

const TICK_LOCK_MS = 150_000;

export class SessionError extends Error {
  code: number;
  constructor(message: string, code = 400) {
    super(message);
    this.name = "SessionError";
    this.code = code;
  }
}

function shortTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 24 ? `${clean.slice(0, 24)}…` : clean || "未命名项目";
}

function renderUnderstanding(u: RequirementUnderstanding): string {
  const lines: string[] = [];
  lines.push("我先把需求理解清楚——这一步只做理解，还没有开始写代码。");
  lines.push("");
  lines.push(`🎯 业务目标：${u.summary}`);
  lines.push(`📦 功能模块：${u.structured.features.map((f) => f.name).join("、") || "—"}`);
  if (u.assumptions.length) lines.push(`🧭 我先做了这些假设：\n${u.assumptions.map((a) => `   - ${a}`).join("\n")}`);
  if (u.questions.length) {
    lines.push(`❓ 想先确认（不回答也能继续，我会按假设推进）：\n${u.questions.map((q, i) => `   ${i + 1}. ${q.question}${q.why ? `（${q.why}）` : ""}`).join("\n")}`);
  }
  lines.push("🗺️ 7 步交付计划：");
  for (const p of u.plan) lines.push(`   ${p.stepNo}. ${p.name} → ${p.deliverable}`);
  lines.push("");
  lines.push("确认无误后点「确认并开始交付」；你也可以直接回复补充或修改，我会重新理解后再开始。");
  if (u.fallbackReason) lines.push(`（当前未使用模型，走本地规则理解：${u.fallbackReason}）`);
  return lines.join("\n");
}

export async function appendMessage(
  sessionId: string,
  role: "user" | "assistant" | "system",
  kind: string,
  content: string,
  meta?: unknown
) {
  return prisma.agentMessage.create({
    data: {
      sessionId,
      role,
      kind,
      content,
      metaJson: meta === undefined ? null : JSON.stringify(meta),
    },
  });
}

export async function createAgentSession(input: {
  requirement?: string;
  title?: string;
  customerId?: string;
  forcedCustomerId?: string | null;
  modelId?: string;
}) {
  const requirement = input.requirement?.trim();
  if (!requirement) throw new SessionError("请先输入需求", 400);

  const cid = input.forcedCustomerId ?? input.customerId;
  if (!cid) throw new SessionError("请选择机构", 400);
  const customer = await prisma.customer.findUnique({ where: { id: cid } });
  if (!customer) throw new SessionError("机构不存在", 400);

  const session = await prisma.agentSession.create({
    data: {
      title: input.title?.trim() || shortTitle(requirement),
      requirement,
      customerId: cid,
      modelId: input.modelId || "auto",
      status: "UNDERSTANDING",
    },
  });
  await appendMessage(session.id, "user", "text", requirement);

  const u = await understandRequirement({
    requirement,
    projectName: input.title?.trim() || undefined,
    modelId: input.modelId,
  });

  const updated = await prisma.agentSession.update({
    where: { id: session.id },
    data: {
      status: "WAITING_CONFIRM",
      provider: u.provider,
      model: u.model,
      modelId: u.modelId,
      promptTokens: u.promptTokens,
      completionTokens: u.completionTokens,
      estimatedCost: u.estimatedCost,
      structuredJson: JSON.stringify(u.structured),
      planJson: JSON.stringify(u.plan),
      questionsJson: JSON.stringify(u.questions),
    },
  });
  await appendMessage(session.id, "assistant", "plan", renderUnderstanding(u), {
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
  });
  return updated;
}

/** 确认前用户补充信息：带上全部补充重新理解一遍 */
export async function refineAgentSession(sessionId: string, content: string) {
  const session = await prisma.agentSession.findUnique({ where: { id: sessionId } });
  if (!session) throw new SessionError("会话不存在", 404);
  if (session.status !== "WAITING_CONFIRM") {
    throw new SessionError("当前阶段不能重新理解；流水线已开始，请直接发送介入指导", 409);
  }
  const text = content.trim();
  if (!text) throw new SessionError("请输入补充内容", 400);
  await appendMessage(sessionId, "user", "text", text);

  const userMessages = await prisma.agentMessage.findMany({
    where: { sessionId, role: "user" },
    orderBy: { createdAt: "asc" },
    select: { content: true },
  });
  const answers = userMessages.slice(1).map((m) => m.content);

  const u = await understandRequirement({
    requirement: session.requirement,
    projectName: session.title,
    modelId: session.modelId,
    customerAnswers: answers,
  });
  await prisma.agentSession.update({
    where: { id: sessionId },
    data: {
      status: "WAITING_CONFIRM",
      provider: u.provider,
      model: u.model,
      modelId: u.modelId,
      promptTokens: u.promptTokens,
      completionTokens: u.completionTokens,
      estimatedCost: u.estimatedCost,
      structuredJson: JSON.stringify(u.structured),
      planJson: JSON.stringify(u.plan),
      questionsJson: JSON.stringify(u.questions),
    },
  });
  await appendMessage(sessionId, "assistant", "plan", renderUnderstanding(u), {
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
  });
  return u;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 用户确认理解结果：创建项目（Step1 复用理解输出，不重复调模型），进入可运行状态 */
export async function confirmAgentSession(sessionId: string, opts: { budgetCap?: number } = {}) {
  const session = await prisma.agentSession.findUnique({ where: { id: sessionId } });
  if (!session) throw new SessionError("会话不存在", 404);
  if (session.status !== "WAITING_CONFIRM") throw new SessionError("当前会话不在待确认状态", 409);

  const structured = parseJson<StructuredRequirement | null>(session.structuredJson, null);
  if (!structured) throw new SessionError("缺少需求理解结果，请先重新理解", 400);

  const created = await createProjectFromAgentOutcome({
    customerId: session.customerId,
    name: session.title.slice(0, 60),
    type: "AI 交付",
    requirement: session.requirement,
    budgetCap: Number(opts.budgetCap) || 0,
    modelId: session.modelId === "auto" ? undefined : session.modelId,
    agent: {
      result: structured,
      provider: session.provider ?? "unknown",
      model: session.model,
      modelId: session.modelId,
      promptTokens: session.promptTokens,
      completionTokens: session.completionTokens,
      estimatedCost: session.estimatedCost,
      fallbackReason: undefined,
    },
  });

  const updated = await prisma.agentSession.update({
    where: { id: sessionId },
    data: { projectId: created.id, status: "RUNNING" },
  });
  await appendMessage(
    sessionId,
    "assistant",
    "system",
    "计划已确认。开始执行 7 步交付流水线：我先跑 Step2 产品设计，你可以随时发消息介入，或暂停。",
    { projectId: created.id }
  );
  return { session: updated, projectId: created.id };
}

async function addStepRunningMessage(sessionId: string, stepNo: number, name: string) {
  await appendMessage(sessionId, "assistant", "step", `Step ${stepNo} · ${name} 开始执行`, {
    stepNo,
    status: "RUNNING",
  });
}

async function waitForReview(sessionId: string, projectId: string) {
  const review = await prisma.reviewCheckpoint.findFirst({
    where: { projectId, status: "PENDING" },
    orderBy: { createdAt: "desc" },
  });
  await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "WAITING_REVIEW" } });
  await appendMessage(
    sessionId,
    "assistant",
    "review",
    "已到达 Step5 人工监理卡点：资金 / 课时 / 退费 / 隐私合规需要确认。你可以在这里直接通过或打回，也可以到审核面板逐项检查。",
    { stepNo: 5, projectId, reviewId: review?.id ?? null }
  );
}

async function markWaitingReviewIfNeeded(sessionId: string, projectId: string) {
  await waitForReview(sessionId, projectId);
}

async function executeOneStep(stepId: string, projectId: string, stepNo: number) {
  if (stepNo <= 3) {
    await executeStepAgent(stepId);
    return;
  }
  if (stepNo === 4) {
    await runProjectTests(projectId);
    return;
  }
  if (stepNo === 6) {
    await deployProject(projectId);
    return;
  }
  if (stepNo === 7) {
    await inspectProject(projectId);
    await prisma.pipelineStep.update({
      where: { id: stepId },
      data: {
        status: "DONE",
        output: "智能运维已启动：每日巡检与月度报告",
        finishedAt: new Date(),
      },
    });
    await prisma.project.update({
      where: { id: projectId },
      data: { currentStep: 7, status: "LAUNCHED" },
    });
  }
}

function stepSummary(stepNo: number, step: { output: string | null } | null, run: {
  provider: string | null;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  creditsCharged: number;
} | null): { text: string; meta: Record<string, unknown> } {
  const meta: Record<string, unknown> = { stepNo, status: "DONE" };
  if (run) {
    meta.provider = run.provider;
    meta.model = run.model;
    meta.promptTokens = run.promptTokens;
    meta.completionTokens = run.completionTokens;
    meta.creditsCharged = run.creditsCharged;
  }
  if (stepNo === 2) {
    return { text: "Step2 产品设计完成：实体、页面、接口与流程已产出", meta };
  }
  if (stepNo === 3) {
    return { text: "Step3 代码生成完成：可运行的全栈代码包已产出，可下载或继续测试", meta };
  }
  if (stepNo === 4) {
    return { text: `Step4 自动化测试完成：${step?.output ?? "Golden 用例已执行"}`, meta };
  }
  if (stepNo === 6) {
    return { text: `Step6 部署发布完成：${step?.output ?? "已发布"}`, meta };
  }
  if (stepNo === 7) {
    return { text: "Step7 持续运维已启动：每日巡检 + 月度报告", meta };
  }
  return { text: step?.output ?? "步骤完成", meta };
}

/** 流水线驱动：每次只执行一个步骤，方便前端轮询看到逐步进展。 */
export async function tickAgentSession(sessionId: string) {
  const now = new Date();
  // 原子抢占，避免多个轮询同时执行同一步
  const claimed = await prisma.agentSession.updateMany({
    where: {
      id: sessionId,
      status: "RUNNING",
      OR: [{ busyUntil: null }, { busyUntil: { lt: now } }],
    },
    data: { busyUntil: new Date(now.getTime() + TICK_LOCK_MS) },
  });
  if (claimed.count === 0) return null;

  try {
    const session = await prisma.agentSession.findUnique({ where: { id: sessionId } });
    if (!session) return null;
    if (!session.projectId) {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "FAILED" } });
      await appendMessage(sessionId, "assistant", "error", "会话还没有关联项目，无法执行流水线");
      return null;
    }

    const project = await prisma.project.findUnique({
      where: { id: session.projectId },
      include: { steps: { orderBy: { stepNo: "asc" } } },
    });
    if (!project) throw new SessionError("项目不存在", 404);

    if (project.status === "REVIEW") {
      await waitForReview(sessionId, project.id);
      return null;
    }
    if (project.status === "PAUSED") {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "PAUSED" } });
      await appendMessage(sessionId, "assistant", "error", "流水线已暂停（预算封顶 / 审核打回 / 余额不足）。补充后点继续，或重试当前步骤。");
      return null;
    }

    const blocked = project.steps.find((s) => s.status === "BLOCKED" || s.status === "REJECTED");
    if (blocked) {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "PAUSED" } });
      await appendMessage(
        sessionId,
        "assistant",
        "error",
        `Step ${blocked.stepNo} 受阻：${blocked.note ?? "需要人工处理"}。可点「重试当前步骤」，或补充指导后再继续。`
      );
      return null;
    }

    const next = project.steps.find((s) => s.stepNo >= 2 && s.status !== "DONE");
    if (!next) {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "COMPLETED" } });
      await appendMessage(sessionId, "assistant", "system", "7 步交付流水线已全部完成。");
      return null;
    }
    if (next.stepNo === 5) {
      await waitForReview(sessionId, project.id);
      return null;
    }

    await prisma.pipelineStep.updateMany({
      where: { id: next.id, status: { not: "DONE" } },
      data: { status: "RUNNING", startedAt: next.startedAt ?? new Date() },
    });
    await addStepRunningMessage(sessionId, next.stepNo, next.name);

    await executeOneStep(next.id, project.id, next.stepNo);

    const [stepNow, run, after] = await Promise.all([
      prisma.pipelineStep.findUnique({ where: { id: next.id } }),
      prisma.agentRun.findFirst({
        where: { projectId: project.id, stepNo: next.stepNo },
        orderBy: { createdAt: "desc" },
      }),
      prisma.project.findUnique({ where: { id: project.id } }),
    ]);

    if (stepNow?.status === "BLOCKED") {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "PAUSED" } });
      await appendMessage(sessionId, "assistant", "error", `Step ${next.stepNo} 受阻：${stepNow.note ?? "需要人工处理"}`);
      return null;
    }

    const { text, meta } = stepSummary(next.stepNo, stepNow, run);
    await appendMessage(sessionId, "assistant", "step", text, meta);

    if (after?.status === "REVIEW") {
      await markWaitingReviewIfNeeded(sessionId, project.id);
    } else if (after?.status === "PAUSED") {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "PAUSED" } });
    }
    return null;
  } catch (err: any) {
    const paused = err instanceof ChargeError;
    await prisma.agentSession
      .update({ where: { id: sessionId }, data: { status: paused ? "PAUSED" : "FAILED" } })
      .catch(() => {});
    await appendMessage(sessionId, "assistant", "error", err?.message ?? "执行失败").catch(() => {});
    return null;
  } finally {
    await prisma.agentSession
      .updateMany({ where: { id: sessionId, busyUntil: { not: null } }, data: { busyUntil: null } })
      .catch(() => {});
  }
}

/** 用户随时介入：暂停 / 继续 / 指导 / 重试 / 审核通过 / 打回 */
export async function interveneAgentSession(
  sessionId: string,
  input: { action: string; content?: string }
) {
  const session = await prisma.agentSession.findUnique({ where: { id: sessionId } });
  if (!session) throw new SessionError("会话不存在", 404);
  const action = input.action;
  const content = (input.content ?? "").trim();

  if (action === "pause") {
    if (!session.projectId) throw new SessionError("还未开始交付，无法暂停", 409);
    await prisma.project.update({ where: { id: session.projectId }, data: { status: "PAUSED" } });
    await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "PAUSED" } });
    await appendMessage(sessionId, "assistant", "system", "已暂停。你可以发消息补充要求，准备好后点继续。", { paused: true });
    return { ok: true, status: "PAUSED" };
  }

  if (action === "resume") {
    if (!session.projectId) throw new SessionError("还未开始交付", 409);
    const pending = await prisma.reviewCheckpoint.findFirst({
      where: { projectId: session.projectId, status: "PENDING" },
    });
    if (pending) {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "WAITING_REVIEW" } });
      return { ok: true, status: "WAITING_REVIEW" };
    }
    await prisma.project.update({ where: { id: session.projectId }, data: { status: "IN_PROGRESS" } });
    await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "RUNNING" } });
    await appendMessage(sessionId, "assistant", "system", "已继续执行流水线。", { resumed: true });
    return { ok: true, status: "RUNNING" };
  }

  if (action === "guidance") {
    if (!content) throw new SessionError("请填写介入指导内容", 400);
    if (!session.projectId) throw new SessionError("还未开始交付，请直接补充需求", 409);
    await appendMessage(sessionId, "user", "guidance", content);
    await prisma.project.update({ where: { id: session.projectId }, data: { guidance: content } });
    await appendMessage(sessionId, "assistant", "system", "已记录你的指导，会带进后续步骤的 Agent 提示词里。", { guidance: true });
    return { ok: true };
  }

  if (action === "retry") {
    if (!session.projectId) throw new SessionError("还未开始交付", 409);
    const project = await prisma.project.findUnique({
      where: { id: session.projectId },
      include: { steps: { orderBy: { stepNo: "asc" } } },
    });
    if (!project) throw new SessionError("项目不存在", 404);
    const blocked = project.steps.find((s) => s.status === "BLOCKED" || s.status === "REJECTED");
    if (!blocked) throw new SessionError("当前没有受阻或被打回的步骤", 409);

    if (blocked.stepNo === 5) {
      await prisma.reviewCheckpoint.updateMany({
        where: { projectId: project.id, stepNo: 5, status: "REJECTED" },
        data: { status: "PENDING", comment: null },
      });
      await prisma.pipelineStep.update({
        where: { id: blocked.id },
        data: { status: "PENDING", note: null, finishedAt: null },
      });
      await prisma.project.update({ where: { id: project.id }, data: { status: "REVIEW" } });
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "WAITING_REVIEW" } });
      await appendMessage(sessionId, "assistant", "system", "已把 Step5 重新放回待审核。", { retry: 5 });
      return { ok: true, status: "WAITING_REVIEW" };
    }

    await prisma.pipelineStep.update({
      where: { id: blocked.id },
      data: { status: "PENDING", note: null, finishedAt: null, startedAt: null },
    });
    await prisma.project.update({ where: { id: project.id }, data: { status: "IN_PROGRESS" } });
    await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "RUNNING" } });
    await appendMessage(sessionId, "assistant", "system", `已重试 Step ${blocked.stepNo}，会重新执行该步骤。`, { retry: blocked.stepNo });
    return { ok: true, status: "RUNNING" };
  }

  if (action === "approve" || action === "reject") {
    if (!session.projectId) throw new SessionError("还未开始交付", 409);
    const review = await prisma.reviewCheckpoint.findFirst({
      where: { projectId: session.projectId, status: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    if (!review) throw new SessionError("当前没有待审核的监理卡点", 409);
    const result = await processReview(review.id, action === "approve" ? "APPROVE" : "REJECT", content || undefined);
    if (result.approved) {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "RUNNING" } });
      await appendMessage(sessionId, "assistant", "review", "人工监理已通过，继续 Step6 部署发布。", { approved: true, reviewId: review.id });
    } else {
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "PAUSED" } });
      await appendMessage(sessionId, "assistant", "review", `人工监理已打回：${content || "重新修改后再提审"}`, { approved: false, reviewId: review.id });
    }
    return { ok: true, approved: result.approved };
  }

  throw new SessionError("不支持的介入操作", 400);
}

export async function getAgentSessionDetail(sessionId: string) {
  const session = await prisma.agentSession.findUnique({
    where: { id: sessionId },
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!session) return null;

  const project = session.projectId
    ? await prisma.project.findUnique({
        where: { id: session.projectId },
        include: {
          customer: true,
          steps: { orderBy: { stepNo: "asc" } },
          reviews: { orderBy: { createdAt: "desc" } },
        },
      })
    : null;
  const runs = project
    ? await prisma.agentRun.findMany({ where: { projectId: project.id }, orderBy: { createdAt: "asc" } })
    : [];
  const pendingReview = project
    ? await prisma.reviewCheckpoint.findFirst({
        where: { projectId: project.id, status: "PENDING" },
        orderBy: { createdAt: "desc" },
      })
    : null;
  const latestBundle = project
    ? await prisma.generatedBundle.findFirst({
        where: { projectId: project.id },
        orderBy: { createdAt: "desc" },
      })
    : null;

  let generatedFiles: { path: string }[] = [];
  try {
    generatedFiles = JSON.parse(latestBundle?.filesJson ?? "[]");
  } catch {
    generatedFiles = [];
  }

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
    messages: session.messages.map((m) => ({
      id: m.id,
      role: m.role,
      kind: m.kind,
      content: m.content,
      meta: parseJson<Record<string, unknown> | null>(m.metaJson, null),
      createdAt: m.createdAt,
    })),
    project: project
      ? {
          id: project.id,
          name: project.name,
          status: project.status,
          currentStep: project.currentStep,
          consumed: project.consumed,
          budgetCap: project.budgetCap,
          guidance: project.guidance,
          customerName: project.customer.name,
          customerBalance: project.customer.balance,
          steps: project.steps.map((s) => ({
            id: s.id,
            stepNo: s.stepNo,
            name: s.name,
            agent: s.agent,
            status: s.status,
            statusLabel: STEP_STATUS[s.status]?.label ?? s.status,
            output: s.output,
            note: s.note,
            startedAt: s.startedAt,
            finishedAt: s.finishedAt,
          })),
        }
      : null,
    runs: runs.map((r) => ({
      id: r.id,
      stepNo: r.stepNo,
      agent: r.agent,
      status: r.status,
      provider: r.provider,
      model: r.model,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      creditsCharged: r.creditsCharged,
      createdAt: r.createdAt,
    })),
    pendingReview: pendingReview
      ? { id: pendingReview.id, stepNo: pendingReview.stepNo, status: pendingReview.status }
      : null,
    generatedFiles,
  };
}
