import assert from "node:assert/strict";
import { test } from "node:test";

import { idleState, idleSummary } from "./storage-admin-viz.js";
import { buildBrowserHtml, buildListHtml, buildOverviewHtml, buildSetupHtml, buildStorageGuideHtml, buildUnconfiguredConnectionsHtml, quotaGuideHtml } from "./storage-admin-view.js";

const NOW = Date.UTC(2026, 10, 5, 8, 0);

test("存储动态引导按实际状态推进：范围 → 本机密钥 → 安装公钥与服务 → 检测 → 扫描", () => {
  const data = { key: { exists: false }, targets: [] };
  assert.match(buildStorageGuideHtml(data), /data-sa-guide-stage="target"/);
  data.targets = [{ id: "n4", label: "node04", status: { state: "unknown" } }];
  assert.match(buildStorageGuideHtml(data), /data-sa-guide-stage="key"/);
  assert.match(buildStorageGuideHtml(data), /不会移除旧电脑的授权/);
  data.key.exists = true;
  assert.match(buildStorageGuideHtml(data), /data-sa-guide-stage="install"/);
  const installed = buildStorageGuideHtml(data, { installers: { n4: { shell: "cmd" } } });
  assert.match(installed, /data-sa-guide-stage="verify"/);
  assert.match(installed, /命令提示符（cmd），不是 PowerShell 或集群终端/);
  assert.match(installed, /data-sa-refresh="n4"/);
  data.targets[0].status = { state: "error", code: "unreachable" };
  const offline = buildStorageGuideHtml(data);
  assert.match(offline, /data-sa-guide-stage="network"/);
  assert.doesNotMatch(offline, /data-sa-key|data-sa-installer/);
  data.targets[0].status = { state: "ok" };
  assert.match(buildStorageGuideHtml(data), /data-sa-guide-stage="ready"/);
  data.targets[0] = { ...data.targets[0], connectionId: "n4-root", status: { state: "unknown" } };
  data.key.exists = false;
  assert.match(buildStorageGuideHtml(data), /data-sa-guide-stage="check"/, "已保存的连接先检测，避免无必要地生成密钥");
});

test("已有主服务器时也明确展示尚未配置扫描的 node04；按连接账号匹配并转义", () => {
  const connections = [
    { id: "master", name: "master", host: "master.example", port: 22, sshUser: "root" },
    { id: "node04", name: "node04", host: "203.0.113.4", port: 2222, sshUser: "root" },
    { id: "node04-reader", name: '<img src=x>', host: "203.0.113.4", port: 2222, sshUser: "alice" },
  ];
  const data = { setup: { id: "master" }, connections,
    targets: [{ id: "master-storage", host: "master.example", port: 22 }] };
  const html = buildUnconfiguredConnectionsHtml(data);
  assert.match(html, /尚未配置存储扫描/);
  assert.match(html, /data-sa-configure="node04"/);
  assert.doesNotMatch(html, /data-sa-configure="master"/);
  assert.doesNotMatch(html, /<img src=x>/);
  data.targets.push({ id: "n4-storage", connectionId: "node04" });
  const updated = buildUnconfiguredConnectionsHtml(data);
  assert.doesNotMatch(updated, /data-sa-configure="node04"/);
  assert.match(updated, /data-sa-configure="node04-reader"/);
  assert.match(buildOverviewHtml({ ...data, targets: [] }), /data-sa-configure="node04"/);
});
const target = (over = {}) => ({
  id: "master", label: "master", host: "203.0.113.10", port: 22, roots: ["/public"],
  status: { state: "ok" }, checkedAt: NOW - 60_000,
  info: {
    version: 1, host: "master",
    mounts: [{ mount: "/public", device: "/dev/sda", fs: "ext4", quota: false, size: 100, used: 88, avail: 7, inodes: 300_000_000, iused: 236_000_000 }],
    roots: [{ path: "/public", children: [{ name: "newhome", owner: "root", uid: 0, mount: false }, { name: "<img src=x>", owner: null, uid: 5, mount: false }] }],
    users: [],
  },
  users: [{ mount: "/public", source: null, quota: false, used: 88, size: 100, iused: 236_000_000, rows: [] }],
  running: null, jobs: [], scans: [],
  ...over,
});

