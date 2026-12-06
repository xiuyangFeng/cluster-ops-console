#!/usr/bin/env node
// scripts/sync-cli-cache.mjs —— 定时/手动同步 Codex、Claude Code、Antigravity (agy) 到集群共享缓存。
//
// 用法：
//   node scripts/sync-cli-cache.mjs                         # 立即增量同步所有已启用团队集群
//   node scripts/sync-cli-cache.mjs --dry-run               # 只探测和对比版本，不下载不上传
//   node scripts/sync-cli-cache.mjs --force                 # 强制重新同步并刷新 latest.env / install.sh
//   node scripts/sync-cli-cache.mjs --clis codex,claude,agy # 指定同步工具子集
//   node scripts/sync-cli-cache.mjs --host myserver --hub-dir /public/agent-hub
//   node scripts/sync-cli-cache.mjs --install-launchd [--interval 172800]
//   node scripts/sync-cli-cache.mjs --uninstall-launchd
//   node scripts/sync-cli-cache.mjs --status
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { cleanupArtifact, downloadArtifact, hasZstd } from "../work/monitor/lib/cli/download.mjs";
import { uploadViaSsh } from "../work/monitor/lib/cli/install.mjs";
import { fetchJson, fetchText, openHttps, resolveEgressUpstream } from "../work/monitor/lib/cli/net.mjs";
import { CACHE_CLI_IDS } from "../work/monitor/lib/cli/team-cache.mjs";
import { listEnabledServers, loadLayeredConfig } from "../work/monitor/lib/config-loader.mjs";
import { execFileWithInput } from "../work/monitor/lib/exec.mjs";
import { createLogger, flushAllLoggers } from "../work/monitor/lib/logger.mjs";
import { createSystemProxyDetector } from "../work/monitor/lib/proxy/system-proxy.mjs";
import { buildPinnedProbeSshArgs } from "../work/monitor/lib/ssh-args.mjs";
import { resolveAgentHubBaseDir } from "../work/monitor/lib/team-admin/protocol.mjs";
import {
  DEFAULT_SYNC_INTERVAL_SEC,
  getLaunchdStatus,
  installLaunchdAgent,
  uninstallLaunchdAgent,
} from "./cli-cache/launchd.mjs";
import { resolveLatestArtifactForPlatform, syncClusterCaches } from "./cli-cache/sync-core.mjs";
import { isMainModule } from "./lib/is-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

