# 集群运维工作台（Codex Operations Console）

在你的电脑和一台 Linux 服务器（计算集群登录节点、实验室 GPU 服务器、云主机都行）之间建立一条稳定的 SSH 反向隧道，**3 分钟让不能直连外网的服务器通过你的电脑快速通网**（支持 `curl`、`git`、`pip`、`conda`、`huggingface`、`Codex`、`Claude Code` 等）；同时把隧道状态、服务器 CPU / 内存 / 磁盘 / GPU、Slurm 作业和 AI 用量收进一个桌面窗口，断线自动重连。

A desktop console that keeps an SSH reverse tunnel between your computer and a Linux server so tools on the server (`curl`, `git`, `pip`, Codex, Claude Code, …) reach the internet through your local network — plus monitoring for the tunnel, server load, GPUs, Slurm jobs, and AI usage. The UI is in Simplified Chinese.

---

## ⚡ Windows 同学 3 分钟快速通网（推荐）

> 详细图文与排错见 **[Windows 3 分钟快速上手与通网指南](docs/windows-quickstart.md)**（可直接把这篇链接发给课题组新同学）。

**无需安装 Node.js、Git、Python 或 PuTTY，不需要管理员权限：**

1. **下载安装**：到 [Releases](../../releases) 下载最新版 `CodexOperationsConsole-<版本>-windows-x64-setup.exe`，双击安装。
   - 遇到蓝色提示「Windows 已保护你的电脑」时，点 **「更多信息」→「仍要运行」**（开源构建暂未购买商业签名，可用同目录 `.sha256` 校验）。
   - 如果系统缺少自带的 OpenSSH 客户端，安装器会自动提醒并一键安装（只需确认一次 UAC）。
2. **填账号一键通网**：打开软件自动弹出「接入集群」引导（默认 **「一键通网（推荐）」**）：
   - 填服务器 IP/域名、SSH 端口、你的集群用户名和登录密码（**支持直接把 `ssh -p 22 用户名@IP` 整条粘贴进集群地址框，会自动拆分填充**）；
   - 首次连接核对一次服务器指纹后，工作台自动完成：**生成专用免密密钥 → 安装公钥 → 分配个人端口 → 建立反向隧道 → 出网自测（直连不通时自动切换为 Windows 系统代理）→ 写入集群代理环境**；
   - 密码只用于安装公钥这一次，**不保存、不落盘、不写日志**。
3. **在集群终端直接用网**：
   - **新开的集群终端**已自动带代理，直接运行 `curl`、`git`、`pip`、`codex`、`claude` 即可；
   - **之前已打开的旧终端**执行一行 `source ~/.config/cluster-workbench/env.sh` 立即生效；
   - 平时把工作台最小化到系统托盘保持运行即可，断网/休眠恢复后会自动重连。不需要装 AI CLI 的同学，通网完成后直接点「进入工作台」即可跳过工具安装步骤。

---

## 下载安装（全平台）

到 [Releases](../../releases) 下载最新版本：

| 系统 | 下载文件 | 说明 |
| --- | --- | --- |
| **Windows 10 1809+（x64，推荐）** | `CodexOperationsConsole-<版本>-windows-x64-setup.exe` | 双击安装到当前用户目录，**免管理员**，支持软件内一键热更新 |
| **Windows 免安装便携版** | `CodexOperationsConsole-<版本>-windows-x64.zip` | 右键「全部解压」到固定目录（避开下载目录与 OneDrive），双击 `Codex Operations Console.exe` |
| **macOS（Apple 芯片）** | `CodexOperationsConsole-<版本>-macos.dmg` | 打开后把 App 拖进「应用程序」 |
| **Linux** | — | 用源码运行（见下文「从源码运行」），网页模式 |

<details>
<summary>首次打开的系统拦截提醒、SHA-256 校验与 OpenSSH 说明</summary>

安装包目前**没有商业代码签名**，首次打开时系统会提醒一次：

- **Windows**：SmartScreen 提示「Windows 已保护你的电脑」时，点「更多信息 → 仍要运行」。
- **macOS**：提示「无法验证开发者」时，打开「系统设置 → 隐私与安全性」，在页面下方点「仍要打开」；或在终端执行 `xattr -dr com.apple.quarantine "/Applications/Codex Operations Console.app"`。

每个安装包旁都附带 `.sha256` 校验文件及 GitHub 构建来源证明（artifact attestation），可核对产物确实来自本仓库流水线：
- Windows：`certutil -hashfile <文件> SHA256`
- macOS：`shasum -a 256 -c <文件>.sha256`

**Windows 依赖系统自带的 OpenSSH 客户端**：安装器与应用内引导均会自动检测并提供一键安装（弹一次 UAC）；也可以手动在「设置 → 系统 → 可选功能 → 添加功能」中安装「OpenSSH 客户端」。WinSCP、PuTTY 自带的 SSH 不能替代它。

</details>

---

## 适合谁

- **集群 / 服务器不通外网**：需要让计算节点或登录节点经由自己的 Windows / macOS 电脑稳定访问 GitHub、PyPI、Hugging Face、OpenAI / Anthropic API 等；
- **想一眼看清集群状态**：在一个窗口里实时查看隧道通不通、CPU / 内存 / 磁盘 / GPU 负载、Slurm 作业队列、Codex / Claude Code 用量；
- **课题组多人共用一台服务器**：每人各用一条独立隧道与专属端口，互不干扰，维护者还可以预填服务器地址让同学免填 IP（见「团队部署」）。

---

## 使用模式与进阶功能

