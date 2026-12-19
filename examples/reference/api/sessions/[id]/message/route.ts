import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { guardApi } from "@/lib/auth/guard";
import {
  refineAgentSession,
  interveneAgentSession,
  getAgentSessionDetail,
  SessionError,
} from "@/lib/agent/sessions";

// 待确认阶段：补充需求 → 重新理解；交付阶段：作为介入指导写入项目后续提示词
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = (await req.json()) as { content?: string };
    const content = (body.content ?? "").trim();
    if (!content) return NextResponse.json({ error: "请输入内容" }, { status: 400 });

    const session = await prisma.agentSession.findUnique({
      where: { id },
      select: { customerId: true, status: true },
    });
    if (!session) return NextResponse.json({ error: "会话不存在" }, { status: 404 });
    const guard = await guardApi({ customerId: session.customerId });
    if (guard.error) return guard.error;

    if (session.status === "WAITING_CONFIRM") {
      await refineAgentSession(id, content);
    } else if (session.status === "COMPLETED" || session.status === "FAILED") {
      return NextResponse.json({ error: "会话已结束，请新建会话" }, { status: 409 });
    } else {
      await interveneAgentSession(id, { action: "guidance", content });
    }
    const detail = await getAgentSessionDetail(id);
    return NextResponse.json(detail);
  } catch (err: any) {
    const code = err instanceof SessionError ? err.code : 500;
    return NextResponse.json({ error: err.message ?? "发送失败" }, { status: code });
  }
}
