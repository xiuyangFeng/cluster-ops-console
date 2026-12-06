// scripts/sync-cli-cache.test.mjs —— 多集群 CLI 缓存同步（含 agy）、离线 install.sh 与 launchd 单测 + 本地端到端演练。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { downloadFile } from "../work/monitor/lib/cli/download.mjs";
import {
  agyPlatformFor,
  parseAgyManifest,
  resolveAgyArtifact,
  resolveOfficialLatest,
} from "../work/monitor/lib/cli/sources.mjs";
import {
  buildCacheListCommand,
  cacheFileName,
  isCacheArtifactName,
  parseCacheEntries,
} from "../work/monitor/lib/cli/team-cache.mjs";
import { parseRemoteKv } from "../work/monitor/lib/cli/remote-scripts.mjs";
import {
  buildClaudeBinary,
  buildCodexPackage,
  fakeRemote,
  fakeUpload,
  makeHome,
  runLocal,
} from "../work/monitor/lib/cli/test-support.mjs";
import {
  INSTALL_SCRIPT_FILE,
  INSTALL_SCRIPT_VERSION,
  LATEST_ENV_FILE,
  parseLatestEnv,
  renderClusterInstallScript,
  renderLatestEnv,
} from "./cli-cache/install-script.mjs";
import { DEFAULT_SYNC_INTERVAL_SEC, LAUNCHD_LABEL, renderLaunchdPlist } from "./cli-cache/launchd.mjs";
import { syncClusterCaches } from "./cli-cache/sync-core.mjs";
import { parseArgs } from "./sync-cli-cache.mjs";

const skipPosix = process.platform === "win32" ? "需要 POSIX sh / bash" : false;

function hashBuf(buf, algo) {
  return createHash(algo).update(buf).digest("hex");
}

