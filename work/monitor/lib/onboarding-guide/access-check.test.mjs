import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { checkEntry, createAccessCheck, localNetwork } from "./access-check.mjs";

const interfaces = { en0: [{ address: "192.0.2.3" }], utun2: [{ address: "192.0.2.4" }] };
const target = { host: "example.invalid", port: 2222 };
const server = { id: "main", host: "team", sshPort: target.port };
const active = { scope: "active", serverId: "main" };
const make = (deps = {}) => createAccessCheck({
  getConfig: () => ({ servers: [server] }),
  getGuide: () => ({ server, form: { hostName: target.host, sshPort: target.port } }),
  getInterfaces: () => interfaces,
  readBlock: async () => ({ hostName: target.host, port: 22 }),
  detector: { detect: async ({ force }) => { assert.equal(force, true); return { proxy: { url: "private" } }; } },
  check: async (endpoint) => {
    assert.deepEqual(endpoint, target);
    return { entry: "ready", virtualRoute: false };
  },
  ...deps,
});

test("网络线索：忽略回环、链路本地地址，虚拟网卡不能直接视为断网", () => {
  assert.equal(localNetwork({ lo: [{ internal: true, address: "127.0.0.1" }], en: [
    { address: "169.254.1.1" }, { address: "fe80::1", family: 6 }] }), "offline");
  assert.equal(localNetwork({ Wintun: interfaces.utun2 }), "virtual-only");
  assert.equal(localNetwork(interfaces), "available");
  assert.equal(localNetwork(null), "unknown");
});

function fakeSocket(send) {
  const socket = Object.assign(new EventEmitter(), { localAddress: "192.0.2.4", destroy() { this.destroyed = true; } });
  const connect = () => { queueMicrotask(() => send(socket)); return socket; };
  return { socket, connect };
}

test("仅 TCP 接通不算 SSH 可达，超时释放；正确处理分包与提前关闭", async () => {
  const parts = fakeSocket((s) => {
    s.emit("connect");
    for (const part of ["test\r\nSS", "H-2.0-test", "\r\n"]) s.emit("data", Buffer.from(part));
  });
  assert.deepEqual(await checkEntry(target, interfaces, parts), { entry: "ready", virtualRoute: true });
  assert.ok(parts.socket.destroyed);
  const silent = fakeSocket((s) => s.emit("connect"));
  assert.equal((await checkEntry(target, interfaces, { ...silent, timeoutMs: 10 })).entry, "no-response");
  assert.ok(silent.socket.destroyed);
  const closed = fakeSocket((s) => s.emit("close"));
  assert.equal((await checkEntry(target, interfaces, closed)).entry, "interrupted");
});

test("区分解析失败、超时、被拒和本机限制；不回传原始错误", async () => {
  for (const [code, entry] of Object.entries({ ENOTFOUND: "dns", ETIMEDOUT: "timeout", ECONNREFUSED: "refused", EPERM: "blocked", ENETUNREACH: "unreachable" })) {
    const fake = fakeSocket((s) => s.emit("error", { code, message: "private" }));
    assert.deepEqual(await checkEntry(target, interfaces, fake), { entry, virtualRoute: false });
    assert.equal(fake.socket.destroyed, true);
  }
});

test("读取当前连接或引导目标，并发复用一次检测；无代理 URL、网卡和地址", async () => {
  const run = make();
  const pending = run(active);
  assert.equal(pending, run(active));
  const result = await pending;
  assert.deepEqual(result, { serverId: "main", network: "available", proxy: "http", entry: "ready", virtualRoute: false });
  assert.deepEqual(await run({ ...active, scope: "guide" }), result);
  assert.notEqual(pending, run(active));
  await assert.rejects(run({ ...active, serverId: "other" }), { status: 409 });
});

test("草稿、跳板、离线和模拟环境不直连；模拟环境不读本机网络", async () => {
  let calls = 0;
  const never = () => { calls++; throw new Error("unexpected IO"); };
  assert.equal((await make({ check: never })({ ...active, scope: "local" })).entry, "unconfigured");
  assert.equal((await make({ getConfig: () => ({ servers: [{ ...server, sshJumpServerId: "jump" }] }), check: never })(active)).entry, "jump");
  assert.equal((await make({ getInterfaces: () => ({}), check: never })(active)).entry, "offline");
  const simulated = make({ fixtureMode: true, getInterfaces: never, check: never, readBlock: never, detector: { detect: never } });
  assert.equal((await simulated(active)).simulated, true);
  assert.equal(calls, 0);
});

test("检测中连接变化，抛弃旧结果", async () => {
  let hostName = target.host;
  const run = make({ readBlock: async () => ({ hostName }), check: async () => {
    hostName = "new.invalid";
    return { entry: "ready", virtualRoute: false };
  } });
  await assert.rejects(run(active), { status: 409 });
});