test("无存储配置时在页面预填当前服务器，可保存目录范围；预填内容转义", () => {
  const html = buildOverviewHtml({ targets: [], setup: { id: "server-01", label: '<img src=x>', host: "cluster.example.org", port: 2222 } });
  assert.match(html, /配置存储服务器/);
  assert.match(html, /value="cluster.example.org"/);
  assert.match(html, /value="2222"/);
  assert.match(html, /data-sa-save-target/);
  assert.doesNotMatch(html, /<img src=x>/);
});

test("接入步骤：没有密钥时给「生成密钥」，全部就绪后「接入与配置」默认收起", () => {
  const html = buildSetupHtml({ key: { exists: false }, targets: [target({ status: { state: "error", message: "专用密钥还没有装到 root@h" } })] });
  assert.match(html, /class="sa-sub sa-steps" data-ready="false"/);
  assert.match(html, /data-sa-key/);
  assert.ok(!html.includes("data-sa-installer"));
  const ready = buildSetupHtml({ key: { exists: true, identityFile: "/k" }, targets: [target()] });
  assert.match(ready, /data-ready="true"/);
  assert.match(ready, /已全部就绪/);
  // 整页：就绪时没有「下一步」卡，接入与配置收成一行（不带 open）；没就绪时展开并给出下一步
  const page = buildOverviewHtml({ key: { exists: true, identityFile: "/k" }, targets: [target()] }, { now: NOW });
  assert.match(page, /<details class="sa-manage" data-sa-key="manage">/);
  assert.doesNotMatch(page, /data-sa-guide-stage/);
  const pending = buildOverviewHtml({ key: { exists: false }, targets: [target({ status: { state: "error" } })] }, { now: NOW });
  assert.match(pending, /<details class="sa-manage" data-sa-key="manage" open>/);
  assert.match(pending, /data-sa-guide-stage="key"/);
  const withCmd = buildSetupHtml({ key: { exists: true }, targets: [target({ status: { state: "error" } })] }, {
    installers: { master: { command: "ssh root@h 'sh -s' < '/x.sh'", uninstallCommand: "ssh root@h 'sh -s' < '/u.sh'" } },
  });
  assert.match(withCmd, /data-sa-copy="ssh root@h &#039;sh -s&#039; &lt; &#039;\/x.sh&#039;"/);
  const win = buildSetupHtml({ key: { exists: true }, targets: [target({ status: { state: "error" } })] }, {
    installers: { master: { shell: "cmd", command: 'ssh root@h "sh -s" < "C:\\x.sh"', uninstallCommand: 'ssh root@h "sh -s" < "C:\\u.sh"' } },
  });
  assert.match(win, /命令提示符」（cmd，<b>不是 PowerShell<\/b>）/);
});

test("已配置节点常驻目录管理入口，编辑保留原路径并可追加，待授权显示更新命令", () => {
  const setup = { id: "master", label: "master", host: "master.example", roots: "/public", editing: true };
  const html = buildOverviewHtml({ setup, key: { exists: true }, targets: [target()] });
  assert.match(html, /data-sa-edit-target="master"/);
  assert.match(html, /name="roots" value="\/public"/);
  assert.match(html, /name="additionalRoots"/);
  assert.match(html, /保存目录范围/);
  assert.match(html, /name="id"[^>]*readonly/);
  assert.match(html, /name="connectionId"[^>]*disabled/);
  const updating = { key: { exists: true }, targets: [target({ status: { state: "outdated", code: "roots-update" } })] };
  assert.match(buildStorageGuideHtml(updating), /data-sa-guide-stage="scope"/);
  assert.match(buildStorageGuideHtml(updating), /生成目录授权更新命令/);
  assert.match(buildStorageGuideHtml(updating, { installers: { master: { shell: "cmd" } } }), /data-sa-guide-stage="verify"/);
});