// 构造一个假的 agy tar.gz（内含可执行的 antigravity shell 脚本），返回 { filePath, fileName, size, sha256, sha512 }。
function buildAgyPackage(dir, version, platform = "linux_amd64") {
  const stage = fs.mkdtempSync(path.join(dir, "agy-pkg-"));
  const binPath = path.join(stage, "antigravity");
  fs.writeFileSync(
    binPath,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nif [ "$1" = "install" ]; then exit 0; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  const fileName = `agy-${version}-${platform}.tar.gz`;
  const filePath = path.join(dir, fileName);
  execFileSync("tar", ["-czf", filePath, "-C", stage, "antigravity"]);
  const buf = fs.readFileSync(filePath);
  return {
    filePath,
    fileName,
    size: buf.length,
    sha256: hashBuf(buf, "sha256"),
    sha512: hashBuf(buf, "sha512"),
  };
}

test("agy 平台映射、manifest 解析与产物解析", async () => {
  assert.equal(agyPlatformFor({ arch: "x86_64", musl: false }), "linux_amd64");
  assert.equal(agyPlatformFor({ arch: "aarch64", musl: true }), "linux_arm64_musl");
  assert.equal(agyPlatformFor({ arch: "mips", musl: false }), null);

  const sha512 = "a".repeat(128);
  const manifest = {
    version: "1.5.25",
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25/linux-x64/cli_linux_x64.tar.gz",
    sha512,
  };
  assert.deepEqual(parseAgyManifest(manifest), {
    version: "1.5.25",
    url: manifest.url,
    sha512,
    isTarGz: true,
  });
  assert.equal(parseAgyManifest({ ...manifest, url: "http://insecure.example/a.tar.gz" }), null);
  assert.equal(parseAgyManifest({ ...manifest, sha512: "deadbeef" }), null);

  const art = await resolveAgyArtifact({
    platform: "linux_amd64",
    fetchJson: async () => manifest,
  });
  assert.equal(art.cli, "agy");
  assert.equal(art.version, "1.5.25");
  assert.equal(art.fileName, "agy-1.5.25-linux_amd64.tar.gz");
  assert.equal(art.sha512, sha512);

  const latest = await resolveOfficialLatest("agy", {
    arch: "x86_64",
    fetchJson: async () => manifest,
    fetchText: async () => "",
  });
  assert.equal(latest, "1.5.25");
});

test("downloadFile 支持 sha512 校验并返回同步计算的 sha256", async (t) => {
  const { root } = makeHome(t);
  const payload = Buffer.from("agy-fake-binary-payload-v1.5.25");
  const sha512 = hashBuf(payload, "sha512");
  const sha256 = hashBuf(payload, "sha256");

  const open = async () => ({
    res: Object.assign(Readable.from([payload]), {
      statusCode: 200,
      headers: { "content-length": String(payload.length) },
    }),
  });

  const dl = await downloadFile({
    urls: ["https://storage.googleapis.com/example/agy.tar.gz"],
    dir: path.join(root, "dl"),
    fileName: "agy-1.5.25-linux_amd64.tar.gz",
    sha512,
    open,
  });
  assert.equal(dl.sha512, sha512);
  assert.equal(dl.sha256, sha256);
  assert.equal(dl.size, payload.length);
  assert.equal(dl.reused, false);

  // 再次下载直接复用本地校验通过的文件
  const reused = await downloadFile({
    urls: ["https://storage.googleapis.com/example/agy.tar.gz"],
    dir: path.join(root, "dl"),
    fileName: "agy-1.5.25-linux_amd64.tar.gz",
    sha512,
    open: async () => {
      throw new Error("should not hit network when reusing");
    },
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.sha256, sha256);
});

test("team-cache 白名单支持 agy 文件名并保持默认列表兼容", { skip: skipPosix }, (t) => {
  assert.equal(cacheFileName("agy", "1.5.25", "linux_amd64"), "agy-1.5.25-linux_amd64.tar.gz");
  assert.equal(cacheFileName("agy", "1.5.25", "linux_amd64", { isTarGz: false }), "agy-1.5.25-linux_amd64");
  assert.equal(isCacheArtifactName("agy", "1.5.25", "agy-1.5.25-linux_amd64.tar.gz"), true);
  assert.equal(isCacheArtifactName("agy", "1.5.25", "agy-1.5.24-linux_amd64.tar.gz"), false);
  assert.equal(isCacheArtifactName("agy", "1.5.25", "evil.sh"), false);

  const { root, home } = makeHome(t);
  const hubDir = path.join(root, "hub");
  const agyDir = path.join(hubDir, "cli-cache", "agy", "1.5.25");
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, "agy-1.5.25-linux_amd64.tar.gz"), "abc");

  const defaultList = parseRemoteKv(runLocal(home, buildCacheListCommand(hubDir)).stdout);
  assert.equal(defaultList.lists["cache.agy"], undefined);

  const fullList = parseRemoteKv(runLocal(home, buildCacheListCommand(hubDir, { clis: ["codex", "claude", "agy"] })).stdout);
  assert.deepEqual(parseCacheEntries(fullList.lists["cache.agy"], "agy"), [
    { version: "1.5.25", fileName: "agy-1.5.25-linux_amd64.tar.gz", size: 3 },
  ]);
});

