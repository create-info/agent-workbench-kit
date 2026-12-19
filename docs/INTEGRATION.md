# 接入指南

## 1. 数据模型

复制 `prisma/agent-session.prisma` 的 `AgentSession` / `AgentMessage`。宿主需有一个「项目」模型，并在其上保存介入指导（`guidance String?`）。

会话状态：`UNDERSTANDING → WAITING_CONFIRM → RUNNING → (WAITING_REVIEW) → COMPLETED`，另有 `PAUSED` / `FAILED`。

- `UNDERSTANDING`：理解中（通常同步完成）
- `WAITING_CONFIRM`：理解完成，等待确认；此阶段发消息 = 重新理解，不收费
- `RUNNING`：流水线运行中，tick 驱动下一步
- `WAITING_REVIEW`：Step5 人工监理
- `PAUSED`：暂停 / 预算封顶 / 余额不足 / 审核打回 / 步骤受阻
- `COMPLETED`：交付完成
- `FAILED`：异常

`busyUntil` 用于 tick 的原子抢占，避免多个轮询同时执行同一步。

## 1.5 通用会话引擎（推荐直接用）

`src/engine/session-engine.ts` 把 BuildFlow 的会话编排逻辑抽成了与 ORM/框架无关的 engine：

```ts
import { createSessionEngine } from "./src/engine";

const engine = createSessionEngine({
  store,          // SessionStore：会话 + 消息的读写（Prisma / Drizzle / 内存）
  pipeline,       // PipelineAdapter：项目步骤的读取、单步执行、暂停/继续、审核、重试、指导
  understand,     // (input) => understandRequirement(input, deps)
  createProject,  // ({ session, budgetCap }) => { projectId }，Step1 复用理解结果并计费
  isPauseError,   // 可选：判断预算/余额类错误（暂停而非失败）
});

await engine.createSession({ requirement, customerId, modelId });
await engine.refineSession(id, "补充需求");
await engine.confirmSession(id, { budgetCap: 5000 });
await engine.tickSession(id);                 // 每次只推进一步
await engine.interveneSession(id, { action: "guidance", content: "课时不能为负" });
const detail = await engine.getDetail(id);    // 直接喂给 AgentSessionView
```

两个适配器接口见 `src/engine/types.ts`：

- `SessionStore`：`createSession / getSession / updateSession / claimTick / releaseTick / appendMessage / listMessages / listUserMessages`
  - `claimTick` 必须是原子操作（只有 `status=RUNNING` 且未锁/锁过期才成功），防止并发 tick 重复执行
- `PipelineAdapter`：`getSnapshot / executeStep / pauseProject / resumeProject / setGuidance / decideReview / retryBlockedStep`

引擎行为与 BuildFlow 的 `sessions.ts` 一致，`tests/engine.test.mts` 用内存适配器验证了完整链路。BuildFlow 目前仍使用内联的 `sessions.ts`（`examples/reference`），后续可切到 engine。

## 2. API 契约（UI 组件会调用）

| 方法 | 路径 | 入参 | 返回 |
| --- | --- | --- | --- |
| POST | `/api/agent/sessions` | `{customerId, title?, requirement, modelId?}` | `{id, session}` |
| GET | `/api/agent/sessions` | — | `{sessions}` |
| GET | `/api/agent/sessions/[id]` | — | 见下方 Detail |
| POST | `/api/agent/sessions/[id]/message` | `{content}` | Detail |
| POST | `/api/agent/sessions/[id]/action` | `{action: confirm\|pause\|resume\|retry\|approve\|reject\|tick, content?, budgetCap?}` | Detail |

Detail 结构（`AgentSessionView` 依赖）：

```ts
{
  session: { id, title, requirement, status, customerId, projectId, modelId, provider, model, promptTokens, completionTokens, estimatedCost, structured, plan, questions },
  messages: [{ id, role, kind, content, meta, createdAt }],
  project: { id, name, status, currentStep, consumed, budgetCap, guidance, customerName, customerBalance, steps: [{ id, stepNo, name, agent, status, statusLabel, output, note, startedAt, finishedAt }] } | null,
  runs: [{ id, stepNo, agent, status, provider, model, promptTokens, completionTokens, creditsCharged, createdAt }],
  pendingReview: { id, stepNo, status } | null,
  generatedFiles: { path }[]
}
```

## 3. 会话服务实现要点（参考 examples/reference/sessions.ts）

