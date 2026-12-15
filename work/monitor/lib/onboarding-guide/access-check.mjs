// 只检查当前连接或向导已经确定的 SSH 入口。不登录，不回传地址、网卡名、代理 URL 或握手内容。
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { selectMainServer } from "../config-loader.mjs";
import { createSystemProxyDetector } from "../proxy/system-proxy.mjs";
import { assertSafeHost, assertSafePort } from "../ssh-args.mjs";
import { findSshHostSection } from "../ssh-config-block.mjs";
import { statusError } from "../status-error.mjs";
import { listLocalAddresses } from "../supervisor/network-watch.mjs";

// utun 也可能来自校园 VPN 或系统服务，不能据此认定启用了全局模式。
const VIRTUAL = /^(?:utun|tun|tap|wg|ppp)\d*$|wintun|wireguard|clash|mihomo|sing-box|tailscale/i;

export function localNetwork(interfaces) {
  if (!interfaces) return "unknown";
  let virtual = false;
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!listLocalAddresses({ [name]: entries }).some((ip) => !ip.startsWith("169.254."))) continue;
    if (!VIRTUAL.test(name)) return "available";
    virtual = true;
  }
  return virtual ? "virtual-only" : "offline";
}

function failureCode(code) {
  if (["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL"].includes(code)) return "dns";
  if (code === "ECONNREFUSED") return "refused";
  if (code === "ETIMEDOUT") return "timeout";
  if (["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"].includes(code)) return "unreachable";
  if (["EPERM", "EACCES"].includes(code)) return "blocked";
  return "interrupted";
}

// 代理有时只接受 TCP 连接，未真正接通集群。等到 SSH 握手开头再报可达，不发送任何数据。
export function checkEntry({ host, port }, interfaces, { connect = net.createConnection, timeoutMs = 4500 } = {}) {
  return new Promise((resolve) => {
    let socket;
    let connected = false;
    let virtualRoute = false;
    let received = "";
    let done = false;
    const timer = setTimeout(() => finish(connected ? "no-response" : "timeout"), timeoutMs);
    function finish(entry) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve({ entry, virtualRoute });
    }
    try {
      socket = connect({ host, port });
      socket.once("connect", () => {
        connected = true;
        virtualRoute = Object.entries(interfaces || {}).some(([name, addresses]) =>
          VIRTUAL.test(name) && addresses?.some((a) => a.address === socket.localAddress));
      });
      socket.on("data", (data) => {
        received += data.subarray(0, 4096 - received.length).toString("latin1");
        if (/(?:^|\n)SSH-(?:2\.0|1\.99)-[^\r\n]+\r?\n/.test(received)) finish("ready");
        else if (received.length >= 4096) finish("no-response");
      });
      socket.once("error", (err) => finish(failureCode(err.code)));
      socket.once("close", () => finish("interrupted"));
    } catch {
      finish("invalid");
    }
  });
}

async function readHostBlock(alias) {
  try {
    return findSshHostSection(await readFile(path.join(os.homedir(), ".ssh", "config"), "utf8"), alias);
  } catch {
    return null;
  }
}

function endpoint(host, port) {
  try {
    const name = assertSafeHost(host).replace(/^\[(.+)\]$/, "$1");
    if (name.includes("@") || (name.includes(":") && !net.isIPv6(name))) return null;
    return { host: name, port: assertSafePort(port ?? 22) };
  } catch {
    return null;
  }
}

function proxyKind(value) {
  if (!value || value.error) return "unknown";
  if (value.proxy) return "http";
  if (value.socks) return "socks";
  return value.pac ? "pac" : "none";
}

export function createAccessCheck({
  getConfig, getGuide, fixtureMode = false, getInterfaces = os.networkInterfaces,
  detector = createSystemProxyDetector(), readBlock = readHostBlock, check = checkEntry,
}) {
  const pending = new Map();
  async function targetFor(scope, serverId) {
    const guide = scope === "guide" ? getGuide() : null;
    const server = guide ? guide.server : selectMainServer(getConfig());
    if (!server || server.id !== serverId) throw statusError("连接已切换，请重新检测。", 409);
    if (guide) return endpoint(guide.form.hostName, guide.form.sshPort);
    if (server.sshJumpServerId) return { skip: "jump" };
    const block = fixtureMode ? null : await readBlock(server.host);
    if (/^\s*(?:ProxyJump|ProxyCommand)\s+/im.test(block?.text || "")) return { skip: "jump" };
    const host = block?.hostName || server.sshHostName || server.address?.host || server.address || server.host;
    if (host === server.host && !host?.includes(".") && !net.isIP(host || "") && !block?.hostName && !server.sshHostName) return null;
    return endpoint(host, server.sshPort ?? block?.port);
  }

  async function run(scope, serverId) {
    const target = scope === "local" ? null : await targetFor(scope, serverId);
    const skip = target?.skip || (!target ? "unconfigured" : "");
    if (fixtureMode) return { simulated: true, serverId, network: "available", proxy: "none", entry: skip || "ready", virtualRoute: false };
    let interfaces;
    try { interfaces = getInterfaces(); } catch { /* 读取网卡失败仍可验证入口 */ }
    const network = localNetwork(interfaces);
    const reason = skip || (network === "offline" ? "offline" : "");
    const [proxy, result] = await Promise.all([
      scope === "entry" ? null : detector.detect({ force: true }).then(proxyKind).catch(() => "unknown"),
      reason ? { entry: reason, virtualRoute: false } : check(target, interfaces),
    ]);
    if (target) {
      const current = await targetFor(scope, serverId);
      if (current?.host !== target.host || current?.port !== target.port || current?.skip !== target.skip) {
        throw statusError("连接设置已改变，请重新检测。", 409);
      }
    }
    return { serverId, network, proxy, ...result };
  }

  return ({ scope, serverId }) => {
    if (!["active", "guide", "local", "entry"].includes(scope) || typeof serverId !== "string" || !serverId) {
      throw statusError("请先选择连接。", 400);
    }
    const key = scope + ":" + serverId;
    if (!pending.has(key)) pending.set(key, run(scope, serverId).finally(() => pending.delete(key)));
    return pending.get(key);
  };
}
