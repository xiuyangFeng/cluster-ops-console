import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { COLLECTOR_SCRIPT_PATH, parseCollectorOutput } from "../collector.mjs";
import { assessSecGuard, itemText, parseHistoryLine, parseSecGuardSection, SEC_GUARD_COMPONENTS } from "./parse.mjs";

const NOW = 1796749963; // 2026-12-09T01:12:43+08:00
const REPORT_AT = 1796747802; // 2026-12-09T00:36:42+08:00

// 与集群上真实 latest.json 同形（节选两个节点）。
function reportJson(overrides = {}, nodeOverrides = {}) {
  const master = {
    host: "master",
    timestamp: "2026-12-09T00:36:36+08:00",
    ok: true,
    alerts: [],
    ssh_permit_root_login: "without-password",
    ld_so_preload: [],
    uid0_users: ["root"],
    sudo_group_members: ["kai", "lin"],
    bad_procs: [],
    persistent_hidden_pids: [],
    bad_sockets: [],
    immutable_files_count: 0,
    bad_units_count: 0,
    bad_crons_count: 0,
    gpu: { gpus: ["0, 7200 MiB, 24564 MiB, 44 %", "1, 7196 MiB, 24564 MiB, 19 %"], compute_apps_count: 20, bad_gpu_apps: [] },
    extra: {
      netguard: {
        ok: true,
        service_active: "active",
        service_enabled: "enabled",
        ipv4: { in: { hooked: true, rules: 10, drop_packets: 0 }, out: { hooked: true, rules: 1, drop_packets: 0 } },
        ipv6: { in: { hooked: true, rules: 8, drop_packets: 0 } },
        drop_packets_total: 0,
      },
      salt_listen: ["192.168.2.1:4505"],
    },
    reachable: true,
    elapsed_sec: 1.48,
    ...(nodeOverrides.master || {}),
  };
  const node01 = { host: "node01", timestamp: "2026-12-09T00:34:12+08:00", ok: true, alerts: [], uid0_users: ["root"], bad_procs: [], gpu: null, extra: {}, reachable: true, elapsed_sec: 0.51, ...(nodeOverrides.node01 || {}) };
  return JSON.stringify({
    schema_version: 1,
    timestamp: "2026-12-09T00:36:42+08:00",
    status: "OK",
    ok: true,
    nodes_total: 2,
    nodes_ok: 2,
    alert_count: 0,
    alerts: [],
    duration_sec: 7.16,
    nodes: { master, node01 },
    ...overrides,
  });
}

const UNITS_OK = [
  `unit=patrol|loaded|inactive|dead|success|static|0|${REPORT_AT}|`,
  `unit=timer|loaded|active|waiting|success|enabled|||${REPORT_AT + 19424}`,
  "unit=netguard|loaded|active|exited|success|enabled|0|1796747645|",
];

function section({ units = UNITS_OK, report = reportJson(), mtime = REPORT_AT, now = NOW, logs = ["2026-12-09T00:36:42+08:00 status=OK ok=2/2 alerts=0 duration=7.16s"], extra = [] } = {}) {
  return [
    "state=ok",
    `now=${now}`,
    ...units,
    ...(mtime ? [`report.mtime=${mtime}`, "report.size=6439"] : []),
    ...extra,
    ...logs.map((l) => `log=${l}`),
    ...(report != null ? [`report=${report}`] : []),
  ].join("\n");
}

test("健康的守卫：ok、无问题，单位 / 报告 / 历史都归一出来", () => {
  const sg = parseSecGuardSection(section());
  assert.equal(sg.state, "ok");
  assert.equal(sg.level, "ok");
  assert.deepEqual(sg.issues, []);
  assert.equal(sg.checkedAt, NOW * 1000);
  assert.equal(sg.units.timer.active, "active");
  assert.equal(sg.units.timer.nextAt, (REPORT_AT + 19424) * 1000);
  assert.equal(sg.units.patrol.lastExitAt, REPORT_AT * 1000);
  assert.equal(sg.report.ageSec, NOW - REPORT_AT);
  assert.equal(sg.report.nodesTotal, 2);
  assert.equal(sg.report.nodes[0].host, "master");
  assert.deepEqual(sg.report.nodes[0].sudoUsers, ["kai", "lin"]);
  assert.equal(sg.report.nodes[0].gpu.cards, 2);
  assert.deepEqual(sg.report.nodes[0].netguard, { ok: true, active: "active", enabled: "enabled", dropTotal: 0, ruleCount: 19, unhooked: [] });
  assert.equal(sg.report.nodes[1].netguard, null);
  assert.equal("salt_listen" in sg.report.nodes[0], false, "白名单外字段不透出");
  assert.deepEqual(sg.history, [{ at: Date.parse("2026-12-09T00:36:42+08:00"), status: "OK", nodesOk: 2, nodesTotal: 2, alerts: 0, durationSec: 7.16 }]);
  assert.match(sg.summary, /2\/2 节点正常 · 无告警 · 36 分钟前巡检/);
});

