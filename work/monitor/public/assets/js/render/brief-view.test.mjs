import assert from "node:assert/strict";
import { test } from "node:test";

import { briefBodyHtml, briefCaption, briefDedupe, briefErrorHtml, briefMissingHtml, isNewNote, previousDay, relativeDayTime } from "./brief-view.js";

const BJ = 8 * 3600_000;
const NOW = Date.UTC(2026, 9, 3, 8, 40) - BJ; // 北京时间 10.3 08:40

test("表头说明：今天带截至与上次查看；归档写全天", () => {
  const brief = { day: "2026-10-03", final: false, generatedAt: NOW };
  assert.equal(briefCaption(brief, { nowMs: NOW, lastViewedAt: Date.UTC(2026, 9, 2, 23, 10) - BJ }), "截至 08:40 · 上次查看 昨天 23:10");
  assert.equal(briefCaption(brief, { nowMs: NOW, lastViewedAt: null }), "截至 08:40");
  assert.equal(briefCaption({ day: "2026-10-01", final: true }, { nowMs: NOW }), "10 月 1 日全天 · 已归档");
  assert.equal(relativeDayTime(Date.UTC(2026, 8, 30, 9, 5) - BJ, NOW), "9 月 30 日 09:05");
  assert.equal(previousDay("2026-10-01"), "2026-09-30");
});

test("「新」只标上次查看之后发生的；持续性状态不标；归档不标", () => {
  const last = NOW - 3600_000;
  assert.equal(isNewNote({ at: NOW - 60_000 }, last), true);
  assert.equal(isNewNote({ at: NOW - 7200_000 }, last), false);
  assert.equal(isNewNote({ at: null }, last), false);
  assert.equal(isNewNote({ at: NOW }, null), false, "第一次打开不标");
  const brief = {
    final: false,
    headline: { tone: "critical", lead: "需要留意。", text: "<script>x</script>" },
    stats: [{ label: "隧道", value: "9", unit: " 次断线", sub: "可用率 97.1%", tone: "critical", view: "stability" }],
    notes: [{ key: "a", tone: "critical", at: NOW - 60_000, link: "stability", text: "阿里云断开中" }, { key: "b", tone: "warn", at: null, link: "servers", text: "磁盘 94%" }],
  };
  const html = briefBodyHtml(brief, { lastViewedAt: last });
  assert.equal((html.match(/bf-new/g) || []).length, 1);
  assert.match(briefBodyHtml({ ...brief, headline: { tone: "ok", lead: "整体平稳。", text: "<script>x</script>" } }), /&lt;script&gt;/, "文案转义");
  assert.match(html, /data-brief-goto="stability"/);
  assert.equal((briefBodyHtml({ ...brief, final: true }, { lastViewedAt: last }).match(/bf-new/g) || []).length, 0);
  assert.match(briefBodyHtml({ ...brief, notes: [] }), /没有需要留意的事/);
});


test("指标格随模块增减：只出现后端给的格子，一格都没有时不留空卡（v2.47）", () => {
  const two = briefBodyHtml({ stats: [{ label: "隧道", value: "2" }, { label: "事件", value: "0" }], notes: [] });
  assert.equal((two.match(/class="bf-stat"/g) || []).length, 2);
  assert.doesNotMatch(briefBodyHtml({ stats: [], notes: [] }), /bf-stats/);
});

