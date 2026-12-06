// scripts/cli-cache/sync-core.mjs —— 多集群 CLI 团队缓存增量同步核心（codex / claude / agy）。
//
// 设计原则：
//   1. 幂等且零多余流量：先单次 SSH 探测各集群架构、已有缓存列表、latest.env 与 install.sh 版本；
//      只有当目标版本尚未进入缓存（或缺少可验证校验和）时，才在本机下载并上传。
//   2. 一次下载多集群分发：按 (arch, musl) 平台去重，同一份官方产物本机只下载验证一次，
//      再依次原子推送到该平台下所有缺少该版本的集群，全部完成后再清理本机临时文件。
//   3. 100% 兼容工作台团队缓存：codex / claude 产物路径与 work/monitor/lib/cli/team-cache.mjs 完全一致，
//      上传沿用 buildCachePublishCommand（先写 .part.$$ → 核字节数与 sha256 → 0644 → mv），
//      同时在 <hubDir>/cli-cache/ 根目录原子维护 latest.env 与离线一键脚本 install.sh。
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { downloadArtifact, hasZstd, sha256OfText } from "../../work/monitor/lib/cli/download.mjs";
import { parseRemoteKv } from "../../work/monitor/lib/cli/remote-scripts.mjs";
import {
  agyPlatformFor,
  claudePlatformFor,
  codexTargetFor,
  isSha256,
  isSha512,
  resolveAgyArtifact,
  resolveClaudeArtifact,
  resolveCodexArtifact,
  resolveOfficialLatest,
} from "../../work/monitor/lib/cli/sources.mjs";
import {
  buildCachePruneCommand,
  buildCachePublishCommand,
  CACHE_CLI_IDS,
  CACHE_KEEP_VERSIONS,
  CACHE_PUBLISH_TEXT,
  cacheListLines,
  cliCacheDir,
  isSafeHubDir,
  parseCacheEntries,
  versionsToPrune,
} from "../../work/monitor/lib/cli/team-cache.mjs";
import { isStrictVersion } from "../../work/monitor/lib/cli/versions.mjs";
import { wrapSh } from "../../work/monitor/lib/shell/wrap-sh.mjs";
import {
  INSTALL_SCRIPT_FILE,
  INSTALL_SCRIPT_VERSION,
  LATEST_ENV_FILE,
  latestEnvFingerprint,
  parseLatestEnv,
  renderClusterInstallScript,
  renderLatestEnv,
} from "./install-script.mjs";

const PROBE_TIMEOUT_MS = 30000;
const SHORT_TIMEOUT_MS = 30000;
const SAFE_ROOT_FILE = /^[A-Za-z0-9._-]{1,64}$/;

// 单次 SSH 探测集群架构、共享目录状态、三件套缓存条目、现有 latest.env 与 install.sh 版本。
export function buildClusterProbeCommand(hubDir, clis = CACHE_CLI_IDS) {
  if (!isSafeHubDir(hubDir)) throw new Error(`共享目录非法: ${hubDir}`);
  const cacheDir = cliCacheDir(hubDir);
  const lines = [
    'echo "v=1"',
    'echo "arch=$(uname -m 2>/dev/null)"',
    'if [ -f /lib/libc.musl-x86_64.so.1 ] || [ -f /lib/libc.musl-aarch64.so.1 ] || ldd /bin/ls 2>&1 | grep -qi musl; then echo "musl=1"; else echo "musl=0"; fi',
    `if [ -d "${hubDir}" ]; then echo "hub=1"; else echo "hub=0"; fi`,
  ];
  for (const cli of clis) {
    lines.push(...cacheListLines(cli, hubDir, `cache.${cli}`));
  }
  lines.push(
    `if [ -f "${cacheDir}/${LATEST_ENV_FILE}" ] && [ -r "${cacheDir}/${LATEST_ENV_FILE}" ]; then while IFS= read -r line; do case "$line" in ""|"#"*) ;; *=*) echo "env=$line" ;; esac; done < "${cacheDir}/${LATEST_ENV_FILE}"; fi`,
    `if [ -f "${cacheDir}/${INSTALL_SCRIPT_FILE}" ] && [ -r "${cacheDir}/${INSTALL_SCRIPT_FILE}" ]; then ver=$(sed -n 's/^# CLI_CACHE_INSTALLER_VERSION=//p' "${cacheDir}/${INSTALL_SCRIPT_FILE}" | head -n 1); echo "installer.ver=$ver"; fi`,
    'echo "end=1"',
  );
  return wrapSh(lines);
}

