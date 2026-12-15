// app/diagnostics-view.js —— 统一「诊断中心」视图控制器（#view-diagnostics）：
// 将原先零散、局促的四个小弹窗（时间线 / 端点探测 / Doctor / 运维日志）整合为一个全宽主工作台：
//   1. 顶部四联诊断态势卡（.diag-deck）：总览通道变迁、端点连通、Doctor 体检与近 1h 日志状态，点击直达聚焦
//   2. 模式切换条（.diag-tabs-bar）：默认「综合诊断」一屏多栏联查，可按需切到单模块全宽深查，支持键盘方向键
//   3. 兼容旧入口（openDialog("dlgTimeline"|"dlgLogs"|"dlgEndpoint"|"dlgDoctor")、console:filter-logs、openLogsForOperation）
//
// 模块在 import 时不碰 DOM（Node 可测）；所有动态 HTML 一律经 escapeHtml。
import { agentDisplayName } from "../display-names.js";
import { explainDoctorAdvice } from "../doctor-advisories.js";
import { morphInnerHtml, setText } from "../dom-utils.js";
import { getActiveAgentView, hasDoctorAgent } from "../render/overview.js";
import { escapeHtml } from "../store.js";

export const DIAG_MODES = Object.freeze(["all", "endpoint", "doctor", "timeline", "logs"]);
export const DIAG_MODE_STORAGE_KEY = "consoleDiagMode";

const TRANSPORT_TEXT = Object.freeze({
  connected: "已连接",
  disconnected: "连接中断",
  stopped: "已停止",
  unknown: "待验证",
  setup: "未领取端口",
});

const TRANSPORT_TONE = Object.freeze({
  connected: "ok",
  disconnected: "error",
  stopped: "idle",
  unknown: "warn",
  setup: "warn",
});

const MODE_HINTS = Object.freeze({
  all: "综合工作台 · 一屏联查端点探测、Doctor 体检、状态时间线与操作日志",
  endpoint: "端点探测聚焦 · 全宽查看 24 小时往返延迟趋势与原始响应报文",
  doctor: "Doctor 体检聚焦 · 展开完整诊断项与维护提示，支持一键复制",
  timeline: "状态时间线聚焦 · 全宽展示 24 小时泳道图、事件段与历史按日复盘",
  logs: "运维日志聚焦 · 宽屏筛选关键词、来源与级别（NDJSON 自动限额 ≤ 2 MB）",
});

// 解析 Doctor 原文中的通过 / 警告 / 失败条目数（与 render/diagnostics.js formatDoctorOutput 同一分类口径）。
export function parseDoctorCounts(text) {
  if (!text || typeof text !== "string" || text === "-") {
    return { ok: 0, warn: 0, fail: 0, info: 0, total: 0 };
  }
  let ok = 0;
  let warn = 0;
  let fail = 0;
  let info = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (/\[(xx|fail)\]/i.test(line)) {
      fail += 1;
    } else if (/\[(!!|warn)\]/i.test(line)) {
      const match = line.match(/^\s*\[(?:!!|warn)\]\s+(\S+)\s+(.*?)\s*$/i);
      if (match && explainDoctorAdvice({ name: match[1], text: match[2] }).maintenance) info += 1;
      else warn += 1;
    } else if (/\[(ok|up)\]/i.test(line)) {
      ok += 1;
    }
  }
  return { ok, warn, fail, info, total: ok + warn + fail + info };
}

// 解析 #logSummary 芯片文案中的 1h 错误与警告总数（如 "timeline：过去 1h 2 错误 / 3 警告"）。
export function parseLogSummaryChips(texts = []) {
  let errors = 0;
  let warns = 0;
  for (const raw of texts) {
    const text = String(raw || "");
    const errMatch = text.match(/(\d+)\s*错误/);
    const warnMatch = text.match(/(\d+)\s*警告/);
    if (errMatch) errors += Number(errMatch[1]);
    if (warnMatch) warns += Number(warnMatch[1]);
  }
  return { errors, warns };
}

