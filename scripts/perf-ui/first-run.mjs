// 真实页面与隔离的接入服务；固定推送节奏，统计向导背后的工作，不采集用户数据。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withBench } from "./harness.mjs";

const output = path.resolve(process.argv[2] || "dist/first-run");
fs.mkdirSync(output, { recursive: true });
const teamConfig = { activeServerId: "server-01", agents: [{ id: "codex", kind: "codex" }],
  servers: [{ id: "server-01", name: "计算集群", host: "cluster-fixture", sshPort: 22, tunnel: false }] };

await withBench(process.cwd(), null, async ({ send, evaluate, waitFor, url, errors, sleep }) => {
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.reads = 0;
    const originalFetch = window.fetch;
    window.fetch = (input, options) => {
      if (new URL(input.url || input, location.href).pathname === '/api/status') window.reads++;
      return originalFetch(input, options);
    };
    window.EventSource = class extends EventTarget {
      constructor() { super(); window.stream = this; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      close() {}
    };
  ` });
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url });
  assert.notEqual(await waitFor(`window.stream && document.querySelector('#dlgOnboarding[open] [data-ob-form=start]')`), null);
  const shot = async name => fs.writeFileSync(path.join(output, `${name}.png`), Buffer.from((await send("Page.captureScreenshot")).data, "base64"));
  await sleep(650);
  await shot("start");
  const result = await evaluate(`(async () => {
    let mutations = 0;
    const observer = new MutationObserver(entries => { mutations += entries.length; });
    observer.observe(document.querySelector('nav.sidebar-nav'), { subtree:true, attributes:true, childList:true });
    for (let i = 0; i < 60; i++) {
      stream.dispatchEvent(new MessageEvent('status', { data:JSON.stringify({lite:{updatedAt:new Date().toISOString()}}) }));
      await new Promise(requestAnimationFrame);
    }
    observer.disconnect();
    await new Promise(r => setTimeout(r, 3200));
    return { pushes:60, navMutations:mutations, statusReads:window.reads };
  })()`);
  console.log(result);
  assert.equal(result.navMutations, 0);
  assert.equal(result.statusReads, 1);
  await evaluate('document.getElementById("onboardingLater").click()');
  await sleep(600);
  await shot("workspace");
  await evaluate('document.getElementById("workspaceTourBtn").click()');
  assert.notEqual(await waitFor('document.getElementById("workspaceTour").open'), null);
  await evaluate('document.getElementById("tourNext").click()');
  assert.equal(await evaluate('document.querySelector(".view.active").id'), "view-servers");
  await sleep(440);
  await shot("tour");
  await evaluate('document.getElementById("tourSkip").click()');
  assert.notEqual(await waitFor('document.querySelector(".view.active").id === "view-overview"'), null);
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 660, deviceScaleFactor: 1, mobile: false });
  await evaluate(`document.body.dataset.theme = "light"; document.querySelector("[data-onboarding-open]").click()`);
  assert.notEqual(await waitFor(`document.querySelector('#dlgOnboarding[open] [data-ob-form=start]')`), null);
  assert.equal(await evaluate(`document.querySelector('.ob-body').scrollWidth - document.querySelector('.ob-body').clientWidth`), 0);
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".ob-purpose")).animationName'), "none");
  await shot("narrow");
  assert.deepEqual(errors, []);
}, { teamConfig });
