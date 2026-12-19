// 需求理解技能（通用版，来自 BuildFlow）。在启动交付流水线前，先复述、拆解、澄清、假设、
// 并映射成 7 步计划。有模型走模型，无模型/失败走宿主提供的 fallback，保证不中断。
import { callStructured, NoModelKeyError } from "./gateway";

export type StructuredRequirement = {
  summary: string;
  features: { name: string; priority: "高" | "中" | "低"; note?: string }[];
  boundaries: string[];
  exclusions: string[];
  acceptance: string[];
  estimate: { min: number; max: number };
  budgetSuggestion: number;
  risks: string[];
  templateMatch?: string;
  engine: "model" | "local-rules";
};

export type UnderstandingQuestion = { question: string; why?: string };
export type DeliveryPlanItem = { stepNo: number; name: string; deliverable: string; status?: string };

export type RequirementUnderstanding = {
  summary: string;
  assumptions: string[];
  questions: UnderstandingQuestion[];
  plan: DeliveryPlanItem[];
  structured: StructuredRequirement;
  provider: string;
  model: string | null;
  modelId: string;
  creditsPer1kInput: number;
  creditsPer1kOutput: number;
  promptTokens: number;
  completionTokens: number;
  estimatedCost: number;
  fallbackReason?: string;
};

export type UnderstandingDeps = {
  /** 宿主可提供的模板列表（用于提示词） */
  templates?: { title: string; tags: string | null }[];
  /** 无模型/模型失败时的结构化需求降级，由宿主实现 */
  fallback: (requirement: string, projectName: string) => StructuredRequirement;
  fallbackQuestions?: (requirement: string) => UnderstandingQuestion[];
  /** 业务垂类名称，默认「通用业务」 */
  domain?: string;
  /** 7 步名称，默认通用 7 步 */
  stepNames?: string[];
  /** 模型调用超时（毫秒），默认 45s */
  timeoutMs?: number;
};

const DEFAULT_STEPS = [
  "需求接收与结构化",
  "产品设计与PRD",
  "全栈代码生成",
  "自动化测试",
  "人工监理卡点",
  "部署发布",
  "持续智能运维",
];

const DEFAULT_DELIVERABLES = [
  "结构化需求：功能清单 / 边界 / 验收 / 预算",
  "实体模型、页面、接口与流程设计",
  "可运行的全栈代码包",
  "自动化测试用例与结果",
  "人工校验清单与结论",
  "部署上线并给出访问地址",
  "持续巡检与周期报告",
];

function buildSystemPrompt(domain: string, steps: string[]): string {
  return `你是「需求理解技能」。在启动 ${steps.length} 步交付流水线之前，先快速理解客户需求。请直接输出 JSON，不要长篇推理。
技能步骤：
1. 复述：一句话说清业务目标（summary，≤60字）。
2. 拆解：结合 ${domain} 垂类列出最多 6 个功能模块（features，priority 取 高/中/低）。
3. 澄清：只提最多 3 个真正会改变方案的问题（questions，每条≤50字）；能合理假设的写进 assumptions（最多 4 条，每条≤30字）。
4. 计划：给出 ${steps.length} 步交付流水线各自的产出物（planDeliverables，${steps.length} 条，每条≤20字，顺序对应：${steps.join("、")}）。
输出 JSON，只包含这些字段：
{
  "summary": string,
  "features": [{ "name": string, "priority": "高"|"中"|"低" }],
  "assumptions": string[],
  "questions": [{ "question": string, "why": string }],
  "planDeliverables": string[]
}`;
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v)).filter(Boolean).slice(0, 12) : [];
}

function questionsOf(value: unknown): UnderstandingQuestion[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((q: any) =>
      typeof q === "string"
        ? { question: q }
        : { question: String(q?.question ?? ""), why: q?.why ? String(q.why) : undefined }
    )
    .filter((q) => q.question)
    .slice(0, 3);
}