test("机器卡片：容量条按占比分级，按用户没有数据时给出开配额的说明，目录名转义", () => {
  const html = buildOverviewHtml({ key: { exists: true }, targets: [target()] }, { now: NOW });
  assert.match(html, /data-level="crit"/);
  assert.match(html, /在 \/public 开启用户配额统计/);
  assert.doesNotMatch(html, /data-sa-scan="master"/);
  const roots = buildOverviewHtml({ key: { exists: true }, targets: [target()] }, { now: NOW, pane: "roots" });
  assert.ok(roots.includes("&lt;img src=x&gt;"));
  assert.ok(!roots.includes("<img src=x>"));
  assert.match(roots, /data-sa-scan="master" data-root="\/public"/);
});

test("机器卡片：扫描进行中显示进度与停止，扫描按钮禁用", () => {
  const job = { id: "20261105-000000-abcdef", root: "/public", state: "running", entries: 50, estTotal: 100, bytes: 1024, startedAt: NOW / 1000 - 600, current: "newhome/kai" };
  const html = buildOverviewHtml({ key: { exists: true }, targets: [target({ running: job })] }, { now: NOW, pane: "roots" });
  assert.match(html, /正在扫描 \/public/);
  assert.match(html, /约 50%/);
  assert.match(html, /data-sa-stop="master" data-job="20261105-000000-abcdef"/);
  assert.match(html, /data-sa-scan="master" data-root="\/public" disabled/);
});

