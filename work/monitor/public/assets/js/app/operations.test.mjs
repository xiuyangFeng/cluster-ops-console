import assert from "node:assert/strict";
import test from "node:test";
import { jobsHtml, memberDisks, queueSummary, serverRows } from "./operations.js";
import { buildClusterPanelModel } from "../render/cluster-model.js";

const layer = { level: "ok", slurm: { user: "a", state: "ok", checkedAt: 100000, jobs: [
  { id: 12, name: "<demo>", user: "a", state: "RUNNING", elapsedSec: 120, timeLimitSec: 100 },
  { id: 13, name: "priority", user: "a", state: "PENDING", reason: "Priority" },
  { id: 14, name: "other", user: "b", state: "RUNNING" },
] } };
test("首页按当前用户过滤，时限非完成度，超过时限不溢出，过期快照有标记", () => {
  const html = jobsHtml(layer, "a", 100001);
  assert.match(html, /已用时限 100%/);
  assert.match(html, /优先级靠后/);
  assert.match(html, /&lt;demo&gt;/);
  assert.doesNotMatch(html, /other/);
  assert.equal(queueSummary(layer, "b", 900000).stale, true);
  assert.equal(jobsHtml(layer, "", 1), "");
  assert.match(jobsHtml({ ...layer, level: "error" }, "a", 100001), /上次记录/);
});

test("成员跳转的作业过滤不改队列汇总；清除后仍可查看全部", () => {
  const filtered = buildClusterPanelModel({ layer, view: { member: "b" } });
  const all = buildClusterPanelModel({ layer });
  assert.deepEqual(filtered.jobs.map(j => j.user), ["b"]);
  assert.equal(filtered.filters[0].count, 3);
  assert.deepEqual(filtered.glance, all.glance);
  assert.equal(filtered.jobRows.length, 1);
  assert.equal(all.jobRows.length, 3);
});

test("不同服务器同名属主不交叉，子目录统计使用实际范围", () => {
  const volume = { mount: "/data", scanRoot: "/data/group", rows: [{ name: "a", bytes: 5, files: 2 }] };
  const data = { targets: ["a", "b", null].map(connectionId => ({ id: connectionId, connectionId, users: [volume] })) };
  const found = memberDisks(data, "b", "a");
  assert.equal(found.length, 1);
  assert.equal(found[0].mount, volume.scanRoot);
  assert.equal(found[0].disk, "b:/data");
  assert.deepEqual(memberDisks(data, "a", "missing"), []);
});

test("服务器清单排除停用连接，待采样不报为在线", () => {
  const html = serverRows({ activeServerId: "a" }, [{ id: "a", name: "<host>", tunnel: false }, { id: "b", disabled: true }], 1);
  assert.match(html, /仅监控/);
  assert.match(html, /待确认/);
  assert.match(html, /&lt;host&gt;/);
  assert.doesNotMatch(html, /data-ops-server="b"/);
});

test("置顶优先于异常排序，搜索覆盖别名且不改变原始顺序", () => {
  const status = { layers: { resources: { a: { level: "ok", checkedAt: 50 }, b: { level: "error" } } } };
  const servers = [{ id: "a", host: "Alpha" }, { id: "b", host: "Beta" }];
  const list = prefs => [...serverRows(status, servers, 100, prefs).matchAll(/data-ops-server="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(list({ order: "issue" }), ["b", "a"]);
  assert.deepEqual(list({ order: "issue", pinned: new Set(["a"]) }), ["a", "b"]);
  assert.deepEqual(list({ query: "BETA" }), ["b"]);
  assert.deepEqual(servers.map(s => s.id), ["a", "b"]);
});