export function parseClusterProbe(stdout, clis = CACHE_CLI_IDS) {
  const kv = parseRemoteKv(stdout);
  const entries = {};
  for (const cli of clis) {
    entries[cli] = parseCacheEntries(kv.lists[`cache.${cli}`], cli);
  }
  const latestEnv = parseLatestEnv((kv.lists.env || []).join("\n"));
  return {
    complete: kv.values.end === "1",
    arch: kv.values.arch || null,
    musl: kv.values.musl === "1",
    hub: kv.values.hub === "1",
    entries,
    latestEnv,
    installerVersion: kv.values["installer.ver"] || null,
  };
}

// 原子写入 <hubDir>/cli-cache/<fileName>（latest.env / install.sh），写 .part.$$ → 核长度与 sha256 → chmod → mv。
export function buildPublishRootFileCommand({ hubDir, fileName, size, sha256, mode = "0644" }) {
  if (!isSafeHubDir(hubDir)) throw new Error(`共享目录非法: ${hubDir}`);
  if (!SAFE_ROOT_FILE.test(String(fileName || ""))) throw new Error(`文件名非法: ${fileName}`);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`字节数非法: ${size}`);
  if (!isSha256(sha256)) throw new Error("sha256 非法");
  if (!/^0[0-7]{3}$/.test(String(mode))) throw new Error(`权限非法: ${mode}`);
  const cacheDir = cliCacheDir(hubDir);
  return wrapSh([
    `H="${hubDir}"`,
    `C="${cacheDir}"`,
    `F="$C/${fileName}"`,
    'P="$F.part.$$"',
    "sha256_of() {",
    'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk \'{print $1}\'; else shasum -a 256 "$1" | awk \'{print $1}\'; fi',
    "}",
    'if [ ! -d "$H" ]; then echo "publish=nohub"; echo "end=1"; exit 0; fi',
    "umask 022",
    'mkdir -p "$C" 2>/dev/null || { echo "publish=mkdir"; echo "end=1"; exit 0; }',
    'chmod 0755 "$C" 2>/dev/null',
    'if ! cat > "$P"; then rm -f "$P"; echo "publish=write"; echo "end=1"; exit 0; fi',
    'n=$(wc -c < "$P" | tr -d \' \')',
    `if [ "$n" != "${size}" ]; then rm -f "$P"; echo "publish=short"; echo "got=$n"; echo "end=1"; exit 0; fi`,
    `if [ "$(sha256_of "$P")" != "${sha256}" ]; then rm -f "$P"; echo "publish=badsum"; echo "end=1"; exit 0; fi`,
    `chmod ${mode} "$P"`,
    'mv -f "$P" "$F" || { rm -f "$P"; echo "publish=move"; echo "end=1"; exit 0; }',
    'echo "publish=ok"',
    'echo "end=1"',
  ]);
}

function platformKey(arch, musl) {
  return `${arch}:${musl ? "musl" : "glibc"}`;
}

export async function resolveLatestArtifactForPlatform(cli, { arch, musl, fetchJson, fetchText, zstd = hasZstd() }) {
  if (cli === "codex") {
    const target = codexTargetFor({ arch });
    if (!target) throw new Error(`codex 不支持架构 ${arch}`);
    const version = await resolveOfficialLatest("codex", { fetchJson, fetchText });
    if (!isStrictVersion(version)) throw new Error("无法获取 codex 最新版本号");
    return resolveCodexArtifact({ version, target, fetchJson, fetchText, sha256OfText });
  }
  if (cli === "claude") {
    const platform = claudePlatformFor({ arch, musl });
    if (!platform) throw new Error(`claude 不支持架构 ${arch}`);
    const version = await resolveOfficialLatest("claude", { fetchJson, fetchText });
    if (!isStrictVersion(version)) throw new Error("无法获取 claude 最新版本号");
    return resolveClaudeArtifact({ version, platform, fetchJson, zstd });
  }
  if (cli === "agy") {
    const platform = agyPlatformFor({ arch, musl });
    if (!platform) throw new Error(`agy 不支持架构 ${arch}`);
    return resolveAgyArtifact({ platform, fetchJson });
  }
  throw new Error(`未知 CLI: ${cli}`);
}