test("空段 / 未知 state → null；没装守卫 → absent", () => {
  assert.equal(parseSecGuardSection(""), null);
  assert.equal(parseSecGuardSection("state=weird"), null);
  assert.deepEqual(parseSecGuardSection("state=absent\nnow=5"), { state: "absent", checkedAt: 5000 });
});

test("告警：报告不 OK、有告警 → security 组件 error，告警带节点名", () => {
  const report = reportJson(
    { status: "ALERT", ok: false, nodes_ok: 1, alert_count: 2, alerts: ["node01: suspicious process xmrig (pid 4412)"] },
    { node01: { ok: false, alerts: ["suspicious process xmrig (pid 4412)", { message: "unexpected cron /etc/cron.d/x" }], bad_procs: [{ pid: 4412, cmd: "xmrig" }] } },
  );
  const sg = parseSecGuardSection(section({ report }));
  assert.equal(sg.level, "error");
  const alert = sg.issues.find((i) => i.component === "security");
  assert.equal(alert.code, "SEC_ALERTS");
  assert.match(alert.text, /2 条告警（node01）/);
  assert.deepEqual(sg.report.alerts, ["node01: suspicious process xmrig (pid 4412)", "node01: unexpected cron /etc/cron.d/x"]);
  assert.deepEqual(sg.report.nodes[1].badProcs, { count: 1, sample: ['{"pid":4412,"cmd":"xmrig"}'] });
});

test("节点连不上只算 sec-nodes（warn），不当成威胁", () => {
  const report = reportJson({ status: "DEGRADED", ok: false, nodes_ok: 1 }, { node01: { ok: false, reachable: false, error: "ssh timeout" } });
  const sg = parseSecGuardSection(section({ report }));
  assert.deepEqual(sg.issues.map((i) => [i.component, i.code, i.severity]), [["sec-nodes", "SEC_NODES_UNREACHABLE", "warn"]]);
  assert.equal(sg.level, "warn");
  assert.equal(sg.report.nodes[1].error, "ssh timeout");
});

test("定时器停了 / 没自启 / 被删；巡检异常退出；网络防护没生效", () => {
  const stopped = parseSecGuardSection(section({ units: [UNITS_OK[0], "unit=timer|loaded|inactive|dead|success|enabled|||", UNITS_OK[2]] }));
  assert.deepEqual(stopped.issues.map((i) => [i.code, i.severity]), [["SEC_GUARD_TIMER_OFF", "error"]]);

  const noBoot = parseSecGuardSection(section({ units: [UNITS_OK[0], "unit=timer|loaded|active|waiting|success|disabled|||", UNITS_OK[2]] }));
  assert.deepEqual(noBoot.issues.map((i) => [i.code, i.severity]), [["SEC_GUARD_TIMER_OFF", "warn"]]);

  const gone = parseSecGuardSection(section({ units: [UNITS_OK[0], "unit=timer|not-found|inactive|dead|success||||", UNITS_OK[2]] }));
  assert.equal(gone.units.timer, null);
  assert.match(gone.issues[0].text, /不存在/);
  const masked = parseSecGuardSection(section({ units: [UNITS_OK[0], "unit=timer|masked|inactive|dead|success|masked|||", UNITS_OK[2]] }));
  assert.match(masked.issues[0].text, /masked/);

  const failed = parseSecGuardSection(section({ units: ["unit=patrol|loaded|failed|failed|exit-code|static|1|1|", UNITS_OK[1], UNITS_OK[2]] }));
  assert.deepEqual(failed.issues.map((i) => i.code), ["SEC_PATROL_FAILED"]);
  assert.match(failed.issues[0].text, /exit-code，退出码 1/);

  const netDown = parseSecGuardSection(section({ units: [UNITS_OK[0], UNITS_OK[1], "unit=netguard|loaded|failed|failed|exit-code|enabled|1|1|"] }));
  assert.deepEqual(netDown.issues.map((i) => i.code), ["SEC_NETGUARD_DOWN"]);
  const unhooked = parseSecGuardSection(section({
    report: reportJson({}, { master: { extra: { netguard: { ok: false, ipv4: { in: { hooked: false, rules: 0 } } } } } }),
  }));
  assert.match(unhooked.issues[0].text, /master 的 ipv4\.in 规则链没挂上/);
});

