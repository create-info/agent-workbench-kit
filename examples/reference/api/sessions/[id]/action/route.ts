import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { guardApi } from "@/lib/auth/guard";
import {
  confirmAgentSession,
  interveneAgentSession,
  tickAgentSession,
  getAgentSessionDetail,
  SessionError,
} from "@/lib/agent/sessions";

const ACTIONS = new Set([
  "confirm", "pause", "resume", "retry", "approve", "reject", "tick",
]);

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = (await req.json()) as {
      action?: string;
      content?: string;
      budgetCap?: number;
    };
    const action = body.action ?? "";
    if (!ACTIONS.has(action)) {
      return NextResponse.json({ error: "不支持的操作" }, { status: 400 });
    }

    const session = await prisma.agentSession.findUnique({
      where: { id },
      select: { customerId: true },
    });
    if (!session) return NextResponse.json({ error: "会话不存在" }, { status: 404 });
    const guard = await guardApi({ customerId: session.customerId });
    if (guard.error) return guard.error;

    if (action === "confirm") {
      await confirmAgentSession(id, { budgetCap: body.budgetCap });
    } else if (action === "tick") {
      await tickAgentSession(id);
    } else {
      await interveneAgentSession(id, { action, content: body.content });
    }
    const detail = await getAgentSessionDetail(id);
    return NextResponse.json(detail);
  } catch (err: any) {
    const code = err instanceof SessionError ? err.code : 500;
    return NextResponse.json({ error: err.message ?? "操作失败" }, { status: code });
  }
}
