// app/server-subtabs.js —— 服务器视图二级子标签工作区 + 顶部紧凑态势卡（GPU / Slurm 摘要）+ 节点密度切换。
//
// 目的：消除服务器视图（#view-servers）单列瀑布流造成的 3–4 屏长滚动。
// 顶部保留紧凑资源态势带（CPU / 内存 / 磁盘 + 可选 GPU / Slurm 跳转卡），下方以四个互斥子工作区按任务切换：
//   cluster  集群与作业（#clusterPanel，节点支持紧凑矩阵 / 展开详情切换）
//   gpu      GPU 算力（#resGpuSection）
//   services 进程与安全（#daemonsPanel + #resEgressSection 双栏并排，下方全宽 #secGuardPanel 同屏呈现）
//   storage  存储与目录（#resDirUsage + #resDiskGrowth）
//
// 模块在 import 时不碰 DOM（Node 可测）；所有动态 HTML 一律经 escapeHtml。
import { morphInnerHtml, setText } from "../dom-utils.js";
import { buildGpuGroups } from "../render/resources-model.js";
import { buildSecGuardHtml, buildSecGuardKpiHtml, buildSecGuardModel, secGuardBadge } from "../render/sec-guard-view.js";
import { escapeHtml } from "../store.js";
import { clampPct } from "../thresholds.js";

export const SERVER_SUBTABS = Object.freeze(["cluster", "gpu", "services", "storage"]);
export const SERVER_SUBTAB_STORAGE_KEY = "consoleServerSubtab";
export const CLUSTER_NODE_DENSITY_KEY = "clusterNodeDensity";

function normalizeSubtab(tab) {
  return tab === "security" ? "services" : tab;
}

export function resolveAvailableSubtabs({
  clusterVisible = false,
  gpuVisible = false,
  daemonsVisible = false,
  egressVisible = false,
  storageVisible = false,
  securityVisible = false,
} = {}) {
  const out = [];
  if (clusterVisible) out.push("cluster");
  if (gpuVisible) out.push("gpu");
  if (daemonsVisible || egressVisible || securityVisible) out.push("services");
  if (storageVisible) out.push("storage");
  return out;
}

export function pickActiveSubtab({ preferred = null, available = [] } = {}) {
  if (preferred && available.includes(preferred)) return preferred;
  return available[0] || "cluster";
}

