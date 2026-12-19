// 通用会话引擎回归：用内存 Store + 假流水线验证「理解 → 确认 → 逐步执行 → 介入/审核」。
import assert from "assert";
import {
  createSessionEngine,
  type MessageRecord,
  type PipelineAdapter,
  type ProjectSnapshot,
  type SessionRecord,
  type SessionStore,
} from "../src/engine/index";
import type { RequirementUnderstanding } from "../src/server/requirement-understanding";

let seq = 0;
const now = () => new Date(2026, 0, 1, 0, 0, seq++);

class MemStore implements SessionStore {
  sessions = new Map<string, SessionRecord>();
  messages: MessageRecord[] = [];

  async createSession(input: Parameters<SessionStore["createSession"]>[0]) {
    const id = `s${this.sessions.size + 1}`;
    const d = new Date();
    const s: SessionRecord = {
      id, title: input.title, requirement: input.requirement, customerId: input.customerId,
      modelId: input.modelId, status: input.status ?? "UNDERSTANDING", projectId: null,
      provider: null, model: null, promptTokens: 0, completionTokens: 0, estimatedCost: 0,
      structuredJson: null, planJson: null, questionsJson: null, busyUntil: null,
      createdAt: d, updatedAt: d,
    };
    this.sessions.set(id, s);
    return s;
  }
  async getSession(id: string) { return this.sessions.get(id) ?? null; }
  async updateSession(id: string, patch: Partial<SessionRecord>) {
    const s = this.sessions.get(id)!;
    Object.assign(s, patch, { updatedAt: new Date() });
    return s;
  }
  async claimTick(id: string, current: Date, lockMs: number) {
    const s = this.sessions.get(id);
    if (!s || s.status !== "RUNNING") return false;
    if (s.busyUntil && s.busyUntil > current) return false;
    s.busyUntil = new Date(current.getTime() + lockMs);
    return true;
  }
  async releaseTick(id: string) {
    const s = this.sessions.get(id);
    if (s) s.busyUntil = null;
  }
  async appendMessage(sessionId: string, m: { role: string; kind: string; content: string; meta?: unknown }) {
    this.messages.push({
      id: `m${this.messages.length + 1}`, sessionId, role: m.role, kind: m.kind,
      content: m.content, metaJson: m.meta === undefined ? null : JSON.stringify(m.meta), createdAt: new Date(),
    });
  }
  async listMessages(sessionId: string) { return this.messages.filter((m) => m.sessionId === sessionId); }
  async listUserMessages(sessionId: string) {
    return this.messages.filter((m) => m.sessionId === sessionId && m.role === "user").map((m) => ({ content: m.content }));
  }
}

class FakePipeline implements PipelineAdapter {
  snapshot: ProjectSnapshot;
  constructor() {
    this.snapshot = {
      project: {
        id: "p1", name: "演示项目", status: "IN_PROGRESS", currentStep: 2, consumed: 0, budgetCap: 5000,
        guidance: null, customerName: "演示机构", customerBalance: 1000,
        steps: Array.from({ length: 7 }, (_, i) => ({
          id: `step${i + 1}`, stepNo: i + 1, name: `Step${i + 1}`, agent: "Agent",
          status: i === 0 ? "DONE" : i === 1 ? "RUNNING" : "PENDING", output: null, note: null,
        })),
      },
      runs: [], pendingReview: null,
    };
  }
  async getSnapshot() { return JSON.parse(JSON.stringify(this.snapshot)); }
  async executeStep(projectId: string, step: any) {
    const s = this.snapshot.project.steps.find((x) => x.id === step.id)!;
    s.status = "DONE";
    if (step.stepNo === 4) {
      this.snapshot.project.steps[4].status = "PENDING";
      this.snapshot.pendingReview = { id: "rev1", stepNo: 5 };
      this.snapshot.project.status = "REVIEW";
    }
    if (step.stepNo === 7) this.snapshot.project.status = "LAUNCHED";
    this.snapshot.runs.push({ stepNo: step.stepNo, provider: "fake", model: "fake-model", promptTokens: 100, completionTokens: 50, creditsCharged: 12 });
  }
  async pauseProject() { this.snapshot.project.status = "PAUSED"; }
  async resumeProject() { this.snapshot.project.status = "IN_PROGRESS"; }
  async setGuidance(_pid: string, g: string) { this.snapshot.project.guidance = g; }
  async decideReview(_id: string, action: "APPROVE" | "REJECT") {
    if (action === "APPROVE") {
      this.snapshot.pendingReview = null;
      this.snapshot.project.steps[4].status = "DONE";
      this.snapshot.project.status = "IN_PROGRESS";
      return { approved: true };
    }
    this.snapshot.project.steps[4].status = "REJECTED";
    this.snapshot.project.status = "PAUSED";
    return { approved: false };
  }
  async retryBlockedStep() { return null; }
}

