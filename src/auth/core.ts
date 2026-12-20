// 通用登录/注册核心：框架无关。
// - 密码：Node 内置 scrypt 哈希（盐 + 派生 key，常量时间比较）
// - 会话：HMAC-SHA256 签名的 token（可放 cookie），带过期时间
// - 账号：手机号或邮箱（强校验、邮箱小写归一化）
// - 注册：registerAccount 负责校验与哈希，持久化由 AuthStore 适配器完成（Prisma/任意 ORM）

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "crypto";

export type AuthSession = {
  userId: string;
  role: "FOUNDER" | "CUSTOMER";
  customerId: string | null;
  name: string;
  exp?: number; // 过期时间戳（ms），createToken 自动写入
};

// ---------- 密码 ----------

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const derived = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

// ---------- 会话 token ----------

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function createToken(session: AuthSession, secret: string, ttlMs = DEFAULT_TTL_MS): string {
  const payload = Buffer.from(
    JSON.stringify({ ...session, exp: Date.now() + ttlMs })
  ).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function parseToken(token: string | undefined, secret: string): AuthSession | null {
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = sign(payload, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as AuthSession;
    if (parsed.exp && parsed.exp <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

// ---------- 登录账号（手机号 / 邮箱） ----------

export const PHONE_RE = /^1\d{10}$/;
export const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export class AuthError extends Error {
  code: number;
  constructor(message: string, code = 400) {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

/** 登录账号归一化：手机号原样、邮箱小写；其他格式抛 AuthError */
export function normalizeAccount(raw?: string): string {
  const account = (raw ?? "").trim();
  if (PHONE_RE.test(account)) return account;
  if (EMAIL_RE.test(account)) return account.toLowerCase();
  throw new AuthError("请填写正确的手机号或邮箱作为登录账号");
}

// ---------- 注册 ----------

export type StoredAuthUser = {
  id: string;
  name: string; // 登录账号
  role: string; // FOUNDER / CUSTOMER
  customerId: string | null;
  passwordHash: string;
};

/** 持久化适配器：由使用方用自己的 ORM 实现（见各应用的 store 适配） */
export interface AuthStore {
  findUserByName(name: string): Promise<StoredAuthUser | null>;
  createAccount(input: {
    account: string;
    orgName: string;
    passwordHash: string;
    meta: { phone: string | null; email: string | null };
  }): Promise<{ userId: string; customerId: string | null }>;
}

export type RegisterInput = {
  account?: string; // 手机号或邮箱
  username?: string; // 兼容旧字段名
  orgName?: string;
  password?: string;
};

/** orgName 未填写时的占位机构名：应用可在首次交付时按需求自动改名 */
export const DEFAULT_ORG_NAME = "我的机构";

export async function registerAccount(
  store: AuthStore,
  input: RegisterInput
): Promise<{ userId: string; customerId: string | null; session: AuthSession }> {
  const account = normalizeAccount(input.account ?? input.username);
  // 机构名可后补：先注册用起来，首次交付时按需求自动确定品牌名
  const orgName = input.orgName?.trim() || DEFAULT_ORG_NAME;
  const password = input.password ?? "";
  if (password.length < 6) throw new AuthError("密码至少 6 位");

  const dup = await store.findUserByName(account);
  if (dup) throw new AuthError("该手机号 / 邮箱已注册，请直接登录", 409);

  const created = await store.createAccount({
    account,
    orgName: orgName.slice(0, 40),
    passwordHash: hashPassword(password),
    meta: {
      phone: PHONE_RE.test(account) ? account : null,
      email: EMAIL_RE.test(account) ? account : null,
    },
  });
  return {
    ...created,
    session: {
      userId: created.userId,
      role: "CUSTOMER",
      customerId: created.customerId,
      name: account,
    },
  };
}

/** 登录校验：成功返回会话，失败返回 null */
export async function verifyLogin(
  store: AuthStore,
  account: string,
  password: string
): Promise<AuthSession | null> {
  const name = (account ?? "").trim();
  if (!name || !password) return null;
  const user = await store.findUserByName(name);
  if (!user || !verifyPassword(password, user.passwordHash)) return null;
  return {
    userId: user.id,
    role: user.role === "FOUNDER" ? "FOUNDER" : "CUSTOMER",
    customerId: user.customerId,
    name: user.name,
  };
}