test("端到端：多集群同步一次下载分发两台集群、二次幂等跳过、旧版裁剪，且离线 install.sh 实跑三件套", { skip: skipPosix }, async (t) => {
  const { root, home, fixtures } = makeHome(t);
  const codexTarget = "x86_64-unknown-linux-musl";
  const claudePlatform = "linux-x64";
  const agyPlatform = "linux_amd64";

  // 准备三件套假产物（真实可执行的 shell 脚本 + tar.gz）
  const codexPkg = buildCodexPackage(fixtures, "0.175.0", codexTarget);
  const claudePkg = buildClaudeBinary(fixtures, "2.1.335", claudePlatform);
  const agyPkg = buildAgyPackage(fixtures, "1.5.25", agyPlatform);

  // 两台同架构集群共享目录，其中 cluster-a 上预埋两个旧版 codex 以验证只保留 2 版
  const hubA = path.join(root, "hub-a");
  const hubB = path.join(root, "hub-b");
  fs.mkdirSync(hubA, { mode: 0o1777 });
  fs.mkdirSync(hubB, { mode: 0o1777 });
  fs.mkdirSync(path.join(hubA, "cli-cache", "codex", "0.160.0"), { recursive: true });
  fs.writeFileSync(path.join(hubA, "cli-cache", "codex", "0.160.0", codexPkg.fileName), "old1");
  fs.mkdirSync(path.join(hubA, "cli-cache", "codex", "0.170.0"), { recursive: true });
  fs.writeFileSync(path.join(hubA, "cli-cache", "codex", "0.170.0", codexPkg.fileName), "old2");

  const targets = [
    { id: "cluster-a", label: "Cluster A", hubDir: hubA, remote: fakeRemote(home), upload: fakeUpload(home) },
    { id: "cluster-b", label: "Cluster B", hubDir: hubB, remote: fakeRemote(home), upload: fakeUpload(home) },
  ];

  const downloadCalls = [];
  const artifacts = {
    codex: { cli: "codex", version: "0.175.0", target: codexTarget, fileName: codexPkg.fileName, sha256: codexPkg.sha256, size: codexPkg.size, filePath: codexPkg.filePath },
    claude: { cli: "claude", version: "2.1.335", platform: claudePlatform, fileName: claudePkg.fileName, sha256: claudePkg.sha256, size: claudePkg.size, filePath: claudePkg.filePath },
    agy: { cli: "agy", version: "1.5.25", platform: agyPlatform, fileName: agyPkg.fileName, sha256: agyPkg.sha256, sha512: agyPkg.sha512, size: agyPkg.size, filePath: agyPkg.filePath },
  };

  const runSync = () => syncClusterCaches({
    targets,
    clis: ["codex", "claude", "agy"],
    downloadDir: path.join(root, "dl"),
    resolveArtifact: async (cli) => artifacts[cli],
    download: async (art) => {
      downloadCalls.push(art.cli);
      return { filePath: art.filePath, size: art.size, sha256: art.sha256, ...(art.sha512 ? { sha512: art.sha512 } : {}), reused: false };
    },
    now: () => new Date("2026-12-06T07:00:00Z"),
  });

  // 第一次同步：三件套各只下载 1 次，分发到 2 台集群（共更新 6 项）
  const first = await runSync();
  assert.equal(first.failedCount, 0);
  assert.equal(first.updatedCount, 6);
  assert.deepEqual(downloadCalls.sort(), ["agy", "claude", "codex"], "同架构多集群每工具只下载一次");
  assert.deepEqual(fs.readdirSync(path.join(hubA, "cli-cache", "codex")).sort(), ["0.170.0", "0.175.0"], "保留最新 2 版，删掉 0.160.0");

  const envA = parseLatestEnv(fs.readFileSync(path.join(hubA, "cli-cache", LATEST_ENV_FILE), "utf8"));
  assert.equal(envA.CODEX_VERSION, "0.175.0");
  assert.equal(envA.CLAUDE_VERSION, "2.1.335");
  assert.equal(envA.AGY_VERSION, "1.5.25");
  assert.equal(envA.AGY_SHA512, agyPkg.sha512);
  assert.equal(fs.statSync(path.join(hubA, "cli-cache", INSTALL_SCRIPT_FILE)).mode & 0o777, 0o755);

  // 第二次同步：全部命中缓存，零下载、零清单重传
  downloadCalls.length = 0;
  const second = await runSync();
  assert.equal(second.failedCount, 0);
  assert.equal(second.updatedCount, 0);
  assert.equal(second.skippedCount, 6);
  assert.equal(downloadCalls.length, 0);
  assert.equal(second.clusters[0].manifestUpdated, false);
  assert.equal(second.clusters[0].installerUpdated, false);

  // 新人在干净 HOME 里实跑离线 install.sh（注入 x86_64 的 fake uname 模拟集群节点）
  const newcomerHome = path.join(root, "newcomer");
  const fakeBin = path.join(root, "fakebin");
  fs.mkdirSync(newcomerHome, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, "uname"), '#!/bin/sh\nif [ "$1" = "-m" ]; then echo x86_64; else /usr/bin/uname "$@"; fi\n', { mode: 0o755 });
  const installSh = path.join(hubA, "cli-cache", INSTALL_SCRIPT_FILE);
  const runInstaller = (args = []) => execFileSync("bash", [installSh, ...args], {
    env: { HOME: newcomerHome, PATH: `${fakeBin}:/usr/bin:/bin`, TMPDIR: path.join(root, "tmp") },
    encoding: "utf8",
  });
  fs.mkdirSync(path.join(root, "tmp"), { recursive: true });

  const checkBefore = runInstaller(["--check"]);
  assert.match(checkBefore, /codex : 当前 未安装 \| 缓存最新 0\.175\.0/);
  assert.match(checkBefore, /claude: 当前 未安装 \| 缓存最新 2\.1\.335/);
  assert.match(checkBefore, /agy\s+: 当前 未安装 \| 缓存最新 1\.5\.25/);

  const installOut = runInstaller();
  assert.match(installOut, /codex 安装完成: codex-cli 0\.175\.0/);
  assert.match(installOut, /claude 安装完成: 2\.1\.335/);
  assert.match(installOut, /agy 安装完成: 1\.5\.25/);

  // 验证官方原生布局
  assert.match(fs.readlinkSync(path.join(newcomerHome, ".local", "bin", "codex")), /\.codex\/packages\/standalone\/current\/bin\/codex$/);
  assert.match(fs.readlinkSync(path.join(newcomerHome, ".local", "bin", "claude")), /\.local\/share\/claude\/versions\/2\.1\.335$/);
  assert.equal(fs.lstatSync(path.join(newcomerHome, ".local", "bin", "agy")).isFile(), true);

  // 再次运行自动跳过已是最新
  const rerunOut = runInstaller();
  assert.match(rerunOut, /codex 0\.175\.0 已是最新，跳过/);
  assert.match(rerunOut, /claude 2\.1\.335 已是最新，跳过/);
  assert.match(rerunOut, /agy 1\.5\.25 已是最新，跳过/);

  // 篡改共享盘里的 agy 包 → 校验失败拒绝安装且不破坏原文件
  fs.writeFileSync(path.join(hubA, "cli-cache", "agy", "1.5.25", agyPkg.fileName), "tampered-bytes");
  assert.throws(() => runInstaller(["--only", "agy", "--force"]));
  const stillOk = execFileSync(path.join(newcomerHome, ".local", "bin", "agy"), ["--version"], { encoding: "utf8" }).trim();
  assert.equal(stillOk, "1.5.25");
});

