// 解析用户粘贴到「集群地址」框里的常见写法，减少手动拆分 IP / 端口 / 用户名的出错率：
//   - "ssh -p 2222 alice@203.0.113.10" / "ssh alice@203.0.113.10 -p 2222" / "ssh -l alice -p 2222 203.0.113.10"
//   - "ssh://alice@203.0.113.10:2222"
//   - "alice@203.0.113.10:2222" / "alice@203.0.113.10"
//   - "203.0.113.10:2222" / "[2001:db8::1]:2222"
//   - 普通主机名或 IP 原样返回（保留非法前导字符，交给后续 assertSafeHost 拒绝）。
import { toPort } from "../validators.mjs";

const SSH_FLAGS_WITH_VALUE = new Set(["-i", "-F", "-J", "-o", "-b", "-c", "-D", "-L", "-R", "-W", "-S", "-E", "-B", "-I", "-m", "-O", "-Q", "-w"]);

function splitHostPort(raw) {
  const value = String(raw || "").trim();
  if (!value) return { hostName: "", sshPort: null };
  // [IPv6]:port
  const bracketed = value.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/);
  if (bracketed) {
    const port = bracketed[2] ? toPort(bracketed[2]) : null;
    return { hostName: bracketed[1], sshPort: port };
  }
  // 单冒号 host:port（裸 IPv6 含多个冒号，不拆）
  const firstColon = value.indexOf(":");
  if (firstColon > 0 && firstColon === value.lastIndexOf(":")) {
    const hostPart = value.slice(0, firstColon);
    const portPart = value.slice(firstColon + 1);
    const port = /^\d{1,5}$/.test(portPart) ? toPort(portPart) : null;
    if (port !== null) return { hostName: hostPart, sshPort: port };
  }
  return { hostName: value, sshPort: null };
}

function splitUserHostPort(raw) {
  const trimmed = String(raw || "").trim().replace(/^ssh:\/\//i, "").replace(/\/.*$/, "");
  const at = trimmed.lastIndexOf("@");
  if (at > 0) {
    const userPart = trimmed.slice(0, at);
    const rest = trimmed.slice(at + 1);
    if (!/\s/.test(userPart) && rest) {
      return { sshUser: userPart, ...splitHostPort(rest) };
    }
  }
  return { sshUser: "", ...splitHostPort(trimmed) };
}

// 返回 { hostName, sshPort, sshUser, parsed }：parsed=true 表示从 ssh 命令或带端口/用户名的串里拆出了额外字段。
export function parseServerTarget(raw) {
  const text = String(raw || "").trim();
  if (!text) return { hostName: "", sshPort: null, sshUser: "", parsed: false };

  if (/^ssh\s+/i.test(text)) {
    const tokens = text.split(/\s+/).slice(1);
    let sshPort = null;
    let sshUser = "";
    let destination = "";
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === "-p" && i + 1 < tokens.length) {
        sshPort = toPort(tokens[++i]) ?? sshPort;
      } else if (/^-p\d{1,5}$/.test(tok)) {
        sshPort = toPort(tok.slice(2)) ?? sshPort;
      } else if (tok === "-l" && i + 1 < tokens.length) {
        sshUser = tokens[++i] || sshUser;
      } else if (/^-l.+$/.test(tok)) {
        sshUser = tok.slice(2) || sshUser;
      } else if (SSH_FLAGS_WITH_VALUE.has(tok) && i + 1 < tokens.length) {
        i += 1;
      } else if (tok.startsWith("-")) {
        // 其它短开关（-A/-X/-Y/-4/-6/-v 等）跳过
      } else if (!destination) {
        destination = tok;
      }
    }
    if (destination) {
      const dest = splitUserHostPort(destination);
      return {
        hostName: dest.hostName,
        sshPort: sshPort ?? dest.sshPort,
        sshUser: sshUser || dest.sshUser,
        parsed: true,
      };
    }
  }

  const result = splitUserHostPort(text);
  const parsed = Boolean(result.sshUser || result.sshPort !== null || /^ssh:\/\//i.test(text));
  return { ...result, parsed };
}
