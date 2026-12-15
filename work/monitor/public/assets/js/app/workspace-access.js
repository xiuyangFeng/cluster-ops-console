// 身份只认当前连接的服务端结果。未确认时仍可使用公共页面，但不恢复管理页。
export const ADMIN_VIEWS = Object.freeze(["team", "storage"]);

export function isWorkspaceAdmin(status) {
  return Boolean(status?.activeServerId) && status.teamAdmin?.isAdmin === true;
}

export function createWorkspaceAccess({ doc, viewTabs, onIdentityChange }) {
  let hidden = [];
  let previous = null;
  const el = (id) => doc.getElementById(id);

  function sync(status, panelViews = hidden) {
    const admin = isWorkspaceAdmin(status);
    const server = status?.activeServerId || "";
    const user = status?.teamAdmin?.sshUser || "";
    const role = admin ? "管理员" : server && status?.teamAdmin?.isAdmin === false && user ? "成员" : "";
    const changed = !previous || previous.server !== server || previous.user !== user || previous.role !== role;
    if (hidden !== panelViews || previous?.admin !== admin) {
      hidden = panelViews;
      viewTabs.setHiddenViews(admin ? hidden : [...hidden, ...ADMIN_VIEWS]);
      const group = el("adminGroupLabel");
      if (group) group.hidden = !admin || ADMIN_VIEWS.every((view) => hidden.includes(view));
    }
    if (!changed) return;
    previous = { server, user, role, admin };
    const account = el("workspaceAccount");
    if (account) {
      account.hidden = !role;
      account.dataset.admin = String(admin);
      account.title = [user, role].filter(Boolean).join(" · ");
      el("workspaceUser").textContent = user;
      el("workspaceRole").textContent = role;
      el("workspaceInitial").textContent = Array.from(user || role)[0]?.toUpperCase() || "";
    }
    onIdentityChange?.(status);
  }
  return { sync };
}
