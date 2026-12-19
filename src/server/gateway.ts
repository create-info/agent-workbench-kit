// 统一模型网关：多模型端点择优 / 故障转移 / 简易熔断 / JSON 解析 / 成本计量。
// 未提供任何密钥时抛 NoModelKeyError，由 Agent 降级到本地规则引擎，保证演示不中断。

export class NoModelKeyError extends Error {
  constructor() {
    super("未配置 MODEL_ENDPOINTS 或 MODEL_API_KEY（/ DEEPSEEK_API_KEY）");
    this.name = "NoModelKeyError";
  }
}

export type ModelEndpoint = {
  id: string;
  name: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  inputPricePerM: number;
  outputPricePerM: number;
  creditsPer1kInput: number;
  creditsPer1kOutput: number;
  priority: number;
};

export type ModelResult<T> = {
  data: T;
  provider: string;
  model: string | null;
  modelId: string;
  creditsPer1kInput: number;
  creditsPer1kOutput: number;
  promptTokens: number;
  completionTokens: number;
  estimatedCost: number;
};

/** 读取端点配置：优先 MODEL_ENDPOINTS JSON 数组，兼容单端点旧环境变量 */
export function getEndpoints(): ModelEndpoint[] {
  const raw = process.env.MODEL_ENDPOINTS;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const endpoints = parsed
          .filter((e: any) => e && e.baseUrl && e.apiKey && e.model)
          .map((e: any, i: number) => ({
            id: String(e.id ?? e.name ?? `model-${i}`),
            name: String(e.name ?? e.id ?? `model-${i}`),
            label: String(e.label ?? e.model ?? e.name ?? `模型 ${i + 1}`),
            baseUrl: String(e.baseUrl).replace(/\/$/, ""),
            apiKey: String(e.apiKey),
            model: String(e.model),
            inputPricePerM: Number(e.inputPricePerM ?? 2),
            outputPricePerM: Number(e.outputPricePerM ?? 8),
            creditsPer1kInput: Number(e.creditsPer1kInput ?? 1),
            creditsPer1kOutput: Number(e.creditsPer1kOutput ?? 4),
            priority: Number(e.priority ?? i),
          }));
        if (endpoints.length) return endpoints.sort((a, b) => a.priority - b.priority);
      }
    } catch {
      // 配置非法则退回单端点
    }
  }

  const key = process.env.MODEL_API_KEY ?? process.env.DEEPSEEK_API_KEY;
  if (!key) return [];
  return [
    {
      id: "default",
      name: "deepseek",
      label: process.env.MODEL_NAME ?? "deepseek-chat",
      baseUrl: (process.env.MODEL_BASE_URL ?? "https://api.deepseek.com/v1").replace(/\/$/, ""),
      apiKey: key,
      model: process.env.MODEL_NAME ?? "deepseek-chat",
      inputPricePerM: Number(process.env.MODEL_INPUT_PRICE_PER_M ?? "2"),
      outputPricePerM: Number(process.env.MODEL_OUTPUT_PRICE_PER_M ?? "8"),
      creditsPer1kInput: Number(process.env.CREDITS_PER_1K_INPUT ?? "1"),
      creditsPer1kOutput: Number(process.env.CREDITS_PER_1K_OUTPUT ?? "4"),
      priority: 0,
    },
  ];
}

// 简易熔断器：连续失败 3 次的端点冷却 60 秒，期间跳到下一个端点
const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 60_000;
const state = new Map<string, { failures: number; openUntil: number }>();

export function resetGatewayState() {
  state.clear();
}

function isAvailable(endpoint: ModelEndpoint): boolean {
  const s = state.get(endpoint.name);
  return !s || s.openUntil <= Date.now();
}

function recordFailure(endpoint: ModelEndpoint) {
  const current = state.get(endpoint.name) ?? { failures: 0, openUntil: 0 };
  const failures = current.failures + 1;
  state.set(endpoint.name, {
    failures,
    openUntil: failures >= FAILURE_THRESHOLD ? Date.now() + COOLDOWN_MS : 0,
  });
}

function recordSuccess(endpoint: ModelEndpoint) {
  state.delete(endpoint.name);
}

function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return text.trim();
}

export async function callStructured<T>(options: {
  system: string;
  prompt: string;
  modelId?: string;
  temperature?: number;
  timeoutMs?: number;
}): Promise<ModelResult<T>> {
  const endpoints = getEndpoints();
  if (!endpoints.length) throw new NoModelKeyError();

  // 指定模型优先；不可用时再走其他端点故障转移
  const ordered = options.modelId
    ? [...endpoints.filter((e) => e.id === options.modelId), ...endpoints.filter((e) => e.id !== options.modelId)]
    : endpoints;
  const candidates = ordered.filter(isAvailable);
  const pool = candidates.length ? candidates : ordered;
  let lastError: unknown;

  for (const endpoint of pool) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30000);
    let succeeded = false;

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(`${endpoint.baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${endpoint.apiKey}`,
            },
            body: JSON.stringify({
              model: endpoint.model,
              messages: [
                { role: "system", content: options.system },
                { role: "user", content: options.prompt },
              ],
              temperature: options.temperature ?? 0.2,
              response_format: { type: "json_object" },
            }),
            signal: controller.signal,
          });

          if (!res.ok) {
            throw new Error(`模型请求失败 ${res.status}: ${(await res.text()).slice(0, 200)}`);
          }

          const payload = await res.json();
          const content = payload.choices?.[0]?.message?.content as string | undefined;
          if (!content) throw new Error("模型未返回内容");

          const data = JSON.parse(extractJson(content)) as T;
          const usage = payload.usage ?? {};
          const promptTokens = Number(usage.prompt_tokens ?? 0);
          const completionTokens = Number(usage.completion_tokens ?? 0);
          recordSuccess(endpoint);
          succeeded = true;
          return {
            data,
            provider: endpoint.name,
            model: endpoint.model,
            modelId: endpoint.id,
            creditsPer1kInput: endpoint.creditsPer1kInput,
            creditsPer1kOutput: endpoint.creditsPer1kOutput,
            promptTokens,
            completionTokens,
            estimatedCost:
              (promptTokens * endpoint.inputPricePerM + completionTokens * endpoint.outputPricePerM) /
              1_000_000,
          };
        } catch (err) {
          lastError = err;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
        }
      }
    } finally {
      clearTimeout(timer);
    }

    if (!succeeded) recordFailure(endpoint);
  }

  throw lastError ?? new Error("所有模型端点均不可用");
}