function formatGiB(mb) {
  if (!Number.isFinite(mb) || mb < 0) return "";
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)}G` : `${Math.round(mb)}M`;
}

// 从当前 status 提炼服务器页顶部「GPU 算力」「Slurm 队列」两张紧凑态势卡与各子标签计数徽标的数据模型（纯函数）。
export function computeServerSummary(status) {
  const serverId = status?.activeServerId || null;
  const server = status?.activeServer || null;
  const layer = serverId ? status?.layers?.resources?.[serverId] : null;
  const serverLabel = server?.name || server?.host || "";

  // 1. GPU 态势（当前服务器 + 直连 GPU 节点）
  const gpuModel = buildGpuGroups(layer?.gpu, layer?.slurm, serverLabel);
  const gpuCards = gpuModel.cards || [];
  let gpu = null;
  if (gpuCards.length > 0 && gpuModel.summary) {
    const s = gpuModel.summary;
    const busy = Math.max(0, s.count - (s.idle || 0));
    const slots = gpuCards.slice(0, 16).map((c) => ({
      pct: c.util != null ? clampPct(c.util) : (c.memPct != null ? clampPct(c.memPct) : 0),
      idle: c.ownerText === "空闲" && (c.util == null || c.util <= 5),
      title: `GPU #${c.index} · ${c.util != null ? `${c.util}%` : "—"}`,
    }));
    const memUsedMb = gpuCards.reduce((sum, c) => sum + (Number.isFinite(c.memUsedMb) ? c.memUsedMb : 0), 0);
    const memTotalMb = gpuCards.reduce((sum, c) => sum + (Number.isFinite(c.memTotalMb) ? c.memTotalMb : 0), 0);
    const memPct = memTotalMb > 0 ? Math.round((memUsedMb / memTotalMb) * 100) : null;
    const subParts = [];
    if (s.idle > 0) subParts.push(`空闲 ${s.idle} 卡`);
    else subParts.push("全满");
    if (memTotalMb > 0) subParts.push(`显存 ${formatGiB(memUsedMb)}/${formatGiB(memTotalMb)}`);
    if (s.maxTemp != null) subParts.push(`${s.maxTemp}°C`);
    const level = memPct != null && memPct >= 92 ? "warn" : "ok";
    gpu = {
      count: s.count,
      busy,
      idle: s.idle || 0,
      avgUtil: s.avgUtil,
      nodes: s.nodes || 1,
      hint: s.nodes > 1 ? `${s.nodes} 节点` : (s.model ? s.model.replace(/-(?:PCIE|PCIe|SXM\d*)(?=-|$)/g, "").slice(0, 16) : `${s.count} 卡`),
      sub: subParts.join(" · "),
      gauge: s.count > 0 ? Math.round((busy / s.count) * 100) : 0,
      level,
      slots,
      badge: s.idle > 0 ? `${s.count} 卡 · ${s.idle} 闲` : `${s.count} 卡`,
    };
  }

  // 2. Slurm 集群态势
  const slurm = layer?.slurm || null;
  let cluster = null;
  if (slurm && slurm.state !== "absent" && (Array.isArray(slurm.nodes) || Array.isArray(slurm.jobs))) {
    const nodes = Array.isArray(slurm.nodes) ? slurm.nodes : [];
    const jobs = Array.isArray(slurm.jobs) ? slurm.jobs : [];
    const running = jobs.filter((j) => String(j.state || "").toUpperCase().startsWith("R")).length;
    const pending = jobs.filter((j) => String(j.state || "").toUpperCase().startsWith("PD") || String(j.state || "").toUpperCase() === "PENDING").length;
    const viewer = slurm.viewer || server?.sshUser || "";
    const mine = viewer ? jobs.filter((j) => j.user === viewer).length : 0;
    let cpusAlloc = 0;
    let cpusTotal = 0;
    let upNodes = 0;
    let downNodes = 0;
    for (const n of nodes) {
      const total = Number(n.cpus?.total ?? n.cpusTotal) || 0;
      const alloc = Number(n.cpus?.alloc ?? n.cpusAlloc) || 0;
      cpusTotal += total;
      cpusAlloc += alloc;
      const st = String(n.state || "").toLowerCase();
      if (st.includes("down") || st.includes("drain") || st.includes("fail")) downNodes += 1;
      else upNodes += 1;
    }
    const cpuPct = cpusTotal > 0 ? Math.round((cpusAlloc / cpusTotal) * 100) : 0;
    const subParts = [`节点 ${upNodes}/${nodes.length}`];
    if (downNodes > 0) subParts.push(`${downNodes} 异常`);
    if (cpusTotal > 0) subParts.push(`核分配 ${cpuPct}%`);
    cluster = {
      running,
      pending,
      mine,
      nodesTotal: nodes.length,
      downNodes,
      cpuPct,
      hint: mine > 0 ? `我有 ${mine} 个` : (nodes.length ? `${nodes.length} 台节点` : "Slurm"),
      sub: subParts.join(" · "),
      level: downNodes > 0 ? "warn" : "ok",
      badge: pending > 0 ? `${running} 跑 · ${pending} 排` : `${running} 运行`,
    };
  }

  // 3. 出网连接数
  const egressConns = Number(layer?.tunnelEgress?.totalConns) || 0;

  // 4. 磁盘使用率（存储子标签徽标）
  const diskPct = Number.isFinite(layer?.usage?.disk?.usedPct) ? Math.round(layer.usage.disk.usedPct) : null;

  // 5. 集群安全守卫（lib/sec-guard/，旧采集脚本 / 还没采到为 null）
  const secGuard = layer?.secGuard ?? null;

  return {
    gpu,
    cluster,
    egressConns,
    diskPct,
    secGuard,
  };
}