test("这一天没有简报：标题写日期；说明归档何时生成与保留天数（来自接口）；今天缺简报不给「回到今天」", () => {
  const html = briefMissingHtml({ day: "2026-09-20", today: "2026-10-03", retentionDays: 31 });
  assert.match(html, /data-tone="neutral"/);
  assert.match(html, /<p class="empty-state-title">9 月 20 日没有简报<\/p>/);
  assert.match(html, /每天的简报在第二天由运行中的工作台定稿归档；第二天工作台没有运行，这一天就不会有归档。归档保留最近 31 天。/);
  assert.match(html, /<button type="button" class="text-btn" data-brief-back="">回到今天<\/button>/);
  assert.doesNotMatch(html, /每 5 分钟/, "归档不是每 5 分钟生成的");
  assert.doesNotMatch(briefMissingHtml({ day: "2026-09-20", today: "2026-10-03" }), /归档保留/, "不知道保留天数就不写");
  const today = briefMissingHtml({ day: "2026-10-03", today: "2026-10-03" });
  assert.match(today, /今天没有简报/);
  assert.doesNotMatch(today, /回到今天/);
  assert.equal(briefBodyHtml(null, { day: "2026-09-20", today: "2026-10-03", retentionDays: 31 }), html);
  assert.match(briefErrorHtml("简报加载失败：<b>x</b>"), /简报加载失败：&lt;b&gt;x&lt;\/b&gt;；每分钟会自动重试。/);
});

test("与相邻面板去重（v2.109）：今天的简报在稳定性 / 事件面板显示时不出隧道格、事件格与未解决事件的留意项；结论句收成胶囊", () => {
  const brief = {
    final: false,
    headline: { tone: "critical", lead: "需要留意。", text: "今天 4 个作业失败；磁盘超阈值 · 主集群。" },
    stats: [
      { key: "tunnel", label: "隧道 · 近 24 小时", value: "0", unit: " 次断线", tone: "ok", view: "stability" },
      { key: "events", label: "事件", value: "0", unit: " 新开", tone: "critical", view: "events" },
      { key: "usage", label: "用量", value: "2632", unit: " 万 Token", tone: "neutral", view: "usage" },
      { key: "jobs", label: "我的作业", value: "4", unit: " 失败", tone: "critical", view: "cluster" },
    ],
    notes: [
      { key: "job:failed", tone: "critical", at: NOW, link: "cluster-history", text: "今天 4 个作业失败" },
      { key: "incident:abc", tone: "critical", at: NOW, link: "events", text: "磁盘超阈值 · 主集群" },
    ],
  };
  assert.deepEqual(briefDedupe(brief, { stability: true, events: true }), { hideStats: ["tunnel", "events"], hideIncidentNotes: true });
  assert.deepEqual(briefDedupe({ ...brief, final: true }, { stability: true, events: true }), { hideStats: [], hideIncidentNotes: false }, "归档不去重");

  const html = briefBodyHtml(brief, { overlap: { stability: true, events: true } });
  assert.match(html, /<div class="bf-stats" data-count="2">/);
  assert.doesNotMatch(html, /data-key="tunnel"|data-key="events"/);
  assert.doesNotMatch(html, /磁盘超阈值/, "未解决事件交给事件面板");
  assert.match(html, /今天 4 个作业失败/);
  assert.doesNotMatch(html, /bf-headline/, "结论句是留意项的复述，不再单独一段");
  assert.match(html, /<h3>值得留意<span class="bf-pill" data-tone="critical">需要留意<\/span><\/h3>/);

  const onlyStability = briefBodyHtml(brief, { overlap: { stability: true, events: false } });
  assert.match(onlyStability, /data-count="3"/);
  assert.match(onlyStability, /磁盘超阈值/);

  const none = briefBodyHtml(brief);
  assert.match(none, /data-count="4"/, "相邻面板都没显示：原样四格");

  // 留意项全被事件面板接走：结论句是唯一的说明，照常显示；空态说清楚事件在下方。
  const onlyIncident = briefBodyHtml({ ...brief, notes: [brief.notes[1]] }, { overlap: { events: true } });
  assert.match(onlyIncident, /<p class="bf-headline" data-tone="critical">/);
  assert.match(onlyIncident, /没有其他需要留意的事；未解决事件见下方。/);

  const calm = briefBodyHtml({ ...brief, headline: { tone: "ok", lead: "整体平稳。", text: "隧道没有断线。" } }, { overlap: { stability: true, events: true } });
  assert.match(calm, /<p class="bf-headline" data-tone="ok"><strong>整体平稳。<\/strong>隧道没有断线。<\/p>/, "平稳 / 积累中的结论句不是复述，照常显示");
});
