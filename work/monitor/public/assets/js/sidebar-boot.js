// sidebar-boot.js —— 首帧之前的侧栏形态（经典脚本，<head> 里同步执行；CSP 只允许同源脚本，所以是独立文件）。
// app.js 是模块脚本，要等文档解析完才执行：在那之前浏览器已经按默认的「展开 232px」画出第一帧，
// 随后 sidebar.js 再打上细栏类，侧栏就会当着用户的面收起、内容横跳一下（窗口 <1180 时每次启动都会）。
// 这里在第一次样式计算之前就按窗口宽度与记住的选择打好类，之后 sidebar.js 再打同样的类不会触发过渡。
// 键名与断点必须与 app/sidebar.js 的 SIDEBAR_STORAGE_KEY / WIDE_QUERY 一致（sidebar.test.mjs 校验）。
(() => {
  const root = document.documentElement;
  try {
    const wide = window.matchMedia("(min-width: 1180px)").matches;
    const saved = window.localStorage.getItem("consoleSidebar");
    root.classList.toggle("sidebar-narrow", !wide);
    root.classList.toggle("sidebar-rail", !wide || saved === "rail");
  } catch {}
  // macOS 桌面壳（红绿灯让位、拖拽区）同理提前打上，app.js 里同一行保留作兜底。
  if (window.electronAPI?.platform === "darwin") root.dataset.shell = "mac-desktop";

  // 星空 / 纸面版启动才需要的天体舞台模块（~114KB）：默认简洁版不下载；保留这两个偏好时
  // 在首帧前 preload，让 app.js 里的动态 import 直接命中，不把下载推迟到模块执行之后。
  try {
    const skin = window.localStorage.getItem("console-skin");
    if (skin === "starry" || skin === "paper") {
      const link = document.createElement("link");
      link.rel = "modulepreload";
      link.href = "/assets/js/render/galaxy-stage.js";
      document.head.append(link);
    }
  } catch {}

  // 首帧就是上次停留的视图、各面板先占好骨架高度（perf：启动不再跳来跳去）。
  // 此前首帧总是概览、面板按空内容的高度画出来，等 app.js（模块脚本，文档解析完才执行）切到上次的视图、
  // 挂上骨架高度时，整页内容当着用户的面换一遍、往下挤（实测启动布局偏移 CLS 0.23–0.5）。
  // data-boot-view 由 view-tabs.js 接手时撤掉；占位样式由 skeleton.js 挂上骨架后撤掉。
  // 键名、视图名、骨架宿主与默认高度必须与 app/view-tabs.js、app/skeleton.js 一致（sidebar.test.mjs 校验）。
  try {
    const view = window.localStorage.getItem("consoleView");
    // 管理页只在本次连接的身份确认后由 view-tabs 恢复。
    if (view === "servers" || view === "events" || view === "usage" || view === "diagnostics") root.dataset.bootView = view;
    let saved = {};
    try {
      saved = JSON.parse(window.localStorage.getItem("consoleSkeletonHeights") || "{}") || {};
    } catch {}
    const panels = [
      ["chain", "#chainPanel", 485],
      ["brief", "#briefPanel", 485],
      ["overviewEvents", "#overviewEventsPanel", 52],
      ["serverBriefs", "#serverBriefsPanel", 170],
      ["resources", "#resourcesPanel", 220],
      ["daemons", "#daemonsPanel", 180],
      ["cluster", "#clusterPanel", 720],
      ["incidents", "#incidentsPanel", 360],
      ["usageMetrics", ".us-metrics", 112],
      ["usageTrend", ".us-trend", 240],
      ["usageCalendar", ".us-calendar", 240],
      ["usageSessions", "#usageSessionsPanel", 420],
    ];
    const style = document.createElement("style");
    style.id = "bootSkeletonHeights";
    style.textContent = panels.map(([id, sel, px]) => `${sel}{min-height:${Number(saved[id]) > 40 ? Math.round(saved[id]) : px}px}`).join("");
    document.head.append(style);
  } catch {}
})();
