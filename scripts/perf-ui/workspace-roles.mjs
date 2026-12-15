// 隔离工作台验收：真实 DOM / 控制器，虚构的监控样本，不接生产配置。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withBench } from "./harness.mjs";
import { TEAM_BENCH_CONFIG, teamOverview } from "./team-fixture.mjs";

const output = path.resolve(process.argv[2] || "dist/workspace-roles");
fs.mkdirSync(output, { recursive: true });
const teamConfig = { ...TEAM_BENCH_CONFIG, servers: [
  { ...TEAM_BENCH_CONFIG.servers[0], name: "主集群", host: "main.example" },
  { id: "node-02", name: "计算节点 02", host: "n02.example", tunnel: false },
  { id: "node-03", name: "计算节点 03", host: "n03.example", tunnel: false },
] };

await withBench(process.cwd(), null, async ({ send, evaluate, waitFor, url, sleep, errors }) => {
  const resize = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  const capture = async (name) => {
    await sleep(550);
    const overflow = await evaluate("document.documentElement.scrollWidth - innerWidth");
    assert.ok(overflow < 2, `${name} overflow: ${overflow}`);
    fs.writeFileSync(path.join(output, `${name}.png`), Buffer.from((await send("Page.captureScreenshot")).data, "base64"));
  };
  const ready = async (expr) => assert.notEqual(await waitFor(expr, 5000), null, expr);
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    localStorage.setItem('consoleView', 'team');
    localStorage.setItem('consoleTeamAdmin', '1');
    localStorage.setItem('console-theme', 'light');
    window.stream = null;
    window.EventSource = class extends EventTarget {
      constructor() { super(); window.stream = this; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      close() {}
    };
    window.pushRole = isAdmin => {
      window.admin = isAdmin;
      const lite = {teamAdmin:{isAdmin, sshUser:isAdmin?'admin':'lin'}};
      stream.dispatchEvent(new MessageEvent('status',{data:JSON.stringify({lite})}));
    };
    const $ = id => document.getElementById(id);
    window.adminVisible = () => ['tab-team','tab-storage','adminGroupLabel','view-team','view-storage','resDiskStorage'].some(id => $(id)?.getClientRects().length);
    window.teamReads = 0;
    const origFetch = window.fetch;
    window.fetch = async (input, opts) => {
      const api = new URL(input.url || input, location.href).pathname;
      if (api === '/api/team/overview') { window.teamReads++; return Response.json(${JSON.stringify({ ...teamOverview(16), serverName: "主集群" })}); }
      if (api === '/api/egress/usage') return Response.json({recording:true,targets:['api.openai.com','api.anthropic.com','github.com'].map((target,i)=>({target, connections: 84-i*30, down: (3-i)*4200000, recentUp: 63000})), totals:{connections:162}});
      if (api === '/api/brief') return Response.json({generatedAt:Date.now(),headline:{tone:'ok',lead:'连接稳定。',text:'今天没有发生断线，所有作业运行正常。'},stats:[{label:'隧道',value:'0',unit:'次断线',sub:'可用率 100%',view:'stability'},{label:'用量',value:'1.8M',unit:'Token',sub:'126 次请求',view:'usage'},{label:'我的作业',value:'6',unit:'个',sub:'2 个运行中',view:'servers'}],notes:[{key:'disk',tone:'info',link:'servers',text:'计算节点 02 的磁盘使用率为 82%。'}]});
      const res = await origFetch(input,opts);
      if (api !== '/api/status') return res;
      const s = await res.json();
      if (!window.firstStatus) {
        window.firstStatus = true;
        await new Promise(resolve => {window.releaseStatus=resolve;});
      }
      s.teamAdmin={isAdmin:!!window.admin,sshUser:window.admin?'admin':'lin'};
      Object.assign(s,{health:'ready',shouldBeRunning:true,tunnelUp:true,supervisorUp:true,remotePortOpen:true,localProxyUp:true,onboarding:'ready',onboardingGuide:null,egressHealth:{state:'ok',mode:'direct'}});
      s.summary.transport.state='connected';
      s.layers.tunnels={'fixture-server':{tunnelUp:true,remotePortOpen:true,level:'ok'}};
      s.layers.agents={};
      s.agentsOverview=[{id:'codex',name:'Codex',health:'ready'},{id:'claude',name:'Claude Code',health:'ready'}];
      s.serversBrief=Object.fromEntries(${JSON.stringify(teamConfig.servers)}.map(({id,name},i)=>[id,{name,ok:true,cpu:[24,68,46][i],ram:[38,51,67][i],disk:[56,82,34][i]}]));
      return Response.json(s);
    };
  ` });
  await resize(1280, 850);
  await send("Page.navigate", { url });
  await ready("window.releaseStatus");
  assert.equal(await evaluate("adminVisible()"), false, "旧记录不得预显示管理入口或管理页");
  await evaluate("releaseStatus()");
  await ready(`window.stream && document.querySelector('#view-overview.active') && document.querySelector('#workspaceRole').textContent==='成员'`);
  await evaluate(`document.querySelector('#dlgOnboarding')?.close()`);
  await sleep(800);
  await capture("member");
  assert.equal(await evaluate("adminVisible() || teamReads>0"), false);
  await evaluate(`document.querySelector('#cmdPaletteBtn').click(); pushRole(true)`);
  await ready(`document.querySelector('#cmdList').textContent.includes('存储管理') && adminVisible()`);
  await evaluate(`pushRole(false)`);
  await ready(`!adminVisible() && !/团队管理|存储管理/.test(document.querySelector('#cmdList').textContent)`);
  await evaluate(`document.querySelector('#dlgCommandPalette').close(); pushRole(true)`);
  await ready(`adminVisible()`);
  await capture("admin");
  await evaluate(`document.body.dataset.theme='dark'`);
  await capture("dark");
  await evaluate(`document.getElementById('tab-team').click()`);
  await ready(`document.querySelector('#teamAdminList [data-tm-member]')`);
  await capture("team");
  await evaluate(`document.querySelector('#teamAdminAddMemberBtn').click()`);
  await ready(`document.querySelector('#dlgTeamMember').open`);
  await evaluate(`pushRole(false)`);
  await ready(`!adminVisible() && !document.querySelector('#dlgTeamMember').open && document.querySelector('#view-overview.active')`);
  await evaluate(`document.body.dataset.theme='light'`);
  for (const width of [1024, 520, 390]) {
    await resize(width, 820);
    await capture(`member-${width}`);
  }
  assert.deepEqual(errors, []);
  console.log("工作台：旧记录、角色变化、搜索、弹窗、窄窗与桌面布局通过");
}, { teamConfig });
