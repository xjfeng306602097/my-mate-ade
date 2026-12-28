# 自建多租户 WSS 中继（适合中国大陆 / 香港低延迟服务器）

My Mate ADE 支持在自有 Linux/Windows 服务器（如国内已备案域名服务器或香港 BGP 轻量服务器）运行 **多租户 WSS 中继**，协议与 [Cloudflare Worker 中继](../cloudflare-relay/README.md) 100% 兼容：

- 路由格式：`/ade/<hostId>/host`、`/ade/<hostId>/connect`、`/ade/<hostId>/channel/<id>`（其中 `hostId = sha256(token)`）。
- **多主机隔离、无静态密码**：每台电脑由操作系统密钥服务独立派生 43 位随机令牌，中继只核对 `sha256(Bearer token) === hostId`，不保存会话内容，也看不到端到端加密（E2EE）明文。
- **全端兼容**：Android、iOS 原生客户端、Safari PWA 和桌面端均可直接连接，并支持与 Cloudflare 备用线路同时竞速（最多 1 条主线 + 4 条备用线）。

## 1. 在服务器启动多租户中继

需要 Node.js >= 22.12，先在服务器拉取仓库并构建：

```bash
npm ci
npm run build
```

### 模式 A：面向公开用户（公测/社区中继）

```bash
ADE_PUBLIC_REGISTRATION=true \
MY_MATE_ADE_RELAY_PORT=6387 \
MY_MATE_ADE_RELAY_HOST=127.0.0.1 \
MY_MATE_ADE_RELAY_TRUST_PROXY=true \
MY_MATE_ADE_RELAY_RATE_LIMIT=60 \
MY_MATE_ADE_RELAY_MAX_HOSTS=256 \
npm run relay:hosted
```

### 模式 B：仅允许白名单电脑（私有团队/个人独享）

```bash
ADE_PUBLIC_REGISTRATION=false \
ADE_ALLOWED_HOSTS=<64位十六进制hostId1>,<64位十六进制hostId2> \
MY_MATE_ADE_RELAY_PORT=6387 \
MY_MATE_ADE_RELAY_HOST=127.0.0.1 \
npm run relay:hosted
```

常用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MY_MATE_ADE_RELAY_PORT` | `6387` | 本地监听端口 |
| `MY_MATE_ADE_RELAY_HOST` | `127.0.0.1` | 绑定地址（反向代理同机部署保持 `127.0.0.1`） |
| `ADE_PUBLIC_REGISTRATION` | `false` | `true` 允许任意电脑动态注册；否则仅放行 `ADE_ALLOWED_HOSTS` |
| `ADE_ALLOWED_HOSTS` | 空 | 逗号分隔的 64 位小写 hex `hostId` 白名单 |
| `ADE_ALLOWED_ORIGINS` | 空 | 额外允许的浏览器 Origin（逗号分隔） |
| `MY_MATE_ADE_RELAY_TRUST_PROXY` | `false` | 位于 Nginx/Caddy 后时设为 `true`，按真实来源 IP 限流 |
| `MY_MATE_ADE_RELAY_RATE_LIMIT` | `60` | 公开模式下单 IP 每分钟最大升级次数 |
| `MY_MATE_ADE_RELAY_MAX_HOSTS` | `256` | 同时在线最大桌面主机数 |

健康检查接口：`GET http://127.0.0.1:6387/healthz` 返回 `200 {"ok":true,"mode":"multi-tenant",...}`（不暴露任何主机标识或在线数）。

## 2. 配置 HTTPS / WSS 反向代理

### Caddy（自动申请证书，最简）

```caddyfile
relay.example.com {
    reverse_proxy /ade/* 127.0.0.1:6387
    reverse_proxy /healthz 127.0.0.1:6387
}
```

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name relay.example.com;

    ssl_certificate     /etc/letsencrypt/live/relay.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/relay.example.com/privkey.pem;

    location = /healthz {
        proxy_pass http://127.0.0.1:6387;
    }

    location ^~ /ade/ {
        proxy_pass http://127.0.0.1:6387;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
        client_max_body_size 34m;
    }
}
```

## 3. systemd 常驻服务示例

```ini
[Unit]
Description=My Mate ADE Multi-Tenant WSS Relay
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/my-mate-ade
Environment=ADE_PUBLIC_REGISTRATION=true
Environment=MY_MATE_ADE_RELAY_PORT=6387
Environment=MY_MATE_ADE_RELAY_TRUST_PROXY=true
ExecStart=/usr/bin/node scripts/serve-relay.mjs --hosted
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

## 4. 在桌面端绑定国内主线 + 多条备用线路

支持 1 条主线 + 最多 4 条备用线（例如国内自建 WSS 作为主线，两条 Cloudflare Workers 作为灾备）：

```bash
node scripts/ade-cli.mjs relay set \
  https://cn-relay.example.com \
  https://my-mate-ade-relay.example.workers.dev \
  https://my-mate-ade-relay-backup.example.workers.dev

node scripts/ade-cli.mjs relay status
```

也可通过环境变量临时覆盖：

```bash
MY_MATE_ADE_HOSTED_ORIGIN=https://cn-relay.example.com
MY_MATE_ADE_HOSTED_BACKUPS=https://cf-1.workers.dev,https://cf-2.workers.dev
```

重启桌面端（或运行 `ade serve --e2ee`）后，在「手机连接」即可看到 `WSS-1` / `CF-2` / `CF-3` 多线路实时状态，手机端会自动竞速选择最快可达线路。
