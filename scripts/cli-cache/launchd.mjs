// scripts/cli-cache/launchd.mjs —— macOS launchd 定时同步任务管理。
//
// 日志遵守项目 AGENTS.md 规范：launchd 自身 stdout/stderr 定向到 /dev/null，
// 所有运行日志全部经 scripts/sync-cli-cache.mjs 内的 createLogger 写入
// work/runtime/logs/cli-cache-sync.ndjson（单文件 2MB 上限 + 仅留 1 份 .1 轮转）。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LAUNCHD_LABEL = "com.codex-tunnel-monitor.cli-cache-sync";
export const DEFAULT_SYNC_INTERVAL_SEC = 48 * 60 * 60; // 每 48 小时检查一次

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function defaultPlistPath(homeDir = os.homedir()) {
  return path.join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function renderLaunchdPlist({
  label = LAUNCHD_LABEL,
  nodePath = process.execPath,
  scriptPath,
  workingDirectory,
  intervalSec = DEFAULT_SYNC_INTERVAL_SEC,
  extraArgs = [],
  homeDir = os.homedir(),
  envPath = process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
} = {}) {
  const interval = Number(intervalSec);
  if (!Number.isInteger(interval) || interval < 60) {
    throw new Error(`同步间隔非法（至少 60 秒）: ${intervalSec}`);
  }
  const args = [nodePath, scriptPath, ...extraArgs];
  const argLines = args.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argLines}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(homeDir)}</string>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
  </dict>
  <key>StartInterval</key>
  <integer>${interval}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>Nice</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`;
}

function launchctl(args, { ignoreError = false } = {}) {
  try {
    return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    if (ignoreError) return "";
    throw err;
  }
}

function guiDomain() {
  return `gui/${typeof process.getuid === "function" ? process.getuid() : 501}`;
}

export function installLaunchdAgent(opts) {
  if (process.platform !== "darwin") throw new Error("launchd 定时同步仅支持 macOS");
  const plistPath = opts.plistPath || defaultPlistPath();
  const label = opts.label || LAUNCHD_LABEL;
  const content = renderLaunchdPlist({ ...opts, label });
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.writeFileSync(plistPath, content, { mode: 0o644 });

  const domain = guiDomain();
  launchctl(["bootout", `${domain}/${label}`], { ignoreError: true });
  launchctl(["bootstrap", domain, plistPath]);
  return { plistPath, label, domain };
}

export function uninstallLaunchdAgent({ plistPath = defaultPlistPath(), label = LAUNCHD_LABEL } = {}) {
  if (process.platform !== "darwin") throw new Error("launchd 定时同步仅支持 macOS");
  const domain = guiDomain();
  launchctl(["bootout", `${domain}/${label}`], { ignoreError: true });
  fs.rmSync(plistPath, { force: true });
  return { plistPath, label, domain };
}

export function getLaunchdStatus({ plistPath = defaultPlistPath(), label = LAUNCHD_LABEL } = {}) {
  const exists = fs.existsSync(plistPath);
  if (process.platform !== "darwin") return { supported: false, installed: exists, loaded: false, plistPath, label };
  const domain = guiDomain();
  const out = launchctl(["print", `${domain}/${label}`], { ignoreError: true });
  return {
    supported: true,
    installed: exists,
    loaded: Boolean(out?.includes(label)),
    plistPath,
    label,
  };
}
