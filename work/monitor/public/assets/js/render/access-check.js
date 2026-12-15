import { escapeHtml } from "../store.js";
import { canScopedRestart } from "../connection-target.js";

const networks = { available: "已获取网络地址", offline: "未获取网络地址", "virtual-only": "仅发现虚拟网卡", unknown: "未能读取" };
const proxies = { http: "系统 HTTP 代理", socks: "SOCKS 代理", pac: "自动代理脚本", none: "未发现系统代理", unknown: "代理设置未知" };
const entries = {
  ready: "SSH 已响应", dns: "地址解析失败", refused: "连接被拒绝", timeout: "连接超时", unreachable: "网络不可达",
  "no-response": "等待 SSH 响应超时", interrupted: "连接提前关闭", blocked: "本机限制了连接",
  offline: "未检测", unconfigured: "未指定入口", jump: "需经跳板连接", invalid: "连接参数无效",
};

const networkSteps = [
  "在校内，连接校园网后打开浏览器完成校园网登录；在校外，连接学校提供的 VPN。",
  "若代理软件开了全局或 TUN 模式，切回规则模式或暂时暂停该软件，保留学校 VPN，再重新检测。",
];

// 只使用这次采集的证据，不能把旧的正常快照或跳过的探测当成集群在线。
export function clusterResult(result) {
  if (!result || result.level === "skipped") return "unknown";
  if (result.data?.slurm?.state === "error") return "scheduler";
  if (result.data?.load?.ok === true) return result.data.slurm?.state === "ok" ? "ok" : "resources";
  if (result.data?.slurm?.state === "ok" || result.data?.agents) return "partial";
  const code = /\((auth|hostkey|rate-limit|timeout|refused|dns|handshake-closed):/.exec(result.reason || "")?.[1];
  return code || "unknown";
}

const serviceStates = {
  ok: ["资源和队列正常", "集群接入正常", "已读取服务器资源与作业队列。"],
  resources: ["已读取资源", "登录节点可用", "已读取服务器资源，本次未确认作业队列状态。"],
  scheduler: ["队列查询失败", "集群侧：作业队列查询失败", "已连到登录节点，但 Slurm 查询失败。请联系管理员核对调度服务和查询权限。"],
  partial: ["资源读取不完整", "集群侧：资源采集不完整", "登录节点有响应，但未返回完整资源数据。请管理员检查节点负载和采集权限。"],
  auth: ["登录未通过", "请检查账号或密钥", "入口可达，但服务器没有接受登录。请在服务器管理中核对账号和授权。"],
  hostkey: ["指纹待核对", "请确认服务器身份", "先和管理员核对服务器指纹，再到服务器管理中确认。"],
  "rate-limit": ["暂时受限", "服务器暂时限制登录", "请稍后再试，避免连续重连。"],
  unknown: ["未能确认", "暂时无法定位", "未能确认集群服务状态。请稍后重新检测，暂时无需更改代理。"],
};

export function advice({ entry, network, proxy, virtualRoute, cluster }) {
  if (cluster) {
    const [, title, hint] = serviceStates[cluster] || serviceStates.unknown;
    return [title, [hint]];
  }
  if (entry === "ready") return ["集群入口可达", ["已收到 SSH 响应，无需关闭代理。账号权限和工具出网需另外验证。"]];
  if (network === "offline") return ["先连接网络", ["检查 Wi-Fi 或网线。连上校园网后完成网页登录；在校外请连接学校 VPN。"]];
  if (entry === "unconfigured") return ["还没检测集群入口", ["本次只检查本机。请在接入引导中确认集群地址和端口。"]];
  if (entry === "jump") return ["此连接需要跳板", ["已跳过直连检测。请先确认跳板连接正常，再通过工作台重新探测。"]];
  if (entry === "refused" || entry === "invalid") return ["请核对地址和端口", ["与管理员核对集群地址和 SSH 端口。若填写正确，请管理员确认服务是否可用。"]];
  if (entry === "blocked") return ["本机限制了连接", ["请联系管理员确认工作台的网络访问权限，无需关闭防火墙。"]];
  if (entry === "dns") return ["无法解析集群地址", ["核对域名拼写。校内域名可能需要先登录校园网或连接学校 VPN，再重新检测。"]];
  const routeHint = virtualRoute ? "这次连接经过虚拟网卡，也可能是校园 VPN。"
    : ["http", "socks", "pac"].includes(proxy) ? "检测到了代理设置，但无法确认是否为全局模式。" : "";
  if (entry === "unreachable") return ["本机网络无法到达集群", [networkSteps[0], routeHint + networkSteps[1]]];
  return ["入口未响应，暂时无法定位", [networkSteps[0], routeHint + networkSteps[1], "仅凭这次连接无法判断是网络受限还是集群停机。仍未恢复时，请管理员检查入口。"]];
}

export function recoveryAction(report, status, guide) {
  if (report.simulated) return null;
  const ready = report.entry === "ready";
  if (guide) {
    const failed = guide.steps?.find((s) => s.status === "failed");
    if (ready && guide.phase === "failed" && !guide.busy &&
        ["unreachable", "timeout", "refused", "dns", "handshake-closed"].includes(failed?.error?.code)) {
      return { kind: "retry", label: "从失败处重试" };
    }
    return { kind: "back", label: guide.phase === "idle" ? "返回填写" : "返回接入" };
  }
  if (status?.activeServerId !== report.serverId || !["ready", "jump"].includes(report.entry)) return null;
  if (report.cluster && !["ok", "resources"].includes(report.cluster)) return null;
  const failure = status.tunnelFailures?.[report.serverId]?.code;
  if (["auth", "hostkey", "rate-limit", "remote-port", "remote-forward", "port-in-use"].includes(failure)) return null;
  if (status.shouldBeRunning === false || status.health === "ready") return null;
  const targets = status.connectionTargets;
  const target = targets?.servers?.[report.serverId];
  if (ready && status.shouldBeRunning === true && status.tunnelUp === false && status.supervisorUp && status.localProxyUp &&
      target?.tunnelEnabled === true && target.remotePort?.effective && target.configApplied !== false &&
      targets.freshness === "fresh" && canScopedRestart(status) && (!failure || ["timeout", "refused", "dns", "handshake-closed"].includes(failure))) {
    return { kind: "repair", label: "仅修复当前连接…" };
  }
  return { kind: "probe", label: "立即重新探测" };
}

export function stagesHtml({ network, proxy, virtualRoute, entry, cluster } = {}, running = "") {
  const local = networks[network];
  const service = serviceStates[cluster]?.[0] || entries[cluster];
  const skip = !running && !cluster;
  const steps = [
    ["local", "本机网络", local, network === "available", network === "unknown"],
    ["entry", "集群入口", entries[entry], entry === "ready", ["jump", "unconfigured", "offline"].includes(entry)],
    ["cluster", "集群服务", skip ? "未检测" : service, ["resources", "ok"].includes(cluster), skip || cluster === "unknown"],
  ];
  return `<div class="ac-stages">${steps.map(([key, name, value, ok, neutral], i) => {
    const active = running === key;
    const tone = active ? "running" : !value || neutral ? "neutral" : ok ? "good" : "note";
    return `<div class="ac-step ac-${tone}"${active ? ' aria-current="step"' : ""}><i aria-hidden="true">${ok ? "✓" : i + 1}</i>
      <div><strong>${name}</strong><span>${active ? "正在检测…" : value || "等待检测"}</span></div></div>`;
  }).join("")}</div>${proxy ? `<small>代理与 VPN · ${proxies[proxy] || "未知"}${virtualRoute ? " · 经过虚拟网卡" : ""}</small>` : ""}`;
}

export function reportHtml(report, action, platform, inline = false) {
  const { network, proxy, virtualRoute, entry } = report;
  const [title, steps] = advice(report);
  if (action?.kind === "repair") steps.push("当前隧道仍未连接。确认后只重启这一条，其他连接不变。");
  const rows = [
    ["本机网络", networks[network], network === "available" ? "good" : "note"],
    ["代理与 VPN", (proxies[proxy] || "未知") + (virtualRoute ? " · 经过虚拟网卡" : ""), "neutral"],
    ["集群入口", entries[entry], entry === "ready" ? "good" : "note"],
  ];
  const path = platform === "win32" ? "设置 → 网络和 Internet" : platform === "darwin" ? "系统设置 → 网络" : "系统网络设置";
  const details = inline ? stagesHtml(report) : `<dl>${rows.map(([label, value, tone]) =>
    `<div><dt>${label}</dt><dd class="ac-${tone}">${escapeHtml(value || "未确认")}</dd></div>`).join("")}</dl>`;
  return `${inline ? "" : `<h3>${escapeHtml(title)}</h3>`}${details}
    <ol>${steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ol>
    ${entry !== "ready" ? `<small>${path}</small>` : ""}
    ${report.simulated ? "<small>模拟结果，未连接真实集群。</small>" : ""}`;
}