function existingItemMeta(cli, artifact, probe) {
  const hit = (probe.entries[cli] || []).find((e) => e.version === artifact.version && e.fileName === artifact.fileName);
  if (!hit) return null;
  const env = probe.latestEnv || {};
  if (cli === "codex") {
    return { version: artifact.version, target: artifact.target, fileName: artifact.fileName, size: hit.size, sha256: artifact.sha256 };
  }
  if (cli === "claude") {
    return { version: artifact.version, platform: artifact.platform, fileName: artifact.fileName, size: hit.size, sha256: artifact.sha256 };
  }
  if (cli === "agy") {
    // agy 官方清单只给 sha512；若 latest.env 已为同一版本+同一 sha512 记录了有效 sha256，可直接复用免下载。
    if (
      env.AGY_VERSION === artifact.version &&
      env.AGY_FILE === artifact.fileName &&
      isSha256(env.AGY_SHA256) &&
      (!artifact.sha512 || env.AGY_SHA512 === artifact.sha512)
    ) {
      return {
        version: artifact.version,
        platform: artifact.platform,
        fileName: artifact.fileName,
        size: hit.size,
        sha256: env.AGY_SHA256,
        ...(isSha512(artifact.sha512) ? { sha512: artifact.sha512 } : {}),
      };
    }
    return null;
  }
  return null;
}