1. **createAgentSession**：创建会话 → 调 `understandRequirement(requirement, deps)` → 保存 `structuredJson/planJson/questionsJson` 与 token 用量 → 写 `user` + `assistant(plan)` 两条消息。
2. **refineAgentSession**：仅 `WAITING_CONFIRM` 可用；写入用户消息，带上所有补充重新理解。
3. **confirmAgentSession**：仅 `WAITING_CONFIRM`；用已保存的 structured 创建项目（**不要重复调用需求理解模型**），Step1 直接完成并计费（基础费 + 理解阶段 tokens）；会话状态 → `RUNNING`。
4. **tickAgentSession**（核心驱动）：
   - `updateMany({where:{id,status:'RUNNING',OR:[{busyUntil:null},{busyUntil:{lt:now}}]}, data:{busyUntil: now+150s}})` 原子抢占
   - 项目 `REVIEW` → 会话 `WAITING_REVIEW`；`PAUSED` → 会话 `PAUSED`；有 `BLOCKED/REJECTED` 步骤 → 会话 `PAUSED`
   - 找第一个 `stepNo>=2 && status!=='DONE'` 的步骤；`stepNo===5` → `WAITING_REVIEW`
   - 执行前写一条 `kind=step,meta={status:'RUNNING'}` 消息；执行这一步骤；成功写 `kind=step,meta={...,status:'DONE',provider,model,promptTokens,completionTokens,creditsCharged}`
   - `finally` 清空 `busyUntil`
5. **interveneAgentSession**：pause / resume / guidance / retry / approve / reject，语义见 BuildFlow 实现。
6. 失败与费用：计费错误（预算封顶/余额不足）应暂停项目与会话，不要标成 FAILED，方便用户充值/调预算后继续。

## 4. 需求理解技能

`understandRequirement(input, deps)`：

```ts
const u = await understandRequirement(
  { requirement, projectName, modelId, customerAnswers },
  {
    domain: "少儿艺体教培",
    stepNames: ["需求接收与结构化", ...],     // 7 个
    templates: [],                            // 可选
    fallback: (req, name) => myLocalStructure(req, name),
    fallbackQuestions: (req) => [...],        // 可选
  }
);
```

输出包含 `structured / plan / questions / assumptions / provider / model / promptTokens / completionTokens / estimatedCost`。
模型失败或未配置时走 `fallback`，`provider = "local-rules"`。

**提示**：理解阶段的输出要短（本仓库默认 6 个功能点、≤3 个问题、7 条计划），否则大模型容易超时；超时后会在 45s 降级到本地规则。

## 5. 模型配置

`MODEL_ENDPOINTS` 是 JSON 数组：

```json
[{
  "id": "hy3-preview",
  "name": "cloudbase",
  "label": "混元 hy3-preview",
  "baseUrl": "https://<envId>.api.tcloudbasegateway.com/v1/ai/cloudbase",
  "apiKey": "<API Key>",
  "model": "hy3-preview",
  "inputPricePerM": 2,
  "outputPricePerM": 8,
  "creditsPer1kInput": 1,
  "creditsPer1kOutput": 4,
  "priority": 0
}]
```

- `inputPricePerM / outputPricePerM`：平台成本（可记录到内部计量，避免与客户 credits 混算）
- `creditsPer1kInput / creditsPer1kOutput`：客户侧单价，按实际 token 用量换算
- 也可用旧的单端点环境变量 `MODEL_API_KEY / MODEL_BASE_URL / MODEL_NAME`

## 6. 样式

`src/react/*` 使用 Tailwind 与以下组件类：`card`、`btn-primary`、`btn-ghost`、`input`、`label`，以及 `brand` 色板和 `shadow-card`。复制 `src/styles/agent-workbench.css` 后在 `tailwind.config` 里：

```js
theme: { extend: {
  colors: { brand: { 50:'#eef2ff',100:'#e0e7ff',400:'#818cf8',600:'#4f46e5',700:'#4338ca' } },
  boxShadow: { card: '0 1px 2px 0 rgb(15 23 42 / 0.04)' },
} }
```

## 7. 安全与多租户

- 所有接口先取会话，再用会话的 `customerId` 做鉴权（`guardApi({customerId})` 这类），防止跨租户。
- 会话页/API 不要把 provider key 返回给前端。
- 模型价格配置只在服务端。

## 8. 后续增强路线

- 把会话驱动抽成纯 TypeScript engine + `SessionStore`/`PipelineAdapter` 接口，BuildFlow 改为引用 npm 包
- 步骤级轮询升级为 SSE / 流式 token
- 通用工具调用（读文件、跑测试、修 Bug）的开放式 Agent 步骤
- 支持多步骤并行 / 取消正在执行的步骤
