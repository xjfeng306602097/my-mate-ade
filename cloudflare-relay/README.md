# My Mate ADE 的 Cloudflare 中继

本目录供中继运营者和自建用户使用。开源版默认内置免费公测 Cloudflare 中继作为兜底（主备双线、不保证 SLA）；高频使用或需要独立额度时，建议按本说明自建 Worker，或在自有国内/香港 VPS 上部署兼容同协议的 [多租户 WSS 中继](../docs/self-hosted-relay.md)（`npm run relay:hosted`），并用 `ade relay set <主线> [备用1] [备用2 ...]` 绑定最多 5 条线路。使用者也可以选择局域网、USB 或自建私有 EMQX 中继。手机无需 Cloudflare 凭据。

## 工作方式

- 每个桌面用户目录自动生成独立随机种子，存放在操作系统加密保护的 `relay-identity.bin`。桌面按服务地址派生注册令牌，只通过 WSS 发给对应的服务。二维码只包含公开的路由标识、一次性配对信息和可用地址。
- Worker 用 SHA-256 核对桌面令牌与路由标识，按标识将请求交给独立的 SQLite Durable Object。桌面控制通道与每部手机的数据通道分离，每台电脑最多同时接收 24 部手机。控制通道重连不主动关闭已经建立的数据通道。
- 中继能看见网络来源、桌面标识、临时公钥、握手中的设备或邀请标识、通信时间和消息大小。配对密钥由用户扫码传递。桌面与手机完成端到端加密和授权，任务与代码在电脑上执行。Worker 不输出请求日志，不把令牌、消息正文或用户项目写到数据库。
- 等待桌面连接的手机最多保留一条公开握手帧，超时为 8 秒。采用 [WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) 保持连接。早期拒绝普通 HTTP、无效握手及不匹配的桌面令牌。
- 公开模式下，每个来源地址在一个边缘位置每分钟最多尝试升级 60 次。限流不限制已连接设备产生的消息量，也无法保证全局费用上限。免费额度按账号共享。请在 Workers & Pages 中关注请求、Durable Objects 运行时间和错误率。参见 [免费额度](https://developers.cloudflare.com/durable-objects/platform/pricing/) 与 [限流规则](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)。

## 主备线路

| 线路 | Wrangler 配置 | Worker 名称 | 限流命名空间 |
| --- | --- | --- | --- |
| 主线 | `wrangler.jsonc` | `my-mate-ade-relay` | `516386971` |
| 备用 | `wrangler.backup.jsonc` | `my-mate-ade-relay-backup` | `516386972` |

两份配置都运行 `worker.mjs`，各自创建本 Worker 的 SQLite Durable Object 类 `AdeRelay`，不绑定另一条线路的脚本。两端的控制连接、手机通道、待配对请求和来源限流相互独立。桌面端分别连接两个地址，手机可在任一路径可达时配对。两条线路位于同一个 Cloudflare 账号时仍共用免费额度，无法规避账号额度耗尽或整个平台的故障。

## 本地验证

在 Windows 或其他受支持的环境使用 Node.js 22.19 或更新版本。从仓库根目录开始运行以下命令。

```sh
npm ci
npm run build
cd cloudflare-relay
npm ci
npm test
```

本地测试仅监听 `127.0.0.1`，无需 Cloudflare 登录。Miniflare 同时加载两份配置，测试使用相同的临时桌面标识确认两边的通道不能串用、主线触发限流后备用仍可用。随后用真实的 ADE 协议和内存数据，在两条线路上分别验证配对、加密 RPC 和撤销。测试不连接用户的 Agent，也不上传项目。若还需要 Wrangler 的两份配置打包检查，可执行 `npm run check`，其中两条命令均带 `--dry-run`。

## 运营者发布与停用

1. 在确认所选账号和 Worker 名称后，使用 `npx wrangler login` 授权，并用 `npx wrangler whoami` 核对。只需要在发布环境授权。不要分发 Wrangler 配置目录、令牌或用户数据。
2. 仓库配置默认关闭公开注册。隔离验收可以使用 `npx wrangler deploy --var "ADE_ALLOWED_HOSTS:<id1>,<id2>"`，其中每个 ID 是独立的 32 字节随机密钥经过 base64url 编码后，再对编码文本做 SHA-256 的小写十六进制结果。将两枚临时密钥以逗号分隔，通过标准输入传给 `node verify-preview.mjs https://<worker>.<subdomain>.workers.dev`。不要在命令参数里写入密钥。
3. 确认要允许公开注册时，运行 `npx wrangler deploy --config wrangler.jsonc --var "ADE_PUBLIC_REGISTRATION:true"`。授权用户可在自己的电脑上用 `ade relay set <主线HTTPS地址> [备用HTTPS地址]` 保存地址，命令会覆盖该用户数据目录中的旧设置。配有环境变量或程序内本地配置时，这些设置优先。用 `ade relay status` 核对来源。请勿把私人地址和账号凭据写入公共源码。
4. 使用 `node verify-preview.mjs https://<worker>.<subdomain>.workers.dev --public` 测试全新的桌面身份。若网络要求代理，使用环境变量 `ADE_PREVIEW_PROXY` 指定可信的 HTTP 或 HTTPS 代理地址，保留证书校验。正式桌面端按系统设置解析代理。
5. 要暂停新接入，运行 `npx wrangler deploy --var "ADE_PUBLIC_REGISTRATION:false" --var "ADE_ALLOWED_HOSTS:"`。已建立的连接可能持续到断开。要立即收回某台手机权限，应在对应桌面端撤销它。新版本发布会导致部分连接重建，勿在真实任务执行时使用反复部署作为日常测试方法。

### 独立发布备用线路

备用线路默认关闭公开注册。先核对免费计划、Worker 名称和本次发布范围。隔离验收时将第 2 步的部署命令加上 `--config wrangler.backup.jsonc`，另生成一组临时身份。只在确认开放备用线路后执行以下命令，并针对命令输出的备用域名运行第 4 步的验证。

```sh
npx wrangler deploy --config wrangler.backup.jsonc --var "ADE_PUBLIC_REGISTRATION:true"
```

如需单独停用备用线路的新接入，执行以下命令。保留主线配置和客户端已配对身份。

```sh
npx wrangler deploy --config wrangler.backup.jsonc --var "ADE_PUBLIC_REGISTRATION:false" --var "ADE_ALLOWED_HOSTS:"
```

### 线上切换验证

在仓库根目录执行 `npm run build`，再执行 `node cloudflare-relay/verify-failover.mjs --public`。脚本会在两条已发布的公测线路创建临时测试身份，消耗少量免费额度。它禁用直连，主动断开当前测试线路，检查原设备授权、切换前后的加密请求和最终撤销。测试不读取实际会话和项目。如当前网络需通过代理访问，可用 `ADE_PREVIEW_PROXY` 指定代理。测试耗时与网络环境有关。

公开测试面向个人和非关键用途。Cloudflare 建议正式服务迁移至 [自有域名](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)。
