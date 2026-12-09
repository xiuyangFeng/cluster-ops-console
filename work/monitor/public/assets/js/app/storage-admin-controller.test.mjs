import assert from "node:assert/strict";
import test from "node:test";
import { createStorageAdminController } from "./storage-admin-controller.js";

test("未配置节点入口预填独立账号、地址与非默认端口，保留扫描范围为空且不发起扫描", async () => {
  const listeners = {}, posts = [];
  const fields = { roots: { focus() { this.focused = true; } } };
  const details = { open: false };
  const form = { closest: () => details, querySelector: () => fields.roots };
  const body = { innerHTML: "", addEventListener: (event, fn) => { listeners[event] = fn; }, querySelector: () => form, querySelectorAll: () => [] };
  const controller = createStorageAdminController({
    doc: { hidden: false, getElementById: (id) => id === "storageAdminBody" ? body : id === "storageAdminPanel" ? {} : null, addEventListener() {} },
    getJson: async () => ({ setup: { id: "master" }, targets: [], connections: [
      { id: "node04", name: "node04", host: "203.0.113.4", port: 2222, sshUser: "root" },
    ] }),
    postJson: async (...args) => posts.push(args), storage: null,
  });
  controller.bind();
  controller.onStatus({ activeServerId: "master", teamAdmin: { isAdmin: true, sshUser: "root" } });
  await new Promise((resolve) => setImmediate(resolve));
  const button = { dataset: { saConfigure: "node04" } };
  listeners.click({ target: { closest: (selector) => selector === "[data-sa-configure]" ? button : null }, preventDefault() {} });
  assert.match(body.innerHTML, /value="node04-storage"/);
  assert.match(body.innerHTML, /value="node04" selected/);
  assert.match(body.innerHTML, /value="2222"/);
  assert.match(body.innerHTML, /name="roots" value=""/);
  assert.equal(details.open, true);
  assert.equal(fields.roots.focused, true);
  assert.deepEqual(posts, []);
});