const understanding: RequirementUnderstanding = {
  summary: "演示需求理解", assumptions: ["假设1"],
  questions: [{ question: "问题1", why: "原因" }],
  plan: Array.from({ length: 7 }, (_, i) => ({ stepNo: i + 1, name: `Step${i + 1}`, deliverable: `产出${i + 1}` })),
  structured: {
    summary: "结构化需求", features: [{ name: "功能1", priority: "高" }],
    boundaries: [], exclusions: [], acceptance: [], estimate: { min: 1, max: 2 },
    budgetSuggestion: 2, risks: [], engine: "model",
  },
  provider: "fake", model: "fake-model", modelId: "fake", creditsPer1kInput: 1, creditsPer1kOutput: 4,
  promptTokens: 500, completionTokens: 200, estimatedCost: 0.01,
};

const store = new MemStore();
const pipeline = new FakePipeline();
let projectCreated = false;
const engine = createSessionEngine({
  store, pipeline,
  understand: async () => understanding,
  createProject: async () => { projectCreated = true; return { projectId: "p1" }; },
  isPauseError: () => false,
  now,
  lockMs: 60_000,
});

const session = await engine.createSession({ requirement: "做一个演示需求", customerId: "c1", modelId: "fake" });
assert.equal(session.status, "WAITING_CONFIRM");
assert.equal(JSON.parse(session.planJson!).length, 7);
assert.equal((await store.listMessages(session.id)).length, 2);
console.log("✓ 新建会话先理解需求：7 步计划 + 两条消息，状态待确认");

await engine.refineSession(session.id, "补充：主要给家长用");
assert.equal((await store.listMessages(session.id)).length, 4);
console.log("✓ 待确认阶段补充需求会重新理解");

const confirmed = await engine.confirmSession(session.id, { budgetCap: 5000 });
assert.equal(confirmed.projectId, "p1");
assert.equal(projectCreated, true);
assert.equal((await store.getSession(session.id))!.status, "RUNNING");
console.log("✓ 确认后才创建项目并进入执行状态");

await engine.interveneSession(session.id, { action: "pause" });
assert.equal((await store.getSession(session.id))!.status, "PAUSED");
await engine.interveneSession(session.id, { action: "resume" });
assert.equal((await store.getSession(session.id))!.status, "RUNNING");
console.log("✓ 支持暂停 / 继续");

for (let i = 0; i < 6 && (await store.getSession(session.id))!.status === "RUNNING"; i++) {
  await engine.tickSession(session.id);
}
assert.equal((await store.getSession(session.id))!.status, "WAITING_REVIEW");
assert.equal(pipeline.snapshot.pendingReview?.stepNo, 5);
const stepMessages = (await store.listMessages(session.id)).filter((m) => m.kind === "step");
assert.ok(stepMessages.some((m) => m.content.includes("Step3")));
assert.ok(JSON.parse(stepMessages.find((m) => m.content.includes("Step3 完成"))!.metaJson!).creditsCharged > 0);
console.log("✓ tick 每次只执行一步，到人工监理停下，步骤消息带 token/扣费");

await engine.interveneSession(session.id, { action: "guidance", content: "课时不能为负" });
assert.equal(pipeline.snapshot.project.guidance, "课时不能为负");
console.log("✓ 介入指导写入项目，后续步骤可读取");

await engine.interveneSession(session.id, { action: "approve", content: "通过" });
assert.equal((await store.getSession(session.id))!.status, "RUNNING");
for (let i = 0; i < 4 && (await store.getSession(session.id))!.status !== "COMPLETED"; i++) {
  await engine.tickSession(session.id);
}
assert.equal((await store.getSession(session.id))!.status, "COMPLETED");
assert.equal(pipeline.snapshot.project.status, "LAUNCHED");
console.log("✓ 审核通过后继续执行并自动完成");

const detail = await engine.getDetail(session.id);
assert.equal(detail?.session.status, "COMPLETED");
assert.ok((detail?.messages.length ?? 0) > 6);
assert.ok((detail?.runs.length ?? 0) >= 5);
console.log("✓ getDetail 返回完整 Detail，可直接喂给 AgentSessionView");

console.log("\n通用会话引擎回归测试全部通过");
