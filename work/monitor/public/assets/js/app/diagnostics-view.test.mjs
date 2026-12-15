import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDoctorStatsHtml,
  computeDiagnosticsSummary,
  createDiagnosticsView,
  DIAG_MODE_STORAGE_KEY,
  parseDoctorCounts,
  parseLogSummaryChips,
} from "./diagnostics-view.js";
import { fakeDocument, fakeElement, spy } from "./test-support.mjs";

test("parseDoctorCounts: 统计 ok / warn / fail 与维护提示（不把维护提示算成警告）", () => {
  const sample = [
    "[ok] node v22.12.0",
    "[ok] proxy http://127.0.0.1:7890",
    "[up] codex 0.42.0 -> 0.43.0",
    "[!!] auth token expires soon",
    "[xx] endpoint unreachable",
  ].join("\n");
  assert.deepEqual(parseDoctorCounts(sample), { ok: 3, warn: 1, fail: 1, info: 0, total: 5 });
  assert.deepEqual(parseDoctorCounts("-"), { ok: 0, warn: 0, fail: 0, info: 0, total: 0 });
  assert.deepEqual(parseDoctorCounts(""), { ok: 0, warn: 0, fail: 0, info: 0, total: 0 });
});

test("parseLogSummaryChips: 精准提取错误与警告数，不误把「过去 1h」的 1 当成计数", () => {
  assert.deepEqual(
    parseLogSummaryChips(["timeline：过去 1h 2 错误 / 3 警告", "signal：过去 1h 4 警告"]),
    { errors: 2, warns: 7 },
  );
  assert.deepEqual(parseLogSummaryChips([]), { errors: 0, warns: 0 });
});

test("computeDiagnosticsSummary: 提炼四联态势卡数据与侧栏异常计数", () => {
  const status = {
    health: "ready",
    activeAgentId: "codex",
    agents: [{ id: "codex", name: "Codex", kind: "codex", diagnosticLabel: "Codex Doctor" }],
    summary: { transport: { state: "connected", reasonCode: "OK" } },
    endpoint: { ok: true, output: "HTTP/2 405" },
    doctor: { ok: true, output: "[ok] tunnel\n[ok] proxy\n[!!] latency elevated\n[xx] cli missing" },
  };
  const summary = computeDiagnosticsSummary(status);
  assert.equal(summary.timeline.value, "已连接");
  assert.equal(summary.timeline.tone, "ok");
  assert.equal(summary.endpoint.value, "端点可达");
  assert.equal(summary.endpoint.tone, "ok");
  assert.equal(summary.doctor.visible, true);
  assert.equal(summary.doctor.value, "1 项失败");
  assert.equal(summary.doctor.tone, "error");
  assert.equal(summary.doctor.counts.fail, 1);
  assert.equal(summary.doctor.counts.warn, 1);
  assert.equal(summary.navBadge.count, 2);
  assert.equal(summary.navBadge.tone, "crit");

  const statsHtml = buildDoctorStatsHtml(summary.doctor.counts);
  assert.match(statsHtml, /data-tone="ok".*<b>2<\/b>/);
  assert.match(statsHtml, /data-tone="warn".*<b>1<\/b>/);
  assert.match(statsHtml, /data-tone="error".*<b>1<\/b>/);
});

function setupView(savedMode = null) {
  const makeCard = (jump) => {
    const valueEl = fakeElement();
    const hintEl = fakeElement();
    const subEl = fakeElement();
    const card = fakeElement({
      tag: "button",
      dataset: { diagJump: jump },
      querySelector: (sel) => (sel === ".diag-kpi-value" ? valueEl : sel === ".diag-kpi-hint" ? hintEl : sel === ".diag-kpi-sub" ? subEl : null),
    });
    return { card, valueEl, hintEl, subEl };
  };
  const makePane = (name) => {
    const focusBtn = fakeElement({ tag: "button", dataset: { diagFocus: name } });
    const pane = fakeElement({
      tag: "article",
      dataset: { diagPane: name },
      querySelector: (sel) => (sel === "[data-diag-focus]" ? focusBtn : null),
    });
    focusBtn.parent = pane;
    return { pane, focusBtn };
  };

  const tabs = ["all", "endpoint", "doctor", "timeline", "logs"].map((m) => fakeElement({ tag: "button", dataset: { diagTab: m } }));
  const cards = {
    endpoint: makeCard("endpoint"),
    doctor: makeCard("doctor"),
    timeline: makeCard("timeline"),
    logs: makeCard("logs"),
  };
  const panes = {
    endpoint: makePane("endpoint"),
    doctor: makePane("doctor"),
    timeline: makePane("timeline"),
    logs: makePane("logs"),
  };
  const diagTabs = fakeElement({ querySelectorAll: () => tabs });
  const diagDeck = fakeElement();
  const diagWorkspace = fakeElement({ dataset: { diagMode: "all" } });
  const diagTopGrid = fakeElement({ dataset: { cols: "2" } });
  const elements = {
    diagTabs,
    diagDeck,
    diagWorkspace,
    diagTopGrid,
    diagTabsHint: fakeElement(),
    diagRefreshBtn: fakeElement({ tag: "button" }),
    diagCopyDoctorBtn: fakeElement({ tag: "button" }),
    doctorOutput: fakeElement({ textContent: "[ok] ready" }),
    doctorQuickStats: fakeElement(),
    diagNavBadge: fakeElement(),
    "tab-diagnostics": fakeElement(),
    diagTabDoctor: tabs[2],
    diagKpiEndpoint: cards.endpoint.card,
    diagKpiDoctor: cards.doctor.card,
    diagKpiTimeline: cards.timeline.card,
    diagKpiLogs: cards.logs.card,
    diagPaneEndpoint: panes.endpoint.pane,
    diagPaneDoctor: panes.doctor.pane,
    diagPaneTimeline: panes.timeline.pane,
    diagPaneLogs: panes.logs.pane,
  };
  const doc = fakeDocument(elements, {
    "#diagTabs [data-diag-tab]": tabs,
    "#diagDeck [data-diag-jump]": Object.values(cards).map((c) => c.card),
    "#diagWorkspace [data-diag-pane]": Object.values(panes).map((p) => p.pane),
  });

  const store = new Map(savedMode ? [[DIAG_MODE_STORAGE_KEY, savedMode]] : []);
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  let activeView = "overview";
  const onSelectMode = spy();
  const onRefreshAll = spy();
  const copyText = spy(() => true);
  const showToast = spy();
  let view;
  const viewTabs = {
    isViewVisible: (v) => v === activeView,
    switchView: (v) => {
      activeView = v;
      if (v === "diagnostics") view.enter();
    },
  };
  view = createDiagnosticsView({ doc, storage, viewTabs, onSelectMode, onRefreshAll, copyText, showToast });
  view.bind();
  return { view, elements, tabs, cards, panes, store, onSelectMode, onRefreshAll, copyText, showToast, setActiveView: (v) => { activeView = v; } };
}