test("管理入口跟随当前服务器与角色：root 所在服务器改变时重读，普通用户不再读取", async () => {
  let reads = 0;
  const controller = createStorageAdminController({
    doc: { getElementById: () => null, hidden: false },
    getJson: async () => { reads += 1; return { targets: [] }; },
    postJson: async () => {},
    storage: null,
  });
  const root = { activeServerId: "s1", teamAdmin: { isAdmin: true, sshUser: "root" } };
  controller.onStatus(root);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  controller.onStatus(root);
  assert.equal(reads, 1);
  controller.onStatus({ ...root, activeServerId: "s2" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
  controller.onStatus({ activeServerId: "s3", teamAdmin: { isAdmin: false, sshUser: "lin" } });
  controller.enter("storage");
  assert.equal(reads, 2);
});

test("无扫描时可见存储页也定时重读本机活动；不触发 SSH 动作，停止后清理计时器", async () => {
  let reads = 0, scheduled = null, cleared = 0;
  const posts = [];
  const controller = createStorageAdminController({ doc: { getElementById: () => null, hidden: false },
    getJson: async () => { reads++; return { targets: [] }; }, postJson: async (...args) => posts.push(args), storage: null,
    setTimer: (fn, ms) => { scheduled = { fn, ms }; return 1; }, clearTimer: () => { cleared++; } });
  controller.onStatus({ activeServerId: "master", teamAdmin: { isAdmin: true } });
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled.ms, 30_000);
  scheduled.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(reads, 2);
  assert.deepEqual(posts, []);
  controller.stop();
  assert.ok(cleared > 0);
  controller.enter("storage");
  assert.equal(reads, 2);
});

test("点磁盘行切换右栏详情、切页签（记在本机），全部刷新与冷存储目录保存", async () => {
  const listeners = {};
  const posts = [];
  let refreshAllClick = null;
  const stored = {};
  const refreshAllBtn = { disabled: false, textContent: "全部刷新", addEventListener: (ev, fn) => { if (ev === "click") refreshAllClick = fn; } };
  const form = {
    querySelector: (sel) => {
      const vals = {
        '[name="id"]': "master", '[name="label"]': "master", '[name="connectionId"]': "",
        '[name="host"]': "203.0.113.10", '[name="port"]': "22",
        '[name="roots"]': "/public /data/user_data", '[name="additionalRoots"]': "",
        '[name="coldMounts"]': "/data",
      };
      return sel in vals ? { value: vals[sel] } : null;
    },
  };
  const body = {
    innerHTML: "",
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    querySelector: (sel) => sel === "[data-sa-target-form]" ? form : null,
    querySelectorAll: () => [],
  };
  const controller = createStorageAdminController({
    doc: {
      hidden: false,
      getElementById: (id) => id === "storageAdminBody" ? body : id === "storageAdminRefreshAll" ? refreshAllBtn : id === "storageAdminPanel" ? {} : null,
      addEventListener() {},
    },
    getJson: async () => ({
      setup: { id: "master" },
      targets: [
        { id: "master", label: "master", host: "203.0.113.10", roots: ["/public", "/data/user_data"], coldMounts: ["/data"], status: { state: "ok" },
          info: { mounts: [
            { mount: "/public", size: 100, used: 95, avail: 5, inodes: 10, iused: 5 },
            { mount: "/data", size: 100, used: 40, avail: 60, inodes: 10, iused: 5, tier: "cold" },
          ], roots: [] } },
        { id: "node04", label: "node04", host: "203.0.113.11", roots: ["/mnt"], status: { state: "ok" } },
      ],
    }),
    postJson: async (url, payload) => {
      posts.push([url, payload]);
      if (url === "/api/storage-admin/targets") return { saved: true, target: payload, scopeChanged: false };
      return { id: payload?.targetId, status: { state: "ok" } };
    },
    storage: { getItem: (k) => stored[k] ?? null, setItem: (k, v) => { stored[k] = v; } },
  });
  controller.bind();
  controller.onStatus({ activeServerId: "master", teamAdmin: { isAdmin: true, sshUser: "lin" } });
  await new Promise((r) => setImmediate(r));

  // 默认右栏是最满的盘；点左栏 /data 行换成 /data 的详情，并记在本机
  assert.match(body.innerHTML, /data-sa-anchor="disk:master:\/public"/);
  const diskBtn = { dataset: { saDisk: "master:/data" } };
  listeners.click({ target: { closest: (sel) => sel === "[data-sa-disk]" ? diskBtn : null }, preventDefault() {} });
  assert.match(body.innerHTML, /data-sa-anchor="disk:master:\/data"/);
  assert.match(body.innerHTML, /data-sa-disk="master:\/data" aria-pressed="true"/);
  assert.equal(JSON.parse(stored.storageAdminPrefs).disk, "master:/data");
  // 页签
  const paneBtn = { dataset: { saPane: "scans" } };
  listeners.click({ target: { closest: (sel) => sel === "[data-sa-pane]" ? paneBtn : null }, preventDefault() {} });
  assert.match(body.innerHTML, /data-sa-pane="scans" aria-selected="true"/);
  assert.equal(JSON.parse(stored.storageAdminPrefs).pane, "scans");

  // 保存含 coldMounts 的配置
  const saveBtn = { closest: (sel) => sel === "[data-sa-target-form]" ? form : null };
  listeners.click({ target: { closest: (sel) => sel === "[data-sa-save-target]" ? saveBtn : null }, preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(posts[0][0], "/api/storage-admin/targets");
  assert.deepEqual(posts[0][1].coldMounts, ["/data"]);

  // 全部刷新并发触发所有节点刷新
  assert.equal(typeof refreshAllClick, "function");
  refreshAllClick();
  await new Promise((r) => setImmediate(r));
  const refreshed = posts.filter(([u]) => u === "/api/storage-admin/refresh").map(([, p]) => p.targetId);
  assert.deepEqual(refreshed.sort(), ["master", "node04"]);
});
