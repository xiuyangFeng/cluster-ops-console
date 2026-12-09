// 集群安全守卫的只读状态：slow 采集 sec-guard 段（remote/collect.sh 的 ct_sec_guard）→ 归一形状 + 判定。
//
// 守卫是集群管理员装在登录节点上的三样东西（名字固定，工作台只读）：
//   cluster-sec-guard.timer / .service  每 6 小时巡检全部节点（进程、socket、ld.so.preload、uid 0、定时任务……）
//   cluster-netguard.service            登录节点常驻的 netfilter 防护
//   /var/lib/cluster-sec-guard/latest.json + /var/log/cluster_sec_guard.log   巡检报告与每次一行的摘要
//
// 段内一切都是远端给的不可信数据：报告 JSON 只取白名单字段、逐项限长限量，未知字段一概不透出。
//
// parseSecGuardSection(text) 返回（空段 → null；没装守卫 → { state: "absent" }）：
//   { state: "ok", checkedAt, units: { patrol, timer, netguard }, report, reportError, history, issues, level, summary }
//   units.*   = { load, active, sub, result, enabled, exitStatus, lastExitAt, nextAt } | null（unit 不存在）
//   report    = { at, ageSec, status, ok, nodesTotal, nodesOk, alertCount, durationSec, alerts, nodes } | null
//   history   = 日志里最近的巡检摘要 [{ at, status, nodesOk, nodesTotal, alerts, durationSec }]，旧在前
//   issues    = [{ code, component, severity, text }]：判定结果（事件与界面共用这一份）
//   level     = "ok" | "warn" | "error"

// 巡检周期（定时器 OnCalendar=00,06,12,18:00）与逾期判定：超过一个周期再给 30 分钟余量算逾期，两个周期算严重。
export const SEC_GUARD_PERIOD_SEC = 6 * 3600;
export const SEC_GUARD_STALE_GRACE_SEC = 30 * 60;

const MAX_NODES = 64;
const MAX_ALERTS = 50;
const MAX_NODE_ALERTS = 20;
const MAX_LIST = 16;
const MAX_SAMPLE = 5;
const MAX_HISTORY = 12;

// 事件组件：每类问题一个组件，各自独立恢复（事件存储按 服务器 × 组件 计成功连击，同组件的码会被一起关掉）。
export const SEC_GUARD_COMPONENTS = Object.freeze(["security", "sec-guard", "sec-patrol", "sec-report", "sec-netguard", "sec-nodes"]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: 就是要挡掉控制字符
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

function text(value, max = 160) {
  if (value == null) return null;
  const s = String(value).replace(CONTROL_RE, " ").trim();
  return s ? s.slice(0, max) : null;
}

function num(value) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function epochMs(value) {
  const n = num(value);
  return n != null && n > 0 ? Math.round(n * 1000) : null;
}

function bool(value) {
  return typeof value === "boolean" ? value : null;
}

function isoMs(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// 报告里的一条告警 / 可疑项：字符串原样；对象优先取常见的说明字段，否则压成一行 JSON。
export function itemText(item, max = 200) {
  if (item == null) return null;
  if (typeof item !== "object") return text(item, max);
  for (const key of ["message", "msg", "alert", "detail", "reason", "desc", "description", "summary"]) {
    if (typeof item[key] === "string" && item[key].trim()) {
      const where = text(item.node ?? item.host, 32);
      const body = text(item[key], max);
      return where && body && !body.includes(where) ? `${where}: ${body}`.slice(0, max) : body;
    }
  }
  try {
    return text(JSON.stringify(item), max);
  } catch {
    return null;
  }
}

function textList(value, maxItems = MAX_LIST, maxLen = 64) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const t = itemText(item, maxLen);
    if (t) out.push(t);
    if (out.length >= maxItems) break;
  }
  return out;
}

// 可疑项列表：数量 + 前几条样例。
function findingList(value) {
  if (!Array.isArray(value)) return null;
  return { count: value.length, sample: textList(value, MAX_SAMPLE, 160) };
}

// ---------------------------------------------------------------------------
// 段解析
// ---------------------------------------------------------------------------

const UNIT_KEYS = new Set(["patrol", "timer", "netguard"]);

function parseUnit(rest) {
  const [load, active, sub, result, enabled, exitStatus, lastExit, next] = rest.split("|");
  return {
    load: text(load, 32),
    active: text(active, 32),
    sub: text(sub, 32),
    result: text(result, 32),
    enabled: text(enabled, 32),
    exitStatus: num(exitStatus),
    lastExitAt: epochMs(lastExit),
    nextAt: epochMs(next),
  };
}

