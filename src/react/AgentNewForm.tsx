"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Sparkles } from "lucide-react";
import { Card } from "./ui";

type CustomerOption = { id: string; name: string };
type ModelOption = { id: string; label: string; creditsPer1kInput: number; creditsPer1kOutput: number };

export default function AgentNewForm({
  customers,
  models,
}: {
  customers: CustomerOption[];
  models: ModelOption[];
}) {
  const router = useRouter();
  const [customerId, setCustomerId] = useState(customers[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [requirement, setRequirement] = useState("");
  const [modelId, setModelId] = useState("auto");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!requirement.trim()) return setError("请先描述你的需求");
    if (!customerId) return setError("请选择机构");
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/agent/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerId,
          title: title.trim() || undefined,
          requirement: requirement.trim(),
          modelId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "创建会话失败");
      router.push(`/agent/${data.id}`);
    } catch (err: any) {
      setError(err.message ?? "创建会话失败");
      setLoading(false);
    }
  }

  return (
    <Card className="p-6">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="label">所属机构</label>
            <select className="input" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">项目名称（可选）</label>
            <input
              className="input"
              placeholder="不填就按需求自动命名"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
        </div>

        <div>
          <label className="label">你的需求（用大白话说就行）</label>
          <textarea
            className="input min-h-[150px] resize-y"
            placeholder="例如：想做一个让家长看课表、接收上课提醒、查看剩余课时的微信小程序；后台要能排课、签到消课、群发通知，还要能看到每个学员的课时台账。"
            value={requirement}
            onChange={(e) => setRequirement(e.target.value)}
          />
        </div>

        <div>
          <label className="label">交付模型</label>
          <select className="input" value={modelId} onChange={(e) => setModelId(e.target.value)}>
            {(models.length ? models : [{ id: "auto", label: "平台默认（自动择优）", creditsPer1kInput: 1, creditsPer1kOutput: 4 }]).map((m) => (
              <option key={m.id} value={m.id}>
                {m.label} · 输入 {m.creditsPer1kInput} / 输出 {m.creditsPer1kOutput} credits 每千 token
              </option>
            ))}
          </select>
        </div>

        {error && <p className="text-sm text-rose-600">{error}</p>}

        <div className="flex items-center gap-3 border-t border-slate-100 pt-4">
          <button type="submit" className="btn-primary" disabled={loading}>
            {loading ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}
            {loading ? "正在理解需求..." : "开始理解需求"}
          </button>
          <span className="text-xs text-slate-400">先理解、再确认、然后才开始 7 步交付；每一步都能看到进展并随时介入</span>
        </div>
      </form>
    </Card>
  );
}
