// 安全守卫 → 事件存储（server/incident-sync.mjs 在每轮 collect:slow 结果上调用）。
//
// 每类问题一个组件（parse.mjs 的 SEC_GUARD_COMPONENTS）：事件存储按「服务器 × 组件」计恢复连击，
// 放在同一组件下，一类恢复了也会被另一类拖着不关。每轮对每个组件给一个事实：有问题 → observe，
// 没问题 → reportSuccess（连续 2 轮才关，与其它组件同一规则）。
//
// 段缺失（旧采集脚本 / 输出截断 / 这一轮 SSH 失败）不给任何事实。没装守卫（absent）也不给——
// 但本进程见过这台服务器的守卫、后来整个不见了，按「守卫被移除」记一条（入侵后清理守卫是典型手法）。
// 「见过」只在内存里：监控重启后从头算，宁可漏报一次移除也不凭旧文件误报。

import { SEC_GUARD_COMPONENTS } from "./parse.mjs";

export function createSecGuardIncidentSync({ incidentStore }) {
  const seen = new Set();

  function observe(serverId, secGuard) {
    if (!serverId || !secGuard || typeof secGuard !== "object") return;
    let issues;
    if (secGuard.state === "ok") {
      seen.add(serverId);
      issues = Array.isArray(secGuard.issues) ? secGuard.issues : [];
    } else if (secGuard.state === "absent" && seen.has(serverId)) {
      issues = [{ component: "sec-guard", code: "SEC_GUARD_REMOVED", severity: "error", text: "安全守卫的定时器、服务与报告都不见了" }];
    } else {
      return;
    }
    const byComponent = new Map();
    for (const issue of issues) if (!byComponent.has(issue.component)) byComponent.set(issue.component, issue);
    for (const component of SEC_GUARD_COMPONENTS) {
      const issue = byComponent.get(component);
      if (issue) {
        incidentStore.observe({
          serverId,
          component,
          reasonCode: issue.code,
          severity: issue.severity === "error" ? "error" : "warn",
          evidence: { kind: "sec-guard", text: String(issue.text || "").slice(0, 120) },
        });
      } else {
        incidentStore.reportSuccess({ serverId, component });
      }
    }
  }

  function prune(liveServerIds) {
    const live = new Set(liveServerIds || []);
    for (const id of [...seen]) if (!live.has(id)) seen.delete(id);
  }

  return { observe, prune };
}