test("按用户：有数据时按占用列出，来源写清楚", () => {
  const t = target({ users: [{ mount: "/public", source: "quota", at: NOW / 1000, used: 93, size: 100, rows: [{ uid: 1006, name: "kai", bytes: 50, files: 3, share: 0.5 }] }] });
  const html = buildOverviewHtml({ key: { exists: true }, targets: [t] }, { now: NOW });
  assert.match(html, /来源：repquota/);
  assert.match(html, /<td class="sa-name"><span class="sa-swatch" data-kind="user" data-slot="1"><\/span>kai<\/td>/);
  assert.match(html, /class="sa-split sa-split-tall" role="img" aria-label="\/public 容量构成：kai 50 B/);
  assert.match(html, /<span class="sa-seg-label">50%<\/span>/, "高分段条块内印占比");
  assert.match(quotaGuideHtml("/public", t), /quotacheck -cum \/public/);
});

test("浏览：可深入的目录是按钮，「其余」行与面包屑", () => {
  const view = {
    job: { id: "j", root: "/public", endedAt: NOW / 1000, partial: false }, rel: "newhome", path: "/public/newhome", parent: "",
    crumbs: [{ rel: "", name: "/public" }, { rel: "newhome", name: "newhome" }],
    node: { blocks: 1000, files: 10, dirs: 3, owner: "root" },
    children: [{ rel: "newhome/kai", name: "kai", blocks: 600, share: 0.6, files: 5, owner: "kai", deeper: true }, { rel: "newhome/z", name: "z", blocks: 100, share: 0.1, files: 1, owner: "z", deeper: false }],
    hiddenChildren: 0, rest: 300, top: [], owners: null, threshold: 64 * 1024 * 1024,
  };
  const html = buildBrowserHtml(view, { now: NOW });
  assert.match(html, /data-sa-rel="newhome\/kai">kai\/<\/button>/);
  assert.ok(!html.includes('data-sa-rel="newhome/z"'));
  assert.match(html, /data-sa-rel="">\/public<\/button>/);
  assert.match(html, /其余（小于 64/);
  assert.match(html, /data-sa-list-here="\/public\/newhome"/);
  // 矩形树图：可深入的目录是按钮，不能深入的是可聚焦的 div，「其余」单独一块
  assert.match(html, /<button type="button" class="sa-tm-tile" data-tone="4"[^>]*data-sa-rel="newhome\/kai"/);
  assert.match(html, /<div class="sa-tm-tile" data-tone="3"[^>]*data-tip-name="z\/"/);
  assert.match(html, /<div class="sa-tm-tile" data-tone="rest"/);
});

test("即时列目录：没扫描过的目录显示「未扫描」，独立磁盘同样可以点进去", () => {
  const html = buildListHtml({ path: "/mnt", truncated: false, entries: [
    { name: "data1", kind: "d", mount: true, blocks: 4096, treeBlocks: null },
    { name: "x", kind: "d", mount: false, blocks: 4096, treeBlocks: null },
    { name: "f", kind: "f", mount: false, blocks: 2048, size: 2000 },
  ] });
  assert.match(html, /独立磁盘/);
  assert.match(html, /data-sa-list-here="\/mnt\/data1"/);
  assert.match(html, /data-sa-list-here="\/mnt\/x"/);
  assert.match(html, /未扫描/);
});

test("容量按 df 口径（已用 ÷（已用 + 可用））；排序长条单一颜色；小盘不提示开配额", () => {
  const html = buildOverviewHtml({ key: { exists: true }, targets: [target()] }, { now: NOW });
  assert.match(html, /data-level="crit">93%</);
  const sda2 = { ...target().info, mounts: [{ mount: "/mnt/sda2", size: 20, used: 10, avail: 10, inodes: 1_000_000, iused: 200_000 }] };
  const small = target({ info: sda2, users: [{ mount: "/mnt/sda2", source: "scan", at: 1, used: 10, size: 20, iused: 200_000, rows: [{ uid: 1, name: "zxl", bytes: 9, files: 1, share: 0.99 }] }] });
  const s = buildOverviewHtml({ key: { exists: true }, targets: [small] }, { now: NOW });
  assert.match(s, /<td class="sa-barcell"><span class="sa-rbar"><span class="sa-rbar-fill" style="width:100.00%">/);
  assert.ok(!s.includes("在 /mnt/sda2 开启用户配额统计"));
  const empty = target({ info: sda2, users: [{ mount: "/mnt/sda2", source: null, quota: false, used: 10, size: 20, iused: 200_000, rows: [] }] });
  const emptyHtml = buildOverviewHtml({ key: { exists: true }, targets: [empty] }, { now: NOW });
  assert.match(emptyHtml, /整盘扫描一次即可/);
  assert.match(emptyHtml, /data-sa-pane="roots">打开「目录」/, "空状态可直接切到「目录」页签去扫描");
});

test("按用户统计：能读 inode 表的盘给出按钮与预计时长，并且不再推荐开配额", () => {
  const t = target({ users: [{ mount: "/public", source: null, quota: false, used: 88, size: 100, iused: 236_000_000, rows: [],
    inodeScan: { ok: true, fs: { inodes: 732_516_352, inodeSize: 256 } } }] });
  const html = buildOverviewHtml({ key: { exists: true }, targets: [t] }, { now: NOW });
  assert.match(html, /data-sa-usage="master" data-mount="\/public"/);
  assert.match(html, /最多约 \d+ 分钟/);
  assert.ok(!html.includes("开启用户配额统计"));
  const running = target({ running: { id: "20261106-000000-abcdef", kind: "inode", root: "/public", entries: 10, estTotal: 100, startedAt: NOW / 1000 - 60, current: "第 3 / 10 组" },
    users: t.users });
  const r = buildOverviewHtml({ key: { exists: true }, targets: [running] }, { now: NOW });
  assert.match(r, /正在按用户统计 \/public（读 inode 表）/);
  assert.match(r, /data-sa-usage="master" data-mount="\/public" disabled/);
  const done = target({ users: [{ ...t.users[0], source: "inode", at: NOW / 1000, rows: [{ uid: 1, name: "kai", bytes: 5, files: 1, share: 0.1 }] }] });
  assert.match(buildOverviewHtml({ key: { exists: true }, targets: [done] }, { now: NOW }), /来源：读 inode 表按属主统计全盘/);
});

const DAY = 86400;
const NOW_S = NOW / 1000;
const GIB = 1024 ** 3;
const row = (over) => ({ uid: 1, name: "a", bytes: 100 * GIB, files: 1, share: 0.1, account: "user", lastLogin: NOW_S - 10 * DAY, lastWrite: NOW_S - 10 * DAY, ...over });

test("不活跃判定：登录与数据都超过时长才算；系统账号不判定；任一时间未知不下结论", () => {
  const old = NOW_S - 200 * DAY;
  assert.equal(idleState(row({ lastLogin: old, lastWrite: old }), { now: NOW, months: 6 }).idle, true);
  assert.equal(idleState(row({ lastLogin: old }), { now: NOW, months: 6 }).idle, false); // 数据近期还在改
  assert.equal(idleState(row({ lastWrite: old }), { now: NOW, months: 6 }).idle, false); // 最近还登录过
  assert.equal(idleState(row({ lastLogin: 0, lastWrite: old }), { now: NOW, months: 6 }).idle, true); // 从没登录
  assert.equal(idleState(row({ account: "none", lastLogin: null, lastWrite: old }), { now: NOW, months: 6 }).idle, true); // 已无账号
  assert.equal(idleState(row({ account: "system", lastLogin: null, lastWrite: old }), { now: NOW, months: 6 }).idle, false);
  assert.equal(idleState(row({ lastLogin: old, lastWrite: null }), { now: NOW, months: 6 }).idle, false); // 修改时间未知
  assert.equal(idleState(row({ lastLogin: NOW_S - 120 * DAY, lastWrite: NOW_S - 120 * DAY }), { now: NOW, months: 3 }).idle, true);
  assert.equal(idleState(row({ lastLogin: NOW_S - 120 * DAY, lastWrite: NOW_S - 120 * DAY }), { now: NOW, months: 6 }).idle, false);
  const s = idleSummary({ used: 1000 * GIB, rows: [row({ bytes: 300 * GIB, lastLogin: old, lastWrite: old }), row({ uid: 2, bytes: 700 * GIB })] }, { now: NOW, months: 6 });
  assert.deepEqual([s.count, s.bytes, s.share, s.writeKnown], [1, 300 * GIB, 0.3, true]);
  // 占用不到 1 GiB：不标、不计入合计
  assert.equal(idleState(row({ bytes: GIB - 1, lastLogin: old, lastWrite: old }), { now: NOW, months: 6 }).idle, false);
  assert.equal(idleState(row({ bytes: GIB, lastLogin: old, lastWrite: old }), { now: NOW, months: 6 }).idle, true);
  const tiny = idleSummary({ used: 1000 * GIB, rows: [row({ bytes: 1024, lastLogin: old, lastWrite: old })] }, { now: NOW, months: 6 });
  assert.equal(tiny.count, 0);
});

test("旧登录记录与近期作业/会话分列；当前或已保存的近期观测排除疑似不活跃", () => {
  const old = NOW_S - 400 * DAY;
  const activity = { active: true, sshOnline: true, runningJobs: 2, checkedAt: NOW - 1000, expiresAt: NOW + 149000, lastObservedAt: NOW - 1000 };
  const active = row({ name: "active-student", lastLogin: old, lastWrite: old, activity });
  assert.equal(idleState(active, { now: NOW }).idle, false);
  assert.equal(idleState({ ...active, activity: { ...activity, active: false } }, { now: NOW }).idle, false);
  assert.equal(idleState({ ...active, activity: { lastObservedAt: NOW - 400 * DAY * 1000 } }, { now: NOW }).idle, true);
  const html = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget([active])] }, { now: NOW });
  assert.match(html, /系统登录记录/);
  assert.match(html, /2 项作业运行中/);
  assert.match(html, /SSH 在线/);
  assert.doesNotMatch(html, /data-idle="true"/);
  assert.match(html, /13 个月前/);
  const stale = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget([active])] }, { now: NOW + 151000 });
  assert.doesNotMatch(stale, /2 项作业运行中|SSH 在线/);
  assert.match(stale, /观测到活动/);
  const empty = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget([row({ lastLogin: 0 })])] }, { now: NOW });
  assert.match(empty, /无记录/);
  assert.doesNotMatch(empty, />从没登录</);
});

