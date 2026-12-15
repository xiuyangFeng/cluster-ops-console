import { setText } from "../dom-utils.js";

const stops = [
  ["overview", "概览", "连接状态与数据链路"],
  ["servers", "服务器", "资源负载与作业队列"],
  ["events", "事件", "异常记录与运行日志"],
  ["usage", "用量", "用量趋势与会话明细"],
  ["diagnostics", "诊断中心", "端点探测、体检、时间线与操作日志"],
];

// 只展示用户已有的视图。暂览不写上次打开的页面，只有“留在此页”才切换偏好。
export function bindWorkspaceTour({ doc, viewTabs }) {
  const get = id => doc.getElementById(id);
  const tour = get("workspaceTour");
  let origin, current;
  const visible = () => stops.filter(([id]) => get(`tab-${id}`)?.hidden === false);
  function select(step) {
    if (!step) return;
    const [id, title, subject] = step;
    current = id;
    viewTabs.switchView(id, { preview: true });
    const route = visible();
    const index = route.indexOf(step);
    setText(get("tourTitle"), `${title} · ${subject}`);
    setText(get("tourCount"), `${index + 1} / ${route.length}`);
    get("tourBack").disabled = index === 0;
    setText(get("tourNext"), index === route.length - 1 ? "完成" : `下一站：${route[index + 1][1]}`);
    get("tourNext").focus({ preventScroll: true });
  }
  function start() {
    if (tour.open) return;
    origin = doc.querySelector('.view-tab[aria-selected="true"]')?.dataset.view || "overview";
    tour.showModal();
    select(visible()[0]);
  }
  function move(offset) {
    const route = visible();
    const index = route.findIndex(([id]) => id === current);
    if (index === -1) return select(route[0]);
    if (index + offset >= route.length) return tour.close();
    select(route[index + offset]);
  }
  get("workspaceTourBtn").addEventListener("click", start);
  get("onboardingTour").addEventListener("click", () => {
    const guide = get("dlgOnboarding");
    guide.addEventListener("close", start, { once: true });
    guide.close();
  });
  get("tourBack").addEventListener("click", () => move(-1));
  get("tourNext").addEventListener("click", () => move(1));
  get("tourSkip").addEventListener("click", () => tour.close());
  get("tourStay").addEventListener("click", () => {
    if (!get(`tab-${current}`).hidden) {
      origin = current;
      viewTabs.rememberCurrent();
    }
    tour.close();
  });
  tour.addEventListener("close", () => {
    viewTabs.switchView(get(`tab-${origin}`)?.hidden ? "overview" : origin, { preview: true });
    doc.querySelector('.view-tab[aria-selected="true"]')?.focus({ preventScroll: true });
  });
}