export function parseArgs(argv) {
  const opts = {
    clis: [...CACHE_CLI_IDS],
    host: null,
    hubDir: null,
    dryRun: false,
    force: false,
    quiet: false,
    installLaunchd: false,
    uninstallLaunchd: false,
    status: false,
    intervalSec: DEFAULT_SYNC_INTERVAL_SEC,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--quiet") opts.quiet = true;
    else if (a === "--install-launchd") opts.installLaunchd = true;
    else if (a === "--uninstall-launchd") opts.uninstallLaunchd = true;
    else if (a === "--status") opts.status = true;
    else if (a === "--clis") {
      const val = argv[++i] || "";
      const list = val.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      for (const c of list) {
        if (!CACHE_CLI_IDS.includes(c)) throw new Error(`不支持的 CLI: ${c}（可选: ${CACHE_CLI_IDS.join(", ")}）`);
      }
      if (!list.length) throw new Error("--clis 不能为空");
      opts.clis = [...new Set(list)];
    } else if (a === "--host") {
      opts.host = argv[++i] || null;
      if (!opts.host) throw new Error("--host 缺少参数");
    } else if (a === "--hub-dir") {
      opts.hubDir = argv[++i] || null;
      if (!opts.hubDir) throw new Error("--hub-dir 缺少参数");
    } else if (a === "--interval") {
      const sec = Number(argv[++i]);
      if (!Number.isInteger(sec) || sec < 60) throw new Error("--interval 必须是 >= 60 的整数秒");
      opts.intervalSec = sec;
    } else {
      throw new Error(`未知参数: ${a}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`用法: node scripts/sync-cli-cache.mjs [选项]

自动将最新版 Codex / Claude Code / Antigravity (agy) 同步到集群共享缓存（<hubDir>/cli-cache/），
并维护 latest.env 与集群离线一键安装脚本 install.sh。

选项:
  --clis <csv>          指定工具，默认 codex,claude,agy
  --host <alias>        仅同步指定 SSH 主机别名（默认读取 config.json 中所有已启用团队服务器）
  --hub-dir <path>      覆盖共享根目录（默认从 config.json 的 portRegistry.dir 推导）
  --dry-run             仅探测对比，不下载不上传
  --force               即使缓存已有最新版也强制重传并刷新清单/脚本
  --quiet               安静模式（日志仍写入 work/runtime/logs/cli-cache-sync.ndjson）
  --install-launchd     在当前 macOS 安装并启动 launchd 定时同步任务（默认每 48 小时）
  --interval <sec>      配合 --install-launchd 指定周期秒数（默认 172800）
  --uninstall-launchd   卸载 launchd 定时同步任务
  --status              查看 launchd 定时任务状态与最近同步日志
  -h, --help            显示帮助`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function acquireLock(lockPath) {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await fsp.open(lockPath, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
      await handle.close();
      return async () => {
        await fsp.rm(lockPath, { force: true }).catch(() => {});
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const raw = await fsp.readFile(lockPath, "utf8");
        const pid = Number(JSON.parse(raw)?.pid);
        if (isPidAlive(pid)) return null;
      } catch {
        // 损坏或已消失的锁文件，清掉重试一次
      }
      await fsp.rm(lockPath, { force: true }).catch(() => {});
    }
  }
  return null;
}

function buildBatchSshArgs(server, config, dataDir) {
  const base = buildPinnedProbeSshArgs(server, config, { dataDir });
  return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=30", ...base];
}

function resolveTargets(opts, config, dataDir) {
  const defaultHubDir = opts.hubDir || resolveAgentHubBaseDir(config);
  if (opts.host) {
    const matched = (config.servers || []).find((s) => s.host === opts.host || s.id === opts.host);
    const server = matched || { id: opts.host, name: opts.host, host: opts.host };
    const sshArgs = buildBatchSshArgs(server, config, dataDir);
    return [{
      id: server.id,
      label: server.name || server.host,
      hubDir: defaultHubDir,
      sshArgs,
    }];
  }

  const enabled = listEnabledServers(config).filter((s) => s.source !== "personal" && s.monitorEnabled !== false && !s.authRef);
  return enabled.map((server) => ({
    id: server.id,
    label: server.name || server.host,
    hubDir: defaultHubDir,
    sshArgs: buildBatchSshArgs(server, config, dataDir),
  }));
}

function readRecentSyncLogs(logFile, limit = 12) {
  try {
    const raw = fs.readFileSync(logFile, "utf8").trim();
    if (!raw) return [];
    const lines = raw.split("\n").slice(-limit);
    return lines.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { message: line };
      }
    });
  } catch {
    return [];
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const runtimeDir = path.join(ROOT_DIR, "work", "runtime");
  const logsDir = path.join(runtimeDir, "logs");
  const logFile = path.join(logsDir, "cli-cache-sync.ndjson");

  if (opts.status) {
    const st = getLaunchdStatus();
    console.log(`launchd 任务: ${st.label}`);
    console.log(`plist 路径  : ${st.plistPath}`);
    console.log(`安装状态    : ${st.installed ? "已安装" : "未安装"}`);
    console.log(`运行加载    : ${st.loaded ? "已加载（运行中）" : "未加载"}`);
    console.log(`结构化日志  : ${logFile}`);
    const recent = readRecentSyncLogs(logFile, 10);
    if (recent.length) {
      console.log("\n最近日志:");
      for (const row of recent) {
        console.log(`  [${row.ts || "-"}] ${row.level || "info"} ${row.message || ""}`);
      }
    }
    return;
  }

  if (opts.uninstallLaunchd) {
    const res = uninstallLaunchdAgent();
    console.log(`已卸载定时任务 ${res.label}（已移除 ${res.plistPath}）`);
    return;
  }

  if (opts.installLaunchd) {
    const extraArgs = ["--quiet"];
    if (opts.clis.join(",") !== CACHE_CLI_IDS.join(",")) extraArgs.push("--clis", opts.clis.join(","));
    if (opts.host) extraArgs.push("--host", opts.host);
    if (opts.hubDir) extraArgs.push("--hub-dir", opts.hubDir);
    const res = installLaunchdAgent({
      scriptPath: path.join(ROOT_DIR, "scripts", "sync-cli-cache.mjs"),
      workingDirectory: ROOT_DIR,
      intervalSec: opts.intervalSec,
      extraArgs,
    });
    console.log(`已安装并启动 macOS launchd 定时同步任务:`);
    console.log(`  Label   : ${res.label}`);
    console.log(`  Plist   : ${res.plistPath}`);
    console.log(`  周期    : 每 ${opts.intervalSec} 秒（约 ${(opts.intervalSec / 3600).toFixed(1)} 小时）`);
    console.log(`  日志    : ${logFile}（2MB 上限自动轮转）`);
    return;
  }

  const logger = createLogger("cli-cache-sync", { dir: logsDir });
  const emit = (level, message, fields = {}) => {
    const fn = level === "error" ? logger.error : level === "warn" ? logger.warn : logger.info;
    fn(message, { event: "cli-cache-sync", ...fields });
    if (!opts.quiet) {
      const prefix = level === "error" ? "[错误]" : level === "warn" ? "[警告]" : "[同步]";
      console.log(`${prefix} ${message}`);
    }
  };

  const lockPath = path.join(runtimeDir, "cli-cache-sync.lock");
  const releaseLock = await acquireLock(lockPath);
  if (!releaseLock) {
    emit("warn", "已有另一份 cli-cache 同步任务正在运行，本次跳过");
    await flushAllLoggers();
    return;
  }

  try {
    const configPath = path.join(ROOT_DIR, "config.json");
    const localConfigPath = process.env.CODEX_MONITOR_LOCAL_CONFIG_PATH?.trim() || path.join(ROOT_DIR, "config.local.json");
    const config = loadLayeredConfig({ configPath, localConfigPath });
    const rawTargets = resolveTargets(opts, config, runtimeDir);

    if (!rawTargets.length) {
      emit("warn", "未找到可用的团队集群目标（请检查 config.json 或传 --host）");
      return;
    }

    const upstream = await resolveEgressUpstream({
      egress: config.egress,
      detector: createSystemProxyDetector(),
    });
    const netDeps = {
      fetchJson: (url) => fetchJson(url, { upstream }),
      fetchText: (url) => fetchText(url, { upstream }),
      open: (url, o) => openHttps(url, { ...o, upstream }),
    };

    const downloadDir = path.join(os.tmpdir(), "cluster-workbench-cli-cache-sync");
    const targets = rawTargets.map((t) => ({
      id: t.id,
      label: t.label,
      hubDir: t.hubDir,
      remote: (command, { timeoutMs = 60000 } = {}) => execFileWithInput("ssh", [...t.sshArgs, command], { input: "", timeoutMs, maxOutputBytes: 256 * 1024 }),
      upload: ({ command, filePath, onProgress }) => uploadViaSsh({ args: [...t.sshArgs, command], filePath, onProgress }),
    }));

    emit("info", `开始同步 CLI 缓存（目标: ${targets.map((t) => t.label).join(", ")}；工具: ${opts.clis.join(", ")}）`, {
      targets: targets.map((t) => t.id),
      clis: opts.clis,
      dryRun: opts.dryRun,
      force: opts.force,
    });

    const summary = await syncClusterCaches({
      targets,
      clis: opts.clis,
      downloadDir,
      force: opts.force,
      dryRun: opts.dryRun,
      resolveArtifact: (cli, { arch, musl }) => resolveLatestArtifactForPlatform(cli, { arch, musl, fetchJson: netDeps.fetchJson, fetchText: netDeps.fetchText, zstd: hasZstd() }),
      download: (artifact, { dir }) => downloadArtifact(artifact, { dir, open: netDeps.open }),
      cleanup: (artifact, { dir }) => cleanupArtifact(artifact, { dir }),
      log: emit,
    });

    emit("info", `同步结束: 更新 ${summary.updatedCount} 项，已是最新 ${summary.skippedCount} 项，失败 ${summary.failedCount} 项`, {
      updatedCount: summary.updatedCount,
      skippedCount: summary.skippedCount,
      failedCount: summary.failedCount,
    });

    if (summary.failedCount > 0) process.exitCode = 1;
  } catch (err) {
    emit("error", `同步异常中止: ${err?.message || err}`);
    process.exitCode = 1;
  } finally {
    await releaseLock();
    await flushAllLoggers();
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
