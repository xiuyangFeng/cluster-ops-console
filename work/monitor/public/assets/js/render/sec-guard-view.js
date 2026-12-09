// sec-guard-view.js —— 服务器页「安全守卫」子视图的纯模型 + HTML 片段（Node 可测）。
//
// 输入是 layers.resources[serverId].secGuard（lib/sec-guard/parse.mjs 的归一形状，随 60 秒 slow 采集到达）。
// 所有动态文案一律 escapeHtml；样式在 assets/css/tiles.css「安全守卫」。

import { escapeHtml } from "../store.js";
import { incidentReasonLabel } from "./incidents.js";
import { TZ_OFFSET_SEC } from "./usage-model.js";

const pad = (n) => String(n).padStart(2, "0");

// 北京时间的「MM-DD HH:MM」（守卫报告的时刻都是远端本地时间=北京时间）。
function bjClock(ms) {
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms + TZ_OFFSET_SEC * 1000);
  return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

const STATE_PULSE = { ok: "ok", warn: "warn", error: "error" };

function levelPulse(level) {
  return `<span class="res-sg-pulse" data-state="${escapeHtml(STATE_PULSE[level] || "ok")}" aria-hidden="true"></span>`;
}

// 三个 unit 的状态说成人话：巡检任务是 oneshot（平时 inactive 才是正常的，看上次结果），定时器等下一次触发，
// 网络防护是 apply 后常驻（active/exited）。
function unitState(key, unit) {
  if (unit.load !== "loaded") return { state: "error", text: unit.load || "未知" };
  if (unit.active === "failed") return { state: "error", text: "失败" };
  if (key === "patrol") {
    if (unit.active === "activating" || unit.active === "active") return { state: "ok", text: "巡检中" };
    return unit.result === "success" || !unit.result ? { state: "ok", text: "上次成功" } : { state: "error", text: unit.result };
  }
  if (unit.active !== "active") return { state: "error", text: unit.active || "未运行" };
  return { state: "ok", text: key === "timer" ? (unit.enabled === "enabled" ? "已启用" : "未设自启") : "生效中" };
}

function unitLine(key, label, unit, now) {
  if (!unit) return `<div class="res-sg-unit is-absent"><span class="res-sg-unit-name">${escapeHtml(label)}</span><span class="res-sg-unit-state" data-state="absent">不存在</span></div>`;
  const { state, text: stateText } = unitState(key, unit);
  const parts = [];
  if (unit.exitStatus != null && unit.exitStatus !== 0) parts.push(`退出码 ${unit.exitStatus}`);
  if (unit.lastExitAt) parts.push(`上次结束 ${bjClock(unit.lastExitAt)}`);
  if (unit.nextAt) parts.push(`下次 ${bjClock(unit.nextAt)}`);
  const detail = parts.join(" · ");
  const stale = unit.nextAt != null && now != null && now - unit.nextAt > 6 * 3600 * 1000;
  return (
    `<div class="res-sg-unit${stale ? " is-stale" : ""}" title="${escapeHtml([label, unit.load, unit.active, unit.result, detail].filter(Boolean).join(" · "))}">` +
    `<span class="res-sg-unit-name">${escapeHtml(label)}</span>` +
    `<span class="res-sg-unit-state" data-state="${state}">${escapeHtml(stateText)}</span>` +
    (detail ? `<span class="res-sg-unit-detail">${escapeHtml(detail)}</span>` : "") +
    `</div>`
  );
}

function alertsHtml(report) {
  const list = report?.alerts || [];
  if (!list.length) return "";
  const items = list.slice(0, 8).map((a) => `<li>${escapeHtml(a)}</li>`).join("");
  const more = list.length > 8 ? `<li class="res-sg-more">…共 ${list.length} 条</li>` : "";
  return `<ul class="res-sg-alerts">${items}${more}</ul>`;
}