test("launchd plist 遵循无明文 .log 规范并正确转义参数；CLI 参数解析正确", () => {
  const plist = renderLaunchdPlist({
    scriptPath: "/Users/demo/cluster-ops-console/scripts/sync-cli-cache.mjs",
    workingDirectory: "/Users/demo/cluster-ops-console",
    extraArgs: ["--quiet"],
  });
  assert.match(plist, new RegExp(`<string>${LAUNCHD_LABEL}</string>`));
  assert.match(plist, new RegExp(`<integer>${DEFAULT_SYNC_INTERVAL_SEC}</integer>`));
  assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/dev\/null<\/string>/);
  assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>\/dev\/null<\/string>/);

  const parsed = parseArgs(["--clis", "claude,agy", "--dry-run", "--interval", "3600"]);
  assert.deepEqual(parsed.clis, ["claude", "agy"]);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.intervalSec, 3600);
  assert.throws(() => parseArgs(["--clis", "unknown"]), /不支持的 CLI/);
  assert.throws(() => parseArgs(["--interval", "10"]), /至少|>= 60/);

  const envText = renderLatestEnv({
    updatedAt: "2026-12-06T07:00:00Z",
    arch: "x86_64",
    items: {
      agy: {
        version: "1.5.25",
        platform: "linux_amd64",
        fileName: "agy-1.5.25-linux_amd64.tar.gz",
        size: 1234,
        sha256: "b".repeat(64),
        sha512: "c".repeat(128),
      },
    },
  });
  assert.equal(parseLatestEnv(envText).INSTALL_SCRIPT_VERSION, INSTALL_SCRIPT_VERSION);
  assert.match(renderClusterInstallScript(), new RegExp(`CLI_CACHE_INSTALLER_VERSION=${INSTALL_SCRIPT_VERSION}`));
});
