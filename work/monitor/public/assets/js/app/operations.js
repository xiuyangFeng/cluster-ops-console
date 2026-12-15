import { escapeHtml, formatBytes, formatRelativeTime } from "../store.js";
import { describeJobState, describeReason, formatDuration } from "../render/cluster-model.js";
import { RESOURCE_STALE_MS } from "../render/resources-model.js";
import { moduleEnabled } from "./panels.js";
import { isWorkspaceAdmin } from "./workspace-access.js";

const esc = value => escapeHtml(String(value ?? ""));
const group = job => describeJobState(job.state).group;
const activeLayer = status => status.layers?.resources?.[status.activeServerId];
const ratio = job => job.timeLimitSec > 0 && Number.isFinite(job.elapsedSec)
  ? Math.max(0, Math.min(100, Math.floor(100 * job.elapsedSec / job.timeLimitSec))) : null;

export function queueSummary(layer, user, now) {
  const snap = layer?.slurm;
  if (!user || !snap || snap.state === "absent") return null;
  const jobs = (snap.jobs || []).filter(j => j.user === user);
  const running = jobs.filter(j => group(j) === "running");
  const pending = jobs.filter(j => group(j) === "pending");
  const stale = !snap.checkedAt || now - snap.checkedAt > RESOURCE_STALE_MS || snap.state !== "ok" || layer.level === "error";
  return { jobs, running, pending, stale, truncated: snap.jobsTruncated, at: snap.checkedAt };
}

function jobLine(job) {
  const state = describeJobState(job.state);
  const pct = state.group === "running" ? ratio(job) : null;
  const info = state.group === "pending" ? describeReason(job.reason).text || "待调度" :
    [job.nodeList, Number.isFinite(job.elapsedSec) ? formatDuration(job.elapsedSec) : ""].filter(Boolean).join(" · ");
  return `<div class="ops-job"><span class="ops-state" data-state="${state.group}">${esc(state.label)}</span>
    <strong title="${esc(job.name)}">#${esc(job.id)} · ${esc(job.name)}</strong><span>${esc(info)}</span>
    ${pct == null ? "" : `<span class="ops-time"><progress value="${pct}" max="100" aria-label="已用时限"></progress>已用时限 ${pct}%</span>`}</div>`;
}

export function jobsHtml(layer, user, now, member = false) {
  const summary = queueSummary(layer, user, now);
  if (!summary) return "";
  const { running, pending, jobs, stale, truncated, at } = summary;
  const stamp = at ? formatRelativeTime(at, now) || "刚刚" : "未采样";
  const label = stale ? "上次记录" : "当前队列";
  const focus = [...running.sort((a,b) => (ratio(b) ?? -1) - (ratio(a) ?? -1)), ...pending, ...jobs.filter(j => group(j) === "other")];
  return `<div class="ops-line"><h3>${member ? "成员作业" : "我的作业"}</h3>
    <span class="ops-count">${running.length} 运行 · ${pending.length} 排队</span>
    <span class="ops-meta" data-stale="${stale}">${label} · ${esc(stamp)}${truncated ? " · 部分记录" : ""}</span>
    <button class="text-btn" type="button" data-ops-queue="${member ? esc(user) : ""}">查看队列 →</button></div>
    ${focus.slice(0, member ? 5 : 3).map(jobLine).join("")}`;
}

export function serverRows(status, servers, now, { query = "", order = "default", pinned = new Set() } = {}) {
  const list = (servers || []).filter(s => !s.disabled && s.monitorEnabled !== false &&
    [s.name, s.host, s.id].some(value => String(value || "").toLowerCase().includes(query.trim().toLowerCase())));
  const rank = s => {
    const sample = status.layers?.resources?.[s.id];
    if (sample?.level === "error") return 0;
    return sample?.level === "ok" && now - sample.checkedAt <= RESOURCE_STALE_MS ? 2 : 1;
  };
  list.sort((a,b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)) ||
    (order === "issue" ? rank(a) - rank(b) : order === "name" ? (a.name || a.id).localeCompare(b.name || b.id, "zh-CN", { numeric: true }) : 0));
  if (!list.length) return '<p class="ops-meta">没有匹配的服务器</p>';
  return list.map(s => {
    const sample = status.layers?.resources?.[s.id];
    const current = status.activeServerId === s.id;
    const stale = !sample?.checkedAt || now - sample.checkedAt > RESOURCE_STALE_MS;
    const tone = sample?.level === "error" ? "warn" : stale || sample?.level !== "ok" ? "unknown" : "good";
    const mode = s.tunnel === false ? "仅监控" : "监控与隧道";
    const route = s.sshJumpServerId ? "经跳板" : "直连";
    const stamp = sample?.checkedAt ? formatRelativeTime(sample.checkedAt, now) || "刚刚" : "未采样";
    const pinnedHere = pinned.has(s.id);
    return `<div class="ops-host" data-tone="${tone}" data-current="${current}"><strong><button type="button" class="text-btn ops-pin"
      data-ops-pin="${esc(s.id)}" aria-pressed="${pinnedHere}" title="${pinnedHere ? "取消置顶" : "置顶"}" aria-label="置顶 ${esc(s.name || s.id)}">${pinnedHere ? "★" : "☆"}</button>${esc(s.name || s.host || s.id)}</strong>
      <span>${route} · ${mode}</span><span>${tone === "warn" ? "采集失败" : tone === "good" ? "采集正常" : "待确认"} · ${esc(stamp)}</span>
      <button class="text-btn" type="button" data-ops-server="${esc(s.id)}"${current ? " disabled" : ""}>${current ? "查看中" : "切换查看"}</button>
      <button class="text-btn" type="button" data-ops-check="${esc(s.id)}">${current ? "接入检测" : "切换并检测"}</button></div>`;
  }).join("");
}

