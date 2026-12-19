import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { guardApi } from "@/lib/auth/guard";
import { scopedCustomerId } from "@/lib/auth/session";
import { createAgentSession, SessionError } from "@/lib/agent/sessions";

// 列表：创始人看全部，客户只看自己机构
export async function GET() {
  const guard = await guardApi();
  if (guard.error) return guard.error;
  const scope = guard.session ? scopedCustomerId(guard.session) : null;
  const sessions = await prisma.agentSession.findMany({
    where: scope ? { customerId: scope } : {},
    orderBy: { updatedAt: "desc" },
    take: 50,
    select: {
      id: true,
      title: true,
      status: true,
      customerId: true,
      projectId: true,
      modelId: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  return NextResponse.json({ sessions });
}

// 新建会话：先理解需求（不启动流水线）
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      requirement?: string;
      title?: string;
      customerId?: string;
      modelId?: string;
    };
    const guard = await guardApi({ customerId: body.customerId ?? undefined });
    if (guard.error) return guard.error;
    const session = await createAgentSession({
      requirement: body.requirement,
      title: body.title,
      customerId: body.customerId,
      forcedCustomerId: scopedCustomerId(guard.session!),
      modelId: body.modelId,
    });
    return NextResponse.json({ id: session.id, session });
  } catch (err: any) {
    const code = err instanceof SessionError ? err.code : 500;
    return NextResponse.json({ error: err.message ?? "创建会话失败" }, { status: code });
  }
}