// 从当前 /api/status 提炼顶部四联态势卡数据模型与侧栏徽标（纯函数）。
export function computeDiagnosticsSummary(status) {
  const transport = status?.summary?.transport || null;
  const tState = transport?.state || (status?.health === "ready" ? "connected" : status?.health === "down" ? "disconnected" : "unknown");
  const isStandby = transport?.reasonCode === "HANDOVER_STANDBY";
  const timeline = {
    value: isStandby ? "已连接 · 待命" : (TRANSPORT_TEXT[tState] || "检查中"),
    tone: TRANSPORT_TONE[tState] || "idle",
    hint: "实时 24h",
    sub: transport?.reasonCode ? `通道状态 · ${transport.reasonCode}` : "通道 / Agent / 资源变迁",
  };

  const agentView = status ? getActiveAgentView(status) : null;
  const activeAgentId = agentView?.agent?.id || status?.activeAgentId || "";
  const agentName = activeAgentId ? agentDisplayName(status, activeAgentId) : "Agent";
  let endpoint;
  if (!agentView) {
    endpoint = { value: "未启用", tone: "idle", hint: "Agent", sub: "可在「配置 → 监控模块」中开启" };
  } else if (agentView.endpoint?.ok === true) {
    endpoint = {
      value: "端点可达",
      tone: "ok",
      hint: agentName,
      sub: agentView.endpointBadge || "连通性测试通过",
    };
  } else if (agentView.endpoint?.output) {
    endpoint = {
      value: "握手失败",
      tone: "error",
      hint: agentName,
      sub: agentView.endpointBadge || "请求无法到达目标接口",
    };
  } else {
    endpoint = {
      value: "待检测",
      tone: "idle",
      hint: agentName,
      sub: agentView.endpointBadge || "等待下一轮探测",
    };
  }

  const doctorVisible = hasDoctorAgent(status);
  const doctorOutput = agentView?.diagnostic?.output || "";
  const counts = parseDoctorCounts(doctorOutput);
  let doctorTone = "idle";
  if (counts.fail > 0) doctorTone = "error";
  else if (counts.warn > 0) doctorTone = "warn";
  else if (counts.ok > 0 || agentView?.diagnostic?.ok === true) doctorTone = "ok";
  const doctorSub = counts.total > 0
    ? [
        `通过 ${counts.ok}`,
        counts.warn > 0 ? `警告 ${counts.warn}` : null,
        counts.fail > 0 ? `失败 ${counts.fail}` : null,
        counts.info > 0 ? `提示 ${counts.info}` : null,
      ].filter(Boolean).join(" · ")
    : (agentView ? "等待完整体检输出" : "未启用 Doctor 检查");
  const doctorHeadline = counts.total > 0
    ? (counts.fail > 0 ? `${counts.fail} 项失败` : counts.warn > 0 ? `${counts.warn} 项警告` : "全部通过")
    : (agentView?.diagnosticBadge || "待检查");
  const doctor = {
    visible: doctorVisible,
    value: doctorHeadline,
    tone: doctorTone,
    hint: agentView?.agent?.diagnosticLabel || "Codex Doctor",
    sub: doctorSub,
    counts,
  };

  // 侧栏「诊断中心」异常计数：仅统计端点不可达与 Doctor 失败/警告，正常时保持静默。
  const issues = (endpoint.tone === "error" ? 1 : 0) + (doctorVisible ? counts.fail + counts.warn : 0);
  const navTone = endpoint.tone === "error" || (doctorVisible && counts.fail > 0) ? "crit" : issues > 0 ? "warn" : "";

  return {
    timeline,
    endpoint,
    doctor,
    navBadge: { count: issues, tone: navTone },
  };
}

export function buildDoctorStatsHtml(counts) {
  if (!counts || counts.total === 0) return "";
  const items = [
    { tone: "ok", label: "通过", value: counts.ok },
    { tone: counts.warn > 0 ? "warn" : "muted", label: "警告", value: counts.warn },
    { tone: counts.fail > 0 ? "error" : "muted", label: "失败", value: counts.fail },
  ];
  if (counts.info > 0) items.push({ tone: "info", label: "维护提示", value: counts.info });
  return items
    .map((it) => `<span class="diag-doc-pill" data-tone="${escapeHtml(it.tone)}"><i></i><b>${it.value}</b><span>${escapeHtml(it.label)}</span></span>`)
    .join("");
}

