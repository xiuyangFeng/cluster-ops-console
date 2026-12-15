import { advice, clusterResult, recoveryAction, reportHtml, stagesHtml } from "../render/access-check.js";

export function guideScope(guide, fields) {
  if (!guide?.form?.hostName) return "local";
  if (fields?.hostName && (fields.hostName.value.trim() !== guide.form.hostName ||
    Number(fields.sshPort?.value) !== Number(guide.form.sshPort))) return "local";
  return "guide";
}

export function createAccessCheckUi({ doc, postJson, getStatus, onboardingGuide, probeNow, requestScopedRestart, viewTabs }) {
  const $ = (id) => doc.getElementById(id);
  const dialog = $("dlgAccessCheck");
  const home = $("accessCheckHome");
  const toggle = $("accessCheckToggle");
  const summary = $("accessCheckSummary");
  const content = $("accessCheckContent");
  const modalBody = content.parentElement;
  const idleText = summary.textContent;
  let inline = false;
  const visible = () => inline || dialog.open;
  const body = $("accessCheckReport");
  const settings = $("accessCheckSettings");
  const again = $("accessCheckAgain");
  const primary = $("accessCheckAction");
  const api = doc.defaultView?.electronAPI;
  let seq = 0;
  let context = null;
  let report = null;
  let action = null;
  let expectReturn = false;

  function current(guideMode) {
    if (guideMode) {
      const guide = onboardingGuide.getState().guide;
      const scope = guideScope(guide, $("onboardingStartForm")?.elements);
      return { guide, scope, serverId: guide?.server?.id, name: guide?.server?.name };
    }
    const status = getStatus();
    return { scope: "active", serverId: status?.activeServerId, name: status?.activeServer?.name,
      revision: status?.summary?.context?.configRevision };
  }

  function sameContext() {
    if (!context) return false;
    const next = current(context.scope !== "active");
    return next.scope === context.scope && next.serverId === context.serverId && next.guide === context.guide && next.revision === context.revision;
  }

  function notice(message) {
    seq++;
    report = action = null;
    primary.hidden = settings.hidden = true;
    again.disabled = false;
    body.removeAttribute("aria-busy");
    if (inline) {
      summary.hidden = false;
      summary.textContent = "检测未完成";
    }
    body.textContent = message;
  }

  function onStatus() {
    if (!visible() || !context) return;
    if (!sameContext()) {
      context = null;
      notice("连接已改变，请重新检测。");
      return;
    }
    if (!report) return;
    const next = recoveryAction(report, getStatus(), context.guide);
    if (action !== undefined && action?.kind === next?.kind) return;
    action = next;
    primary.hidden = !action;
    primary.textContent = action?.label || "";
    if (inline) {
      summary.hidden = false;
      summary.textContent = advice(report)[0];
    }
    body.innerHTML = reportHtml(report, action, api?.platform || context.guide?.platform, inline);
  }

  function progress(stage, facts) {
    summary.hidden = false;
    summary.textContent = { local: "正在检查本机网络", entry: "正在连接集群入口", cluster: "正在读取集群状态" }[stage];
    body.innerHTML = stagesHtml(facts, stage);
  }

  async function inspectHome(check, valid, serverId) {
    progress("local");
    const local = await check("local");
    if (!valid(local)) return null;
    if (local.network === "offline") return { ...local, entry: "offline" };
    const facts = { network: local.network, proxy: local.proxy };
    progress("entry", facts);
    const result = await check("entry");
    if (!valid(result)) return null;
    const entry = { ...result, proxy: local.proxy };
    if (!["ready", "jump"].includes(entry.entry)) return entry;
    progress("cluster", entry);
    if (entry.simulated) return { ...entry, cluster: "ok" };
    // 复用工作台只读采集。结果只保留类别，不把远端输出带进提示。
    let sample;
    try {
      const id = encodeURIComponent(`collect:slow:${serverId}`);
      sample = (await postJson(`/api/probe/${id}/run`, {}, { timeoutMs: 30000 }))?.result;
    } catch { /* 检测请求失败不能推断为集群宕机 */ }
    if (!valid(entry)) return null;
    const observed = sample?.context;
    if ((observed?.serverId && observed.serverId !== serverId) ||
        (observed?.configRevision && context.revision && observed.configRevision !== context.revision)) {
      notice("连接已改变，请重新检测。");
      return null;
    }
    return { ...entry, cluster: clusterResult(sample) };
  }

  async function run() {
    const mine = ++seq;
    report = null;
    action = undefined;
    expectReturn = false;
    context = current(Boolean($("dlgOnboarding")?.open));
    const { scope, serverId, name } = context;
    $("accessCheckTarget").textContent = scope === "local" ? "本机网络" : name || serverId || "";
    if (!serverId) return notice("还没有选中连接。请先打开接入引导或选择一台服务器。");
    primary.hidden = settings.hidden = true;
    again.disabled = true;
    if (!inline) {
      body.setAttribute("aria-busy", "true");
      body.textContent = scope === "local" ? "正在检查本机网络和代理…" : "正在检查本机网络、代理和集群入口…";
    }
    const check = (part) => postJson("/api/onboarding/access-check", { scope: part, serverId }, { timeoutMs: 9000 });
    const valid = (value) => {
      if (mine !== seq || !visible()) return false;
      if (sameContext() && value?.serverId === serverId) return true;
      notice("连接已改变，请重新检测。");
      return false;
    };
    try {
      const result = inline ? await inspectHome(check, valid, serverId) : await check(scope);
      if (!result || !valid(result)) return;
      report = result;
      body.removeAttribute("aria-busy");
      again.disabled = false;
      settings.hidden = !api?.openNetworkSettings || !["darwin", "win32"].includes(api.platform) || result.simulated || result.entry === "ready";
      onStatus();
    } catch (error) {
      if (mine === seq && visible()) notice(error.status === 409 ? "连接已改变，请重新检测。" : "检测未完成，请确认工作台正在运行后重试。");
    }
  }

  function perform() {
    if (!context || !report || !action || !visible()) return;
    if (!sameContext() || action.kind !== recoveryAction(report, getStatus(), context.guide)?.kind) return run();
    const { serverId } = context;
    const { kind } = action;
    if (inline) collapse();
    else dialog.close();
    if (kind === "retry") return onboardingGuide.retry();
    if (kind === "probe") return probeNow(serverId);
    if (kind === "repair") return requestScopedRestart(serverId);
  }

  function clear() {
    seq++;
    context = report = action = null;
    expectReturn = false;
  }

  function collapse() {
    clear();
    inline = false;
    home.hidden = true;
    modalBody.append(content);
    summary.textContent = idleText;
    summary.hidden = true;
    toggle.textContent = "开始检测";
    toggle.setAttribute("aria-expanded", "false");
  }

  function open() {
    if (dialog.open) return;
    if (!$("dlgOnboarding")?.open && viewTabs) {
      if (!viewTabs.isViewVisible("overview")) viewTabs.switchView("overview");
      if (viewTabs.isViewVisible("overview")) {
        home.append(content);
        home.hidden = false;
        inline = true;
        toggle.textContent = "收起";
        toggle.setAttribute("aria-expanded", "true");
        toggle.scrollIntoView({ block: "nearest" });
      }
    }
    if (!inline || $("dlgOnboarding")?.open) {
      if (inline) collapse();
      dialog.showModal();
    } else if (context && again.disabled) return;
    return run();
  }

  function init() {
    toggle.addEventListener("click", () => inline ? collapse() : open());
    doc.addEventListener("click", (event) => {
      if (event.target.closest?.("[data-access-check]")) open();
    });
    dialog.addEventListener("close", () => {
      if (!visible()) clear();
    });
    primary.addEventListener("click", perform);
    again.addEventListener("click", run);
    settings.addEventListener("click", async () => {
      const mine = seq;
      expectReturn = true;
      const opened = await api.openNetworkSettings().catch(() => false);
      if (!opened && mine === seq) {
        expectReturn = false;
        settings.textContent = "请手动打开网络设置";
        settings.disabled = true;
      }
    });
    doc.defaultView.addEventListener("focus", () => {
      if (visible() && expectReturn) run();
    });
  }

  return { init, onStatus, open, leave: () => { if (inline) collapse(); } };
}
