import assert from "node:assert/strict";
import test from "node:test";
import { journeyModel } from "./onboarding-journey.js";

const ids = ["hostkey", "key", "authorize", "identity", "port", "tunnel", "egress", "clusterEnv"];
const guide = { available: true, platform: "win32", phase: "waiting", steps: ids.map((id, i) => ({ id, status: i < 2 ? "done" : i === 2 ? "waiting" : "pending" })) };

test("进度条与接入模式、操作系统和正在等待的阶段一致", () => {
  const full = journeyModel(guide);
  assert.equal(full.device, "Windows");
  assert.equal(full.percent, 25);
  assert.equal(full.items.find(s => s.current).label, "授权这台电脑");
  const quick = journeyModel({ ...guide, platform: "darwin" }, "monitor");
  assert.equal(quick.device, "macOS");
  assert.equal(quick.percent, 50);
  assert.equal(quick.items.some(s => s.label === "集群通网"), false);
  assert.equal(journeyModel({ ...guide, phase: "failed", openSsh: { installing: true } }).state, "running");
});

test("告警不会被末步完成覆盖；迁移缺少本机密钥时不能沿用完成进度", () => {
  const done = { ...guide, phase: "done", steps: ids.map(id => ({ id, status: id === "egress" ? "warn" : "done" })) };
  assert.equal(journeyModel(done).items.find(s => s.label === "集群通网").tone, "warn");
  const missing = journeyModel({ ...done, localReadiness: { configuredIdentityMissing: true } });
  assert.equal(missing.percent, 0);
  assert.equal(missing.items[0].current, true);
  assert.ok(missing.items.every(s => s.tone !== "done"));
});
