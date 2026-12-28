# My Mate ADE

**中文** · [English](README.en.md) · [完整使用手册](docs/user-guide.zh-CN.md) · [账号、工作树与跨主机交付](docs/operations.zh-CN.md) · [Agent 兼容矩阵](docs/agent-compatibility-matrix.md) · [参与贡献](CONTRIBUTING.md) · [安全报告](SECURITY.md)

**My Mate ADE** 让你在本机安排多个编程 Agent 协作，也能让不同模型各自实现同一个需求，比较差异后决定写入哪些文件。原生支持 Codex、Claude Code、Gemini CLI 和 Antigravity，更多 Agent 可从 ACP 注册表添加。目录收录、安装成功和实际可用是不同状态，接入时请查看本机探测和首次回复记录。

---

## 核心亮点

- **可治理的 DAG 编排 + 同题多模型竞速（Tournament）**
  - **DAG 协作**：支持 1–24 节点依赖图、条件分支、汇合规则（`all` / `any` / `quorum`）、关键节点审核、独立验收、运行期子任务委派、蓝图复用与调用/Token 预算控制。
  - 在分工页为已授权的 Codex、Claude Code、Gemini CLI 或 Antigravity 节点单独选账号。额度不足时，其他可运行节点继续。需要多台电脑时，在「多主机管理」给 2 至 6 个节点指定执行主机和前置条件。
  - 勾选 **同题多模型竞速** 后，2–4 个模型会在各自的工作区执行。你可以让各方案跑同一套测试，或让主模型单独评阅匿名差异。按文件选好方案，核对新增、修改、删除和冲突后再写入。采纳后分别核对原始测试与当前测试，通过后由你确认交付。[查看改选和撤销规则](docs/user-guide.zh-CN.md#同题竞速与采纳)
- **广泛的 Agent 生态（4 原生深度适配 + 官方 ACP 注册表）**
  - 原生支持 Codex、Claude Code、Gemini CLI、Antigravity，并内置官方 ACP Registry 同步与托管一键安装（涵盖 OpenCode、Copilot CLI、Aider、Cline、Goose、Qwen Code、Kimi、OpenHands 等）及本机 Ollama / OpenAI / Anthropic 兼容接口。
- **IDE 级分屏工作台（`Ctrl+\`）**
  - **语法高亮代码编辑器**：支持多语言实时着色、最高 512 KB 文件编辑、`Tab`/`Shift+Tab` 块缩进、自动对齐、`Ctrl+/` 注释切换与 `:行号` 快速跳转。
  - 支持 **双栏终端和运行预览**。可自动探测开发端口，点选页面元素生成修改提示。预览显示当前截图刷新率，实际速度受网络和解码耗时影响。
  - **全平台工单隔离 Worktree**：粘贴 **GitHub / GitLab / Gitee / Linear / Jira** 工单或 PR/MR 链接，一键拉起独立分支工作树并自动注入上下文，支持 CI 失败日志自动分析返工。
- **红队级权限边界与随身连续性**
  - 声明式收口桌面与远程 RPC 权限表，按设备、按项目提供四级授权（`仅对话` / `浏览与对比` / `浏览和编辑` / `编辑与终端`），项目测试命令强制桌面端人工确认。
  - 手机与桌面全程端到端加密（临时 P-256 ECDH + HKDF-SHA-256 + AES-GCM），支持局域网扫码直下 APK、iOS Safari PWA 免壳配对、多主机切换以及**飞书 / 钉钉 / 企业微信**双向加密回调审批。

---

## 1 分钟快速开始

环境要求：**Node.js 22.12+**、npm 10+，且本机至少已安装并登录一款 Agent CLI（如 `codex`、`claude`、`gemini` 或 `agy`）。

### 方式一：桌面客户端（Windows / macOS / Linux）

```bash
# 进入已取得的 My Mate ADE 源码目录
npm ci
npm run dev
```

首次打开时，按首页提示安装或登录 Agent，再点「重新检测」。选好项目和权限后，点「试试首条任务」会把示例放入空白输入框，检查后再发送。已有草稿会保留。需要并行协作或同题竞速时，点「协作」或输入 `/team`。正文和引用合计上限为 24,000 个 UTF-16 代码单元。桌面及安全网页可在本机加密保留未发送的聊天文字。Android 需主动启用加密离线副本。

已有安装包时，请核对版本、校验值和发布者。调试 APK 和未签名的本地安装程序只用于测试。升级前先读[切换与回退说明](docs/operations.zh-CN.md#安全切换与回退)，只靠手机连接主机时请保持现役进程运行。

开发者可查看 [SwiftUI 工程与配对说明](docs/ios-pwa-and-bridge.md)、[Node.js SDK](sdk/README.md) 和[协作模板示例](examples/templates/)。iOS 原生客户端需要 macOS 和 Xcode，目前提供源码，尚未上架。

### 方式二：零配置一键启动 `ade up` / 无头服务 `ade serve`（适合 macOS / Linux / WSL / 远端 SSH）

```bash
npm run build
# 在任意项目目录一键挂载当前项目并打开本地 Web 工作台（端口冲突自动顺延）
node scripts/ade-cli.mjs up
# 或以无头 E2EE 模式启动，直接在终端输出手机扫码配对码
node scripts/ade-cli.mjs serve --cwd --e2ee
```

终端会直接输出本地 Web 工作台地址与 E2EE 配对二维码，用手机或浏览器即可安全接入；配合 `ade service [systemd|launchd] --install` 可注册为系统常驻守护进程。

---

## 手机跨网连接、公测中继与一键自建

打开桌面端右上角的「手机连接」，直接点击「开启并生成二维码」即可使用内置的 **免费公测 Cloudflare 中继**（主备双线、端到端加密，免账号零配置）。免费公测线路按运营账号共享额度、**不保证 SLA**，高频或团队使用建议一键自建专属中继，或改用同一 Wi-Fi / USB / 临时隧道（`npm run setup:tunnel`）。
- 在同一局域网使用带 APK 的桌面包时，可用手机扫下载码安装 Android 客户端，再扫配对码授权。独立打包的桌面端可能未带 APK，请使用同版本的可信安装包。
- **自建 Cloudflare 中继**：支持一条命令部署自己的 [Cloudflare 中继](cloudflare-relay/README.md)。部署命令会在你的账号下创建或更新允许公开注册的 Worker，并保存地址覆盖内置公测兜底。请先确认账号、用量与费用限制，在能从电脑本机恢复连接时再切换。
- **国内 / 香港多租户 WSS 中继（支持多条备用线）**：自有国内备案或香港 VPS 可运行 `npm run relay:hosted` 搭建与 Cloudflare 协议一致的多租户 WSS 中继（无需静态密码、不限电脑数、兼容 Android/iOS/PWA），并用 `ade relay set <主线> [备用1] [备用2 ...]` 绑定最多 5 条并发竞速线路，详见 [自建多租户 WSS 中继指南](docs/self-hosted-relay.md)。
- **国内个人私有低延迟自建（EMQX）**：因 EMQX Cloud Serverless 采用单主机独立房间和静态设备账号（最多 24 台设备槽位），不能多用户共用同一实例；个人用户可免费注册专属 EMQX Cloud Serverless 部署，运行 `npm run emqx -- prepare <部署域名>` 接入，详见 [私有 EMQX 中继配置步骤](docs/user-guide.zh-CN.md#可选的私有-emqx-中继)。

```bash
# Wrangler 需要 Node.js 22.19+。先检查构建，此步骤不会部署或修改绑定。
node scripts/ade-cli.mjs relay deploy --dry-run
# 确实需要部署并切换到新中继时再执行以下命令
npx wrangler login
node scripts/ade-cli.mjs relay deploy
```

已有自建 Worker 或多租户 WSS 中继时，可以先用 `node scripts/ade-cli.mjs relay status` 查看当前生效的线路来源（优先级：`环境变量` > `hosted-relay.local.json` > 用户数据目录 `hosted-relay.json` > 内置公测中继）。需要改用新地址时，执行 `node scripts/ade-cli.mjs relay set <主线HTTPS地址> [备用1] [备用2 ...]`。这会覆盖用户数据目录中保存的中继地址。请勿公开这些命令的实际输出。

> **可插拔编排 SPI 说明**：全仓（含内置多 Agent DAG 编排引擎与竞速引擎）均基于 Apache-2.0 开源。同时，核心宿主已通过 `OrchestratorEngine` SPI（`spi-v1`）与内置 DAG 引擎保持零静态耦合，支持接入自定义/外部编排引擎或按需导出精简无 DAG 形态（`npm run release:export-community`），详见 [Orchestrator SPI 说明](docs/orchestrator-spi.md)。

---

## 常用命令速查

| 命令 | 说明 |
| --- | --- |
| `node scripts/ade-cli.mjs up` | 在当前目录零配置启动本地 Web 工作台并自动打开浏览器（支持 `--e2ee`、`--no-open`） |
| `npm run dev` | 编译并启动 Electron 桌面工作台 |
| `npm run host` | 编译并以系统托盘后台模式运行 |
| `npm run serve -- --cwd --e2ee` | 启动无头 Web / iOS PWA 服务并开启 E2EE 扫码配对 |
| `node scripts/ade-cli.mjs doctor` | 诊断本机 Node、SQLite、系统密钥环、Git/CLI 与 ACP 适配器就绪度 |
| `node scripts/ade-cli.mjs run --help` | [配对、在独立分支启动任务、审批、续作和查看改动](docs/task-lifecycle.md) |
| `node scripts/ade-cli.mjs verify-install --json` | 在独立数据目录使用回环端口核对运行文件、配对、任务恢复与去重 |
| `npm run verify:build` | 对比当前源码、客户端、主机和运行文件的构建指纹 |
| `npm run smoke:tasks` | 构建后用临时主机、Git 仓库和本地 ACP 测试程序验证任务流程 |
| `node scripts/ade-cli.mjs relay status` | 查看或配置自建 Cloudflare Worker 跨网加密中继 |
| `npm run android` | 本地构建 Android 客户端 APK |
| `node scripts/ade-cli.mjs playbooks export <ID> --out my.ade-playbook.json` | 导出或通过 `import` 导入可分享的声明式 DAG 协作蓝图 |
| `node scripts/ade-cli.mjs plugins install <ID或目录>` | 从内置精选目录或本地文件夹安装零脚本声明式插件包 |
| `npm run check` | 运行脚本语法检查、前端 `checkJs` 类型检查与千项自动化回归测试 |
| `npm run release:export-public -- --out ../ade-public` | 无损导出干净首提交的公开版仓库目录（自动剔除个人配置并通过密钥与 `npm pack` 审计） |

---

## 文档与合规索引

- **详细操作与边界说明**：[完整中文使用手册](docs/user-guide.zh-CN.md)（含高级编排、审核与返工细则、检查点回退、权限说明、私有 EMQX 部署与故障排查）
- **模型与协议支持范围**：[Agent 兼容性与就绪度矩阵](docs/agent-compatibility-matrix.md)
- **任务管理**：[分支、临时配置、故障续作、首轮回退及命令行示例](docs/task-lifecycle.md)
- **中继与移动端构建**：[Cloudflare E2EE 中继说明](cloudflare-relay/README.md) · [Android 构建说明](android/README.md)
- **开源协作与合规**：[贡献指南](CONTRIBUTING.md) · [安全漏洞报告](SECURITY.md) · [开源许可（Apache-2.0）](LICENSE) · [版权声明](NOTICE) · [商标规范](TRADEMARK.md) · [更新日志](CHANGELOG.md)

默认数据保存在系统用户数据目录下的 `store`（可通过环境变量 `MATE_ADE_HOME` 覆盖）。ADE 不内置操作系统级虚拟化沙箱，依赖各 Agent CLI 自身的权限机制与本机用户边界，请仅对受信任项目授予终端或完全访问权限。全仓基于 [Apache-2.0 许可证](LICENSE) 开源（版权归属见 [NOTICE](NOTICE)，品牌与商标规范见 [TRADEMARK.md](TRADEMARK.md)）。
