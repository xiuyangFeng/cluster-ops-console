// render/brief-view.js —— 概览「今日简报」卡片的 HTML。
// 数据：/api/brief（文案在后端生成并随归档快照落盘，见 lib/brief/model.mjs）。
// 链路面板底部的「隧道稳定性」在 render/tunnel-stability-view.js。
// 动态文案一律 escapeHtml；语气只写 data-tone（配色在 assets/css/brief.css）；正文经 morphInnerHtml 就地修补。
import { morphInnerHtml } from "../dom-utils.js";
import { emptyStateHtml } from "../empty-state.js";
import { escapeHtml } from "../store.js";
import { clockOf, dayKeyOf } from "./usage-model.js";

const LINK_TEXT = Object.freeze({ stability: "隧道稳定性", servers: "服务器", events: "事件", usage: "用量", cluster: "集群队列", doctor: "Doctor" });
const DAY_MS = 86_400_000;

// 北京时间的「今天 / 昨天 / M 月 D 日」+ HH:MM
export function relativeDayTime(ms, nowMs) {
  if (!Number.isFinite(ms)) return "";
  const day = dayKeyOf(ms / 1000);
  const today = dayKeyOf(nowMs / 1000);
  const yesterday = dayKeyOf((nowMs - DAY_MS) / 1000);
  const label = day === today ? "今天" : day === yesterday ? "昨天" : `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8))} 日`;
  return `${label} ${clockOf(ms / 1000)}`;
}

export function previousDay(day) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

export function dayLabel(day, today) {
  if (day === today) return "今天";
  return `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8))} 日`;
}

// 简报表头说明：今天「截至 HH:MM · 上次查看 …」；归档「M 月 D 日全天 · 已归档」。
export function briefCaption(brief, { nowMs, lastViewedAt }) {
  if (!brief) return "—";
  if (brief.final) return `${dayLabel(brief.day, "")}全天 · 已归档`;
  const parts = [`截至 ${clockOf(brief.generatedAt / 1000)}`];
  if (Number.isFinite(lastViewedAt)) parts.push(`上次查看 ${relativeDayTime(lastViewedAt, nowMs)}`);
  return parts.join(" · ");
}

// 上次查看之后新出现的留意项（持续性状态 at 为空，永不标新）。
export const isNewNote = (note, lastViewedAt) => Number.isFinite(lastViewedAt) && Number.isFinite(note?.at) && note.at > lastViewedAt;

// 某一天没有简报（归档里没有 / 已过保留期）。过去的日子由运行中的工作台在第二天定稿归档
//（lib/brief/service.mjs tick：只定稿「昨天」），所以那天之后工作台没运行就不会有。
// retentionDays 来自 /api/brief/days（BRIEF_RETENTION_DAYS）。
export function briefMissingHtml({ day = "", today = "", retentionDays = null } = {}) {
  const isToday = Boolean(day) && day === today;
  const label = day && today ? dayLabel(day, today) : "这一天";
  const keep = Number.isFinite(retentionDays) && retentionDays > 0 ? `归档保留最近 ${retentionDays} 天。` : "";
  return emptyStateHtml({
    tone: "neutral", icon: "calendar", title: `${label}没有简报`,
    body: isToday ? "简报由运行中的工作台实时生成，稍后会自动刷新。" : `每天的简报在第二天由运行中的工作台定稿归档；第二天工作台没有运行，这一天就不会有归档。${keep}`,
    actions: isToday ? [] : [{ label: "回到今天", kind: "text", attrs: { "data-brief-back": "" } }],
  });
}

// 一直没取到简报（不是 404）：红色「暂时取不到」+ 原有的具体原因；轮询每分钟会再拉一次。
export function briefErrorHtml(detail) {
  return emptyStateHtml({ tone: "error", icon: "cloudOff", title: "暂时取不到简报", body: `${detail || "未知错误"}；每分钟会自动重试。` });
}

// 概览上与相邻面板重复的部分（v2.109）：简报和「隧道稳定性」「需要处理的事件」并排时，
//   - 隧道格（近 24 小时断线 / 可用率）就是左边在线条右侧那两个数 → 不出；
//   - 事件格（新开 / 待处理）与未解决事件的留意项（incident:*）在紧挨着的事件面板里都有 → 不出；
//   - 「需要留意。」后面的那句是前两条留意项拼起来的 → 只留语气，写成「值得留意」标题旁的胶囊。
// 只对今天的简报生效：归档（昨天及更早）的隧道格按自然日统计，和左边近 24 小时不是一回事，照常显示。
// overlap：{ stability, events } —— 相邻面板此刻是否显示着（brief-controller 读 DOM 得出）。
export function briefDedupe(brief, overlap = {}) {
  const today = Boolean(brief) && !brief.final;
  return {
    hideStats: [today && overlap.stability === true ? "tunnel" : "", today && overlap.events === true ? "events" : ""].filter(Boolean),
    hideIncidentNotes: today && overlap.events === true,
  };
}

const LEAD_PILL = Object.freeze({ critical: "需要留意", warn: "需要留意" });