test("报告逾期：超过 6.5 小时 warn、超过 12.5 小时 error；没报告 / 读不了 / 坏 JSON", () => {
  const at = (ageH) => parseSecGuardSection(section({ now: REPORT_AT + Math.round(ageH * 3600) }));
  assert.deepEqual(at(6).issues, []);
  assert.deepEqual(at(7).issues.map((i) => [i.code, i.severity]), [["SEC_REPORT_STALE", "warn"]]);
  assert.deepEqual(at(13).issues.map((i) => [i.code, i.severity]), [["SEC_REPORT_STALE", "error"]]);

  const missing = parseSecGuardSection(section({ report: null, mtime: null }));
  assert.equal(missing.reportError, "missing");
  assert.equal(missing.issues[0].code, "SEC_REPORT_MISSING");
  const unreadable = parseSecGuardSection(section({ report: null, mtime: null, extra: ["report.unreadable=1"] }));
  assert.match(unreadable.issues[0].text, /读不了/);
  const broken = parseSecGuardSection(section({ report: '{"status":"OK", "nodes": {' }));
  assert.equal(broken.reportError, "invalid");
  assert.equal(broken.issues[0].code, "SEC_REPORT_MISSING");
});

test("不可信输入：控制字符剥掉、超长截断、节点数与告警数有上限", () => {
  const nodes = {};
  for (let i = 0; i < 100; i += 1) nodes[`n${i}`] = { host: `n${i}\u0007`, ok: false, alerts: Array.from({ length: 40 }, (_, k) => `a${i}-${k}${"x".repeat(400)}`) };
  const sg = parseSecGuardSection(section({ report: JSON.stringify({ status: "ALERT", ok: false, nodes, alerts: "not-a-list" }) }));
  assert.equal(sg.report.nodes.length, 64);
  assert.equal(sg.report.nodes[0].host, "n0");
  assert.equal(sg.report.nodes[0].alerts.length, 20);
  assert.ok(sg.report.nodes[0].alerts[0].length <= 200);
  assert.equal(sg.report.alerts.length, 50);
  assert.equal(itemText({ node: "node03", message: "rootkit" }), "node03: rootkit");
  assert.equal(parseHistoryLine("garbage line"), null);
});

test("每条问题的组件都在 SEC_GUARD_COMPONENTS 里，且互不相同", () => {
  const report = reportJson({ status: "ALERT", ok: false, alert_count: 1, alerts: ["x"] }, { node01: { reachable: false, ok: false }, master: { extra: { netguard: { ok: false } } } });
  const sg = parseSecGuardSection(section({ now: REPORT_AT + 20 * 3600, report, units: ["unit=patrol|loaded|failed|failed|exit-code|static|1||", "unit=timer|loaded|inactive|dead|success|enabled|||", UNITS_OK[2]] }));
  const components = sg.issues.map((i) => i.component);
  assert.deepEqual([...new Set(components)].sort(), [...SEC_GUARD_COMPONENTS].sort());
  assert.equal(components.length, new Set(components).size);
  assert.deepEqual(assessSecGuard({ state: "absent" }), []);
});

// ---------------------------------------------------------------------------
// collect.sh 真跑：假 systemctl 放 PATH 里、报告与日志放 CT_FS_ROOT 下（/bin/sh 与 dash 各一遍）。
// ---------------------------------------------------------------------------

const SHELLS = ["/bin/sh", "/bin/dash"].filter((sh) => spawnSync(sh, ["-c", "exit 0"]).status === 0);

