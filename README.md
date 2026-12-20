# Agent Workbench Kit

可复用的 **AI Agent 交付对话模块**：需求理解（skill 风格）→ 计划确认 → 7 步交付流水线 → 每一步实时可见 → 用户随时介入（暂停 / 继续 / 指导 / 重试 / 人工监理）。

从 BuildFlow 的 AI 交付工作台抽取，目标是在后续项目里「复制 + 改几处就能用」。

## Auth：通用登录注册（v0.2 新增）

手机号 / 邮箱 + 密码的登录注册，零外部依赖（Node 内置 scrypt + HMAC 签名 cookie），
框架无关核心 + Next.js App Router 适配，持久化由使用方用一行适配器接入自己的 ORM。

```ts
// lib/auth.ts（你的应用里）
import { createNextAuth } from "@xxm/agent-workbench-kit/auth/next";
import { prismaAuthStore } from "./auth-store"; // 你的 Prisma 适配器（实现 AuthStore 两个方法）

export const auth = createNextAuth({
  secret: process.env.AUTH_SECRET!,
  enabled: process.env.AUTH_ENABLED === "true",
  store: prismaAuthStore,
});

// app/api/auth/login/route.ts    → export const POST = auth.loginHandler;
// app/api/auth/logout/route.ts   → export const POST = auth.logoutHandler;
// app/api/auth/register/route.ts → export const POST = auth.registerHandler;
// 页面守卫：await auth.requireUser() / auth.requireFounder()
// API 守卫：const { session, error } = await auth.guardApi({ founderOnly: true });
```

- 注册账号 = 手机号（`1xxxxxxxxxx`）或邮箱（小写归一化），重复返回 409，密码至少 6 位
- `AuthStore` 只需实现 `findUserByName` 与 `createAccount` 两个方法即可接入任意数据库
- 未开启 `enabled` 时为演示模式：守卫全部放行并返回演示会话

## 包含什么

| 目录 | 内容 | 可复用度 |
| --- | --- | --- |
| `src/server/gateway.ts` | OpenAI 兼容模型网关：多端点、按 modelId 选择、故障转移、熔断、token 计量 | 直接复用 |
| `src/server/requirement-understanding.ts` | 需求理解技能：复述 / 拆解 / 澄清 / 假设 / 7 步计划；模型失败自动降级 | 直接复用（fallback 由宿主提供） |
| `src/engine/*` | **通用会话引擎**：`createSessionEngine(deps)` 实现理解/确认/tick/介入/审核/getDetail；只依赖 `SessionStore` + `PipelineAdapter` 两个接口 | 直接复用（自己写适配器） |
| `tests/engine.test.mts` | 内存适配器回归测试：完整走通理解→确认→逐步执行→介入→审核→完成 | 直接用/参考 |
| `src/react/AgentNewForm.tsx` | 新建会话表单（需求、机构、模型选择） | 直接用/微调 |
| `src/react/AgentSessionView.tsx` | 会话实时视图：时间线、7 步进度、token/扣费、暂停/继续/介入/重试/审核 | 直接用/微调 |
| `src/react/ui.tsx` | 组件用到的 Badge / Card / PageHeader / ProgressBar | 可直接用 |
| `src/styles/agent-workbench.css` | Tailwind 组件类（card / btn-primary / input 等） | 复制进全局样式 |
| `prisma/agent-session.prisma` | `AgentSession` + `AgentMessage` 模型，及 `Project.guidance` 提示 | 复制进 schema |
| `examples/reference/` | BuildFlow 里的会话编排（`sessions.ts`）与 API 路由，作为完整参考实现 | 参考 + 改造 |
| `docs/INTEGRATION.md` | 接入步骤、API 契约、状态机、改造清单 | — |

## 快速接入（Next.js App Router）

1. 复制 `prisma/agent-session.prisma` 里的模型到你的 `schema.prisma`，`prisma db push`。
   - 如果你已有自己的「项目/任务」模型，加一个 `guidance String?` 字段即可（用于承载介入指导）。
2. 复制 `src/server/gateway.ts` 和 `src/server/requirement-understanding.ts`。
3. 复制 `src/react/*` 到你的 `components/`，确保 `lucide-react` 已安装；把 `agent-workbench.css` 合进全局样式，并在 `tailwind.config` 里配置 `brand` 色板与 `shadow-card`（见 INTEGRATION）。
4. 实现两个适配器并创建引擎（推荐）：
   ```ts
   const engine = createSessionEngine({
     store: mySessionStore,        // 实现 SessionStore（Prisma/Drizzle/内存均可）
     pipeline: myPipeline,         // 实现 PipelineAdapter（你的 7 步执行器）
     understand: (input) => understandRequirement(input, deps),
     createProject: async ({ session, budgetCap }) => ({ projectId: "..." }),
   });
   ```
   `sessions.ts`（参考实现）与 engine 方法一一对应：`createSession / refineSession / confirmSession / tickSession / interveneSession / getDetail`。
5. 参照 `examples/reference/api/sessions/` 暴露 5 个接口；页面用 `<AgentNewForm/>` 和 `<AgentSessionView/>`。
6. 在 `MODEL_ENDPOINTS` 配置模型与客户侧单价（`creditsPer1kInput / creditsPer1kOutput`）。

## 关键设计

- **先理解再执行**：需求理解技能产出 `{summary, features, assumptions, questions, plan}`；用户确认前不创建项目、不计费。
- **可随时介入**：`Project.guidance` 会带进后续 Agent 的提示词；支持暂停/继续/重试受阻步骤；Step5 人工监理可在会话内直接通过/打回。
- **实时但稳妥**：Serverless 下用 1.5s 轮询 + `busyUntil` 原子抢占驱动（每 tick 执行一步），不依赖长连接；升级成 SSE/流式是后续增强点。
- **按模型单价计费**：`基础费 + 输入 tokens/1000 × 输入单价 + 输出 tokens/1000 × 输出单价`，不同模型单价不同。
- **有界降级**：模型不可用/超时会降级到宿主提供的本地规则，流水线不会卡死。

## 已知限制

- 仓库目前是 **starter（模板）**，不是零配置 npm 包：会话编排（`sessions.ts`）与宿主的数据模型/计费/步骤执行耦合，需要按参考实现改造。
- 实时性为步骤级，不是逐 token 流式输出。
- 浏览器轮询触发执行：所有页面都关闭时流水线会停在当前步骤，下次打开继续。
- `examples/reference` 中的代码直接来自 BuildFlow，引用了 BuildFlow 的 `Project / PipelineStep / AgentRun / BillingRecord` 等模型，仅作参考。

## 抽取来源

BuildFlow 仓库 `lib/agent/sessions.ts`、`lib/agent/skills/requirement-understanding.ts`、`lib/agent/gateway.ts`、`components/Agent*.tsx`、`app/api/agent/**`。