test("系统登录记录提示使用北京时间，不随宿主时区跨日", () => {
  const at = Date.UTC(2026, 10, 10, 20) / 1000;
  const html = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget([row({ lastLogin: at })])] }, { now: Date.UTC(2026, 10, 11, 8) });
  assert.match(html, /2026-11-11（北京时间，lastlog 记录/);
});

const usersTarget = (rows, extra = {}) => target({ users: [{ mount: "/public", source: "inode", at: NOW_S, used: 1000, size: 2000, iused: 5, rows, inodeScan: { ok: true, fs: {} } }], ...extra });

test("按用户：不活跃的行加紫色标记与标签，时长切换与「只看不活跃」，默认只列前 5 项可展开", () => {
  const old = NOW_S - 400 * DAY;
  const rows = Array.from({ length: 8 }, (_, i) => row({ uid: 100 + i, name: `u${i}`, bytes: (1000 - i * 10) * GIB, share: 0.1, ...(i === 1 ? { lastLogin: old, lastWrite: old } : {}) }));
  const html = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget(rows)] }, { now: NOW, activity: { months: 6, only: false } });
  assert.equal((html.match(/<tr data-idle="true"/g) || []).length, 1);
  assert.match(html, /<span class="sa-idle-tag">疑似不活跃<\/span>/);
  assert.match(html, /data-sa-idle-months="6" aria-pressed="true"/);
  assert.match(html, /不活跃 1 位，共占/);
  assert.equal((html.match(/<td class="sa-rank">/g) || []).length, 5);
  assert.match(html, /data-sa-fold="users:master:\/public" aria-expanded="false">展开全部（8 项）/);
  const open = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget(rows)] }, { now: NOW, activity: { months: 6, only: false }, fold: { open: new Set(["users:master:/public"]) } });
  assert.equal((open.match(/<td class="sa-rank">/g) || []).length, 8);
  const only = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget(rows)] }, { now: NOW, activity: { months: 6, only: true } });
  assert.equal((only.match(/<td class="sa-rank">/g) || []).length, 1);
  assert.match(only, /<td class="sa-rank">2<\/td>/); // 保留原排名
  const unknown = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget(rows.map((r) => ({ ...r, lastWrite: null })))] }, { now: NOW });
  assert.match(unknown, /重新「按用户统计」一次/);
});

