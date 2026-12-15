import test from "node:test";
import assert from "node:assert/strict";
import { recordCapacity, capacityView, scanDelta, previousScan } from "./capacity.mjs";

const day = 86400000;
const disk = { mount: "/data", device: "test", fs: "ext4", size: 1000, used: 900, avail: 100, iused: 900, inodes: 1000 };

test("成功样本按天去重，保留 90 天，换盘、扩容和异常读数不能混算", () => {
  let history = [];
  for (let i = 1; i <= 100; i++) history = recordCapacity(history, [disk], i * day);
  history = recordCapacity(history, [disk], 100 * day + 1);
  assert.equal(history[0].points.length, 90);
  for (const patch of [{ size: 2000 }, { device: "other" }]) {
    assert.equal(recordCapacity(history, [{ ...disk, ...patch }], 101 * day)[0].points.length, 1);
  }
  assert.deepEqual(recordCapacity(history, [{ ...disk, error: true }], 101 * day), []);
});

test("容量与 inode 分开预警，样本不足、刷新失败、过期时不报预测", () => {
  let history = [];
  for (let i = 0; i < 4; i++) {
    history = recordCapacity(history, [{ ...disk, used: 870 + 10 * i, iused: 840 + 20 * i }], i * day);
    if (i < 3) assert.equal(capacityView(history, disk, i * day).windows[0].remaining, null);
  }
  const info = capacityView(history, disk, 3 * day);
  assert.equal(info.risks.length, 4);
  assert.equal(info.windows[0].remaining, 10);
  assert.equal(info.windows[0].inodeDays, 5);
  assert.equal(capacityView(history, disk, 6 * day).windows[0].remaining, null);
  assert.equal(capacityView(history, disk, 3 * day, true).windows[0].remaining, null);
});

test("扫描比较不跨目录、统计方式和阈值，不把截断的条目推断为删除", () => {
  const job = { state: "done", root: "/data", kind: "tree", threshold: 32, endedAt: 10, bytes: 100 };
  const previous = { job: { ...job, endedAt: 5, bytes: 80 }, result: { records: [["a", 20], ["b", 15]], owners: [[1234, 60]] } };
  const current = { job, result: { records: [["a", 30], ["c", 9]], owners: [[1234, 65]], names: { 1234: "demo" } } };
  for (const patch of [{ partial: true }, { root: "/other" }, { kind: "inode" }, { threshold: 1 }, { denied: 2 }]) {
    assert.equal(previousScan([previous], { ...job, ...patch }), null);
  }
  assert.deepEqual(scanDelta(current, previous), { at: 5, delta: 20, directories: [{ name: "a", delta: 10 }], owners: [{ name: "demo", delta: 5 }] });
});
