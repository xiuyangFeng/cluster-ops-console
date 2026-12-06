// scripts/cli-cache/install-script.mjs —— 集群共享缓存的 latest.env 与离线一键安装脚本（install.sh）生成器。
//
// 集群共享目录布局：
//   <hubDir>/cli-cache/
//     ├── codex/<ver>/codex-package-<target>.tar.gz
//     ├── claude/<ver>/claude-<ver>-<platform>
//     ├── agy/<ver>/agy-<ver>-<platform>[.tar.gz]
//     ├── latest.env   (纯 ASCII KEY=VALUE 清单，记录各 CLI 当前最新版本、文件名、大小与校验和)
//     └── install.sh   (无外网依赖、原子安装/升级三件套的离线脚本)
//
// 安全边界：
//   - latest.env 所有字段只允许严格白名单字符；install.sh 绝不 `source` 或 `eval` latest.env，
//     只按 `KEY=VALUE` 逐行解析并校验路径不含 `/` 或 `..`。
//   - install.sh 先把共享文件拷进个人私有临时目录（umask 077），核对 sha256（agy 同时核对官方 sha512），
//     校验通过后才解包/激活到官方原生目录布局，并执行 `--version` 冒烟验证。
import { isSha256, isSha512 } from "../../work/monitor/lib/cli/sources.mjs";
import { isStrictVersion } from "../../work/monitor/lib/cli/versions.mjs";

export const LATEST_ENV_FILE = "latest.env";
export const INSTALL_SCRIPT_FILE = "install.sh";
export const INSTALL_SCRIPT_VERSION = "1";

const SAFE_TOKEN = /^[A-Za-z0-9._:+TZ-]{1,128}$/;

function assertToken(value, label) {
  const s = String(value ?? "");
  if (!SAFE_TOKEN.test(s)) throw new Error(`${label} 非法: ${JSON.stringify(value)}`);
  return s;
}

// 纯函数：把同步结果渲染成确定性的 latest.env 文本（稳定字段顺序便于按内容比对是否需要重传）。
// items: { codex?: { version, target, fileName, size, sha256 }, claude?: { version, platform, fileName, size, sha256 }, agy?: { version, platform, fileName, size, sha256, sha512 } }
export function renderLatestEnv({ updatedAt, arch, musl = false, items = {} }) {
  const lines = [
    "# Managed by scripts/sync-cli-cache.mjs - do not edit manually",
    "SCHEMA_VERSION=1",
    `INSTALL_SCRIPT_VERSION=${INSTALL_SCRIPT_VERSION}`,
    `UPDATED_AT=${assertToken(updatedAt, "updatedAt")}`,
    `ARCH=${assertToken(arch, "arch")}`,
    `MUSL=${musl ? "1" : "0"}`,
  ];

  if (items.codex) {
    const c = items.codex;
    if (!isStrictVersion(c.version)) throw new Error(`codex version 非法: ${c.version}`);
    if (!isSha256(c.sha256)) throw new Error("codex sha256 非法");
    lines.push(
      `CODEX_VERSION=${c.version}`,
      `CODEX_TARGET=${assertToken(c.target, "codex.target")}`,
      `CODEX_FILE=${assertToken(c.fileName, "codex.fileName")}`,
      `CODEX_SIZE=${assertToken(String(c.size), "codex.size")}`,
      `CODEX_SHA256=${c.sha256}`,
    );
  }

  if (items.claude) {
    const c = items.claude;
    if (!isStrictVersion(c.version)) throw new Error(`claude version 非法: ${c.version}`);
    if (!isSha256(c.sha256)) throw new Error("claude sha256 非法");
    lines.push(
      `CLAUDE_VERSION=${c.version}`,
      `CLAUDE_PLATFORM=${assertToken(c.platform, "claude.platform")}`,
      `CLAUDE_FILE=${assertToken(c.fileName, "claude.fileName")}`,
      `CLAUDE_SIZE=${assertToken(String(c.size), "claude.size")}`,
      `CLAUDE_SHA256=${c.sha256}`,
    );
  }

  if (items.agy) {
    const a = items.agy;
    if (!isStrictVersion(a.version)) throw new Error(`agy version 非法: ${a.version}`);
    if (!isSha256(a.sha256)) throw new Error("agy sha256 非法");
    if (a.sha512 && !isSha512(a.sha512)) throw new Error("agy sha512 非法");
    lines.push(
      `AGY_VERSION=${a.version}`,
      `AGY_PLATFORM=${assertToken(a.platform, "agy.platform")}`,
      `AGY_FILE=${assertToken(a.fileName, "agy.fileName")}`,
      `AGY_SIZE=${assertToken(String(a.size), "agy.size")}`,
      `AGY_SHA256=${a.sha256}`,
    );
    if (a.sha512) lines.push(`AGY_SHA512=${a.sha512}`);
  }

  return `${lines.join("\n")}\n`;
}