export function memberDisks(data, serverId, user) {
  if (!user || !serverId) return [];
  return (data?.targets || []).flatMap(target => {
    if (target.connectionId !== serverId) return [];
    return (target.users || []).flatMap(volume => {
      const row = volume.rows?.find(r => r.name === user && r.account !== "system");
      if (!row) return [];
      return [{ label: target.label, disk: target.id + ":" + volume.mount, mount: volume.scanRoot || volume.mount,
        bytes: row.bytes, files: row.files, at: volume.at }];
    });
  });
}

export function createOperations({ doc, state, panels, viewTabs, serverSwitch, accessCheck, showQueue, settings, dialogs, getJson, storageAdmin, teamRisks }) {
  const $ = id => doc.getElementById(id);
  let lastJobs = "";
  let lastHosts = "";
  let lastAdmin = "";
  let ticket = 0;
  let memberTicket = 0;
  const hostPrefs = { pinned: new Set(), query: "", order: "default" };
  const pinKey = "ops.pinnedServers";
  try {
    const ids = JSON.parse(doc.defaultView.localStorage.getItem(pinKey) || "[]");
    if (Array.isArray(ids)) hostPrefs.pinned = new Set(ids.filter(id => typeof id === "string"));
  } catch { /* 存储不可用时只保存在本次窗口 */ }
  function clearMember() {
    memberTicket++;
    lastAdmin = "";
    update("opsAdminSummary", "");
    const dlg = $("dlgMemberResources");
    if (dlg?.open) dlg.close();
    $("memberResourceTitle").textContent = "成员资源";
    $("memberDisks").textContent = "";
    $("memberJobs").textContent = "";
  }

  async function inspectMember(user) {
    const status = state.getStatus();
    if (!isWorkspaceAdmin(status) || !viewTabs.isViewVisible("team")) return;
    const mine = ++memberTicket;
    const server = status.activeServerId;
    $("memberResourceTitle").textContent = user + " · 成员资源";
    $("memberJobs").innerHTML = !panels.isHidden("servers.cluster") && jobsHtml(activeLayer(status), user, Date.now(), true) || "暂无可用队列记录";
    const disks = $("memberDisks");
    disks.textContent = "正在读取已保存的统计…";
    dialogs.openDialog("dlgMemberResources");
    const valid = () => mine === memberTicket && $("dlgMemberResources").open && isWorkspaceAdmin(state.getStatus()) && state.activeServerId() === server;
    try {
      const data = await getJson("/api/storage-admin");
      if (!valid()) return;
      const matches = memberDisks(data, server, user);
      if (!matches.length) { disks.textContent = "当前连接暂无该成员的属主统计。"; return; }
      disks.innerHTML = matches.map(row => `<div class="ops-line"><strong>${esc(row.label)} · ${esc(row.mount)}</strong>
        <span>${esc(formatBytes(row.bytes))} · ${esc(row.files)} 项</span>
        <span class="ops-meta">${row.at ? esc(formatRelativeTime(row.at * 1000, Date.now()) || "刚刚") : "时间未知"}</span>
        <button type="button" class="text-btn" data-ops-disk="${esc(row.disk)}">查看磁盘 →</button></div>`).join("");
    } catch {
      if (valid()) disks.textContent = "读取失败，请检查管理员权限与存储服务。";
    }
  }
  const update = (id, html) => {
    const node = $(id);
    if (!node) return;
    node.hidden = !html;
    node.innerHTML = html;
  };
  function renderAdmin(status, now) {
    const admin = isWorkspaceAdmin(status);
    const team = admin && teamRisks();
    const disks = admin && storageAdmin.riskSummary();
    const key = JSON.stringify([admin, status.activeServerId, team, disks, Math.floor(now / 60000)]);
    if (key === lastAdmin) return;
    lastAdmin = key;
    const teamText = team ? `${team.count} 人待处理 · ${formatRelativeTime(team.at, now) || "刚刚"}` : "未读取";
    const diskText = disks?.total ? `${disks.count} / ${disks.total} 块盘预警${disks.stale ? " · 历史记录" : ""}` : "未读取";
    update("opsAdminSummary", admin ? `<div class="ops-line"><h3>管理摘要</h3>
      <button type="button" class="text-btn" data-ops-admin="team">团队 · ${esc(teamText)}</button>
      <button type="button" class="text-btn" data-ops-admin="storage">存储 · ${esc(diskText)}</button></div>` : "");
  }
  function render(status, view) {
    if (!status) return;
    const now = Date.now();
    const bucket = Math.floor(now / 30000);
    if (view === "overview") {
      renderAdmin(status, now);
      const layer = activeLayer(status);
      const snap = layer?.slurm;
      const enabled = moduleEnabled(status, "jobs") && !panels.isHidden("servers.cluster");
      const key = [status.activeServerId, enabled, snap?.user, snap?.state, snap?.checkedAt, layer?.level, bucket].join("|");
      if (key === lastJobs) return;
      lastJobs = key;
      update("opsMyJobs", enabled ? jobsHtml(layer, snap?.user, now) : "");
    } else if (view === "servers") {
      const servers = state.getConfig()?.servers || [];
      const key = JSON.stringify([bucket, status.activeServerId, servers.map(s => [s.id, s.name, s.host, s.tunnel, s.sshJumpServerId, s.disabled, s.monitorEnabled,
        status.layers?.resources?.[s.id]?.checkedAt, status.layers?.resources?.[s.id]?.level])]);
      if (key === lastHosts) return;
      lastHosts = key;
      update("opsServerRows", serverRows(status, servers, now, hostPrefs));
    }
  }
  function bind() {
    const refreshHosts = () => {
      lastHosts = "";
      render(state.getStatus(), "servers");
    };
    $("opsServerSearch").addEventListener("input", e => { hostPrefs.query = e.target.value; refreshHosts(); });
    $("opsServerOrder").addEventListener("change", e => { hostPrefs.order = e.target.value; refreshHosts(); });
    $("opsServerRows").addEventListener("click", event => {
      const id = event.target.closest?.("[data-ops-pin]")?.dataset.opsPin;
      if (!id) return;
      const pins = hostPrefs.pinned;
      if (pins.has(id)) pins.delete(id);
      else pins.add(id);
      try { doc.defaultView.localStorage.setItem(pinKey, JSON.stringify([...pins])); } catch {}
      refreshHosts();
      [...$("opsServerRows").querySelectorAll("[data-ops-pin]")].find(b => b.dataset.opsPin === id)?.focus();
    });
    $("opsAdminSummary").addEventListener("click", event => {
      const target = event.target.closest?.("[data-ops-admin]")?.dataset.opsAdmin;
      if (isWorkspaceAdmin(state.getStatus()) && ["team", "storage"].includes(target)) viewTabs.switchView(target);
    });
    $("dlgMemberResources").addEventListener("close", () => { if (!$("dlgMemberResources").open) clearMember(); });
    doc.addEventListener("click", async event => {
      const button = event.target.closest?.("[data-ops-server],[data-ops-check],[data-ops-queue],[data-ops-manage],[data-ops-member],[data-ops-disk]");
      if (!button || button.disabled) return;
      const mine = ++ticket;
      const d = button.dataset;
      if (d.opsMember) return inspectMember(d.opsMember);
      if (d.opsDisk) {
        if (!isWorkspaceAdmin(state.getStatus()) || !$("dlgMemberResources").open) return;
        clearMember();
        viewTabs.switchView("storage");
        if (viewTabs.isViewVisible("storage")) storageAdmin.focusDisk(d.opsDisk);
        return;
      }
      if (d.opsManage != null) {
        dialogs.openDialog("dlgSettings");
        settings.selectCategory("servers");
        return;
      }
      if (d.opsQueue != null) {
        if (d.opsQueue) {
          if (!isWorkspaceAdmin(state.getStatus()) || !$("dlgMemberResources").open) return;
          clearMember();
        }
        return showQueue(d.opsQueue);
      }
      const id = d.opsServer || d.opsCheck;
      if (state.activeServerId() !== id) await serverSwitch.switchActiveServer(id);
      if (mine !== ticket || state.activeServerId() !== id || !viewTabs.isViewVisible("servers")) return;
      if (d.opsCheck) accessCheck.open();
    });
  }
  return { render, bind, clearMember };
}
