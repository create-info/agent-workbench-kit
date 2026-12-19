"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Bot,
  Check,
  CircleDot,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { Badge, Card, ProgressBar } from "./ui";

const STATUS: Record<string, { label: string; tone: string }> = {
  UNDERSTANDING: { label: "理解中", tone: "blue" },
  WAITING_CONFIRM: { label: "待确认计划", tone: "amber" },
  RUNNING: { label: "交付中", tone: "blue" },
  WAITING_REVIEW: { label: "待人工监理", tone: "amber" },
  PAUSED: { label: "已暂停", tone: "red" },
  COMPLETED: { label: "已完成", tone: "green" },
  FAILED: { label: "失败", tone: "red" },
};

const STEP_TONE: Record<string, string> = {
  DONE: "bg-emerald-500",
  RUNNING: "bg-blue-500 animate-pulse",
  BLOCKED: "bg-rose-500",
  REJECTED: "bg-rose-500",
  PENDING: "bg-slate-200",
};

type Detail = any;

export default function AgentSessionView({ initial }: { initial: Detail }) {
  const id = initial.session.id as string;
  const [detail, setDetail] = useState<Detail>(initial);
  const [input, setInput] = useState("");
  const [budgetCap, setBudgetCap] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const tickInFlight = useRef(false);
  const alive = useRef(true);
  const bottomRef = useRef<HTMLDivElement>(null);

  const session = detail.session;
  const status = session.status as string;
  const pendingReview = detail.pendingReview;
  const project = detail.project;

  async function refresh(): Promise<Detail | null> {
    try {
      const res = await fetch(`/api/agent/sessions/${id}`);
      if (!res.ok) return null;
      const data = await res.json();
      if (alive.current) setDetail(data);
      return data;
    } catch {
      return null;
    }
  }

  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => {
      const d = await refresh();
      if (alive.current && d?.session?.status === "RUNNING" && !tickInFlight.current) {
        tickInFlight.current = true;
        try {
          await fetch(`/api/agent/sessions/${id}/action`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "tick" }),
          });
        } catch {
          // 网络抖动时下一轮继续
        }
        tickInFlight.current = false;
        if (alive.current) await refresh();
      }
      if (alive.current) timer = setTimeout(loop, 1500);
    };
    loop();
    return () => {
      alive.current = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [detail.messages?.length]);

  async function act(action: string, content?: string) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/agent/sessions/${id}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          content,
          budgetCap: budgetCap ? Number(budgetCap) : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "操作失败");
      setDetail(data);
    } catch (err: any) {
      setError(err.message ?? "操作失败");
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    if (!input.trim()) return;
    setSending(true);
    setError("");
    try {
      const res = await fetch(`/api/agent/sessions/${id}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: input.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "发送失败");
      setInput("");
      setDetail(data);
    } catch (err: any) {
      setError(err.message ?? "发送失败");
    } finally {
      setSending(false);
    }
  }

  const planItems: any[] = project?.steps ?? (session.plan ?? []);
  const totalCredits = project?.consumed ?? 0;
  const doneCount = (project?.steps ?? []).filter((s: any) => s.status === "DONE").length;
  const runsByStep = new Map<number, any>();
  for (const r of detail.runs ?? []) runsByStep.set(r.stepNo, r);

  return (
    <div className="grid gap-6 lg:grid-cols-5">
      <div className="space-y-4 lg:col-span-3">
        <Card className="flex flex-wrap items-center justify-between gap-3 p-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold text-slate-900">{session.title}</h1>
              <Badge tone={STATUS[status]?.tone ?? "gray"}>{STATUS[status]?.label ?? status}</Badge>
              {session.model && (
                <span className="text-xs text-slate-400">
                  {session.provider} · {session.model}
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-slate-500">
              {project
                ? `已消耗 ${totalCredits.toFixed(2)} credits · 进度 ${doneCount}/7 · 客户余额 ${project.customerBalance.toFixed(2)}`
                : `理解阶段消耗 ${session.promptTokens + session.completionTokens} tokens（确认开始交付时一并计入 Step1）`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {status === "WAITING_CONFIRM" && (
              <>
                <input
                  className="input w-28 py-1.5 text-xs"
                  type="number"
                  min="0"
                  placeholder="预算封顶"
                  value={budgetCap}
                  onChange={(e) => setBudgetCap(e.target.value)}
                  title="0 / 留空表示不设预算封顶"
                />
                <button className="btn-primary text-xs" disabled={busy} onClick={() => act("confirm")}>
                  {busy ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                  确认并开始交付
                </button>
              </>
            )}
            {status === "RUNNING" && (
              <button className="btn-ghost text-xs" disabled={busy} onClick={() => act("pause")}>
                <Pause size={13} /> 暂停
              </button>
            )}
            {status === "PAUSED" && (
              <>
                <button className="btn-primary text-xs" disabled={busy} onClick={() => act("resume")}>
                  <Play size={13} /> 继续
                </button>
                <button className="btn-ghost text-xs" disabled={busy} onClick={() => act("retry")}>
                  <RotateCcw size={13} /> 重试当前步骤
                </button>
              </>
            )}
            {pendingReview && (
              <>
                <button
                  className="btn-primary text-xs"
                  disabled={busy}
                  onClick={() => act("approve", input.trim() || undefined)}
                >
                  <Check size={13} /> 监理通过
                </button>
                <button
                  className="btn-ghost text-xs text-rose-600"
                  disabled={busy}
                  onClick={() => act("reject", input.trim() || "打回重新修改")}
                >
                  <X size={13} /> 打回
                </button>
              </>
            )}
            {project && (
              <Link href={`/workbench/${project.id}`} className="btn-ghost text-xs">
                项目详情
              </Link>
            )}
          </div>
        </Card>

        {error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-600">{error}</p>}

        <Card className="p-5">
          <div className="max-h-[62vh] space-y-3 overflow-y-auto pr-1">
            {(detail.messages ?? []).map((m: any) => {
              if (m.role === "user" || m.kind === "guidance") {
                return (
                  <div key={m.id} className="flex justify-end">
                    <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-brand-600 px-4 py-2.5 text-sm text-white">
                      {m.kind === "guidance" && (
                        <span className="mb-1 block text-[10px] uppercase tracking-wide text-white/70">介入指导</span>
                      )}
                      {m.content}
                    </div>
                  </div>
                );
              }
              const isError = m.kind === "error";
              const isReview = m.kind === "review";
              return (
                <div key={m.id} className="flex gap-2.5">
                  <div
                    className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
                      isError ? "bg-rose-100 text-rose-600" : isReview ? "bg-amber-100 text-amber-600" : "bg-brand-50 text-brand-600"
                    }`}
                  >
                    {isError ? <X size={14} /> : isReview ? <ShieldCheck size={14} /> : <Bot size={14} />}
                  </div>
                  <div
                    className={`max-w-[88%] rounded-2xl rounded-bl-sm px-4 py-2.5 text-sm ${
                      isError
                        ? "bg-rose-50 text-rose-700"
                        : isReview
                        ? "bg-amber-50 text-amber-900"
                        : m.kind === "step"
                        ? "bg-slate-50 text-slate-700"
                        : "border border-slate-200 bg-white text-slate-700"
                    }`}
                  >
                    <div className="whitespace-pre-wrap leading-relaxed">{m.content}</div>
                    {m.meta && (m.meta.promptTokens !== undefined || m.meta.creditsCharged !== undefined) && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                        {m.meta.model && <span>{m.meta.provider} · {m.meta.model}</span>}
                        {m.meta.promptTokens !== undefined && (
                          <span>输入 {m.meta.promptTokens} / 输出 {m.meta.completionTokens} tokens</span>
                        )}
                        {m.meta.creditsCharged !== undefined && <span>扣费 {Number(m.meta.creditsCharged).toFixed(2)} credits</span>}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
            {status === "RUNNING" && (
              <div className="flex items-center gap-2 pl-10 text-xs text-slate-400">
                <Loader2 size={12} className="animate-spin" /> 正在执行下一步…
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {status !== "COMPLETED" && status !== "FAILED" && (
            <div className="mt-4 border-t border-slate-100 pt-4">
              <div className="flex items-end gap-2">
                <textarea
                  className="input min-h-[44px] flex-1 resize-y py-2"
                  rows={1}
                  placeholder={
                    status === "WAITING_CONFIRM"
                      ? "补充/修改你的需求，我会重新理解（不填可直接确认）"
                      : "随时介入：例如「课时不能为负」「先别部署，把退费逻辑补上」"
                  }
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      send();
                    }
                  }}
                />
                <button className="btn-primary" disabled={sending || !input.trim()} onClick={send}>
                  {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} 发送
                </button>
              </div>
            </div>
          )}
        </Card>
      </div>

      <div className="space-y-4 lg:col-span-2">
        <Card className="p-5">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-900">
            <CircleDot size={15} className="text-brand-600" /> 7 步交付计划
          </h2>
          {project && <ProgressBar value={(doneCount / 7) * 100} tone="green" />}
          <div className="mt-3 space-y-2">
            {planItems.map((p: any) => {
              const run = runsByStep.get(p.stepNo);
              const st = p.status ?? "PENDING";
              const label = p.statusLabel ?? "待执行";
              return (
                <div key={p.stepNo} className="flex items-start gap-2.5">
                  <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${STEP_TONE[st] ?? "bg-slate-200"}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-slate-700">
                        {p.stepNo}. {p.name}
                      </span>
                      {project && <span className="text-[10px] text-slate-400">{label}</span>}
                    </div>
                    {p.deliverable && <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">{p.deliverable}</p>}
                    {project && p.output && p.stepNo <= 2 && (
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">{String(p.output).slice(0, 120)}</p>
                    )}
                    {run && (
                      <p className="mt-0.5 text-[10px] text-slate-400">
                        {run.provider} · {run.model} · {run.promptTokens}/{run.completionTokens} tokens · {run.creditsCharged.toFixed(2)} credits
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>

        {project?.guidance && (
          <Card className="p-4">
            <h2 className="mb-1 text-xs font-semibold text-amber-700">当前生效的介入指导</h2>
            <p className="whitespace-pre-wrap text-xs text-slate-600">{project.guidance}</p>
          </Card>
        )}

        <Card className="p-4 text-xs leading-relaxed text-slate-500">
          <p className="font-semibold text-slate-700">怎么介入？</p>
          <p className="mt-1">· 待确认阶段：直接回复补充需求，会重新理解；确认后才开始扣 Step1 费用。</p>
          <p className="mt-1">· 交付中：发消息会写入后续 Agent 的提示词；可暂停、继续、重试当前步骤。</p>
          <p className="mt-1">· Step5 人工监理：可在这里通过/打回，或去审核面板逐项检查。</p>
          <p className="mt-1">· 页面每 1.5 秒自动轮询，实时看到每一步开始、完成和 token 扣费。</p>
        </Card>
      </div>
    </div>
  );
}
