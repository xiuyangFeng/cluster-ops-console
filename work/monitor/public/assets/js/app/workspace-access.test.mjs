import assert from "node:assert/strict";
import test from "node:test";
import { fakeDocument, fakeElement, spy } from "./test-support.mjs";
import { createViewTabs, VIEWS } from "./view-tabs.js";
import { ADMIN_VIEWS, createWorkspaceAccess, isWorkspaceAdmin } from "./workspace-access.js";

const admin = { activeServerId: "a", teamAdmin: { isAdmin: true, sshUser: "kai" } };
const member = { activeServerId: "b", teamAdmin: { isAdmin: false, sshUser: "lin" } };
function setup(saved) {
  const tabs = VIEWS.map((view) => fakeElement({ dataset: { view } }));
  const elements = Object.fromEntries(["adminGroupLabel", "workspaceAccount", "workspaceInitial", "workspaceRole", "workspaceUser",
    ...VIEWS.map((view) => `view-${view}`)].map((id) => [id, fakeElement()]));
  const doc = fakeDocument(elements, { ".view-tab": tabs, "[data-goto-view]": [] });
  const viewTabs = createViewTabs({ doc, storage: { getItem: () => saved, setItem() {} } });
  const onIdentityChange = spy();
  const { sync } = createWorkspaceAccess({ doc, viewTabs, onIdentityChange });
  return { elements, tabs, viewTabs, onIdentityChange, sync };
}

test("未确认身份、首包失败和成员都不能恢复或跳到管理页", () => {
  for (const saved of ADMIN_VIEWS) {
    const { elements, tabs, viewTabs, sync } = setup(saved);
    sync(null);
    viewTabs.initViewTabs();
    assert.equal(viewTabs.isViewVisible("overview"), true);
    for (const status of [null, {}, member, { teamAdmin: { isAdmin: true } }, { activeServerId: "a", teamAdmin: { isAdmin: "false" } }]) {
      assert.equal(isWorkspaceAdmin(status), false);
      sync(status);
      viewTabs.switchView(saved);
      assert.ok(elements.adminGroupLabel.hidden && tabs.slice(-2).every((tab) => tab.hidden));
      assert.equal(viewTabs.isViewVisible(saved), false);
    }
  }
});

test("管理员可恢复管理页，转为成员后退回概览，保留模块隐藏偏好并跳过管理快捷键", async () => {
  const { elements, tabs, viewTabs, sync, onIdentityChange } = setup("storage");
  sync(admin, ["usage"]);
  viewTabs.initViewTabs();
  assert.equal(viewTabs.isViewVisible("storage"), true);
  assert.equal(elements.workspaceRole.textContent, "管理员");
  assert.ok(!elements.adminGroupLabel.hidden && tabs.slice(-2).every((tab) => !tab.hidden));
  sync({ ...admin });
  assert.equal(onIdentityChange.calls.length, 1);
  sync(member);
  assert.equal(onIdentityChange.calls.length, 2);
  const hiddenViews = new Set(["usage", "team", "storage"]);
  assert.ok(elements.adminGroupLabel.hidden && tabs.filter((tab) => hiddenViews.has(tab.dataset.view)).every((tab) => tab.hidden));
  assert.equal(viewTabs.isViewVisible("overview"), true);
  assert.equal(elements.workspaceUser.textContent, "lin");
  assert.equal(elements.workspaceRole.textContent, "成员");
  await tabs[0].dispatch("keydown", { key: "End" });
  assert.equal(viewTabs.isViewVisible("diagnostics"), true);
});
