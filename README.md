# dsh-superagent-wechat

把微信 ClawBot 接成 `dsh-superagent` 渠道的 DSH 插件：扫码登录后，本机通过微信 ClawBot 长轮询接收主人发来的 `#SA` 任务，把派生工单的确认、问题与结果发回微信，并支持入站/出站图片、文件与连续发送窗口队列。它与 `dsh-email-mailbox` 是并列的独立插件，发布为 npm 包 `@yakuzaryo/dsh-superagent-wechat`，代码与文档都在本公开仓库维护。

- 纯 JavaScript ESM，无构建步骤；从 npm、git 或本地 checkout 安装后直接加载。
- 运行时依赖只有 `qrcode`（二维码渲染）与 `zod`（配置/Policy 校验）。
- 本插件在 `orchestrator` 服务可用时注册 `wechat` SourceKind 与 Channel；在普通 DSH profile 中会等待 `orchestrator` 注入，不提供独立的模型工具。
- 账号状态与凭据只保存在本机数据目录（默认 `~/.dsh/wechat-clawbot`，权限 `0600`），不进入仓库、日志或证据。

## 安装

```bash
dsh plugin --profile superagent add @yakuzaryo/dsh-superagent-wechat@0.1.0
```

也可以安装 git 分支或本地 checkout：

```bash
dsh plugin --profile superagent add github:YakuzaMeikyu/dsh-superagent-wechat#<commit-sha>
dsh plugin --profile superagent add /path/to/dsh-superagent-wechat
```

本包自带 `dsh.bundle` patch（`cordis.patch.yml`），`dsh plugin add` 后 profile 的 `dsh.profile.bundles` 会包含 `@yakuzaryo/dsh-superagent-wechat`，插件行 `dsh-superagent-wechat` 自动插入。npm 包页面：https://www.npmjs.com/package/@yakuzaryo/dsh-superagent-wechat 。

安装后在 Superagent 设置面板的 Sources 卡片选择 `微信 ClawBot` 并启用；首次启动会生成登录二维码。详见 [docs/superagent.md](docs/superagent.md)。

## 配置字段

Source 配置（设置面板或 profile）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `pollSeconds` | `5` | 兼容保留字段（2–300）；消息通过 ClawBot 长轮询接收，不按该值轮询 |

Policy：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `allowed` | `[]` | 允许通过微信发起工作的人；当前 ClawBot 以 `wechat-owner` 代表已绑定微信的主人 |

`wechat-owner` 是固定投递者标识，不对应真实微信 ID；插件只接受 `account.json` 中 `ilinkUserId`（或首次收到消息时的 `lastUserId`）发来的消息，其他微信用户的消息会被忽略。

## 登录与数据目录

数据目录默认 `~/.dsh/wechat-clawbot`，可用 `DSH_WECHAT_CLAWBOT_DIR` 覆盖：

| 文件 | 权限 | 说明 |
| --- | --- | --- |
| `account.json` | `0600` | 扫码确认后写入的 `botToken`、`ilinkBotId`、`baseUrl`、`ilinkUserId`、`createdAt`；删除即可解绑并在重启后重新扫码 |
| `state.json` | `0600` | `getUpdatesBuf` 长轮询游标、`contextTokens`、最近 500 条 `seen` 消息 ID、`lastUserId` |
| `qr.png` / `qr-content.txt` / `qr-ascii.txt` | — | 当前登录二维码；确认登录或重新生成后删除 |
| `inbound-images/` | `0600` | 已解密保存的入站图片 `wx_<messageId>_<index>.<ext>` |
| `send-queue.json` | `0600` | 出站文本/图片/文件队列；可用 `DSH_WECHAT_QUEUE_FILE` 覆盖 |
| `send-token` | `0600` | HTTP send-server 自动生成的 Bearer token；可用 `DSH_WECHAT_SEND_TOKEN` 或 `DSH_WECHAT_SEND_TOKEN_FILE` 覆盖 |

