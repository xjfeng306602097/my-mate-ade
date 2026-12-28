# 从新建任务到核对交付

[独立账号、开发环境与跨主机操作](operations.zh-CN.md) · [无头容器部署](headless-container.md)

## 在项目中开始

单 Agent 新任务默认使用选中的项目。想试一个方案又想保留当前目录里的工作时，打开输入区下方的「独立分支与任务选项」。

- **独立分支**。选择已提交的 Git 仓库根目录，填写新分支名，确认起点后发送。主机会从当前 HEAD 创建独立工作树、登记项目并在新目录执行。原目录未提交的内容不会带入。此入口需要桌面端或显式开放 `shell` 权限的无头主机。普通手机项目授权不会自动扩展到新目录。
- **独立账号**。新分支任务需额外勾选本次授权。要给团队成员分配不同账号，在确认计划后逐节点选择，详见[操作手册](operations.zh-CN.md)。
- **临时配置**。适合一次性试用 Agent。每轮为本地子进程另建个人目录、缓存和临时目录，清理继承的个人环境变量，禁用主机分配的 MCP 服务器。下一轮通过近期上下文接续。临时配置与完全访问、协作模式互斥，部分工具可能需要重新登录。HTTP 兼容适配器仍通过主机配置的服务和密钥发送请求。

临时配置只隔离进程环境。Agent 仍能在操作系统授权范围内读写文件，也可能使用系统级配置或凭据。需要隔离项目修改时应同时选独立分支。不要让不受信任的工具直接运行在个人电脑上。

如果主机已经建好工作树，但第一条消息发送失败，ADE 会保留新目录。先查询回执，核对目录后再继续。原项目或分支状态已经变化时，重新打开选项确认起点。

手机上，输入建议放在工具栏下方。键盘占据可视区域时，短屏收起装饰并让长文本在框内滚动。中文组合输入时，回车用于确认选词。切换主机或项目后要重新核对任务选项。

## 断线或调用失败时

1. 查看消息下的恢复卡。卡片显示失败类型、下一步建议、部分回复、工具调用及原生会话是否保留。先核对磁盘改动和外部操作结果。
2. 使用「核对并继续」续作。原生会话还在时优先沿用。服务端已找不到该线程时，可以勾选新建原生会话，把近期对话交接过去。ADE 任务编号不变。交接可能截断较早内容，不会重新上传附件、继承完全访问或自动重放暂停的排队消息。
3. 协作任务在审核点等待人工决定。断线后客户端会查询已提交操作的回执。没有确认结果时先看主机上的当前节点、版本和任务历史。已失效的版本不能批准新的节点。

主机只在确认子进程未启动，或新建纯文本原生对话尚未收到任何进度便断线时，尝试一次有限重试。完全访问和 DAG 节点不走这条重试路径。已经产生工具活动、输出或存在不确定写入的任务保留现场等人核对。

设置中可以查看 Agent 运行数、等待数和当前上限。环境变量 `MY_MATE_ADE_MAX_TURNS` 调整主机并行执行上限，默认 8，最大 32。这个上限与同时处于活动状态的会话数限制各自生效。遇到资源耗尽时，主机会暂时降低并发 30 秒。可用内存不足时还会限制同时启动的数量，已有进程继续运行。等待执行名额的时间不计入普通对话的无进度超时。

## 核对和撤销改动

- 打开工作台的变更页，选「自首轮开始」，核对从第一次执行前到现在的文件清单。这里包含其他任务或手工编辑的改动，最多展示 1,000 项。点开行差异时仍使用 Git 的比较基准。
- 在第一条用户消息上选「回到首轮执行前」，或在工作台查看首轮回退预览。核对范围后选择只回退会话，或在权限和快照均允许时同时恢复文件。预览后文件发生变化会使旧确认失效。旧会话没有首轮基线时无法补推原文件。
- 同题竞速在同一批次内按完整补丁分组。相同方案各自保留测试、用量和成本记录。只有一种可比较的补丁时可以跳过重复盲评。选定文件并采纳后，可在电脑上确认执行项目测试，检查组合结果。改选或撤销会清除旧的采纳后测试结论。

## 用 CLI 接续同一任务

以下示例中的 `ade` 可替换为构建后的 `node scripts/ade-cli.mjs`。不要让两个主机进程共用正在运行的桌面数据目录。若已有可用的 `ade serve` 主机，直接使用它显示的地址和一次性配对码。

以下命令在独立目录启动仅监听本机的示例服务。`--access shell` 会授予已配对客户端终端及主机管理能力，只在可信环境中启用。仅浏览时使用 `--access read` 并把任务设为 `--mode read-only` 或 `--mode plan`。