function nodesHtml(report) {
  const nodes = report?.nodes || [];
  if (!nodes.length) return "";
  const rows = nodes.slice(0, 16).map((n) => {
    const bad = n.ok === false && n.reachable !== false;
    const unreach = n.reachable === false;
    const state = unreach ? "idle" : bad ? "error" : n.ok === true ? "ok" : "idle";
    const bits = [];
    if (n.alerts.length) bits.push(`${n.alerts.length} 条告警`);
    // root 只许密钥登录（without-password / prohibit-password）是常态，只有允许密码登录时才提一句。
    if (n.sshRootLogin === "yes") bits.push("root 可用密码登录");
    if (n.uid0Users.some((u) => u !== "root")) bits.push(`uid 0：${n.uid0Users.join("、")}`);
    const ng = n.netguard;
    if (ng) bits.push(ng.unhooked.length ? `${ng.unhooked.join("、")} 未挂` : `netfilter ${ng.ruleCount} 规则`);
    if (n.ufw === true) bits.push("ufw");
    const findings = [
      n.badProcs?.count, n.hiddenPids?.count, n.badSockets?.count,
      n.immutableFiles, n.badUnits, n.badCrons,
    ].filter((v) => Number.isFinite(v) && v > 0);
    if (findings.length) bits.push(`可疑项 ${findings.reduce((a, b) => a + b, 0)}`);
    if (n.ldPreload.length) bits.push(`ld.so.preload ${n.ldPreload.length}`);
    if (n.gpu) bits.push(`GPU ${n.gpu.cards ?? "?"}`);
    const title = [n.error ? `错误：${n.error}` : "", ...n.alerts].filter(Boolean).join("\n");
    return (
      `<div class="res-sg-node" data-state="${state}" title="${escapeHtml(title)}">` +
      `<span class="res-sg-dot" aria-hidden="true"></span>` +
      `<span class="res-sg-node-name">${escapeHtml(n.host)}</span>` +
      `<span class="res-sg-node-note">${escapeHtml(bits.join(" · ") || (state === "ok" ? "正常" : "—"))}</span>` +
      `</div>`
    );
  }).join("");
  const more = nodes.length > 16 ? `<div class="res-sg-node is-more">…共 ${nodes.length} 台节点</div>` : "";
  return `<div class="res-sg-nodes">${rows}${more}</div>`;
}

function historyHtml(history) {
  const rows = (history || []).slice(-6).reverse().map((h) => (
    `<div class="res-sg-hist-row" data-state="${h.status && h.status.toUpperCase() === "OK" ? "ok" : h.status ? "error" : "idle"}">` +
    `<span class="res-sg-hist-time">${escapeHtml(bjClock(h.at))}</span>` +
    `<span class="res-sg-hist-status">${escapeHtml(h.status || "—")}</span>` +
    `<span class="res-sg-hist-nodes">${escapeHtml(h.nodesOk != null ? `${h.nodesOk}/${h.nodesTotal ?? "?"}` : "—")}</span>` +
    `<span class="res-sg-hist-alerts" data-state="${(h.alerts || 0) > 0 ? "bad" : "ok"}">${h.alerts != null ? `${h.alerts} 告警` : "—"}</span>` +
    `</div>`
  )).join("");
  return rows ? `<div class="res-sg-history"><div class="res-sg-hist-row is-head"><span>时间</span><span>结果</span><span>节点</span><span>告警</span></div>${rows}</div>` : "";
}

export function buildSecGuardModel(secGuard, { now = Date.now() } = {}) {
  if (!secGuard || typeof secGuard !== "object") return { visible: false };
  if (secGuard.state === "absent") return { visible: false, absent: true };
  if (secGuard.state !== "ok") return { visible: false };
  const report = secGuard.report;
  const issues = secGuard.issues || [];
  const level = secGuard.level || "ok";
  const units = secGuard.units || {};
  return {
    visible: true,
    absent: false,
    now,
    level,
    summary: secGuard.summary || "",
    issues,
    report,
    units,
    history: secGuard.history || [],
    reportNote: secGuard.reportError ? (secGuard.reportError === "missing" ? "还没有巡检报告" : secGuard.reportError === "unreadable" ? "报告当前账号读不了" : secGuard.reportError === "too-large" ? "报告太大，没能读全" : "报告解析失败") : null,
    ageText: report?.ageSec != null ? (report.ageSec < 90 ? "刚刚" : report.ageSec < 3600 ? `${Math.round(report.ageSec / 60)} 分钟前` : report.ageSec < 48 * 3600 ? `${Math.round(report.ageSec / 3600)} 小时前` : `${Math.round(report.ageSec / 86400)} 天前`) : null,
    fresh: report?.ageSec != null && now != null ? report.ageSec < 6.5 * 3600 : null,
  };
}

