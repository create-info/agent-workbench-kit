import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { guardApi } from "@/lib/auth/guard";
import { getAgentSessionDetail } from "@/lib/agent/sessions";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await prisma.agentSession.findUnique({
    where: { id },
    select: { customerId: true },
  });
  if (!session) return NextResponse.json({ error: "会话不存在" }, { status: 404 });
  const guard = await guardApi({ customerId: session.customerId });
  if (guard.error) return guard.error;
  const detail = await getAgentSessionDetail(id);
  if (!detail) return NextResponse.json({ error: "会话不存在" }, { status: 404 });
  return NextResponse.json(detail);
}
