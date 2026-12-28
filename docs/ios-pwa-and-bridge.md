# iPhone 连接主机

1.0.0 提供 [SwiftUI 原生客户端源码](../ios/MyMateADE.xcodeproj/)。需要在手机上直接使用网页或接收 Web Push 时，请使用 Safari 并添加到主屏幕，详见[操作手册](operations.zh-CN.md#手机通知与接管)。

## 在 Xcode 验证原生客户端

使用支持 iOS 17 的 Xcode 及 Node.js 22.12 或更新版本。在 macOS 的独立检出目录运行以下命令。协议测试会启动临时主机。最后一步仅编译模拟器应用。

```sh
npm ci
npm run build
npm run ios:contract
xcodebuild -project ios/MyMateADE.xcodeproj -scheme MyMateADE \
  -configuration Debug -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```

真机测试需在 Xcode 选择开发团队和可用的应用标识，完成签名后运行。当前没有提供 App Store 或 TestFlight 下载。

1. 在电脑端生成新的手机连接二维码。客户端允许相机和本地网络访问后扫码，也可以粘贴完整的 `mymate://pair#…` 链接。核对电脑信息后再配对。链接含一次性凭据，不要发到聊天记录或工单。
2. 原生客户端支持局域网 WebSocket 和 WSS 中继。仅有 EMQX 地址或只有八位配对码时，请改用支持该方式的客户端。原生客户端使用前台连接，未接入 APNs。
3. 选择已授权项目发起任务，检查会话内容和 DAG 节点。对待审核节点核对版本与内容，再确认批准或退回。发送后若连接中断，请先重连查回执，避免重复提交。
4. 锁屏再解锁，回到前台核实会话状态。配对凭据保存在本机解锁后才能读取的系统钥匙串中。移除本机记录后，如需撤销该设备的权限，还应在电脑端撤权。撤权后用原客户端重连，确认无法继续访问。

## 网页与可选桥接方案

下表保留网页和 WebView 的方案比较。Capacitor 脚手架单独使用，以上 SwiftUI 工程不需要安装 Capacitor。

## 1. 方案对比

| 方案 | 当前状态 | 后台推送 / 唤醒 | 扫码与凭据存储 | 维护成本 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **纯 iOS Safari PWA** | **已可用（v0.8.16）** | 仅支持添加到主屏幕后的 Web Push（需 VAPID 推送服务）；锁屏 WS 会被挂起 | 粘贴 `mymate://pair#...` 或 8 位码；`web/browser-vault.js`（Web Crypto + IndexedDB） | 极低（零苹果账号） | **个人日常默认方案** |
| **Capacitor + WKWebView 轻量壳** | 仅提供配置脚手架（`ios/` + `scripts/prepare-ios-web.mjs`） | 需另行开发 APNs 对接及服务端推送 | 需接入 Keychain 插件、相机和 URL Scheme | 低（与网页共用前端） | 可选开发方案 |
| **纯 Swift WKWebView** | 未构建 | 原生 APNs + `BGAppRefreshTask` | 原生 Keychain + `AVFoundation`（与 `android/` 零框架风格一致） | 中（需手写 Swift 桥接与 Xcode 工程） | 后续追求极小包体/零第三方插件时可选 |
| **Expo / React Native** | 不推荐 | 原生 APNs | 原生 | 高（需重写 `web/` 或退化为更重的 WebView） | 放弃 |

## 2. 必须遵守的平台与安全边界

1. **Safari 网页入口**。在独立测试机上用 `ade serve --host <电脑的局域网地址> --access read --workspace .` 启动。打开终端输出的「局域网」地址，例如 `http://192.168.1.12:6385`，输入终端给出的八位一次性配对码。明文 HTTP 仅适用于受信任的测试网络，无法使用浏览器安全存储或 Web Push。跨网访问请使用可信 HTTPS 站点。
2. **加密配对**。从 HTTPS 页面使用配对链接时，浏览器需要 Web Crypto。原生客户端则通过 `WebSocket.swift` 连接链接中列出的端点，在握手时发送 `Origin: http://127.0.0.1`。主机按 `src/phone/relay.ts` 和部署时配置的来源检查请求。不要把 WebSocket 端点当成 Safari 工作台地址，也不要放宽来源校验。
3. **推送**。当前 Web Push 使用空载荷。iPhone 要从主屏幕启动 HTTPS 网页并授权通知。原生 APNs 仍待开发，未来的推送也不应包含提示词、源代码或文件名。
4. **导航隔离**：`ios/capacitor.config.json` 将 `server.allowNavigation` 锁定为空数组 `[]`，外部链接必须通过原生 `openWeb` / `SFSafariViewController` 确认后打开。

## 3. 可选 WebView 方案的 `window.AdePhone` 桥接契约

`web/remote.js` 与 `web/client.js` 均已兼容原生桥接返回 `Promise`（`opening()` 与 `save()` 均支持异步）。与 Android 端（`android/src/main/java/com/mymate/ade/PageBridge.java`）保持一致的接口分层如下：

### 核心方法
- `opening(): string | Promise<string>` — 返回 `JSON.stringify({ invite })` 或 `JSON.stringify({ host })`（优先从 iOS Keychain 读取）。
- `save(hostJson: string): boolean | Promise<boolean>` — 持久化验证后的主机凭据到 iOS Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`）。
- `forget(hostId: string): void | Promise<void>` — 删除指定主机凭据。
- `home(): void` — 返回主机列表 / 扫码页。

### 可选增强（缺失时前端自动降级）
- `linkState?(connected: boolean): void` — 通知原生层当前 E2EE 链路状态。
- `readPreferences(defaultsJson)` / `writePreferences(nextJson)` — 缺失时降级为 `localStorage`。
- `openWeb(url)` — 缺失时前端调用 `window.open(..., "noopener,noreferrer")`。
- `appVersion()` — 在「设置 → 关于」展示客户端版本。
- `haptic()` — 触觉反馈。
- `enableReviewAlerts(enabled)` / `pendingReviewEvents(...)` — APNs / 本地通知状态同步。
- `previewHtml(source)` / `downloadStart|Chunk|Finish|Cancel|Open(...)` — 原生全屏 HTML 预览与文件下载。

> 若未注入 `window.AdePhone`，前端会自动退回 `web/browser-vault.js`（Web Crypto + IndexedDB），无需改动任何业务代码。

## 4. 在 macOS + Xcode 上初始化脚手架

仓库根目录 `package.json` 刻意不引入 `@capacitor/*` 依赖（保持 `npm pack` 精简）。在 macOS 上按以下步骤初始化（`ios/www/` 与 `ios/node_modules/` 已加入 `.gitignore`）：

```bash
# 1. 在仓库根目录同步 web/ 资源并校验配置（自动放宽 CSP connect-src 至 ws:/wss:）
node scripts/prepare-ios-web.mjs

# 2. 在 ios/ 目录安装 Capacitor（仅本地开发机执行）
cd ios
npm init -y
npm install @capacitor/core @capacitor/cli @capacitor/ios

# 3. 生成 Xcode 工程并合并 URL Scheme / 相机 / APNs 权限片段
npx cap add ios
# 将 ios/Info.plist.snippet.xml 合并至 ios/App/App/Info.plist
npx cap open ios
```

校验脚手架完整性（Windows / Linux / macOS 均可运行）：

```bash
node scripts/prepare-ios-web.mjs --check
```
