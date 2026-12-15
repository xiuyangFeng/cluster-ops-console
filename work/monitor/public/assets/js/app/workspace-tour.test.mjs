import assert from "node:assert/strict";
import test from "node:test";
import { fakeDialog, fakeDocument, fakeElement } from "./test-support.mjs";
import { createViewTabs } from "./view-tabs.js";
import { bindWorkspaceTour } from "./workspace-tour.js";

test("导览不暴露已隐藏视图，退出保留原页，留在此页才记录", async () => {
  const els = { workspaceTour: fakeDialog(), dlgOnboarding: fakeDialog() };
  for (const id of ["workspaceTourBtn", "onboardingTour", "tourTitle", "tourBack", "tourNext", "tourCount", "tourSkip", "tourStay"]) els[id] = fakeElement();
  const tabs = ["overview", "servers", "events", "usage"].map(view => {
    els[`view-${view}`] = fakeElement();
    const tab = fakeElement({ dataset: { view } });
    els[`tab-${view}`] = tab;
    return tab;
  });
  const doc = fakeDocument(els, { ".view-tab": tabs });
  doc.querySelector = () => tabs.find(t => t.getAttribute("aria-selected") === "true");
  let saved = "events";
  const viewTabs = createViewTabs({ doc, storage: { getItem: () => saved, setItem: (_, value) => { saved = value; } } });
  viewTabs.setHiddenViews(["servers"]);
  viewTabs.initViewTabs();
  bindWorkspaceTour({ doc, viewTabs });
  await els.workspaceTourBtn.dispatch("click");
  assert.equal(els.tourCount.textContent, "1 / 3");
  assert.equal(saved, "events");
  await els.tourNext.dispatch("click");
  assert.equal(doc.querySelector().dataset.view, "events");
  await els.tourNext.dispatch("click");
  assert.equal(doc.querySelector().dataset.view, "usage");
  await els.tourSkip.dispatch("click");
  assert.equal(doc.querySelector().dataset.view, "events");
  assert.equal(saved, "events");
  await els.workspaceTourBtn.dispatch("click");
  await els.tourStay.dispatch("click");
  assert.equal(saved, "overview");
});
