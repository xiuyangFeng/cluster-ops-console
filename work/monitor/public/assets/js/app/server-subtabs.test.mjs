import assert from "node:assert/strict";
import test from "node:test";
import {
  buildClusterKpiCardHtml,
  buildGpuKpiCardHtml,
  CLUSTER_NODE_DENSITY_KEY,
  computeServerSummary,
  createServerSubtabs,
  pickActiveSubtab,
  resolveAvailableSubtabs,
  SERVER_SUBTAB_STORAGE_KEY,
} from "./server-subtabs.js";

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    dump: () => Object.fromEntries(map),
  };
}

function fakeEl({ id = "", hidden = false, dataset = {} } = {}) {
  const attrs = new Map();
  const classes = new Set();
  const listeners = new Map();
  const el = {
    id,
    hidden,
    dataset: { ...dataset },
    textContent: "",
    innerHTML: "",
    tabIndex: 0,
    childNodes: [],
    ownerDocument: { createElement: () => ({ innerHTML: "", content: { childNodes: [] } }) },
    classList: {
      toggle: (cls, force) => {
        if (force) classes.add(cls);
        else classes.delete(cls);
      },
      contains: (cls) => classes.has(cls),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch: (type, event = {}) => {
      for (const fn of listeners.get(type) || []) fn(event);
    },
    focus: () => {
      el.focused = true;
    },
    closest: () => el,
    querySelectorAll: () => [],
  };
  return el;
}

function createFakeServerDoc({
  clusterHidden = false,
  gpuHidden = false,
  daemonsHidden = false,
  egressHidden = false,
  storageHidden = false,
  securityHidden = true,
} = {}) {
  const els = {
    "view-servers": fakeEl({ id: "view-servers" }),
    serverSubtabsBar: fakeEl({ id: "serverSubtabsBar", hidden: true }),
    serverSubtabs: fakeEl({ id: "serverSubtabs" }),
    "svTab-cluster": fakeEl({ id: "svTab-cluster", hidden: true, dataset: { svTab: "cluster" } }),
    "svTab-gpu": fakeEl({ id: "svTab-gpu", hidden: true, dataset: { svTab: "gpu" } }),
    "svTab-services": fakeEl({ id: "svTab-services", hidden: true, dataset: { svTab: "services" } }),
    "svTab-storage": fakeEl({ id: "svTab-storage", hidden: true, dataset: { svTab: "storage" } }),
    "svTabLabel-services": fakeEl({ id: "svTabLabel-services" }),
    "svTabCount-cluster": fakeEl({ id: "svTabCount-cluster", hidden: true }),
    "svTabCount-gpu": fakeEl({ id: "svTabCount-gpu", hidden: true }),
    "svTabCount-services": fakeEl({ id: "svTabCount-services", hidden: true }),
    "svTabCount-storage": fakeEl({ id: "svTabCount-storage", hidden: true }),
    "svPane-cluster": fakeEl({ id: "svPane-cluster", hidden: true }),
    "svPane-gpu": fakeEl({ id: "svPane-gpu", hidden: true }),
    "svPane-services": fakeEl({ id: "svPane-services", hidden: true }),
    "svPane-storage": fakeEl({ id: "svPane-storage", hidden: true }),
    svKpiGpu: fakeEl({ id: "svKpiGpu", hidden: true, dataset: { svJump: "gpu" } }),
    svKpiCluster: fakeEl({ id: "svKpiCluster", hidden: true, dataset: { svJump: "cluster" } }),
    svKpiSecurity: fakeEl({ id: "svKpiSecurity", hidden: true, dataset: { svJump: "services" } }),
    clusterPanel: fakeEl({ id: "clusterPanel", hidden: clusterHidden }),
    resGpuSection: fakeEl({ id: "resGpuSection", hidden: gpuHidden }),
    daemonsPanel: fakeEl({ id: "daemonsPanel", hidden: daemonsHidden }),
    daemonsBody: fakeEl({ id: "daemonsBody" }),
    resEgressSection: fakeEl({ id: "resEgressSection", hidden: egressHidden }),
    serverEgressPanel: fakeEl({ id: "serverEgressPanel", hidden: egressHidden }),
    secGuardPanel: fakeEl({ id: "secGuardPanel", hidden: securityHidden }),
    secGuardBody: fakeEl({ id: "secGuardBody" }),
    resDirUsage: fakeEl({ id: "resDirUsage", hidden: storageHidden }),
    clusterNodes: fakeEl({ id: "clusterNodes" }),
    clusterNodeDensity: fakeEl({ id: "clusterNodeDensity" }),
  };
  const compactBtn = fakeEl({ dataset: { nodeDensity: "compact" } });
  const cardsBtn = fakeEl({ dataset: { nodeDensity: "cards" } });
  els.clusterNodeDensity.querySelectorAll = (sel) => (sel === "[data-node-density]" ? [compactBtn, cardsBtn] : []);
  const tabBtns = [els["svTab-cluster"], els["svTab-gpu"], els["svTab-services"], els["svTab-storage"]];
  els.serverSubtabs.querySelectorAll = (sel) => (sel === "[data-sv-tab]" ? tabBtns : []);
  const doc = {
    getElementById: (id) => els[id] || null,
    querySelectorAll: (sel) => (sel === "[data-sv-jump]" ? [els.svKpiGpu, els.svKpiCluster, els.svKpiSecurity] : []),
  };
  return { doc, els, compactBtn, cardsBtn };
}

test("resolveAvailableSubtabs 与 pickActiveSubtab：按可见模块顺序回落", () => {
  assert.deepEqual(
    resolveAvailableSubtabs({ clusterVisible: false, gpuVisible: true, daemonsVisible: false, egressVisible: true, storageVisible: false }),
    ["gpu", "services"],
  );
  assert.equal(pickActiveSubtab({ preferred: "cluster", available: ["gpu", "services"] }), "gpu");
  assert.equal(pickActiveSubtab({ preferred: "services", available: ["gpu", "services"] }), "services");
  assert.equal(pickActiveSubtab({ preferred: "storage", available: [] }), "cluster");
});

test("computeServerSummary：提炼 GPU、Slurm 队列、出网与磁盘摘要并安全渲染卡片 HTML", () => {
  const status = {
    activeServerId: "srv1",
    activeServer: { id: "srv1", name: "master", host: "10.0.0.1", sshUser: "alice" },
    layers: {
      resources: {
        srv1: {
          usage: { disk: { usedPct: 83.6 } },
          tunnelEgress: { totalConns: 9 },
          gpu: [
            { index: 0, name: "A100-SXM4-80GB", util: 90, memUsedMb: 60000, memTotalMb: 81920, tempC: 70 },
            { index: 1, name: "A100-SXM4-80GB", util: 0, memUsedMb: 400, memTotalMb: 81920, tempC: 35 },
          ],
          slurm: {
            state: "ok",
            viewer: "alice",
            nodes: [
              { name: "gpu01", state: "mix", cpus: { alloc: 32, total: 64 } },
              { name: "gpu02", state: "idle", cpus: { alloc: 0, total: 64 } },
            ],
            jobs: [
              { id: "101", user: "alice", state: "RUNNING" },
              { id: "102", user: "bob", state: "PENDING" },
            ],
          },
        },
      },
    },
  };
  const summary = computeServerSummary(status);
  assert.equal(summary.gpu.count, 2);
  assert.equal(summary.gpu.busy, 1);
  assert.equal(summary.gpu.idle, 1);
  assert.equal(summary.gpu.badge, "2 卡 · 1 闲");
  assert.equal(summary.cluster.running, 1);
  assert.equal(summary.cluster.pending, 1);
  assert.equal(summary.cluster.mine, 1);
  assert.equal(summary.cluster.badge, "1 跑 · 1 排");
  assert.equal(summary.egressConns, 9);
  assert.equal(summary.diskPct, 84);

  const gpuHtml = buildGpuKpiCardHtml(summary.gpu);
  assert.match(gpuHtml, /GPU 算力/);
  assert.match(gpuHtml, /sv-mini-slot/);
  const clusterHtml = buildClusterKpiCardHtml(summary.cluster);
  assert.match(clusterHtml, /Slurm 队列/);
  assert.match(clusterHtml, /我有 1 个/);
});

test("createServerSubtabs：无 Slurm 时自动切到 GPU 子视图，切服或显示双栏服务时同步布局", () => {
  const { doc, els } = createFakeServerDoc({
    clusterHidden: true,
    gpuHidden: false,
    daemonsHidden: false,
    egressHidden: false,
    storageHidden: true,
  });
  const storage = makeMemoryStorage({ [SERVER_SUBTAB_STORAGE_KEY]: "cluster" });
  const selected = [];
  let triggerObserve = null;
  const ctrl = createServerSubtabs({
    doc,
    storage,
    onSelect: (tab) => selected.push(tab),
    observe: (_targets, fn) => {
      triggerObserve = fn;
      return () => {};
    },
  });
  ctrl.bind();

  assert.equal(ctrl.getActive(), "gpu", "无 Slurm 时自动回落到首个可用子标签 gpu");
  assert.equal(els.serverSubtabsBar.hidden, false);
  assert.equal(els["svPane-gpu"].hidden, false);
  assert.equal(els["svPane-cluster"].hidden, true);
  assert.equal(els["svPane-services"].dataset.cols, "2", "守护进程与出网同时可见时双栏排布");

  // 切到 services 子标签并持久化
  ctrl.select("services");
  assert.equal(ctrl.getActive(), "services");
  assert.equal(els["svPane-services"].hidden, false);
  assert.equal(els["svPane-gpu"].hidden, true);
  assert.equal(storage.getItem(SERVER_SUBTAB_STORAGE_KEY), "services");
  assert.ok(selected.includes("services"));

  // 出网隐藏后，services 降为单栏；随后守护进程也隐藏，自动回落回 gpu 且单标签时隐藏标签栏
  els.resEgressSection.hidden = true;
  triggerObserve();
  assert.equal(els["svPane-services"].dataset.cols, "1");
  assert.equal(els.serverEgressPanel.hidden, true);

  els.daemonsPanel.hidden = true;
  triggerObserve();
  assert.equal(ctrl.getActive(), "gpu");
  assert.equal(els.serverSubtabsBar.hidden, true, "只剩 1 个子视图时隐藏多余的标签栏");
});

test("createServerSubtabs：节点密度默认紧凑并支持切换到展开详情且持久化", () => {
  const { doc, els, cardsBtn, compactBtn } = createFakeServerDoc();
  const storage = makeMemoryStorage();
  const ctrl = createServerSubtabs({ doc, storage, observe: () => () => {} });
  ctrl.bind();

  assert.equal(ctrl.getNodeDensity(), "compact");
  assert.equal(els.clusterNodes.dataset.density, "compact");
  assert.equal(compactBtn.getAttribute("aria-pressed"), "true");

  els.clusterNodeDensity.dispatch("click", { target: cardsBtn });
  assert.equal(ctrl.getNodeDensity(), "cards");
  assert.equal(els.clusterNodes.dataset.density, "cards");
  assert.equal(cardsBtn.getAttribute("aria-pressed"), "true");
  assert.equal(storage.getItem(CLUSTER_NODE_DENSITY_KEY), "cards");
});

test("createServerSubtabs：安全守卫与网络进程合并在 services 子视图，旧 security 偏好自动兼容", () => {
  const { doc, els } = createFakeServerDoc({
    clusterHidden: false,
    gpuHidden: true,
    daemonsHidden: false,
    egressHidden: false,
    storageHidden: true,
    securityHidden: false,
  });
  const storage = makeMemoryStorage({ [SERVER_SUBTAB_STORAGE_KEY]: "security" });
  const ctrl = createServerSubtabs({ doc, storage, observe: () => () => {} });
  ctrl.bind();

  assert.equal(ctrl.getActive(), "services", "旧版保存的 security 自动归并到 services");
  assert.equal(els["svPane-services"].hidden, false);
  assert.equal(els["svTabLabel-services"].textContent, "进程与安全");
  assert.equal(els.svKpiSecurity.classList.contains("is-focus"), true);

  ctrl.onStatus({
    activeServerId: "srv1",
    layers: {
      resources: {
        srv1: {
          tunnelEgress: { totalConns: 4 },
          secGuard: {
            state: "ok",
            level: "ok",
            issues: [],
            units: {},
            report: { nodesOk: 8, nodesTotal: 8, alertCount: 0, alerts: [], nodes: [] },
            history: [],
          },
        },
      },
    },
  });
  assert.equal(els["svTabLabel-services"].textContent, "进程与安全");
  assert.equal(els["svTabCount-services"].textContent, "4 连接 · 8/8");
  assert.equal(els["svTabCount-services"].dataset.level || "", "");

  // 仅安全守卫可见（无守护进程与出网）时标签自动展示「安全守卫」
  els.daemonsPanel.hidden = true;
  els.resEgressSection.hidden = true;
  ctrl.sync();
  assert.equal(els["svTabLabel-services"].textContent, "安全守卫");
  assert.equal(ctrl.select("security"), "services");
});