async function uploadTextFile(cluster, { hubDir, fileName, content, mode }) {
  const buf = Buffer.from(content, "utf8");
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cli-cache-meta-"));
  const tmpFile = path.join(tmpDir, fileName);
  try {
    await fsp.writeFile(tmpFile, buf, { mode: 0o600 });
    const command = buildPublishRootFileCommand({ hubDir, fileName, size: buf.length, sha256, mode });
    const res = await cluster.upload({ command, filePath: tmpFile, size: buf.length, onProgress: () => {} });
    const out = parseRemoteKv(res?.stdout).values.publish;
    if (out !== "ok") {
      throw new Error(CACHE_PUBLISH_TEXT[out] || `写入 ${fileName} 失败（退出码 ${res?.code ?? "未知"}）`);
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

// 同步入口（可注入依赖，单测零网络零 SSH）。
// targets: [{ id, label, hubDir, remote(cmd, opts), upload({ command, filePath, size, onProgress }) }]
export async function syncClusterCaches({
  targets,
  clis = CACHE_CLI_IDS,
  resolveArtifact = resolveLatestArtifactForPlatform,
  download = downloadArtifact,
  cleanup = async () => {},
  downloadDir,
  keepVersions = CACHE_KEEP_VERSIONS,
  force = false,
  dryRun = false,
  now = () => new Date(),
  log = () => {},
} = {}) {
  const clusterStates = [];
  for (const target of targets) {
    const state = {
      target,
      probe: null,
      items: {},
      results: {},
      manifestUpdated: false,
      installerUpdated: false,
      error: null,
    };
    clusterStates.push(state);
    try {
      if (!isSafeHubDir(target.hubDir)) throw new Error(`共享目录非法: ${target.hubDir}`);
      const res = await target.remote(buildClusterProbeCommand(target.hubDir, clis), { timeoutMs: PROBE_TIMEOUT_MS });
      const probe = parseClusterProbe(res?.stdout, clis);
      if (!probe.complete) {
        const errLine = String(res?.stderr || "").trim().split("\n").filter(Boolean).pop() || `exit=${res?.code}`;
        throw new Error(`SSH 探测失败: ${errLine}`);
      }
      if (!probe.hub) throw new Error(`集群上不存在共享目录 ${target.hubDir}`);
      if (!probe.arch) throw new Error("未能探测到集群 CPU 架构");
      state.probe = probe;
      log("info", `探测 ${target.label}: arch=${probe.arch} musl=${probe.musl ? 1 : 0}`, { cluster: target.id, arch: probe.arch, musl: probe.musl });
    } catch (err) {
      state.error = String(err?.message || err);
      log("error", `探测 ${target.label} 失败: ${state.error}`, { cluster: target.id, error: state.error });
    }
  }

  // 按 (arch, musl) 分组：同架构集群只查一次官方源、只下载一次安装包。
  const groups = new Map();
  for (const state of clusterStates) {
    if (state.error || !state.probe) continue;
    const key = platformKey(state.probe.arch, state.probe.musl);
    if (!groups.has(key)) groups.set(key, { arch: state.probe.arch, musl: state.probe.musl, states: [] });
    groups.get(key).states.push(state);
  }

  for (const group of groups.values()) {
    for (const cli of clis) {
      let artifact;
      try {
        artifact = await resolveArtifact(cli, { arch: group.arch, musl: group.musl });
      } catch (err) {
        const msg = String(err?.message || err);
        log("error", `解析 ${cli} (${group.arch}) 官方源失败: ${msg}`, { cli, arch: group.arch, error: msg });
        for (const st of group.states) st.results[cli] = { status: "failed", error: msg };
        continue;
      }

      const needUpload = [];
      for (const st of group.states) {
        const existing = existingItemMeta(cli, artifact, st.probe);
        if (existing && !force) {
          st.items[cli] = existing;
          st.results[cli] = { status: "up-to-date", version: artifact.version, fileName: artifact.fileName };
          log("info", `${st.target.label} ${cli} ${artifact.version} 已在缓存，跳过`, { cluster: st.target.id, cli, version: artifact.version });
        } else {
          needUpload.push(st);
        }
      }

      if (!needUpload.length) continue;

      if (dryRun) {
        for (const st of needUpload) {
          st.results[cli] = { status: "dry-run", version: artifact.version, fileName: artifact.fileName };
          log("info", `[dry-run] 将同步 ${st.target.label} ${cli} ${artifact.version} (${artifact.fileName})`, { cluster: st.target.id, cli, version: artifact.version });
        }
        continue;
      }

      let downloaded;
      try {
        log("info", `本机下载 ${cli} ${artifact.version} (${artifact.fileName})`, { cli, version: artifact.version, fileName: artifact.fileName });
        downloaded = await download(artifact, { dir: downloadDir });
        log("info", `下载校验通过: ${cli} ${artifact.version} (${downloaded.size} bytes, reused=${Boolean(downloaded.reused)})`, {
          cli,
          version: artifact.version,
          size: downloaded.size,
          reused: Boolean(downloaded.reused),
        });
      } catch (err) {
        const msg = String(err?.message || err);
        log("error", `下载 ${cli} ${artifact.version} 失败: ${msg}`, { cli, version: artifact.version, error: msg });
        for (const st of needUpload) st.results[cli] = { status: "failed", version: artifact.version, error: msg };
        continue;
      }

      let allUploaded = true;
      for (const st of needUpload) {
        try {
          const uploadCmd = buildCachePublishCommand({
            hubDir: st.target.hubDir,
            cli,
            version: artifact.version,
            fileName: artifact.fileName,
            size: downloaded.size,
            sha256: downloaded.sha256,
          });
          const res = await st.target.upload({
            command: uploadCmd,
            filePath: downloaded.filePath,
            size: downloaded.size,
            onProgress: () => {},
          });
          const out = parseRemoteKv(res?.stdout).values.publish;
          if (out !== "ok") {
            throw new Error(CACHE_PUBLISH_TEXT[out] || `上传失败（退出码 ${res?.code ?? "未知"}）`);
          }

          const updatedEntries = [...(st.probe.entries[cli] || []), { version: artifact.version, fileName: artifact.fileName, size: downloaded.size }];
          const stale = versionsToPrune(updatedEntries, keepVersions);
          let pruned = [];
          const pruneCmd = buildCachePruneCommand({ hubDir: st.target.hubDir, cli, versions: stale });
          if (pruneCmd) {
            const prRes = await st.target.remote(pruneCmd, { timeoutMs: SHORT_TIMEOUT_MS });
            pruned = parseRemoteKv(prRes?.stdout).lists.pruned || [];
          }

          st.items[cli] = cli === "codex"
            ? { version: artifact.version, target: artifact.target, fileName: artifact.fileName, size: downloaded.size, sha256: downloaded.sha256 }
            : cli === "claude"
              ? { version: artifact.version, platform: artifact.platform, fileName: artifact.fileName, size: downloaded.size, sha256: downloaded.sha256 }
              : {
                  version: artifact.version,
                  platform: artifact.platform,
                  fileName: artifact.fileName,
                  size: downloaded.size,
                  sha256: downloaded.sha256,
                  ...(downloaded.sha512 ? { sha512: downloaded.sha512 } : {}),
                };
          st.results[cli] = { status: "updated", version: artifact.version, fileName: artifact.fileName, size: downloaded.size, pruned };
          log("info", `已推送 ${st.target.label} ${cli} ${artifact.version}${pruned.length ? `（已清理旧版: ${pruned.join(", ")}）` : ""}`, {
            cluster: st.target.id,
            cli,
            version: artifact.version,
            pruned,
          });
        } catch (err) {
          allUploaded = false;
          const msg = String(err?.message || err);
          st.results[cli] = { status: "failed", version: artifact.version, error: msg };
          log("error", `推送 ${st.target.label} ${cli} ${artifact.version} 失败: ${msg}`, { cluster: st.target.id, cli, version: artifact.version, error: msg });
        }
      }

      if (allUploaded) {
        await cleanup(artifact, { dir: downloadDir }).catch(() => {});
      }
    }
  }

  // 更新各集群根目录的 latest.env 与 install.sh（按内容指纹去重，无变化不重复上传）。
  const installerScript = renderClusterInstallScript();
  const updatedAt = now().toISOString().replace(/\.\d{3}Z$/, "Z");

  for (const st of clusterStates) {
    if (st.error || !st.probe || dryRun) continue;
    // 对本次未参与或失败的 CLI，若旧 latest.env 已有记录则保留，避免意外清空。
    const mergedItems = { ...st.items };
    const prev = st.probe.latestEnv || {};
    if (!mergedItems.codex && isStrictVersion(prev.CODEX_VERSION) && prev.CODEX_TARGET && prev.CODEX_FILE && prev.CODEX_SIZE && isSha256(prev.CODEX_SHA256)) {
      mergedItems.codex = { version: prev.CODEX_VERSION, target: prev.CODEX_TARGET, fileName: prev.CODEX_FILE, size: Number(prev.CODEX_SIZE), sha256: prev.CODEX_SHA256 };
    }
    if (!mergedItems.claude && isStrictVersion(prev.CLAUDE_VERSION) && prev.CLAUDE_PLATFORM && prev.CLAUDE_FILE && prev.CLAUDE_SIZE && isSha256(prev.CLAUDE_SHA256)) {
      mergedItems.claude = { version: prev.CLAUDE_VERSION, platform: prev.CLAUDE_PLATFORM, fileName: prev.CLAUDE_FILE, size: Number(prev.CLAUDE_SIZE), sha256: prev.CLAUDE_SHA256 };
    }
    if (!mergedItems.agy && isStrictVersion(prev.AGY_VERSION) && prev.AGY_PLATFORM && prev.AGY_FILE && prev.AGY_SIZE && isSha256(prev.AGY_SHA256)) {
      mergedItems.agy = {
        version: prev.AGY_VERSION,
        platform: prev.AGY_PLATFORM,
        fileName: prev.AGY_FILE,
        size: Number(prev.AGY_SIZE),
        sha256: prev.AGY_SHA256,
        ...(isSha512(prev.AGY_SHA512) ? { sha512: prev.AGY_SHA512 } : {}),
      };
    }

    const nextEnvText = renderLatestEnv({ updatedAt, arch: st.probe.arch, musl: st.probe.musl, items: mergedItems });
    const nextEnvMap = parseLatestEnv(nextEnvText);
    const needEnv = force || latestEnvFingerprint(prev) !== latestEnvFingerprint(nextEnvMap);
    const needInstaller = force || st.probe.installerVersion !== INSTALL_SCRIPT_VERSION;

    try {
      if (needEnv) {
        await uploadTextFile(st.target, { hubDir: st.target.hubDir, fileName: LATEST_ENV_FILE, content: nextEnvText, mode: "0644" });
        st.manifestUpdated = true;
        log("info", `已更新 ${st.target.label} ${LATEST_ENV_FILE}`, { cluster: st.target.id });
      }
      if (needInstaller) {
        await uploadTextFile(st.target, { hubDir: st.target.hubDir, fileName: INSTALL_SCRIPT_FILE, content: installerScript, mode: "0755" });
        st.installerUpdated = true;
        log("info", `已更新 ${st.target.label} ${INSTALL_SCRIPT_FILE} (v${INSTALL_SCRIPT_VERSION})`, { cluster: st.target.id });
      }
    } catch (err) {
      const msg = String(err?.message || err);
      st.error = msg;
      log("error", `更新 ${st.target.label} 清单/安装脚本失败: ${msg}`, { cluster: st.target.id, error: msg });
    }
  }

  let updatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const clusters = clusterStates.map((st) => {
    if (st.error) failedCount += 1;
    for (const r of Object.values(st.results)) {
      if (r.status === "updated") updatedCount += 1;
      else if (r.status === "up-to-date") skippedCount += 1;
      else if (r.status === "failed") failedCount += 1;
    }
    return {
      id: st.target.id,
      label: st.target.label,
      hubDir: st.target.hubDir,
      arch: st.probe?.arch || null,
      manifestUpdated: st.manifestUpdated,
      installerUpdated: st.installerUpdated,
      results: st.results,
      error: st.error,
    };
  });

  return { clusters, updatedCount, skippedCount, failedCount };
}