// 日志一行：「<ISO 时刻> status=OK ok=8/8 alerts=0 duration=7.16s」；认不出时刻的行丢掉。
export function parseHistoryLine(line) {
  const match = /^(\S+)\s+(.*)$/.exec(String(line || "").trim());
  if (!match) return null;
  const at = isoMs(match[1]);
  if (at == null) return null;
  const kv = {};
  for (const token of match[2].split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) kv[token.slice(0, eq)] = token.slice(eq + 1);
  }
  const ok = /^(\d+)\/(\d+)$/.exec(kv.ok || "");
  return {
    at,
    status: text(kv.status, 24),
    nodesOk: ok ? Number(ok[1]) : null,
    nodesTotal: ok ? Number(ok[2]) : null,
    alerts: num(kv.alerts),
    durationSec: num(String(kv.duration || "").replace(/s$/, "")),
  };
}

function chainSummary(netguard) {
  const unhooked = [];
  let ruleCount = 0;
  for (const family of ["ipv4", "ipv6"]) {
    const chains = netguard?.[family];
    if (!chains || typeof chains !== "object") continue;
    for (const [name, chain] of Object.entries(chains).slice(0, 8)) {
      if (!chain || typeof chain !== "object") continue;
      if (chain.hooked === false) unhooked.push(`${family}.${text(name, 12)}`);
      ruleCount += num(chain.rules) ?? 0;
    }
  }
  return { unhooked, ruleCount };
}

function normalizeNetguard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const { unhooked, ruleCount } = chainSummary(raw);
  return {
    ok: bool(raw.ok),
    active: text(raw.service_active, 24),
    enabled: text(raw.service_enabled, 24),
    dropTotal: num(raw.drop_packets_total),
    ruleCount,
    unhooked,
  };
}

function normalizeNode(key, raw) {
  const node = raw && typeof raw === "object" ? raw : {};
  const gpu = node.gpu && typeof node.gpu === "object" ? node.gpu : null;
  const extra = node.extra && typeof node.extra === "object" ? node.extra : {};
  return {
    host: text(node.host, 64) || text(key, 64) || "?",
    ok: bool(node.ok),
    reachable: bool(node.reachable),
    at: isoMs(node.timestamp),
    elapsedSec: num(node.elapsed_sec),
    alerts: textList(node.alerts, MAX_NODE_ALERTS, 200),
    error: text(node.error, 200),
    sshRootLogin: text(node.ssh_permit_root_login, 32),
    ldPreload: textList(node.ld_so_preload, MAX_LIST, 120),
    uid0Users: textList(node.uid0_users, MAX_LIST, 32),
    sudoUsers: textList(node.sudo_group_members, MAX_LIST, 32),
    badProcs: findingList(node.bad_procs),
    hiddenPids: findingList(node.persistent_hidden_pids),
    badSockets: findingList(node.bad_sockets),
    immutableFiles: num(node.immutable_files_count),
    badUnits: num(node.bad_units_count),
    badCrons: num(node.bad_crons_count),
    gpu: gpu
      ? {
          cards: Array.isArray(gpu.gpus) ? gpu.gpus.length : null,
          computeApps: num(gpu.compute_apps_count),
          badApps: findingList(gpu.bad_gpu_apps),
        }
      : null,
    netguard: normalizeNetguard(extra.netguard),
    ufw: bool(extra.ufw_active),
  };
}

// 报告 JSON（已是对象）→ 白名单形状。now 是远端时钟（与 mtime 同一时钟）。
export function normalizeReport(raw, { now = null, mtime = null } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const nodes = [];
  if (raw.nodes && typeof raw.nodes === "object") {
    for (const [key, value] of Object.entries(raw.nodes)) {
      nodes.push(normalizeNode(key, value));
      if (nodes.length >= MAX_NODES) break;
    }
  }
  // 顶层告警 + 各节点告警（去重；节点的带上节点名）。
  const alerts = [];
  const seen = new Set();
  const pushAlert = (t) => {
    if (!t || seen.has(t) || alerts.length >= MAX_ALERTS) return;
    seen.add(t);
    alerts.push(t);
  };
  for (const t of textList(raw.alerts, MAX_ALERTS, 200)) pushAlert(t);
  for (const node of nodes) for (const t of node.alerts) pushAlert(t.includes(node.host) ? t : `${node.host}: ${t}`.slice(0, 200));
  const at = isoMs(raw.timestamp) ?? mtime;
  const ref = mtime ?? at;
  return {
    at,
    ageSec: now != null && ref != null ? Math.max(0, Math.round((now - ref) / 1000)) : null,
    status: text(raw.status, 24),
    ok: bool(raw.ok),
    nodesTotal: num(raw.nodes_total) ?? nodes.length,
    nodesOk: num(raw.nodes_ok) ?? nodes.filter((n) => n.ok === true).length,
    alertCount: num(raw.alert_count) ?? alerts.length,
    durationSec: num(raw.duration_sec),
    alerts,
    nodes,
  };
}