test("诊断中心模式切换：默认综合多栏，点击卡片/标签可聚焦与回到综合，键盘方向键循环", async () => {
  const ctx = setupView();
  assert.equal(ctx.view.getMode(), "all");
  assert.equal(ctx.elements.diagTopGrid.dataset.cols, "2");
  assert.equal(ctx.panes.logs.pane.hidden, false);

  // 点击顶部日志卡片 → 聚焦运维日志，其他面板隐藏
  await ctx.elements.diagDeck.dispatch("click", { target: ctx.cards.logs.card });
  assert.equal(ctx.view.getMode(), "logs");
  assert.equal(ctx.store.get(DIAG_MODE_STORAGE_KEY), "logs");
  assert.equal(ctx.panes.logs.pane.hidden, false);
  assert.equal(ctx.panes.timeline.pane.hidden, true);
  assert.equal(ctx.elements.diagTopGrid.hidden, true);
  assert.equal(ctx.panes.logs.focusBtn.textContent, "返回综合");

  // 再次点击同一卡片 → 回到综合诊断
  await ctx.elements.diagDeck.dispatch("click", { target: ctx.cards.logs.card });
  assert.equal(ctx.view.getMode(), "all");
  assert.equal(ctx.panes.timeline.pane.hidden, false);
  assert.equal(ctx.elements.diagTopGrid.dataset.cols, "2");

  // 键盘 ArrowRight 从「综合诊断」切到「端点探测」
  const ev = await ctx.elements.diagTabs.dispatch("keydown", { key: "ArrowRight", target: ctx.tabs[0] });
  assert.equal(ev.defaultPrevented, true);
  assert.equal(ctx.view.getMode(), "endpoint");
  assert.equal(ctx.tabs[1].focused, true);
});

test("Doctor 关闭时自动隐藏 Doctor 卡片、标签与面板；若正停在 Doctor 聚焦则回落综合", () => {
  const ctx = setupView("doctor");
  assert.equal(ctx.view.getMode(), "doctor");
  ctx.view.onStatus({
    health: "ready",
    activeAgentId: "claude-codewing",
    agents: [{ id: "claude-codewing", name: "Claude CodeWing", kind: "reclaude" }],
    summary: { transport: { state: "connected" } },
    claudeEndpoint: { ok: true, output: "HTTP 401" },
  });
  assert.equal(ctx.view.getMode(), "all");
  assert.equal(ctx.cards.doctor.card.hidden, true);
  assert.equal(ctx.tabs[2].hidden, true);
  assert.equal(ctx.panes.doctor.pane.hidden, true);
  assert.equal(ctx.elements.diagTopGrid.dataset.cols, "1", "单剩端点探测时顶排铺满全宽");
});

test("openModule: 从外部视图直达日志且支持 skipLogsRefresh（不与按操作过滤竞态）", () => {
  const ctx = setupView();
  ctx.view.openModule("logs", { persist: false, skipLogsRefresh: true });
  assert.equal(ctx.view.getMode(), "logs");
  assert.equal(ctx.view.isPaneVisible("logs"), true);
  assert.equal(ctx.view.isPaneVisible("endpoint"), false);
  assert.deepEqual(ctx.onSelectMode.calls, [["logs", { skipLogsRefresh: true }]]);
  assert.equal(ctx.store.has(DIAG_MODE_STORAGE_KEY), false, "临时直达不改写用户的持久化偏好");
});
