import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSecGuardSection } from "../../../../lib/sec-guard/parse.mjs";
import { resolveAvailableSubtabs } from "../app/server-subtabs.js";
import { buildSecGuardHtml, buildSecGuardKpiHtml, buildSecGuardModel, secGuardBadge } from "./sec-guard-view.js";

const NOW = 1796749963;
const AT = 1796747802;

function sample({ status = "OK", alerts = [], node01 = {}, timer = "unit=timer|loaded|active|waiting|success|enabled|||1796767226" } = {}) {
  const report = {
    timestamp: "2026-12-09T00:36:42+08:00",
    status,
    ok: status === "OK",
    nodes_total: 2,
    nodes_ok: status === "OK" ? 2 : 1,
    alert_count: alerts.length,
    alerts,
    duration_sec: 7.16,
    nodes: {
      master: { host: "master", ok: true, reachable: true, alerts: [], ssh_permit_root_login: "without-password", extra: { netguard: { ok: true, ipv4: { in: { hooked: true, rules: 10 } } } } },
      node01: { host: "node01", ok: true, reachable: true, alerts: [], ...node01 },
    },
  };
  return parseSecGuardSection([
    "state=ok",
    `now=${NOW}`,
    `unit=patrol|loaded|inactive|dead|success|static|0|${AT}|`,
    timer,
    "unit=netguard|loaded|active|exited|success|enabled|0||",
    `report.mtime=${AT}`,
    "log=2026-12-08T18:00:31+08:00 status=OK ok=2/2 alerts=0 duration=6.90s",
    "log=2026-12-09T00:36:42+08:00 status=OK ok=2/2 alerts=0 duration=7.16s",
    `report=${JSON.stringify(report)}`,
  ].join("\n"));
}

test("没装守卫 / 旧采集脚本 / 还没采到：整块不显示，子标签也不出", () => {
  for (const input of [null, undefined, { state: "absent" }, { state: "weird" }]) {
    const model = buildSecGuardModel(input);
    assert.equal(model.visible, false);
    assert.equal(buildSecGuardHtml(model), "");
    assert.equal(buildSecGuardKpiHtml(model), "");
    assert.equal(secGuardBadge(model), "");
  }
  assert.deepEqual(resolveAvailableSubtabs({ clusterVisible: true }), ["cluster"]);
  assert.deepEqual(resolveAvailableSubtabs({ clusterVisible: true, securityVisible: true }), ["cluster", "services"]);
});

test("健康：防护正常、节点 2/2、三个组件状态、最近巡检两行（新的在前）", () => {
  const model = buildSecGuardModel(sample(), { now: NOW * 1000 });
  assert.equal(model.visible, true);
  assert.equal(model.level, "ok");
  assert.equal(secGuardBadge(model), "2/2");
  const html = buildSecGuardHtml(model);
  assert.match(html, /防护正常/);
  assert.match(html, /巡检定时器/);
  assert.match(html, /下次 12-09 06:00/, "下次巡检按北京时间显示");
  assert.match(html, /netfilter 10 规则/);
  assert.ok(html.indexOf("12-09 00:36") < html.indexOf("12-08 18:00"), "最近巡检新的在前");
  assert.doesNotMatch(html, /res-sg-issues/);
  const kpi = buildSecGuardKpiHtml(model);
  assert.match(kpi, /安全守卫/);
  assert.match(kpi, /\/ 2 节点正常/);
});

test("告警：问题清单用中文原因、告警逐条列出、节点标红；远端文本一律转义", () => {
  const sg = sample({
    status: "ALERT",
    alerts: ["node01: suspicious process <script>alert(1)</script>"],
    node01: { ok: false, alerts: ["suspicious process <script>alert(1)</script>"], bad_procs: [{ pid: 1, cmd: "x" }] },
  });
  const model = buildSecGuardModel(sg, { now: NOW * 1000 });
  assert.equal(model.level, "error");
  assert.equal(secGuardBadge(model), "1 项");
  const html = buildSecGuardHtml(model);
  assert.match(html, /发现问题/);
  assert.match(html, /<b>发现可疑项<\/b>/);
  assert.match(html, /data-state="error"[^>]*>.*node01/s);
  assert.match(html, /可疑项 1/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(buildSecGuardKpiHtml(model), /发现问题/);
});

test("定时器停了：组件行标红、问题清单说明后果", () => {
  const model = buildSecGuardModel(sample({ timer: "unit=timer|loaded|inactive|dead|success|enabled|||" }), { now: NOW * 1000 });
  const html = buildSecGuardHtml(model);
  assert.match(html, /定时巡检已停/);
  assert.match(html, /巡检不会再自动执行/);
});