test("多台机器：勾选独立节点账号，同时分组展示", () => {
  const a = target();
  const b = target({ id: "node04", label: "node04", host: "n4", info: { ...target().info, mounts: [{ mount: "/mnt/data1", size: 100, used: 30, avail: 70, inodes: 1, iused: 1 }] }, users: [] });
  const html = buildOverviewHtml({ key: { exists: true }, targets: [a, b] }, { now: NOW, selected: ["master", "node04"] });
  assert.match(html, /data-sa-target-tab="master" checked/);
  assert.match(html, /data-sa-target-tab="node04" checked/);
  assert.match(html, /<span class="sa-tab-pct" data-level="crit">93%<\/span>/);
  assert.equal((html.match(/<section class="sa-node" /g) || []).length, 2, "左栏按节点分组");
  assert.match(html, /data-sa-disk="node04:\/mnt\/data1"/);
});

test("主从布局：左栏列出全部磁盘，右栏只画选中那块盘的详情；默认最满的盘，页签可切换", () => {
  const mk = (mount, used) => ({ mount, source: "scan", at: NOW_S, used, size: 2000, iused: 5, rows: [row({ name: `top-${mount}`, bytes: used })] });
  const info = { ...target().info, mounts: [
    { mount: "/mnt/a", size: 2000, used: 100, avail: 1900, inodes: 10, iused: 5 },
    { mount: "/mnt/b", size: 2000, used: 900, avail: 1100, inodes: 10, iused: 5 },
  ] };
  const t = target({ info, users: [mk("/mnt/a", 100), mk("/mnt/b", 900)] });
  const html = buildOverviewHtml({ key: { exists: true }, targets: [t] }, { now: NOW });
  assert.equal((html.match(/<table class="sa-table sa-ranked">/g) || []).length, 1, "只画一块盘的名单");
  assert.match(html, /data-sa-disk="master:\/mnt\/b" aria-pressed="true"/);
  assert.match(html, /data-sa-anchor="disk:master:\/mnt\/b"/);
  assert.match(html, /top-\/mnt\/b/);
  // 左栏按占用从高到低
  const order = [...html.matchAll(/class="sa-disk-row"[^>]*data-sa-disk="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["master:/mnt/b", "master:/mnt/a"]);
  const a = buildOverviewHtml({ key: { exists: true }, targets: [t] }, { now: NOW, disk: "master:/mnt/a" });
  assert.match(a, /data-sa-disk="master:\/mnt\/a" aria-pressed="true"/);
  assert.match(a, /top-\/mnt\/a/);
  assert.doesNotMatch(a, /<td class="sa-name">[^<]*<span[^>]*><\/span>top-\/mnt\/b/);
  // 选中的盘不在所选节点里：退回最满的
  assert.match(buildOverviewHtml({ key: { exists: true }, targets: [t] }, { now: NOW, disk: "gone:/x" }), /data-sa-disk="master:\/mnt\/b" aria-pressed="true"/);
  // 页签：三个都画出来，只显示选中的
  const roots = buildOverviewHtml({ key: { exists: true }, targets: [t] }, { now: NOW, pane: "roots" });
  assert.match(roots, /data-sa-pane="roots" aria-selected="true"/);
  assert.match(roots, /data-pane="users" hidden/);
  assert.match(roots, /data-pane="roots">/);
  assert.match(roots, /data-sa-scan="master" data-root="\/public"/);
});

test("总览：所选节点合计、容量条按占用排序并可跳到对应的盘；取消勾选的节点不计入", () => {
  const a = target();
  const b = target({ id: "node04", label: "node04", host: "n4", info: { ...target().info, mounts: [
    { mount: "/mnt/data1", size: 100, used: 30, avail: 70, inodes: 10, iused: 1 },
    { mount: "/mnt/data2", size: 100, used: 86, avail: 14, inodes: 10, iused: 2 },
  ] }, users: [] });
  const html = buildOverviewHtml({ key: { exists: true }, targets: [a, b] }, { now: NOW, selected: ["master", "node04"] });
  const order = [...html.matchAll(/class="sa-disk-row"[^>]*data-sa-disk="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["master:/public", "node04:/mnt/data2", "node04:/mnt/data1"]);
  assert.match(html, /<span class="sa-hero-value">\d+%<\/span>/);
  assert.match(html, /≥ 80% 的盘<\/span><span class="sa-kpi-value">2 块/);
  const only = buildOverviewHtml({ key: { exists: true }, targets: [a, b] }, { now: NOW, selected: ["node04"] });
  assert.doesNotMatch(only, /data-sa-disk="master:/);
  assert.doesNotMatch(only, /data-sa-anchor="target:master"/);
});

test("数据冷热：按最后修改时间分档，超过所选时长的几档标为冷数据并合计", () => {
  const rows = [
    row({ uid: 1, name: "fresh", bytes: 10 * GIB, lastWrite: NOW_S - 5 * DAY }),
    row({ uid: 2, name: "mid", bytes: 20 * GIB, lastWrite: NOW_S - 100 * DAY }),
    row({ uid: 3, name: "cold", bytes: 40 * GIB, lastWrite: NOW_S - 400 * DAY }),
    row({ uid: 4, name: "zero", bytes: 5 * GIB, lastWrite: 0 }),
  ];
  const html = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget(rows)] }, { now: NOW, activity: { months: 6, only: false } });
  assert.match(html, /class="sa-cold"/);
  assert.equal((html.match(/<li class="sa-cold-row" data-cold="true"/g) || []).length, 2, "6–12 个月与 1 年以上");
  assert.match(html, /<b>45 GiB<\/b> 超过 6 个月未修改/);
  const three = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget(rows)] }, { now: NOW, activity: { months: 3, only: false } });
  assert.match(three, /<b>65 GiB<\/b> 超过 3 个月未修改/);
  const unknown = buildOverviewHtml({ key: { exists: true }, targets: [usersTarget(rows.map((r) => ({ ...r, lastWrite: null })))] }, { now: NOW });
  assert.doesNotMatch(unknown, /class="sa-cold"/, "没有修改时间时不画冷热图");
});