// 解析 latest.env（只认 KEY=VALUE 简单行，注释/空行忽略）。
export function parseLatestEnv(text) {
  const out = {};
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (/^[A-Z0-9_]{1,40}$/.test(key) && SAFE_TOKEN.test(val)) {
      out[key] = val;
    }
  }
  return out;
}

// 去掉 UPDATED_AT 后对比两份 latest.env 是否有实质变化（避免每次定时任务因为时间戳不同而重传）。
export function latestEnvFingerprint(envMap) {
  const keys = Object.keys(envMap || {}).filter((k) => k !== "UPDATED_AT").sort();
  return keys.map((k) => `${k}=${envMap[k]}`).join("\n");
}

// 生成集群内离线一键安装脚本（<hubDir>/cli-cache/install.sh）。
export function renderClusterInstallScript() {
  return `#!/usr/bin/env bash
# CLI_CACHE_INSTALLER_VERSION=${INSTALL_SCRIPT_VERSION}
# Offline cluster CLI installer for Codex, Claude Code, and Antigravity (agy).
# Managed automatically by codex-tunnel-monitor (scripts/sync-cli-cache.mjs).
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")" && pwd)"
MANIFEST="$SCRIPT_DIR/${LATEST_ENV_FILE}"
ONLY="codex,claude,agy"
CHECK_ONLY=0
FORCE=0

usage() {
  cat <<'EOF'
用法: bash install.sh [选项]

从集群共享缓存离线安装或更新最新版本的 Codex、Claude Code 与 Antigravity (agy)。

选项:
  --only <list>   只处理指定工具，逗号分隔（默认: codex,claude,agy）
  --check         仅对比当前已装版本与共享缓存最新版本，不修改本机文件
  --force         即使当前已是缓存最新版也重新安装
  -h, --help      显示帮助
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --only)
      if [ -z "\${2:-}" ]; then
        echo "[错误] --only 缺少参数" >&2
        exit 1
      fi
      ONLY="$2"
      shift
      ;;
    --check)
      CHECK_ONLY=1
      ;;
    --force)
      FORCE=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[错误] 未知参数: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

if [ ! -f "$MANIFEST" ] || [ ! -r "$MANIFEST" ]; then
  echo "[错误] 找不到清单文件: $MANIFEST" >&2
  exit 1
fi

manifest_get() {
  awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$MANIFEST" | tr -d '\\r'
}

safe_name() {
  case "$1" in
    ""|*/*|*..*) return 1 ;;
    *[!A-Za-z0-9._-]*) return 1 ;;
    *) return 0 ;;
  esac
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

sha512_of() {
  if command -v sha512sum >/dev/null 2>&1; then
    sha512sum "$1" | awk '{print $1}'
  else
    shasum -a 512 "$1" | awk '{print $1}'
  fi
}

swap_link() {
  local target="$1" dest="$2" tmp="$3"
  rm -f "$tmp"
  ln -s "$dest" "$tmp" || return 1
  if mv -Tf "$tmp" "$target" 2>/dev/null; then
    return 0
  fi
  if mv -hf "$tmp" "$target" 2>/dev/null; then
    return 0
  fi
  rm -f "$tmp"
  ln -sfn "$dest" "$target"
}

extract_semver() {
  printf '%s\\n' "$1" | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.]+)?' | head -n 1 || true
}

current_version_of() {
  local name="$1" bin="" out=""
  if [ -x "$HOME/.local/bin/$name" ]; then
    bin="$HOME/.local/bin/$name"
  elif command -v "$name" >/dev/null 2>&1; then
    bin="$(command -v "$name")"
  else
    return 0
  fi
  out="$("$bin" --version 2>/dev/null | head -n 1 || true)"
  extract_semver "$out"
}

norm_arch() {
  case "$1" in
    x86_64|amd64) printf 'x86_64' ;;
    aarch64|arm64) printf 'arm64' ;;
    *) printf '%s' "$1" ;;
  esac
}

CACHE_ARCH="$(norm_arch "$(manifest_get ARCH)")"
HOST_ARCH="$(norm_arch "$(uname -m)")"
if [ -n "$CACHE_ARCH" ] && [ "$CACHE_ARCH" != "$HOST_ARCH" ]; then
  echo "[错误] 架构不匹配：共享缓存是 $CACHE_ARCH，当前节点是 $HOST_ARCH" >&2
  exit 1
fi

UPDATED_AT="$(manifest_get UPDATED_AT)"
echo "共享缓存目录: $SCRIPT_DIR"
if [ -n "$UPDATED_AT" ]; then
  echo "缓存同步时间: $UPDATED_AT"
fi

TMP_DIR=""
cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

ensure_tmp_dir() {
  if [ -z "$TMP_DIR" ]; then
    local old_umask
    old_umask="$(umask)"
    umask 077
    TMP_DIR="$(mktemp -d "\${TMPDIR:-/tmp}/cli-cache-install.XXXXXX")"
    umask "$old_umask"
  fi
}

copy_and_verify() {
  local src="$1" file_name="$2" expect_256="$3" expect_512="\${4:-}"
  if [ ! -f "$src" ] || [ ! -r "$src" ]; then
    echo "  [失败] 缓存文件不存在或不可读: $src" >&2
    return 1
  fi
  ensure_tmp_dir
  local dst="$TMP_DIR/$file_name"
  rm -f "$dst"
  cp "$src" "$dst"
  if [ -n "$expect_256" ]; then
    local actual_256
    actual_256="$(sha256_of "$dst")"
    if [ "$actual_256" != "$expect_256" ]; then
      rm -f "$dst"
      echo "  [失败] SHA256 校验不通过，已中止安装" >&2
      return 1
    fi
  fi
  if [ -n "$expect_512" ]; then
    local actual_512
    actual_512="$(sha512_of "$dst")"
    if [ "$actual_512" != "$expect_512" ]; then
      rm -f "$dst"
      echo "  [失败] SHA512 校验不通过，已中止安装" >&2
      return 1
    fi
  fi
  printf '%s' "$dst"
}

install_codex() {
  local ver target file sha256 cur src staged root rel_name dest staging old link_bin final
  ver="$(manifest_get CODEX_VERSION)"
  target="$(manifest_get CODEX_TARGET)"
  file="$(manifest_get CODEX_FILE)"
  sha256="$(manifest_get CODEX_SHA256)"
  if [ -z "$ver" ] || [ -z "$target" ] || [ -z "$file" ] || [ -z "$sha256" ]; then
    echo "[-] codex: 共享缓存里暂无记录，跳过"
    return 0
  fi
  safe_name "$ver" && safe_name "$target" && safe_name "$file" || {
    echo "[失败] codex 清单字段非法" >&2
    return 1
  }
  cur="$(current_version_of codex)"
  if [ "$CHECK_ONLY" = "1" ]; then
    echo "codex : 当前 \${cur:-未安装} | 缓存最新 $ver"
    return 0
  fi
  if [ "$FORCE" != "1" ] && [ "$cur" = "$ver" ]; then
    echo "[=] codex $ver 已是最新，跳过"
    return 0
  fi
  echo "[*] 正在安装 codex $ver（原版本: \${cur:-未安装}）..."
  ensure_tmp_dir
  src="$SCRIPT_DIR/codex/$ver/$file"
  staged="$(copy_and_verify "$src" "$file" "$sha256")" || return 1

  root="\${CODEX_HOME:-$HOME/.codex}/packages/standalone"
  rel_name="\${ver}-\${target}"
  dest="$root/releases/$rel_name"
  staging="$root/releases/.staging.\${rel_name}.$$"
  old="$root/releases/.old.\${rel_name}.$$"
  link_bin="$HOME/.local/bin/codex"

  mkdir -p "$root/releases" "$HOME/.local/bin" || return 1
  rm -rf "$staging"
  mkdir -p "$staging" || return 1
  tar -xzf "$staged" -C "$staging" || { rm -rf "$staging"; echo "  [失败] codex 解包失败" >&2; return 1; }
  chmod 0755 "$staging/bin/codex" "$staging/bin/codex-code-mode-host" "$staging/codex-path/rg" 2>/dev/null || true
  if [ -f "$staging/codex-resources/bwrap" ]; then
    chmod 0755 "$staging/codex-resources/bwrap"
  fi
  ln -sf bin/codex "$staging/codex"
  if [ ! -x "$staging/bin/codex" ]; then
    rm -rf "$staging"
    echo "  [失败] codex 解包结构不完整" >&2
    return 1
  fi
  "$staging/bin/codex" --version >/dev/null 2>&1 || {
    rm -rf "$staging"
    echo "  [失败] codex 冒烟验证失败" >&2
    return 1
  }
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    mv "$dest" "$old"
  fi
  if mv "$staging" "$dest"; then
    rm -rf "$old"
  else
    if [ -e "$old" ] || [ -L "$old" ]; then
      mv "$old" "$dest" || true
    fi
    rm -rf "$staging"
    echo "  [失败] codex 目录切换失败" >&2
    return 1
  fi
  swap_link "$root/current" "$dest" "$root/.current.$$"
  printf '%s' "$rel_name" > "$root/auto-update-version.tmp.$$"
  mv -f "$root/auto-update-version.tmp.$$" "$root/auto-update-version"
  if [ -e "$link_bin" ] && [ ! -L "$link_bin" ]; then
    cp -p "$link_bin" "$link_bin.bak.$(date +%s)"
  fi
  swap_link "$link_bin" "$root/current/bin/codex" "$HOME/.local/bin/.codex.$$"
  final="$("$link_bin" --version 2>/dev/null | head -n 1 || true)"
  echo "[+] codex 安装完成: $final"
}

install_claude() {
  local ver file sha256 cur src staged versions_dir dest tmp link_bin final
  ver="$(manifest_get CLAUDE_VERSION)"
  file="$(manifest_get CLAUDE_FILE)"
  sha256="$(manifest_get CLAUDE_SHA256)"
  if [ -z "$ver" ] || [ -z "$file" ] || [ -z "$sha256" ]; then
    echo "[-] claude: 共享缓存里暂无记录，跳过"
    return 0
  fi
  safe_name "$ver" && safe_name "$file" || {
    echo "[失败] claude 清单字段非法" >&2
    return 1
  }
  cur="$(current_version_of claude)"
  if [ "$CHECK_ONLY" = "1" ]; then
    echo "claude: 当前 \${cur:-未安装} | 缓存最新 $ver"
    return 0
  fi
  if [ "$FORCE" != "1" ] && [ "$cur" = "$ver" ]; then
    echo "[=] claude $ver 已是最新，跳过"
    return 0
  fi
  echo "[*] 正在安装 claude $ver（原版本: \${cur:-未安装}）..."
  ensure_tmp_dir
  src="$SCRIPT_DIR/claude/$ver/$file"
  staged="$(copy_and_verify "$src" "$file" "$sha256")" || return 1

  versions_dir="$HOME/.local/share/claude/versions"
  dest="$versions_dir/$ver"
  tmp="$versions_dir/.\${ver}.tmp.$$"
  link_bin="$HOME/.local/bin/claude"

  mkdir -p "$versions_dir" "$HOME/.local/bin" || return 1
  mv -f "$staged" "$tmp" || return 1
  chmod 0755 "$tmp"
  "$tmp" --version >/dev/null 2>&1 || {
    rm -f "$tmp"
    echo "  [失败] claude 冒烟验证失败" >&2
    return 1
  }
  mv -f "$tmp" "$dest"
  if [ -e "$link_bin" ] && [ ! -L "$link_bin" ]; then
    cp -p "$link_bin" "$link_bin.bak.$(date +%s)"
  fi
  swap_link "$link_bin" "$dest" "$HOME/.local/bin/.claude.$$"
  final="$("$link_bin" --version 2>/dev/null | head -n 1 || true)"
  echo "[+] claude 安装完成: $final"
}

install_agy() {
  local ver file sha256 sha512 cur src staged bin_dir target_bin tmp extracted final
  ver="$(manifest_get AGY_VERSION)"
  file="$(manifest_get AGY_FILE)"
  sha256="$(manifest_get AGY_SHA256)"
  sha512="$(manifest_get AGY_SHA512)"
  if [ -z "$ver" ] || [ -z "$file" ] || [ -z "$sha256" ]; then
    echo "[-] agy: 共享缓存里暂无记录，跳过"
    return 0
  fi
  safe_name "$ver" && safe_name "$file" || {
    echo "[失败] agy 清单字段非法" >&2
    return 1
  }
  cur="$(current_version_of agy)"
  if [ "$CHECK_ONLY" = "1" ]; then
    echo "agy   : 当前 \${cur:-未安装} | 缓存最新 $ver"
    return 0
  fi
  if [ "$FORCE" != "1" ] && [ "$cur" = "$ver" ]; then
    echo "[=] agy $ver 已是最新，跳过"
    return 0
  fi
  echo "[*] 正在安装 agy $ver（原版本: \${cur:-未安装}）..."
  ensure_tmp_dir
  src="$SCRIPT_DIR/agy/$ver/$file"
  staged="$(copy_and_verify "$src" "$file" "$sha256" "$sha512")" || return 1

  bin_dir="$HOME/.local/bin"
  target_bin="$bin_dir/agy"
  tmp="$bin_dir/.agy.tmp.$$"
  mkdir -p "$bin_dir" || return 1

  case "$file" in
    *.tar.gz)
      local extract_dir="$TMP_DIR/agy-extract.$$"
      rm -rf "$extract_dir"
      mkdir -p "$extract_dir" || return 1
      tar -xzf "$staged" -C "$extract_dir" || { echo "  [失败] agy 解包失败" >&2; return 1; }
      if [ -f "$extract_dir/antigravity" ]; then
        extracted="$extract_dir/antigravity"
      else
        extracted="$(find "$extract_dir" -maxdepth 2 -type f -name 'antigravity' | head -n 1 || true)"
      fi
      ;;
    *)
      extracted="$staged"
      ;;
  esac
  if [ ! -f "$extracted" ]; then
    echo "  [失败] agy 安装包内未找到可执行文件" >&2
    return 1
  fi
  cp "$extracted" "$tmp"
  chmod 0755 "$tmp"
  "$tmp" --version >/dev/null 2>&1 || {
    rm -f "$tmp"
    echo "  [失败] agy 冒烟验证失败" >&2
    return 1
  }
  mv -f "$tmp" "$target_bin"
  if [ -z "$cur" ]; then
    "$target_bin" install --skip-aliases >/dev/null 2>&1 || true
  fi
  final="$("$target_bin" --version 2>/dev/null | head -n 1 || true)"
  echo "[+] agy 安装完成: $final"
}

IFS=',' read -r -a REQUESTED <<< "$ONLY"
FAILED=0
for item in "\${REQUESTED[@]}"; do
  name="$(printf '%s' "$item" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  case "$name" in
    "") ;;
    codex) install_codex || FAILED=1 ;;
    claude|claude-code) install_claude || FAILED=1 ;;
    agy|antigravity) install_agy || FAILED=1 ;;
    *)
      echo "[错误] 不支持的工具名: $name（可选: codex, claude, agy）" >&2
      FAILED=1
      ;;
  esac
done

if [ "$CHECK_ONLY" != "1" ] && [ "$FAILED" = "0" ]; then
  case ":\${PATH:-}:" in
    *":$HOME/.local/bin:"*) ;;
    *)
      echo ""
      echo "提示: $HOME/.local/bin 尚未加入当前 PATH，可执行："
      echo '  export PATH="$HOME/.local/bin:$PATH"'
      ;;
  esac
fi

exit "$FAILED"
`;
}
