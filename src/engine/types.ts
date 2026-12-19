// 通用会话引擎的数据契约：宿主用自己的 ORM / 数据表实现 SessionStore 与 PipelineAdapter 即可。
export type SessionStatus =
  | "UNDERSTANDING"
  | "WAITING_CONFIRM"
  | "RUNNING"
  | "WAITING_REVIEW"
  | "PAUSED"
  | "COMPLETED"
  | "FAILED";

export type SessionRecord = {
  id: string;
  title: string;
  requirement: string;
  status: SessionStatus | string;
  customerId: string;
  projectId: string | null;
  modelId: string;
  provider: string | null;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  estimatedCost: number;
  structuredJson: string | null;
  planJson: string | null;
  questionsJson: string | null;
  busyUntil?: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type MessageRecord = {
  id: string;
  sessionId: string;
  role: string;
  kind: string;
  content: string;
  metaJson: string | null;
  createdAt: Date;
};

export type StepRecord = {
  id: string;
  stepNo: number;
  name: string;
  agent?: string;
  status: string;
  statusLabel?: string;
  output?: string | null;
  note?: string | null;
  startedAt?: Date | null;
  finishedAt?: Date | null;
};

export type ProjectRecord = {
  id: string;
  name: string;
  status: string;
  currentStep: number;
  consumed: number;
  budgetCap: number;
  guidance?: string | null;
  customerName?: string;
  customerBalance?: number;
  steps: StepRecord[];
};

export type RunRecord = {
  stepNo: number;
  provider?: string | null;
  model?: string | null;
  promptTokens?: number;
  completionTokens?: number;
  creditsCharged?: number;
};

export type PendingReview = { id: string; stepNo: number; status?: string };

export type ProjectSnapshot = {
  project: ProjectRecord;
  runs: RunRecord[];
  pendingReview: PendingReview | null;
};

export interface SessionStore {
  createSession(input: {
    title: string;
    requirement: string;
    customerId: string;
    modelId: string;
    status?: string;
  }): Promise<SessionRecord>;
  getSession(id: string): Promise<SessionRecord | null>;
  updateSession(id: string, patch: Partial<SessionRecord>): Promise<SessionRecord>;
  /** 原子抢占 tick：仅当 status=RUNNING 且未锁（或锁过期）时成功 */
  claimTick(id: string, now: Date, lockMs: number): Promise<boolean>;
  releaseTick(id: string): Promise<void>;
  appendMessage(
    sessionId: string,
    message: { role: string; kind: string; content: string; meta?: unknown }
  ): Promise<void>;
  listMessages(sessionId: string): Promise<MessageRecord[]>;
  listUserMessages(sessionId: string): Promise<{ content: string }[]>;
}

export interface PipelineAdapter {
  /** 读取项目当前状态、步骤、运行记录与待审核卡点 */
  getSnapshot(projectId: string): Promise<ProjectSnapshot | null>;
  /** 只执行传入的那一步（宿主负责步骤状态与计费） */
  executeStep(projectId: string, step: StepRecord): Promise<void>;
  pauseProject(projectId: string): Promise<void>;
  resumeProject(projectId: string): Promise<void>;
  setGuidance(projectId: string, guidance: string): Promise<void>;
  /** 处理人工监理：返回 approved */
  decideReview(reviewId: string, action: "APPROVE" | "REJECT", comment?: string): Promise<{ approved: boolean }>;
  /** 重置并返回需要重试的受阻步骤；没有则返回 null */
  retryBlockedStep(projectId: string): Promise<{ stepNo: number; status: "RUNNING" | "WAITING_REVIEW" } | null>;
}