const FAKE_SYSTEMCTL = `#!/bin/sh
[ "$1" = show ] || exit 1
case "$2" in
  cluster-sec-guard.service) [ -n "$FAKE_NO_UNITS" ] && { echo LoadState=not-found; exit 0; }
    printf 'LoadState=loaded\\nActiveState=inactive\\nSubState=dead\\nResult=success\\nUnitFileState=static\\nExecMainStatus=0\\nExecMainExitTimestamp=\\n' ;;
  cluster-sec-guard.timer) [ -n "$FAKE_NO_UNITS" ] && { echo LoadState=not-found; exit 0; }
    printf 'LoadState=loaded\\nActiveState=active\\nSubState=waiting\\nResult=success\\nUnitFileState=enabled\\nNextElapseUSecRealtime=\\n' ;;
  cluster-netguard.service) [ -n "$FAKE_NO_UNITS" ] && { echo LoadState=not-found; exit 0; }
    printf 'LoadState=loaded\\nActiveState=active\\nSubState=exited\\nResult=success\\nUnitFileState=enabled\\nExecMainStatus=0\\nWeird=a|b\\n' ;;
esac
`;

function runSecGuard(shell, { report = true, log = true, units = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "sec-guard-"));
  try {
    const bin = path.join(dir, "bin");
    const root = path.join(dir, "root");
    mkdirSync(bin);
    mkdirSync(path.join(root, "var/lib/cluster-sec-guard"), { recursive: true });
    mkdirSync(path.join(root, "var/log"), { recursive: true });
    writeFileSync(path.join(bin, "systemctl"), FAKE_SYSTEMCTL);
    chmodSync(path.join(bin, "systemctl"), 0o755);
    if (report) writeFileSync(path.join(root, "var/lib/cluster-sec-guard/latest.json"), JSON.stringify(JSON.parse(reportJson()), null, 2));
    if (log) {
      const lines = Array.from({ length: 15 }, (_, i) => `2026-12-0${1 + (i % 8)}T00:36:42+08:00 status=OK ok=2/2 alerts=0 duration=7.${i}s\u0007`);
      writeFileSync(path.join(root, "var/log/cluster_sec_guard.log"), `${lines.join("\n")}\n`);
    }
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CT_PROFILE: "slow", CT_PORTS: "7891", CT_FS_ROOT: root, ...(units ? {} : { FAKE_NO_UNITS: "1" }) };
    spawnSync(path.join(bin, "systemctl"), ["show", "x"], { env, timeout: 60000 }); // 首次执行的安全评估不算进脚本
    const res = spawnSync(shell, [COLLECTOR_SCRIPT_PATH], { encoding: "utf8", timeout: 60000, env });
    const { sections } = parseCollectorOutput(res.stdout);
    assert.ok("sec-guard" in sections, "sec-guard 段必须在");
    assert.ok("slurm" in sections, "slurm 段仍在它之后");
    return sections["sec-guard"];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const shell of SHELLS) {
  test(`collect.sh（${shell}）：sec-guard 段——unit 状态、日志末 12 行、报告压成一行，本机解析出健康状态`, { skip: process.platform === "win32" }, () => {
    const text = runSecGuard(shell);
    const lines = text.split("\n");
    assert.match(lines[0], /^state=ok$/);
    assert.match(lines[1], /^now=\d+$/);
    assert.ok(lines.includes("unit=patrol|loaded|inactive|dead|success|static|0||"));
    assert.ok(lines.includes("unit=netguard|loaded|active|exited|success|enabled|0||"), "白名单外的属性不输出");
    assert.equal(lines.filter((l) => l.startsWith("log=")).length, 12);
    assert.ok(!text.includes("\u0007"), "日志里的控制字符被剥掉");
    const reportLine = lines.find((l) => l.startsWith("report="));
    assert.ok(reportLine && !/ {2}/.test(reportLine), "报告压成一行、连续空格合并");
    assert.equal(lines.at(-1), reportLine, "报告在最后");
    const sg = parseSecGuardSection(text);
    assert.equal(sg.state, "ok");
    assert.equal(sg.report.nodes.length, 2);
    assert.equal(sg.history.length, 12);
    assert.deepEqual(sg.issues.filter((i) => i.code !== "SEC_REPORT_STALE"), [], "夹具里的报告时刻是固定的，只可能逾期");
  });

  test(`collect.sh（${shell}）：sec-guard 段——没装守卫 → absent；只有报告没有 unit → 照常输出`, { skip: process.platform === "win32" }, () => {
    assert.match(runSecGuard(shell, { report: false, log: false, units: false }), /^state=absent\nnow=\d+$/);
    const onlyReport = parseSecGuardSection(runSecGuard(shell, { log: false, units: false }));
    assert.equal(onlyReport.state, "ok");
    assert.equal(onlyReport.units.timer, null);
    assert.ok(onlyReport.issues.some((i) => i.code === "SEC_GUARD_TIMER_OFF"), "有报告却没有定时器：巡检不会再跑");
  });
}
