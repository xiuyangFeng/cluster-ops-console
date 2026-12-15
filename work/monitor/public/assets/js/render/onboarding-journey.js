import { setAttr, setText } from "../dom-utils.js";
import { guideProgress } from "./onboarding-progress.js";

const stages = [
  ["连接信息", []],
  ["核对服务器", ["hostkey"]],
  ["授权这台电脑", ["key", "authorize", "identity"]],
  ["集群通网", ["port", "tunnel", "egress", "clusterEnv"]],
  ["接入结果", []],
];

// 只投影后端步骤，不按计时器推算进度，也不把跳过的网络检查显示成成功。
export function journeyModel(guide, mode = guide?.form?.mode) {
  const quick = mode === "monitor";
  const p = guideProgress(guide, mode);
  const phase = guide?.phase || "loading";
  const missing = guide?.localReadiness?.configuredIdentityMissing && phase === "done";
  const labels = { win32: "Windows", darwin: "macOS", linux: "Linux" };
  const stageList = stages.filter(([, ids]) => !quick || !ids.includes("tunnel"));
  const index = !guide?.available || phase === "idle" || missing ? 0 : phase === "done" ? stageList.length - 1
    : Math.max(1, stageList.findIndex(([, ids]) => ids.includes(p.step)));
  const state = missing ? "paused" : guide?.openSsh?.installing ? "running" : phase;
  const items = stageList.map(([label, ids], i) => {
    const attention = guide?.steps?.some(s => ids.includes(s.id) && (s.status === "warn" || (s.id === "egress" && s.status === "skipped")));
    const tone = i === index ? state : i > index ? "pending" : attention ? "warn" : "done";
    return { label, tone, current: index === i };
  });
  return { items, state, device: labels[guide?.platform] || "本机", percent: p.percent,
    count: p.total ? `${p.completed} / ${p.total} 项已处理` : "正在准备" };
}

export function createJourney(doc) {
  const get = id => doc.getElementById(id);
  const list = get("onboardingStages");
  let size = 0;
  return (guide, mode) => {
    if (!list) return;
    const model = journeyModel(guide, mode);
    const dlg = get("dlgOnboarding");
    setAttr(dlg, "data-ob-phase", model.state);
    setText(get("onboardingDevice"), `${model.device} · 集群接入`);
    setText(get("onboardingCount"), model.count);
    setAttr(get("onboardingProgress"), "aria-valuenow", String(model.percent));
    setAttr(get("onboardingProgress"), "aria-valuetext", model.count);
    setAttr(get("onboardingFill"), "style", `transform:scaleX(${model.percent / 100})`);
    if (size !== model.items.length) {
      size = model.items.length;
      list.innerHTML = model.items.map(({ label }, i) => `<li><span class="ob-index" aria-hidden="true">${i + 1}</span>${label}</li>`).join("");
    }
    model.items.forEach(({ tone, current }, i) => {
      const row = list.children[i];
      setAttr(row, "data-tone", tone);
      setAttr(row, "aria-current", current ? "step" : "false");
      setText(row.firstElementChild, tone === "done" ? "✓" : ["warn", "failed"].includes(tone) ? "!" : String(i + 1));
    });
  };
}