export function buildGpuKpiCardHtml(gpu) {
  if (!gpu) return "";
  const slotsHtml = gpu.slots.map((s) => (
    `<span class="sv-mini-slot${s.idle ? " is-idle" : ""}" title="${escapeHtml(s.title)}">` +
    `<i style="transform:scaleY(${(Math.max(0, Math.min(100, s.pct)) / 100).toFixed(3)})"></i></span>`
  )).join("");
  const scale = (clampPct(gpu.gauge) / 100).toFixed(3);
  return (
    `<div class="sv-kpi-top"><span class="sv-kpi-label">GPU 算力</span><span class="sv-kpi-hint">${escapeHtml(gpu.hint)}</span></div>` +
    `<div class="sv-kpi-mid"><div class="sv-kpi-figure"><span class="sv-kpi-value">${escapeHtml(String(gpu.busy))}</span><span class="sv-kpi-unit">/ ${escapeHtml(String(gpu.count))} 卡</span></div>` +
    `<span class="sv-mini-slots" aria-hidden="true">${slotsHtml}</span></div>` +
    `<div class="sv-kpi-sub">${escapeHtml(gpu.sub)}</div>` +
    `<div class="sv-kpi-meter" aria-hidden="true"><span class="sv-kpi-meter-fill" style="transform:scaleX(${scale})"></span></div>`
  );
}

export function buildClusterKpiCardHtml(cluster) {
  if (!cluster) return "";
  const scale = (clampPct(cluster.cpuPct) / 100).toFixed(3);
  const unit = cluster.pending > 0 ? `运行 · ${cluster.pending} 排队` : "运行中";
  return (
    `<div class="sv-kpi-top"><span class="sv-kpi-label">Slurm 队列</span><span class="sv-kpi-hint${cluster.mine > 0 ? " is-accent" : ""}">${escapeHtml(cluster.hint)}</span></div>` +
    `<div class="sv-kpi-mid"><div class="sv-kpi-figure"><span class="sv-kpi-value">${escapeHtml(String(cluster.running))}</span><span class="sv-kpi-unit">${escapeHtml(unit)}</span></div></div>` +
    `<div class="sv-kpi-sub">${escapeHtml(cluster.sub)}</div>` +
    `<div class="sv-kpi-meter" aria-hidden="true"><span class="sv-kpi-meter-fill" style="transform:scaleX(${scale})"></span></div>`
  );
}