- **一键通网（默认） vs 仅监控资源**：首次接入默认走「一键通网」，自动完成免密 SSH、端口分配、反向隧道、系统代理识别和集群环境变量写入；如果同一内网下只需查看服务器资源、暂不需要通网，可在表单下拉框切换为「仅监控资源」。
- **可选的 AI CLI 引导**：通网完成后，如果需要在集群上使用 Codex 或 Claude Code，可直接在引导页继续安装工具、配置官方账号或中转站 API Key 并发送测试对话；只需集群通网可直接关闭引导进入工作台。
- **本机代理自动适配**：使用 Clash / v2rayN / FlClash 等代理软件时，建议开「规则模式 + 系统代理」（避免 TUN 模式劫持校内 SSH）。接入引导发现直连不通且系统代理可用时，会**自动切换为系统代理**并完成复测；之后也可随时在「配置 → 出网设置」调整直连 / 系统代理 / 手动 HTTP 代理。
- **多个服务器连接**：页面顶部点「添加连接」，可分别保存多台服务器的 IP、SSH 端口、账号和可选私钥路径，随时切换且互不影响。
- **换一台电脑**：在新电脑装好软件后，进入「配置 → 换电脑 / 重新检测接入」填写地址和账号，用一次密码完成本机公钥授权即可。私钥留在各自电脑上，无需从旧电脑拷贝，也不会删除旧电脑的授权。
- **root / 管理员入口**：用 `root` 账号接入后侧栏自动显示「团队管理」和「存储管理」；普通账号仅在列入 `adminUsers` 时显示。存储管理不会在登录时静默安装任何远端脚本。

<details>
<summary>接入过程会改动哪些位置（均可一键撤销）</summary>

接入过程只改动以下受管位置，随时可在「配置 → 接入引导 → 撤销接入」中一键撤销：

| 位置 | 改动 |
| --- | --- |
| 本机 `~/.ssh/id_ed25519_codextunnel` | 新生成一把工作台专用密钥（不动你原有的默认密钥） |
| 本机 `~/.ssh/config` | 追加一段带受管标记的 `Host myserver` |
| 服务器 `~/.ssh/authorized_keys` | 追加上面那把专用公钥 |
| 服务器 `~/.config/cluster-workbench/env.sh` | 一键通网模式下写入代理环境变量，并在 shell 启动文件中加一行带标记的引入 |
| 本机个人配置 | Windows `%APPDATA%\codex-tunnel-monitor\`，macOS `~/Library/Application Support/codex-tunnel-monitor/`；覆盖安装和卸载都不会删除 |

**对服务器的要求**：Linux，开着 `sshd`，允许你的账号登录；通网模式需允许 SSH 端口转发（`AllowTcpForwarding` 不为 `no`）。不需要 root，不需要在服务器上装常驻服务。Slurm、NVIDIA GPU 有就显示，没有就不显示。

</details>

---

## 更新

- **Windows 安装版（`setup.exe`）**：支持软件内点击热更新——发现新版本点「更新并重启界面」，自动下载小更新包、校验并隔离自检后应用，只重启界面、**不断开后台隧道**，个人配置与数据完整保留；失败自动回滚。也可在左上角版本号 →「检查更新」手动触发。
- **macOS 安装版 / Windows 便携版 / Electron 底层升级**：通过「下载安装包」覆盖安装即可，个人配置保留。

---

## 团队部署（给课题组维护者）

多人共用一台服务器时，维护者可以在根目录 `config.json`（团队层）里预先填好服务器地址和共享端口目录，再自己打包发给同学——这样组内同学安装后**连 IP 和端口都不用输入**，只填自己的账号和密码就能通网：

```jsonc
{
  "servers": [{
    "id": "server-01", "name": "实验室集群", "host": "myserver",
    "sshHostName": "cluster.example.org",   // 预填地址：同学只需填账号和密码
    "sshPort": 22, "localPort": 8888
  }],
  "portRegistry": { "dir": "/shared/agent-hub/ports", "required": true }, // 服务器共享端口登记目录，防多人撞端口
  "adminUsers": ["your-account"]                                          // 可见「团队管理」与「存储管理」的管理员账号
}
```

每个人的账号、专属端口和个人服务器都写在个人层 `config.local.json`（字段见 [config.local.example.json](config.local.example.json)），不改团队层。

---

## 从源码运行与开发

需要 Node.js 22.12 ～ 26.x（推荐 24）和 git：

```bash
git clone <本仓库地址>
cd codex-tunnel-monitor
npm start            # Windows 也可以双击 start-console.cmd
```

网页模式不需要 `npm install`，启动后打开 `http://127.0.0.1:8877`。需要桌面窗口时执行一次 `npm install`（装 Electron 运行时）。

- 测试与检查：`npm test`、`npm run lint`、`npm run release-scan`
- 打包：`npm run package:windows`、`npm run package:mac`；推送 `v*` tag 自动由 GitHub Actions 构建双平台安装包并发布 Release（见 [docs/release.md](docs/release.md)）
- 架构说明：[docs/architecture.md](docs/architecture.md)

---

## 安全说明

- 密码只在安装本机专用公钥到服务器时用一次，不落盘、不写日志；之后全程走专用密钥。
- 反向隧道在服务器上仅绑定 `127.0.0.1`，外网无法访问；本机代理默认只放行 `443` 端口，其它端口需手动加入白名单。
- 本机保存的口令使用系统加密存储（Windows DPAPI / macOS 钥匙串）；集群侧 API Key 存放在个人目录 `~/.config/cluster-workbench/keys/`（目录 `700`、文件 `600`）。
- 发现安全问题请按 [SECURITY.md](SECURITY.md) 报告。

## 许可

[MIT](LICENSE)