function countdownText(nextAt, now) {
  if (!Number.isFinite(nextAt) || !Number.isFinite(now)) return "";
  const diffSec = Math.round((nextAt - now) / 1000);
  if (diffSec <= 0) return "即将巡检";
  if (diffSec < 60) return "不到 1 分钟后";
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins} 分钟后`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h} 小时 ${m} 分后` : `${h} 小时后`;
}

// 6 小时巡检周期的推进比例（0..1），用于动态巡检周期进度条。
const PATROL_CYCLE_MS = 6 * 3600 * 1000;
function patrolCycleProgress(model) {
  const nextAt = model.units?.timer?.nextAt;
  if (!Number.isFinite(nextAt) || !Number.isFinite(model.now)) return null;
  const remaining = nextAt - model.now;
  if (remaining <= 0) return 1;
  const ratio = 1 - Math.min(1, remaining / PATROL_CYCLE_MS);
  return Math.max(0.04, Math.min(0.98, ratio));
}

function radarBadgeHtml(level) {
  const st = STATE_PULSE[level] || "ok";
  const glyph = st === "ok"
    ? '<path class="res-sg-shield-mark" d="M16.2 21.3l2.7 2.6 5.2-5.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
    : '<path class="res-sg-shield-mark" d="M20 16.5v5.2M20 24.6h.01" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>';
  return (
    `<div class="res-sg-radar" data-state="${escapeHtml(st)}" aria-hidden="true">` +
    `<span class="res-sg-wave"></span><span class="res-sg-wave is-delay"></span>` +
    `<svg viewBox="0 0 40 40" width="40" height="40">` +
    `<circle class="res-sg-orbit" cx="20" cy="20" r="17.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="4 4"/>` +
    `<path class="res-sg-shield" d="M20 8.5l8.8 3.6v6.8c0 5.5-3.7 10.3-8.8 12.1-5.1-1.8-8.8-6.6-8.8-12.1v-6.8L20 8.5z" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>` +
    `${glyph}</svg></div>`
  );
}

export function buildSecGuardHtml(model) {
  if (!model?.visible) return "";
  const st = STATE_PULSE[model.level] || "ok";
  const statusLabel = model.level === "ok" ? "防护正常" : model.level === "warn" ? "需要注意" : "发现问题";
  const meta = [
    model.report?.nodesTotal ? `${model.report.nodesOk ?? "?"}/${model.report.nodesTotal} 节点` : "",
    model.report ? (model.report.alertCount > 0 ? `${model.report.alertCount} 告警` : "无告警") : "",
    model.ageText ? `${escapeHtml(model.ageText)}巡检` : "",
  ].filter(Boolean).map((t) => `<span>${t}</span>`).join("");

  const nextAt = model.units?.timer?.nextAt;
  const cd = countdownText(nextAt, model.now);
  const prog = patrolCycleProgress(model);
  const cycleHtml = nextAt
    ? `<div class="res-sg-cycle">` +
      `<div class="res-sg-cycle-top"><span class="res-sg-cycle-lbl">动态巡检节奏</span><span class="res-sg-cycle-eta">${escapeHtml(cd)}</span></div>` +
      `<div class="res-sg-cycle-track" aria-hidden="true"><span class="res-sg-cycle-fill" style="transform:scaleX(${(prog ?? 0.5).toFixed(3)})"></span></div>` +
      `<div class="res-sg-cycle-sub">下次 ${escapeHtml(bjClock(nextAt))}</div>` +
      `</div>`
    : "";

  const head =
    `<div class="res-sg-hero" data-state="${escapeHtml(st)}">` +
    `<div class="res-sg-hero-main">` +
    `${radarBadgeHtml(model.level)}` +
    `<div class="res-sg-hero-text">` +
    `<div class="res-sg-hero-title"><h3>集群安全守卫</h3>` +
    `<span class="res-sg-total-pill" data-state="${escapeHtml(st)}">${levelPulse(model.level)}${escapeHtml(statusLabel)}</span></div>` +
    `<div class="res-sg-meta">${meta}</div>` +
    `</div></div>` +
    `${cycleHtml}` +
    `</div>`;
  const issueList = model.issues.length
    ? `<ul class="res-sg-issues">${model.issues.slice(0, 6).map((i) => `<li data-sev="${escapeHtml(i.severity)}"><b>${escapeHtml(incidentReasonLabel(i.code))}</b><span>${escapeHtml(i.text)}</span></li>`).join("")}${model.issues.length > 6 ? `<li class="res-sg-more">…共 ${model.issues.length} 项</li>` : ""}</ul>`
    : "";
  const units = ["patrol", "timer", "netguard"];
  const unitRows = units.map((key, idx) => unitLine(key, ["巡检任务", "巡检定时器", "网络防护"][idx], model.units[key], model.now)).join("");
  const alerts = alertsHtml(model.report);
  const nodes = nodesHtml(model.report);
  const history = historyHtml(model.history);
  const note = model.reportNote ? `<p class="res-sg-note" data-state="warn">${escapeHtml(model.reportNote)}</p>` : "";
  const grid =
    `<div class="res-sg-grid">` +
    `<div class="res-sg-col res-sg-col-units"><h4>守卫组件</h4>${unitRows}</div>` +
    (alerts ? `<div class="res-sg-col res-sg-col-alerts"><h4>告警明细</h4>${alerts}</div>` : "") +
    (nodes ? `<div class="res-sg-col res-sg-col-nodes"><h4>节点巡检</h4>${nodes}</div>` : "") +
    (history ? `<div class="res-sg-col res-sg-col-hist"><h4>最近巡检</h4>${history}</div>` : "") +
    `</div>`;
  return head + issueList + note + grid;
}