export function createServerSubtabs({
  doc,
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  isPanelHidden = () => false,
  onSelect = () => {},
  observe = (targets, fn) => {
    if (typeof MutationObserver === "undefined") return () => {};
    const mo = new MutationObserver(fn);
    for (const target of targets) {
      if (target) mo.observe(target, { attributes: true, attributeFilter: ["hidden"] });
    }
    return () => mo.disconnect();
  },
} = {}) {
  const $ = (id) => doc?.getElementById?.(id) || null;
  let preferred = normalizeSubtab(readSaved(SERVER_SUBTAB_STORAGE_KEY));
  if (!SERVER_SUBTABS.includes(preferred)) preferred = "cluster";
  let active = preferred;
  let nodeDensity = readSaved(CLUSTER_NODE_DENSITY_KEY) === "cards" ? "cards" : "compact";
  let bound = false;
  let stopObserve = null;
  let lastEgressConns = 0;
  let lastSecGuardBadge = "";
  let lastSecGuardLevel = "";
  let lastServicesState = { daemonsVisible: false, egressVisible: false, securityVisible: false };

  function readSaved(key) {
    try {
      return storage?.getItem?.(key) ?? null;
    } catch {
      return null;
    }
  }

  function writeSaved(key, value) {
    try {
      storage?.setItem?.(key, value);
    } catch {}
  }

  function applyNodeDensity() {
    const nodes = $("clusterNodes");
    if (nodes) nodes.dataset.density = nodeDensity;
    const toggle = $("clusterNodeDensity");
    if (toggle) {
      for (const btn of toggle.querySelectorAll?.("[data-node-density]") || []) {
        btn.setAttribute("aria-pressed", String(btn.dataset.nodeDensity === nodeDensity));
      }
    }
  }

  function computeAvailable() {
    const resourcesHidden = Boolean(isPanelHidden("servers.resources"));
    const clusterPanel = $("clusterPanel");
    const gpuSection = $("resGpuSection");
    const daemonsPanel = $("daemonsPanel");
    const egressSection = $("resEgressSection");
    const dirUsage = $("resDirUsage");

    const clusterVisible = Boolean(clusterPanel && !clusterPanel.hidden && !isPanelHidden("servers.cluster"));
    const gpuVisible = Boolean(gpuSection && !gpuSection.hidden && !resourcesHidden);
    const daemonsVisible = Boolean(daemonsPanel && !daemonsPanel.hidden && !isPanelHidden("servers.daemons"));
    const egressVisible = Boolean(egressSection && !egressSection.hidden && !resourcesHidden);
    const storageVisible = Boolean(dirUsage && !dirUsage.hidden && !resourcesHidden);
    const secGuardPanel = $("secGuardPanel");
    const securityVisible = Boolean(secGuardPanel && !secGuardPanel.hidden);

    // 同步独立面板容器显隐（#serverEgressPanel 包裹 #resEgressSection）
    const egressPanel = $("serverEgressPanel");
    if (egressPanel && egressPanel.hidden !== !egressVisible) egressPanel.hidden = !egressVisible;
    const servicesPane = $("svPane-services");
    const nextCols = daemonsVisible && egressVisible ? "2" : "1";
    if (servicesPane && servicesPane.dataset.cols !== nextCols) {
      servicesPane.dataset.cols = nextCols;
    }
    lastServicesState = { daemonsVisible, egressVisible, securityVisible };

    return resolveAvailableSubtabs({
      clusterVisible,
      gpuVisible,
      daemonsVisible,
      egressVisible,
      storageVisible,
      securityVisible,
    });
  }

  function updateServicesBadge() {
    const label = $("svTabLabel-services");
    if (label) {
      const hasNetProc = lastServicesState.daemonsVisible || lastServicesState.egressVisible;
      const nextLabel = lastServicesState.securityVisible
        ? (hasNetProc ? "进程与安全" : "安全守卫")
        : "守护进程与出网";
      setText(label, nextLabel);
    }
    const badge = $("svTabCount-services");
    if (!badge) return;
    const daemonsBody = $("daemonsBody");
    const runningDaemons = daemonsBody?.querySelectorAll?.('.dm-card[data-state="running"]')?.length || 0;
    const stoppedDaemons = daemonsBody?.querySelectorAll?.('.dm-card[data-state="stopped"]')?.length || 0;
    const parts = [];
    if (runningDaemons > 0) parts.push(`${runningDaemons} 运行`);
    else if (stoppedDaemons > 0) parts.push(`${stoppedDaemons} 未启`);
    if (lastEgressConns > 0) parts.push(`${lastEgressConns} 连接`);
    if (lastServicesState.securityVisible && lastSecGuardBadge) parts.push(lastSecGuardBadge);
    const text = parts.join(" · ");
    const hideBadge = !text;
    if (badge.hidden !== hideBadge) badge.hidden = hideBadge;
    if (text) setText(badge, text);
    const lvl = lastServicesState.securityVisible && (lastSecGuardLevel === "warn" || lastSecGuardLevel === "error") ? lastSecGuardLevel : "";
    if ((badge.dataset.level || "") !== lvl) badge.dataset.level = lvl;
  }

  function sync() {
    const available = computeAvailable();
    const next = pickActiveSubtab({ preferred, available });
    const changed = next !== active;
    active = next;

    const view = $("view-servers");
    if (view && view.dataset.svTab !== active) view.dataset.svTab = active;

    const bar = $("serverSubtabsBar");
    const hideBar = available.length < 2;
    if (bar && bar.hidden !== hideBar) bar.hidden = hideBar;

    for (const key of SERVER_SUBTABS) {
      const enabled = available.includes(key);
      const isSelected = enabled && key === active;
      const tab = $(`svTab-${key}`);
      if (tab) {
        if (tab.hidden !== !enabled) tab.hidden = !enabled;
        const selStr = String(isSelected);
        if (tab.getAttribute?.("aria-selected") !== selStr) tab.setAttribute("aria-selected", selStr);
        const nextTabIdx = isSelected ? 0 : -1;
        if (tab.tabIndex !== nextTabIdx) tab.tabIndex = nextTabIdx;
      }
      const pane = $(`svPane-${key}`);
      if (pane && pane.hidden !== !isSelected) pane.hidden = !isSelected;
    }

    for (const kpi of doc?.querySelectorAll?.("[data-sv-jump]") || []) {
      const focus = kpi.dataset.svJump === active;
      if (kpi.classList?.contains?.("is-focus") !== focus) kpi.classList?.toggle?.("is-focus", focus);
    }

    updateServicesBadge();
    if (changed && available.includes(active)) onSelect(active);
    return { active, available };
  }

  function select(tab, { persist = true } = {}) {
    const target = normalizeSubtab(tab);
    if (!SERVER_SUBTABS.includes(target)) return active;
    preferred = target;
    if (persist) writeSaved(SERVER_SUBTAB_STORAGE_KEY, target);
    const res = sync();
    if (res.active === target) onSelect(target);
    return res.active;
  }

  function onStatus(status) {
    const summary = computeServerSummary(status);
    lastEgressConns = summary.egressConns;

    const gpuKpi = $("svKpiGpu");
    if (gpuKpi) {
      const showGpu = Boolean(summary.gpu) && !isPanelHidden("servers.resources");
      if (gpuKpi.hidden !== !showGpu) gpuKpi.hidden = !showGpu;
      if (showGpu) {
        if (gpuKpi.dataset.level !== summary.gpu.level) gpuKpi.dataset.level = summary.gpu.level;
        morphInnerHtml(gpuKpi, buildGpuKpiCardHtml(summary.gpu));
      }
    }
    const gpuBadge = $("svTabCount-gpu");
    if (gpuBadge) {
      const text = summary.gpu?.badge || "";
      if (gpuBadge.hidden !== !text) gpuBadge.hidden = !text;
      if (text) setText(gpuBadge, text);
    }

    const clusterKpi = $("svKpiCluster");
    if (clusterKpi) {
      const showCluster = Boolean(summary.cluster) && !isPanelHidden("servers.cluster");
      if (clusterKpi.hidden !== !showCluster) clusterKpi.hidden = !showCluster;
      if (showCluster) {
        if (clusterKpi.dataset.level !== summary.cluster.level) clusterKpi.dataset.level = summary.cluster.level;
        morphInnerHtml(clusterKpi, buildClusterKpiCardHtml(summary.cluster));
      }
    }
    const clusterBadge = $("svTabCount-cluster");
    if (clusterBadge) {
      const text = summary.cluster?.badge || "";
      if (clusterBadge.hidden !== !text) clusterBadge.hidden = !text;
      if (text) setText(clusterBadge, text);
    }

    // 集群安全守卫：顶部态势卡 + 子视图面板 + 子标签徽标（layers.resources[id].secGuard，没装守卫时三处都不出现）。
    const sgModel = buildSecGuardModel(summary.secGuard);
    const sgKpi = $("svKpiSecurity");
    if (sgKpi) {
      if (sgKpi.hidden !== !sgModel.visible) sgKpi.hidden = !sgModel.visible;
      if (sgModel.visible) {
        const kpiLevel = sgModel.level === "ok" ? "ok" : "warn";
        if (sgKpi.dataset.level !== kpiLevel) sgKpi.dataset.level = kpiLevel;
        if (sgKpi.dataset.sgLevel !== sgModel.level) sgKpi.dataset.sgLevel = sgModel.level;
        morphInnerHtml(sgKpi, buildSecGuardKpiHtml(sgModel));
      }
    }
    const sgPanel = $("secGuardPanel");
    if (sgPanel) {
      if (sgPanel.hidden !== !sgModel.visible) sgPanel.hidden = !sgModel.visible;
      const body = $("secGuardBody");
      if (body && sgModel.visible) morphInnerHtml(body, buildSecGuardHtml(sgModel));
    }
    lastSecGuardBadge = secGuardBadge(sgModel);
    lastSecGuardLevel = sgModel.visible ? sgModel.level : "";

    const storageBadge = $("svTabCount-storage");
    if (storageBadge) {
      const text = summary.diskPct != null ? `${summary.diskPct}%` : "";
      if (storageBadge.hidden !== !text) storageBadge.hidden = !text;
      if (text) setText(storageBadge, text);
    }

    return sync();
  }

  function bind() {
    if (bound) return;
    bound = true;
    applyNodeDensity();

    const tabsRoot = $("serverSubtabs");
    if (tabsRoot) {
      tabsRoot.addEventListener("click", (event) => {
        const btn = event.target?.closest?.("[data-sv-tab]");
        if (!btn || btn.hidden) return;
        select(btn.dataset.svTab);
      });
      tabsRoot.addEventListener("keydown", (event) => {
        const currentBtn = event.target?.closest?.("[data-sv-tab]");
        if (!currentBtn) return;
        const visibleTabs = [...(tabsRoot.querySelectorAll?.("[data-sv-tab]") || [])].filter((b) => !b.hidden);
        const idx = visibleTabs.indexOf(currentBtn);
        if (idx < 0 || visibleTabs.length < 2) return;
        let next = null;
        if (event.key === "ArrowRight") next = visibleTabs[(idx + 1) % visibleTabs.length];
        else if (event.key === "ArrowLeft") next = visibleTabs[(idx - 1 + visibleTabs.length) % visibleTabs.length];
        else if (event.key === "Home") next = visibleTabs[0];
        else if (event.key === "End") next = visibleTabs[visibleTabs.length - 1];
        if (!next) return;
        event.preventDefault();
        next.focus();
        select(next.dataset.svTab);
      });
    }

    for (const kpi of doc?.querySelectorAll?.("[data-sv-jump]") || []) {
      kpi.addEventListener("click", () => {
        const target = kpi.dataset.svJump;
        if (target) select(target);
      });
    }

    const densityToggle = $("clusterNodeDensity");
    if (densityToggle) {
      densityToggle.addEventListener("click", (event) => {
        const btn = event.target?.closest?.("[data-node-density]");
        if (!btn) return;
        const next = btn.dataset.nodeDensity === "cards" ? "cards" : "compact";
        if (next === nodeDensity) return;
        nodeDensity = next;
        writeSaved(CLUSTER_NODE_DENSITY_KEY, nodeDensity);
        applyNodeDensity();
      });
    }

    // 监听各底层模块的 hidden 变更：无论来自轮询、控制器还是冒烟测试直接渲染，都能即时对齐子标签与工作区显隐。
    stopObserve = observe(
      [$("clusterPanel"), $("resGpuSection"), $("daemonsPanel"), $("resEgressSection"), $("resDirUsage"), $("secGuardPanel")],
      () => sync(),
    );
    sync();
  }

  function destroy() {
    stopObserve?.();
    stopObserve = null;
  }

  return {
    bind,
    destroy,
    sync,
    select,
    onStatus,
    getActive: () => active,
    getNodeDensity: () => nodeDensity,
  };
}