export function parseSecGuardSection(sectionText) {
  const lines = String(sectionText ?? "").split(/\r?\n/);
  const fields = {};
  const units = { patrol: null, timer: null, netguard: null };
  const logLines = [];
  let reportJson = null;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) continue;
    if (line.startsWith("report=")) {
      reportJson = line.slice("report=".length);
      continue;
    }
    if (line.startsWith("log=")) {
      logLines.push(line.slice(4));
      continue;
    }
    if (line.startsWith("unit=")) {
      const rest = line.slice(5);
      const key = rest.slice(0, rest.indexOf("|"));
      // not-found = 没有这个 unit，记 null；masked 等其它装载态保留（被 mask 的定时器正是要报的情况）。
      const unit = UNIT_KEYS.has(key) ? parseUnit(rest.slice(key.length + 1)) : null;
      if (unit && unit.load !== "not-found") units[key] = unit;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0) fields[line.slice(0, eq)] = line.slice(eq + 1);
  }
  if (!fields.state) return null;
  const now = epochMs(fields.now);
  if (fields.state === "absent") return { state: "absent", checkedAt: now };
  if (fields.state !== "ok") return null;

  const mtime = epochMs(fields["report.mtime"]);
  let report = null;
  let reportError = null;
  if (fields["report.unreadable"] === "1") reportError = "unreadable";
  else if (reportJson != null) {
    try {
      report = normalizeReport(JSON.parse(reportJson), { now, mtime });
      if (!report) reportError = "invalid";
    } catch {
      // 超过 32KB 被截断，或文件正在被巡检改写
      reportError = Number(fields["report.size"]) > 32768 ? "too-large" : "invalid";
    }
  } else reportError = "missing";

  const history = logLines.map(parseHistoryLine).filter(Boolean).slice(-MAX_HISTORY);
  const secGuard = { state: "ok", checkedAt: now, units, report, reportError, history };
  const issues = assessSecGuard(secGuard);
  return { ...secGuard, issues, level: levelOf(issues), summary: summaryOf(secGuard, issues) };
}

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

const loaded = (unit) => unit?.load === "loaded";

function plural(list, max = 3) {
  return list.length > max ? `${list.slice(0, max).join("、")} 等 ${list.length} 台` : list.join("、");
}

export function formatAge(sec) {
  if (!Number.isFinite(sec)) return "";
  if (sec < 90) return "刚刚";
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
  if (sec < 48 * 3600) return `${Math.round(sec / 3600)} 小时前`;
  return `${Math.round(sec / 86400)} 天前`;
}