扫码页默认监听 `http://0.0.0.0:19395/qr`（`DSH_WECHAT_QR_HOST` / `DSH_WECHAT_QR_PORT` 可改），提供二维码图片、配对数字输入框与刷新按钮。确认登录成功后二维码文件与桌面副本 `~/Desktop/wechat-clawbot-qr.png` 会被删除。扫码页没有鉴权，请只在可信网络使用或改为监听回环地址。

会话过期（ClawBot 返回 `errcode: -14`）时插件会清空 `account.json` 并重新进入扫码登录。

## 收件与自定义命令

- ClawBot 长轮询 `ilink/bot/getupdates` 拉取消息，只有 `message_type=1` 且文本或图片非空的来自已绑定主人的消息会生成 Trigger；按 `message_id` 去重并持久化游标。
- 文本消息直接作为 Trigger 文本；语音消息使用接口返回的识别文本。
- 入站图片通过加密 CDN 下载、`aes-128-ecb` 解密（最多 20 MB）并保存到 `inbound-images/`，Trigger 文本追加 `[Image: <key>] 文件已保存到: <path>`。纯图片消息会先保留 `DSH_WECHAT_MEDIA_HOLD_MS`（默认 30 秒）等紧随其后的文本合并为同一条 Trigger；超时后单独投递；读取图片经线程上下文交给模型附件服务，并校验当前模型支持图片输入。
- 不含图片/失败项的裸 `#SA list` 命令不会创建工单，插件直接列出当前进行中的工单（按执行中、排队中、待回答/待验收/待处理、等待新触发排序，最多 20 条）；带额外文本的 `#SA list ...` 仍走正常 AI 路径。

## 出站与连续发送窗口

`channel.send` 支持文本、图片与文件：

- 文本按 `ilink/bot/sendmessage` 发送；图片与文件先 `ilink/bot/getuploadurl`，`aes-128-ecb` 加密后上传 CDN，再以对应 `image_item` / `file_item` 发送。
- ClawBot 对连续发送有上限（约 10 条窗口），满窗口时返回 `ret=-2 prepare failed`。插件把超窗口或返回该错误的消息写入 `send-queue.json`，等下一次入站消息重置窗口（`seen` 游标变化）或每 `DSH_WECHAT_QUEUE_PROBE_MS`（默认 60 秒）探测后继续发送。
- 队列最多保留 100 项；连续文本合并发送（每批最多 `DSH_WECHAT_QUEUE_MERGE_LIMIT`，默认 3000 字符，换行分隔）；`ret=-1` / `invalid request` 判为永久失败并丢弃该项，其他错误保留重试；投递为至少一次，超时重试可能造成重复。
- 文本消息在被标记为 `ready`/`merged`/`completed` 的工单回复时，还会扫描工单目录下 `docs/evidence/**` 中新增或未跟踪的图片，在文本之后按 SHA-256 去重推送（最多 20 张、单张 5 MB、合计 16 MB）。

## HTTP send-server（可选）

`send-server.mjs` 是给本机其他程序（例如部署脚本）调用微信发送能力的轻量 HTTP 桥：

```bash
node send-server.mjs
curl -s http://127.0.0.1:19396/health
curl -s -X POST http://127.0.0.1:19396/send \
  -H "Authorization: Bearer $(cat ~/.dsh/wechat-clawbot/send-token)" \
  -H 'content-type: application/json' \
  -d '{"text":"部署完成"}'
```

