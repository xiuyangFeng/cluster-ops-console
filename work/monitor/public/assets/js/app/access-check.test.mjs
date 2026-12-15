import test from "node:test";
import assert from "node:assert/strict";
import { createAccessCheckUi, guideScope } from "./access-check.js";
import { advice, clusterResult, recoveryAction, reportHtml, stagesHtml } from "../render/access-check.js";

const ready = { network: "available", proxy: "http", entry: "ready", virtualRoute: true, serverId: "one" };
const down = { activeServerId: "one", shouldBeRunning: true, health: "down", supervisorUp: true, localProxyUp: true, tunnelUp: false,
  connectionTargets: { source: "supervisor-snapshot", freshness: "fresh", capabilities: { scopedTunnelRestart: true, controlProtocol: 1 },
    servers: { one: { tunnelEnabled: true, remotePort: { effective: 7777 } } } } };

test("网络、身份和集群服务按实际证据区分，不因入口超时或跳过采集就判断宕机", () => {
  assert.match(advice({ entry: "timeout" })[0], /暂时无法定位/);
  assert.match(advice({ entry: "unreachable" })[0], /网络/);
  assert.equal(clusterResult({ level: "skipped", data: { load: { ok: true } } }), "unknown");
  assert.equal(clusterResult({ reason: "采集失败 (auth: 登录失败)" }), "auth");
  assert.equal(clusterResult({ data: { load: { ok: true }, slurm: { state: "absent" } } }), "resources");
  assert.equal(clusterResult({ data: { load: { ok: true }, slurm: { state: "ok" } } }), "ok");
  const cluster = clusterResult({ data: { load: { ok: true }, slurm: { state: "error" } } });
  assert.match(advice({ ...ready, cluster })[0], /集群侧/);
  assert.equal(recoveryAction({ ...ready, cluster }, down), null);
  assert.match(stagesHtml({ ...ready, cluster }), /队列查询失败/);
});

test("首页按实际检测结果推进，离线或中途收起都不继续发请求", async () => {
  const el = () => ({ addEventListener(name, fn) { this[name] = fn; }, setAttribute() {}, removeAttribute() {},
    scrollIntoView() {}, append() {}, parentElement: { append() {} } });
  const nodes = {};
  const doc = { ...el(), defaultView: el(), getElementById: (id) => (nodes[id] ??= el()) };
  const calls = [];
  let network = "offline";
  const ui = createAccessCheckUi({ doc, getStatus: () => down, viewTabs: { isViewVisible: () => true },
    postJson: async (url, body) => {
      calls.push(body.scope || url);
      assert.match(nodes.accessCheckReport.innerHTML, /aria-current="step"/);
      return body.scope ? { ...ready, network } : { result: { data: { slurm: { state: "error" } } } };
    } });
  ui.init();
  await ui.open();
  assert.deepEqual(calls, ["local"]);
  assert.match(nodes.accessCheckSummary.textContent, /先连接网络/);
  network = "available";
  await nodes.accessCheckAgain.click();
  assert.deepEqual(calls.slice(1), ["local", "entry", "/api/probe/collect%3Aslow%3Aone/run"]);
  assert.match(nodes.accessCheckSummary.textContent, /集群侧/);
  assert.ok(nodes.accessCheckAction.hidden);
  const running = nodes.accessCheckAgain.click();
  nodes.accessCheckToggle.click();
  await running;
  assert.equal(calls.length, 5);
  assert.ok(nodes.accessCheckHome.hidden);
});

test("有代理也能通，虚拟网卡不能说明开启全局；网络异常按不同证据提示", () => {
  assert.match(reportHtml(ready), /无需关闭代理/);
  assert.doesNotMatch(reportHtml(ready), /暂停该软件/);
  const failure = { ...ready, entry: "timeout" };
  const html = reportHtml(failure, null, "win32");
  for (const hint of ["学校 VPN", "虚拟网卡", "规则模式", "网络和 Internet"]) assert.ok(html.includes(hint));
  assert.match(reportHtml(failure, null, "darwin"), /系统设置 → 网络/);
  assert.match(advice({ entry: "refused" })[0], /端口/);
  assert.match(advice({ entry: "dns" })[0], /解析/);
  assert.match(advice({ network: "offline" })[0], /先连接/);
});

test("未提交的引导目标不发送、也不用旧值代替，恢复后仅重试网络错误", () => {
  const guide = { phase: "failed", form: { hostName: "demo.invalid", sshPort: 22 }, steps: [{ status: "failed", error: { code: "timeout" } }] };
  assert.equal(guideScope(guide, { hostName: { value: "new.invalid" }, sshPort: { value: "22" } }), "local");
  assert.equal(guideScope(guide, { hostName: { value: "demo.invalid" }, sshPort: { value: "23" } }), "local");
  assert.equal(guideScope(guide), "guide");
  assert.equal(recoveryAction(ready, null, guide).kind, "retry");
  guide.steps[0].error.code = "hostkey";
  assert.equal(recoveryAction(ready, null, guide).kind, "back");
});

test("只在入口可达、当前隧道确实掉线、快照有效时提供单连接修复", () => {
  assert.equal(recoveryAction(ready, down).kind, "repair");
  assert.equal(recoveryAction({ ...ready, entry: "timeout" }, down), null);
  for (const patch of [{ activeServerId: "two" }, { shouldBeRunning: false }, { tunnelFailures: { one: { code: "auth" } } }]) {
    assert.equal(recoveryAction(ready, { ...down, ...patch }), null);
  }
  for (const patch of [{ tunnelUp: true }, { connectionTargets: { ...down.connectionTargets, freshness: "stale" } },
    { connectionTargets: { ...down.connectionTargets, servers: { one: { tunnelEnabled: false } } } }]) {
    assert.equal(recoveryAction(ready, { ...down, ...patch }).kind, "probe");
  }
});

test("切换连接或关闭浮层后，旧结果无法触发修复；返回网络设置只自动复查一次", async () => {
  const el = () => ({ addEventListener(event, fn) { this[event] = fn; }, setAttribute() {}, removeAttribute() {} });
  const nodes = {};
  const doc = { ...el(), defaultView: { ...el(), electronAPI: { platform: "win32", openNetworkSettings: async () => true } },
    getElementById: (id) => (nodes[id] ??= el()) };
  const dialog = doc.getElementById("dlgAccessCheck");
  dialog.showModal = () => { dialog.open = true; };
  let current = down;
  const repairs = [];
  const requests = [];
  const ui = createAccessCheckUi({ doc, getStatus: () => current, requestScopedRestart: (id) => repairs.push(id),
    postJson: () => new Promise(resolve => requests.push(resolve)) });
  ui.init();
  const first = ui.open();
  current = { ...down, activeServerId: "two" };
  ui.onStatus();
  requests[0](ready);
  await first;
  nodes.accessCheckAction.click();
  assert.deepEqual(repairs, []);
  current = down;
  const second = nodes.accessCheckAgain.click();
  requests[1]({ ...ready, entry: "timeout" });
  await second;
  await nodes.accessCheckSettings.click();
  doc.defaultView.focus();
  doc.defaultView.focus();
  assert.equal(requests.length, 3);
  dialog.open = false;
  dialog.close();
  requests[2](ready);
  await Promise.resolve();
  assert.equal(nodes.accessCheckAction.hidden, true);
  const last = ui.open();
  requests[3](ready);
  await last;
  nodes.accessCheckAction.click();
  assert.deepEqual(repairs, ["one"]);
});