export function createDiagnosticsView({
  doc,
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  viewTabs,
  onSelectMode = () => {},
  onRefreshAll = () => {},
  copyText = null,
  showToast = null,
} = {}) {
  const $ = (id) => doc?.getElementById?.(id) || null;
  let doctorHidden = false;
  let activeMode = readSavedMode();
  let bound = false;
  let lastStatus = null;
  let summaryObserver = null;
  let pendingSkipLogsRefresh = false;

  function readSavedMode() {
    try {
      const saved = storage?.getItem?.(DIAG_MODE_STORAGE_KEY);
      return DIAG_MODES.includes(saved) ? saved : "all";
    } catch {
      return "all";
    }
  }

  function writeSavedMode(mode) {
    try {
      storage?.setItem?.(DIAG_MODE_STORAGE_KEY, mode);
    } catch {}
  }

  function effectiveMode(mode) {
    if (!DIAG_MODES.includes(mode)) return "all";
    if (mode === "doctor" && doctorHidden) return "all";
    return mode;
  }

  function applyMode(nextMode, { persist = true, silent = false, skipLogsRefresh = false } = {}) {
    const mode = effectiveMode(nextMode);
    activeMode = mode;
    if (persist) writeSavedMode(mode);

    const workspace = $("diagWorkspace");
    if (workspace?.dataset) workspace.dataset.diagMode = mode;

    const tabs = [...(doc?.querySelectorAll?.("#diagTabs [data-diag-tab]") || [])];
    for (const tab of tabs) {
      const tabMode = tab.dataset.diagTab;
      const isHidden = tabMode === "doctor" && doctorHidden;
      if (tab.hidden !== isHidden) tab.hidden = isHidden;
      const selected = !isHidden && tabMode === mode;
      const selStr = String(selected);
      if (tab.getAttribute?.("aria-selected") !== selStr) tab.setAttribute?.("aria-selected", selStr);
      const nextIdx = selected ? 0 : -1;
      if (tab.tabIndex !== nextIdx) tab.tabIndex = nextIdx;
    }

    const cards = [...(doc?.querySelectorAll?.("#diagDeck [data-diag-jump]") || [])];
    for (const card of cards) {
      const target = card.dataset.diagJump;
      const isHidden = target === "doctor" && doctorHidden;
      if (card.hidden !== isHidden) card.hidden = isHidden;
      card.classList?.toggle?.("is-focus", !isHidden && mode === target);
      card.setAttribute?.("aria-pressed", String(!isHidden && mode === target));
    }

    const panes = [...(doc?.querySelectorAll?.("#diagWorkspace [data-diag-pane]") || [])];
    for (const pane of panes) {
      const paneName = pane.dataset.diagPane;
      const hideByDoctor = paneName === "doctor" && doctorHidden;
      const hideByMode = mode !== "all" && paneName !== mode;
      const nextHidden = hideByDoctor || hideByMode;
      if (pane.hidden !== nextHidden) pane.hidden = nextHidden;

      const focusBtn = pane.querySelector?.("[data-diag-focus]");
      if (focusBtn) {
        const focused = mode === paneName;
        focusBtn.setAttribute?.("aria-pressed", String(focused));
        const label = focused ? "返回综合" : "全宽聚焦";
        if (focusBtn.textContent !== label) focusBtn.textContent = label;
      }
    }

    const topGrid = $("diagTopGrid");
    if (topGrid) {
      const endpointHidden = $("diagPaneEndpoint")?.hidden !== false;
      const doctorPaneHidden = $("diagPaneDoctor")?.hidden !== false;
      topGrid.hidden = endpointHidden && doctorPaneHidden;
      topGrid.dataset.cols = !endpointHidden && !doctorPaneHidden && mode === "all" ? "2" : "1";
    }

    setText($("diagTabsHint"), MODE_HINTS[mode] || MODE_HINTS.all);

    if (!silent) {
      onSelectMode(mode, { skipLogsRefresh });
    }
    return mode;
  }

  function applyCard(id, { value, hint, sub, tone }) {
    const card = $(id);
    if (!card) return;
    if (card.dataset && card.dataset.tone !== tone) card.dataset.tone = tone || "idle";
    setText(card.querySelector?.(".diag-kpi-value"), value);
    setText(card.querySelector?.(".diag-kpi-hint"), hint);
    setText(card.querySelector?.(".diag-kpi-sub"), sub);
  }

  function syncLogsKpiFromDom() {
    const summaryEl = $("logSummary");
    if (!summaryEl) return;
    const chips = [...(summaryEl.querySelectorAll?.(".summary-chip") || [])];
    const { errors: errs, warns } = parseLogSummaryChips(chips.map((c) => c.textContent));
    const opChip = $("logOpFilterChip");
    const opActive = opChip && opChip.style?.display !== "none";
    const tone = errs > 0 ? "error" : warns > 0 ? "warn" : "ok";
    const value = errs > 0 ? `${errs} 条错误` : warns > 0 ? `${warns} 条警告` : "运行平稳";
    const sub = opActive
      ? "当前已按操作 ID 过滤"
      : errs > 0 || warns > 0
        ? `近 1h · 错误 ${errs} · 警告 ${warns}`
        : "近 1h 无异常日志 · NDJSON ≤ 2 MB";
    applyCard("diagKpiLogs", { value, hint: "近 1 小时", sub, tone });
  }

  function syncTimelineMeta({ count = null, dateMode = "live" } = {}) {
    const card = $("diagKpiTimeline");
    if (!card) return;
    const hintEl = card.querySelector?.(".diag-kpi-hint");
    const subEl = card.querySelector?.(".diag-kpi-sub");
    if (hintEl) setText(hintEl, dateMode === "live" ? "实时 24h" : dateMode);
    if (subEl && count != null) {
      setText(subEl, count > 0 ? `最近 ${count} 条状态变迁记录` : "近期无状态抖动");
    }
  }

  function onStatus(status) {
    lastStatus = status;
    const summary = computeDiagnosticsSummary(status);
    doctorHidden = !summary.doctor.visible;

    const dateSel = $("timelineDateSelect");
    const dateMode = dateSel?.value && dateSel.value !== "live" ? dateSel.value : "live";
    applyCard("diagKpiTimeline", {
      ...summary.timeline,
      hint: dateMode === "live" ? "实时 24h" : dateMode,
    });
    applyCard("diagKpiEndpoint", summary.endpoint);
    applyCard("diagKpiDoctor", summary.doctor);

    const docStatsEl = $("doctorQuickStats");
    if (docStatsEl) {
      const html = buildDoctorStatsHtml(summary.doctor.counts);
      docStatsEl.hidden = !html;
      if (html) morphInnerHtml(docStatsEl, html);
    }

    const navBadge = $("diagNavBadge");
    if (navBadge) {
      const hasIssues = summary.navBadge.count > 0;
      navBadge.hidden = !hasIssues;
      if (hasIssues) {
        setText(navBadge, String(summary.navBadge.count));
        if (navBadge.dataset) navBadge.dataset.tone = summary.navBadge.tone;
      }
    }
    const navTab = $("tab-diagnostics");
    if (navTab?.dataset) {
      navTab.dataset.hasAlert = summary.navBadge.count > 0 ? "1" : "";
    }

    // Doctor 显隐变化时同步一次布局（不重复触发全量刷新）。
    applyMode(activeMode, { persist: false, silent: true });
  }

  function enter() {
    const skipLogsRefresh = pendingSkipLogsRefresh;
    pendingSkipLogsRefresh = false;
    applyMode(activeMode, { persist: false, silent: true });
    onSelectMode(activeMode, { skipLogsRefresh });
  }

  function openModule(mode = "all", { persist = false, skipLogsRefresh = false } = {}) {
    const target = effectiveMode(mode);
    const alreadyInView = Boolean(viewTabs?.isViewVisible?.("diagnostics"));
    if (!alreadyInView) {
      pendingSkipLogsRefresh = Boolean(skipLogsRefresh);
      applyMode(target, { persist, silent: true });
      viewTabs?.switchView?.("diagnostics");
      return target;
    }
    return applyMode(target, { persist, silent: false, skipLogsRefresh });
  }

  function isPaneVisible(paneName) {
    if (!viewTabs?.isViewVisible?.("diagnostics")) return false;
    if (paneName === "doctor" && doctorHidden) return false;
    return activeMode === "all" || activeMode === paneName;
  }

  function bind() {
    if (bound) return;
    bound = true;

    const tabsRoot = $("diagTabs");
    tabsRoot?.addEventListener("click", (e) => {
      const btn = e.target?.closest?.("[data-diag-tab]");
      if (!btn || btn.hidden) return;
      applyMode(btn.dataset.diagTab, { persist: true });
    });
    tabsRoot?.addEventListener("keydown", (e) => {
      const current = e.target?.closest?.("[data-diag-tab]");
      if (!current) return;
      const visible = [...(tabsRoot.querySelectorAll?.("[data-diag-tab]") || [])].filter((b) => !b.hidden);
      if (visible.length < 2) return;
      const idx = visible.indexOf(current);
      let next = null;
      if (e.key === "ArrowRight") next = visible[(idx + 1) % visible.length];
      else if (e.key === "ArrowLeft") next = visible[(idx - 1 + visible.length) % visible.length];
      else if (e.key === "Home") next = visible[0];
      else if (e.key === "End") next = visible[visible.length - 1];
      if (!next) return;
      e.preventDefault();
      next.focus?.();
      applyMode(next.dataset.diagTab, { persist: true });
    });

    $("diagDeck")?.addEventListener("click", (e) => {
      const card = e.target?.closest?.("[data-diag-jump]");
      if (!card || card.hidden) return;
      const target = card.dataset.diagJump;
      // 再次点击当前聚焦卡 → 回到综合工作台
      applyMode(activeMode === target ? "all" : target, { persist: true });
    });

    $("diagWorkspace")?.addEventListener("click", (e) => {
      const btn = e.target?.closest?.("[data-diag-focus]");
      if (!btn) return;
      const paneName = btn.dataset.diagFocus;
      applyMode(activeMode === paneName ? "all" : paneName, { persist: true });
    });

    const refreshBtn = $("diagRefreshBtn");
    refreshBtn?.addEventListener("click", async () => {
      if (refreshBtn.disabled) return;
      refreshBtn.disabled = true;
      refreshBtn.classList?.add?.("is-busy");
      try {
        await onRefreshAll();
      } finally {
        refreshBtn.disabled = false;
        refreshBtn.classList?.remove?.("is-busy");
      }
    });

    $("diagCopyDoctorBtn")?.addEventListener("click", async () => {
      const text = $("doctorOutput")?.textContent?.trim() || "";
      if (!text || text === "-") {
        showToast?.({ type: "info", title: "Doctor 输出", message: "暂无可复制的检查输出" });
        return;
      }
      if (typeof copyText === "function") {
        const ok = await copyText(text);
        if (ok) showToast?.({ type: "success", title: "已复制", message: "Doctor 详细检查输出已复制到剪贴板" });
      }
    });

    $("timelineDateSelect")?.addEventListener("change", (e) => {
      syncTimelineMeta({ dateMode: e.target?.value || "live" });
    });

    // 监听 #logSummary 变动以自动刷新顶部日志态势卡（轻量、无轮询）
    const logSummaryEl = $("logSummary");
    if (logSummaryEl && typeof MutationObserver === "function") {
      summaryObserver = new MutationObserver(() => syncLogsKpiFromDom());
      summaryObserver.observe(logSummaryEl, { childList: true, subtree: true, characterData: true });
    }

    applyMode(activeMode, { persist: false, silent: true });
    if (lastStatus) onStatus(lastStatus);
  }

  return {
    bind,
    enter,
    onStatus,
    applyMode,
    openModule,
    isPaneVisible,
    syncLogsKpiFromDom,
    syncTimelineMeta,
    getMode: () => activeMode,
    destroy: () => summaryObserver?.disconnect?.(),
  };
}