export function briefBodyHtml(brief, { lastViewedAt, day = "", today = "", retentionDays = null, overlap = {} } = {}) {
  if (!brief) return briefMissingHtml({ day, today, retentionDays });
  const h = brief.headline || {};
  const { hideStats, hideIncidentNotes } = briefDedupe(brief, overlap);
  const statList = (brief.stats || []).filter((s) => !hideStats.includes(s.key));
  const stats = statList.map((s) => (
    `<button type="button" class="bf-stat" data-key="${escapeHtml(s.key || "")}" data-tone="${escapeHtml(s.tone || "neutral")}" data-brief-goto="${escapeHtml(s.view || "")}">`
    + `<span class="bf-label">${escapeHtml(s.label)}</span>`
    + `<span class="bf-value">${escapeHtml(s.value)}<small>${escapeHtml(s.unit || "")}</small></span>`
    + `<span class="bf-sub" title="${escapeHtml(s.sub || "")}">${escapeHtml(s.sub || "")}</span></button>`
  )).join("");
  const noteList = (brief.notes || []).filter((n) => !(hideIncidentNotes && String(n.key || "").startsWith("incident:")));
  const notes = noteList.map((n) => (
    `<li data-tone="${escapeHtml(n.tone)}"><span class="bf-note-text">`
    + `${isNewNote(n, lastViewedAt) && !brief.final ? '<span class="bf-new" title="上次查看之后出现">新</span>' : ""}${escapeHtml(n.text)}</span>`
    + (n.link ? `<button type="button" class="bf-note-link" data-brief-goto="${escapeHtml(n.link)}">${escapeHtml(LINK_TEXT[n.link] || "查看")} →</button>` : "")
    + "</li>"
  )).join("");
  // 「需要留意。」的结论句只是留意项的复述：留意项还在时收成标题旁的胶囊；
  // 留意项被事件面板接走、一条不剩时，结论句仍是唯一的说明，照常显示。
  const pill = LEAD_PILL[h.tone] && notes ? LEAD_PILL[h.tone] : "";
  const headline = pill ? ""
    : `<p class="bf-headline" data-tone="${escapeHtml(h.tone || "neutral")}"><strong>${escapeHtml(h.lead || "")}</strong>${escapeHtml(h.text || "")}</p>`;
  const notesHead = `<h3>值得留意${pill ? `<span class="bf-pill" data-tone="${escapeHtml(h.tone)}">${escapeHtml(pill)}</span>` : ""}</h3>`;
  return headline
    + (stats ? `<div class="bf-stats" data-count="${statList.length}">${stats}</div>` : "") // 格子随模块增减（v2.47），一格都没有时不留空卡
    + (notes ? `<section class="bf-notes" aria-label="值得留意">${notesHead}<ul>${notes}</ul></section>`
      : `<section class="bf-notes" aria-label="值得留意">${notesHead}<p class="bf-empty">${hideIncidentNotes && (brief.notes || []).some((n) => String(n.key || "").startsWith("incident:")) ? "没有其他需要留意的事；未解决事件见下方。" : "没有需要留意的事。"}</p></section>`);
}

export function createBriefView({ doc }) {
  const byId = (id) => doc.getElementById(id);

  // brief 为 null = 这一天没有简报；day / today / retentionDays 只用于这时的说明。
  // 相邻面板此刻是否显示着（隐藏 = 「界面面板」里关掉 / 稳定性没有数据）：显示着才去重。
  const shown = (id) => {
    const el = byId(id);
    return Boolean(el) && !el.hidden;
  };

  let last = null; // 最近一次 renderBrief 的参数：相邻面板显隐变化时按新的去重条件重画（refreshOverlap）

  function renderBrief(brief, { nowMs = Date.now(), lastViewedAt = null, day = "", today = "", retentionDays = null } = {}) {
    last = [brief, { nowMs, lastViewedAt, day, today, retentionDays }];
    const body = byId("briefBody");
    const overlap = { stability: shown("chainUptime"), events: shown("overviewEventsPanel") };
    if (body) morphInnerHtml(body, briefBodyHtml(brief, { lastViewedAt, day, today, retentionDays, overlap }));
    const caption = byId("briefCaption");
    if (caption) caption.textContent = briefCaption(brief, { nowMs, lastViewedAt });
    const title = byId("briefTitle");
    if (title) title.textContent = brief?.final || (!brief && day && day !== today) ? "当日简报" : "今日简报";
  }

  // 取不到时只在还没有内容可看时写说明：已经显示着简报就保留（旧数据比空白有用）。
  function renderError(detail) {
    const body = byId("briefBody");
    if (body && !body.querySelector(".bf-headline")) morphInnerHtml(body, briefErrorHtml(detail));
  }

  // 「昨天」恒可选（后端缺快照时现算定稿）；更早的日子只列归档里有的（最多 31 天）。
  function renderDays({ days = [], today = "" } = {}, selected) {
    const yesterday = today ? previousDay(today) : null;
    for (const btn of doc.querySelectorAll("[data-brief-day]")) {
      const target = btn.dataset.briefDay === "today" ? today : yesterday;
      btn.disabled = !target;
      btn.setAttribute("aria-pressed", String(Boolean(target) && target === selected));
    }
    const select = byId("briefArchiveSelect");
    if (!select) return;
    const older = days.filter((d) => d < today && d !== yesterday);
    select.hidden = older.length === 0;
    const isOlder = older.includes(selected);
    const options = [`<option value=""${isOlder ? "" : " selected"}>更早…</option>`]
      .concat(older.map((d) => `<option value="${escapeHtml(d)}"${d === selected ? " selected" : ""}>${escapeHtml(dayLabel(d, today))}</option>`));
    const html = options.join("");
    if (select.innerHTML !== html) select.innerHTML = html;
  }

  // 稳定性面板首帧没数据时是隐藏的、事件面板可能被关掉又打开：显隐一变就按新的去重条件重画一次。
  function refreshOverlap() {
    if (last && byId("briefBody")?.querySelector(".bf-notes")) renderBrief(...last);
  }

  return { renderBrief, renderError, renderDays, refreshOverlap };
}
