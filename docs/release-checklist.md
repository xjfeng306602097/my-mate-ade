# 正式分发核对清单

## 先确认交付范围

| 平台 | 包和运行条件 | 公开前要核对的内容 |
| --- | --- | --- |
| Windows x64 | Setup 安装程序及完整便携 ZIP | 可信 Authenticode、时间戳、安装前自检、升级和回退 |
| Android 8.0 以上 | `com.mymate.ade` 的 release APK，需要较新的 WebView | 发布证书、覆盖升级、配对能否继续使用、[真机验收](../android/README.md#恢复和通知验收) |
| Linux x64 | 解压 tar.gz 后使用 `./ade` 或桌面程序 | 运行库、工作树、用户权限与运行文件指纹 |
| macOS Apple Silicon | 应用 ZIP，需在 macOS 构建 | 单独记录 Developer ID、Gatekeeper 和公证结果 |

`npm run release:build` 默认生成本地验收包。打包时去掉个人中继只解决配置隔离问题。未签名的 Windows 程序和使用调试证书的 APK 限内部测试。不要把 `-debug.apk` 改名当成正式包。Windows 和 Android 的校验程序不能证明 macOS 已签名或公证。

## 准备独立的发布目录

从隔离的干净检出运行 `npm ci`、`npm run check`、`npm run verify:build`、`node scripts/ade-cli.mjs verify-install --json` 和 `npm run smoke:tasks`。需要从私人仓库导出时，先在这个副本运行 `node scripts/export-public-release.mjs --out <新目录> --repo <组织名/仓库名>`。检查导出的首提交、许可证、依赖与密钥扫描结果。仓库名要与实际发布目标一致。导出会改变包元数据，所有正式产物应在批准的公开源码同一提交重新构建。

请使用支持完整历史的检出。保留 `package.json` 的真实版本，标签形式为 `v主版本.次版本.修订号`。不要把现役桌面的 `dist`、用户目录、`.previous` 备份或个人中继文件复制到构建机。

## 发布者与凭据

| 用途 | 注入方式 |
| --- | --- |
| Windows 签名 | CI Secrets 配置 `WINDOWS_CERT_PFX_B64`、`WINDOWS_CERT_PASSWORD`。本地可用 `WINDOWS_CERT_PFX_PATH` 指向受保护的签名文件。签名机需有 Windows SDK 的 SignTool |
| Android 签名 | CI Secrets 配置 `ANDROID_RELEASE_KEYSTORE_B64`、`ANDROID_RELEASE_KEYSTORE_PASS`、`ANDROID_RELEASE_KEY_ALIAS`、`ANDROID_RELEASE_KEY_PASS`。本地用 `ANDROID_RELEASE_KEYSTORE` 指定密钥库文件 |
| macOS 签名与公证 | CI Secrets 配置 `APPLE_CERT_P12_B64`、`APPLE_CERT_PASSWORD`、`APPLE_SIGN_IDENTITY`、`APPLE_TEAM_ID`、`APPLE_ID` 和 `APPLE_APP_PASSWORD`。签名证书使用 Developer ID Application |
| 独立核验证书 | 从已确认身份的证书记录取得 SHA-256，在仓库 Variables 单独配置 `WINDOWS_CERT_SHA256` 和 `ANDROID_RELEASE_CERT_SHA256`。证书轮换前先复核新证书与已有安装的升级路径 |

签名凭据只交给受信任的签名步骤，不写入命令行示例、项目文件或测试报告。使用受保护的标签和构建环境。任何上传或发布都需先获得项目维护者授权。

## 分发前验收

Windows 打包前先在同一工作区运行 `npm run check`。打包脚本会重新编译 Job Object 启动器并与测试用的文件逐字节比对。只有编译时间和 .NET 模块 ID 允许不同。其余内容一致时沿用已测试的文件，首次构建或内容变化时使用新文件。两条路径都会执行启动器自检，正式包还需完成签名。可在解压后的成品上用 `ade.exe verify-install --json` 核对来源，再实际启动一次 ACP 会话，确认等待时间和取消操作符合预期。

1. 在 Windows、Linux 和 macOS 取同一提交。Android 使用 JDK 17、SDK 35 和 Build Tools 35.0.0，执行 `node scripts/build-android.mjs --release`。把版本化 APK 与校验文件交给各桌面构建任务，设置 `MY_MATE_ADE_BUNDLE_APK=release`。
2. Windows 运行 `./scripts/package-windows.ps1 -Public -RequireSign`。使用 `npm run release:signatures` 核对安装程序、卸载程序、三个运行组件、便携包和内嵌 APK。验证机需要 Windows PowerShell 5.1 及 Android Build Tools 35.0.0。Linux 使用 `node scripts/package-unix.mjs --public`。macOS 加 `--require-sign --require-notarization`，再在同一台 Mac 执行 `node scripts/verify-macos-release.mjs`，检查最终归档的签名和公证。通过受信任的构建任务输出交接证明摘要 `ADE_MAC_PROOF_SHA256`，不要用下载目录中的文件自行补填。
3. 在测试机将 `ADE_PREVIOUS_WINDOWS_ZIP` 指向可信的旧版 ZIP，旁边保留其 `.sha256`。执行 `npm run verify:install-switch`。脚本使用临时目录、不注册系统安装信息。未提供旧包时仅测试同版本重装和往返切换。另在独立数据副本上验证历史任务的恢复路径。
4. 在同一提交的干净 Windows 验证目录中运行 `npm ci`、`npm run build` 和 `npm run sdk:pack`，保留 `dist` 下的 SDK 压缩包及其校验文件。将各平台的版本化产物、校验文件和 `macos-publisher.json` 放入该目录的 `dist`。在运行预检的进程中注入已核准的 `WINDOWS_CERT_SHA256`、`ANDROID_RELEASE_CERT_SHA256`，以及由签名构建任务传来的 `ADE_MAC_PROOF_SHA256`。

先确认源码未被修改，再按下列顺序记录构建提交、写入三个包管理器清单并运行预检。校验过程会重读归档、比对 SDK 与主机构建并检查签名。只提供 `.sha256`、缺少平台、签名错误或发现调试包都应阻止发布。

```powershell
node -e "import('./scripts/build-release.mjs').then(m => m.writeReleaseManifest(undefined,{requirePublishers:true}))"
node scripts/generate-manifests.mjs --sha-dir dist --strict --require-android
npm run release:public-check
```

每一步退出码必须为 0。标签工作流先在同一次运行中交接临时产物，通过正式预检后才能创建草稿。流程不会自动把草稿公开。签名与安装测试都通过后，还应在独立测试机按下列顺序核对。

- 用下载的实际文件与 `SHA256SUMS.txt`、`release-manifest.json` 比对大小和 SHA-256，另核对可信发布者。确认用户无需私有网络、个人账号或构建机目录也能安装并配对。
- 验证从上一版升级，任务记录可续作。按[操作手册](operations.zh-CN.md#安全切换与回退)验证回退和再次升级。Android 系统通常禁止直接降级，应验证同签名且版本编号递增的恢复包。
- 获准公开后，再用未登录客户端核对下载链接、说明、校验值、安装路径和升级行为。分别记录草稿创建、公开可下载和真实安装的证据。缺少任一项时保留对应的未验证状态。
