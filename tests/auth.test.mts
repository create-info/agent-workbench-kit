// auth 模块离线测试：密码哈希、token 签名/篡改/过期、账号归一化、注册与登录（内存 store）。
import assert from "assert";

const {
  AuthError,
  hashPassword,
  verifyPassword,
  createToken,
  parseToken,
  normalizeAccount,
  registerAccount,
  verifyLogin,
} = await import("../src/auth/index.ts");

function memoryStore() {
  const users = new Map();
  return {
    users,
    async findUserByName(name) {
      return users.get(name) ?? null;
    },
    async createAccount({ account, passwordHash }) {
      const user = {
        id: "u_" + account,
        name: account,
        role: "CUSTOMER",
        customerId: "c_" + account,
        passwordHash,
      };
      users.set(account, user);
      return { userId: user.id, customerId: user.customerId };
    },
  };
}

const SECRET = "test-secret";

// 密码哈希
const hash = hashPassword("my-pass-1");
assert.ok(hash.includes(":") && hash !== "my-pass-1");
assert.ok(verifyPassword("my-pass-1", hash));
assert.ok(!verifyPassword("wrong", hash));
assert.ok(!verifyPassword("x", "garbage"));
console.log("✓ scrypt 密码哈希与校验");

// token 签名/过期/篡改
const session = { userId: "u1", role: "CUSTOMER", customerId: "c1", name: "13800001111" };
const token = createToken(session, SECRET);
const parsed = parseToken(token, SECRET);
assert.equal(parsed.userId, "u1");
assert.equal(parsed.name, "13800001111");
assert.ok(parseToken(token, "other-secret") === null, "密钥不同必须验签失败");
const [payload] = token.split(".");
assert.ok(parseToken(payload + ".forged", SECRET) === null, "篡改签名必须失败");
const expired = createToken(session, SECRET, -1000);
assert.ok(parseToken(expired, SECRET) === null, "过期 token 必须失败");
console.log("✓ HMAC token：往返、异密钥拒绝、篡改拒绝、过期拒绝");

// 账号归一化
assert.equal(normalizeAccount("13800001111"), "13800001111");
assert.equal(normalizeAccount("Owner@X.COM "), "owner@x.com");
assert.throws(() => normalizeAccount("abc"), AuthError);
assert.throws(() => normalizeAccount("12345"), AuthError);
assert.throws(() => normalizeAccount(""), AuthError);
console.log("✓ 手机号/邮箱归一化与非法输入拦截");

// 注册 + 登录
const store = memoryStore();
const reg = await registerAccount(store, { account: "13900001111", orgName: "测试机构", password: "pass66" });
assert.equal(reg.session.role, "CUSTOMER");
assert.equal(reg.session.name, "13900001111");
await assert.rejects(() => registerAccount(store, { account: "13900001111", orgName: "另一家店", password: "pass66" }),
  (err) => err instanceof AuthError && err.code === 409);
await assert.rejects(() => registerAccount(store, { account: "13900002222", orgName: "新店", password: "123" }),
  (err) => err instanceof AuthError);
assert.ok((await verifyLogin(store, "13900001111", "pass66")) !== null);
assert.ok((await verifyLogin(store, "13900001111", "bad-pass")) === null);
console.log("✓ 注册（重复 409 / 弱密码拦截）与登录校验");

// 机构名可后补：不填也能注册，使用占位名
const { DEFAULT_ORG_NAME } = await import("../src/auth/index.ts");
const store2 = memoryStore();
const orgNames = [];
store2.createAccount = async (input) => {
  orgNames.push(input.orgName);
  return { userId: "u2", customerId: "c2" };
};
await registerAccount(store2, { account: "13700003333", password: "pass66" });
assert.equal(orgNames[0], DEFAULT_ORG_NAME, "未填机构名应使用占位名");
console.log("✓ 机构名可后补：未填时注册不阻塞，使用占位机构名");

console.log("\nauth 模块测试全部通过");