// 问题清单（与报告的 status 一样只陈述事实；各条的组件互不相同，见 SEC_GUARD_COMPONENTS）。
export function assessSecGuard(sg) {
  if (sg?.state !== "ok") return [];
  const issues = [];
  const add = (component, code, severity, text) => issues.push({ component, code, severity, text });
  const { units, report } = sg;

  // 1. 巡检发现的威胁：告警、或可达节点判为不正常、或报告整体不 OK 且不只是有节点连不上。
  if (report) {
    const reachableBad = report.nodes.filter((n) => n.reachable !== false && n.ok === false);
    const unreachable = report.nodes.filter((n) => n.reachable === false);
    const statusBad = report.ok === false || (report.status && report.status.toUpperCase() !== "OK");
    if (report.alertCount > 0 || reachableBad.length || (statusBad && !unreachable.length)) {
      const where = reachableBad.length ? `（${plural(reachableBad.map((n) => n.host))}）` : "";
      const count = report.alertCount > 0 ? `${report.alertCount} 条告警` : "节点状态异常";
      // 只有一台出事时，首条告警里重复的「节点名: 」前缀去掉。
      let first = report.alerts[0] || "";
      if (reachableBad.length === 1 && first.startsWith(`${reachableBad[0].host}: `)) first = first.slice(reachableBad[0].host.length + 2);
      add("security", "SEC_ALERTS", "error", `巡检发现 ${count}${where}${first ? `：${first}` : ""}`.slice(0, 240));
    }
    if (unreachable.length) {
      add("sec-nodes", "SEC_NODES_UNREACHABLE", "warn", `巡检连不上 ${plural(unreachable.map((n) => n.host))}，这些节点本轮没有检查`);
    }
  }

  // 2. 定时巡检本身：定时器没装 / 没在跑 / 开机不自启。
  if (!loaded(units.timer)) {
    if (units.timer) add("sec-guard", "SEC_GUARD_TIMER_OFF", "error", `巡检定时器处于 ${units.timer.load || "未知"} 状态，巡检不会再自动执行`);
    else if (loaded(units.patrol) || report) add("sec-guard", "SEC_GUARD_TIMER_OFF", "error", "巡检定时器 cluster-sec-guard.timer 不存在，巡检不会再自动执行");
  } else if (units.timer.active !== "active") {
    add("sec-guard", "SEC_GUARD_TIMER_OFF", "error", `巡检定时器没有运行（${units.timer.active || "未知"}），巡检不会再自动执行`);
  } else if (units.timer.enabled && units.timer.enabled !== "enabled") {
    add("sec-guard", "SEC_GUARD_TIMER_OFF", "warn", `巡检定时器没有设为开机自启（${units.timer.enabled}），重启后会停`);
  }

  // 3. 最近一次巡检是否正常结束。
  if (loaded(units.patrol)) {
    const result = units.patrol.result;
    const exit = units.patrol.exitStatus;
    if ((result && result !== "success") || (exit != null && exit !== 0) || units.patrol.active === "failed") {
      add("sec-patrol", "SEC_PATROL_FAILED", "error", `最近一次巡检异常结束（${[result && result !== "success" ? result : "", exit ? `退出码 ${exit}` : ""].filter(Boolean).join("，") || units.patrol.active}）`);
    }
  }

  // 4. 报告是否新鲜、可读。
  if (sg.reportError === "missing" || sg.reportError === "unreadable") {
    if (loaded(units.timer) || loaded(units.patrol)) add("sec-report", "SEC_REPORT_MISSING", "warn", sg.reportError === "unreadable" ? "巡检报告存在但当前账号读不了" : "还没有巡检报告（守卫装好后尚未巡检过）");
  } else if (sg.reportError) {
    add("sec-report", "SEC_REPORT_MISSING", "warn", sg.reportError === "too-large" ? "巡检报告超过 32KB，没能读全" : "巡检报告格式无法解析");
  } else if (report?.ageSec != null) {
    const warnAfter = SEC_GUARD_PERIOD_SEC + SEC_GUARD_STALE_GRACE_SEC;
    if (report.ageSec > warnAfter) {
      const severe = report.ageSec > SEC_GUARD_PERIOD_SEC * 2 + SEC_GUARD_STALE_GRACE_SEC;
      add("sec-report", "SEC_REPORT_STALE", severe ? "error" : "warn", `上次巡检是 ${formatAge(report.ageSec)}，已超过 ${SEC_GUARD_PERIOD_SEC / 3600} 小时的巡检周期`);
    }
  }

  // 5. 网络防护：服务本身，以及报告里各节点的 netfilter 挂载。
  const netBad = [];
  if (loaded(units.netguard) && units.netguard.active !== "active") netBad.push(`cluster-netguard 服务${units.netguard.active === "failed" ? "启动失败" : "没有生效"}`);
  for (const node of report?.nodes || []) {
    const ng = node.netguard;
    if (!ng) continue;
    if (ng.unhooked.length) netBad.push(`${node.host} 的 ${ng.unhooked.join("、")} 规则链没挂上`);
    else if (ng.ok === false) netBad.push(`${node.host} 的网络防护自检不通过`);
  }
  if (netBad.length) add("sec-netguard", "SEC_NETGUARD_DOWN", "error", `网络防护异常：${netBad.slice(0, 3).join("；")}`);

  return issues;
}

const RANK = { ok: 0, warn: 1, error: 2 };

export function levelOf(issues) {
  let level = "ok";
  for (const issue of issues || []) if (RANK[issue.severity] > RANK[level]) level = issue.severity;
  return level;
}

function summaryOf(sg, issues) {
  const r = sg.report;
  const parts = [];
  if (r) {
    if (r.nodesTotal) parts.push(`${r.nodesOk ?? "?"}/${r.nodesTotal} 节点正常`);
    parts.push(r.alertCount > 0 ? `${r.alertCount} 条告警` : "无告警");
    if (r.ageSec != null) parts.push(`${formatAge(r.ageSec)}巡检`);
  }
  if (issues.length) return `${issues[0].text}${parts.length ? `（${parts.join(" · ")}）` : ""}`.slice(0, 240);
  return parts.length ? parts.join(" · ") : "守卫运行中";
}
