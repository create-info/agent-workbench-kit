// Next.js（App Router）适配：cookie 会话、页面守卫、API 守卫、登录/注册/登出路由工厂。
// 使用方只需一行：
//   const auth = createNextAuth({ secret: process.env.AUTH_SECRET!, enabled: true, store: prismaAuthStore });
//   export const POST = auth.loginHandler; // app/api/auth/login/route.ts
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import {
  AuthError,
  createToken,
  parseToken,
  registerAccount,
  verifyLogin,
  type AuthSession,
  type AuthStore,
  type RegisterInput,
} from "./core";

export type NextAuthOptions = {
  secret: string;
  enabled?: boolean; // false = 演示模式，所有守卫放行并返回 demoSession
  cookieName?: string; // 默认 bf_session
  loginPath?: string; // 默认 /login
  homePath?: string; // 客户角色访问创始人页面时的去处，默认 /workbench
  demoSession?: AuthSession;
  ttlMs?: number;
  store?: AuthStore; // 提供后可生成 login/register 路由
  onRegister?: (created: { userId: string; customerId: string | null }) => void | Promise<void>;
};

const DEFAULT_DEMO: AuthSession = {
  userId: "demo",
  role: "FOUNDER",
  customerId: null,
  name: "创始人（演示）",
};

export function createNextAuth(opts: NextAuthOptions) {
  const enabled = opts.enabled ?? false;
  const cookieName = opts.cookieName ?? "bf_session";
  const loginPath = opts.loginPath ?? "/login";
  const homePath = opts.homePath ?? "/workbench";
  const demoSession = opts.demoSession ?? DEFAULT_DEMO;
  const ttlMs = opts.ttlMs;

  function setSessionCookie(res: NextResponse, session: AuthSession) {
    res.cookies.set(cookieName, createToken(session, opts.secret, ttlMs), {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: Math.floor((ttlMs ?? 7 * 24 * 60 * 60 * 1000) / 1000),
    });
  }

  async function getSession(): Promise<AuthSession | null> {
    if (!enabled) return demoSession;
    const store = await cookies();
    return parseToken(store.get(cookieName)?.value, opts.secret);
  }

  async function requireUser(): Promise<AuthSession> {
    const session = await getSession();
    if (!session) redirect(loginPath);
    return session;
  }

  async function requireFounder(): Promise<AuthSession> {
    const session = await requireUser();
    if (session.role !== "FOUNDER") redirect(homePath);
    return session;
  }

  /** 客户角色只能看自己机构的数据；创始人/演示模式返回 null 表示不限制 */
  function scopedCustomerId(session: AuthSession): string | null {
    return session.role === "CUSTOMER" ? session.customerId : null;
  }

  /** API 守卫：未登录 401、创始人限定 403 */
  async function guardApi(options: { founderOnly?: boolean } = {}): Promise<{
    session: AuthSession | null;
    error: NextResponse | null;
  }> {
    const session = await getSession();
    if (!session) {
      return { session, error: NextResponse.json({ error: "请先登录" }, { status: 401 }) };
    }
    if (options.founderOnly && session.role !== "FOUNDER") {
      return { session, error: NextResponse.json({ error: "仅创始人可操作" }, { status: 403 }) };
    }
    return { session, error: null };
  }

  async function loginHandler(req: Request) {
    try {
      if (!opts.store) throw new Error("未配置 AuthStore");
      const { username, account, password } = (await req.json()) as {
        username?: string;
        account?: string;
        password?: string;
      };
      const session = await verifyLogin(opts.store, (account ?? username ?? "").trim(), password ?? "");
      if (!session) {
        return NextResponse.json({ error: "账号或密码错误" }, { status: 401 });
      }
      const res = NextResponse.json({ ok: true, role: session.role });
      setSessionCookie(res, session);
      return res;
    } catch (err: any) {
      return NextResponse.json({ error: err.message ?? "登录失败" }, { status: 500 });
    }
  }

  async function logoutHandler() {
    const res = NextResponse.json({ ok: true });
    res.cookies.set(cookieName, "", { httpOnly: true, path: "/", maxAge: 0 });
    return res;
  }

  async function registerHandler(req: Request) {
    if (!enabled) {
      return NextResponse.json({ error: "当前为演示模式，无需注册" }, { status: 403 });
    }
    try {
      if (!opts.store) throw new Error("未配置 AuthStore");
      const body = (await req.json()) as RegisterInput;
      const { session, userId, customerId } = await registerAccount(opts.store, body);
      await opts.onRegister?.({ userId, customerId });
      const res = NextResponse.json({ ok: true });
      setSessionCookie(res, session);
      return res;
    } catch (err: any) {
      const code = err instanceof AuthError ? err.code : 500;
      return NextResponse.json({ error: err.message ?? "注册失败" }, { status: code });
    }
  }

  return {
    enabled,
    cookieName,
    getSession,
    requireUser,
    requireFounder,
    scopedCustomerId,
    guardApi,
    setSessionCookie,
    clearSessionCookie: (res: NextResponse) =>
      res.cookies.set(cookieName, "", { httpOnly: true, path: "/", maxAge: 0 }),
    loginHandler,
    logoutHandler,
    registerHandler,
  };
}

export type NextAuth = ReturnType<typeof createNextAuth>;