test("总览与目录浏览：剔除已删除账号，展示冷存储分层、物理版图、磁盘矩阵与子目录扫描来源", () => {
  const TB = 1024 ** 4;
  const master = target({
    roots: ["/public", "/data/user_data"],
    coldMounts: ["/data"],
    info: {
      mounts: [
        { mount: "/public", size: 48 * TB, used: 44 * TB, avail: 2 * TB, inodes: 1000, iused: 500, fs: "ext4" },
        { mount: "/data", size: 57 * TB, used: 39 * TB, avail: 18 * TB, inodes: 1000, iused: 200, fs: "nfs4", tier: "cold" },
      ],
      roots: [],
    },
    users: [
      {
        mount: "/public", source: "inode", at: NOW_S, used: 44 * TB, size: 48 * TB, iused: 500,
        rows: [
          row({ uid: 1001, name: "alice", bytes: 20 * TB, share: 0.45 }),
          row({ uid: 100006, name: null, account: "none", bytes: 5 * TB, share: 0.11 }),
        ],
      },
      {
        mount: "/data", tier: "cold", source: "scan", scanRoot: "/data/user_data", at: NOW_S, used: 39 * TB, size: 57 * TB, iused: 200,
        rows: [
          row({ uid: 1002, name: "bob", bytes: 15 * TB, share: 0.38 }),
          row({ uid: 1022, name: "mwb", account: "none", bytes: 4 * TB, share: 0.1 }),
        ],
      },
    ],
  });
  const html = buildOverviewHtml(
    { key: { exists: true }, setup: { id: "master", coldMounts: "/data" }, targets: [master] },
    { now: NOW, disk: "master:/data" },
  );
  assert.match(html, /sa-tier-strip/);
  assert.match(html, /sa-fp-bar/);
  assert.match(html, /class="sa-disk-row"[^>]*data-tier="cold"/);
  assert.match(html, /<section class="sa-detail" data-sa-anchor="disk:master:\/data" data-tier="cold">/);
  assert.match(html, /目录扫描 \/data\/user_data/);
  assert.match(html, /name="coldMounts" value="\/data"/);
  assert.match(html, /bob/);
  assert.doesNotMatch(html, /uid 100006/);
  assert.doesNotMatch(html, /mwb/);
  const pub = buildOverviewHtml({ key: { exists: true }, targets: [master] }, { now: NOW, disk: "master:/public" });
  assert.match(pub, /alice/);
  assert.doesNotMatch(pub, /uid 100006/);

  const browser = buildBrowserHtml({
    path: "/data/user_data",
    crumbs: [{ name: "/data/user_data", rel: "" }],
    node: { blocks: 1000, size: 1000, files: 10, dirs: 2 },
    job: { endedAt: NOW_S, partial: false },
    children: [],
    top: [],
    owners: [
      { uid: 1002, name: "bob", account: "user", bytes: 800, files: 8, share: 0.8 },
      { uid: 1022, name: "mwb", account: "none", bytes: 200, files: 2, share: 0.2 },
    ],
  }, { now: NOW });
  assert.match(browser, /bob/);
  assert.doesNotMatch(browser, /mwb/);
});
