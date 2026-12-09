import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { COMPONENT_LABEL_KEYS, incidentReasonLabel } from "../../public/assets/js/render/incidents.js";
import { createIncidentStore } from "../incidents/store.mjs";
import { createSecGuardIncidentSync } from "./incidents.mjs";
import { SEC_GUARD_COMPONENTS } from "./parse.mjs";

function setup() {
  let t = 1_000_000;
  const store = createIncidentStore({ now: () => t, openGate: {} });
  const sync = createSecGuardIncidentSync({ incidentStore: store });
  const open = () => store.query({ state: "open", limit: 50 }).incidents.map((i) => `${i.serverId}|${i.component}|${i.reasonCode}|${i.severity}`).sort();
  return { store, sync, open, tick: () => { t += 60000; } };
}

const ok = { state: "ok", issues: [] };
const alerting = { state: "ok", issues: [{ component: "security", code: "SEC_ALERTS", severity: "error", text: "巡检发现 1 条告警" }] };

test("有告警立即立案；连续两轮干净才恢复；各组件互不牵连", () => {
  const { sync, open, tick } = setup();
  sync.observe("srv", alerting);
  assert.deepEqual(open(), ["srv|security|SEC_ALERTS|error"]);
  tick();
  sync.observe("srv", { state: "ok", issues: [...alerting.issues, { component: "sec-report", code: "SEC_REPORT_STALE", severity: "warn", text: "逾期" }] });
  assert.equal(open().length, 2);
  // 报告恢复新鲜，但告警还在：只关逾期那条。
  tick();
  sync.observe("srv", alerting);
  tick();
  sync.observe("srv", alerting);
  assert.deepEqual(open(), ["srv|security|SEC_ALERTS|error"]);
  tick();
  sync.observe("srv", ok);
  assert.equal(open().length, 1, "一轮干净还不够");
  tick();
  sync.observe("srv", ok);
  assert.deepEqual(open(), []);
});

test("缺段 / 没装守卫不给事实；见过的守卫整个消失 → SEC_GUARD_REMOVED", () => {
  const { sync, open } = setup();
  sync.observe("srv", null);
  sync.observe("srv", { state: "absent" });
  assert.deepEqual(open(), [], "从没见过守卫的服务器：不立案");
  sync.observe("srv", ok);
  sync.observe("srv", { state: "absent" });
  assert.deepEqual(open(), ["srv|sec-guard|SEC_GUARD_REMOVED|error"]);
  sync.prune([]);
  sync.observe("srv", { state: "absent" });
});

test("每个组件与原因码都有界面文案（原因码从源码里读，新增了没补文案这里会指出来）", () => {
  for (const component of SEC_GUARD_COMPONENTS) assert.ok(COMPONENT_LABEL_KEYS.includes(component), `组件 ${component} 缺文案`);
  const source = ["./parse.mjs", "./incidents.mjs"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
  const codes = new Set([...source.matchAll(/"(SEC_[A-Z_]+)"/g)].map((m) => m[1]));
  assert.ok(codes.size >= 8, `原因码应至少 8 个，读到 ${[...codes].join(",")}`);
  for (const code of codes) assert.notEqual(incidentReasonLabel(code), code, `${code} 缺界面文案`);
});