- `GET /health` 返回 `{ ok, linked, queued }`。
- `POST /send` 接受 `text`（≤ 20000 字符，按 ≤ 3000 字符分片）、`images`（≤ 20 张，单张 ≤ 5 MB，base64）与 `files`（≤ 4 个，合计 ≤ 64 MB，base64）；文本、图片、文件至少一项。
- 鉴权为 `Authorization: Bearer <token>`；token 来自 `DSH_WECHAT_SEND_TOKEN`，否则读/生成 `DSH_WECHAT_SEND_TOKEN_FILE`（默认 `<clawbotDir>/send-token`，权限 `0600`）。比较使用常量时间哈希。
- 默认监听 `0.0.0.0:19396`（`DSH_WECHAT_SEND_HOST` / `DSH_WECHAT_SEND_PORT`），服务本身不提供 TLS，建议只监听回环地址或放在受控反代之后。详见 [docs/send-server.md](docs/send-server.md)。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_WECHAT_CLAWBOT_DIR` | `~/.dsh/wechat-clawbot` | 账号、状态、二维码、入站图片与默认队列目录 |
| `DSH_WECHAT_QR_HOST` / `DSH_WECHAT_QR_PORT` | `0.0.0.0` / `19395` | 扫码与状态页监听地址 |
| `DSH_WECHAT_MEDIA_HOLD_MS` | `30000` | 纯图片消息合并等待窗口（毫秒） |
| `DSH_WECHAT_CDN_BASE_URL` | 账号 `cdnBaseUrl` 或 `https://novac2c.cdn.weixin.qq.com/c2c` | 入站图片/文件 CDN 基础地址 |
| `DSH_WECHAT_QUEUE_FILE` | `<clawbotDir>/send-queue.json` | 出站队列文件 |
| `DSH_WECHAT_QUEUE_POLL_MS` / `PROBE_MS` / `RETRY_MS` | `5000` / `60000` / `5000` | 队列轮询、窗口探测与重试间隔 |
| `DSH_WECHAT_QUEUE_MERGE_LIMIT` | `3000` | 队列连续文本合并上限（字符） |
| `DSH_WECHAT_SEND_HOST` / `DSH_WECHAT_SEND_PORT` | `0.0.0.0` / `19396` | send-server 监听地址 |
| `DSH_WECHAT_SEND_TOKEN` / `DSH_WECHAT_SEND_TOKEN_FILE` | 空 / `<clawbotDir>/send-token` | send-server Bearer token 来源 |

## 验证

```bash
npm ci
npm test
npm run lint
npm run verify -- run --feature wechat
```

- `npm test`：`node:test` 单测与本地端到端——入站文本/加密图片与合并窗口、`#SA list` 命令、出站队列连续窗口与错误分类、证据图片推送、真实子进程 HTTP send-server（本地伪造 iLink/CDN 服务）、插件契约与 `npm pack` 内容。
- `npm run lint`：project-framework-kit 的禁止注释检查（需 `pfk` 在 PATH）。
- `npm run verify -- run --feature wechat`：依次运行 `tests`、`lint`、`dsh-plugin`（真实 `@deepseek-ai/cordis` 挂载并注册 `wechat` SourceKind）与 `dsh-profile`（全新 `DSH_HOME` 中安装 npm tarball 并检查 bundle 组合）；manifest 位于 `.task/evidence/<run-id>/manifest.json`，`verdict=pass` 且 `git_sha` 必须是最终提交、工作区干净。

开发细节见 [docs/development.md](docs/development.md)。

## 状态机证据

`state-machine-evidence/acceptance/wechat/` 保存验收定义 `acceptance.yaml`、`evidence.json` 与 `README.md`（记录提交 SHA、图哈希与 PR 附件链接）；PNG/SVG/HTML 不入 git，作为 PR 附件给人类审核。

## 剩余限制

- WeChat ClawBot 使用非公开的 iLink 接口，属于个人微信登录态，可能随客户端更新失效或触发风控；上线前需用低敏测试账号人工验收扫码、配对数字、会话过期与发送窗口行为。
- 每个进程只支持一个已绑定主人账号，不支持群聊；`pollSeconds` 仅为兼容保留。
- `ret=-2 prepare failed` 与 10 条窗口是按现有 ClawBot 行为实现的启发式处理；队列为至少一次投递，超时重试可能重复发送。
- 自动化测试使用本地伪造的 iLink/CDN 服务，没有连接真实微信；`wechat` 渠道在真实 `dsh-superagent` 控制面中的端到端联调仍需人工完成。
- 入站图片只支持常见图片格式（png/jpg/jpeg/webp/gif，单张 ≤ 20 MB）；出站图片单张 ≤ 5 MB、文件合计 ≤ 64 MB；不支持视频与文件入站。
- 扫码页与 send-server 默认监听 `0.0.0.0` 且自身不做 TLS；请在可信网络使用，或改为回环监听/加反代。