```powershell
ade serve --host 127.0.0.1 --port 7635 --store "$HOME/.ade-demo-host" --workspace C:\work\demo --access shell
```

另开一个 PowerShell 窗口，把配对码通过标准输入交给 CLI。配对凭据按主机地址保存在客户端 `--store` 下。Windows 使用当前用户的 DPAPI，其他系统使用仅当前用户可读写的文件。只允许本机回环 HTTP 或可信 HTTPS 地址。

```powershell
$env:MATE_ADE_URL = "http://127.0.0.1:7635"
Read-Host "输入主机显示的 8 位配对码" | ade pair
ade status --url $env:MATE_ADE_URL
ade projects
ade agents
$request = [guid]::NewGuid().ToString()
$job = ade run "修复边界条件并执行测试" --project demo --branch fix/bounds --agent codex --request-id $request --json | ConvertFrom-Json
$id = $job.session.session_id
ade wait $id --timeout 300
ade show $id
ade diff $id --since-start
ade diff $id
ade send $id "总结验证结果" --wait
ade ls --all
```

分支任务属于新登记的项目。要列出所有项目中的任务，运行 `ade ls --all`。项目重名时用 `ade projects` 输出的编号。`run` 和 `send` 支持 `--agent`、`--model`、`--mode`、`--effort`，消息位置传 `-` 可从标准输入读取。长任务建议通过 UTF-8 标准输入传入，正文与引用合计最多 24,000 个 UTF-16 代码单元。加 `--temporary` 新建使用临时配置的任务。独立账号用 `--account <账号编号>`。配合 `--branch` 时还要明确给出 `--authorize-account`。

| 需要处理的情况 | 命令 |
| --- | --- |
| 创建请求未收到回复 | `ade receipt $request` |
| 续发或审批未收到回复 | `ade receipt <本次请求编号> $id` |
| 普通任务中断或协作任务暂停 | `ade resume $id --wait` |
| 普通任务绑定的原生会话失效 | `ade resume $id --fresh --wait` |
| 查看暂存或某个文件的差异 | `ade diff $id --staged` 或 `ade diff $id src/main.ts` |
| 核对当前 DAG 审核节点 | `ade show $id --json`，检查 `session.team.reviewId` 及 `session.revision` |
| 批准核对过的步骤 | `ade approve $id <节点编号> --revision <会话版本>`，不代答工具权限或桌面测试确认 |
| 解除客户端配对 | `ade unpair` |

写请求可指定唯一的 `--request-id`。同一编号只用于同一操作。`wait` 或 `--wait` 的默认等待时间为 300 秒。返回码 0 表示等到了正常停止点，1 表示参数、主机请求或权限错误，2 表示任务失败、中断或取消，3 表示需要处理审批、暂停或返工，124 表示客户端等待超时。超时不会取消主机任务。未加 `--wait` 时，提交成功只表示主机已接收。竞速验收失败时 `wait` 返回 2，待选择、待复测、结果过期或待确认交付时返回 3。两套测试通过且已确认交付后才返回 0。

## 核对实际版本和回归

设置中比对客户端与主机的构建指纹、主机构建时间和能力。`ade status` 查本地存储与本地构建，`ade status --url <地址>` 查询已配对的运行主机。`current` 表示当前文件和构建记录一致，`rebuild` 表示源码已变化，`restart` 表示磁盘版本与进程加载的版本不一致，`incomplete` 表示文件或记录不完整，`unknown` 表示缺少可核对的记录。构建指纹用于区分同版本的不同产物，不代替发布签名。

建议在独立源码副本中执行回归，避免覆盖正在使用的 `dist`。如果多个测试进程同时启动导致内存不足，在 PowerShell 中用 `$env:ADE_TEST_WORKERS = "1"` 限制测试文件并发，仍会运行完整测试集。

```sh
npm run check
npm run verify:build
node scripts/ade-cli.mjs verify-install --json
npm run smoke:tasks
node --experimental-sqlite scripts/smoke-080.mjs
npm run verify:agents
```

`smoke:tasks` 使用真实主机、Git、独立 CLI 进程及确定性 ACP 测试程序。传 `-- --app <resources/app目录>` 可测解压后的桌面包，加 `--runtime <桌面可执行文件>` 可让主机和客户端使用随包提供的 Node 运行时。

Windows x64 可另跑 `npm run smoke:opencode -- --download` 或 `npm run smoke:opencode -- --archive <本地ZIP>`，两者都读取官方目录并校验归档。此项使用真实 OpenCode 进程和本地模型应答，不消耗云模型额度。已有本地发行产物和旧版本时可运行 `npm run verify:upgrade` 核对全新安装、迁移及回退。
