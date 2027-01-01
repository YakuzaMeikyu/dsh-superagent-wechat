# 在 dsh-superagent 中使用

本插件实现 `dsh-superagent` 的外部 Source 插件契约，注册 `wechat` SourceKind 与 Channel。

- `export const inject = ['orchestrator']`：只在提供 `orchestrator` 服务时激活；普通 DSH profile 会等待该服务，不报错。
- `apply(ctx)` 注册 `wechat` SourceKind，并启动 watcher：未通过部署检查时上报 `paused`，通过后进入扫码登录或长轮询。
- SourceKind 导出 `kind`、`title`、`description`、`schema`、`fields`、`health`、`scope`、`threadContext`、`channel`、`find`、`policy`。

## 安装与配置

1. 在 Superagent 使用的 profile 中安装本包：

   ```bash
   dsh plugin --profile superagent add github:YakuzaMeikyu/dsh-superagent-wechat#<commit-sha>
   ```

   也可以改用本地 checkout 路径。安装后 `dsh.profile.bundles` 会包含 `@yakuzaryo/dsh-superagent-wechat`，bundle patch 自动插入 `dsh-superagent-wechat` 插件行。

2. 重启 Superagent 后，在设置面板打开 Sources 卡片，选中 `微信 ClawBot`，确认 `pollSeconds` 并启用。

3. 首次启动会在 `DSH_WECHAT_QR_HOST:DSH_WECHAT_QR_PORT`（默认 `0.0.0.0:19395`）提供扫码页 `/qr`，同时把二维码写到 `<clawbotDir>/qr.png`、`qr-ascii.txt` 与 `~/Desktop/wechat-clawbot-qr.png`。用已绑定主人的微信扫码；若手机要求配对数字，在扫码页输入或写入 `<clawbotDir>/pin.txt`。确认后 `account.json` 写入 0600 权限的登录态。

4. 在 Policy 卡片里为 `wechat` 填写可发起工作的人（通常为 `wechat-owner`）。Policy 的 `allowed` 只是 Superagent 侧的路由名单；插件本身还要求消息来自 `account.json` 中 `ilinkUserId` 记录的主人账号。

数据目录默认 `~/.dsh/wechat-clawbot`，可用 `DSH_WECHAT_CLAWBOT_DIR` 覆盖；不要把该目录纳入备份仓库或版本控制。

## Source 与 Policy 配置

```yaml
- id: dsh-superagent-wechat
  config:
    pollSeconds: 5
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `pollSeconds` | `5` | 兼容保留字段（2–300），不改变长轮询行为 |

Policy 结构：

```json
{
  "allowed": [
    { "id": "wechat-owner" }
  ]
}
```

`allowed[].id` 只允许字母、数字与 `-`；`wechat-owner` 是插件的固定投递者 ID，不是真实微信用户标识。

## 收件语义

- `ilink/bot/getupdates` 长轮询超时 45 秒；返回的 `get_updates_buf` 写入 `state.json`，按 `message_id` 去重（保留最近 500 条）。
- 只处理 `message_type=1` 的消息，且忽略 `from_user_id` 与已绑主人不一致的消息；空文本且无图片的消息忽略。
- Trigger id 为 `wechat-message-<messageId>`，Thread id 为 `<messageId>`，`channel.thread` 为 `wechat:<messageId>`，`channel.address` 为 `{ owner: 'wechat-owner', messageId }`。
- 文本/语音识别文本直接进入 Trigger；图片解密保存后在文本后追加 `[Image: <key>] 文件已保存到: <path>`，失败追加 `[收到图片 - 下载失败] (...)`。
- 纯图片条目进入合并窗口（默认 30 秒）：后续文本消息到达时把图片合并到该文本 Trigger；窗口到期单独投递。合并由 `createInboundHold` 串行投递，异常只记录日志不阻塞后续消息。
- 裸 `#SA list`（不计图片与失败项）直接回复当前未结束工单列表，不调用 `receive`；其他消息（包括 `#SA list 额外要求`、`#SA listing`）照常走 AI 路径。

## Thread 上下文与图片读取

- `threadContext.messageId` 返回 Trigger 的微信消息 ID。
- `threadContext.read`：`parent` 返回 `no_parent`；`thread`/`message` 返回由当前 Trigger 构成的单条消息。
- `threadContext.images`：从 Trigger 文本解析 `wx_<id>_<index>_<ext>` 形式的图片 key。
- `threadContext.image(agent, commands, trigger, message, key, stateDir, signal)`：校验 key 属于当前 Trigger，读取 `inbound-images/` 中的文件，确认当前模型路由支持 `image` 输入后通过 `attachments.saveImage` 暴露为附件；文件大小受附件服务 `imageLimits` 限制。

## Channel 出站

- `channel.allowed()` 恒为 true；实际授权由 Policy 决定。
- `channel.send(host, message)` 使用 `createOutboundSender`：先发送文本，再为 `kind=reply` 且工单处于 `ready`/`merged`/`completed` 的回复推送 `docs/evidence` 中新增或未跟踪的图片；同一个 `message.id` 重试时跳过已发送部分。
- 文本、图片、文件都经过 `outbound-queue.mjs`：连续发送 10 条或收到 `ret=-2 prepare failed` 时进入队列，在下一次入站消息重置窗口或探测间隔后继续发送；`ret=-1` / `invalid request` 永久失败项会丢弃，其他错误重试。
- 出站发送使用 `state.json` 中记录的 `contextTokens` 与主人 `ilinkUserId`；没有主人会话时抛出明确错误。会话过期（`errcode: -14`）会清空 `account.json` 并重新进入扫码登录。

## 可选 HTTP send-server

其他本机程序可通过 `send-server.mjs` 调用同一发送队列（Bearer token 鉴权）；它不依赖 `orchestrator`，只需数据目录与已登录的 `account.json`。见 [send-server.md](send-server.md)。

## 安全与限制

- 登录态等同于个人微信的 ClawBot 会话；`account.json`、`state.json`、`send-token` 必须保持 0600 权限，不要复制到仓库、日志或 PR。
- 扫码页没有鉴权，默认监听 `0.0.0.0`；只应在可信网络使用或改成 `DSH_WECHAT_QR_HOST=127.0.0.1`。
- `wechat-owner` 是固定 ID，不能区分多个微信发送者；当前插件只服务一个已绑定主人账号。
- WeChat ClawBot 的 iLink 接口并非公开稳定 API；接口变更、风控与登录态失效需人工处理。
- 插件不提供独立的 DSH 模型工具；没有 `orchestrator` 的 profile 中它不会激活。
- 自动化测试使用本地伪造的 iLink/CDN 服务与假 orchestrator；上线前请用低敏测试账号在真实 Superagent profile 完成一次扫码、收发、图片与队列联调。
