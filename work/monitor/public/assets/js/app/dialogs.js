// app/dialogs.js —— 诊断/配置浮层的统一开关，以及旧诊断弹窗 ID 到「诊断中心」主视图的兼容路由。
//
// openDialog 只负责"打开"；打开时要拉什么数据由各控制器经 onDialogOpen(id, fn) 自行登记
// （按登记顺序执行），这里不再知道每个浮层的业务。侧栏与内容区里的入口、浮层内入口（[data-dialog]）、
// 浮层的关闭（[data-close] / 点遮罩）在 initDialogChrome 里统一委托。
// routes：将已合并进「诊断中心」主视图的旧弹窗 ID（dlgTimeline / dlgLogs / dlgEndpoint / dlgDoctor）
// 映射到视图切换逻辑；页面中若仍存在对应 <dialog> 元素（如单测或其它浮层），优先按原生弹窗处理。
export function createDialogs({ doc, logsPanel, routes = {} }) {
  const getEl = (id) => doc.getElementById(id);
  const openHooks = new Map();

  function onDialogOpen(dialogId, fn) {
    if (!openHooks.has(dialogId)) openHooks.set(dialogId, []);
    openHooks.get(dialogId).push(fn);
  }

  function openDialog(dialogId) {
    const dlg = getEl(dialogId);
    if (dlg && typeof dlg.showModal === "function") {
      dlg.showModal();
      for (const fn of openHooks.get(dialogId) || []) fn();
      return;
    }
    const route = routes[dialogId];
    if (typeof route === "function") {
      route();
      for (const fn of openHooks.get(dialogId) || []) fn();
    }
  }

  // 某个面板所在的宿主（浮层或主视图子面板）是否打开/可见（渲染层据此决定是否做重输出渲染）。
  const isPanelOpen = (id) => {
    const el = getEl(id);
    if (!el) return false;
    const dlg = el.closest?.("dialog");
    if (dlg) return Boolean(dlg.open);
    const view = el.closest?.(".view");
    if (view) {
      if (view.hidden || (view.classList && !view.classList.contains("active"))) return false;
      const pane = el.closest?.("[data-diag-pane]");
      return !pane?.hidden;
    }
    return !el.hidden;
  };

  // "查看本次操作日志"（runbook 失败态 / 事件的处置记录）：按 operationId 过滤 + 打开日志面板。
  // 直接 showModal / 走 forOperation 路由，不走 openDialog：避免无过滤的 logsPanel.refresh 与这里的过滤刷新竞态覆盖。
  function openLogsForOperation(operationId) {
    logsPanel.openOperation(operationId);
    const dlg = getEl("dlgLogs");
    if (dlg) {
      if (!dlg.open) dlg.showModal();
      return;
    }
    if (typeof routes.dlgLogs === "function") routes.dlgLogs({ forOperation: true });
  }

  function initDialogChrome() {
    // 侧栏的浮层入口 + 内容区里渲染出来的入口（如空状态里的「添加服务器」）：同一个委托。
    for (const root of [doc.querySelector(".sidebar-nav"), doc.querySelector("main.console")]) {
      root?.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-dialog]");
        if (btn) openDialog(btn.dataset.dialog);
      });
    }
    for (const dlg of doc.querySelectorAll("dialog.hud-dialog")) {
      dlg.addEventListener("click", (e) => {
        // 浮层里的入口（如「配置」里的离线安装 Agent）：先关掉所在浮层再打开目标，两个模态不叠在一起。
        const opener = e.target.closest("[data-dialog]");
        if (opener) {
          dlg.close();
          openDialog(opener.dataset.dialog);
          return;
        }
        if (!e.target.closest("[data-close]") && e.target !== dlg) return;
        dlg.close();
      });
    }
  }

  return { openDialog, onDialogOpen, isPanelOpen, openLogsForOperation, initDialogChrome };
}