// 服务器页顶部的紧凑态势卡（与 GPU / Slurm 卡同一套 sv-kpi-* 样式，点了切到「安全守卫」子视图）。
export function buildSecGuardKpiHtml(model) {
  if (!model?.visible) return "";
  const r = model.report;
  const st = STATE_PULSE[model.level] || "ok";
  const value = r?.nodesTotal ? `${r.nodesOk ?? "?"}` : model.level === "ok" ? "✓" : "!";
  const unit = r?.nodesTotal ? `/ ${r.nodesTotal} 节点正常` : "";
  const hint = model.level === "ok" ? "防护正常" : model.level === "warn" ? "需要注意" : "发现问题";
  const sub = model.issues.length ? model.issues[0].text : [r ? (r.alertCount > 0 ? `${r.alertCount} 条告警` : "无告警") : "", model.ageText ? `${model.ageText}巡检` : ""].filter(Boolean).join(" · ");
  const pct = r?.nodesTotal ? Math.round(((r.nodesOk ?? 0) / r.nodesTotal) * 100) : model.level === "ok" ? 100 : 0;
  return (
    `<div class="sv-kpi-top"><span class="sv-kpi-label"><span class="sg-kpi-beacon" data-state="${escapeHtml(st)}" aria-hidden="true"></span>安全守卫</span><span class="sv-kpi-hint${model.level === "ok" ? "" : " is-accent"}">${escapeHtml(hint)}</span></div>` +
    `<div class="sv-kpi-mid"><div class="sv-kpi-figure"><span class="sv-kpi-value">${escapeHtml(value)}</span><span class="sv-kpi-unit">${escapeHtml(unit)}</span></div></div>` +
    `<div class="sv-kpi-sub">${escapeHtml(sub)}</div>` +
    `<div class="sv-kpi-meter" aria-hidden="true"><span class="sv-kpi-meter-fill" style="transform:scaleX(${(Math.max(0, Math.min(100, pct)) / 100).toFixed(3)})"></span></div>`
  );
}

// 子标签上的计数徽标：正常时显示「8/8」，有问题时显示问题数。
export function secGuardBadge(model) {
  if (!model?.visible) return "";
  if (model.issues.length) return `${model.issues.length} 项`;
  const r = model.report;
  return r?.nodesTotal ? `${r.nodesOk ?? "?"}/${r.nodesTotal}` : "正常";
}