function mergeStructured(raw: any, fallback: StructuredRequirement): StructuredRequirement {
  const features = Array.isArray(raw?.features) && raw.features.length
    ? raw.features.map((f: any) => ({
        name: String(f?.name ?? "未命名功能"),
        priority: (["高", "中", "低"].includes(f?.priority) ? f.priority : "中") as "高" | "中" | "低",
      }))
    : fallback.features;
  return {
    summary: String(raw?.summary ?? fallback.summary).slice(0, 160),
    features,
    boundaries: strArray(raw?.boundaries).length ? strArray(raw.boundaries) : fallback.boundaries,
    exclusions: strArray(raw?.exclusions).length ? strArray(raw.exclusions) : fallback.exclusions,
    acceptance: strArray(raw?.acceptance).length ? strArray(raw.acceptance) : fallback.acceptance,
    estimate: {
      min: Number(raw?.estimate?.min ?? fallback.estimate.min) || fallback.estimate.min,
      max: Number(raw?.estimate?.max ?? fallback.estimate.max) || fallback.estimate.max,
    },
    budgetSuggestion: Number(raw?.budgetSuggestion ?? fallback.budgetSuggestion) || fallback.budgetSuggestion,
    risks: strArray(raw?.risks).length ? strArray(raw.risks) : fallback.risks,
    templateMatch: String(raw?.templateMatch ?? fallback.templateMatch ?? ""),
    engine: "model",
  };
}

function mergePlan(stepNames: string[], deliverables: unknown, fallback: DeliveryPlanItem[]): DeliveryPlanItem[] {
  return stepNames.map((name, i) => ({
    stepNo: i + 1,
    name,
    deliverable: String(
      (Array.isArray(deliverables) ? deliverables[i] : undefined) ??
        fallback[i]?.deliverable ??
        DEFAULT_DELIVERABLES[i] ??
        ""
    ).slice(0, 60),
  }));
}

function defaultPlan(stepNames: string[]): DeliveryPlanItem[] {
  return stepNames.map((name, i) => ({
    stepNo: i + 1,
    name,
    deliverable: DEFAULT_DELIVERABLES[i] ?? `${name}的产出物`,
  }));
}

function defaultFallbackQuestions(requirement: string): UnderstandingQuestion[] {
  if (requirement.trim().length < 30) {
    return [{ question: "主要使用者是谁？", why: "影响页面与权限设计" }];
  }
  return [];
}

export async function understandRequirement(
  input: {
    requirement: string;
    projectName?: string;
    modelId?: string;
    customerAnswers?: string[];
  },
  deps: UnderstandingDeps
): Promise<RequirementUnderstanding> {
  const requirement = input.requirement.trim();
  const projectName = input.projectName?.trim() || requirement.slice(0, 20) || "未命名项目";
  const stepNames = deps.stepNames?.length === 7 ? deps.stepNames : DEFAULT_STEPS;
  const domain = deps.domain || "通用业务";
  const templates = deps.templates ?? [];
  const fallback = deps.fallback(requirement, projectName);
  const answers = (input.customerAnswers ?? []).filter((a) => a.trim());

  try {
    const out = await callStructured<any>({
      system: buildSystemPrompt(domain, stepNames),
      modelId: input.modelId,
      timeoutMs: deps.timeoutMs ?? 45000,
      prompt: [
        `客户原始需求：${requirement}`,
        input.projectName ? `客户拟定的项目名：${input.projectName}` : "",
        answers.length ? `客户对澄清问题的补充回答：\n${answers.map((a, i) => `${i + 1}. ${a}`).join("\n")}` : "",
        `可用标准模板：${templates.map((t) => `${t.title}(${t.tags ?? ""})`).join("、") || "无"}`,
        "请先完成理解，再输出 JSON。",
      ].filter(Boolean).join("\n\n"),
    });
    const raw = out.data ?? {};
    return {
      summary: String(raw.summary ?? fallback.summary),
      assumptions: strArray(raw.assumptions),
      questions: questionsOf(raw.questions),
      plan: mergePlan(stepNames, raw.planDeliverables ?? raw.plan, defaultPlan(stepNames)),
      structured: mergeStructured(raw, fallback),
      provider: out.provider,
      model: out.model,
      modelId: out.modelId,
      creditsPer1kInput: out.creditsPer1kInput,
      creditsPer1kOutput: out.creditsPer1kOutput,
      promptTokens: out.promptTokens,
      completionTokens: out.completionTokens,
      estimatedCost: out.estimatedCost,
    };
  } catch (err) {
    const reason = err instanceof NoModelKeyError ? err.message : String(err);
    return {
      summary: fallback.summary,
      assumptions: deps.fallbackQuestions ? [] : ["按标准模块交付", "高风险逻辑进入人工监理"],
      questions: (deps.fallbackQuestions ?? defaultFallbackQuestions)(requirement),
      plan: defaultPlan(stepNames),
      structured: fallback,
      provider: "local-rules",
      model: null,
      modelId: "local",
      creditsPer1kInput: 0,
      creditsPer1kOutput: 0,
      promptTokens: 0,
      completionTokens: 0,
      estimatedCost: 0,
      fallbackReason: reason,
    };
  }
}
